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

fn run_command(c: &mut Command, seconds: u32, mode: OutputMode) -> Result<CommandOutput> {
    let deadline = Instant::now() + Duration::from_secs(u64::from(seconds));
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
            ensure!(Instant::now() < deadline, "cospan subprocess timed out");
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

#[derive(Eq, Ord, PartialEq, PartialOrd)]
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

#[derive(Debug, PartialEq, Eq)]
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
        let path = std::env::join_paths(dirs)?;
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
        c.env("COSPAN_HOME", &self.home)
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
        // The private file contains no credentials and is created before the receipt. The
        // dispatcher reads it synchronously; the detached worker re-verifies its pinned copy.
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
            let mut spec = json!({"schema":"loom-cospan-exec-spec:v1", "agentRunId":self.run,"executionEpoch":self.epoch,"inputDigest":contract.input_digest,"target":self.target.name(),"executablePath":exe,"executableSha256":contract.executable_sha256});
            if let Some(paths) = &contract.builtin_tool {
                spec["builtinTool"] = serde_json::to_value(paths)?;
            }
            if let Some(root) = &contract.attachment_output_root {
                spec["attachmentOutputRoot"] = serde_json::to_value(root)?;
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
        let dispatched = self.invoke(a, &[0], 30, OutputMode::Capture)?;
        let v: Value = serde_json::from_slice(&dispatched.bytes)?;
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
        self.ledger.activate(&mut receipt, id)?;
        self.coordinator.register(&receipt.launch_id, id);
        Ok(CospanJobHandle {
            owner: self.owner,
            workspace: self.workspace.clone(),
            run: self.run.clone(),
            epoch: self.epoch,
            target: self.target,
            id: id.into(),
            readonly,
            managed: managed.cloned(),
            before,
        })
    }
    pub fn send(
        &self,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
        readonly: bool,
    ) -> Result<CospanJobHandle> {
        self.start(None, prompt, model, timeout, readonly, None)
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
        )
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
        self.start(Some(h), prompt, model, timeout, h.readonly, None)
    }
    fn managed_status(&self, h: &CospanJobHandle) -> Result<Value> {
        self.verify(h)?;
        ensure!(h.managed.is_some(), "not a managed launch");
        let out = self.call(
            opts(["status", &h.id]),
            &[0, 2, 3, 4, 5],
            15,
            OutputMode::Capture,
        )?;
        let status: Value = serde_json::from_slice(&out.bytes)?;
        ensure!(
            status["id"] == h.id
                && status["target"] == h.target.name()
                && status["permissions"] == "restricted"
                && status["readonly"] == h.readonly,
            "managed status identity mismatch"
        );
        Ok(status)
    }
    fn checked_acceptance(
        h: &CospanJobHandle,
        status: &Value,
    ) -> Result<Option<ManagedNativeAcceptance>> {
        let spec = h.managed.as_ref().context("not a managed launch")?;
        let accept = &status["input_acceptance"];
        if accept.is_null() {
            return Ok(None);
        }
        let session = accept["native_session_id"]
            .as_str()
            .context("missing native session")?;
        let turn = accept["native_turn_id"]
            .as_str()
            .context("missing native turn")?;
        ensure!(
            status["verified_executable_sha256"] == spec.executable_sha256
                && status["conversation_id"] == session
                && accept["job_id"] == h.id
                && accept["agent_run_id"] == h.run
                && accept["execution_epoch"].as_u64() == Some(h.epoch)
                && accept["input_digest"] == spec.input_digest
                && native_identity(session)
                && accept["turn_id_source"] == "provider"
                && accept["provider_turn_id"] == turn
                && accept["adapter_turn_correlation"].is_null()
                && native_identity(turn)
                && spec
                    .native_session_id
                    .as_deref()
                    .is_none_or(|s| s == session)
                && matches!(
                    (h.target, accept["evidence_event"].as_str()),
                    (CospanTarget::Codex, Some("turn.started" | "turn.completed"))
                        | (CospanTarget::Dsh, Some("turn/start" | "turn/end"))
                ),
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
    ) -> Result<String> {
        let status = self.managed_status(h)?;
        ensure!(
            status["status"] == "done"
                && Self::checked_acceptance(h, &status)?.as_ref() == Some(accepted),
            "no matching accepted terminal turn"
        );
        let size = status["final_output_bytes"]
            .as_u64()
            .context("missing final byte count")?;
        ensure!(
            (1..=OUTPUT_LIMIT as u64).contains(&size),
            "invalid final size"
        );
        let out = self.call(
            opts(["result", &h.id, "--raw-final"]),
            &[0],
            20,
            OutputMode::Capture,
        )?;
        ensure!(
            out.bytes.len() as u64 == size
                && status["final_output_sha256"] == sha256_hex(&out.bytes),
            "managed final body identity mismatch"
        );
        Ok(String::from_utf8(out.bytes)?)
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
        let settled = self.ledger.settle_job(
            &scope,
            Some(launch),
            h.id(),
            settlement.unwrap_or(CospanReceiptState::Active),
            Some(attempt.outcome.clone()),
        );
        let terminal = settlement.is_some() && matches!(settled, Ok(true));
        if terminal {
            self.coordinator.forget(Some(launch), h.id());
        }
        let mut payload = runtime_action_payload(&receipt, &attempt.outcome, reason);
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

    #[test]
    fn managed_acceptance_binds_actual_provider_turn_and_frozen_input() {
        let contract = ManagedRunContract {
            executable_path: PathBuf::from("provider"),
            executable_sha256: "b".repeat(64),
            input_digest: sha256_hex(b"prepared\n"),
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
        };
        let status = json!({"verified_executable_sha256":contract.executable_sha256, "conversation_id":"session-1", "input_acceptance":{"job_id":"codex-1", "agent_run_id":"run-a", "execution_epoch":1, "input_digest":contract.input_digest, "native_session_id":"session-1", "native_turn_id":"turn-a", "provider_turn_id":"turn-a", "turn_id_source":"provider", "adapter_turn_correlation":null, "evidence_event":"turn.started"}});
        assert_eq!(
            CospanClient::checked_acceptance(&handle, &status)
                .unwrap()
                .unwrap()
                .native_turn_id,
            "turn-a"
        );
        assert!(
            CospanClient::checked_acceptance(&handle, &json!({"job_id":"codex-1"}))
                .unwrap()
                .is_none()
        );
        for (key, value) in [
            ("job_id", json!("codex-2")),
            ("agent_run_id", json!("other")),
            ("execution_epoch", json!(2)),
            ("input_digest", json!("x")),
            ("native_session_id", json!("other")),
            ("native_turn_id", Value::Null),
            ("provider_turn_id", Value::Null),
            ("turn_id_source", json!("job_correlated")),
            ("adapter_turn_correlation", json!("codex:codex-1")),
            ("evidence_event", json!("thread.started")),
        ] {
            let mut bad = status.clone();
            bad["input_acceptance"][key] = value;
            assert!(
                CospanClient::checked_acceptance(&handle, &bad).is_err(),
                "{key}"
            );
        }
        let mut bad = status;
        bad["verified_executable_sha256"] = json!("unverified");
        assert!(CospanClient::checked_acceptance(&handle, &bad).is_err());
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
