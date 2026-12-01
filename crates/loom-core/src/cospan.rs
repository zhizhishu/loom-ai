//! Device-side bridge to pinned cospan. Core must authorize the Run and its workspace
//! before constructing a client. This is not a public RPC, a scheduler or a grant.
use crate::{
    agent_profile::AdapterKind,
    platform::private_storage::{
        atomic_write_private_bytes, create_private_new_file, prepare_private_directory,
    },
    runtime_custom_api::CredentialRedactor,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const COSPAN_JOB_EVIDENCE_SCHEMA: &str = "cospan-job:v1";
pub const COSPAN_OBSERVATION_MAX_BYTES: usize = 8192;
pub const COSPAN_PROMPT_MAX_BYTES: usize = 512 * 1024;
pub const COSPAN_MAX_TIMEOUT_SECONDS: u32 = 7200;
const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
const RESULT_SCAN_BYTES: usize = 4096;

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

/// Handles cannot be deserialized or reconstructed from workspace-provided job IDs.
pub struct CospanJobHandle {
    owner: Uuid,
    run: String,
    epoch: u64,
    workspace: PathBuf,
    target: CospanTarget,
    id: String,
    readonly: bool,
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
        let receipt = self.invoke(a, &[0], 30, OutputMode::Capture)?;
        let v: Value = serde_json::from_slice(&receipt.bytes)?;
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
        Ok(CospanJobHandle {
            owner: self.owner,
            workspace: self.workspace.clone(),
            run: self.run.clone(),
            epoch: self.epoch,
            target: self.target,
            id: id.into(),
            readonly,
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
        self.start(None, prompt, model, timeout, readonly)
    }
    pub fn continue_job(
        &self,
        h: &CospanJobHandle,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
    ) -> Result<CospanJobHandle> {
        self.start(Some(h), prompt, model, timeout, h.readonly)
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
    pub fn cancel(&self, h: &CospanJobHandle) -> Result<()> {
        self.verify(h)?;
        self.call(opts(["cancel", &h.id]), &[0], 30, OutputMode::Discard)?;
        Ok(())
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
        Ok(CospanJobEvidence {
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
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
