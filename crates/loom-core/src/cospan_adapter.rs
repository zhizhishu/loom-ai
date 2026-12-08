//! Process-local ownership of admitted detached transports. The registry is not an
//! admission decision or a replacement for the durable Run/epoch fence.
use crate::{
    agent_profile::AdapterKind,
    cospan::{
        CleanupStatus, CospanClient, CospanJobEvidence, CospanJobHandle, ManagedLaunchUncertain,
        ManagedNativeAcceptance, ManagedProjectionInput, ManagedRunContract, ManagedRunStarted,
        ManagedTerminal, resolve_cospan_target,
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
    sync::{Arc, Mutex, MutexGuard, mpsc},
    thread,
    time::{Duration, Instant},
};

pub fn cospan_dispatch_admitted(kind: AdapterKind, opt_in: bool, claude_opt_in: bool) -> bool {
    opt_in && resolve_cospan_target(kind, claude_opt_in).is_ok()
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CospanTransport {
    #[default]
    TransparentStdioRelay,
    DetachedManaged,
}

#[derive(Clone, Debug)]
pub struct CospanRuntimeConfig {
    pub transport: CospanTransport,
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
        let transport = match std::env::var("LOOM_COSPAN_TRANSPORT").as_deref() {
            Err(std::env::VarError::NotPresent) | Ok("transparent_stdio_relay") => {
                CospanTransport::TransparentStdioRelay
            }
            Ok("detached_managed") => CospanTransport::DetachedManaged,
            _ => anyhow::bail!("invalid LOOM_COSPAN_TRANSPORT"),
        };
        let config = Self {
            transport,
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
    pub cleanup: CleanupStatus,
}
// Only the lifecycle thread owns this value. Commands never carry or return handles.
struct OwnedJob {
    client: Arc<CospanClient>,
    handle: CospanJobHandle,
    collected: bool,
    cancelled: bool,
    managed: bool,
    // A managed job that ended without a native turn has nothing left to collect, so
    // proven cleanup is the only remaining fact that may release its slot and leases.
    terminal_absent: bool,
    cleanup: CleanupStatus,
    // Leases survive terminal and cancellation until persisted cleanup proof.
    leases: Arc<Mutex<Vec<Box<dyn Send>>>>,
}
type JobCall = Box<dyn FnOnce(&mut OwnedJob) + Send>;
enum JobCommand {
    Call(JobCall),
    Wait {
        deadline: Instant,
        reply: mpsc::Sender<Result<CospanJobEvidence>>,
    },
    WaitManaged {
        deadline: Instant,
        reply: mpsc::Sender<Result<()>>,
    },
}
struct Job {
    commands: mpsc::Sender<JobCommand>,
}
impl Job {
    fn call<T: Send + 'static>(
        &self,
        call: impl FnOnce(&mut OwnedJob) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (tx, rx) = mpsc::channel();
        self.commands
            .send(JobCommand::Call(Box::new(move |job| {
                let _ = tx.send(call(job));
            })))
            .map_err(|_| anyhow::anyhow!("cospan lifecycle owner unavailable"))?;
        rx.recv().context("cospan lifecycle reply lost")?
    }
}
fn own_job(mut job: OwnedJob) -> Result<Job> {
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("cospan-lifecycle".into())
        .spawn(move || {
            let mut waiting: Option<(Instant, mpsc::Sender<Result<CospanJobEvidence>>)> = None;
            let mut managed_waiting: Option<(Instant, mpsc::Sender<Result<()>>)> = None;
            loop {
                // recv_timeout is immediately woken by cancellation. Never call CLI wait.
                match rx.recv_timeout(Duration::from_millis(25)) {
                    Ok(JobCommand::Call(call)) => call(&mut job),
                    Ok(JobCommand::Wait { deadline, reply }) => {
                        if waiting.is_some() || job.collected || job.cancelled {
                            let _ =
                                reply.send(Err(anyhow::anyhow!("job already waiting or settled")));
                        } else {
                            waiting = Some((deadline, reply));
                        }
                    }
                    Ok(JobCommand::WaitManaged { deadline, reply }) => {
                        if !job.managed
                            || managed_waiting.is_some()
                            || job.collected
                            || job.cancelled
                        {
                            let _ = reply.send(Err(anyhow::anyhow!(
                                "managed job already waiting or settled"
                            )));
                        } else {
                            managed_waiting = Some((deadline, reply));
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        if job.cleanup == CleanupStatus::Proven {
                            break;
                        }
                        // Losing observers is not cleanup proof. Keep the ownership and leases.
                        thread::sleep(Duration::from_millis(100));
                    }
                }
                if let Some((deadline, reply)) = waiting.take() {
                    let result = if job.cancelled {
                        Some(Err(anyhow::anyhow!("job cancelled")))
                    } else if job.collected {
                        Some(Err(anyhow::anyhow!("job already collected")))
                    } else if Instant::now() >= deadline {
                        Some(Err(anyhow::anyhow!("cospan wait timed out")))
                    } else {
                        match job.client.observe_poll(&job.handle).and_then(
                            |s| -> Result<Option<Value>> {
                                Ok(s.map(|s| serde_json::from_str::<Value>(&s)).transpose()?)
                            },
                        ) {
                            Ok(Some(status))
                                if matches!(
                                    status["status"].as_str(),
                                    Some("done" | "canceled" | "error" | "crashed" | "attention")
                                ) =>
                            {
                                let result = job.client.result(&job.handle);
                                if result.is_ok() {
                                    job.collected = true;
                                }
                                Some(result)
                            }
                            Ok(_) => None,
                            Err(error) => Some(Err(error)),
                        }
                    };
                    if let Some(result) = result {
                        let _ = reply.send(result);
                    } else {
                        waiting = Some((deadline, reply));
                    }
                }
                if let Some((deadline, reply)) = managed_waiting.take() {
                    let result = if job.cancelled {
                        Some(Err(anyhow::anyhow!("job cancelled")))
                    } else if job.collected {
                        Some(Err(anyhow::anyhow!("job already collected")))
                    } else if Instant::now() >= deadline {
                        Some(Err(anyhow::anyhow!("managed wait timed out")))
                    } else {
                        match job.client.managed_is_terminal(&job.handle) {
                            Ok(true) => Some(Ok(())),
                            Ok(false) => None,
                            Err(error) => Some(Err(error)),
                        }
                    };
                    if let Some(result) = result {
                        let _ = reply.send(result);
                    } else {
                        managed_waiting = Some((deadline, reply));
                    }
                }
                if job.cleanup == CleanupStatus::Proven {
                    lock(&job.leases).clear();
                }
            }
        })?;
    Ok(Job { commands: tx })
}
struct RecoveringLaunch {
    client: Arc<CospanClient>,
    pending: ManagedLaunchUncertain,
    leases: Arc<Mutex<Vec<Box<dyn Send>>>>,
}
#[derive(Default)]
struct SlotState {
    job: Option<Job>,
    recovering: Option<RecoveringLaunch>,
    stopping: bool,
}
impl SlotState {
    fn recover(&mut self) -> Result<()> {
        if let Some(recovering) = &mut self.recovering {
            let handle = recovering
                .client
                .recover_managed_launch(&mut recovering.pending)?;
            let job = own_job(OwnedJob {
                client: recovering.client.clone(),
                handle,
                collected: false,
                cancelled: false,
                managed: true,
                terminal_absent: false,
                cleanup: CleanupStatus::Pending,
                leases: recovering.leases.clone(),
            })?;
            self.job = Some(job);
            self.recovering = None;
        }
        Ok(())
    }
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
    pub fn config(&self) -> &CospanRuntimeConfig {
        &self.config
    }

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
        Ok(self
            .start_owned(req, redactor, None, None, Vec::new())?
            .job_id)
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
        Ok(self
            .start_owned(req, redactor, Some(contract), None, Vec::new())?
            .job_id)
    }
    pub fn start_projected_managed_run(
        &self,
        req: CospanRunStartRequest,
        redactor: CredentialRedactor,
        contract: ManagedRunContract,
        projection: ManagedProjectionInput,
        leases: Vec<Box<dyn Send>>,
    ) -> Result<ManagedRunStarted> {
        ensure!(
            self.config.transport == CospanTransport::DetachedManaged
                && req.adapter_kind == projection.runtime.adapter_kind
                && req.readonly == contract.readonly
                && !leases.is_empty(),
            "projected managed launch requires matching runtime and owned leases"
        );
        self.start_owned(req, redactor, Some(contract), Some(projection), leases)
    }
    fn start_owned(
        &self,
        req: CospanRunStartRequest,
        redactor: CredentialRedactor,
        contract: Option<ManagedRunContract>,
        projection: Option<ManagedProjectionInput>,
        leases: Vec<Box<dyn Send>>,
    ) -> Result<ManagedRunStarted> {
        let leases = Arc::new(Mutex::new(leases));
        let id = &req.agent_run_id;
        let slot = lock(&self.live).reserve(id, req.execution_epoch, req.adapter_kind)?;
        let mut state = lock(&slot.state);
        let launched = (|| -> Result<(Job, ManagedRunStarted)> {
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
            let mut client = CospanClient::new(
                &self.config.node,
                &self.config.entry,
                &self.config.tool_dirs,
                &ws,
                &private,
                id,
                req.execution_epoch.try_into()?,
                req.adapter_kind,
                redactor,
            )?;
            if let Some(projection) = &projection {
                client.set_projection_environment(projection)?;
            }
            let client = Arc::new(client);
            let sent = match (&contract, &projection) {
                (Some(contract), Some(projection)) => client.send_projected_managed(
                    &req.prompt,
                    req.model.as_deref(),
                    req.timeout_seconds,
                    contract,
                    projection,
                ),
                (Some(contract), None) => client.send_managed(
                    &req.prompt,
                    req.model.as_deref(),
                    req.timeout_seconds,
                    contract,
                ),
                (None, _) => client.send(
                    &req.prompt,
                    req.model.as_deref(),
                    req.timeout_seconds,
                    req.readonly,
                ),
            };
            let handle = match sent {
                Ok(handle) => handle,
                Err(error) if error.is::<ManagedLaunchUncertain>() => {
                    let pending = error
                        .downcast::<ManagedLaunchUncertain>()
                        .expect("checked uncertain launch error");
                    let message = pending.to_string();
                    state.recovering = Some(RecoveringLaunch {
                        client,
                        pending,
                        leases: leases.clone(),
                    });
                    anyhow::bail!(message);
                }
                Err(error) => return Err(error),
            };
            let started = if contract.is_some() {
                CospanClient::projected_started(&handle)?
            } else {
                ManagedRunStarted {
                    job_id: handle.id().into(),
                    launch_id: handle.launch_id().into(),
                    tool_projection: crate::cospan::ToolProjection::None,
                }
            };
            let recovery = client.managed_recovery_token(&handle);
            let owned = own_job(OwnedJob {
                client: client.clone(),
                handle,
                collected: false,
                cancelled: false,
                managed: contract.is_some(),
                terminal_absent: false,
                cleanup: CleanupStatus::Pending,
                leases: leases.clone(),
            });
            if owned.is_err()
                && let Some(pending) = recovery
            {
                state.recovering = Some(RecoveringLaunch {
                    client,
                    pending,
                    leases: leases.clone(),
                });
            }
            Ok((owned?, started))
        })();
        match launched {
            Ok((job, started)) => {
                state.job = Some(job);
                Ok(started)
            }
            Err(e) => {
                state.stopping = true;
                // Only pre-dispatch failures prove that this reservation has no worker.
                if state.recovering.is_none() {
                    lock(&self.live).remove_if(id, &slot);
                }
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
        let prompt = prompt.to_owned();
        let model = model.map(str::to_owned);
        job.call(move |job| {
            ensure!(
                job.collected && !job.cancelled,
                "previous job not collected or cancelled"
            );
            let next = job
                .client
                .continue_job(&job.handle, &prompt, model.as_deref(), timeout)?;
            let id = next.id().to_owned();
            job.handle = next;
            job.collected = false;
            Ok(id)
        })
    }
    fn commands(&self, id: &str, epoch: i64) -> Result<Job> {
        let slot = self.slot(id, epoch)?;
        let mut state = lock(&slot.state);
        state.recover()?;
        let job = state.job.as_ref().context("no owned job")?;
        Ok(Job {
            commands: job.commands.clone(),
        })
    }
    pub fn retain_projection_lease(
        &self,
        id: &str,
        epoch: i64,
        lease: impl Send + 'static,
    ) -> Result<()> {
        self.commands(id, epoch)?.call(move |job| {
            lock(&job.leases).push(Box::new(lease));
            Ok(())
        })
    }
    pub fn managed_acceptance(
        &self,
        id: &str,
        epoch: i64,
    ) -> Result<Option<ManagedNativeAcceptance>> {
        self.commands(id, epoch)?.call(|job| {
            ensure!(job.managed && !job.cancelled, "not an active managed job");
            job.client.managed_acceptance(&job.handle)
        })
    }
    pub fn managed_final(
        &self,
        id: &str,
        epoch: i64,
        accepted: &ManagedNativeAcceptance,
    ) -> Result<ManagedTerminal> {
        let accepted = accepted.clone();
        self.commands(id, epoch)?.call(move |job| {
            ensure!(
                !job.cancelled && !job.collected,
                "managed job already settled"
            );
            let terminal = job.client.managed_final(&job.handle, &accepted)?;
            job.collected = true;
            job.cleanup = terminal.cleanup;
            Ok(terminal)
        })
    }
    /// Terminal-free cleanup probe for a managed job that ended without a collected
    /// native terminal. A proven cleanup makes the slot releasable: the job has nothing
    /// left to collect, and its builtin leases must not outlive it.
    pub fn managed_cleanup(&self, id: &str, epoch: i64) -> Result<CleanupStatus> {
        self.commands(id, epoch)?.call(|job| {
            ensure!(job.managed && !job.cancelled, "not an active managed job");
            let status = job.client.managed_cleanup(&job.handle)?;
            job.cleanup = status;
            if status == CleanupStatus::Proven && !job.collected {
                job.terminal_absent = true;
            }
            Ok(status)
        })
    }
    pub fn observe_agent_run(&self, id: &str, epoch: i64) -> Result<String> {
        self.commands(id, epoch)?.call(|job| {
            job.client
                .observe_poll(&job.handle)?
                .context("cospan observation pending")
        })
    }
    pub fn wait_managed_terminal(&self, id: &str, epoch: i64, timeout: u32) -> Result<()> {
        ensure!(
            (1..=crate::cospan::COSPAN_MAX_TIMEOUT_SECONDS).contains(&timeout),
            "invalid managed wait timeout"
        );
        let job = self.commands(id, epoch)?;
        let (reply, rx) = mpsc::channel();
        job.commands
            .send(JobCommand::WaitManaged {
                deadline: Instant::now() + Duration::from_secs(timeout.into()),
                reply,
            })
            .map_err(|_| anyhow::anyhow!("cospan lifecycle owner unavailable"))?;
        rx.recv().context("managed wait reply lost")?
    }
    pub fn wait_and_collect_evidence(
        &self,
        id: &str,
        epoch: i64,
        timeout: u32,
    ) -> Result<CospanJobEvidence> {
        let job = self.commands(id, epoch)?;
        let (reply, rx) = mpsc::channel();
        job.commands
            .send(JobCommand::Wait {
                deadline: Instant::now() + Duration::from_secs(timeout.into()),
                reply,
            })
            .map_err(|_| anyhow::anyhow!("cospan lifecycle owner unavailable"))?;
        rx.recv().context("cospan wait reply lost")?
    }
    pub fn release_completed_run(&self, id: &str, epoch: i64) {
        let Ok(slot) = self.slot(id, epoch) else {
            return;
        };
        let mut state = lock(&slot.state);
        if state.recover().is_err() {
            return;
        }
        if state.job.as_ref().is_some_and(|job| {
            job.call(|job| {
                if job.managed {
                    job.cleanup = job.client.managed_cleanup(&job.handle)?;
                }
                Ok(job.cleanup == CleanupStatus::Proven && (job.collected || job.terminal_absent))
            })
            .unwrap_or(false)
        }) {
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
        state.recover()?;
        let Some(job) = state.job.as_ref() else {
            return Ok(None);
        };
        let reason = reason.to_owned();
        let outcome = job.call(move |job| {
            let outcome = job.client.cancel_owned_detached(&job.handle, &reason)?;
            job.cancelled |= outcome.accepted;
            job.cleanup = outcome.cleanup;
            Ok(outcome)
        })?;
        if outcome.terminal
            && outcome.cleanup == CleanupStatus::Proven
            && !outcome.settlement_failed
        {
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
        // This internal cancellation receipt records a terminal observation, not new
        // Runtime authority. Its Core producer uses payload status `failed`, not
        // the job's `canceled` vocabulary. Keep the epoch fence after cancellation.
        Ok(ExecutionEvidenceService
            .record_builtin_tool_result(db, blobs, &e.run, e.epoch, &e.payload)?
            .map(|recorded| recorded.sequence))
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
    fn managed_fixture(root: &Path) -> Result<(CospanRuntimeAdapter, PathBuf, ManagedRunContract)> {
        use sha2::{Digest, Sha256};
        use std::fs;
        let ws = root.join("repo");
        fs::create_dir_all(&ws)?;
        ensure!(
            std::process::Command::new("/usr/bin/git")
                .args(["init", "-q"])
                .arg(&ws)
                .status()?
                .success(),
            "test repository initialization failed"
        );
        let executable = PathBuf::from("/bin/sh").canonicalize()?;
        let executable_sha256 = format!("{:x}", Sha256::digest(fs::read(&executable)?));
        let contract = ManagedRunContract {
            executable_path: executable,
            executable_sha256: executable_sha256.clone(),
            input_digest: format!("{:x}", Sha256::digest(b"hello")),
            tool_projection: crate::cospan::ToolProjection::None,
            readonly: true,
            native_session_id: Some("session-1".into()),
            builtin_tool: None,
            attachment_output_root: None,
        };
        let entry = root.join("fixture.sh");
        let receipt = json!({"contractVersion":crate::cospan::MANAGED_CONTRACT_VERSION,
            "stage":"input_accepted","binding":{"runId":"run","executionEpoch":1,
            "launchId":"LAUNCH_ID","jobId":"testjob","nativeSessionId":"session-1",
            "nativeTurnId":"turn-1","executableSha256":executable_sha256,
            "toolProjectionSha256":contract.tool_projection.sha256()?},
            "acceptance":{"proven":true,"nativeSessionId":"session-1","nativeTurnId":"turn-1",
                "inputSha256":contract.input_digest},"terminal":null,"cleanup":{"status":"pending"}});
        let terminal = json!({"exitCode":0,"signal":null,"streamsDrained":true,
            "finalByteLength":12,"finalSha256":format!("{:x}",Sha256::digest(b"final answer")),
            "truncated":false,"errorCode":null});
        let script = r#"case "$1" in
send)
  shift; spec=; while [ "$#" -gt 0 ]; do
    if [ "$1" = --exec-spec ]; then shift; spec=$1; fi; shift
  done
  launch=$(sed -n 's/.*"launchId":"\([^"]*\)".*/\1/p' "$spec")
  [ -n "$launch" ] || exit 9
  dir="$COSPAN_HOME/launches/$launch"; mkdir -p "$dir"
  printf '%s' 'RECEIPT_JSON' | sed "s/LAUNCH_ID/$launch/g" > "$dir/managed-receipt.json"
  printf '%s' 'final answer' > "$dir/managed-final.bin"
  printf '%s' "$dir" > receipt-dir
  if [ -f delay-receipt ]; then
    mv "$dir/managed-receipt.json" "$dir/held-receipt.json"
    echo lost; exit 3
  fi
  if [ -f lose-reply ]; then echo lost; exit 3; fi
  echo '{"job_id":"testjob","target":"codex","permissions":"restricted","readonly":true}' ;;
observe) : > waiting; exec sleep 20 ;;
cancel)
  if [ -f refuse ]; then exit 7; fi
  dir=$(cat receipt-dir)
  sed 's/"stage":"input_accepted"/"stage":"terminal"/;s/"status":"pending"/"status":"proven"/;s/"status":"unproven"/"status":"proven"/;s/"terminal":null/"terminal":TERMINAL_JSON/' "$dir/managed-receipt.json" > "$dir/next"
  mv "$dir/next" "$dir/managed-receipt.json"
  if [ -f unproven ]; then
    sed 's/"status":"proven"/"status":"unproven"/' "$dir/managed-receipt.json" > "$dir/next"
    mv "$dir/next" "$dir/managed-receipt.json"
  fi
  : > stopped ;;
status) s=running; if [ -f stopped ]; then s=canceled; fi
  printf '{"id":"testjob","status":"%s","target":"codex","permissions":"restricted"}\n' "$s" ;;
*) exit 1 ;;
esac"#;
        fs::write(
            &entry,
            script
                .replace("RECEIPT_JSON", &receipt.to_string())
                .replace("TERMINAL_JSON", &terminal.to_string()),
        )?;
        let adapter = CospanRuntimeAdapter::new(CospanRuntimeConfig {
            transport: CospanTransport::DetachedManaged,
            node: PathBuf::from("/bin/sh"),
            entry,
            tool_dirs: vec![PathBuf::from("/usr/bin")],
            private_parent: root.join("private"),
        });
        Ok((adapter, ws, contract))
    }
    #[cfg(unix)]
    fn managed_request(ws: &Path) -> CospanRunStartRequest {
        CospanRunStartRequest {
            agent_run_id: "run".into(),
            execution_epoch: 1,
            adapter_kind: AdapterKind::CodexCli,
            workspace: ws.to_owned(),
            prompt: "hello".into(),
            model: None,
            timeout_seconds: 10,
            readonly: true,
        }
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
        let (adapter, ws, contract) = managed_fixture(&root.0)?;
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
        assert_eq!(
            adapter.start_managed_run(
                request(),
                CredentialRedactor::from_values(vec![]),
                contract.clone()
            )?,
            "testjob"
        );
        assert!(
            adapter
                .start_managed_run(request(), CredentialRedactor::from_values(vec![]), contract)
                .is_err()
        );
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
        let stopping = Instant::now();
        let first = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(
            stopping.elapsed() < Duration::from_secs(2),
            "refusal blocked behind observe"
        );
        assert!(!first.accepted && !first.terminal);
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        assert_eq!(first.payload["output"]["cliExit"], 7);
        fs::remove_file(ws.join("refuse"))?;
        let stopping = Instant::now();
        let done = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(
            stopping.elapsed() < Duration::from_secs(2),
            "cancel blocked behind observe"
        );
        assert_eq!(done.cleanup, CleanupStatus::Proven);
        assert!(done.accepted && done.terminal);
        assert_eq!(done.payload["output"]["reportedStatus"], "canceled");
        assert!(waiting.join().unwrap().is_err());
        assert!(adapter.active_adapter_kind("run", 1).is_none());
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn lost_dispatch_reply_recovers_deterministic_v2_receipt() -> Result<()> {
        use std::fs;
        let root = std::env::temp_dir().join(format!("loom-cospan-lost-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        fs::write(ws.join("lose-reply"), b"")?;
        assert_eq!(
            adapter.start_managed_run(
                managed_request(&ws),
                CredentialRedactor::from_values(vec![]),
                contract
            )?,
            "testjob"
        );
        let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
        assert_eq!(dir.parent().unwrap().file_name().unwrap(), "launches");
        assert!(uuid::Uuid::parse_str(dir.file_name().unwrap().to_str().unwrap()).is_ok());
        assert!(dir.join("managed-receipt.json").is_file());
        assert!(dir.join("managed-final.bin").is_file());
        assert_eq!(
            adapter
                .managed_acceptance("run", 1)?
                .unwrap()
                .native_turn_id,
            "turn-1"
        );
        let stopped = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(stopped.accepted && stopped.terminal && !stopped.settlement_failed);
        assert_eq!(stopped.cleanup, CleanupStatus::Proven);
        assert!(adapter.active_adapter_kind("run", 1).is_none());
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn uncertain_launch_retains_slot_until_late_receipt_proves_cleanup() -> Result<()> {
        use std::fs;
        let root = std::env::temp_dir().join(format!("loom-cospan-late-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        fs::write(ws.join("delay-receipt"), b"")?;
        let dispatched = Instant::now();
        assert!(
            adapter
                .start_managed_run(
                    managed_request(&ws),
                    CredentialRedactor::from_values(vec![]),
                    contract.clone()
                )
                .is_err()
        );
        assert!(dispatched.elapsed() >= Duration::from_secs(5));
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        {
            let slot = adapter.slot("run", 1)?;
            let state = lock(&slot.state);
            assert!(state.stopping && state.job.is_none() && state.recovering.is_some());
            let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
            assert_eq!(
                dir.file_name().unwrap().to_str().unwrap(),
                state.recovering.as_ref().unwrap().pending.launch_id()
            );
        }
        assert!(
            adapter
                .start_managed_run(
                    managed_request(&ws),
                    CredentialRedactor::from_values(vec![]),
                    contract
                )
                .is_err()
        );
        // Missing receipt is neither zero-spawn proof nor cancellation authority.
        assert!(
            adapter
                .cancel_active_job_without_db("run", 1, "stop")
                .is_err()
        );
        adapter.release_completed_run("run", 1);
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
        assert_eq!(dir.parent().unwrap().file_name().unwrap(), "launches");
        fs::rename(
            dir.join("held-receipt.json"),
            dir.join("managed-receipt.json"),
        )?;
        fs::write(ws.join("unproven"), b"")?;
        let stopped = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(stopped.accepted);
        assert_eq!(stopped.cleanup, CleanupStatus::Unproven);
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        fs::remove_file(ws.join("unproven"))?;
        let stopped = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(stopped.terminal && !stopped.settlement_failed);
        assert_eq!(stopped.cleanup, CleanupStatus::Proven);
        assert!(adapter.active_adapter_kind("run", 1).is_none());
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn missing_contract_version_never_grants_v2_authority() -> Result<()> {
        use std::fs;
        let root = std::env::temp_dir().join(format!("loom-cospan-v1-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        adapter.start_managed_run(
            managed_request(&ws),
            CredentialRedactor::from_values(vec![]),
            contract,
        )?;
        let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
        let path = dir.join("managed-receipt.json");
        let original = fs::read(&path)?;
        let mut receipt: Value = serde_json::from_slice(&original)?;
        receipt.as_object_mut().unwrap().remove("contractVersion");
        fs::write(&path, serde_json::to_vec(&receipt)?)?;
        assert!(adapter.managed_acceptance("run", 1).is_err());
        let accepted = ManagedNativeAcceptance {
            native_session_id: "session-1".into(),
            native_turn_id: "turn-1".into(),
        };
        assert!(adapter.managed_final("run", 1, &accepted).is_err());
        adapter.release_completed_run("run", 1);
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        fs::write(path, original)?;
        assert_eq!(
            adapter
                .cancel_active_job_without_db("run", 1, "stop")?
                .unwrap()
                .cleanup,
            CleanupStatus::Proven
        );
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn unproven_cleanup_retains_slot_and_projection_lease_until_retry() -> Result<()> {
        use std::{
            fs,
            sync::atomic::{AtomicBool, Ordering},
        };
        struct Lease(Arc<AtomicBool>);
        impl Drop for Lease {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let root =
            std::env::temp_dir().join(format!("loom-cospan-cleanup-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        adapter.start_managed_run(
            managed_request(&ws),
            CredentialRedactor::from_values(vec![]),
            contract,
        )?;
        let dropped = Arc::new(AtomicBool::new(false));
        adapter.retain_projection_lease("run", 1, Lease(dropped.clone()))?;
        fs::write(ws.join("unproven"), b"")?;
        let stopped = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(stopped.accepted);
        assert_eq!(stopped.cleanup, CleanupStatus::Unproven);
        adapter.release_completed_run("run", 1);
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        assert!(!dropped.load(Ordering::SeqCst));
        fs::remove_file(ws.join("unproven"))?;
        let stopped = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert_eq!(stopped.cleanup, CleanupStatus::Proven);
        assert!(adapter.active_adapter_kind("run", 1).is_none());
        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) {
            ensure!(
                Instant::now() < deadline,
                "proven cleanup did not release lease"
            );
            thread::sleep(Duration::from_millis(10));
        }
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn managed_terminal_checks_full_raw_digest_and_collects_only_once() -> Result<()> {
        use sha2::{Digest, Sha256};
        use std::fs;
        let root = std::env::temp_dir().join(format!("loom-cospan-final-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        adapter.start_managed_run(
            managed_request(&ws),
            CredentialRedactor::from_values(vec![]),
            contract,
        )?;
        let accepted = adapter.managed_acceptance("run", 1)?.unwrap();
        let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
        let path = dir.join("managed-receipt.json");
        let mut receipt: Value = serde_json::from_slice(&fs::read(&path)?)?;
        receipt["stage"] = json!("terminal");
        receipt["terminal"] = json!({"exitCode":0,"signal":null,"streamsDrained":true,
            "finalByteLength":12,"finalSha256":format!("{:x}",Sha256::digest(b"final answer")),
            "truncated":false,"errorCode":null});
        fs::write(&path, serde_json::to_vec(&receipt)?)?;
        fs::write(dir.join("managed-final.bin"), b"wrong answer")?;
        assert!(adapter.managed_final("run", 1, &accepted).is_err());
        fs::write(dir.join("managed-final.bin"), b"final answer")?;
        let terminal = adapter.managed_final("run", 1, &accepted)?;
        assert_eq!(terminal.final_bytes, b"final answer");
        assert_eq!(terminal.acceptance, accepted);
        assert_eq!(
            terminal.final_sha256,
            format!("{:x}", Sha256::digest(b"final answer"))
        );
        assert!(adapter.managed_final("run", 1, &accepted).is_err());
        adapter.release_completed_run("run", 1);
        assert!(adapter.active_adapter_kind("run", 1).is_some());
        assert_eq!(
            adapter
                .cancel_active_job_without_db("run", 1, "stop")?
                .unwrap()
                .cleanup,
            CleanupStatus::Proven
        );
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn uncertain_dispatch_keeps_start_owned_leases_through_recovery() -> Result<()> {
        use std::{
            fs,
            sync::atomic::{AtomicBool, Ordering},
        };
        struct Lease(Arc<AtomicBool>);
        impl Drop for Lease {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let root =
            std::env::temp_dir().join(format!("loom-cospan-start-leases-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        fs::write(ws.join("delay-receipt"), b"")?;
        let dropped = Arc::new(AtomicBool::new(false));
        assert!(
            adapter
                .start_owned(
                    managed_request(&ws),
                    CredentialRedactor::from_values(vec![]),
                    Some(contract),
                    None,
                    vec![Box::new(Lease(dropped.clone()))]
                )
                .is_err()
        );
        assert!(!dropped.load(Ordering::SeqCst));
        let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
        fs::rename(
            dir.join("held-receipt.json"),
            dir.join("managed-receipt.json"),
        )?;
        fs::write(ws.join("unproven"), b"")?;
        assert_eq!(
            adapter
                .cancel_active_job_without_db("run", 1, "stop")?
                .unwrap()
                .cleanup,
            CleanupStatus::Unproven
        );
        assert!(!dropped.load(Ordering::SeqCst));
        fs::remove_file(ws.join("unproven"))?;
        assert_eq!(
            adapter
                .cancel_active_job_without_db("run", 1, "stop")?
                .unwrap()
                .cleanup,
            CleanupStatus::Proven
        );
        let deadline = Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) {
            ensure!(
                Instant::now() < deadline,
                "lease not released after proven cleanup"
            );
            thread::sleep(Duration::from_millis(10));
        }
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn managed_wait_is_nonconsuming_and_cancellation_wakes_it() -> Result<()> {
        use std::fs;
        let root =
            std::env::temp_dir().join(format!("loom-cospan-managed-wait-{}", uuid::Uuid::new_v4()));
        let (adapter, ws, contract) = managed_fixture(&root)?;
        adapter.start_managed_run(
            managed_request(&ws),
            CredentialRedactor::from_values(vec![]),
            contract,
        )?;
        let waiter = adapter.clone();
        let waiting = thread::spawn(move || waiter.wait_managed_terminal("run", 1, 10));
        let stopped = adapter
            .cancel_active_job_without_db("run", 1, "stop")?
            .unwrap();
        assert!(stopped.accepted);
        assert!(waiting.join().unwrap().is_err());
        drop(adapter);
        fs::remove_dir_all(&root)?;

        let (adapter, ws, contract) = managed_fixture(&root)?;
        adapter.start_managed_run(
            managed_request(&ws),
            CredentialRedactor::from_values(vec![]),
            contract,
        )?;
        let accepted = adapter.managed_acceptance("run", 1)?.unwrap();
        let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
        let path = dir.join("managed-receipt.json");
        let mut receipt: Value = serde_json::from_slice(&fs::read(&path)?)?;
        use sha2::{Digest, Sha256};
        receipt["stage"] = json!("terminal");
        receipt["terminal"] = json!({"exitCode":0,"signal":null,"streamsDrained":true,
            "finalByteLength":12,"finalSha256":format!("{:x}",Sha256::digest(b"final answer")),
            "truncated":false,"errorCode":null});
        fs::write(&path, serde_json::to_vec(&receipt)?)?;
        adapter.wait_managed_terminal("run", 1, 1)?;
        adapter.wait_managed_terminal("run", 1, 1)?;
        assert_eq!(
            adapter.managed_final("run", 1, &accepted)?.final_bytes,
            b"final answer"
        );
        adapter.cancel_active_job_without_db("run", 1, "stop")?;
        drop(adapter);
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_and_terminal_collection_have_one_serial_owner() -> Result<()> {
        use sha2::{Digest, Sha256};
        use std::{fs, sync::Barrier};
        for _ in 0..4 {
            let root =
                std::env::temp_dir().join(format!("loom-cospan-race-{}", uuid::Uuid::new_v4()));
            let (adapter, ws, contract) = managed_fixture(&root)?;
            adapter.start_managed_run(
                managed_request(&ws),
                CredentialRedactor::from_values(vec![]),
                contract,
            )?;
            let accepted = adapter.managed_acceptance("run", 1)?.unwrap();
            let dir = PathBuf::from(fs::read_to_string(ws.join("receipt-dir"))?);
            let path = dir.join("managed-receipt.json");
            let mut receipt: Value = serde_json::from_slice(&fs::read(&path)?)?;
            receipt["stage"] = json!("terminal");
            receipt["terminal"] = json!({"exitCode":0,"signal":null,"streamsDrained":true,
                "finalByteLength":12,"finalSha256":format!("{:x}",Sha256::digest(b"final answer")),
                "truncated":false,"errorCode":null});
            fs::write(&path, serde_json::to_vec(&receipt)?)?;
            let barrier = Arc::new(Barrier::new(3));
            let collector = adapter.clone();
            let gate = barrier.clone();
            let final_worker = thread::spawn(move || {
                gate.wait();
                collector.managed_final("run", 1, &accepted)
            });
            let canceller = adapter.clone();
            let gate = barrier.clone();
            let stop_worker = thread::spawn(move || {
                gate.wait();
                canceller.cancel_active_job_without_db("run", 1, "stop")
            });
            barrier.wait();
            let final_result = final_worker.join().unwrap();
            if let Ok(terminal) = final_result {
                assert_eq!(terminal.final_bytes, b"final answer");
            }
            let stopped = stop_worker
                .join()
                .unwrap()?
                .context("cancellation lost owner")?;
            assert!(stopped.accepted && stopped.terminal);
            assert_eq!(stopped.cleanup, CleanupStatus::Proven);
            assert!(adapter.active_adapter_kind("run", 1).is_none());
            let accepted = ManagedNativeAcceptance {
                native_session_id: "session-1".into(),
                native_turn_id: "turn-1".into(),
            };
            assert!(adapter.managed_final("run", 1, &accepted).is_err());
            drop(adapter);
            fs::remove_dir_all(root)?;
        }
        Ok(())
    }
    #[test]
    fn legacy_fixture_keeps_transparent_transport_explicit() {
        let config = CospanRuntimeConfig {
            transport: CospanTransport::TransparentStdioRelay,
            node: PathBuf::from("node"),
            entry: PathBuf::from("entry"),
            tool_dirs: Vec::new(),
            private_parent: PathBuf::from("private"),
        };
        assert_eq!(CospanTransport::default(), config.transport);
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
