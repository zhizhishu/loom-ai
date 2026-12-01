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
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    ffi::{OsStr, OsString},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const COSPAN_JOB_EVIDENCE_SCHEMA: &str = "cospan-job:v1";
pub const COSPAN_OBSERVATION_MAX_BYTES: usize = 8192;
pub const COSPAN_PROMPT_MAX_BYTES: usize = 512 * 1024;
pub const COSPAN_MAX_TIMEOUT_SECONDS: u32 = 7200;
const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;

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
fn sealed_config() -> Value {
    json!({"permissions":"restricted","updateCheck":false,"defaults":{"codex":{"permissions":"restricted"},"claude":{"permissions":"restricted"},"dsh":{"permissions":"restricted"}}})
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
struct PromptFile(PathBuf);
impl Drop for PromptFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Handles cannot be deserialized or reconstructed from workspace-provided job IDs.
#[derive(Debug)]
pub struct CospanJobHandle {
    owner: Uuid,
    run: String,
    epoch: u64,
    workspace: PathBuf,
    target: CospanTarget,
    id: String,
    readonly: bool,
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
    pub changed_files: Vec<String>,
    pub diff_stat: String,
    pub result_sha256: String,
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
        ensure!(!dirs.is_empty(), "missing trusted tool path");
        let path = std::env::join_paths(dirs)?;
        let owner = Uuid::new_v4();
        let home = prepare_private_directory(&parent.join(owner.to_string()))?;
        for dir in ["prompts", "user", "tmp"] {
            prepare_private_directory(&home.join(dir))?;
        }
        let config = home.join("config.json");
        atomic_write_private_bytes(&config, &serde_json::to_vec(&sealed_config())?)?;
        let c = Self {
            node,
            entry,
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
    fn check_workspace(&self) -> Result<()> {
        ensure!(
            self.workspace.canonicalize()? == self.workspace,
            "workspace identity changed"
        );
        // Upstream resolves config/state from git's top level, not necessarily cwd.
        let (n, root) = self.process(
            OsStr::new("git"),
            &opts(["rev-parse", "--show-toplevel"]),
            10,
        )?;
        ensure!(
            n == 0
                && Path::new(std::str::from_utf8(&root)?.trim_end()).canonicalize()?
                    == self.workspace,
            "workspace must be repository root"
        );
        // No repository-supplied provider mappings, binary paths or default model settings.
        for rel in [".cospan/config.json", "cospan.config.json"] {
            let p = self.workspace.join(rel);
            match fs::symlink_metadata(&p) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
                Ok(m) => {
                    ensure!(
                        m.is_file()
                            && m.len() <= 256
                            && p.canonicalize()?.starts_with(&self.workspace),
                        "untrusted cospan config"
                    );
                    let v: Value = serde_json::from_slice(&fs::read(&p)?)?;
                    ensure!(
                        v.as_object().is_some_and(|o| o.len() == 1
                            && matches!(
                                o.get("permissions").and_then(Value::as_str),
                                Some("restricted" | "unrestricted")
                            )),
                        "workspace configuration not admitted"
                    );
                }
            }
        }
        Ok(())
    }
    fn process(&self, program: &OsStr, args: &[OsString], seconds: u32) -> Result<(i32, Vec<u8>)> {
        let mut c = Command::new(program);
        c.env_clear()
            .env("PATH", &self.path)
            .env("HOME", self.home.join("user"))
            .env("COSPAN_HOME", &self.home)
            .env("COSPAN_NO_UPDATE_CHECK", "1")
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
        let mut child = c
            .current_dir(&self.workspace)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .context("failed to start cospan subprocess")?;
        let mut pipe = child.stdout.take().context("missing subprocess output")?;
        let output = thread::spawn(move || -> std::io::Result<(Vec<u8>, bool)> {
            let mut out = Vec::new();
            let mut over = false;
            let mut buf = [0u8; 8192];
            loop {
                let n = pipe.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                let take = n.min(OUTPUT_LIMIT - out.len());
                out.extend_from_slice(&buf[..take]);
                over |= take < n;
            }
            Ok((out, over))
        });
        let deadline = Instant::now() + Duration::from_secs(u64::from(seconds));
        let status = loop {
            if let Some(x) = child.try_wait()? {
                break x;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                bail!("cospan subprocess timed out");
            }
            thread::sleep(Duration::from_millis(20));
        };
        let (bytes, over) = output
            .join()
            .map_err(|_| anyhow::anyhow!("pipe reader failed"))??;
        ensure!(!over, "cospan output too large");
        Ok((status.code().unwrap_or(-1), bytes))
    }
    fn call(&self, args: Vec<OsString>, ok: &[i32], seconds: u32) -> Result<(i32, Vec<u8>)> {
        self.check_workspace()?;
        let mut argv = vec![self.entry.clone().into_os_string()];
        argv.extend(args);
        let (rc, text) = self.process(self.node.as_os_str(), &argv, seconds)?;
        ensure!(ok.contains(&rc), "cospan command exited {rc}");
        Ok((rc, text))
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
        let (_, buf) = self.call(a, &[0], 30)?;
        let v: Value = serde_json::from_slice(&buf)?;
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
        let (_, b) = self.call(opts(["observe", &h.id]), &[0, 2, 3, 4, 5], 20)?;
        Ok(redact(
            std::str::from_utf8(&b)?,
            &self.redactor,
            COSPAN_OBSERVATION_MAX_BYTES,
        ))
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
            )?
            .0)
    }
    pub fn cancel(&self, h: &CospanJobHandle) -> Result<()> {
        self.verify(h)?;
        self.call(opts(["cancel", &h.id]), &[0], 30)?;
        Ok(())
    }
    pub fn doctor(&self) -> Result<String> {
        let (_, b) = self.call(opts(["doctor", "--check"]), &[0], 60)?;
        Ok(redact(std::str::from_utf8(&b)?, &self.redactor, 8192))
    }
    pub fn result(&self, h: &CospanJobHandle) -> Result<CospanJobEvidence> {
        self.verify(h)?;
        let (_, b) = self.call(opts(["status", &h.id]), &[0, 3, 4, 5], 15)?;
        let status: Value = serde_json::from_slice(&b)?;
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
        let (_, body) = self.call(opts(["result", &h.id]), &[0, 3, 4, 5], 20)?;
        let text = std::str::from_utf8(&body)?;
        let (rc, diff) = self.process(
            OsStr::new("git"),
            &opts([
                "-c",
                "core.fsmonitor=false",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--stat",
                "--",
            ]),
            15,
        )?;
        ensure!(rc == 0, "git diff stat unavailable");
        let changed_files = text
            .rsplit_once("\n[cospan workspace delta]\n")
            .map(|(_, delta)| {
                delta
                    .lines()
                    .take(50)
                    .map_while(|l| l.strip_prefix("- "))
                    .map(|l| redact(l, &self.redactor, 256))
                    .collect()
            })
            .unwrap_or_default();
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
            changed_files,
            diff_stat: redact(&String::from_utf8_lossy(&diff), &self.redactor, 4096),
            result_sha256: format!("{:x}", Sha256::digest(&body)),
            result_excerpt: redact(text, &self.redactor, 1024),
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
        assert_eq!(sealed_config()["updateCheck"], false);
        for target in ["codex", "dsh", "claude"] {
            assert_eq!(
                sealed_config()["defaults"][target]["permissions"],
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
            br#"{"permissions":"unrestricted"}"#,
        )?;
        fs::write(ws.join("note"), "initial\n")?;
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
                    .args(args)
                    .current_dir(&ws)
                    .status()?
                    .success(),
                "git fixture setup"
            );
        }
        let node = std::env::split_paths(&std::env::var_os("PATH").context("PATH")?)
            .map(|p| p.join("node"))
            .find(|p| p.is_file() && p.is_absolute())
            .context("this seam requires Node on PATH")?
            .canonicalize()?;
        let mock = bin.join("codex");
        fs::write(
            &mock,
            r#"#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv.slice(2);const text=fs.readFileSync(0,'utf8');
if(!a.some(x=>x.includes('workspace-write'))||a.some(x=>x.includes('bypass'))||!fs.existsSync(process.env.COSPAN_HOME+'/config.json'))process.exit(8);
if(a.includes('resume')&&!a.includes('loom-test-session'))process.exit(9);
const emit=x=>console.log(JSON.stringify(x));emit({type:'thread.started',thread_id:'loom-test-session'});
if(text.includes('HOLD_FOR_CANCEL')){setTimeout(()=>process.exit(6),45000);}else{
fs.appendFileSync('note','from fake codex\n');emit({type:'item.completed',item:{id:'a',type:'agent_message',text:'Status: DONE: wrote note'}});emit({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}});}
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
        let client = CospanClient::new(
            &node,
            &entry,
            &dirs,
            &ws,
            &parent,
            "run-test",
            1,
            AdapterKind::CodexCli,
            CredentialRedactor::from_values(vec![]),
        )?;
        let h = client.send("update note", None, 30, false)?;
        assert!(client.observe(&h)?.len() <= 8192);
        assert_eq!(client.wait(&h, 30)?, 0);
        let result = client.result(&h)?;
        assert_eq!(result.session_id.as_deref(), Some("loom-test-session"));
        assert_eq!(result.status, "done");
        assert!(result.changed_files.iter().any(|p| p.contains("note")));
        assert!(result.diff_stat.contains("note"));
        assert_eq!(
            result.to_execution_evidence_payload()?["schema"],
            COSPAN_JOB_EVIDENCE_SCHEMA
        );
        let raw = client.call(opts(["result", h.id()]), &[0], 20)?.1;
        assert_eq!(result.result_sha256, format!("{:x}", Sha256::digest(raw)));
        let follow = client.continue_job(&h, "update note again", None, 30)?;
        assert_eq!(client.wait(&follow, 30)?, 0);
        assert_eq!(client.result(&follow)?.session_id, result.session_id);
        let hold = client.send("HOLD_FOR_CANCEL", None, 60, false)?;
        assert_eq!(client.wait(&hold, 1)?, 2);
        client.cancel(&hold)?;
        assert_eq!(client.wait(&hold, 10)?, 4);
        Ok(())
    }
}
