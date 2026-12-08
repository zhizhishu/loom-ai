//! Device-side bridge to pinned cospan. Core must authorize the Run and its workspace
//! before constructing a client. This is not a public RPC, a scheduler or a grant.
use crate::{
    agent_profile::AdapterKind,
    db::Database,
    execution_evidence::ExecutionEvidenceService,
    managed_blob::ManagedBlobStore,
    platform::private_storage::{
        atomic_write_private_bytes, create_private_new_file, prepare_private_directory,
    },
    runtime_custom_api::CredentialRedactor,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{ChildStdout, Command, Stdio},
    sync::{Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const COSPAN_JOB_EVIDENCE_SCHEMA: &str = "cospan-job:v1";
pub const COSPAN_RECEIPT_LEDGER_SCHEMA: &str = "cospan-receipt-ledger:v1";
pub const COSPAN_OBSERVATION_MAX_BYTES: usize = 8192;
pub const COSPAN_PROMPT_MAX_BYTES: usize = 512 * 1024;
pub const COSPAN_MAX_TIMEOUT_SECONDS: u32 = 7200;
const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
const RESULT_SCAN_BYTES: usize = 4096;
const COSPAN_RECEIPT_MAX_BYTES: u64 = 4096;
const RECOVERY_DETAIL_MAX_BYTES: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CospanTarget {
    Codex,
    Dsh,
    Claude,
}
impl CospanTarget {
    fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Dsh => "dsh",
            Self::Claude => "claude",
        }
    }
}
#[derive(Debug, PartialEq, Eq)]
pub enum CospanPolicyError {
    DisabledByPolicy,
    UnsupportedTarget,
}
pub fn resolve_cospan_target(
    kind: AdapterKind,
    claude_opt_in: bool,
) -> std::result::Result<CospanTarget, CospanPolicyError> {
    match kind {
        AdapterKind::CodexCli => Ok(CospanTarget::Codex),
        AdapterKind::DeepseekHarness => Ok(CospanTarget::Dsh),
        AdapterKind::ClaudeCodeCli if claude_opt_in => Ok(CospanTarget::Claude),
        AdapterKind::ClaudeCodeCli => Err(CospanPolicyError::DisabledByPolicy),
        _ => Err(CospanPolicyError::UnsupportedTarget),
    }
}
pub fn resolve_cospan_target_for_policy(
    kind: AdapterKind,
) -> std::result::Result<CospanTarget, CospanPolicyError> {
    resolve_cospan_target(
        kind,
        crate::runtime_platform_admission::claude_runtime_enabled_by_policy_opt_in(),
    )
}
fn validate_launch_id(s: &str) -> Result<()> {
    ensure!(Uuid::parse_str(s).is_ok(), "invalid cospan launch id");
    Ok(())
}
fn validate_job_id(s: &str) -> Result<()> {
    ensure!(
        s.len() <= 64
            && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "invalid cospan job id"
    );
    Ok(())
}
fn bound(s: &str, max: usize) -> String {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].into()
}
fn redact(s: &str, r: &CredentialRedactor, max: usize) -> String {
    let s = r.text(s);
    let mut out = String::new();
    let mut bearer = false;
    for word in s.split_inclusive(char::is_whitespace) {
        let t = word.trim_end();
        let space = &word[t.len()..];
        if bearer && !t.is_empty() {
            out.push_str("[redacted]");
            bearer = false;
        } else if let Some(i) = t.find("sk-") {
            out.push_str(&t[..i]);
            out.push_str("[redacted]");
        } else {
            out.push_str(t);
            if t.to_ascii_lowercase().ends_with("bearer") {
                bearer = true;
            }
        }
        out.push_str(space);
    }
    bound(&out, max)
}
fn map_json_text(value: &mut Value, map: &impl Fn(&str) -> String, map_keys: bool) {
    match value {
        Value::String(s) => *s = map(s),
        Value::Array(items) => {
            for item in items {
                map_json_text(item, map, map_keys);
            }
        }
        Value::Object(fields) if map_keys => {
            for (key, mut item) in std::mem::take(fields) {
                map_json_text(&mut item, map, map_keys);
                fields.insert(map(&key), item);
            }
        }
        Value::Object(fields) => {
            for item in fields.values_mut() {
                map_json_text(item, map, map_keys);
            }
        }
        _ => {}
    }
}
fn bounded_json(bytes: &[u8], r: &CredentialRedactor) -> Result<String> {
    let mut value: Value = serde_json::from_slice(bytes).context("invalid cospan JSON")?;
    ensure!(value.is_object(), "expected a cospan JSON object");
    map_json_text(
        &mut value,
        &|s| redact(s, r, COSPAN_OBSERVATION_MAX_BYTES),
        true,
    );
    let encoded = serde_json::to_string(&value)?;
    if encoded.len() <= COSPAN_OBSERVATION_MAX_BYTES {
        return Ok(encoded);
    }
    value["truncated"] = Value::Bool(true);
    for limit in [512, 128] {
        map_json_text(&mut value, &|s| bound(s, limit), false);
        let encoded = serde_json::to_string(&value)?;
        if encoded.len() <= COSPAN_OBSERVATION_MAX_BYTES {
            return Ok(encoded);
        }
    }
    // If strings alone are not the problem, keep useful fields that fit as whole JSON values.
    let mut compact = serde_json::Map::new();
    compact.insert("truncated".into(), Value::Bool(true));
    let mut encoded = serde_json::to_string(&compact)?;
    for field in [
        "job_id",
        "target",
        "status",
        "readonly",
        "phase",
        "update",
        "targets",
        "recent_activities",
        "latest_text",
    ] {
        if let Some(item) = value.get_mut(field) {
            compact.insert(field.into(), item.take());
            let candidate = serde_json::to_string(&compact)?;
            if candidate.len() <= COSPAN_OBSERVATION_MAX_BYTES {
                encoded = candidate;
            } else {
                compact.remove(field);
            }
        }
    }
    Ok(encoded)
}
fn restricted_config() -> Value {
    json!({
        "permissions": "restricted",
        "updateCheck": false,
        "defaults": {
            "codex": {"permissions": "restricted"},
            "claude": {"permissions": "restricted"},
            "dsh": {"permissions": "restricted"}
        }
    })
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceConfig {
    permissions: String,
}
fn opts<const N: usize>(args: [&str; N]) -> Vec<OsString> {
    args.into_iter().map(OsString::from).collect()
}
fn pinned_file(path: &Path, ws: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "expected absolute trusted file");
    let p = path.canonicalize()?;
    ensure!(
        p.is_file() && !p.starts_with(ws),
        "untrusted executable location"
    );
    Ok(p)
}
#[derive(Clone, Copy)]
enum OutputMode {
    Capture,
    Digest,
    Discard,
}
struct CommandOutput {
    code: i32,
    bytes: Vec<u8>,
    sha256: Option<String>,
}

#[cfg(any(unix, windows))]
fn read_pipe(pipe: &mut ChildStdout, buf: &mut [u8]) -> io::Result<usize> {
    #[cfg(windows)]
    let buf = {
        use std::{os::windows::io::AsRawHandle, ptr::null_mut};
        use windows_sys::Win32::{
            Foundation::{ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED},
            System::Pipes::PeekNamedPipe,
        };
        let mut available = 0;
        // SAFETY: the handle belongs to this pipe, which has no competing reader.
        let ok = unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        };
        if ok == 0 {
            let error = io::Error::last_os_error();
            return match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED) => Ok(0),
                _ => Err(error),
            };
        }
        if available == 0 {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let ready = buf.len().min(available as usize);
        &mut buf[..ready]
    };
    pipe.read(buf)
}

#[cfg(not(any(unix, windows)))]
fn read_pipe(_: &mut ChildStdout, _: &mut [u8]) -> io::Result<usize> {
    Err(io::ErrorKind::Unsupported.into())
}

#[derive(Debug)]
struct CommandTimedOut;
impl std::fmt::Display for CommandTimedOut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("cospan subprocess timed out")
    }
}
impl std::error::Error for CommandTimedOut {}

fn run_command(c: &mut Command, seconds: u32, mode: OutputMode) -> Result<CommandOutput> {
    run_command_for(c, Duration::from_secs(u64::from(seconds)), mode)
}
fn run_command_for(c: &mut Command, timeout: Duration, mode: OutputMode) -> Result<CommandOutput> {
    let deadline = Instant::now() + timeout;
    let mut child = c
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(match mode {
            OutputMode::Discard => Stdio::null(),
            _ => Stdio::piped(),
        })
        .spawn()
        .context("failed to start cospan subprocess")?;
    let result = (|| {
        let mut pipe = child.stdout.take();
        #[cfg(unix)]
        if let Some(pipe) = &pipe {
            use std::os::fd::AsRawFd;
            let fd = pipe.as_raw_fd();
            // SAFETY: stdout owns this live pipe descriptor throughout capture.
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if flags == -1
                || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1
            {
                return Err(io::Error::last_os_error().into());
            }
        }
        let limit = match mode {
            OutputMode::Capture => OUTPUT_LIMIT,
            OutputMode::Digest => RESULT_SCAN_BYTES,
            OutputMode::Discard => 0,
        };
        let mut hash = matches!(mode, OutputMode::Digest).then(Sha256::new);
        let mut bytes = Vec::new();
        let mut clipped = false;
        let mut buf = [0; 8192];
        let code = loop {
            if Instant::now() >= deadline {
                return Err(CommandTimedOut.into());
            }
            if let Some(stdout) = &mut pipe {
                match read_pipe(stdout, &mut buf) {
                    Ok(0) => pipe = None,
                    Ok(n) => {
                        let take = n.min(limit - bytes.len());
                        ensure!(take == n || hash.is_some(), "cospan output too large");
                        bytes.extend_from_slice(&buf[..take]);
                        clipped |= take != n;
                        if let Some(hash) = &mut hash {
                            hash.update(&buf[..n]);
                        }
                        continue;
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e.into()),
                }
            }
            // Require both EOF and exit. An inherited writer can outlive the child.
            if let Some(status) = child.try_wait()?.filter(|_| pipe.is_none()) {
                break status.code().unwrap_or(-1);
            }
            thread::sleep(
                Duration::from_millis(20).min(deadline.saturating_duration_since(Instant::now())),
            );
        };
        if clipped {
            // Do not feed a partial final line (possibly a cut-off sensitive value) to redaction.
            bytes.truncate(bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1));
        }
        Ok(CommandOutput {
            code,
            bytes,
            sha256: hash.map(|hash| format!("{:x}", hash.finalize())),
        })
    })();
    if result.is_err() && !matches!(child.try_wait(), Ok(Some(_))) {
        // Only the direct child owned by this call; never signal a detached job here.
        let _ = child.kill();
        if !matches!(child.try_wait(), Ok(Some(_))) {
            let _ = thread::Builder::new().spawn(move || {
                let _ = child.wait();
            });
        }
    }
    result
}

#[derive(Clone, Eq, Ord, PartialEq, PartialOrd)]
struct GitStatusEntry {
    path: Vec<u8>,
    xy: [u8; 2],
    from: Option<Vec<u8>>,
}
type GitSnapshot = BTreeSet<GitStatusEntry>;

fn parse_git_status(bytes: &[u8]) -> Result<GitSnapshot> {
    let mut entries = GitSnapshot::new();
    if bytes.is_empty() {
        return Ok(entries);
    }
    let mut fields = bytes
        .strip_suffix(b"\0")
        .context("incomplete git status")?
        .split(|&b| b == 0);
    while let Some(record) = fields.next() {
        ensure!(
            record.len() > 3 && record[2] == b' ',
            "invalid git status record"
        );
        let xy = [record[0], record[1]];
        // Porcelain v1 -z puts the destination first and the original in a second field.
        let from = if xy.contains(&b'R') || xy.contains(&b'C') {
            Some(
                fields
                    .next()
                    .filter(|p| !p.is_empty())
                    .context("missing git rename source")?
                    .to_vec(),
            )
        } else {
            None
        };
        entries.insert(GitStatusEntry {
            path: record[3..].to_vec(),
            xy,
            from,
        });
    }
    Ok(entries)
}

struct PromptFile(PathBuf);
impl Drop for PromptFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Frozen executable, permission grant and payload digest supplied by Core, not a wire request.
#[derive(Clone)]
pub struct ManagedRunContract {
    pub executable_path: PathBuf,
    pub executable_sha256: String,
    pub input_digest: String,
    pub tool_projection: ToolProjection,
    pub readonly: bool,
    pub native_session_id: Option<String>,
    /// Carry all existing leases or refuse; never omit them to obtain dispatch.
    pub builtin_tool: Option<ManagedBuiltinToolPaths>,
    pub attachment_output_root: Option<PathBuf>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedBuiltinToolPaths {
    pub cli_executable: PathBuf,
    pub context_path: PathBuf,
    pub run_tmp: PathBuf,
}

/// Core-prepared sources, not a wire request or workspace configuration.
pub struct ManagedProjectionInput {
    pub runtime: crate::agent_profile::FrozenAgentRuntimeConfig,
    pub skills: crate::skill_projection::PreparedSkillExposure,
    pub mcp: crate::mcp_projection::PreparedMcpProjection,
    pub dsh_skill_roots: Option<String>,
}

pub struct ManagedRunStarted {
    pub job_id: String,
    pub launch_id: String,
    pub tool_projection: ToolProjection,
}

pub const MANAGED_CONTRACT_VERSION: &str = "cospan-managed-detached:v2";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum ToolProjection {
    None,
    VerifiedManifest {
        #[serde(rename = "manifestPath")]
        manifest_path: PathBuf,
        #[serde(rename = "manifestSha256")]
        manifest_sha256: String,
        #[serde(rename = "permissionProfileSha256")]
        permission_profile_sha256: String,
    },
}
// Headless uses its own startup provider, never the ACP bootstrap/ready services.
// Native patch dialect: local DSH base/headless bundles. Selected MCP is refused.
fn dsh_headless_patch(workspace: &Path, writable_roots: &[&Path]) -> Value {
    json!([
        {"id":"sandbox-policy","inject":["headlessStartup"],"config":{"mode":"workspace-write","workspaceRoot":workspace,
            "additionalWritableRoots":writable_roots}},
        {"id":"approval","config":{"policy":"never"}},
        {"id":"permission","config":{"presets":{"workspace-write-never":{"sandbox":"workspace-write","approval":"never",
            "name":"workspace-write-never","description":"Headless workspace-write with never approval."}},
            "defaultPreset":"workspace-write-never"}}
    ])
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
impl ToolProjection {
    pub fn sha256(&self) -> Result<String> {
        let preimage = match self {
            Self::None => "cospan-tool-projection:v2\nmode=none\n".to_owned(),
            Self::VerifiedManifest {
                manifest_sha256,
                permission_profile_sha256,
                ..
            } => {
                ensure!(
                    valid_sha256(manifest_sha256) && valid_sha256(permission_profile_sha256),
                    "invalid frozen projection digest"
                );
                format!(
                    "cospan-tool-projection:v2\nmode=verified_manifest\nmanifest_sha256={manifest_sha256}\npermission_profile_sha256={permission_profile_sha256}\n"
                )
            }
        };
        Ok(sha256_hex(preimage.as_bytes()))
    }
    fn verify(&self, workspace: &Path) -> Result<()> {
        self.sha256()?;
        if let Self::VerifiedManifest {
            manifest_path,
            manifest_sha256,
            ..
        } = self
        {
            let path = pinned_file(manifest_path, workspace)?;
            ensure!(path == *manifest_path, "noncanonical projection manifest");
            let mut digest = Sha256::new();
            io::copy(&mut fs::File::open(path)?, &mut digest)?;
            ensure!(
                format!("{:x}", digest.finalize()) == *manifest_sha256,
                "frozen tool projection has changed"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CleanupStatus {
    #[default]
    Pending,
    Proven,
    Unproven,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedCleanup {
    pub status: CleanupStatus,
    pub pid: Option<u32>,
    pub process_start_time: Option<String>,
    pub remaining_descendants: Option<u32>,
    pub detail: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedBinding {
    run_id: String,
    execution_epoch: u64,
    launch_id: String,
    job_id: Option<String>,
    native_session_id: Option<String>,
    native_turn_id: Option<String>,
    executable_sha256: String,
    tool_projection_sha256: String,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedAcceptanceReceipt {
    proven: bool,
    reason: Option<String>,
    native_session_id: Option<String>,
    native_turn_id: Option<String>,
    input_sha256: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedTerminalReceipt {
    exit_code: Option<i32>,
    signal: Option<String>,
    streams_drained: bool,
    final_bytes_path: Option<PathBuf>,
    final_byte_length: u64,
    final_sha256: String,
    truncated: bool,
    error_code: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ManagedStage {
    Prepared,
    Spawned,
    InputAccepted,
    Terminal,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedLifecycleReceipt {
    contract_version: String,
    stage: ManagedStage,
    binding: ManagedBinding,
    #[serde(default)]
    acceptance: ManagedAcceptanceReceipt,
    terminal: Option<ManagedTerminalReceipt>,
    #[serde(default)]
    cleanup: ManagedCleanup,
}

#[derive(Debug)]
pub struct ManagedTerminal {
    pub final_bytes: Vec<u8>,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub streams_drained: bool,
    pub cleanup: CleanupStatus,
    pub cleanup_receipt: ManagedCleanup,
    pub acceptance: ManagedNativeAcceptance,
    pub final_sha256: String,
    pub truncated: bool,
    pub error_code: Option<String>,
}
impl ManagedTerminal {
    pub fn ensure_success(&self) -> Result<()> {
        ensure!(
            self.exit_code == Some(0)
                && self.signal.is_none()
                && self.streams_drained
                && !self.truncated
                && self.error_code.is_none(),
            "managed process did not produce a successful complete terminal"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManagedNativeAcceptance {
    pub native_session_id: String,
    pub native_turn_id: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn native_identity(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
}

/// A dispatch was attempted: absence of a reply is not proof of absence of spawn.
/// The adapter must retain this token and its client until recovery/cleanup succeeds.
pub(crate) struct ManagedLaunchUncertain {
    receipt: CospanReceipt,
    contract: ManagedRunContract,
    before: GitSnapshot,
}
impl ManagedLaunchUncertain {
    pub(crate) fn launch_id(&self) -> &str {
        &self.receipt.launch_id
    }
}
impl std::fmt::Debug for ManagedLaunchUncertain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ManagedLaunchUncertain")
            .field("launch_id", &self.launch_id())
            .finish()
    }
}
impl std::fmt::Display for ManagedLaunchUncertain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "managed launch {} requires recovery; spawn is unconfirmed",
            self.launch_id()
        )
    }
}
impl std::error::Error for ManagedLaunchUncertain {}

/// Handles cannot be deserialized or reconstructed from workspace-provided job IDs.
pub struct CospanJobHandle {
    owner: Uuid,
    run: String,
    epoch: u64,
    workspace: PathBuf,
    target: CospanTarget,
    id: String,
    readonly: bool,
    managed: Option<ManagedRunContract>,
    launch_id: String,
    terminal_collected: Mutex<bool>,
    before: GitSnapshot,
}
impl std::fmt::Debug for CospanJobHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CospanJobHandle")
            .field("id", &self.id)
            .field("target", &self.target)
            .field("readonly", &self.readonly)
            .finish_non_exhaustive()
    }
}
impl CospanJobHandle {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn launch_id(&self) -> &str {
        &self.launch_id
    }
}
#[derive(Debug, Serialize)]
pub struct CospanJobEvidence {
    pub schema: &'static str,
    pub agent_run_id: String,
    pub execution_epoch: u64,
    pub job_id: String,
    pub target: &'static str,
    pub status: String,
    pub session_id: Option<String>,
    pub changed_files_basis: &'static str,
    /// Paths whose Git status records differed across the dispatch-to-collection window.
    /// Not proof of authorship; changes that leave the same status record are not visible.
    pub changed_files: Vec<String>,
    pub diff_stat: String,
    pub result_sha256: String,
    /// Untrusted CLI output, not a source of file-change evidence.
    pub result_excerpt: String,
}
impl CospanJobEvidence {
    pub fn to_execution_evidence_payload(&self) -> Result<Value> {
        Ok(serde_json::to_value(self)?)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum CospanReceiptState {
    Pending,
    Active,
    Canceled,
    Finished,
    Failed,
}
impl CospanReceiptState {
    fn name(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Active => "active",
            Self::Canceled => "canceled",
            Self::Finished => "finished",
            Self::Failed => "failed",
        }
    }
    fn is_terminal(self) -> bool {
        matches!(self, Self::Canceled | Self::Finished | Self::Failed)
    }
}

/// Maps the state the managed CLI actually reported onto the receipt state it settles.
/// Only the CLI's own terminal vocabulary settles a launch; anything else stays active, so
/// an unobserved or still-running job is never recorded as finished.
fn terminal_settlement(observed: &str) -> Option<CospanReceiptState> {
    match observed {
        "done" => Some(CospanReceiptState::Finished),
        "canceled" => Some(CospanReceiptState::Canceled),
        "error" | "crashed" | "attention" => Some(CospanReceiptState::Failed),
        _ => None,
    }
}

/// What the managed CLI actually reported about a cancellation. A cancelled job is
/// recorded as `failed`; nothing here is upgraded to a completed job.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CospanCancelOutcome {
    /// Exit code the managed CLI returned for `cancel`; 0 only when it accepted it.
    cli_exit: i32,
    /// Status the CLI reported right after cancellation, verbatim. `None` means the
    /// follow-up probe failed, so unknown stays unknown instead of being invented.
    reported_status: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CospanReceipt {
    schema: String,
    launch_id: String,
    owner: String,
    agent_run_id: String,
    execution_epoch: u64,
    target: String,
    readonly: bool,
    continuation_of: Option<String>,
    state: CospanReceiptState,
    job_id: Option<String>,
    cancel: Option<CospanCancelOutcome>,
    /// v1 entries remain readable, but never authorize v2 managed operations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    managed_receipt_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    managed: Option<ManagedLifecycleReceipt>,
}

#[derive(Debug)]
enum CospanLedgerError {
    Untrusted(String),
    Corrupt(String),
}

#[derive(Debug)]
struct CospanLedgerEntry {
    launch_file: String,
    receipt: std::result::Result<CospanReceipt, CospanLedgerError>,
}

/// Receipt ledger for one client. It sits next to the managed CLI home under the private
/// parent (`core-ledger/<owner>/`), never inside `COSPAN_HOME` and never in the workspace,
/// so the managed worker cannot see or write Core's authority records. Records carry no
/// path and no process id: both are attacker-controlled inputs, not ownership proof. A
/// receipt on its own is never authority either; see `prove_live_job`.
struct CospanReceiptLedger {
    dir: PathBuf,
    owner: Uuid,
}
impl CospanReceiptLedger {
    fn new(private_parent: &Path, owner: Uuid) -> Result<Self> {
        Ok(Self {
            dir: prepare_private_directory(
                &private_parent.join("core-ledger").join(owner.to_string()),
            )?,
            owner,
        })
    }
    fn path(&self, launch_id: &str) -> PathBuf {
        self.dir.join(format!("{launch_id}.json"))
    }
    /// Written before dispatch, so a crash between spawn and receipt leaves a
    /// discoverable `pending` record instead of an invisible orphan job.
    fn begin(
        &self,
        run: &str,
        epoch: u64,
        target: CospanTarget,
        readonly: bool,
        continuation_of: Option<&str>,
    ) -> Result<CospanReceipt> {
        let receipt = CospanReceipt {
            schema: COSPAN_RECEIPT_LEDGER_SCHEMA.into(),
            launch_id: Uuid::new_v4().to_string(),
            owner: self.owner.to_string(),
            agent_run_id: run.into(),
            execution_epoch: epoch,
            target: target.name().into(),
            readonly,
            continuation_of: continuation_of.map(Into::into),
            state: CospanReceiptState::Pending,
            job_id: None,
            cancel: None,
            managed_receipt_path: None,
            managed: None,
        };
        let mut file = create_private_new_file(&self.path(&receipt.launch_id))?;
        file.write_all(&serde_json::to_vec(&receipt)?)?;
        file.sync_all()?;
        Ok(receipt)
    }
    fn write(&self, receipt: &CospanReceipt) -> Result<()> {
        atomic_write_private_bytes(
            &self.path(&receipt.launch_id),
            &serde_json::to_vec(receipt)?,
        )
    }
    /// Promotes a receipt only once the dispatch reply proved its job id.
    fn activate(&self, receipt: &mut CospanReceipt, job_id: &str) -> Result<()> {
        receipt.state = CospanReceiptState::Active;
        receipt.job_id = Some(job_id.into());
        self.write(receipt)
    }
    fn scan(&self) -> Result<Vec<CospanLedgerEntry>> {
        let mut entries = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let path = entry?.path();
            entries.push(CospanLedgerEntry {
                launch_file: path
                    .file_name()
                    .map_or_else(String::new, |name| name.to_string_lossy().into_owned()),
                receipt: read_receipt(&path),
            });
        }
        entries.sort_by(|a, b| a.launch_file.cmp(&b.launch_file));
        Ok(entries)
    }
    /// Settles the receipt that carries `job_id` (and `launch_id` when given) inside this
    /// client's scope, and reports whether one was found. Missing is not an error.
    fn settle_job(
        &self,
        scope: &CospanRecoveryScope<'_>,
        launch_id: Option<&str>,
        job_id: &str,
        state: CospanReceiptState,
        cancel: Option<CospanCancelOutcome>,
    ) -> Result<bool> {
        let mut settled = false;
        for entry in self.scan()? {
            let Ok(mut receipt) = entry.receipt else {
                continue;
            };
            if receipt.job_id.as_deref() != Some(job_id)
                || !launch_id.is_none_or(|launch_id| receipt.launch_id == launch_id)
                || !scope.matches(&receipt)
            {
                continue;
            }
            receipt.state = state;
            receipt.cancel = cancel.clone();
            self.write(&receipt)?;
            settled = true;
        }
        Ok(settled)
    }
}

fn read_receipt(path: &Path) -> std::result::Result<CospanReceipt, CospanLedgerError> {
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| CospanLedgerError::Untrusted("ledger entry name is not text".into()))?;
    if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
        return Err(CospanLedgerError::Untrusted(
            "ledger entry is not a json file".into(),
        ));
    }
    let launch_id = Uuid::parse_str(stem)
        .map_err(|_| CospanLedgerError::Untrusted("ledger entry is not a launch id".into()))?;
    let meta = fs::symlink_metadata(path).map_err(|error| {
        CospanLedgerError::Untrusted(format!("ledger entry stat failed: {error}"))
    })?;
    if !meta.file_type().is_file() {
        return Err(CospanLedgerError::Untrusted(
            "ledger entry is not a plain file".into(),
        ));
    }
    if meta.len() > COSPAN_RECEIPT_MAX_BYTES {
        return Err(CospanLedgerError::Corrupt("ledger entry too large".into()));
    }
    let canonical = path.canonicalize().map_err(|error| {
        CospanLedgerError::Untrusted(format!("ledger entry resolve failed: {error}"))
    })?;
    if canonical.as_path() != path {
        return Err(CospanLedgerError::Untrusted(
            "ledger entry is not canonical".into(),
        ));
    }
    let bytes = fs::read(path)
        .map_err(|error| CospanLedgerError::Corrupt(format!("ledger entry unreadable: {error}")))?;
    let receipt: CospanReceipt = serde_json::from_slice(&bytes)
        .map_err(|error| CospanLedgerError::Corrupt(format!("ledger receipt invalid: {error}")))?;
    if receipt.schema != COSPAN_RECEIPT_LEDGER_SCHEMA {
        return Err(CospanLedgerError::Corrupt(
            "unexpected ledger schema".into(),
        ));
    }
    if receipt.launch_id != launch_id.to_string() {
        return Err(CospanLedgerError::Corrupt(
            "ledger launch id mismatch".into(),
        ));
    }
    Ok(receipt)
}

/// The Core-owned bindings a receipt must match before anything is considered owned.
#[derive(Clone, Copy)]
struct CospanRecoveryScope<'a> {
    owner: Uuid,
    run: &'a str,
    epoch: u64,
    target: CospanTarget,
}
impl CospanRecoveryScope<'_> {
    fn matches(&self, receipt: &CospanReceipt) -> bool {
        receipt.owner == self.owner.to_string()
            && receipt.agent_run_id == self.run
            && receipt.execution_epoch == self.epoch
            && receipt.target == self.target.name()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CospanRecoveryDisposition {
    /// Live launch authority for this exact (launch, job) pair plus the matching active
    /// receipt: the only disposition a cancellation may act on.
    ConfirmedOwned,
    /// An `active` receipt this process holds no live launch authority for, e.g. after a
    /// restart. Report-only: it never becomes a cancellation claim.
    UnconfirmedAfterRestart,
    /// Dispatched, but no validated job id was ever recorded.
    PendingLaunch,
    /// Already settled; nothing left to recover.
    Settled,
    /// This owner's receipt, but not this Run, epoch and target.
    Uncertain,
    /// A receipt belonging to a different owner.
    Foreign,
    /// A receipt that does not parse or breaks the ledger schema.
    Corrupt,
    /// An entry whose path or file type cannot be trusted.
    Untrusted,
}

#[derive(Clone, Debug)]
pub struct CospanRecoveryEntry {
    pub launch_file: String,
    pub launch_id: Option<String>,
    pub job_id: Option<String>,
    pub state: Option<&'static str>,
    pub disposition: CospanRecoveryDisposition,
    pub detail: String,
}
impl CospanRecoveryEntry {
    pub fn report_only(&self) -> bool {
        self.disposition != CospanRecoveryDisposition::ConfirmedOwned
    }
}

#[derive(Clone, Debug, Default)]
pub struct CospanRecoveryReport {
    pub entries: Vec<CospanRecoveryEntry>,
}
impl CospanRecoveryReport {
    pub fn confirmed_owned(&self) -> impl Iterator<Item = &CospanRecoveryEntry> + '_ {
        self.entries.iter().filter(|entry| !entry.report_only())
    }
    pub fn report_only(&self) -> impl Iterator<Item = &CospanRecoveryEntry> + '_ {
        self.entries.iter().filter(|entry| entry.report_only())
    }
}

fn recovery_entry(
    launch_file: String,
    receipt: Option<&CospanReceipt>,
    disposition: CospanRecoveryDisposition,
    detail: &str,
    redactor: &CredentialRedactor,
) -> CospanRecoveryEntry {
    CospanRecoveryEntry {
        launch_file: redact(&launch_file, redactor, RECOVERY_DETAIL_MAX_BYTES),
        launch_id: receipt.map(|receipt| receipt.launch_id.clone()),
        job_id: receipt.and_then(|receipt| receipt.job_id.clone()),
        state: receipt.map(|receipt| receipt.state.name()),
        disposition,
        detail: redact(detail, redactor, RECOVERY_DETAIL_MAX_BYTES),
    }
}

fn classify_receipt(
    scope: &CospanRecoveryScope<'_>,
    live: &BTreeMap<String, String>,
    entry: CospanLedgerEntry,
    redactor: &CredentialRedactor,
) -> CospanRecoveryEntry {
    let CospanLedgerEntry {
        launch_file,
        receipt,
    } = entry;
    let receipt = match receipt {
        Ok(receipt) => receipt,
        Err(CospanLedgerError::Untrusted(detail)) => {
            return recovery_entry(
                launch_file,
                None,
                CospanRecoveryDisposition::Untrusted,
                &detail,
                redactor,
            );
        }
        Err(CospanLedgerError::Corrupt(detail)) => {
            return recovery_entry(
                launch_file,
                None,
                CospanRecoveryDisposition::Corrupt,
                &detail,
                redactor,
            );
        }
    };
    let (disposition, detail) = if receipt.owner != scope.owner.to_string() {
        (
            CospanRecoveryDisposition::Foreign,
            "receipt owned by another client",
        )
    } else if !scope.matches(&receipt) {
        (
            CospanRecoveryDisposition::Uncertain,
            "receipt is not this Run, epoch and target",
        )
    } else {
        match (receipt.state, receipt.job_id.as_deref()) {
            (CospanReceiptState::Active, Some(job_id)) if validate_job_id(job_id).is_ok() => {
                if live.get(&receipt.launch_id).map(String::as_str) == Some(job_id) {
                    (
                        CospanRecoveryDisposition::ConfirmedOwned,
                        "live launch authority and an active receipt agree",
                    )
                } else {
                    (
                        CospanRecoveryDisposition::UnconfirmedAfterRestart,
                        "active receipt without live launch authority",
                    )
                }
            }
            (CospanReceiptState::Active, Some(_)) => (
                CospanRecoveryDisposition::Corrupt,
                "active receipt carries an invalid job id",
            ),
            (CospanReceiptState::Active, None) | (CospanReceiptState::Pending, _) => (
                CospanRecoveryDisposition::PendingLaunch,
                "launch never received a validated job id",
            ),
            _ => (
                CospanRecoveryDisposition::Settled,
                "receipt already settled",
            ),
        }
    };
    recovery_entry(launch_file, Some(&receipt), disposition, detail, redactor)
}

/// The receipt half of a cancellation's authorization: a parsed, in-ledger `active`
/// receipt for exactly this launch and this job, inside this owner, Run, epoch and target.
fn prove_owned_job(
    ledger: &CospanReceiptLedger,
    scope: &CospanRecoveryScope<'_>,
    launch_id: &str,
    job_id: &str,
) -> Result<CospanReceipt> {
    validate_launch_id(launch_id)?;
    validate_job_id(job_id)?;
    let mut proven: Option<CospanReceipt> = None;
    for entry in ledger.scan()? {
        let Ok(receipt) = entry.receipt else {
            continue;
        };
        if receipt.launch_id == launch_id
            && receipt.job_id.as_deref() == Some(job_id)
            && receipt.state == CospanReceiptState::Active
            && scope.matches(&receipt)
        {
            ensure!(proven.is_none(), "ambiguous cospan receipts");
            proven = Some(receipt);
        }
    }
    proven.context("no confirmed cospan receipt")
}

/// The only authorization a cancellation has, and it needs both halves: this process still
/// holds the live launch authority for the exact (launch, job) pair it registered, and the
/// ledger holds the active receipt for that same pair. A receipt on disk alone, or a
/// remembered id alone, never authorizes anything.
fn prove_live_job(
    ledger: &CospanReceiptLedger,
    live: &BTreeMap<String, String>,
    scope: &CospanRecoveryScope<'_>,
    launch_id: &str,
    job_id: &str,
) -> Result<CospanReceipt> {
    ensure!(
        live.get(launch_id).map(String::as_str) == Some(job_id),
        "no live cospan launch authority"
    );
    prove_owned_job(ledger, scope, launch_id, job_id)
}

fn runtime_action_payload(
    receipt: &CospanReceipt,
    outcome: &CospanCancelOutcome,
    reason_code: &str,
) -> Value {
    let job_id = receipt.job_id.clone().unwrap_or_default();
    let launch_id = receipt.launch_id.clone();
    let target = receipt.target.clone();
    let reported = outcome.reported_status.as_deref().unwrap_or("unknown");
    let summary =
        format!("cospan job {job_id} cancelled after launch; the CLI reported status {reported}");
    json!({
        "toolCallId": format!("cospan-cancel-{job_id}"),
        "status": "failed",
        "kind": "cospan_cancel",
        "toolName": "cospan.cancel",
        "title": "cospan job cancelled after launch",
        "sourceAuthority": "core",
        "authorizationDecision": "core_confirmed_owner",
        "locationCount": 0,
        "input": {
            "schema": COSPAN_RECEIPT_LEDGER_SCHEMA,
            "launchId": launch_id.clone(),
            "jobId": job_id,
            "target": target,
            "reasonCode": reason_code,
        },
        "output": {
            "binding": {
                "launchId": launch_id.clone(),
            },
            "cliExit": outcome.cli_exit,
            "reportedStatus": outcome.reported_status,
            "cancelAccepted": outcome.cli_exit == 0,
        },
        "errorCode": reason_code,
        "receiptId": launch_id,
        "summary": summary,
    })
}

/// Records the real cancellation result through the existing evidence fence and returns
/// the persisted sequence, or `None` when that fence refused the record. `None` is
/// reported as not written, never assumed written.
fn record_cancel_runtime_action(
    database: &mut Database,
    blob_store: &ManagedBlobStore,
    receipt: &CospanReceipt,
    outcome: &CospanCancelOutcome,
    reason_code: &str,
) -> Result<Option<i64>> {
    let epoch = i64::try_from(receipt.execution_epoch).context("cospan epoch out of range")?;
    let payload = runtime_action_payload(receipt, outcome, reason_code);
    Ok(ExecutionEvidenceService
        .record_runtime_event(
            database,
            blob_store,
            &receipt.agent_run_id,
            epoch,
            "runtime.action",
            &payload,
        )?
        .map(|recorded| recorded.sequence))
}

/// One attempted cancellation. `outcome` is only built once the managed CLI actually ran
/// `cancel`, so a refusal carries a real exit code and a cancellation that never ran has
/// no outcome to evidence at all.
struct CospanCancelAttempt {
    /// Set when the managed CLI refused the cancellation.
    failure: Option<String>,
    outcome: CospanCancelOutcome,
}

/// Cancellation coordinator bound to exactly one (Run, epoch). It remembers only job ids
/// this client received from a validated receipt, so a caller cannot name a job it did
/// not create.
struct CospanCancelCoordinator {
    run: String,
    epoch: u64,
    issued: Mutex<BTreeMap<String, CospanIssuedJob>>,
}
struct CospanIssuedJob {
    run: String,
    epoch: u64,
    job_id: String,
}
impl CospanCancelCoordinator {
    fn new(run: &str, epoch: u64) -> Self {
        Self {
            run: run.into(),
            epoch,
            issued: Mutex::new(BTreeMap::new()),
        }
    }
    fn lock(&self) -> MutexGuard<'_, BTreeMap<String, CospanIssuedJob>> {
        self.issued
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn register(&self, launch_id: &str, job_id: &str) {
        self.lock().insert(
            launch_id.into(),
            CospanIssuedJob {
                run: self.run.clone(),
                epoch: self.epoch,
                job_id: job_id.into(),
            },
        );
    }
    /// The live launch authority of this (Run, epoch), as exact launch -> job pairs.
    fn live(&self) -> BTreeMap<String, String> {
        self.lock()
            .iter()
            .filter(|(_, issued)| issued.run == self.run && issued.epoch == self.epoch)
            .map(|(launch_id, issued)| (launch_id.clone(), issued.job_id.clone()))
            .collect()
    }
    /// Drops the live entry, optionally only when it still names `launch_id`, so a
    /// re-registered launch with the same job is not forgotten by a stale confirmation.
    fn forget(&self, launch_id: Option<&str>, job_id: &str) {
        self.lock().retain(|registered, issued| {
            issued.job_id != job_id || launch_id.is_some_and(|launch_id| launch_id != registered)
        });
    }
}

#[derive(Clone, Debug)]
pub struct CospanCancellation {
    pub launch_id: String,
    pub job_id: String,
    /// Status the managed CLI reported after `cancel`, verbatim; `None` stays unknown.
    pub reported_status: Option<String>,
    /// `Some(sequence)` only when the existing Core fence persisted the `runtime.action`.
    pub runtime_action_sequence: Option<i64>,
    /// Set when the attempted cancellation was refused or could not be observed. The
    /// evidence then states `cancelAccepted: false` if the fence allows it.
    pub cancel_failure: Option<String>,
    /// Set when the receipt could not be settled; the observed outcome above still stands.
    pub settle_failure: Option<String>,
    /// Set when the `runtime.action` write itself failed. A fence refusal is not an error.
    pub evidence_failure: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct CospanCancellationReport {
    /// Jobs whose `cancel` the managed CLI accepted.
    pub canceled: Vec<CospanCancellation>,
    /// Proven jobs whose cancellation failed.
    pub failed: Vec<CospanCancellation>,
    /// Records that were never acted on: pending, foreign, corrupt, unproven or settled.
    pub report_only: Vec<CospanRecoveryEntry>,
}

pub struct CospanClient {
    node: PathBuf,
    entry: PathBuf,
    git: PathBuf,
    path: OsString,
    tool_dirs: Vec<PathBuf>,
    launch_environment: BTreeMap<String, String>,
    workspace: PathBuf,
    home: PathBuf,
    config: PathBuf,
    owner: Uuid,
    run: String,
    epoch: u64,
    target: CospanTarget,
    redactor: CredentialRedactor,
    ledger: CospanReceiptLedger,
    coordinator: CospanCancelCoordinator,
}
impl CospanClient {
    /// `private_parent`, tool paths and target selection must come from trusted Core state,
    /// never from an RPC payload, model reply or workspace config. One client per Run/epoch.
    pub fn new(
        node: &Path,
        entry: &Path,
        tool_dirs: &[PathBuf],
        workspace: &Path,
        private_parent: &Path,
        run: &str,
        epoch: u64,
        kind: AdapterKind,
        redactor: CredentialRedactor,
    ) -> Result<Self> {
        let target = resolve_cospan_target_for_policy(kind)
            .map_err(|_| anyhow::anyhow!("cospan target not admitted"))?;
        validate_job_id(run)?;
        ensure!(
            epoch > 0 && workspace.is_absolute() && private_parent.is_absolute(),
            "invalid run binding"
        );
        let workspace = workspace.canonicalize()?;
        ensure!(workspace.is_dir(), "workspace not a directory");
        let parent = private_parent.canonicalize()?;
        ensure!(
            !parent.starts_with(&workspace),
            "private storage inside workspace"
        );
        let node = pinned_file(node, &workspace)?;
        let entry = pinned_file(entry, &workspace)?;
        let dirs = tool_dirs
            .iter()
            .map(|p| -> Result<PathBuf> {
                ensure!(p.is_absolute(), "relative PATH component");
                let d = p.canonicalize()?;
                ensure!(
                    d.is_dir() && !d.starts_with(&workspace),
                    "untrusted PATH component"
                );
                Ok(d)
            })
            .collect::<Result<Vec<_>>>()?;
        let git_name = if cfg!(windows) { "git.exe" } else { "git" };
        let git = dirs
            .iter()
            .map(|d| d.join(git_name))
            .find(|p| p.is_file())
            .context("missing git on trusted tool path")?;
        let git = pinned_file(&git, &workspace)?;
        let path = std::env::join_paths(&dirs)?;
        let owner = Uuid::new_v4();
        let home = prepare_private_directory(&parent.join(owner.to_string()))?;
        for dir in ["prompts", "user", "tmp"] {
            prepare_private_directory(&home.join(dir))?;
        }
        let config = home.join("config.json");
        atomic_write_private_bytes(&config, &serde_json::to_vec(&restricted_config())?)?;
        let ledger = CospanReceiptLedger::new(&parent, owner)?;
        // The ledger is Core's authority record; the managed worker must never see it, so
        // it can never live under the home the CLI gets through COSPAN_HOME.
        ensure!(
            !ledger.dir.starts_with(&home) && !home.starts_with(&ledger.dir),
            "cospan ledger must stay outside COSPAN_HOME"
        );
        let c = Self {
            node,
            entry,
            git,
            path,
            tool_dirs: dirs,
            launch_environment: BTreeMap::new(),
            workspace,
            home,
            config,
            owner,
            run: run.into(),
            epoch,
            target,
            redactor,
            ledger,
            coordinator: CospanCancelCoordinator::new(run, epoch),
        };
        c.check_workspace()?;
        Ok(c)
    }
    pub(crate) fn set_projection_environment(
        &mut self,
        input: &ManagedProjectionInput,
    ) -> Result<()> {
        // `environment.values` is the full ambient host process environment (PATH, HOME, TMPDIR,
        // LOOM_*...) captured by `member_environment::launch_with_host`; only
        // `environment.overlay` carries the member's explicit launch overrides.
        if let Some(overlay) = input
            .runtime
            .environment
            .as_ref()
            .and_then(|env| env.overlay.as_ref())
        {
            for (key, value) in overlay {
                let name = key.to_ascii_uppercase();
                ensure!(
                    ![
                        "NODE_", "LD_", "DYLD_", "OPENSSL_", "UV_", "MALLOC_", "COSPAN_", "LOOM_"
                    ]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
                        && !matches!(
                            name.as_str(),
                            "PATH"
                                | "HOME"
                                | "TMPDIR"
                                | "TMP"
                                | "TEMP"
                                | "GLIBC_TUNABLES"
                                | "GCONV_PATH"
                                | "ICU_DATA"
                                | "SSLKEYLOGFILE"
                                | "TZDIR"
                                | "LOCPATH"
                                | "GETCONF_DIR"
                                | "HOSTALIASES"
                                | "RESOLV_HOST_CONF"
                                | "NLSPATH"
                        )
                        && !key.contains(['=', '\0'])
                        && !value.contains('\0'),
                    "unsupported managed launch environment override"
                );
                self.launch_environment.insert(key.clone(), value.clone());
            }
        }
        Ok(())
    }
    fn freeze_projection(
        &self,
        launch: &str,
        model: Option<&str>,
        contract: &ManagedRunContract,
        input: &ManagedProjectionInput,
    ) -> Result<ToolProjection> {
        use crate::command::{canonical_json_digest, write_canonical_json};
        let runtime = &input.runtime;
        let expected_kind = match self.target {
            CospanTarget::Codex => AdapterKind::CodexCli,
            CospanTarget::Dsh => AdapterKind::DeepseekHarness,
            _ => anyhow::bail!("unsupported projected managed target"),
        };
        ensure!(
            cfg!(target_os = "linux")
                && runtime.adapter_kind == expected_kind
                && runtime.permissions.adapter_kind == expected_kind
                && runtime.permissions.schema_version == 1
                && !contract.readonly
                && contract.native_session_id.is_none()
                && matches!(contract.tool_projection, ToolProjection::None)
                && runtime
                    .custom_api
                    .as_ref()
                    .is_none_or(|api| api.configuration.kind() == runtime.adapter_kind
                        && matches!(
                            api.configuration.mode(),
                            Some(
                                crate::runtime_custom_api::ConnectionMode::OfficialLogin
                                    | crate::runtime_custom_api::ConnectionMode::CustomApi
                            )
                        ))
                && runtime.pi_purge.is_none()
                && runtime
                    .camp_fast
                    .as_ref()
                    .is_none_or(|fast| fast.fast_override.is_none())
                && runtime
                    .model
                    .options
                    .as_object()
                    .is_some_and(|options| options.is_empty()),
            "unsupported managed runtime configuration"
        );
        // A frozen native connection is evidence only while it is still the live one.
        let mut native_connection_identity = None;
        if let Some(api) = &runtime.custom_api {
            api.assert_current()?;
            if api.configuration.mode()
                == Some(crate::runtime_custom_api::ConnectionMode::CustomApi)
            {
                // `assert_current` treats an unreadable native file as unknown. A CustomApi
                // freeze must prove the exact connection it launches, so read it explicitly.
                let current = crate::runtime_custom_api::native::read(&api.context, None)
                    .context("frozen CustomApi native configuration is unreadable")?;
                ensure!(
                    current.connection_revision == api.native_revision,
                    "frozen CustomApi native configuration has changed"
                );
                ensure!(
                    current.configuration.kind() == runtime.adapter_kind
                        && current.configuration.mode()
                            == Some(crate::runtime_custom_api::ConnectionMode::CustomApi),
                    "frozen CustomApi mode is no longer selected"
                );
                // The launch environment may only confirm the frozen connection: it can never
                // re-point the native home or substitute another credential.
                let frozen_key = api.key()?;
                if let Some(overlay_home) = self.launch_environment.get("CODEX_HOME") {
                    ensure!(
                        Path::new(overlay_home).canonicalize()?
                            == api.context.directory.canonicalize()?,
                        "managed launch CODEX_HOME does not match the frozen native connection"
                    );
                }
                if let crate::runtime_custom_api::native::CredentialSource::Environment { name } =
                    &api.credential_source
                {
                    if let Some(overlay_key) = self.launch_environment.get(name) {
                        ensure!(
                            Some(overlay_key.as_str()) == frozen_key.as_deref(),
                            "managed launch credential override does not match the frozen native connection"
                        );
                    }
                }
                // Only the normalized digest enters the manifest, never the credential.
                let identity = api.identity()?;
                let identity = match identity.strip_prefix("sha256:") {
                    Some(digest) => digest.to_owned(),
                    None => identity,
                };
                ensure!(
                    valid_sha256(&identity),
                    "frozen native connection identity is not a sha256 digest"
                );
                native_connection_identity = Some(identity);
            }
        }
        ensure!(
            runtime.permissions.values
                == json!({"sandbox_mode":"workspace-write","approval_policy":"never"}),
            "managed projection requires exact workspace-write/never permissions"
        );
        ensure!(
            Path::new(&runtime.executable_path) == contract.executable_path
                && runtime.executable_fingerprint
                    == format!("sha256:{}", contract.executable_sha256)
                && valid_sha256(&contract.executable_sha256),
            "frozen runtime executable mismatch"
        );
        for directory in &self.tool_dirs {
            ensure!(
                directory.canonicalize()? == *directory
                    && directory.is_dir()
                    && !directory.starts_with(&self.workspace),
                "trusted tool directory changed"
            );
        }
        let executable = pinned_file(&contract.executable_path, &self.workspace)?;
        ensure!(
            executable == contract.executable_path,
            "noncanonical frozen executable"
        );
        let mut executable_digest = Sha256::new();
        io::copy(&mut fs::File::open(executable)?, &mut executable_digest)?;
        ensure!(
            format!("{:x}", executable_digest.finalize()) == contract.executable_sha256,
            "frozen executable has changed"
        );
        ensure!(
            (runtime.model.source == "runtime_default" && model.is_none())
                || (self.target == CospanTarget::Codex
                    && runtime.model.source == "explicit"
                    && model == Some(runtime.model.model_id.as_str())
                    && runtime.model.dsh_source.is_none()),
            "unsupported managed model selection"
        );
        if self.target == CospanTarget::Dsh {
            let bundle = crate::embedded_dsh::verify_embedded_dsh(
                contract
                    .executable_path
                    .parent()
                    .context("missing embedded DSH root")?,
            )?;
            ensure!(
                bundle.launcher == contract.executable_path
                    && crate::dsh::supported_version(runtime.reported_version.as_deref()),
                "managed DSH requires pinned verified embedded bundle"
            );
            ensure!(
                runtime.model.source == "runtime_default"
                    && model.is_none()
                    && runtime.model.dsh_source.is_none(),
                "managed DSH model overrides unsupported"
            );
        }
        ensure!(
            canonical_json_digest(&serde_json::to_value(&input.skills.snapshot)?)?
                == input.skills.digest,
            "frozen skill exposure digest mismatch"
        );
        for skill in &input.skills.snapshot.skills {
            ensure!(
                !matches!(skill.status.as_str(), "error" | "stale"),
                "invalid frozen skill exposure"
            );
            if skill.status == "ready" {
                let entry = Path::new(
                    skill
                        .entry_path
                        .as_deref()
                        .context("missing projected skill path")?,
                );
                ensure!(
                    entry.is_absolute() && entry.is_dir() && entry.join("SKILL.md").is_file(),
                    "missing projected skill directory"
                );
                if self.target == CospanTarget::Codex {
                    ensure!(
                        entry.starts_with(self.workspace.join(".codex/skills"))
                            || entry.starts_with(self.workspace.join(".agents/skills")),
                        "Codex skill not delivered to native workspace roots"
                    );
                }
            }
        }
        let mcp_path = pinned_file(&input.mcp.canonical_path, &self.workspace)?;
        ensure!(
            mcp_path == input.mcp.canonical_path,
            "noncanonical MCP projection"
        );
        let mcp_bytes = fs::read(mcp_path)?;
        let mcp_sha = sha256_hex(&mcp_bytes);
        ensure!(
            input.mcp.projection_digest == format!("sha256:{mcp_sha}"),
            "frozen MCP projection changed"
        );
        let mcp_file: Value = serde_json::from_slice(&mcp_bytes)?;
        ensure!(
            mcp_file["agentRunId"] == self.run
                && mcp_file["adapterKind"] == serde_json::to_value(expected_kind)?
                && mcp_file["exposure"] == serde_json::to_value(&input.mcp.snapshot)?,
            "frozen MCP source mismatch"
        );
        let ready_names: BTreeSet<_> = input
            .mcp
            .snapshot
            .servers
            .iter()
            .filter(|entry| entry.status == crate::mcp_projection::McpExposureStatus::Ready)
            .map(|entry| {
                if entry.runtime_name.is_empty() {
                    entry.name.as_str()
                } else {
                    entry.runtime_name.as_str()
                }
            })
            .collect();
        // Headless loader settlement does not make optional MCP fiber failures fatal.
        // Refuse selected servers before creating any launch artifacts or dispatching.
        ensure!(
            self.target != CospanTarget::Dsh
                || (input.mcp.servers.is_empty() && ready_names.is_empty()),
            "managed DSH selected MCP readiness unavailable"
        );
        let source_servers: BTreeMap<String, crate::mcp::McpServerDefinition> =
            serde_json::from_value(mcp_file["servers"].clone())?;
        let source_servers: BTreeMap<_, _> = source_servers
            .into_iter()
            .filter(|(name, _)| ready_names.contains(name.as_str()))
            .collect();
        ensure!(
            source_servers == input.mcp.servers,
            "frozen ready MCP server selection mismatch"
        );
        for server in input.mcp.servers.values() {
            if let crate::mcp::McpServerDefinition::Stdio { command, cwd, .. } = server {
                let command = Path::new(command);
                ensure!(
                    command.is_absolute()
                        && command.canonicalize()? == command
                        && command.is_file(),
                    "managed MCP requires a canonical absolute executable"
                );
                if let Some(cwd) = cwd {
                    let cwd = Path::new(cwd);
                    ensure!(
                        cwd.is_absolute() && cwd.canonicalize()? == cwd && cwd.is_dir(),
                        "invalid managed MCP cwd"
                    );
                }
            }
        }
        let builtin = contract
            .builtin_tool
            .as_ref()
            .context("managed projection requires bound builtin tools")?;
        let attachment = contract
            .attachment_output_root
            .as_ref()
            .context("managed projection requires attachment root")?;
        for (path, directory) in [
            (&builtin.cli_executable, false),
            (&builtin.context_path, false),
            (&builtin.run_tmp, true),
            (attachment, true),
        ] {
            ensure!(
                path.is_absolute()
                    && path.canonicalize()? == *path
                    && !path.starts_with(&self.workspace)
                    && !self.workspace.starts_with(path)
                    && if directory {
                        path.is_dir()
                    } else {
                        path.is_file()
                    },
                "invalid managed access path"
            );
        }
        let process_dir = builtin
            .context_path
            .parent()
            .context("missing builtin context parent")?;
        ensure!(
            process_dir.parent().and_then(Path::file_name)
                == Some(std::ffi::OsStr::new("builtin-tools"))
                && process_dir
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| Uuid::parse_str(name).is_ok())
                && builtin.context_path.file_name() == Some(std::ffi::OsStr::new("context.json"))
                && builtin.run_tmp == process_dir.join("run-tmp"),
            "invalid builtin process binding"
        );
        let dir = prepare_private_directory(&self.home.join("launches"))?;
        let dir = prepare_private_directory(&dir.join(launch))?;
        let write = |name: &str, value: &Value| -> Result<(PathBuf, String)> {
            let mut bytes = Vec::new();
            write_canonical_json(&mut bytes, value)?;
            ensure!(
                bytes.len() <= OUTPUT_LIMIT,
                "managed projection artifact too large"
            );
            let path = dir.join(name);
            let mut file = create_private_new_file(&path)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            Ok((path, sha256_hex(&bytes)))
        };
        let (permission_path, permission_sha) = write(
            "permission-profile.json",
            &serde_json::to_value(&runtime.permissions)?,
        )?;
        let mut args: Vec<String>;
        let mut native_patch = None;
        if self.target == CospanTarget::Codex {
            ensure!(
                input.dsh_skill_roots.is_none(),
                "unexpected DSH skill roots"
            );
            args = vec![
                "-c".into(),
                "allow_login_shell=false".into(),
                "-c".into(),
                "features.shell_snapshot=false".into(),
                "-c".into(),
                "features.memories=false".into(),
                "-c".into(),
                "memories.generate_memories=false".into(),
                "-c".into(),
                "memories.use_memories=false".into(),
                "-c".into(),
                "approval_policy=\"never\"".into(),
            ];
            let mut config = crate::codex::codex_mcp_session_config(&input.mcp.servers)?;
            config["sandbox_workspace_write"] =
                json!({"writable_roots":[attachment, &builtin.run_tmp]});
            for (key, value) in config.as_object().context("invalid native Codex config")? {
                let value: toml::Value = serde_json::from_value(value.clone())?;
                args.extend(["-c".into(), format!("{key}={value}")]);
            }
            args.extend(["app-server".into(), "--listen".into(), "stdio://".into()]);
        } else {
            let mut patch = dsh_headless_patch(&self.workspace, &[attachment, &builtin.run_tmp]);
            let roots = input
                .dsh_skill_roots
                .as_deref()
                .context("missing frozen DSH skill roots")?;
            crate::dsh::FrozenSkillRoots::decode(roots)?;
            let roots_value: Value = serde_json::from_str(roots)?;
            for root in roots_value["customSkillDirs"]
                .as_array()
                .context("invalid frozen DSH roots")?
            {
                let root = Path::new(root.as_str().context("invalid DSH root")?);
                ensure!(
                    root.canonicalize()? == root
                        && root.is_dir()
                        && !root.starts_with(&self.workspace),
                    "invalid frozen DSH skill directory"
                );
            }
            // Reuse the native skill-root patcher without the ACP startup/bootstrap rows.
            let patch_path = dir.join("loom.patch.json");
            atomic_write_private_bytes(&patch_path, &serde_json::to_vec(&patch)?)?;
            crate::dsh::configure_skill_roots(&dir, Some(roots))?;
            patch = serde_json::from_slice(&fs::read(&patch_path)?)?;
            let (path, digest) = write("native-patch.json", &patch)?;
            native_patch = Some((path.clone(), digest));
            args = vec![
                "--profile".into(),
                "headless".into(),
                "--patch".into(),
                path.to_str().context("non-UTF8 native patch path")?.into(),
                "--json".into(),
            ];
            args.push("-".into());
        }
        let (config_path, config_sha) = write("native-config.json", &json!({"args":args}))?;
        let mut manifest = json!({"schema":"cospan-native-projection:v1","target":self.target.name(),
            "runId":self.run,"executionEpoch":self.epoch,"launchId":launch,"workspace":self.workspace,
            "toolDirs":self.tool_dirs,"permissionProfilePath":permission_path,"permissionProfileSha256":permission_sha,
            "nativeConfigPath":config_path,"nativeConfigSha256":config_sha,
            "skillExposureSha256":input.skills.digest,"mcpProjectionSha256":mcp_sha,
            "builtinTools":builtin,"attachments":{"outputRoot":attachment}});
        if let Some((path, digest)) = native_patch {
            manifest["nativePatchPath"] = json!(path);
            manifest["nativePatchSha256"] = json!(digest);
        }
        if let Some(identity) = &native_connection_identity {
            manifest["nativeConnectionIdentity"] = json!(identity);
        }
        let (manifest_path, manifest_sha256) = write("tool-manifest.json", &manifest)?;
        Ok(ToolProjection::VerifiedManifest {
            manifest_path,
            manifest_sha256,
            permission_profile_sha256: permission_sha,
        })
    }
    fn verify_workspace_identity(&self) -> Result<()> {
        ensure!(
            self.workspace.canonicalize()? == self.workspace,
            "workspace identity changed"
        );
        Ok(())
    }
    fn check_workspace(&self) -> Result<()> {
        self.verify_workspace_identity()?;
        // Upstream resolves config/state from git's top level, not necessarily cwd.
        let root = self.git_probe(&["rev-parse", "--show-toplevel"], 10)?;
        ensure!(
            Path::new(std::str::from_utf8(&root)?.trim_end()).canonicalize()? == self.workspace,
            "workspace must be repository root"
        );
        // Admission rejects unsupported workspace settings. The managed CLI never
        // merges workspace layers, even if the files change after this check.
        for rel in [".cospan/config.json", "cospan.config.json"] {
            let p = self.workspace.join(rel);
            let m = match fs::symlink_metadata(&p) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
                Ok(m) => m,
            };
            ensure!(
                m.is_file() && m.len() <= 256 && p.canonicalize()? == p,
                "untrusted cospan config"
            );
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let file = options.open(&p)?;
            ensure!(file.metadata()?.is_file(), "untrusted cospan config");
            let mut bytes = Vec::new();
            file.take(257).read_to_end(&mut bytes)?;
            ensure!(bytes.len() <= 256, "untrusted cospan config");
            ensure!(
                bytes.iter().copied().find(|b| !b.is_ascii_whitespace()) == Some(b'{'),
                "workspace configuration not admitted"
            );
            let config: WorkspaceConfig = serde_json::from_slice(&bytes)
                .map_err(|_| anyhow::anyhow!("workspace configuration not admitted"))?;
            ensure!(
                config.permissions == "restricted",
                "workspace configuration not admitted"
            );
        }
        Ok(())
    }
    fn command(&self, program: &Path) -> Command {
        let mut c = Command::new(program);
        c.env_clear()
            .current_dir(&self.workspace)
            .env("PATH", &self.path)
            .env("HOME", self.home.join("user"))
            .env("TMPDIR", self.home.join("tmp"));
        #[cfg(windows)]
        {
            c.env("TEMP", self.home.join("tmp"))
                .env("TMP", self.home.join("tmp"));
            for k in ["SystemRoot", "ComSpec"] {
                if let Some(v) = std::env::var_os(k) {
                    c.env(k, v);
                }
            }
        }
        c
    }
    fn git_probe(&self, args: &[&str], seconds: u32) -> Result<Vec<u8>> {
        // Scope these settings to Core's read-only probes, not the worker or agent.
        // Keep repository config in force and never grant a safe.directory exception.
        let mut c = self.command(&self.git);
        c.env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .args(["--no-pager", "-c", "core.fsmonitor=false"])
            .args(args);
        let output = run_command(&mut c, seconds, OutputMode::Capture)?;
        ensure!(output.code == 0, "git probe exited {}", output.code);
        Ok(output.bytes)
    }
    fn git_snapshot(&self) -> Result<GitSnapshot> {
        parse_git_status(&self.git_probe(
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
                "--find-renames",
                "--",
            ],
            15,
        )?)
    }
    fn call(
        &self,
        args: Vec<OsString>,
        ok: &[i32],
        seconds: u32,
        mode: OutputMode,
    ) -> Result<CommandOutput> {
        self.verify_workspace_identity()?;
        self.invoke(args, ok, seconds, mode)
    }
    /// Runs one managed-CLI command without asserting its exit code, so a refusal can be
    /// observed, reported and evidenced instead of being collapsed into an error.
    fn call_raw(
        &self,
        args: Vec<OsString>,
        seconds: u32,
        mode: OutputMode,
    ) -> Result<CommandOutput> {
        self.verify_workspace_identity()?;
        run_command(self.cli_command().args(args), seconds, mode)
    }
    fn cli_command(&self) -> Command {
        let mut c = self.command(&self.node);
        c.envs(&self.launch_environment)
            .env("COSPAN_HOME", &self.home)
            .env("COSPAN_LOOM_MANAGED", "1")
            .env("COSPAN_CONFIG", &self.config)
            .env("COSPAN_NO_UPDATE_CHECK", "1")
            .arg(&self.entry);
        c
    }
    fn invoke(
        &self,
        args: Vec<OsString>,
        ok: &[i32],
        seconds: u32,
        mode: OutputMode,
    ) -> Result<CommandOutput> {
        let output = run_command(self.cli_command().args(args), seconds, mode)?;
        ensure!(
            ok.contains(&output.code),
            "cospan command exited {}",
            output.code
        );
        Ok(output)
    }
    fn verify(&self, h: &CospanJobHandle) -> Result<()> {
        validate_job_id(&h.id)?;
        ensure!(
            h.owner == self.owner
                && h.workspace == self.workspace
                && h.run == self.run
                && h.epoch == self.epoch
                && h.target == self.target,
            "cospan handle mismatch"
        );
        Ok(())
    }
    fn start(
        &self,
        prior: Option<&CospanJobHandle>,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
        readonly: bool,
        managed: Option<&ManagedRunContract>,
        projection: Option<&ManagedProjectionInput>,
    ) -> Result<CospanJobHandle> {
        ensure!(
            !prompt.trim().is_empty()
                && prompt.len() <= COSPAN_PROMPT_MAX_BYTES
                && (1..=COSPAN_MAX_TIMEOUT_SECONDS).contains(&timeout),
            "invalid dispatch"
        );
        let mut a = if let Some(h) = prior {
            self.verify(h)?;
            opts(["continue", "--id", &h.id])
        } else {
            opts(["send", "--to", self.target.name()])
        };
        if let Some(m) = model {
            ensure!(
                m.len() <= 120
                    && m.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                    && m.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b)),
                "invalid model"
            );
            a.extend(opts(["--model", m]));
        }
        // Allocate the identity before writing the spec; persist authority before dispatch.
        let launch_id = Uuid::new_v4().to_string();
        let mut frozen_contract = managed.cloned();
        if let Some(input) = projection {
            let contract = frozen_contract
                .as_mut()
                .context("projection requires managed contract")?;
            contract.tool_projection =
                self.freeze_projection(&launch_id, model, contract, input)?;
        }
        let managed = frozen_contract.as_ref();
        // The dispatcher reads the spec synchronously; the worker re-verifies its copy.
        let _spec_file = if let Some(contract) = managed {
            ensure!(
                matches!(self.target, CospanTarget::Codex | CospanTarget::Dsh),
                "no attested turn for this target"
            );
            ensure!(
                readonly == contract.readonly
                    && contract.input_digest == sha256_hex(prompt.as_bytes()),
                "managed input or grant mismatch"
            );
            ensure!(
                self.epoch <= 9_007_199_254_740_991,
                "epoch outside wire range"
            );
            let exe = pinned_file(&contract.executable_path, &self.workspace)?;
            ensure!(
                exe == contract.executable_path
                    && contract.executable_sha256.len() == 64
                    && contract
                        .executable_sha256
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
                "invalid frozen executable identity"
            );
            let mut digest = Sha256::new();
            io::copy(&mut fs::File::open(&exe)?, &mut digest)?;
            ensure!(
                format!("{:x}", digest.finalize()) == contract.executable_sha256,
                "frozen executable has changed"
            );
            contract.tool_projection.verify(&self.workspace)?;
            ensure!(
                matches!(
                    contract.tool_projection,
                    ToolProjection::VerifiedManifest { .. }
                ) || (contract.builtin_tool.is_none() && contract.attachment_output_root.is_none()),
                "managed tool access requires a verified projection manifest"
            );
            let mut spec = json!({"contractVersion":MANAGED_CONTRACT_VERSION,"launchId":launch_id,"toolProjection":contract.tool_projection,"runId":self.run,"executionEpoch":self.epoch,"promptSha256":contract.input_digest,"workspace":self.workspace,"model":model,"target":self.target.name(),"executablePath":exe,"executableSha256":contract.executable_sha256});
            if let Some(paths) = &contract.builtin_tool {
                spec["builtinTools"] = serde_json::to_value(paths)?;
            }
            if let Some(root) = &contract.attachment_output_root {
                spec["attachments"] = json!({"outputRoot": root});
            }
            if let Some(session) = contract.native_session_id.as_deref() {
                ensure!(native_identity(session), "invalid frozen session identity");
                spec["nativeSessionId"] = json!(session);
            }
            let dir = prepare_private_directory(&self.home.join("specs"))?;
            let file = PromptFile(dir.join(format!("{}.json", Uuid::new_v4())));
            let mut spec_out = create_private_new_file(&file.0)?;
            spec_out.write_all(&serde_json::to_vec(&spec)?)?;
            a.push("--exec-spec".into());
            a.push(file.0.as_os_str().into());
            Some(file)
        } else {
            None
        };
        let p = self.home.join("prompts").join(Uuid::new_v4().to_string());
        let mut f = create_private_new_file(&p)?;
        let p = PromptFile(p);
        f.write_all(prompt.as_bytes())?;
        drop(f);
        a.extend(opts(["--restricted", "--config"]));
        a.push(self.config.clone().into_os_string());
        if readonly {
            a.push("--readonly".into());
        }
        a.extend(opts([
            "--timeout",
            &format!("{timeout}s"),
            "--json",
            "--prompt-file",
        ]));
        a.push(p.0.clone().into_os_string());
        self.check_workspace()?;
        let before = self.git_snapshot()?;
        // Written before dispatch: a crash between spawn and receipt then leaves a
        // `pending` record, and no job id is trusted before the receipt proves it.
        let mut receipt = self.ledger.begin(
            &self.run,
            self.epoch,
            self.target,
            readonly,
            prior.map(|h| h.id.as_str()),
        )?;
        if let Some(contract) = managed {
            let old_path = self.ledger.path(&receipt.launch_id);
            receipt.launch_id = launch_id.clone();
            receipt.managed_receipt_path = Some(self.managed_receipt_path(&launch_id));
            receipt.managed = Some(ManagedLifecycleReceipt {
                contract_version: MANAGED_CONTRACT_VERSION.into(),
                stage: ManagedStage::Prepared,
                binding: ManagedBinding {
                    run_id: self.run.clone(),
                    execution_epoch: self.epoch,
                    launch_id: launch_id.clone(),
                    job_id: None,
                    native_session_id: contract.native_session_id.clone(),
                    native_turn_id: None,
                    executable_sha256: contract.executable_sha256.clone(),
                    tool_projection_sha256: contract.tool_projection.sha256()?,
                },
                acceptance: Default::default(),
                terminal: None,
                cleanup: Default::default(),
            });
            self.ledger.write(&receipt)?;
            fs::remove_file(old_path)?;
        }
        let dispatched = self.invoke(a, &[0], 30, OutputMode::Capture);
        let reply = dispatched.and_then(|out| {
            let v: Value = serde_json::from_slice(&out.bytes)?;
            let id = v["job_id"].as_str().context("missing job id")?;
            validate_job_id(id)?;
            ensure!(
                v["target"] == self.target.name()
                    && v["permissions"] == "restricted"
                    && v["readonly"] == readonly,
                "unexpected job receipt"
            );
            if let Some(h) = prior {
                ensure!(
                    v["continued_from"] == h.id.as_str(),
                    "unrelated continuation"
                );
            }
            Ok(id.to_owned())
        });
        // Every error after invoke, including malformed/binding-invalid recovery
        // receipts and ledger activation failures, retains the original launch authority.
        let activated = (|| -> Result<String> {
            let id = match reply {
                Ok(id) => id,
                Err(error) if managed.is_some() => {
                    // A lost CLI reply is not proof of zero spawn. Keep the prepared ledger
                    // even if recovery times out, with a deterministic recovery point.
                    let deadline = Instant::now() + Duration::from_secs(5);
                    loop {
                        if let Ok(worker) = self.read_managed_receipt(&receipt.launch_id) {
                            if let Some(contract) = managed {
                                Self::check_binding(
                                    &worker,
                                    &self.run,
                                    self.epoch,
                                    &receipt.launch_id,
                                    None,
                                    contract,
                                )?;
                            }
                            if let Some(id) = worker.binding.job_id.as_deref() {
                                validate_job_id(id)?;
                                receipt.managed = Some(worker.clone());
                                self.ledger.write(&receipt)?;
                                break id.to_owned();
                            }
                        }
                        if Instant::now() >= deadline {
                            return Err(error).context(format!(
                                "managed launch {} remains tracked at {}",
                                receipt.launch_id,
                                self.managed_receipt_path(&receipt.launch_id).display()
                            ));
                        }
                        thread::sleep(Duration::from_millis(25));
                    }
                }
                Err(error) => return Err(error),
            };
            self.ledger.activate(&mut receipt, &id)?;
            Ok(id)
        })();
        let id = match activated {
            Ok(id) => id,
            Err(error) => {
                if let Some(contract) = managed {
                    return Err(anyhow::Error::new(ManagedLaunchUncertain {
                        receipt,
                        contract: contract.clone(),
                        before,
                    })
                    .context(error));
                }
                return Err(error);
            }
        };
        self.coordinator.register(&receipt.launch_id, &id);
        Ok(CospanJobHandle {
            owner: self.owner,
            workspace: self.workspace.clone(),
            run: self.run.clone(),
            epoch: self.epoch,
            target: self.target,
            id,
            readonly,
            managed: managed.cloned(),
            launch_id: receipt.launch_id,
            terminal_collected: Mutex::new(false),
            before,
        })
    }
    /// Preserve authority if the lifecycle owner cannot be started after dispatch.
    pub(crate) fn managed_recovery_token(
        &self,
        handle: &CospanJobHandle,
    ) -> Option<ManagedLaunchUncertain> {
        let contract = handle.managed.as_ref()?.clone();
        Some(ManagedLaunchUncertain {
            receipt: CospanReceipt {
                schema: COSPAN_RECEIPT_LEDGER_SCHEMA.into(),
                launch_id: handle.launch_id.clone(),
                owner: self.owner.to_string(),
                agent_run_id: self.run.clone(),
                execution_epoch: self.epoch,
                target: self.target.name().into(),
                readonly: handle.readonly,
                continuation_of: None,
                state: CospanReceiptState::Active,
                job_id: Some(handle.id.clone()),
                cancel: None,
                managed_receipt_path: Some(self.managed_receipt_path(&handle.launch_id)),
                managed: None,
            },
            contract,
            before: handle.before.clone(),
        })
    }
    /// Retry only this in-process launch's deterministic receipt. Missing or invalid
    /// receipts leave the token untouched and confer no job-id authority.
    pub(crate) fn recover_managed_launch(
        &self,
        pending: &mut ManagedLaunchUncertain,
    ) -> Result<CospanJobHandle> {
        let worker = self.read_managed_receipt(pending.launch_id())?;
        Self::check_binding(
            &worker,
            &self.run,
            self.epoch,
            pending.launch_id(),
            pending.receipt.job_id.as_deref(),
            &pending.contract,
        )?;
        let id = worker
            .binding
            .job_id
            .as_deref()
            .context("managed launch still has no job id")?;
        validate_job_id(id)?;
        pending.receipt.managed = Some(worker.clone());
        self.ledger.activate(&mut pending.receipt, id)?;
        self.coordinator.register(pending.launch_id(), id);
        Ok(CospanJobHandle {
            owner: self.owner,
            workspace: self.workspace.clone(),
            run: self.run.clone(),
            epoch: self.epoch,
            target: self.target,
            id: id.to_owned(),
            readonly: pending.contract.readonly,
            managed: Some(pending.contract.clone()),
            launch_id: pending.launch_id().to_owned(),
            terminal_collected: Mutex::new(false),
            // Keep the snapshot in the recovery token if owner-thread creation fails.
            before: pending.before.clone(),
        })
    }
    pub fn send(
        &self,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
        readonly: bool,
    ) -> Result<CospanJobHandle> {
        self.start(None, prompt, model, timeout, readonly, None, None)
    }
    pub fn send_managed(
        &self,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
        contract: &ManagedRunContract,
    ) -> Result<CospanJobHandle> {
        self.start(
            None,
            prompt,
            model,
            timeout,
            contract.readonly,
            Some(contract),
            None,
        )
    }
    pub(crate) fn send_projected_managed(
        &self,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
        contract: &ManagedRunContract,
        projection: &ManagedProjectionInput,
    ) -> Result<CospanJobHandle> {
        self.start(
            None,
            prompt,
            model,
            timeout,
            contract.readonly,
            Some(contract),
            Some(projection),
        )
    }
    pub(crate) fn projected_started(handle: &CospanJobHandle) -> Result<ManagedRunStarted> {
        Ok(ManagedRunStarted {
            job_id: handle.id.clone(),
            launch_id: handle.launch_id.clone(),
            tool_projection: handle
                .managed
                .as_ref()
                .context("not a managed launch")?
                .tool_projection
                .clone(),
        })
    }
    pub fn continue_job(
        &self,
        h: &CospanJobHandle,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
    ) -> Result<CospanJobHandle> {
        ensure!(
            h.managed.is_none(),
            "managed continuation requires a new frozen contract"
        );
        self.start(Some(h), prompt, model, timeout, h.readonly, None, None)
    }
    fn managed_receipt_path(&self, launch: &str) -> PathBuf {
        self.home
            .join("launches")
            .join(launch)
            .join("managed-receipt.json")
    }
    fn read_managed_receipt(&self, launch: &str) -> Result<ManagedLifecycleReceipt> {
        validate_launch_id(launch)?;
        let path = self.managed_receipt_path(launch);
        let bytes = self.read_managed_file(&path, 64 * 1024)?;
        let receipt: ManagedLifecycleReceipt = serde_json::from_slice(&bytes)?;
        ensure!(
            receipt.contract_version == MANAGED_CONTRACT_VERSION,
            "legacy receipts grant no v2 authority"
        );
        ensure!(
            receipt.cleanup.status != CleanupStatus::Proven
                || receipt
                    .cleanup
                    .remaining_descendants
                    .is_none_or(|count| count == 0),
            "cleanup proof reports surviving descendants"
        );
        Ok(receipt)
    }
    fn read_managed_file(&self, path: &Path, max: u64) -> Result<Vec<u8>> {
        ensure!(
            path.starts_with(&self.home),
            "managed file outside private home"
        );
        let metadata = path.symlink_metadata()?;
        ensure!(
            metadata.is_file()
                && !metadata.file_type().is_symlink()
                && metadata.len() <= max
                && path.canonicalize()? == path,
            "unsafe managed file"
        );
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take(max + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 <= max, "managed file grew beyond limit");
        Ok(bytes)
    }
    fn check_binding(
        receipt: &ManagedLifecycleReceipt,
        run: &str,
        epoch: u64,
        launch: &str,
        job: Option<&str>,
        spec: &ManagedRunContract,
    ) -> Result<()> {
        let b = &receipt.binding;
        ensure!(
            receipt.contract_version == MANAGED_CONTRACT_VERSION
                && b.run_id == run
                && b.execution_epoch == epoch
                && b.launch_id == launch
                && job.is_none_or(|job| b.job_id.as_deref() == Some(job))
                && b.executable_sha256 == spec.executable_sha256
                && b.tool_projection_sha256 == spec.tool_projection.sha256()?
                && spec
                    .native_session_id
                    .as_ref()
                    .is_none_or(|session| b.native_session_id.as_ref() == Some(session)),
            "managed receipt binding mismatch (legacy receipts grant no v2 authority)"
        );
        Ok(())
    }
    fn managed_status(&self, h: &CospanJobHandle) -> Result<Value> {
        self.verify(h)?;
        let spec = h.managed.as_ref().context("not a managed launch")?;
        let receipt = self.read_managed_receipt(&h.launch_id)?;
        Self::check_binding(&receipt, &h.run, h.epoch, &h.launch_id, Some(&h.id), spec)?;
        // Persist the exact cleanup proof before any caller can release a fence.
        let mut ledger =
            prove_owned_job(&self.ledger, &self.recovery_scope(), &h.launch_id, &h.id)?;
        ledger.managed = Some(receipt.clone());
        self.ledger.write(&ledger)?;
        Ok(serde_json::to_value(receipt)?)
    }
    fn checked_acceptance(
        h: &CospanJobHandle,
        status: &Value,
    ) -> Result<Option<ManagedNativeAcceptance>> {
        let spec = h.managed.as_ref().context("not a managed launch")?;
        let receipt: ManagedLifecycleReceipt = serde_json::from_value(status.clone())?;
        Self::check_binding(&receipt, &h.run, h.epoch, &h.launch_id, Some(&h.id), spec)?;
        let accept = &receipt.acceptance;
        if !accept.proven {
            return Ok(None);
        }
        let session = accept
            .native_session_id
            .as_deref()
            .context("missing native session")?;
        let turn = accept
            .native_turn_id
            .as_deref()
            .context("missing native turn")?;
        ensure!(
            matches!(
                receipt.stage,
                ManagedStage::InputAccepted | ManagedStage::Terminal
            ) && receipt.binding.native_session_id.as_deref() == Some(session)
                && receipt.binding.native_turn_id.as_deref() == Some(turn)
                && accept.input_sha256.as_deref() == Some(spec.input_digest.as_str())
                && native_identity(session)
                && native_identity(turn),
            "managed native receipt identity mismatch"
        );
        Ok(Some(ManagedNativeAcceptance {
            native_session_id: session.into(),
            native_turn_id: turn.into(),
        }))
    }
    pub fn managed_acceptance(
        &self,
        h: &CospanJobHandle,
    ) -> Result<Option<ManagedNativeAcceptance>> {
        Self::checked_acceptance(h, &self.managed_status(h)?)
    }
    pub fn managed_final(
        &self,
        h: &CospanJobHandle,
        accepted: &ManagedNativeAcceptance,
    ) -> Result<ManagedTerminal> {
        let mut collected = h
            .terminal_collected
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        ensure!(!*collected, "managed terminal already collected");
        let status = self.managed_status(h)?;
        ensure!(
            Self::checked_acceptance(h, &status)?.as_ref() == Some(accepted),
            "no matching accepted terminal turn"
        );
        let receipt: ManagedLifecycleReceipt = serde_json::from_value(status)?;
        ensure!(
            receipt.stage == ManagedStage::Terminal,
            "managed job is not terminal"
        );
        let terminal = receipt.terminal.context("missing managed terminal")?;
        ensure!(
            terminal.final_byte_length <= OUTPUT_LIMIT as u64
                && valid_sha256(&terminal.final_sha256),
            "invalid final metadata"
        );
        let path = self
            .home
            .join("launches")
            .join(&h.launch_id)
            .join("managed-final.bin");
        ensure!(
            terminal
                .final_bytes_path
                .as_ref()
                .is_none_or(|p| *p == path),
            "unexpected managed final path"
        );
        let bytes = self.read_managed_file(&path, OUTPUT_LIMIT as u64)?;
        ensure!(
            bytes.len() as u64 == terminal.final_byte_length
                && sha256_hex(&bytes) == terminal.final_sha256,
            "managed final body identity mismatch"
        );
        *collected = true;
        Ok(ManagedTerminal {
            final_bytes: bytes,
            exit_code: terminal.exit_code,
            signal: terminal.signal,
            streams_drained: terminal.streams_drained,
            cleanup: receipt.cleanup.status,
            cleanup_receipt: receipt.cleanup,
            acceptance: accepted.clone(),
            final_sha256: terminal.final_sha256,
            truncated: terminal.truncated,
            error_code: terminal.error_code,
        })
    }
    pub(crate) fn managed_is_terminal(&self, h: &CospanJobHandle) -> Result<bool> {
        let status = self.managed_status(h)?;
        let receipt: ManagedLifecycleReceipt = serde_json::from_value(status)?;
        Ok(receipt.stage == ManagedStage::Terminal && receipt.terminal.is_some())
    }
    pub fn managed_cleanup(&self, h: &CospanJobHandle) -> Result<CleanupStatus> {
        let status = self.managed_status(h)?;
        let receipt: ManagedLifecycleReceipt = serde_json::from_value(status)?;
        Ok(receipt.cleanup.status)
    }
    /// Lifecycle-owner probe: a slow CLI cannot hold cancellation behind a 20s wait.
    pub(crate) fn observe_poll(&self, h: &CospanJobHandle) -> Result<Option<String>> {
        self.verify(h)?;
        self.verify_workspace_identity()?;
        match run_command_for(
            self.cli_command().args(opts(["observe", &h.id])),
            Duration::from_millis(500),
            OutputMode::Capture,
        ) {
            Ok(output) => {
                ensure!(
                    [0, 2, 3, 4, 5].contains(&output.code),
                    "cospan observe exited {}",
                    output.code
                );
                Ok(Some(bounded_json(&output.bytes, &self.redactor)?))
            }
            Err(error) if error.is::<CommandTimedOut>() => Ok(None),
            Err(error) => Err(error),
        }
    }
    pub fn observe(&self, h: &CospanJobHandle) -> Result<String> {
        self.verify(h)?;
        let output = self.call(
            opts(["observe", &h.id]),
            &[0, 2, 3, 4, 5],
            20,
            OutputMode::Capture,
        )?;
        bounded_json(&output.bytes, &self.redactor)
    }
    pub fn wait(&self, h: &CospanJobHandle, seconds: u32) -> Result<i32> {
        self.verify(h)?;
        ensure!(
            seconds <= COSPAN_MAX_TIMEOUT_SECONDS,
            "timeout out of range"
        );
        Ok(self
            .call(
                opts(["wait", &h.id, "--timeout", &format!("{seconds}s")]),
                &[0, 2, 3, 4, 5],
                seconds + 10,
                OutputMode::Discard,
            )?
            .code)
    }
    /// Cancels one job and settles the receipt with the state the CLI actually reported.
    /// A refused or unobserved cancellation leaves the launch active, so it stays
    /// retryable and never becomes a claimed one.
    pub fn cancel(&self, h: &CospanJobHandle) -> Result<()> {
        self.verify(h)?;
        let attempt = self.cancel_with_outcome(h)?;
        let settle_state = attempt
            .outcome
            .reported_status
            .as_deref()
            .and_then(terminal_settlement)
            .unwrap_or(CospanReceiptState::Active);
        self.ledger
            .settle_job(
                &self.recovery_scope(),
                None,
                h.id(),
                settle_state,
                Some(attempt.outcome.clone()),
            )
            .context("cospan receipt settlement failed after cancellation")?;
        if settle_state.is_terminal() {
            self.coordinator.forget(None, h.id());
        }
        ensure!(
            attempt.outcome.cli_exit == 0,
            "cospan cancel exited {}",
            attempt.outcome.cli_exit
        );
        Ok(())
    }
    fn recovery_scope(&self) -> CospanRecoveryScope<'_> {
        CospanRecoveryScope {
            owner: self.owner,
            run: &self.run,
            epoch: self.epoch,
            target: self.target,
        }
    }
    /// Cancel only an in-process launch with a matching active receipt. No database is
    /// borrowed during either subprocess. The caller serializes collection and settlement.
    pub(crate) fn cancel_owned_detached(
        &self,
        h: &CospanJobHandle,
        reason: &str,
    ) -> Result<crate::cospan_adapter::CospanDetachedCancel> {
        ensure!(
            !reason.is_empty()
                && reason.len() <= 64
                && reason
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
            "invalid cancellation reason code"
        );
        self.verify(h)?;
        let live = self.coordinator.live();
        let launch = live
            .iter()
            .find(|(_, id)| id.as_str() == h.id())
            .context("no live cospan launch authority")?
            .0;
        let scope = self.recovery_scope();
        let receipt = prove_live_job(&self.ledger, &live, &scope, launch, h.id())?;
        let attempt = self.cancel_with_outcome(h)?;
        let settlement = attempt
            .outcome
            .reported_status
            .as_deref()
            .and_then(terminal_settlement);
        let cleanup = if h.managed.is_some() {
            self.managed_cleanup(h).unwrap_or(CleanupStatus::Unproven)
        } else {
            // Legacy CLI terminal vocabulary is not a descendant-reaping proof.
            CleanupStatus::Unproven
        };
        let settled = self.ledger.settle_job(
            &scope,
            Some(launch),
            h.id(),
            if cleanup == CleanupStatus::Proven {
                settlement.unwrap_or(CospanReceiptState::Active)
            } else {
                CospanReceiptState::Active
            },
            Some(attempt.outcome.clone()),
        );
        let terminal = settlement.is_some() && matches!(settled, Ok(true));
        if terminal && cleanup == CleanupStatus::Proven {
            self.coordinator.forget(Some(launch), h.id());
        }
        let mut payload = runtime_action_payload(&receipt, &attempt.outcome, reason);
        payload["cleanup"] = json!({"status": cleanup});
        payload["title"] = json!("cospan cancellation attempt");
        payload["summary"] = json!(format!(
            "cospan cancel for job {} exited {}; reported state: {}",
            h.id(),
            attempt.outcome.cli_exit,
            attempt
                .outcome
                .reported_status
                .as_deref()
                .unwrap_or("unknown")
        ));
        Ok(crate::cospan_adapter::CospanDetachedCancel {
            run: self.run.clone(),
            epoch: self.epoch.try_into()?,
            terminal,
            accepted: attempt.outcome.cli_exit == 0,
            payload,
            settlement_failed: !matches!(settled, Ok(true)),
            cleanup,
        })
    }
    /// Report-only inventory of this client's ledger. It never runs the managed CLI and
    /// never makes a post-restart cancellation claim: an `active` receipt without live
    /// launch authority is reported as `UnconfirmedAfterRestart`, never as actionable.
    pub fn recover(&self) -> Result<CospanRecoveryReport> {
        let scope = self.recovery_scope();
        let live = self.coordinator.live();
        Ok(CospanRecoveryReport {
            entries: self
                .ledger
                .scan()?
                .into_iter()
                .map(|entry| classify_receipt(&scope, &live, entry, &self.redactor))
                .collect(),
        })
    }
    /// Cancels only the launches this process still holds live authority for. Each
    /// candidate needs both the exact (launch, job) pair it registered live and the
    /// matching active receipt; a receipt alone, a remembered id alone or a post-restart
    /// leftover is reported and never cancelled. The `runtime.action` record states the
    /// observed outcome instead of a completion, and per-job settle or evidence errors are
    /// reported without discarding the other jobs' outcomes.
    pub fn cancel_run(
        &self,
        database: &mut Database,
        blob_store: &ManagedBlobStore,
        reason_code: &str,
    ) -> Result<CospanCancellationReport> {
        ensure!(
            !reason_code.is_empty()
                && reason_code.len() <= 64
                && reason_code
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
            "invalid cancellation reason code"
        );
        let scope = self.recovery_scope();
        let live = self.coordinator.live();
        let mut report = CospanCancellationReport {
            report_only: self.recover()?.report_only().cloned().collect(),
            ..CospanCancellationReport::default()
        };
        for (launch_id, job_id) in &live {
            let receipt = match prove_live_job(&self.ledger, &live, &scope, launch_id, job_id) {
                Ok(receipt) => receipt,
                Err(error) => {
                    report
                        .report_only
                        .push(self.unproven_entry(Some(launch_id), job_id, &error));
                    continue;
                }
            };
            let handle = match self.proven_handle(&receipt) {
                Ok(handle) => handle,
                Err(error) => {
                    report.failed.push(CospanCancellation {
                        launch_id: launch_id.clone(),
                        job_id: job_id.clone(),
                        reported_status: None,
                        runtime_action_sequence: None,
                        cancel_failure: Some(self.detail(&error)),
                        settle_failure: None,
                        evidence_failure: None,
                    });
                    continue;
                }
            };
            let attempt = match self.cancel_with_outcome(&handle) {
                Ok(attempt) => attempt,
                Err(error) => {
                    // Nothing ran, so there is no exited cancellation to evidence: the
                    // outcome stays unknown instead of being invented.
                    report.failed.push(CospanCancellation {
                        launch_id: launch_id.clone(),
                        job_id: job_id.clone(),
                        reported_status: None,
                        runtime_action_sequence: None,
                        cancel_failure: Some(self.detail(&error)),
                        settle_failure: None,
                        evidence_failure: None,
                    });
                    continue;
                }
            };
            let mut cancellation = CospanCancellation {
                launch_id: launch_id.clone(),
                job_id: job_id.clone(),
                reported_status: attempt.outcome.reported_status.clone(),
                runtime_action_sequence: None,
                cancel_failure: attempt
                    .failure
                    .as_deref()
                    .map(|failure| self.detail(&failure)),
                settle_failure: None,
                evidence_failure: None,
            };
            // Durable evidence of what was actually observed, accepted or refused. A fence
            // refusal is `None` with no failure, a write error is reported and the loop
            // continues so the other jobs keep their own outcomes.
            match record_cancel_runtime_action(
                database,
                blob_store,
                &receipt,
                &attempt.outcome,
                reason_code,
            ) {
                Ok(sequence) => cancellation.runtime_action_sequence = sequence,
                Err(error) => cancellation.evidence_failure = Some(self.detail(&error)),
            }
            // Settle only on an observed terminal state; anything else keeps the receipt
            // `active` with the recorded outcome so a retry is still possible.
            let settle_state = attempt
                .outcome
                .reported_status
                .as_deref()
                .and_then(terminal_settlement)
                .unwrap_or(CospanReceiptState::Active);
            if let Err(error) = self.ledger.settle_job(
                &scope,
                Some(launch_id),
                job_id,
                settle_state,
                Some(attempt.outcome.clone()),
            ) {
                cancellation.settle_failure = Some(self.detail(&error));
            }
            if settle_state.is_terminal() && cancellation.settle_failure.is_none() {
                self.coordinator.forget(Some(launch_id), job_id);
            }
            if attempt.outcome.cli_exit == 0 {
                report.canceled.push(cancellation);
            } else {
                report.failed.push(cancellation);
            }
        }
        Ok(report)
    }
    /// Builds a handle only from a proven ledger receipt. It never deserializes a handle
    /// and never reads a workspace-provided id; every binding is re-checked here.
    fn proven_handle(&self, receipt: &CospanReceipt) -> Result<CospanJobHandle> {
        let job_id = receipt.job_id.clone().context("receipt has no job id")?;
        validate_job_id(&job_id)?;
        ensure!(
            self.recovery_scope().matches(receipt),
            "cospan receipt mismatch"
        );
        Ok(CospanJobHandle {
            owner: self.owner,
            run: self.run.clone(),
            epoch: self.epoch,
            workspace: self.workspace.clone(),
            target: self.target,
            id: job_id,
            readonly: receipt.readonly,
            managed: None, // Recovery receipts authorize cleanup only, never native settlement.
            launch_id: receipt.launch_id.clone(),
            terminal_collected: Mutex::new(false),
            // Recovery only cancels; it never collects file-change evidence.
            before: GitSnapshot::new(),
        })
    }
    /// Cancels one proven handle and returns what the CLI actually reported. The cancel
    /// command's exit code is observed rather than asserted, so a refusal is evidenced
    /// instead of collapsed into an error; the status probe accepts non-terminal states
    /// because cancellation is asynchronous.
    fn cancel_with_outcome(&self, h: &CospanJobHandle) -> Result<CospanCancelAttempt> {
        self.verify(h)?;
        let cancel = self.call_raw(opts(["cancel", &h.id]), 30, OutputMode::Discard)?;
        let failure = (cancel.code != 0).then(|| format!("cospan cancel exited {}", cancel.code));
        let reported = match self.call_raw(opts(["status", &h.id]), 15, OutputMode::Capture) {
            Ok(output) if matches!(output.code, 0 | 3 | 4 | 5) => {
                serde_json::from_slice::<Value>(&output.bytes)
                    .ok()
                    .filter(|value| value["id"] == h.id.as_str())
                    .and_then(|value| value["status"].as_str().map(|state| bound(state, 64)))
            }
            // An unobserved state stays unknown; it is never assumed terminal.
            _ => None,
        };
        Ok(CospanCancelAttempt {
            failure,
            outcome: CospanCancelOutcome {
                cli_exit: cancel.code,
                reported_status: reported,
            },
        })
    }
    fn detail(&self, detail: &dyn std::fmt::Display) -> String {
        redact(
            &detail.to_string(),
            &self.redactor,
            RECOVERY_DETAIL_MAX_BYTES,
        )
    }
    fn unproven_entry(
        &self,
        launch_id: Option<&str>,
        job_id: &str,
        error: &anyhow::Error,
    ) -> CospanRecoveryEntry {
        CospanRecoveryEntry {
            launch_file: String::new(),
            launch_id: launch_id.map(|launch_id| redact(launch_id, &self.redactor, 64)),
            job_id: Some(redact(job_id, &self.redactor, 64)),
            state: None,
            disposition: CospanRecoveryDisposition::Uncertain,
            detail: self.detail(error),
        }
    }
    pub fn doctor(&self) -> Result<String> {
        self.check_workspace()?;
        let mut args = opts(["doctor", "--check", "--offline", "--json", "--config"]);
        args.push(self.config.clone().into_os_string());
        let output = self.call(args, &[0], 60, OutputMode::Capture)?;
        bounded_json(&output.bytes, &self.redactor)
    }
    pub fn result(&self, h: &CospanJobHandle) -> Result<CospanJobEvidence> {
        self.verify(h)?;
        ensure!(
            h.managed.is_none(),
            "managed jobs require managed_final(), not legacy result()"
        );
        let output = self.call(
            opts(["status", &h.id]),
            &[0, 3, 4, 5],
            15,
            OutputMode::Capture,
        )?;
        let status: Value = serde_json::from_slice(&output.bytes)?;
        ensure!(
            status["id"] == h.id.as_str()
                && status["target"] == h.target.name()
                && status["permissions"] == "restricted",
            "invalid job status"
        );
        let state = status["status"].as_str().context("missing state")?;
        ensure!(
            matches!(
                state,
                "done" | "error" | "attention" | "canceled" | "crashed"
            ),
            "job not terminal"
        );
        // The job is terminal, so settle the launch from the state the CLI reported and
        // drop the live entry before any collection work can fail and lose the observation.
        let settle_state =
            terminal_settlement(state).context("cospan job state is not terminal")?;
        self.ledger
            .settle_job(&self.recovery_scope(), None, h.id(), settle_state, None)
            .context("cospan receipt settlement failed before result collection")?;
        self.coordinator.forget(None, h.id());
        let after = self.git_snapshot()?;
        let paths: BTreeSet<_> = h
            .before
            .symmetric_difference(&after)
            .flat_map(|record| {
                [Some(record.path.as_slice()), record.from.as_deref()]
                    .into_iter()
                    .flatten()
            })
            .collect();
        let changed_files: Vec<_> = paths
            .iter()
            .take(50)
            .map(|p| redact(&String::from_utf8_lossy(p), &self.redactor, 256))
            .collect();
        let mut diff_stat = format!(
            "Git status window (dispatch to collection; not proof of authorship): {} path(s) with changed status records",
            paths.len()
        );
        for path in &changed_files {
            diff_stat.push('\n');
            diff_stat.extend(path.escape_debug());
        }
        let body = self.call(
            opts(["result", &h.id]),
            &[0, 3, 4, 5],
            20,
            OutputMode::Digest,
        )?;
        let evidence = CospanJobEvidence {
            schema: COSPAN_JOB_EVIDENCE_SCHEMA,
            agent_run_id: h.run.clone(),
            execution_epoch: h.epoch,
            job_id: h.id.clone(),
            target: h.target.name(),
            status: state.into(),
            session_id: status["conversation_id"]
                .as_str()
                .map(|s| redact(s, &self.redactor, 128)),
            changed_files_basis: "git_status_window_observation",
            changed_files,
            diff_stat: bound(&diff_stat, 4096),
            result_sha256: body.sha256.context("missing result digest")?,
            result_excerpt: redact(&String::from_utf8_lossy(&body.bytes), &self.redactor, 1024),
        };
        Ok(evidence)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn projected_native_configs_bind_actual_codex_and_dsh_inputs() -> Result<()> {
        use crate::{
            agent_profile::{
                AdapterPermissionConfig, FrozenAgentRuntimeConfig, ResolvedModelSelection,
            },
            mcp::McpServerDefinition,
            mcp_projection::{McpExposureSnapshot, PreparedMcpProjection},
            skill_projection::{PreparedSkillExposure, SkillExposureSnapshot},
        };
        let root = test_root("native-projection")?;
        let workspace = root.0.join("repo");
        fs::create_dir(&workspace)?;
        let builtin_dir = root
            .0
            .join("builtin-tools")
            .join(Uuid::new_v4().to_string());
        fs::create_dir_all(builtin_dir.join("run-tmp"))?;
        let cli = root.0.join("loom");
        fs::write(&cli, b"cli")?;
        fs::write(builtin_dir.join("context.json"), b"{}")?;
        let attachment = root.0.join("attachments");
        fs::create_dir(&attachment)?;
        let codex = root.0.join("codex");
        fs::write(&codex, b"codex")?;
        let dsh = crate::embedded_dsh::write_verified_test_bundle(&root.0.join("dsh-bundle"));
        for (target, kind, executable) in [
            (CospanTarget::Codex, AdapterKind::CodexCli, codex),
            (CospanTarget::Dsh, AdapterKind::DeepseekHarness, dsh),
        ] {
            let home = prepare_private_directory(&root.0.join(format!("{}-home", target.name())))?;
            let owner = Uuid::new_v4();
            let client = CospanClient {
                node: root.0.join("node"),
                entry: root.0.join("entry"),
                git: root.0.join("git"),
                path: OsString::new(),
                tool_dirs: vec![root.0.clone()],
                launch_environment: BTreeMap::new(),
                workspace: workspace.clone(),
                home,
                config: root.0.join("config"),
                owner,
                run: "run-a".into(),
                epoch: 1,
                target,
                redactor: CredentialRedactor::from_values(vec![]),
                ledger: CospanReceiptLedger::new(&root.0, owner)?,
                coordinator: CospanCancelCoordinator::new("run-a", 1),
            };
            let executable_sha256 = sha256_hex(&fs::read(&executable)?);
            let contract = ManagedRunContract {
                executable_path: executable.clone(),
                executable_sha256: executable_sha256.clone(),
                input_digest: sha256_hex(b"hello"),
                tool_projection: ToolProjection::None,
                readonly: false,
                native_session_id: None,
                builtin_tool: Some(ManagedBuiltinToolPaths {
                    cli_executable: cli.clone(),
                    context_path: builtin_dir.join("context.json"),
                    run_tmp: builtin_dir.join("run-tmp"),
                }),
                attachment_output_root: Some(attachment.clone()),
            };
            let skill_entry = workspace.join(".codex/skills/selected");
            fs::create_dir_all(&skill_entry)?;
            fs::write(skill_entry.join("SKILL.md"), b"selected skill")?;
            let mut snapshot = SkillExposureSnapshot::default();
            if target == CospanTarget::Codex {
                snapshot
                    .skills
                    .push(crate::skill_projection::SkillExposureEntry {
                        skill_id: "selected".into(),
                        name: "selected".into(),
                        revision_id: "revision".into(),
                        content_digest: sha256_hex(b"selected skill"),
                        group_key: "codex".into(),
                        delivered_via_group_key: Some("codex".into()),
                        status: "ready".into(),
                        entry_path: Some(skill_entry.to_str().unwrap().into()),
                        reason_code: None,
                        conflict_statuses: vec![],
                    });
            }
            let skills = PreparedSkillExposure {
                digest: crate::command::canonical_json_digest(&serde_json::to_value(&snapshot)?)?,
                snapshot,
            };
            let servers = BTreeMap::from([(
                "docs".into(),
                McpServerDefinition::Stdio {
                    command: cli.to_str().unwrap().into(),
                    args: vec!["serve".into()],
                    cwd: None,
                    env: BTreeMap::from([("TOKEN".into(), "private-value".into())]),
                },
            )]);
            let mut mcp_snapshot = McpExposureSnapshot::default();
            mcp_snapshot
                .servers
                .push(crate::mcp_projection::McpExposureEntry {
                    server_id: "docs-id".into(),
                    name: "docs".into(),
                    runtime_name: "docs".into(),
                    transport: "stdio".into(),
                    config_digest: "test".into(),
                    status: crate::mcp_projection::McpExposureStatus::Ready,
                    reason: None,
                });
            let mcp_path = root.0.join(format!("{}-mcp.json", target.name()));
            let mcp_bytes = serde_json::to_vec(&json!({"schemaVersion":1,"agentRunId":"run-a",
                "adapterKind":kind,"exposure":mcp_snapshot,"servers":servers}))?;
            fs::write(&mcp_path, &mcp_bytes)?;
            let mut input = ManagedProjectionInput {
                runtime: FrozenAgentRuntimeConfig {
                    environment: None,
                    custom_api: None,
                    camp_fast: None,
                    adapter_kind: kind,
                    installation_id: "installed".into(),
                    installation_generation: 1,
                    search_environment_generation: 1,
                    executable_path: executable.to_str().unwrap().into(),
                    auth_scope: "local".into(),
                    reported_version: Some(crate::embedded_dsh::EMBEDDED_DSH_VERSION.into()),
                    executable_fingerprint: format!("sha256:{executable_sha256}"),
                    capabilities: vec![],
                    protocol_version: "test".into(),
                    model: ResolvedModelSelection {
                        source: "runtime_default".into(),
                        model_id: "default".into(),
                        options: json!({}),
                        dsh_source: None,
                    },
                    permissions: AdapterPermissionConfig {
                        adapter_kind: kind,
                        schema_version: 1,
                        values: json!({"sandbox_mode":"workspace-write","approval_policy":"never"}),
                    },
                    pi_purge: None,
                    native_session_compatibility_key: None,
                    binding_compatibility_digest: None,
                    host_config_digest: None,
                    config_digest: "test".into(),
                },
                skills,
                mcp: PreparedMcpProjection {
                    snapshot: mcp_snapshot,
                    projection_digest: format!("sha256:{}", sha256_hex(&mcp_bytes)),
                    canonical_path: mcp_path,
                    servers,
                },
                dsh_skill_roots: (target == CospanTarget::Dsh)
                    .then(|| json!({"schemaVersion":1,"customSkillDirs":[]}).to_string()),
            };
            let launch = Uuid::new_v4().to_string();
            if target == CospanTarget::Dsh {
                assert_eq!(
                    client
                        .freeze_projection(&launch, None, &contract, &input)
                        .err()
                        .unwrap()
                        .to_string(),
                    "managed DSH selected MCP readiness unavailable"
                );
                assert!(!client.home.join("launches").exists());
                input.mcp.servers.clear();
                // A ready selected snapshot cannot be disguised as an empty server map.
                assert_eq!(
                    client
                        .freeze_projection(&launch, None, &contract, &input)
                        .err()
                        .unwrap()
                        .to_string(),
                    "managed DSH selected MCP readiness unavailable"
                );
                assert!(!client.home.join("launches").exists());
                input.mcp.snapshot.servers.clear();
                let bytes = serde_json::to_vec(&json!({"schemaVersion":1,"agentRunId":"run-a",
                    "adapterKind":kind,"exposure":input.mcp.snapshot,"servers":{}}))?;
                fs::write(&input.mcp.canonical_path, &bytes)?;
                input.mcp.projection_digest = format!("sha256:{}", sha256_hex(&bytes));
            }
            let projection = client.freeze_projection(&launch, None, &contract, &input)?;
            projection.verify(&workspace)?;
            let ToolProjection::VerifiedManifest {
                manifest_path,
                permission_profile_sha256,
                ..
            } = projection
            else {
                panic!("missing manifest")
            };
            let manifest: Value = serde_json::from_slice(&fs::read(&manifest_path)?)?;
            assert_eq!(manifest["schema"], "cospan-native-projection:v1");
            assert_eq!(manifest["launchId"], launch);
            assert_eq!(
                manifest["permissionProfileSha256"],
                permission_profile_sha256
            );
            assert_eq!(manifest["skillExposureSha256"], input.skills.digest);
            assert!(manifest_path.starts_with(client.home.join("launches").join(&launch)));
            let config: Value =
                serde_json::from_slice(&fs::read(manifest["nativeConfigPath"].as_str().unwrap())?)?;
            let args = config["args"].as_array().unwrap();
            if target == CospanTarget::Codex {
                assert_eq!(args.len(), 19);
                assert_eq!(
                    &args[..12],
                    json!([
                        "-c",
                        "allow_login_shell=false",
                        "-c",
                        "features.shell_snapshot=false",
                        "-c",
                        "features.memories=false",
                        "-c",
                        "memories.generate_memories=false",
                        "-c",
                        "memories.use_memories=false",
                        "-c",
                        "approval_policy=\"never\"",
                    ])
                    .as_array()
                    .unwrap()
                    .as_slice()
                );
                assert_eq!(
                    &args[16..],
                    json!(["app-server", "--listen", "stdio://"])
                        .as_array()
                        .unwrap()
                        .as_slice()
                );
                assert!(args[..16].chunks_exact(2).all(|pair| pair[0] == "-c"));
                assert!(
                    !args
                        .iter()
                        .any(|arg| matches!(arg.as_str(), Some("exec" | "--model" | "-")))
                );
                let mcp = args
                    .iter()
                    .filter_map(Value::as_str)
                    .find(|arg| arg.starts_with("mcp_servers="))
                    .unwrap();
                let parsed: toml::Value = toml::from_str(mcp)?;
                assert_eq!(
                    parsed["mcp_servers"]["docs"]["command"].as_str(),
                    cli.to_str()
                );
                assert_eq!(
                    serde_json::to_value(&parsed["mcp_servers"]["docs"]["args"])?,
                    json!(["serve"])
                );
                assert_eq!(
                    parsed["mcp_servers"]["docs"]["env"]["TOKEN"].as_str(),
                    Some("private-value")
                );
                let sandbox = args
                    .iter()
                    .filter_map(Value::as_str)
                    .find(|arg| arg.starts_with("sandbox_workspace_write="))
                    .unwrap();
                let sandbox: toml::Value = toml::from_str(sandbox)?;
                assert_eq!(
                    serde_json::to_value(&sandbox["sandbox_workspace_write"]["writable_roots"])?,
                    json!([attachment, builtin_dir.join("run-tmp")])
                );
                input.runtime.model.source = "explicit".into();
                input.runtime.model.model_id = "model-1".into();
                assert!(
                    client
                        .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                        .is_err()
                );
                assert!(
                    client
                        .freeze_projection(
                            &Uuid::new_v4().to_string(),
                            Some("other-model"),
                            &contract,
                            &input
                        )
                        .is_err()
                );
                let explicit = client.freeze_projection(
                    &Uuid::new_v4().to_string(),
                    Some("model-1"),
                    &contract,
                    &input,
                )?;
                let ToolProjection::VerifiedManifest { manifest_path, .. } = explicit else {
                    panic!("missing explicit manifest")
                };
                let explicit: Value = serde_json::from_slice(&fs::read(manifest_path)?)?;
                let explicit: Value = serde_json::from_slice(&fs::read(
                    explicit["nativeConfigPath"].as_str().unwrap(),
                )?)?;
                assert_eq!(explicit["args"], config["args"]);
                input.runtime.model.source = "runtime_default".into();
            } else {
                assert_eq!(args.last().unwrap(), "-");
                let patch_bytes = fs::read(manifest["nativePatchPath"].as_str().unwrap())?;
                assert_eq!(manifest["nativePatchSha256"], sha256_hex(&patch_bytes));
                let patch: Value = serde_json::from_slice(&patch_bytes)?;
                assert_eq!(patch[2]["id"], "permission");
                assert_eq!(patch[2]["config"]["defaultPreset"], "workspace-write-never");
                assert_eq!(
                    patch[2]["config"]["presets"]["workspace-write-never"]["sandbox"],
                    "workspace-write"
                );
                assert_eq!(
                    patch[2]["config"]["presets"]["workspace-write-never"]["approval"],
                    "never"
                );
                assert!(patch[2].get("disabled").is_none());
                assert_eq!(
                    patch[0]["config"]["additionalWritableRoots"],
                    json!([attachment, builtin_dir.join("run-tmp")])
                );
                assert!(
                    patch
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|entry| entry.get("insert").is_none())
                );
                assert!(!String::from_utf8(patch_bytes)?.contains("acpAppStartup"));
                assert!(
                    client
                        .freeze_projection(
                            &Uuid::new_v4().to_string(),
                            Some("unsupported-model"),
                            &contract,
                            &input
                        )
                        .is_err()
                );
            }
            let mut bad_contract = contract.clone();
            bad_contract.readonly = true;
            assert!(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &bad_contract, &input)
                    .is_err()
            );
            bad_contract = contract.clone();
            bad_contract.native_session_id = Some("session-1".into());
            assert!(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &bad_contract, &input)
                    .is_err()
            );
            input.runtime.permissions.values["approval_policy"] = json!("ask");
            assert!(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                    .is_err()
            );
            input.runtime.permissions.values["approval_policy"] = json!("never");
            input.runtime.model.options = json!({"reasoning_effort":"high"});
            assert!(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                    .is_err()
            );
            input.runtime.model.options = json!({});
            if target == CospanTarget::Dsh {
                let skill_root = root.0.join("dsh-skills");
                fs::create_dir(&skill_root)?;
                input.dsh_skill_roots = Some(
                    json!({"schemaVersion":1,"customSkillDirs":[skill_root],
                    "identityDigest":"a".repeat(64)})
                    .to_string(),
                );
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)?
                    .verify(&workspace)?;
            }
            if target == CospanTarget::Codex {
                input.mcp.servers.clear();
                assert!(
                    client
                        .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                        .is_err()
                );
            }
            input.mcp.snapshot.servers.clear();
            let empty_bytes = serde_json::to_vec(&json!({"schemaVersion":1,"agentRunId":"run-a",
                "adapterKind":kind,"exposure":input.mcp.snapshot,"servers":{}}))?;
            fs::write(&input.mcp.canonical_path, &empty_bytes)?;
            input.mcp.projection_digest = format!("sha256:{}", sha256_hex(&empty_bytes));
            client
                .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)?
                .verify(&workspace)?;
            fs::write(&manifest_path, b"changed")?;
            assert!(
                ToolProjection::VerifiedManifest {
                    manifest_path,
                    manifest_sha256: sha256_hex(b"not changed"),
                    permission_profile_sha256
                }
                .verify(&workspace)
                .is_err()
            );
        }
        Ok(())
    }

    // A verified CustomApi Run freezes only the connection it proved: the manifest carries
    // that normalized identity digest, and any later native change refuses before dispatch.
    #[cfg(target_os = "linux")]
    #[test]
    fn custom_api_projection_freezes_only_the_proven_native_connection() -> Result<()> {
        use crate::{
            agent_profile::{
                AdapterPermissionConfig, FrozenAgentRuntimeConfig, ResolvedModelSelection,
            },
            mcp_projection::{McpExposureSnapshot, PreparedMcpProjection},
            runtime_custom_api::{
                ConnectionMode,
                native::{self, CredentialSource, NativeContext},
            },
            skill_projection::{PreparedSkillExposure, SkillExposureSnapshot},
        };
        fn refusal(error: Option<anyhow::Error>) -> String {
            error.map(|error| error.to_string()).unwrap_or_default()
        }
        fn launch_count(home: &Path) -> usize {
            fs::read_dir(home.join("launches"))
                .map(|entries| entries.count())
                .unwrap_or(0)
        }
        let root = test_root("custom-api-projection")?;
        let workspace = root.0.join("repo");
        fs::create_dir(&workspace)?;
        let builtin_dir = root
            .0
            .join("builtin-tools")
            .join(Uuid::new_v4().to_string());
        fs::create_dir_all(builtin_dir.join("run-tmp"))?;
        let cli = root.0.join("loom");
        fs::write(&cli, b"cli")?;
        fs::write(builtin_dir.join("context.json"), b"{}")?;
        let attachment = root.0.join("attachments");
        fs::create_dir(&attachment)?;
        let codex = root.0.join("codex");
        fs::write(&codex, b"codex")?;
        let executable_sha256 = sha256_hex(&fs::read(&codex)?);
        let contract = ManagedRunContract {
            executable_path: codex.clone(),
            executable_sha256: executable_sha256.clone(),
            input_digest: sha256_hex(b"hello"),
            tool_projection: ToolProjection::None,
            readonly: false,
            native_session_id: None,
            builtin_tool: Some(ManagedBuiltinToolPaths {
                cli_executable: cli,
                context_path: builtin_dir.join("context.json"),
                run_tmp: builtin_dir.join("run-tmp"),
            }),
            attachment_output_root: Some(attachment),
        };
        let mcp_snapshot = McpExposureSnapshot::default();
        let mcp_path = root.0.join("mcp.json");
        let mcp_bytes = serde_json::to_vec(&json!({"schemaVersion":1,"agentRunId":"run-a",
            "adapterKind":AdapterKind::CodexCli,"exposure":mcp_snapshot,"servers":{}}))?;
        fs::write(&mcp_path, &mcp_bytes)?;
        let skills = SkillExposureSnapshot::default();
        let mut input = ManagedProjectionInput {
            runtime: FrozenAgentRuntimeConfig {
                environment: None,
                custom_api: None,
                camp_fast: None,
                adapter_kind: AdapterKind::CodexCli,
                installation_id: "installed".into(),
                installation_generation: 1,
                search_environment_generation: 1,
                executable_path: codex.to_str().unwrap().into(),
                auth_scope: "local".into(),
                reported_version: None,
                executable_fingerprint: format!("sha256:{executable_sha256}"),
                capabilities: vec![],
                protocol_version: "test".into(),
                model: ResolvedModelSelection {
                    source: "runtime_default".into(),
                    model_id: "default".into(),
                    options: json!({}),
                    dsh_source: None,
                },
                permissions: AdapterPermissionConfig {
                    adapter_kind: AdapterKind::CodexCli,
                    schema_version: 1,
                    values: json!({"sandbox_mode":"workspace-write","approval_policy":"never"}),
                },
                pi_purge: None,
                native_session_compatibility_key: None,
                binding_compatibility_digest: None,
                host_config_digest: None,
                config_digest: "test".into(),
            },
            skills: PreparedSkillExposure {
                digest: crate::command::canonical_json_digest(&serde_json::to_value(&skills)?)?,
                snapshot: skills,
            },
            mcp: PreparedMcpProjection {
                snapshot: mcp_snapshot,
                projection_digest: format!("sha256:{}", sha256_hex(&mcp_bytes)),
                canonical_path: mcp_path,
                servers: BTreeMap::new(),
            },
            dsh_skill_roots: None,
        };
        // A real native home whose Codex configuration selects a custom provider by env_key.
        let codex_home = prepare_private_directory(&root.0.join("codex-home"))?;
        let config_path = codex_home.join("config.toml");
        let write_native = |base_url: &str| -> Result<()> {
            fs::write(
                &config_path,
                format!(
                    "model_provider = \"octopus\"\nmodel = \"oct-model\"\n\n\
                [model_providers.octopus]\nname = \"octopus\"\nbase_url = \"{base_url}\"\n\
                env_key = \"OCT_API_KEY\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n"
                ),
            )?;
            Ok(())
        };
        write_native("https://octopus.example/v1")?;
        let api_key = "sk-fixture-native-key";
        let context = NativeContext {
            kind: AdapterKind::CodexCli,
            directory: codex_home.clone(),
            artifact_root: root.0.join("codex-artifacts"),
            launcher: None,
            codex_source: None,
            environment: BTreeMap::from([
                (
                    "CODEX_HOME".to_string(),
                    codex_home.to_string_lossy().into_owned(),
                ),
                ("OCT_API_KEY".to_string(), api_key.to_string()),
                ("HOME".to_string(), root.0.to_string_lossy().into_owned()),
            ]),
        };
        let api = native::read(&context, None)?.snapshot(&context, false);
        assert_eq!(api.configuration.mode(), Some(ConnectionMode::CustomApi));
        assert_eq!(
            api.credential_source,
            CredentialSource::Environment {
                name: "OCT_API_KEY".into()
            }
        );
        input.runtime.custom_api = Some(api.clone());
        let owner = Uuid::new_v4();
        let mut client = CospanClient {
            node: root.0.join("node"),
            entry: root.0.join("entry"),
            git: root.0.join("git"),
            path: OsString::new(),
            tool_dirs: vec![root.0.clone()],
            launch_environment: BTreeMap::new(),
            workspace: workspace.clone(),
            home: prepare_private_directory(&root.0.join("home"))?,
            config: root.0.join("config"),
            owner,
            run: "run-a".into(),
            epoch: 1,
            target: CospanTarget::Codex,
            redactor: CredentialRedactor::from_values(vec![]),
            ledger: CospanReceiptLedger::new(&root.0, owner)?,
            coordinator: CospanCancelCoordinator::new("run-a", 1),
        };
        // Missing, unreadable and drifted native configuration refuse before any projection.
        fs::remove_file(&config_path)?;
        assert!(
            client
                .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                .is_err()
        );
        fs::create_dir(&config_path)?;
        assert!(
            refusal(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                    .err()
            )
            .starts_with("frozen CustomApi native configuration is unreadable")
        );
        fs::remove_dir(&config_path)?;
        write_native("https://rotated.example/v1")?;
        assert!(
            client
                .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                .is_err()
        );
        assert_eq!(
            launch_count(&client.home),
            0,
            "a refused freeze writes no launch artifacts"
        );
        write_native("https://octopus.example/v1")?;
        // The proven connection freezes as a bare digest and never leaks the credential.
        let projection =
            client.freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)?;
        projection.verify(&workspace)?;
        let ToolProjection::VerifiedManifest { manifest_path, .. } = projection else {
            panic!("missing manifest")
        };
        let manifest_bytes = fs::read(&manifest_path)?;
        let manifest: Value = serde_json::from_slice(&manifest_bytes)?;
        let identity = api.identity()?;
        assert!(valid_sha256(&identity));
        assert_eq!(manifest["nativeConnectionIdentity"], json!(identity));
        assert!(
            !String::from_utf8(manifest_bytes)?.contains(api_key),
            "the manifest never carries the key"
        );
        let frozen_launches = launch_count(&client.home);
        // A rotated credential is not re-proven, so the freeze keeps refusing.
        let mut rotated = api.clone();
        rotated
            .context
            .environment
            .insert("OCT_API_KEY".into(), "sk-rotated-native".into());
        input.runtime.custom_api = Some(rotated);
        assert!(
            client
                .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                .is_err()
        );
        input.runtime.custom_api = Some(api.clone());
        // A launch environment may confirm the frozen connection, never re-point it.
        let outside_home = prepare_private_directory(&root.0.join("outside-codex-home"))?;
        client.launch_environment.insert(
            "CODEX_HOME".into(),
            outside_home.to_string_lossy().into_owned(),
        );
        assert_eq!(
            refusal(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                    .err()
            ),
            "managed launch CODEX_HOME does not match the frozen native connection"
        );
        client.launch_environment.insert(
            "CODEX_HOME".into(),
            codex_home.to_string_lossy().into_owned(),
        );
        client
            .launch_environment
            .insert("OCT_API_KEY".into(), "sk-rotated-overlay".into());
        assert_eq!(
            refusal(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                    .err()
            ),
            "managed launch credential override does not match the frozen native connection"
        );
        assert_eq!(
            launch_count(&client.home),
            frozen_launches,
            "refusals added no launch artifacts"
        );
        client
            .launch_environment
            .insert("OCT_API_KEY".into(), api_key.into());
        client
            .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)?
            .verify(&workspace)?;
        client.launch_environment.clear();
        // An unknown mode is not a frozen native connection at all.
        let mut unknown = api.clone();
        match &mut unknown.configuration {
            crate::runtime_custom_api::CustomApiConfiguration::Codex { mode, .. } => *mode = None,
            other => panic!("fixture native configuration is {:?}", other.kind()),
        }
        input.runtime.custom_api = Some(unknown);
        assert_eq!(
            refusal(
                client
                    .freeze_projection(&Uuid::new_v4().to_string(), None, &contract, &input)
                    .err()
            ),
            "unsupported managed runtime configuration"
        );
        Ok(())
    }

    #[test]
    fn managed_result_refuses_before_cli_or_receipt_settlement() -> Result<()> {
        let root = test_root("managed-legacy-result")?;
        let owner = Uuid::new_v4();
        let ledger = CospanReceiptLedger::new(&root.0, owner)?;
        let mut receipt = ledger.begin("run-a", 1, CospanTarget::Codex, true, None)?;
        ledger.activate(&mut receipt, "codex-1")?;
        let receipt_path = ledger.path(&receipt.launch_id);
        let receipt_before = fs::read(&receipt_path)?;
        let coordinator = CospanCancelCoordinator::new("run-a", 1);
        coordinator.register(&receipt.launch_id, "codex-1");
        let live_before = coordinator.live();
        // No CLI or Git executable exists: reaching a subprocess cannot yield the expected error.
        let client = CospanClient {
            node: root.0.join("missing-node"),
            entry: root.0.join("missing-entry"),
            git: root.0.join("missing-git"),
            path: OsString::new(),
            tool_dirs: Vec::new(),
            launch_environment: BTreeMap::new(),
            workspace: root.0.clone(),
            home: root.0.join("missing-home"),
            config: root.0.join("missing-config"),
            owner,
            run: "run-a".into(),
            epoch: 1,
            target: CospanTarget::Codex,
            redactor: CredentialRedactor::from_values(vec![]),
            ledger,
            coordinator,
        };
        let handle = CospanJobHandle {
            owner,
            run: client.run.clone(),
            epoch: client.epoch,
            workspace: client.workspace.clone(),
            target: client.target,
            id: "codex-1".into(),
            readonly: true,
            managed: Some(ManagedRunContract {
                executable_path: root.0.join("missing-provider"),
                executable_sha256: "b".repeat(64),
                input_digest: sha256_hex(b"prepared\n"),
                tool_projection: ToolProjection::None,
                readonly: true,
                native_session_id: None,
                builtin_tool: None,
                attachment_output_root: None,
            }),
            launch_id: receipt.launch_id,
            terminal_collected: Mutex::new(false),
            before: Default::default(),
        };
        assert_eq!(
            client.result(&handle).unwrap_err().to_string(),
            "managed jobs require managed_final(), not legacy result()"
        );
        assert_eq!(fs::read(receipt_path)?, receipt_before);
        assert_eq!(client.coordinator.live(), live_before);
        assert!(!*handle.terminal_collected.lock().unwrap());
        Ok(())
    }

    #[test]
    fn managed_acceptance_binds_actual_provider_turn_and_frozen_input() {
        let contract = ManagedRunContract {
            executable_path: PathBuf::from("provider"),
            executable_sha256: "b".repeat(64),
            input_digest: sha256_hex(b"prepared\n"),
            tool_projection: ToolProjection::None,
            readonly: true,
            native_session_id: Some("session-1".into()),
            builtin_tool: None,
            attachment_output_root: None,
        };
        let handle = CospanJobHandle {
            owner: Uuid::new_v4(),
            run: "run-a".into(),
            epoch: 1,
            workspace: PathBuf::new(),
            target: CospanTarget::Codex,
            id: "codex-1".into(),
            readonly: true,
            before: Default::default(),
            managed: Some(contract.clone()),
            launch_id: "launch-a".into(),
            terminal_collected: Mutex::new(false),
        };
        let status = json!({"contractVersion":MANAGED_CONTRACT_VERSION,"stage":"input_accepted",
            "binding":{"runId":"run-a","executionEpoch":1,"launchId":"launch-a","jobId":"codex-1",
                "nativeSessionId":"session-1","nativeTurnId":"turn-a",
                "executableSha256":contract.executable_sha256,"toolProjectionSha256":contract.tool_projection.sha256().unwrap()},
            "acceptance":{"proven":true,"nativeSessionId":"session-1","nativeTurnId":"turn-a","inputSha256":contract.input_digest},
            "cleanup":{"status":"pending"}});
        assert_eq!(
            CospanClient::checked_acceptance(&handle, &status)
                .unwrap()
                .unwrap()
                .native_turn_id,
            "turn-a"
        );
        assert!(CospanClient::checked_acceptance(&handle, &json!({"job_id":"codex-1"})).is_err());
        let mut pending = status.clone();
        pending["acceptance"]["proven"] = json!(false);
        assert!(
            CospanClient::checked_acceptance(&handle, &pending)
                .unwrap()
                .is_none()
        );
        for (section, key, value) in [
            ("binding", "jobId", json!("codex-2")),
            ("binding", "runId", json!("other")),
            ("binding", "executionEpoch", json!(2)),
            ("binding", "launchId", json!("other-launch")),
            ("binding", "executableSha256", json!("x")),
            ("binding", "toolProjectionSha256", json!("x")),
            ("binding", "nativeSessionId", json!("other")),
            ("binding", "nativeTurnId", json!("forged-turn")),
            ("acceptance", "inputSha256", json!("x")),
            ("acceptance", "nativeSessionId", json!("other")),
            ("acceptance", "nativeTurnId", Value::Null),
        ] {
            let mut bad = status.clone();
            bad[section][key] = value;
            assert!(
                CospanClient::checked_acceptance(&handle, &bad).is_err(),
                "{section}.{key}"
            );
        }
        let mut missing_version = status.clone();
        missing_version
            .as_object_mut()
            .unwrap()
            .remove("contractVersion");
        assert!(CospanClient::checked_acceptance(&handle, &missing_version).is_err());
        let mut legacy = status;
        legacy["contractVersion"] = json!("cospan-managed-detached:v1");
        assert!(CospanClient::checked_acceptance(&handle, &legacy).is_err());
    }

    #[test]
    fn tool_projection_v2_frozen_vectors_and_missing_manifest() {
        assert_eq!(
            ToolProjection::None.sha256().unwrap(),
            "ccdb153ae09b5eb55ab35fc90fb1a63cb2257da8039ae472e6c484c7d89ce28e"
        );
        let projection = ToolProjection::VerifiedManifest {
            manifest_path: PathBuf::from("missing-manifest"),
            manifest_sha256: "a".repeat(64),
            permission_profile_sha256: "b".repeat(64),
        };
        assert_eq!(
            projection.sha256().unwrap(),
            "4f3d711a48d0ba16f4c274dd755cdcef5683335817096d78a5d8c9b46a77400b"
        );
        assert!(projection.verify(Path::new("workspace")).is_err());
        assert!(
            serde_json::from_value::<ToolProjection>(json!({"mode":"verified_manifest"})).is_err()
        );
    }

    #[test]
    fn managed_terminal_never_promotes_incomplete_or_failed_output() {
        let success = || ManagedTerminal {
            final_bytes: b"full response".to_vec(),
            exit_code: Some(0),
            signal: None,
            streams_drained: true,
            cleanup: CleanupStatus::Unproven,
            cleanup_receipt: ManagedCleanup {
                status: CleanupStatus::Unproven,
                ..Default::default()
            },
            acceptance: ManagedNativeAcceptance {
                native_session_id: "session".into(),
                native_turn_id: "turn".into(),
            },
            final_sha256: sha256_hex(b"full response"),
            truncated: false,
            error_code: None,
        };
        success().ensure_success().unwrap();
        let mut cases = vec![
            success(),
            success(),
            success(),
            success(),
            success(),
            success(),
        ];
        cases[0].exit_code = Some(1);
        cases[1].exit_code = None;
        cases[2].signal = Some("SIGTERM".into());
        cases[3].streams_drained = false;
        cases[4].truncated = true;
        cases[5].error_code = Some("UNATTESTED_FINAL".into());
        for terminal in cases {
            assert!(terminal.ensure_success().is_err());
        }
    }

    struct TestRoot(PathBuf);
    impl Drop for TestRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn test_root(label: &str) -> Result<TestRoot> {
        let root = std::env::temp_dir().join(format!("loom-cospan-{label}-{}", Uuid::new_v4()));
        fs::create_dir(&root)?;
        Ok(TestRoot(root.canonicalize()?))
    }

    #[test]
    fn receipt_ledger_never_authorizes_unproven_records() -> Result<()> {
        let root = test_root("ledger")?;
        let owner = Uuid::new_v4();
        let private = root.0.join("private");
        fs::create_dir(&private)?;
        let ledger = CospanReceiptLedger::new(&private, owner)?;
        // R1: the records sit beside the worker's COSPAN_HOME, never inside it.
        assert_eq!(
            ledger.dir.canonicalize()?,
            private
                .join("core-ledger")
                .join(owner.to_string())
                .canonicalize()?
        );
        assert!(!ledger.dir.starts_with(private.join(owner.to_string())));
        let scope = CospanRecoveryScope {
            owner,
            run: "run-a",
            epoch: 1,
            target: CospanTarget::Codex,
        };
        let redactor = CredentialRedactor::from_values(vec![]);
        let pending = ledger.begin("run-a", 1, CospanTarget::Codex, false, None)?;
        let mut active = ledger.begin("run-a", 1, CospanTarget::Codex, true, Some("prior-job"))?;
        ledger.activate(&mut active, "codex-job-1")?;
        let mut foreign_owner = ledger.begin("run-a", 1, CospanTarget::Codex, false, None)?;
        foreign_owner.owner = Uuid::new_v4().to_string();
        ledger.activate(&mut foreign_owner, "codex-job-9")?;
        let other_run = ledger.begin("run-b", 1, CospanTarget::Codex, false, None)?;
        let other_epoch = ledger.begin("run-a", 2, CospanTarget::Codex, false, None)?;
        let mut other_target = ledger.begin("run-a", 1, CospanTarget::Claude, false, None)?;
        ledger.activate(&mut other_target, "claude-job-1")?;
        fs::write(ledger.path(&Uuid::new_v4().to_string()), br#"{"schema":"#)?;
        fs::write(ledger.dir.join("notes.json"), b"{}")?;
        fs::create_dir(ledger.dir.join(format!("{}.json", Uuid::new_v4())))?;

        let live = BTreeMap::from([(active.launch_id.clone(), "codex-job-1".to_string())]);
        let entries: Vec<_> = ledger
            .scan()?
            .into_iter()
            .map(|entry| classify_receipt(&scope, &live, entry, &redactor))
            .collect();
        let disposition = |receipt: &CospanReceipt| {
            entries
                .iter()
                .find(|entry| entry.launch_id.as_deref() == Some(receipt.launch_id.as_str()))
                .map(|entry| entry.disposition)
        };
        assert_eq!(
            disposition(&pending),
            Some(CospanRecoveryDisposition::PendingLaunch)
        );
        assert_eq!(
            disposition(&active),
            Some(CospanRecoveryDisposition::ConfirmedOwned)
        );
        assert_eq!(
            disposition(&foreign_owner),
            Some(CospanRecoveryDisposition::Foreign)
        );
        for uncertain in [&other_run, &other_epoch, &other_target] {
            assert_eq!(
                disposition(uncertain),
                Some(CospanRecoveryDisposition::Uncertain)
            );
        }
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.disposition == CospanRecoveryDisposition::Corrupt)
                .count(),
            1
        );
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.disposition == CospanRecoveryDisposition::Untrusted)
                .count(),
            2
        );

        // The receipt half alone.
        assert!(prove_owned_job(&ledger, &scope, &active.launch_id, "codex-job-1").is_ok());
        // Both halves together.
        assert!(prove_live_job(&ledger, &live, &scope, &active.launch_id, "codex-job-1").is_ok());
        for unproven in [
            "codex-job-2",
            "codex-job-404",
            "../codex-job-1",
            "codex-job-9",
        ] {
            assert!(
                prove_owned_job(&ledger, &scope, &active.launch_id, unproven).is_err(),
                "{unproven} must not be provable"
            );
            assert!(
                prove_live_job(&ledger, &live, &scope, &active.launch_id, unproven).is_err(),
                "{unproven} must not be cancellable"
            );
        }
        // Live authority naming another launch does not authorize this receipt.
        assert!(
            prove_live_job(
                &ledger,
                &BTreeMap::from([(Uuid::new_v4().to_string(), "codex-job-1".to_string())]),
                &scope,
                &active.launch_id,
                "codex-job-1"
            )
            .is_err()
        );
        // Live authority without the matching active receipt is not authority either.
        assert!(
            prove_live_job(
                &ledger,
                &BTreeMap::from([(active.launch_id.clone(), "codex-job-2".to_string())]),
                &scope,
                &active.launch_id,
                "codex-job-2"
            )
            .is_err()
        );
        assert!(
            prove_owned_job(
                &ledger,
                &CospanRecoveryScope {
                    owner: Uuid::new_v4(),
                    ..scope
                },
                &active.launch_id,
                "codex-job-1"
            )
            .is_err()
        );

        let coordinator = CospanCancelCoordinator::new("run-a", 1);
        coordinator.register(&active.launch_id, "codex-job-1");
        coordinator.register("launch-b", "codex-job-2");
        assert_eq!(
            coordinator.live(),
            BTreeMap::from([
                (active.launch_id.clone(), "codex-job-1".to_string()),
                ("launch-b".to_string(), "codex-job-2".to_string()),
            ])
        );
        // A confirmation for another launch must not forget this one.
        coordinator.forget(Some("launch-b"), "codex-job-1");
        assert_eq!(coordinator.live().len(), 2);
        coordinator.forget(Some(&active.launch_id), "codex-job-1");
        assert_eq!(
            coordinator.live(),
            BTreeMap::from([("launch-b".to_string(), "codex-job-2".to_string())])
        );

        assert!(ledger.settle_job(
            &scope,
            None,
            "codex-job-1",
            CospanReceiptState::Finished,
            None
        )?);
        assert!(!ledger.settle_job(
            &scope,
            None,
            "codex-job-404",
            CospanReceiptState::Finished,
            None
        )?);
        let settled = ledger
            .scan()?
            .into_iter()
            .map(|entry| classify_receipt(&scope, &live, entry, &redactor))
            .find(|entry| entry.launch_id.as_deref() == Some(active.launch_id.as_str()))
            .context("a settled receipt must still be reported")?;
        assert_eq!(settled.disposition, CospanRecoveryDisposition::Settled);
        assert!(settled.report_only());
        assert!(prove_owned_job(&ledger, &scope, &active.launch_id, "codex-job-1").is_err());
        Ok(())
    }

    #[test]
    fn active_receipt_without_live_authority_is_never_a_cancellation() -> Result<()> {
        let root = test_root("restart")?;
        let owner = Uuid::new_v4();
        let private = root.0.join("private");
        fs::create_dir(&private)?;
        let ledger = CospanReceiptLedger::new(&private, owner)?;
        let scope = CospanRecoveryScope {
            owner,
            run: "run-a",
            epoch: 1,
            target: CospanTarget::Codex,
        };
        let redactor = CredentialRedactor::from_values(vec![]);
        let mut active = ledger.begin("run-a", 1, CospanTarget::Codex, false, None)?;
        ledger.activate(&mut active, "codex-job-1")?;
        // A restart: the receipt survived, the live launch authority did not.
        let live = BTreeMap::new();
        let entries: Vec<_> = ledger
            .scan()?
            .into_iter()
            .map(|entry| classify_receipt(&scope, &live, entry, &redactor))
            .collect();
        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0].disposition,
            CospanRecoveryDisposition::UnconfirmedAfterRestart
        );
        assert!(entries[0].report_only());
        let recovered = CospanRecoveryReport { entries };
        assert_eq!(recovered.confirmed_owned().count(), 0);
        assert_eq!(recovered.report_only().count(), 1);
        assert!(prove_live_job(&ledger, &live, &scope, &active.launch_id, "codex-job-1").is_err());
        // The receipt still parses and still names this launch; it is simply not authority.
        assert!(prove_owned_job(&ledger, &scope, &active.launch_id, "codex-job-1").is_ok());
        Ok(())
    }

    #[test]
    fn observed_state_settles_accurately_and_a_refused_cancel_is_not_a_cancel() {
        use CospanReceiptState::*;
        for (observed, expected) in [
            ("done", Some(Finished)),
            ("canceled", Some(Canceled)),
            ("error", Some(Failed)),
            ("crashed", Some(Failed)),
            ("attention", Some(Failed)),
            ("running", None),
            ("canceling", None),
            ("queued", None),
            ("", None),
        ] {
            assert_eq!(terminal_settlement(observed), expected, "{observed}");
        }
        // A job the CLI reports as done is never recorded as a cancellation.
        assert_ne!(terminal_settlement("done"), Some(Canceled));
        assert!(Finished.is_terminal() && Canceled.is_terminal() && Failed.is_terminal());
        assert!(!Pending.is_terminal() && !Active.is_terminal());

        let receipt = CospanReceipt {
            schema: COSPAN_RECEIPT_LEDGER_SCHEMA.into(),
            launch_id: Uuid::new_v4().to_string(),
            owner: Uuid::new_v4().to_string(),
            agent_run_id: "run-a".into(),
            execution_epoch: 1,
            target: "codex".into(),
            readonly: false,
            continuation_of: None,
            state: Active,
            job_id: Some("codex-job-1".into()),
            cancel: None,
            managed_receipt_path: None,
            managed: None,
        };
        // The CLI refused the cancellation, so the evidence says so.
        let refused = CospanCancelOutcome {
            cli_exit: 7,
            reported_status: Some("running".into()),
        };
        let payload = runtime_action_payload(&receipt, &refused, "cospan_recovery_cancel");
        assert_eq!(payload["status"], "failed");
        assert_eq!(payload["output"]["cancelAccepted"], false);
        assert_eq!(payload["output"]["cliExit"], 7);
        assert_eq!(payload["output"]["reportedStatus"], "running");
        // An unobserved status stays unknown instead of becoming a claim.
        let unknown = CospanCancelOutcome {
            cli_exit: 0,
            reported_status: None,
        };
        let payload = runtime_action_payload(&receipt, &unknown, "cospan_recovery_cancel");
        assert_eq!(payload["output"]["reportedStatus"], Value::Null);
        assert_eq!(payload["output"]["cancelAccepted"], true);
        assert!(
            payload["summary"]
                .as_str()
                .is_some_and(|summary| summary.contains("unknown"))
        );
        assert_eq!(payload["status"], "failed");
        assert_ne!(payload["status"], "completed");
    }

    #[test]
    fn cancellation_evidence_passes_the_real_fence_and_reads_back() -> Result<()> {
        use rusqlite::params;
        let (mut database, directory) = crate::test_support::seeded_runtime_database_fast();
        let project_root = directory.join("cospan-project");
        fs::create_dir(&project_root)?;
        let now = "2026-02-01T00:00:00Z";
        // Same fixture shape as the file-change run suite: the camp parent row really
        // exists, so every foreign key is satisfied rather than disabled.
        database.connection().execute(
            r#"
            INSERT INTO camp(
                id, title, project_binding_kind, project_path,
                last_message_sequence, version, created_at, updated_at
            ) VALUES ('cospan-camp', 'cospan evidence', 'directory', ?1, 0, 1, ?2, ?2)
            "#,
            params![project_root.to_string_lossy().as_ref(), now],
        )?;
        database.connection().execute(
            r#"
            INSERT INTO conversation(id, camp_id, agent_id, created_at, updated_at)
            VALUES ('cospan-conversation', 'cospan-camp', 'agent_1', ?1, ?1)
            "#,
            [now],
        )?;
        database.connection().execute(
            r#"
            INSERT INTO camp_turn(
                id, camp_id, trigger_type, trigger_id, status, created_at, updated_at
            ) VALUES (
                'cospan-turn', 'cospan-camp', 'system_event',
                'cospan-trigger', 'running', ?1, ?1
            )
            "#,
            [now],
        )?;
        database.connection().execute(
            r#"
            INSERT INTO agent_run(
                id, camp_turn_id, conversation_id,
                initial_camp_context_through_sequence,
                initial_conversation_context_through_sequence,
                responsibility_key, start_reason, purpose,
                completion_role, effective_config_json, workspace_json,
                status, idempotency_key, runtime_adapter_kind, execution_epoch,
                created_at, started_at, updated_at
            ) VALUES (
                'cospan-run-1', 'cospan-turn', 'cospan-conversation', 0, 0,
                'cospan-recovery', 'initial', 'cospan cancellation evidence', 'required',
                '{"runtimeAdapter":"codex-cli"}', '{}',
                'running', 'cospan-run-1', 'codex-cli', 1, ?1, ?1, ?1
            )
            "#,
            [now],
        )?;
        let blob_store = ManagedBlobStore::new(&directory);
        let mut receipt = CospanReceipt {
            schema: COSPAN_RECEIPT_LEDGER_SCHEMA.into(),
            launch_id: Uuid::new_v4().to_string(),
            owner: Uuid::new_v4().to_string(),
            agent_run_id: "cospan-run-1".into(),
            execution_epoch: 1,
            target: "codex".into(),
            readonly: false,
            continuation_of: None,
            state: CospanReceiptState::Active,
            job_id: Some("codex-job-1".into()),
            cancel: None,
            managed_receipt_path: None,
            managed: None,
        };
        let outcome = CospanCancelOutcome {
            cli_exit: 0,
            reported_status: Some("cancelled".into()),
        };
        let sequence = record_cancel_runtime_action(
            &mut database,
            &blob_store,
            &receipt,
            &outcome,
            "cospan_recovery_cancel",
        )?
        .context("the Run and epoch fence must accept a terminal tool result")?;
        let (evidence_id, event_type, kind, phase, epoch): (String, String, String, String, i64) =
            database.connection().query_row(
                r#"
                SELECT id, event_type, kind, phase, execution_epoch
                FROM agent_run_execution_evidence
                WHERE agent_run_id = 'cospan-run-1' AND sequence = ?1
                "#,
                params![sequence],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?;
        assert_eq!(
            (event_type.as_str(), kind.as_str(), phase.as_str(), epoch),
            ("runtime.action", "tool_result", "failed", 1)
        );
        let payload = ExecutionEvidenceService.read_full_payload(
            &database,
            &blob_store,
            "cospan-camp",
            &evidence_id,
        )?;
        assert_eq!(payload["status"], "failed");
        let output: Value =
            serde_json::from_str(payload["output"].as_str().context(
                "ExecutionEvidenceService persists runtime.action output as JSON text",
            )?)?;
        assert_eq!(output["cliExit"], 0);
        assert_eq!(output["reportedStatus"], "cancelled");
        assert_eq!(output["cancelAccepted"], true);
        assert_eq!(payload["input"]["reasonCode"], "cospan_recovery_cancel");
        assert_ne!(payload["status"], "completed");

        // The unchanged fence refuses a stale epoch, and a Run that already recorded a
        // cancel request keeps its evidence closed. Both are reported as not written.
        receipt.execution_epoch = 2;
        assert!(
            record_cancel_runtime_action(
                &mut database,
                &blob_store,
                &receipt,
                &outcome,
                "cospan_recovery_cancel"
            )?
            .is_none()
        );
        receipt.execution_epoch = 1;
        database.connection().execute(
            "UPDATE agent_run SET cancel_requested_at = ?1, cancel_reason_code = 'cospan_recovery_cancel' WHERE id = 'cospan-run-1'",
            [now],
        )?;
        assert!(
            record_cancel_runtime_action(
                &mut database,
                &blob_store,
                &receipt,
                &outcome,
                "cospan_recovery_cancel"
            )?
            .is_none()
        );
        // The detached lifecycle owner must persist its actual cancel result after
        // business cancellation, without admitting ordinary late Runtime events.
        database.connection().execute(
            "UPDATE agent_run SET status = 'cancelled', cancel_requested_at = ?1, ended_at = ?1 WHERE id = 'cospan-run-1'",
            [now],
        )?;
        receipt.job_id = Some("codex-job-2".into());
        let mut payload = runtime_action_payload(&receipt, &outcome, "cancel");
        payload["cleanup"] = json!({"status":"proven"});
        let mut detached = crate::cospan_adapter::CospanDetachedCancel {
            run: receipt.agent_run_id.clone(),
            epoch: 1,
            payload,
            terminal: true,
            accepted: true,
            settlement_failed: false,
            cleanup: CleanupStatus::Proven,
        };
        let sequence =
            crate::cospan_adapter::CospanRuntimeAdapter::record_detached_cancel_evidence(
                &mut database,
                &blob_store,
                &detached,
            )?
            .context("detached cancellation evidence must survive its own cancel fence")?;
        assert_eq!(
            crate::cospan_adapter::CospanRuntimeAdapter::record_detached_cancel_evidence(
                &mut database,
                &blob_store,
                &detached,
            )?,
            Some(sequence),
            "retrying the same producer identity must be idempotent"
        );
        let evidence_id: String = database.connection().query_row(
            "SELECT id FROM agent_run_execution_evidence WHERE agent_run_id = 'cospan-run-1' AND sequence = ?1",
            [sequence],
            |row| row.get(0),
        )?;
        let payload = ExecutionEvidenceService.read_full_payload(
            &database,
            &blob_store,
            "cospan-camp",
            &evidence_id,
        )?;
        assert_eq!(payload["kind"], "cospan_cancel");
        assert_eq!(payload["sourceAuthority"], "core");
        let output: Value = serde_json::from_str(
            payload["output"]
                .as_str()
                .context("cancel output must be JSON text")?,
        )?;
        assert_eq!(output["binding"]["launchId"], receipt.launch_id);
        assert_eq!(output["cancelAccepted"], true);
        detached.epoch = 2;
        assert!(
            crate::cospan_adapter::CospanRuntimeAdapter::record_detached_cancel_evidence(
                &mut database,
                &blob_store,
                &detached,
            )?
            .is_none(),
            "a stale epoch still grants no evidence authority"
        );
        assert!(
            ExecutionEvidenceService
                .record_runtime_event(
                    &mut database,
                    &blob_store,
                    &receipt.agent_run_id,
                    1,
                    "runtime.action",
                    &runtime_action_payload(&receipt, &outcome, "cancel"),
                )?
                .is_none(),
            "ordinary late Runtime ingress must stay closed"
        );
        drop(database);
        fs::remove_dir_all(&directory)?;
        Ok(())
    }

    #[test]
    fn scope_and_ids() {
        use AdapterKind::*;
        assert_eq!(
            resolve_cospan_target(CodexCli, false),
            Ok(CospanTarget::Codex)
        );
        assert_eq!(
            resolve_cospan_target(DeepseekHarness, false),
            Ok(CospanTarget::Dsh)
        );
        assert_eq!(
            resolve_cospan_target(ClaudeCodeCli, false),
            Err(CospanPolicyError::DisabledByPolicy)
        );
        assert_eq!(
            resolve_cospan_target(ClaudeCodeCli, true),
            Ok(CospanTarget::Claude)
        );
        for kind in [Pi, AntigravityApp] {
            assert_eq!(
                resolve_cospan_target(kind, true),
                Err(CospanPolicyError::UnsupportedTarget)
            );
        }
        for bad in ["", "../x", "--unrestricted", "a\\b", "a/b", "x\ny"] {
            assert!(validate_job_id(bad).is_err());
        }
        assert!(validate_job_id("codex-123_abc").is_ok());
        assert_eq!(restricted_config()["permissions"], "restricted");
        assert_eq!(restricted_config()["updateCheck"], false);
        for target in ["codex", "dsh", "claude"] {
            assert_eq!(
                restricted_config()["defaults"][target]["permissions"],
                "restricted"
            );
        }
    }
    #[test]
    fn bounded_after_redaction() {
        let secret = ["sk-", "fixture-canary"].concat();
        let r = CredentialRedactor::from_values(vec!["opaque-canary".into()]);
        let raw = format!(
            "{secret} Bearer sensitive opaque-canary {}",
            "数".repeat(4000)
        );
        let out = redact(&raw, &r, 8192);
        assert!(out.len() <= 8192 && out.len() > 8188);
        assert!(!out.contains("canary") && !out.contains("sensitive"));

        let marker = "opaque-\"canary";
        let r = CredentialRedactor::from_values(vec![marker.into(), "!".into()]);
        let packet = json!({
            "job_id": "codex-job",
            "status": "running",
            "recent_activities": [{"output_preview": format!("{marker}\n\\quoted")}],
            "latest_text": format!("{}{}", "!".repeat(1500), "数".repeat(1000)),
        });
        let input = serde_json::to_vec(&packet).unwrap();
        assert!(input.len() < COSPAN_OBSERVATION_MAX_BYTES);
        let output = bounded_json(&input, &r).unwrap();
        assert!(output.len() <= COSPAN_OBSERVATION_MAX_BYTES);
        let parsed: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(parsed["status"], "running");
        assert_eq!(parsed["truncated"], true);
        assert_eq!(
            parsed["recent_activities"][0]["output_preview"],
            "[redacted]\n\\quoted"
        );
        let escapes = json!({"status": "running", "native": vec!["\u{1}".repeat(512); 50]});
        let output = bounded_json(&serde_json::to_vec(&escapes).unwrap(), &r).unwrap();
        assert!(output.len() <= COSPAN_OBSERVATION_MAX_BYTES);
        assert_eq!(
            serde_json::from_str::<Value>(&output).unwrap(),
            json!({"status": "running", "truncated": true})
        );
        assert!(bounded_json(br#"{"status":"running""#, &r).is_err());
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn real_vendored_cli_with_mock_codex() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let root = Fixture(std::env::temp_dir().join(format!("loom-cospan-{}", Uuid::new_v4())));
        fs::create_dir(&root.0)?;
        let ws = root.0.join("workspace");
        let bin = root.0.join("bin");
        let parent = root.0.join("private");
        for p in [&ws, &bin, &parent] {
            fs::create_dir(p)?;
        }
        fs::create_dir(ws.join(".cospan"))?;
        fs::write(
            ws.join(".cospan/config.json"),
            br#"{"permissions":"restricted"}"#,
        )?;
        fs::write(ws.join("note"), "initial\n")?;
        fs::write(ws.join("rename source.md"), "fixture rename\n")?;
        let path = std::env::var_os("PATH").context("PATH")?;
        for args in [
            vec!["init", "-q"],
            vec!["add", "."],
            vec![
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@loom.local",
                "commit",
                "-qm",
                "fixture",
            ],
        ] {
            ensure!(
                Command::new("git")
                    .env_clear()
                    .env("PATH", &path)
                    .env("HOME", &parent)
                    .args(args)
                    .current_dir(&ws)
                    .status()?
                    .success(),
                "git fixture setup"
            );
        }
        fs::write(ws.join("preexisting.md"), "outside the dispatch window\n")?;
        let node = std::env::split_paths(&path)
            .map(|p| p.join("node"))
            .find(|p| p.is_file() && p.is_absolute())
            .context("this seam requires Node on PATH")?
            .canonicalize()?;
        // Keep the extensionless mock CommonJS even when TMPDIR is inside an ESM package.
        fs::write(bin.join("package.json"), br#"{"type":"commonjs"}"#)?;
        let mock = bin.join("codex");
        fs::write(
            &mock,
            r#"#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const reportOnly = prompt.includes('REPORT_ONLY');
const mode = reportOnly ? 'read-only' : 'workspace-write';
if (!args.some(x => x.includes(mode)) || args.some(x => x.includes('bypass')) ||
    !fs.existsSync(process.env.COSPAN_HOME + '/config.json')) process.exit(8);
if (args.includes('resume') && !args.includes('loom-test-session')) process.exit(9);
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
emit({type:'thread.started', thread_id:'loom-test-session'});
if (prompt.includes('HOLD_FOR_CANCEL')) {
  setTimeout(() => process.exit(6), 45000);
} else {
  let text;
  if (reportOnly) {
    text = 'Status: DONE: fixture report only\n\n[cospan workspace delta]\n- M never-created.md\n\n' +
      'x'.repeat(2 * 1024 * 1024);
  } else {
    fs.appendFileSync('note', 'from mock codex\n');
    fs.writeFileSync('new file.md', 'fixture untracked file\n');
    text = 'Status: DONE: wrote note';
  }
  emit({type:'item.completed', item:{id:'a', type:'agent_message', text}});
  emit({type:'turn.completed', usage:{input_tokens:1, output_tokens:1}});
}
"#,
        )?;
        fs::set_permissions(&mock, fs::Permissions::from_mode(0o700))?;
        let entry =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../third-party/cospan/bin/cospan.mjs");
        let dirs = vec![
            bin,
            node.parent().unwrap().into(),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ];
        let new_client = |entry: &Path| {
            CospanClient::new(
                &node,
                entry,
                &dirs,
                &ws,
                &parent,
                "run-test",
                1,
                AdapterKind::CodexCli,
                CredentialRedactor::from_values(vec![]),
            )
        };
        let client = new_client(&entry)?;
        let other_config = ws.join("cospan.config.json");
        for config in [
            br#"{"permissions":"unrestricted"}"#.as_slice(),
            br#"{"permissions":"restricted","updateCheck":true}"#,
            br#"{"permissions":"restricted","permissions":"restricted"}"#,
            br#"["restricted"]"#,
        ] {
            fs::write(&other_config, config)?;
            let error = client
                .send("must not dispatch", None, 30, false)
                .unwrap_err();
            assert_eq!(error.to_string(), "workspace configuration not admitted");
        }
        fs::remove_file(other_config)?;

        // A harmless timer in a descendant keeps stdout open after its parent exits.
        // The Core deadline, not that timer, must decide the outcome.
        let mut inherited_pipe = client.command(&node);
        inherited_pipe.args([
            "-e",
            r#"
const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'],
      { stdio: ['ignore', 'inherit', 'ignore'] }).unref();
"#,
        ]);
        let timed_out = run_command(&mut inherited_pipe, 1, OutputMode::Capture)
            .err()
            .context("expected a timeout waiting for inherited stdout to close")?;
        assert_eq!(timed_out.to_string(), "cospan subprocess timed out");

        // Test Core's actual doctor argv without probing any installed native CLI.
        // The JS protocol fixture separately owns the real upstream offline doctor check.
        let doctor_entry = root.0.join("doctor-fixture.mjs");
        fs::write(
            &doctor_entry,
            r#"
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const flags = process.argv.slice(2);
assert.deepEqual(flags.slice(0, -1), ['doctor', '--check', '--offline', '--json', '--config']);
const config = JSON.parse(readFileSync(flags.at(-1), 'utf8'));
assert.equal(config.permissions, 'restricted');
assert.equal(config.updateCheck, false);
console.log(JSON.stringify({ contracts_ok: true, update: { skipped: true, reason: 'disabled' } }));
"#,
        )?;
        let report: Value = serde_json::from_str(&new_client(&doctor_entry)?.doctor()?)?;
        assert_eq!(report["contracts_ok"], true);
        assert_eq!(report["update"]["skipped"], true);

        let h = client.send("update note", None, 30, false)?;
        let observation = client.observe(&h)?;
        assert!(observation.len() <= COSPAN_OBSERVATION_MAX_BYTES);
        assert_eq!(
            serde_json::from_str::<Value>(&observation)?["job_id"],
            h.id()
        );
        assert_eq!(client.wait(&h, 30)?, 0);
        // A separate writer stages a rename before collection. Core sees it in the
        // window even though neither the target nor cospan observed it during execution.
        fs::rename(ws.join("rename source.md"), ws.join("renamed.md"))?;
        assert!(
            client
                .command(&client.git)
                .args(["add", "--", "note", "rename source.md", "renamed.md"])
                .status()?
                .success()
        );
        let result = client.result(&h)?;
        assert_eq!(result.session_id.as_deref(), Some("loom-test-session"));
        assert_eq!(result.status, "done");
        assert_eq!(
            result.changed_files,
            ["new file.md", "note", "rename source.md", "renamed.md"]
        );
        assert!(result.diff_stat.contains("not proof of authorship"));
        let payload = result.to_execution_evidence_payload()?;
        assert_eq!(payload["schema"], COSPAN_JOB_EVIDENCE_SCHEMA);
        assert_eq!(
            payload["changed_files_basis"],
            "git_status_window_observation"
        );
        let raw = client
            .call(opts(["result", h.id()]), &[0], 20, OutputMode::Capture)?
            .bytes;
        assert_eq!(result.result_sha256, format!("{:x}", Sha256::digest(raw)));
        let follow = client.continue_job(&h, "update note again", None, 30)?;
        assert_eq!(client.wait(&follow, 30)?, 0);
        assert_eq!(client.result(&follow)?.session_id, result.session_id);

        let reported = client.send("REPORT_ONLY", None, 30, true)?;
        assert_eq!(client.wait(&reported, 30)?, 0);
        let result = client.result(&reported)?;
        assert!(
            result.changed_files.is_empty(),
            "a textual footer is not evidence"
        );
        assert!(result.result_excerpt.len() <= 1024);
        assert!(result.result_excerpt.contains("never-created.md"));
        let full = client
            .cli_command()
            .args(["result", reported.id()])
            .output()?;
        assert!(full.status.success());
        assert!(full.stdout.len() > OUTPUT_LIMIT);
        assert_eq!(
            result.result_sha256,
            format!("{:x}", Sha256::digest(full.stdout))
        );

        let hold = client.send("HOLD_FOR_CANCEL", None, 60, false)?;
        assert_eq!(client.wait(&hold, 1)?, 2);
        let local_cfg = ws.join(".cospan/config.json");
        fs::write(
            &local_cfg,
            br#"{"defaults":{"codex":{"model":"unsupported"}}}"#,
        )?;
        client.cancel(&hold)?;
        assert_eq!(client.wait(&hold, 10)?, 4);
        fs::remove_file(local_cfg)?;
        Ok(())
    }
}
