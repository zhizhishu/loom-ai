//! Process-local ownership of admitted detached transports. The registry is not an
//! admission decision or a replacement for the durable Run/epoch fence.
use crate::{
    agent_profile::AdapterKind,
    cospan::{
        CospanClient, CospanJobEvidence, CospanJobHandle, ManagedNativeAcceptance,
        ManagedRunContract, resolve_cospan_target,
    },
    db::Database,
    execution_evidence::ExecutionEvidenceService,
    managed_blob::ManagedBlobStore,
    platform::private_storage::prepare_private_directory,
    runtime_custom_api::CredentialRedactor,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

pub fn cospan_dispatch_admitted(kind: AdapterKind, opt_in: bool, claude_opt_in: bool) -> bool {
    opt_in && resolve_cospan_target(kind, claude_opt_in).is_ok()
}

#[derive(Clone, Debug)]
pub struct CospanRuntimeConfig {
    pub node: PathBuf,
    pub entry: PathBuf,
    pub tool_dirs: Vec<PathBuf>,
    pub private_parent: PathBuf,
}
impl CospanRuntimeConfig {
    pub fn from_env_for_data_dir(data_dir: &Path) -> Result<Option<Self>> {
        if std::env::var_os("LOOM_COSPAN_DISPATCH").as_deref() != Some(std::ffi::OsStr::new("1")) {
            return Ok(None);
        }
        let get = |key: &str| {
            std::env::var_os(key).with_context(|| format!("missing {key} for cospan dispatch"))
        };
        let config = Self {
            node: get("LOOM_COSPAN_NODE")?.into(),
            entry: get("LOOM_COSPAN_ENTRY")?.into(),
            tool_dirs: std::env::split_paths(&get("LOOM_COSPAN_TOOL_DIRS")?).collect(),
            private_parent: data_dir.join("cospan"),
        };
        ensure!(
            config.node.is_absolute()
                && config.entry.is_absolute()
                && config.private_parent.is_absolute()
                && !config.tool_dirs.is_empty()
                && config.tool_dirs.iter().all(|p| p.is_absolute()),
            "cospan requires explicit absolute paths"
        );
        Ok(Some(config))
    }
}

pub struct CospanRunStartRequest {
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub adapter_kind: AdapterKind,
    pub workspace: PathBuf,
    pub prompt: String,
    pub model: Option<String>,
    pub timeout_seconds: u32,
    pub readonly: bool,
}
#[derive(Debug)]
pub struct CospanDetachedCancel {
    pub(crate) run: String,
    pub(crate) epoch: i64,
    pub(crate) payload: Value,
    pub terminal: bool,
    pub accepted: bool,
    pub settlement_failed: bool,
}
struct Job {
    client: Arc<CospanClient>,
    handle: Arc<CospanJobHandle>,
    collected: bool,
}
#[derive(Default)]
struct SlotState {
    job: Option<Job>,
    stopping: bool,
    cancel_settled: bool,
}
struct Slot {
    epoch: i64,
    kind: AdapterKind,
    state: Mutex<SlotState>,
}
#[derive(Default)]
struct Registry {
    stopped: bool,
    slots: HashMap<String, Arc<Slot>>,
}
impl Registry {
    fn reserve(&mut self, id: &str, epoch: i64, kind: AdapterKind) -> Result<Arc<Slot>> {
        ensure!(!self.stopped, "cospan adapter is shutting down");
        ensure!(
            epoch > 0 && !self.slots.contains_key(id),
            "invalid epoch or run already reserved"
        );
        let slot = Arc::new(Slot {
            epoch,
            kind,
            state: Mutex::default(),
        });
        self.slots.insert(id.to_owned(), slot.clone());
        Ok(slot)
    }
    fn remove_if(&mut self, id: &str, slot: &Arc<Slot>) {
        if self.slots.get(id).is_some_and(|s| Arc::ptr_eq(s, slot)) {
            self.slots.remove(id);
        }
    }
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
#[derive(Clone)]
pub struct CospanRuntimeAdapter {
    config: CospanRuntimeConfig,
    live: Arc<Mutex<Registry>>,
}
impl CospanRuntimeAdapter {
    pub fn config(&self) -> &CospanRuntimeConfig { &self.config }

    pub fn new(config: CospanRuntimeConfig) -> Self {
        Self {
            config,
            live: Default::default(),
        }
    }
    fn slot(&self, id: &str, epoch: i64) -> Result<Arc<Slot>> {
        lock(&self.live)
            .slots
            .get(id)
            .filter(|slot| slot.epoch == epoch)
            .cloned()
            .context("no owned cospan run at this epoch")
    }
    pub fn active_adapter_kind(&self, id: &str, epoch: i64) -> Option<AdapterKind> {
        self.slot(id, epoch).ok().map(|s| s.kind)
    }
    pub fn start_agent_run(&self, req: CospanRunStartRequest) -> Result<String> {
        self.start_agent_run_redacted(req, CredentialRedactor::from_values(Vec::new()))
    }
    pub fn start_agent_run_redacted(
        &self,
        req: CospanRunStartRequest,
        redactor: CredentialRedactor,
    ) -> Result<String> {
        self.start_owned(req, redactor, None)
    }
    pub fn start_managed_run(
        &self,
        req: CospanRunStartRequest,
        redactor: CredentialRedactor,
        contract: ManagedRunContract,
    ) -> Result<String> {
        ensure!(
            req.readonly == contract.readonly,
            "cospan permission mismatch"
        );
        self.start_owned(req, redactor, Some(contract))
    }
    fn start_owned(
        &self,
        req: CospanRunStartRequest,
        redactor: CredentialRedactor,
        contract: Option<ManagedRunContract>,
    ) -> Result<String> {
        let id = &req.agent_run_id;
        let slot = lock(&self.live).reserve(id, req.execution_epoch, req.adapter_kind)?;
        let mut state = lock(&slot.state);
        let launched = (|| -> Result<Job> {
            ensure!(!state.stopping, "cospan launch stopped");
            let ws = req.workspace.canonicalize()?;
            let parent_dir = self
                .config
                .private_parent
                .parent()
                .context("cospan private parent missing")?
                .canonicalize()?;
            ensure!(
                !parent_dir.starts_with(&ws),
                "cospan private data inside workspace"
            );
            if let Ok(metadata) = self.config.private_parent.symlink_metadata() {
                ensure!(
                    metadata.is_dir()
                        && !metadata.file_type().is_symlink()
                        && !self.config.private_parent.canonicalize()?.starts_with(&ws),
                    "unsafe cospan private directory"
                );
            }
            let private = prepare_private_directory(&self.config.private_parent)?;
            let client = Arc::new(CospanClient::new(
                &self.config.node,
                &self.config.entry,
                &self.config.tool_dirs,
                &ws,
                &private,
                id,
                req.execution_epoch.try_into()?,
                req.adapter_kind,
                redactor,
            )?);
            let handle = Arc::new(match &contract {
                Some(contract) => client.send_managed(
                    &req.prompt,
                    req.model.as_deref(),
                    req.timeout_seconds,
                    contract,
                )?,
                None => client.send(
                    &req.prompt,
                    req.model.as_deref(),
                    req.timeout_seconds,
                    req.readonly,
                )?,
            });
            Ok(Job {
                client,
                handle,
                collected: false,
            })
        })();
        match launched {
            Ok(job) => {
                let job_id = job.handle.id().to_owned();
                state.job = Some(job);
                Ok(job_id)
            }
            Err(e) => {
                state.stopping = true;
                lock(&self.live).remove_if(id, &slot);
                Err(e)
            }
        }
    }
    pub fn continue_active_run(
        &self,
        id: &str,
        epoch: i64,
        prompt: &str,
        model: Option<&str>,
        timeout: u32,
    ) -> Result<String> {
        let slot = self.slot(id, epoch)?;
        let mut state = lock(&slot.state);
        ensure!(!state.stopping, "cospan run is stopping");
        let job = state.job.as_mut().context("no owned job")?;
        ensure!(job.collected, "previous cospan job has not been collected");
        let next = Arc::new(
            job.client
                .continue_job(&job.handle, prompt, model, timeout)?,
        );
        let job_id = next.id().to_owned();
        job.handle = next;
        job.collected = false;
        Ok(job_id)
    }
    fn read_job(&self, id: &str, epoch: i64) -> Result<(Arc<CospanClient>, Arc<CospanJobHandle>)> {
        let slot = self.slot(id, epoch)?;
        let state = lock(&slot.state);
        ensure!(!state.stopping, "managed job is stopping");
        let job = state.job.as_ref().context("no owned job")?;
        Ok((job.client.clone(), job.handle.clone()))
    }
    pub fn managed_acceptance(
        &self,
        id: &str,
        epoch: i64,
    ) -> Result<Option<ManagedNativeAcceptance>> {
        let (client, job) = self.read_job(id, epoch)?;
        client.managed_acceptance(&job)
    }
    pub fn managed_final(
        &self,
        id: &str,
        epoch: i64,
        accepted: &ManagedNativeAcceptance,
    ) -> Result<String> {
        let (client, job) = self.read_job(id, epoch)?;
        client.managed_final(&job, accepted)
    }
    pub fn observe_agent_run(&self, id: &str, epoch: i64) -> Result<String> {
        let slot = self.slot(id, epoch)?;
        let (client, handle) = {
            let s = lock(&slot.state);
            let j = s.job.as_ref().context("no owned job")?;
            (j.client.clone(), j.handle.clone())
        };
        client.observe(&handle)
    }
    pub fn wait_and_collect_evidence(
        &self,
        id: &str,
        epoch: i64,
        timeout: u32,
    ) -> Result<CospanJobEvidence> {
        let slot = self.slot(id, epoch)?;
        let (client, handle) = {
            let state = lock(&slot.state);
            let j = state.job.as_ref().context("no owned job")?;
            ensure!(!j.collected, "job already collected");
            (j.client.clone(), j.handle.clone())
        };
        // No registry, job or database lock across the long wait. A stop may interrupt it.
        client.wait(&handle, timeout)?;
        let mut state = lock(&slot.state);
        ensure!(!state.cancel_settled, "job already settled by cancellation");
        let job = state.job.as_mut().context("no owned job")?;
        ensure!(
            Arc::ptr_eq(&job.handle, &handle) && !job.collected,
            "cospan job changed or already collected"
        );
        let evidence = client.result(&handle)?;
        job.collected = true;
        Ok(evidence)
    }
    pub fn release_completed_run(&self, id: &str, epoch: i64) {
        let Ok(slot) = self.slot(id, epoch) else {
            return;
        };
        let mut state = lock(&slot.state);
        if state.job.as_ref().is_some_and(|job| job.collected) {
            state.stopping = true;
            lock(&self.live).remove_if(id, &slot);
        }
    }
    pub fn cancel_active_job_without_db(
        &self,
        id: &str,
        epoch: i64,
        reason: &str,
    ) -> Result<Option<CospanDetachedCancel>> {
        let Some(slot) = lock(&self.live).slots.get(id).cloned() else {
            return Ok(None);
        };
        ensure!(slot.epoch == epoch, "cospan stop epoch mismatch");
        self.cancel_slot(id, &slot, reason)
    }
    fn cancel_slot(
        &self,
        id: &str,
        slot: &Arc<Slot>,
        reason: &str,
    ) -> Result<Option<CospanDetachedCancel>> {
        let mut state = lock(&slot.state);
        state.stopping = true;
        let Some(job) = state.job.as_ref().filter(|j| !j.collected) else {
            lock(&self.live).remove_if(id, slot);
            return Ok(None);
        };
        let outcome = job.client.cancel_owned_detached(&job.handle, reason)?;
        if outcome.terminal {
            state.cancel_settled = true;
            lock(&self.live).remove_if(id, slot);
        }
        Ok(Some(outcome))
    }
    pub fn shutdown_all_without_db(&self) -> Vec<Result<Option<CospanDetachedCancel>>> {
        let slots = {
            let mut live = lock(&self.live);
            live.stopped = true;
            live.slots.clone()
        };
        slots
            .into_iter()
            .map(|(id, s)| self.cancel_slot(&id, &s, "shutdown"))
            .collect()
    }
    pub fn record_collected_evidence(
        db: &mut Database,
        blobs: &ManagedBlobStore,
        e: &CospanJobEvidence,
    ) -> Result<Option<i64>> {
        let payload = json!({"toolCallId":format!("cospan-job-{}",e.job_id),"toolName":"cospan.result","kind":"cospan_result","title":"cospan job result","status":if e.status=="done" {"completed"}else{"failed"},"sourceAuthority":"core","authorizationDecision":"core_confirmed_owner","locationCount":e.changed_files.len(),"output":e.to_execution_evidence_payload()?,"summary":format!("cospan job {} reported {}",e.job_id,e.status)});
        record(
            db,
            blobs,
            &e.agent_run_id,
            e.execution_epoch.try_into()?,
            &payload,
        )
    }
    pub fn record_detached_cancel_evidence(
        db: &mut Database,
        blobs: &ManagedBlobStore,
        e: &CospanDetachedCancel,
    ) -> Result<Option<i64>> {
        record(db, blobs, &e.run, e.epoch, &e.payload)
    }
}
fn record(
    db: &mut Database,
    blobs: &ManagedBlobStore,
    id: &str,
    epoch: i64,
    payload: &Value,
) -> Result<Option<i64>> {
    Ok(ExecutionEvidenceService
        .record_runtime_event(db, blobs, id, epoch, "runtime.action", payload)?
        .map(|r| r.sequence))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reservation_is_exclusive_and_stale_cleanup_cannot_remove_replacement() {
        let mut r = Registry::default();
        let kind = AdapterKind::CodexCli;
        let first = r.reserve("run", 1, kind).unwrap();
        assert!(r.reserve("run", 1, kind).is_err());
        assert!(r.reserve("run", 2, kind).is_err());
        r.remove_if("run", &first);
        let next = r.reserve("run", 2, kind).unwrap();
        r.remove_if("run", &first);
        assert!(Arc::ptr_eq(&r.slots["run"], &next));
        r.stopped = true;
        assert!(r.reserve("other", 1, kind).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn waiting_does_not_block_stop_and_refusal_is_retryable() -> Result<()> {
        use std::{
            fs, thread,
            time::{Duration, Instant},
        };
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let root = Fixture(
            std::env::temp_dir().join(format!("loom-cospan-adapter-{}", uuid::Uuid::new_v4())),
        );
        let ws = root.0.join("repo");
        fs::create_dir_all(&ws)?;
        ensure!(
            std::process::Command::new("/usr/bin/git")
                .arg("init")
                .arg("-q")
                .arg(&ws)
                .status()?
                .success(),
            "test repository initialization failed"
        );
        let entry = root.0.join("fixture.sh");
        fs::write(
            &entry,
            r#"case "$1" in
send) echo '{"job_id":"testjob","target":"codex","permissions":"restricted","readonly":true}' ;;
wait) : > waiting; i=0; while [ ! -f stopped ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; exit 4 ;;
cancel) if [ -f refuse ]; then exit 7; fi; : > stopped ;;
status) s=running; if [ -f stopped ]; then s=canceled; fi; printf '{"id":"testjob","status":"%s","target":"codex","permissions":"restricted"}\n' "$s" ;;
*) exit 1 ;;
esac"#,
        )?;
        let adapter = CospanRuntimeAdapter::new(CospanRuntimeConfig {
            node: PathBuf::from("/bin/sh"),
            entry,
            tool_dirs: vec![PathBuf::from("/usr/bin")],
            private_parent: root.0.join("private"),
        });
        let request = || CospanRunStartRequest {
            agent_run_id: "run".into(),
            execution_epoch: 1,
            adapter_kind: AdapterKind::CodexCli,
            workspace: ws.clone(),
            prompt: "hello".into(),
            model: None,
            timeout_seconds: 10,
            readonly: true,
        };
        assert_eq!(adapter.start_agent_run(request())?, "testjob");
        assert!(adapter.start_agent_run(request()).is_err());
        let worker = adapter.clone();
        let waiting = thread::spawn(move || worker.wait_and_collect_evidence("run", 1, 10));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ws.join("waiting").is_file() {
            ensure!(Instant::now() < deadline, "fixture wait never started");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            adapter
                .cancel_active_job_without_db("run", 2, "stop")
                .is_err()
        );
        fs::write(ws.join("refuse"), b"")?;
        let first = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(!first.accepted && !first.terminal);
        assert_eq!(first.payload["output"]["cliExit"], 7);
        fs::remove_file(ws.join("refuse"))?;
        let done = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(done.accepted && done.terminal);
        assert_eq!(done.payload["output"]["reportedStatus"], "canceled");
        assert!(waiting.join().unwrap().is_err());
        assert!(adapter.active_adapter_kind("run", 1).is_none());
        Ok(())
    }
    #[test]
    fn policy_has_two_independent_claude_gates() {
        assert!(!cospan_dispatch_admitted(
            AdapterKind::CodexCli,
            false,
            true
        ));
        assert!(cospan_dispatch_admitted(
            AdapterKind::DeepseekHarness,
            true,
            false
        ));
        assert!(!cospan_dispatch_admitted(
            AdapterKind::ClaudeCodeCli,
            true,
            false
        ));
        assert!(cospan_dispatch_admitted(
            AdapterKind::ClaudeCodeCli,
            true,
            true
        ));
    }
}
