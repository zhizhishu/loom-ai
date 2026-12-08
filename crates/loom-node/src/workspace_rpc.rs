//! Node execution owner for versioned workspace RPC. The caller must be the
//! authenticated Core connection, never an external JSON/CLI request directly.
//! Policies are local approvals; no wire field selects a root, program or env.
//! A private journal is committed before spawn. A restarted owner reports
//! UNKNOWN for unfinished requests and never starts the same request twice.
use crate::workspace_authority::TrustedWorkspaceRoot;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loom_private_storage::{
    atomic_write_private_bytes, create_private_new_file, open_private_read_file,
    open_private_read_write_file, prepare_private_directory,
};
use loom_process_boundary::{
    NativeProcess, ProcessSpec, StdinPolicy, inspect_application_identity,
};
use loom_protocol::workspace_rpc::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    ffi::OsString,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write as _},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::{broadcast, mpsc, watch},
};

#[path = "workspace_rpc_wire.rs"]
mod wire;
pub use wire::WorkspaceRpcWire;

type RpcResult<T> = Result<T, RpcErrorCode>;
const MAX_RECORD_BYTES: usize = 4 * 1024 * 1024;
const MAX_EVENTS: usize = 512;
const MAX_OUTPUT_FRAGMENTS: usize = 256;
const MAX_LIVE: usize = 32;

/// Exact argv variants, rather than arbitrary command text. Programs such as a
/// shell/interpreter require an explicitly approved exact invocation too.
#[derive(Clone, PartialEq, Eq)]
pub struct ToolPolicy {
    program: PathBuf,
    application_identity: String,
    fixed_prefix: Vec<String>,
    argv_variants: Vec<Vec<String>>,
    environment: BTreeMap<OsString, OsString>,
}
impl ToolPolicy {
    pub fn new(
        program: PathBuf,
        argv_variants: Vec<Vec<String>>,
        environment: BTreeMap<OsString, OsString>,
    ) -> RpcResult<Self> {
        if !program.is_absolute()
            || !program.is_file()
            || argv_variants.is_empty()
            || argv_variants.len() > 32
        {
            return Err(RpcErrorCode::ToolDenied);
        }
        let application_identity =
            inspect_application_identity(&program).map_err(|_| RpcErrorCode::ToolDenied)?;
        for args in &argv_variants {
            WorkspaceRequest {
                version: RPC_VERSION,
                request_id: "policy".into(),
                workspace_id: "policy".into(),
                timeout_ms: 1,
                operation: WorkspaceOperation::Run {
                    tool_id: "policy".into(),
                    args: args.clone(),
                    cwd: String::new(),
                },
            }
            .validate()
            .map_err(|_| RpcErrorCode::ToolDenied)?;
        }
        Ok(Self {
            program,
            application_identity,
            fixed_prefix: Vec::new(),
            argv_variants,
            environment,
        })
    }
}
#[derive(Clone, PartialEq, Eq)]
pub struct WorkspacePolicy {
    workspace_id: String,
    mission_id: String,
    owner_node_id: String,
    revision: u64,
    root: PathBuf,
    allow_list: bool,
    allow_read: bool,
    allow_write: bool,
    tools: BTreeMap<String, ToolPolicy>,
    prepared: Option<TrustedWorkspaceRoot>,
}
impl WorkspacePolicy {
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    fn new(
        workspace_id: String,
        mission_id: String,
        owner_node_id: String,
        revision: u64,
        root: PathBuf,
        allow_list: bool,
        allow_read: bool,
        allow_write: bool,
        tools: BTreeMap<String, ToolPolicy>,
    ) -> RpcResult<Self> {
        if revision == 0 || !root.is_absolute() || !root.is_dir() {
            return Err(RpcErrorCode::InvalidRequest);
        }
        let root = fs::canonicalize(root).map_err(|_| RpcErrorCode::PathRejected)?;
        Ok(Self {
            workspace_id,
            mission_id,
            owner_node_id,
            revision,
            root,
            allow_list,
            allow_read,
            allow_write,
            tools,
            prepared: None,
        })
    }
    /// The root comes from a completed local prepare or an explicit plain-directory grant, never
    /// from a wire request. Any previously accepted `TrustedPreparedWorkspace` still converts.
    pub fn from_prepared(
        prepared: impl Into<TrustedWorkspaceRoot>,
        mission_id: String,
        revision: u64,
        allow_list: bool,
        allow_read: bool,
        allow_write: bool,
        tools: BTreeMap<String, ToolPolicy>,
    ) -> RpcResult<Self> {
        let prepared = prepared.into();
        prepared.revalidate()?;
        if revision == 0 {
            return Err(RpcErrorCode::InvalidRequest);
        }
        CallerScope {
            run_id: "policy".into(),
            attempt: 1,
            session_id: "policy".into(),
            member_id: "policy".into(),
            mission_id: mission_id.clone(),
        }
        .validate()?;
        Ok(Self {
            workspace_id: prepared.workspace_id().to_owned(),
            owner_node_id: prepared.node_id().to_owned(),
            root: prepared.root().to_owned(),
            mission_id,
            revision,
            allow_list,
            allow_read,
            allow_write,
            tools,
            prepared: Some(prepared),
        })
    }
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    dispatch: WorkspaceDispatch,
    events: Vec<WorkspaceEvent>,
    finished: bool,
    output_bytes: u64,
    omitted_bytes: u64,
    cancel_cause: Option<CancelCause>,
}
impl Record {
    #[allow(clippy::collapsible_match)]
    fn push(&mut self, body: WorkspaceEventBody) -> RpcResult<WorkspaceEvent> {
        if self.finished || self.events.len() >= MAX_EVENTS {
            return Err(RpcErrorCode::SequenceConflict);
        }
        let event = WorkspaceEvent {
            version: RPC_VERSION,
            request_id: self.dispatch.request.request_id.clone(),
            run_id: self.dispatch.scope.run_id.clone(),
            attempt: self.dispatch.scope.attempt,
            owner_node_id: self.dispatch.owner_node_id.clone(),
            request_digest: self.dispatch.request_digest.clone(),
            seq: self.events.len() as u64 + 1,
            body,
        };
        event.validate_for(&self.dispatch)?;
        match &event.body {
            WorkspaceEventBody::Output { data, .. } => {
                let count = STANDARD
                    .decode(data)
                    .map_err(|_| RpcErrorCode::InvalidRequest)?
                    .len() as u64;
                if count == 0
                    || !matches!(
                        self.dispatch.request.operation,
                        WorkspaceOperation::Run { .. }
                    )
                {
                    return Err(RpcErrorCode::InvalidRequest);
                }
                self.output_bytes = self
                    .output_bytes
                    .checked_add(count)
                    .filter(|n| *n <= MAX_OUTPUT_BYTES)
                    .ok_or(RpcErrorCode::OutputLimit)?;
            }
            WorkspaceEventBody::OutputTruncated { omitted_bytes } => {
                self.omitted_bytes = self
                    .omitted_bytes
                    .checked_add(*omitted_bytes)
                    .ok_or(RpcErrorCode::OutputLimit)?;
            }
            WorkspaceEventBody::Completed {
                result:
                    WorkspaceResult::Run {
                        output_bytes,
                        omitted_bytes,
                        ..
                    },
            } => {
                if *output_bytes != self.output_bytes || *omitted_bytes != self.omitted_bytes {
                    return Err(RpcErrorCode::SequenceConflict);
                }
            }
            _ => {}
        }
        self.finished = matches!(
            event.body,
            WorkspaceEventBody::Completed { .. }
                | WorkspaceEventBody::Failed { .. }
                | WorkspaceEventBody::Cancelled { .. }
                | WorkspaceEventBody::Unknown { .. }
        );
        self.events.push(event.clone());
        Ok(event)
    }
    fn validate(&self) -> RpcResult<()> {
        self.dispatch.validate()?;
        if self.events.is_empty() || self.events.len() > MAX_EVENTS {
            return Err(RpcErrorCode::StorageUnavailable);
        }
        let mut rebuilt = Self {
            dispatch: self.dispatch.clone(),
            events: Vec::new(),
            finished: false,
            output_bytes: 0,
            omitted_bytes: 0,
            cancel_cause: self.cancel_cause,
        };
        for event in &self.events {
            let expected = rebuilt.push(event.body.clone())?;
            if *event != expected {
                return Err(RpcErrorCode::StorageUnavailable);
            }
        }
        if rebuilt.finished != self.finished
            || rebuilt.output_bytes != self.output_bytes
            || rebuilt.omitted_bytes != self.omitted_bytes
        {
            return Err(RpcErrorCode::StorageUnavailable);
        }
        Ok(())
    }
}
struct Ledger {
    root: PathBuf,
    _lease: File,
}
impl Ledger {
    fn open(root: &Path) -> RpcResult<Self> {
        let root = prepare_private_directory(root).map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let lock_path = root.join("owner.lock");
        let lease = if lock_path.exists() {
            open_private_read_write_file(&lock_path)
        } else {
            create_private_new_file(&lock_path)
        }
        .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        lock_exclusively(&lease)?;
        Ok(Self {
            root,
            _lease: lease,
        })
    }
    fn path(&self, id: &str) -> PathBuf {
        self.root
            .join(format!("{:x}.json", Sha256::digest(id.as_bytes())))
    }
    fn read(&self, id: &str) -> RpcResult<Option<Record>> {
        let path = self.path(id);
        if !path.exists() {
            return Ok(None);
        }
        let file = open_private_read_file(&path).map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let mut bytes = Vec::new();
        file.take(MAX_RECORD_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(RpcErrorCode::StorageUnavailable);
        }
        let record: Record =
            serde_json::from_slice(&bytes).map_err(|_| RpcErrorCode::StorageUnavailable)?;
        record
            .validate()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        if record.dispatch.request.request_id != id {
            return Err(RpcErrorCode::StorageUnavailable);
        }
        Ok(Some(record))
    }
    fn store(&self, record: &Record) -> RpcResult<()> {
        record.validate()?;
        let bytes = serde_json::to_vec(record).map_err(|_| RpcErrorCode::StorageUnavailable)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(RpcErrorCode::OutputLimit);
        }
        atomic_write_private_bytes(&self.path(&record.dispatch.request.request_id), &bytes)
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        // The shared writer flushes file bytes and atomically renames. Linux
        // additionally needs directory durability before any executable starts.
        #[cfg(unix)]
        File::open(&self.root)
            .and_then(|f| f.sync_all())
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        Ok(())
    }
}
#[cfg(unix)]
fn lock_exclusively(file: &File) -> RpcResult<()> {
    use std::os::fd::AsRawFd;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(RpcErrorCode::Busy);
    }
    Ok(())
}
#[cfg(windows)]
fn lock_exclusively(file: &File) -> RpcResult<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Storage::FileSystem::{LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, LockFileEx},
        System::IO::OVERLAPPED,
    };
    let mut overlap = OVERLAPPED::default();
    if unsafe {
        LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlap,
        )
    } == 0
    {
        return Err(RpcErrorCode::Busy);
    }
    Ok(())
}
#[cfg(not(any(unix, windows)))]
fn lock_exclusively(_: &File) -> RpcResult<()> {
    Err(RpcErrorCode::UnsupportedPlatform)
}

struct Live {
    cancel: watch::Sender<Option<CancelCause>>,
    events: broadcast::Sender<WorkspaceEvent>,
}
struct State {
    live: HashMap<String, Live>,
}
struct Inner {
    node_id: String,
    policies: Mutex<BTreeMap<String, Arc<WorkspacePolicy>>>,
    ledger: Ledger,
    state: Mutex<State>,
}
#[derive(Clone)]
pub struct WorkspaceRpcExecutor {
    inner: Arc<Inner>,
}

/// Replay is durable; broadcast is only a bounded delivery hint. If the
/// receiver lags or reconnects, call replay with the last accepted seq.
pub struct Submission {
    pub replay: Vec<WorkspaceEvent>,
    pub live: Option<broadcast::Receiver<WorkspaceEvent>>,
}
impl WorkspaceRpcExecutor {
    pub fn open(
        node_id: String,
        ledger_root: PathBuf,
        policies: Vec<WorkspacePolicy>,
    ) -> RpcResult<Self> {
        let mut approved = BTreeMap::new();
        for policy in policies {
            if policy.owner_node_id != node_id
                || approved
                    .insert(policy.workspace_id.clone(), Arc::new(policy))
                    .is_some()
            {
                return Err(RpcErrorCode::WrongNode);
            }
        }
        Ok(Self {
            inner: Arc::new(Inner {
                node_id,
                policies: Mutex::new(approved),
                ledger: Ledger::open(&ledger_root)?,
                state: Mutex::new(State {
                    live: HashMap::new(),
                }),
            }),
        })
    }
    /// Install a policy derived from trusted Core authorization and the local
    /// prepared handle. New prepares are usable without restarting this owner.
    /// A revision is immutable; changing content requires a strictly newer one.
    pub fn register_trusted_workspace(&self, policy: WorkspacePolicy) -> RpcResult<()> {
        if policy.owner_node_id != self.inner.node_id {
            return Err(RpcErrorCode::WrongNode);
        }
        if let Some(prepared) = &policy.prepared {
            prepared.revalidate()?;
        }
        let mut policies = self
            .inner
            .policies
            .lock()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        if let Some(old) = policies.get(&policy.workspace_id) {
            let same_binding = match (&old.prepared, &policy.prepared) {
                (Some(a), Some(b)) => a.same_binding(b),
                (None, None) => old.root == policy.root,
                _ => false,
            };
            if !same_binding
                || old.mission_id != policy.mission_id
                || policy.revision < old.revision
                || (policy.revision == old.revision && **old != policy)
            {
                return Err(RpcErrorCode::PolicyMismatch);
            }
            if policy.revision == old.revision {
                return Ok(());
            }
        }
        policies.insert(policy.workspace_id.clone(), Arc::new(policy));
        Ok(())
    }
    /// Invoke only after authenticating the Core transport. This method never
    /// interprets the public request as evidence of caller identity.
    pub fn submit_trusted(&self, dispatch: WorkspaceDispatch) -> RpcResult<Submission> {
        dispatch.validate()?;
        if dispatch.owner_node_id != self.inner.node_id {
            return Err(RpcErrorCode::WrongNode);
        }
        let policy = self
            .inner
            .policies
            .lock()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?
            .get(&dispatch.request.workspace_id)
            .cloned()
            .ok_or(RpcErrorCode::Unauthorized)?;
        if let Some(prepared) = &policy.prepared {
            prepared.revalidate()?;
        }
        if policy.mission_id != dispatch.scope.mission_id {
            return Err(RpcErrorCode::Unauthorized);
        }
        if policy.revision != dispatch.policy_revision {
            return Err(RpcErrorCode::PolicyMismatch);
        }
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        if let Some(mut record) = self.inner.ledger.read(&dispatch.request.request_id)? {
            if record.dispatch.request_digest != dispatch.request_digest {
                return Err(RpcErrorCode::RequestConflict);
            }
            let live = state
                .live
                .get(&dispatch.request.request_id)
                .map(|entry| entry.events.subscribe());
            if live.is_none() && !record.finished {
                record.push(WorkspaceEventBody::Unknown {
                    code: RpcErrorCode::UnknownOutcome,
                })?;
                self.inner.ledger.store(&record)?;
            }
            return Ok(Submission {
                replay: record.events,
                live,
            });
        }
        if state.live.len() >= MAX_LIVE {
            return Err(RpcErrorCode::Busy);
        }
        tokio::runtime::Handle::try_current().map_err(|_| RpcErrorCode::UnsupportedPlatform)?;
        let prepared = if matches!(&dispatch.request.operation,WorkspaceOperation::Run{tool_id,..} if tool_id=="shell.command")
        {
            prepare_command(&policy, &dispatch)?
        } else {
            prepare(&policy, &dispatch.request)?
        };
        let mut record = Record {
            dispatch: dispatch.clone(),
            events: Vec::new(),
            finished: false,
            output_bytes: 0,
            omitted_bytes: 0,
            cancel_cause: None,
        };
        record.push(WorkspaceEventBody::Accepted)?;
        self.inner.ledger.store(&record)?; // durable admission precedes spawn
        let (event_tx, event_rx) = broadcast::channel(256);
        let (cancel_tx, cancel_rx) = watch::channel(None);
        let id = dispatch.request.request_id.clone();
        state.live.insert(
            id.clone(),
            Live {
                cancel: cancel_tx,
                events: event_tx,
            },
        );
        let owner = self.clone();
        let work = tokio::spawn(async move { owner.execute(dispatch, prepared, cancel_rx).await });
        let monitor = self.clone();
        tokio::spawn(async move {
            match work.await {
                Ok(Ok(())) => {}
                _ => {
                    let _ = monitor.emit(
                        &id,
                        WorkspaceEventBody::Unknown {
                            code: RpcErrorCode::UnknownOutcome,
                        },
                    );
                }
            }
            if let Ok(mut state) = monitor.inner.state.lock() {
                state.live.remove(&id);
            }
        });
        Ok(Submission {
            replay: record.events,
            live: Some(event_rx),
        })
    }
    pub fn cancel_trusted(&self, cancel: &WorkspaceCancel) -> RpcResult<Vec<WorkspaceEvent>> {
        let state = self
            .inner
            .state
            .lock()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let mut record = self
            .inner
            .ledger
            .read(&cancel.request_id)?
            .ok_or(RpcErrorCode::NotFound)?;
        cancel.validate_for(&record.dispatch)?;
        if !record.finished {
            if let Some(entry) = state.live.get(&cancel.request_id) {
                let first = *record.cancel_cause.get_or_insert(cancel.cause);
                self.inner.ledger.store(&record)?;
                entry.cancel.send_replace(Some(first));
            } else {
                record.push(WorkspaceEventBody::Unknown {
                    code: RpcErrorCode::UnknownOutcome,
                })?;
                self.inner.ledger.store(&record)?;
            }
        }
        Ok(record.events)
    }
    pub fn replay_trusted(&self, replay: &WorkspaceReplay) -> RpcResult<Vec<WorkspaceEvent>> {
        Ok(self.resubscribe_trusted(replay)?.replay)
    }
    pub fn resubscribe_trusted(&self, replay: &WorkspaceReplay) -> RpcResult<Submission> {
        let state = self
            .inner
            .state
            .lock()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let mut record = self
            .inner
            .ledger
            .read(&replay.request_id)?
            .ok_or(RpcErrorCode::NotFound)?;
        replay.validate_for(&record.dispatch)?;
        if replay.after_seq > record.events.len() as u64 {
            return Err(RpcErrorCode::SequenceConflict);
        }
        let live = state
            .live
            .get(&replay.request_id)
            .map(|entry| entry.events.subscribe());
        if !record.finished && live.is_none() {
            record.push(WorkspaceEventBody::Unknown {
                code: RpcErrorCode::UnknownOutcome,
            })?;
            self.inner.ledger.store(&record)?;
        }
        Ok(Submission {
            replay: record
                .events
                .into_iter()
                .filter(|e| e.seq > replay.after_seq)
                .collect(),
            live,
        })
    }
    fn emit(&self, id: &str, body: WorkspaceEventBody) -> RpcResult<()> {
        let state = self
            .inner
            .state
            .lock()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let mut record = self
            .inner
            .ledger
            .read(id)?
            .ok_or(RpcErrorCode::StorageUnavailable)?;
        let event = record.push(body)?;
        self.inner.ledger.store(&record)?; // never acknowledge an uncommitted event
        if let Some(live) = state.live.get(id) {
            let _ = live.events.send(event);
        }
        Ok(())
    }
    async fn execute(
        &self,
        dispatch: WorkspaceDispatch,
        prepared: Prepared,
        mut cancel: watch::Receiver<Option<CancelCause>>,
    ) -> RpcResult<()> {
        let id = &dispatch.request.request_id;
        if let Some(cause) = *cancel.borrow() {
            return self.emit(id, WorkspaceEventBody::Cancelled { cause });
        }
        if now_ms() >= dispatch.deadline_unix_ms {
            return self.emit(
                id,
                WorkspaceEventBody::Cancelled {
                    cause: CancelCause::Deadline,
                },
            );
        }
        match prepared {
            Prepared::Run(spec) => self.run(&dispatch, spec, cancel).await,
            fs_operation => {
                let mut work = tokio::task::spawn_blocking(move || execute_fs(fs_operation));
                let budget = Duration::from_millis(
                    dispatch
                        .deadline_unix_ms
                        .saturating_sub(now_ms())
                        .min(MAX_TIMEOUT_MS),
                );
                let result = tokio::select! {
                    result=&mut work=>result.map_err(|_|RpcErrorCode::UnknownOutcome)?,
                    _=tokio::time::sleep(budget)=>return self.emit(id,WorkspaceEventBody::Unknown{code:RpcErrorCode::DeadlineExceeded}),
                    _=cancel.changed()=>return self.emit(id,WorkspaceEventBody::Unknown{code:RpcErrorCode::Cancelled}),
                };
                // A blocking filesystem operation cannot be forcibly stopped.
                // Deadline/cancel above therefore reports unknown, never a
                // fabricated proof that the OS read thread has exited.
                let cause = *cancel.borrow_and_update();
                if let Some(cause) = cause {
                    self.emit(id, WorkspaceEventBody::Cancelled { cause })
                } else if now_ms() >= dispatch.deadline_unix_ms {
                    self.emit(
                        id,
                        WorkspaceEventBody::Cancelled {
                            cause: CancelCause::Deadline,
                        },
                    )
                } else {
                    match result {
                        Ok(result) => self.emit(id, WorkspaceEventBody::Completed { result }),
                        Err(code) => self.emit(id, WorkspaceEventBody::Failed { code }),
                    }
                }
            }
        }
    }
    async fn run(
        &self,
        dispatch: &WorkspaceDispatch,
        mut spec: ProcessSpec,
        mut cancel: watch::Receiver<Option<CancelCause>>,
    ) -> RpcResult<()> {
        let id = &dispatch.request.request_id;
        if let Some(authorization) = &dispatch.execution_authorization {
            if now_ms() >= authorization.expires_at_unix_ms {
                return self.emit(
                    id,
                    WorkspaceEventBody::Failed {
                        code: RpcErrorCode::DeadlineExceeded,
                    },
                );
            }
            let policy = self
                .inner
                .policies
                .lock()
                .map_err(|_| RpcErrorCode::StorageUnavailable)?
                .get(&dispatch.request.workspace_id)
                .cloned()
                .ok_or(RpcErrorCode::Unauthorized)?;
            // Re-resolve after queueing: a directory or symlink swap must not change the granted cwd.
            if let Some(authority) = &policy.prepared {
                authority.revalidate()?;
            }
            let Prepared::Run(current) = prepare_command(&policy, dispatch)? else {
                return Err(RpcErrorCode::ToolDenied);
            };
            spec = current;
        }
        if let Some(cause) = *cancel.borrow() {
            return self.emit(id, WorkspaceEventBody::Cancelled { cause });
        }
        if now_ms() >= dispatch.deadline_unix_ms {
            return self.emit(
                id,
                WorkspaceEventBody::Cancelled {
                    cause: CancelCause::Deadline,
                },
            );
        }
        if dispatch
            .execution_authorization
            .as_ref()
            .is_some_and(|auth| now_ms() >= auth.expires_at_unix_ms)
        {
            return self.emit(
                id,
                WorkspaceEventBody::Failed {
                    code: RpcErrorCode::DeadlineExceeded,
                },
            );
        }
        let mut process = match NativeProcess::spawn(&spec) {
            Ok(process) => process,
            // A Unix ownership-capture failure can happen after spawn. A
            // persisted identity therefore always becomes unknown, never retry.
            Err(_) => {
                return self.emit(
                    id,
                    WorkspaceEventBody::Unknown {
                        code: RpcErrorCode::SpawnFailed,
                    },
                );
            }
        };
        let stdout = process.take_stdout().ok_or(RpcErrorCode::UnknownOutcome)?;
        let stderr = process.take_stderr().ok_or(RpcErrorCode::UnknownOutcome)?;
        let (tx, mut rx) = mpsc::channel(16);
        let out_task = tokio::spawn(pump(stdout, RpcOutputStream::Stdout, tx.clone()));
        let err_task = tokio::spawn(pump(stderr, RpcOutputStream::Stderr, tx));
        let deadline = tokio::time::Instant::now()
            + Duration::from_millis(
                dispatch
                    .deadline_unix_ms
                    .saturating_sub(now_ms())
                    .min(MAX_TIMEOUT_MS),
            );
        let mut ticker = tokio::time::interval(Duration::from_millis(20));
        let mut exit = None;
        let mut drained = false;
        let mut bytes = 0_u64;
        let mut omitted = 0_u64;
        let mut fragments = 0_usize;
        let mut cancellation = None;
        let mut io_failed = false;
        loop {
            if let Some(cause) = *cancel.borrow() {
                cancellation = Some(cause);
                break;
            }
            if exit.is_some() && drained {
                break;
            }
            tokio::select! {biased;
                changed=cancel.changed()=>{if changed.is_err(){cancellation=Some(CancelCause::User);break;}}
                _=tokio::time::sleep_until(deadline)=>{cancellation=Some(CancelCause::Deadline);break;}
                message=rx.recv(),if !drained=>{
                    match message {
                        None=>drained=true,
                        Some(Err(()))=>{io_failed=true;break;}
                        Some(Ok((stream,data)))=>{
                            let keep=if fragments<MAX_OUTPUT_FRAGMENTS {
                                (MAX_OUTPUT_BYTES-bytes).min(data.len() as u64) as usize
                            } else {0};
                            if keep>0 {
                                self.emit(id,WorkspaceEventBody::Output{stream,data:STANDARD.encode(&data[..keep])})?;
                                fragments+=1;bytes+=keep as u64;
                            }
                            omitted=omitted.checked_add((data.len()-keep) as u64).ok_or(RpcErrorCode::OutputLimit)?;
                        }
                    }
                }
                _=ticker.tick()=>{exit=process.try_wait().map_err(|_|RpcErrorCode::UnknownOutcome)?;}
            }
        }
        // Keep readers draining while terminating so pipe backpressure cannot
        // hold the native owner alive. Aborting happens after the cleanup gate.
        let cleanup =
            if cancellation.is_some() || io_failed || !process.tree_is_empty().unwrap_or(false) {
                process
                    .terminate_and_wait(Duration::from_secs(3))
                    .await
                    .map(|receipt| receipt.exit_status)
            } else {
                exit.ok_or_else(|| std::io::Error::other("exit unconfirmed"))
            };
        out_task.abort();
        err_task.abort();
        if omitted > 0 {
            self.emit(
                id,
                WorkspaceEventBody::OutputTruncated {
                    omitted_bytes: omitted,
                },
            )?;
        }
        match cleanup {
            Err(_) => self.emit(
                id,
                WorkspaceEventBody::Unknown {
                    code: RpcErrorCode::UnknownOutcome,
                },
            ),
            Ok(_) if io_failed => self.emit(
                id,
                WorkspaceEventBody::Unknown {
                    code: RpcErrorCode::UnknownOutcome,
                },
            ),
            Ok(_) if cancellation.is_some() => self.emit(
                id,
                WorkspaceEventBody::Cancelled {
                    cause: cancellation.unwrap(),
                },
            ),
            Ok(status) => self.emit(
                id,
                WorkspaceEventBody::Completed {
                    result: WorkspaceResult::Run {
                        exit_code: status.code().unwrap_or(-1),
                        output_bytes: bytes,
                        omitted_bytes: omitted,
                    },
                },
            ),
        }
    }
}

enum Prepared {
    List {
        root: PathBuf,
        path: String,
        limit: u32,
        authority: Option<TrustedWorkspaceRoot>,
    },
    Read {
        root: PathBuf,
        path: String,
        offset: u64,
        max_bytes: u32,
        authority: Option<TrustedWorkspaceRoot>,
    },
    Write {
        root: PathBuf,
        path: String,
        bytes: Vec<u8>,
        authority: Option<TrustedWorkspaceRoot>,
    },
    Run(ProcessSpec),
}
/// The authenticated Core dispatch, not public input, authorizes this one native shell call.
fn prepare_command(policy: &WorkspacePolicy, dispatch: &WorkspaceDispatch) -> RpcResult<Prepared> {
    let authorization = dispatch
        .execution_authorization
        .as_ref()
        .ok_or(RpcErrorCode::ToolDenied)?;
    let WorkspaceOperation::Run { tool_id, args, cwd } = &dispatch.request.operation else {
        return Err(RpcErrorCode::ToolDenied);
    };
    if tool_id != "shell.command" || args.len() != 1 || args[0].trim().is_empty() {
        return Err(RpcErrorCode::ToolDenied);
    }
    if now_ms() >= authorization.expires_at_unix_ms {
        return Err(RpcErrorCode::DeadlineExceeded);
    }
    let cwd = resolve(&policy.root, cwd)?;
    let prefix = resolve(&policy.root, &authorization.cwd_prefix)?;
    if !cwd.is_dir() || !prefix.is_dir() || !cwd.starts_with(&prefix) {
        return Err(RpcErrorCode::PathRejected);
    }
    #[cfg(unix)]
    let (program, argv) = (
        PathBuf::from("/bin/sh"),
        vec![OsString::from("-c"), OsString::from(&args[0])],
    );
    #[cfg(windows)]
    let (program, argv) = {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or(RpcErrorCode::UnsupportedPlatform)?;
        (
            root.join("System32").join("cmd.exe"),
            vec![
                "/D".into(),
                "/S".into(),
                "/C".into(),
                OsString::from(&args[0]),
            ],
        )
    };
    #[cfg(not(any(unix, windows)))]
    return Err(RpcErrorCode::UnsupportedPlatform);
    #[cfg(any(unix, windows))]
    {
        let mut environment = BTreeMap::new();
        for key in [
            "PATH",
            "SystemRoot",
            "WINDIR",
            "TEMP",
            "TMP",
            "HOME",
            "LANG",
        ] {
            if let Some(value) = std::env::var_os(key) {
                environment.insert(OsString::from(key), value);
            }
        }
        let spec = ProcessSpec::new(program, argv, cwd, environment, StdinPolicy::Null)
            .map_err(|_| RpcErrorCode::ToolDenied)?;
        Ok(Prepared::Run(spec))
    }
}

fn prepare(policy: &WorkspacePolicy, request: &WorkspaceRequest) -> RpcResult<Prepared> {
    match &request.operation {
        WorkspaceOperation::List { path, limit } if policy.allow_list => Ok(Prepared::List {
            root: policy.root.clone(),
            path: path.clone(),
            limit: *limit,
            authority: policy.prepared.clone(),
        }),
        WorkspaceOperation::Read {
            path,
            offset,
            max_bytes,
        } if policy.allow_read => Ok(Prepared::Read {
            root: policy.root.clone(),
            path: path.clone(),
            offset: *offset,
            max_bytes: *max_bytes,
            authority: policy.prepared.clone(),
        }),
        WorkspaceOperation::Write { path, data } if policy.allow_write => {
            // The request was already validated; decoding here keeps the bytes
            // bounded once, before any filesystem work starts.
            let bytes = STANDARD
                .decode(data)
                .map_err(|_| RpcErrorCode::InvalidRequest)?;
            if bytes.len() as u64 > MAX_WRITE_BYTES as u64 {
                return Err(RpcErrorCode::InvalidRequest);
            }
            Ok(Prepared::Write {
                root: policy.root.clone(),
                path: path.clone(),
                bytes,
                authority: policy.prepared.clone(),
            })
        }
        WorkspaceOperation::Run { tool_id, args, cwd } => {
            let tool = policy.tools.get(tool_id).ok_or(RpcErrorCode::ToolDenied)?;
            if !tool.argv_variants.iter().any(|allowed| allowed == args) {
                return Err(RpcErrorCode::ToolDenied);
            }
            let cwd = resolve(&policy.root, cwd)?;
            if !cwd.is_dir() {
                return Err(RpcErrorCode::NotDirectory);
            }
            let native_args = tool
                .fixed_prefix
                .iter()
                .chain(args)
                .map(OsString::from)
                .collect();
            let spec = ProcessSpec::new(
                tool.program.clone(),
                native_args,
                cwd,
                tool.environment.clone(),
                StdinPolicy::Null,
            )
            .map_err(|_| RpcErrorCode::ToolDenied)?;
            if spec.application_identity_digest() != tool.application_identity {
                return Err(RpcErrorCode::ToolDenied);
            }
            Ok(Prepared::Run(spec))
        }
        _ => Err(RpcErrorCode::ToolDenied),
    }
}
fn resolve(root: &Path, path: &str) -> RpcResult<PathBuf> {
    validate_relative_path(path, true)?;
    let target = fs::canonicalize(root.join(path)).map_err(|_| RpcErrorCode::NotFound)?;
    if !target.starts_with(root) {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(target)
}
/// Resolve a write target without creating anything: the parent must already be
/// a contained canonical directory in the workspace, the final component must
/// be a single legal name, and an existing target must be a regular file whose
/// permission bits the replacing inode has to keep; `None` means the name is
/// still free. Every byte afterwards travels through the generic
/// `verify_open_file_inside` re-check, so a swap between this decision and the
/// open is refused rather than followed.
fn write_target(root: &Path, path: &str) -> RpcResult<(PathBuf, Option<fs::Metadata>)> {
    validate_write_path(path)?;
    let (parent, name) = path
        .rsplit_once('/')
        .map_or(("", path), |(parent, name)| (parent, name));
    let parent = resolve(root, parent)?;
    if !parent.is_dir() {
        return Err(RpcErrorCode::NotDirectory);
    }
    let target = parent.join(name);
    let existing = match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(RpcErrorCode::PathRejected);
        }
        // Only a regular file is ever replaced: a directory, FIFO or device is refused by the
        // decision itself instead of being opened and then found to be the wrong kind.
        Ok(metadata) if !metadata.is_file() => return Err(RpcErrorCode::NotFile),
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(RpcErrorCode::NotFound),
    };
    Ok((target, existing))
}
/// Execute one already-admitted filesystem operation. Every path decision below uses only the
/// decided root and the canonical names the request grammar admitted: no Git metadata or Git
/// command is consulted to list a directory, read a file or name a write target. The optional
/// prepared identity is revalidated around the operation, which is the owning policy's own
/// binding check, so a plain explicitly authorized directory root reaches exactly the same arms a
/// prepared worktree does.
fn execute_fs(operation: Prepared) -> RpcResult<WorkspaceResult> {
    match operation {
        Prepared::List {
            root,
            path,
            limit,
            authority,
        } => {
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            let directory = resolve(&root, &path)?;
            if !directory.is_dir() {
                return Err(RpcErrorCode::NotDirectory);
            }
            let mut entries = BTreeMap::new();
            let mut truncated = false;
            for (index, entry) in fs::read_dir(&directory)
                .map_err(|_| RpcErrorCode::NotFound)?
                .enumerate()
            {
                if index >= 4096 {
                    truncated = true;
                    break;
                }
                let entry = entry.map_err(|_| RpcErrorCode::NotFound)?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if validate_relative_path(&name, false).is_err() || name.contains('/') {
                    continue;
                }
                let relative = if path.is_empty() {
                    name.clone()
                } else {
                    format!("{path}/{name}")
                };
                let Ok(child) = resolve(&root, &relative) else {
                    continue;
                };
                let kind = if child.is_dir() {
                    EntryKind::Directory
                } else if child.is_file() {
                    EntryKind::File
                } else {
                    continue;
                };
                entries.insert(name.clone(), WorkspaceEntry { name, kind });
                if entries.len() > limit as usize {
                    truncated = true;
                    break;
                }
            }
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            Ok(WorkspaceResult::List {
                entries: entries.into_values().take(limit as usize).collect(),
                truncated,
            })
        }
        Prepared::Read {
            root,
            path,
            offset,
            max_bytes,
            authority,
        } => {
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            let path = resolve(&root, &path)?;
            let mut file = File::open(&path).map_err(|_| RpcErrorCode::NotFound)?;
            if !file
                .metadata()
                .map_err(|_| RpcErrorCode::NotFound)?
                .is_file()
            {
                return Err(RpcErrorCode::NotFile);
            }
            verify_open_file_inside(&file, &root)?;
            file.seek(SeekFrom::Start(offset))
                .map_err(|_| RpcErrorCode::InvalidRequest)?;
            let mut data = Vec::new();
            file.take(max_bytes as u64 + 1)
                .read_to_end(&mut data)
                .map_err(|_| RpcErrorCode::NotFound)?;
            let truncated = data.len() > max_bytes as usize;
            data.truncate(max_bytes as usize);
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            Ok(WorkspaceResult::Read {
                data: STANDARD.encode(data),
                offset,
                truncated,
            })
        }
        Prepared::Write {
            root,
            path,
            bytes,
            authority,
        } => {
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            let (target, mut existing) = write_target(&root, &path)?;
            // Nothing is truncated here. An existing target must first prove, through the same
            // handle-path check the old in-place writer used, that it is still this process's
            // writable regular file inside the root: a target swapped for a symlink or for a file
            // it may not write is refused before any byte of any name changes.
            if existing.is_some() {
                let probe = open_existing_write_target(&target)?;
                if let Err(code) = verify_open_file_inside(&probe, &root) {
                    drop(probe);
                    return Err(code);
                }
                let opened = probe
                    .metadata()
                    .map_err(|_| RpcErrorCode::StorageUnavailable)?;
                // The opened handle, not the earlier path metadata, decides what is replaced and
                // which mode the replacement must keep.
                if !opened.is_file() {
                    return Err(RpcErrorCode::NotFile);
                }
                existing = Some(opened);
                drop(probe);
            }
            let created = existing.is_none();
            // The complete bytes are written and synced into a unique sibling of the target, so a
            // crash or a failed write can only leave a removable sibling behind, never a
            // half-written workspace file under the requested name.
            let staged = WriteTemporary::stage(
                &root,
                &target,
                &bytes,
                existing.as_ref().map(fs::Metadata::permissions),
            )?;
            // The binding must still hold before the single commit point, so a write that
            // invalidated the prepared identity leaves the target untouched instead of
            // destroying content the caller is no longer authorized to replace.
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            staged.publish(&target)?;
            // ... and it must still hold after the only mutating operation, so a
            // write that invalidated the prepared identity is reported, not
            // silently accepted.
            if let Some(authority) = &authority {
                authority.revalidate()?;
            }
            Ok(WorkspaceResult::Write {
                bytes_written: bytes.len() as u64,
                created,
            })
        }
        Prepared::Run(_) => Err(RpcErrorCode::InvalidRequest),
    }
}
/// Open one already-decided write target only to prove it may still be replaced. Nothing is
/// created and nothing is truncated, so a refused or swapped target keeps every byte it had. On
/// Unix the narrowest available guard is `O_NOFOLLOW`, so a final component swapped for a symlink
/// fails the open itself; elsewhere the existing handle-path proof (`verify_open_file_inside`)
/// runs on the returned handle.
#[cfg(unix)]
fn open_existing_write_target(target: &Path) -> RpcResult<File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        // O_NONBLOCK keeps a swapped-in FIFO from blocking the owner while it is judged.
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(target)
        .map_err(|error| {
            if error.raw_os_error() == Some(libc::ELOOP) {
                RpcErrorCode::PathRejected
            } else {
                RpcErrorCode::StorageUnavailable
            }
        })
}
#[cfg(not(unix))]
fn open_existing_write_target(target: &Path) -> RpcResult<File> {
    fs::OpenOptions::new()
        .write(true)
        .open(target)
        .map_err(|_| RpcErrorCode::StorageUnavailable)
}
/// One staged replacement for an already-decided write target.
///
/// The sibling is created with `create_new` in the target's own directory, so its name is unique,
/// an existing leaf is never followed, and the final rename can only replace a directory entry
/// inside that same directory. Bytes are written and synced while the target still keeps its old
/// content; the rename is the single commit point. A sibling that never publishes (write, sync,
/// permission or revalidation failure) is removed on drop.
struct WriteTemporary {
    /// On Unix the sibling's directory is held open, so the create, the publish and the cleanup
    /// are all fd-relative and never resolve the path again after it was admitted.
    #[cfg(unix)]
    directory: File,
    /// Name of this sibling inside `directory`.
    #[cfg(unix)]
    name: OsString,
    /// The authorized root this sibling and its target must stay inside.
    #[cfg(unix)]
    root: PathBuf,
    path: PathBuf,
    published: bool,
}
impl WriteTemporary {
    /// Write and sync `bytes` into a fresh sibling of `target`, keeping `existing`'s permission
    /// bits so a replacement does not silently narrow or widen a file's mode. A brand-new file
    /// keeps the private mode the sibling was created with: that is stricter than the umask
    /// default the in-place writer produced, and it is the only default this process can apply
    /// without reading another process's umask.
    fn stage(
        root: &Path,
        target: &Path,
        bytes: &[u8],
        existing: Option<fs::Permissions>,
    ) -> RpcResult<Self> {
        let (staged, mut file) = Self::create(root, target)?;
        let written = Self::fill(&mut file, bytes, existing);
        // The handle is closed before the guard can remove the sibling (an open file cannot be
        // deleted on Windows) and before the publish renames it.
        drop(file);
        written.map(|()| staged)
    }
    /// Apply the replacement mode, write every byte and sync, so a publish can never name unsynced
    /// or partially written content.
    fn fill(file: &mut File, bytes: &[u8], existing: Option<fs::Permissions>) -> RpcResult<()> {
        // Bytes first: the sibling keeps the private 0600 it was created with for as long as its
        // content is incomplete. The replaced file's own mode is copied through the open handle
        // afterwards, never through the path and never before the write.
        file.write_all(bytes)
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        if let Some(permissions) = existing {
            file.set_permissions(permissions)
                .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        }
        // The rename must never be reachable with unsynced bytes: a crash between a rename and a
        // later flush would publish an empty or partial file under the real name, which is exactly
        // what this staging exists to prevent.
        file.sync_all()
            .map_err(|_| RpcErrorCode::StorageUnavailable)
    }
    /// Create the sibling relative to the admitted directory. The directory handle is checked
    /// against both the path that named it and the authorized root, and the sibling handle is
    /// checked again, so a parent swapped for a link or moved out of the root is refused.
    #[cfg(unix)]
    fn create(root: &Path, target: &Path) -> RpcResult<(Self, File)> {
        use std::os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::MetadataExt, fs::OpenOptionsExt},
        };
        let parent = target.parent().ok_or(RpcErrorCode::PathRejected)?;
        let directory = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(parent)
            .map_err(|_| RpcErrorCode::PathRejected)?;
        let opened = directory
            .metadata()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let named = fs::metadata(parent).map_err(|_| RpcErrorCode::PathRejected)?;
        // The handle must be the directory the decision named; otherwise the path was swapped
        // between the decision and this open and nothing may be written through it.
        if !opened.is_dir() || opened.dev() != named.dev() || opened.ino() != named.ino() {
            return Err(RpcErrorCode::PathRejected);
        }
        verify_open_file_inside(&directory, root)?;
        // A short opaque name stays legal when the requested name is already at the directory's
        // name-length limit, and it never collides with a name the request grammar admits as a
        // write target of its own.
        let name = OsString::from(format!(".loom-write-{}.tmp", uuid::Uuid::new_v4().simple()));
        let c_name =
            std::ffi::CString::new(name.as_bytes()).map_err(|_| RpcErrorCode::PathRejected)?;
        let fd = unsafe {
            // SAFETY: `c_name` is NUL-terminated and outlives the call; the directory handle is
            // live. O_EXCL refuses every existing leaf, O_NOFOLLOW refuses a link, and the mode
            // keeps half-written bytes private.
            libc::openat(
                directory.as_raw_fd(),
                c_name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                libc::c_uint::from(0o600_u16),
            )
        };
        if fd < 0 {
            return Err(match std::io::Error::last_os_error().raw_os_error() {
                Some(libc::ELOOP) | Some(libc::EEXIST) => RpcErrorCode::PathRejected,
                _ => RpcErrorCode::StorageUnavailable,
            });
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let staged = Self {
            path: parent.join(&name),
            directory,
            name,
            root: root.to_owned(),
            published: false,
        };
        // The same handle-path proof the target open uses: a sibling that the OS resolved outside
        // the root is refused and removed by the guard.
        if let Err(code) = verify_open_file_inside(&file, root) {
            drop(file);
            return Err(code);
        }
        Ok((staged, file))
    }
    #[cfg(not(unix))]
    fn create(root: &Path, target: &Path) -> RpcResult<(Self, File)> {
        let parent = target.parent().ok_or(RpcErrorCode::PathRejected)?;
        let path = parent.join(format!(".loom-write-{}.tmp", uuid::Uuid::new_v4().simple()));
        let file = create_write_temporary(&path)?;
        let staged = Self {
            path,
            published: false,
        };
        // The parent directory could have been swapped for a link after the decision: the
        // handle-path proof refuses a sibling that the OS resolved outside the root, and the
        // guard removes it.
        if let Err(code) = verify_open_file_inside(&file, root) {
            drop(file);
            return Err(code);
        }
        Ok((staged, file))
    }
    #[cfg(test)]
    fn path(&self) -> &Path {
        &self.path
    }
    /// Replace the target name with the synced sibling in one step. A destination that became a
    /// link, a directory or another non-file after the decision is refused instead of replaced,
    /// and the staged sibling is removed by the guard.
    #[cfg(unix)]
    fn publish(mut self, target: &Path) -> RpcResult<()> {
        use std::os::{
            fd::AsRawFd,
            unix::{ffi::OsStrExt, fs::MetadataExt},
        };
        let name = target.file_name().ok_or(RpcErrorCode::PathRejected)?;
        // The held directory must still be the admitted one: a whole subtree moved out of the
        // authorized root (or replaced by another directory) fails here, before the commit, even
        // though every operation below is fd-relative.
        verify_open_file_inside(&self.directory, &self.root)?;
        let parent = self.path.parent().ok_or(RpcErrorCode::PathRejected)?;
        let held = self
            .directory
            .metadata()
            .map_err(|_| RpcErrorCode::StorageUnavailable)?;
        let named = fs::metadata(parent).map_err(|_| RpcErrorCode::PathRejected)?;
        if !named.is_dir() || held.dev() != named.dev() || held.ino() != named.ino() {
            return Err(RpcErrorCode::PathRejected);
        }
        let c_target =
            std::ffi::CString::new(name.as_bytes()).map_err(|_| RpcErrorCode::PathRejected)?;
        let c_temp =
            std::ffi::CString::new(self.name.as_bytes()).map_err(|_| RpcErrorCode::PathRejected)?;
        // The destination is re-read relative to the held directory with AT_SYMLINK_NOFOLLOW, so a
        // target swapped for a link is refused instead of replaced and a non-file is refused
        // instead of overwritten.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        let queried = unsafe {
            libc::fstatat(
                self.directory.as_raw_fd(),
                c_target.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if queried == 0 {
            let kind = stat.st_mode & libc::S_IFMT;
            if kind == libc::S_IFLNK {
                return Err(RpcErrorCode::PathRejected);
            }
            if kind != libc::S_IFREG {
                return Err(RpcErrorCode::NotFile);
            }
        } else if std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOENT) {
            return Err(RpcErrorCode::PathRejected);
        }
        let renamed = unsafe {
            // SAFETY: both names are NUL-terminated and relative to the live directory handle, so
            // the commit cannot be redirected by a path swap at any point.
            libc::renameat(
                self.directory.as_raw_fd(),
                c_temp.as_ptr(),
                self.directory.as_raw_fd(),
                c_target.as_ptr(),
            )
        };
        if renamed != 0 {
            return Err(RpcErrorCode::StorageUnavailable);
        }
        // Best-effort parent directory fsync for rename durability; publish already succeeded.
        let _ = self.directory.sync_all();
        self.published = true;
        Ok(())
    }
    #[cfg(not(unix))]
    fn publish(mut self, target: &Path) -> RpcResult<()> {
        match fs::symlink_metadata(target) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(RpcErrorCode::PathRejected);
            }
            Ok(metadata) if !metadata.is_file() => return Err(RpcErrorCode::NotFile),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(RpcErrorCode::NotFound),
        }
        replace_file(&self.path, target)?;
        self.published = true;
        Ok(())
    }
}
impl Drop for WriteTemporary {
    fn drop(&mut self) {
        if self.published {
            return;
        }
        // Only this request's own `create_new` sibling is ever removed: the target keeps the
        // content it had before the failed write.
        #[cfg(unix)]
        {
            use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
            if let Ok(name) = std::ffi::CString::new(self.name.as_bytes()) {
                unsafe {
                    // SAFETY: the name is NUL-terminated and relative to the live directory
                    // handle; only our own O_EXCL sibling can carry it.
                    libc::unlinkat(self.directory.as_raw_fd(), name.as_ptr(), 0);
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
/// Create one unique staging sibling. `create_new` refuses every existing leaf, including a
/// dangling symlink, so no name race can make this open write through a link.
#[cfg(not(unix))]
fn create_write_temporary(path: &Path) -> RpcResult<File> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| RpcErrorCode::StorageUnavailable)
}
/// Publish a synced sibling under the target's name on a platform without `renameat`, where the
/// caller already re-checked the destination entry. Unix commits with `renameat` relative to the
/// held directory handle instead.
#[cfg(not(unix))]
fn replace_file(source: &Path, destination: &Path) -> RpcResult<()> {
    fs::rename(source, destination).map_err(|_| RpcErrorCode::StorageUnavailable)
}
#[cfg(target_os = "linux")]
fn verify_open_file_inside(file: &File, root: &Path) -> RpcResult<()> {
    use std::os::fd::AsRawFd;
    let final_path = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| RpcErrorCode::PathRejected)?;
    if final_path.starts_with(root) {
        Ok(())
    } else {
        Err(RpcErrorCode::PathRejected)
    }
}
#[cfg(windows)]
fn verify_open_file_inside(file: &File, root: &Path) -> RpcResult<()> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buffer = vec![0_u16; 32768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    };
    if length == 0 || length as usize >= buffer.len() {
        return Err(RpcErrorCode::PathRejected);
    }
    let final_path = PathBuf::from(OsString::from_wide(&buffer[..length as usize]));
    if final_path.starts_with(root) {
        Ok(())
    } else {
        Err(RpcErrorCode::PathRejected)
    }
}
#[cfg(target_os = "macos")]
fn verify_open_file_inside(file: &File, root: &Path) -> RpcResult<()> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStringExt};
    let mut path = vec![0_u8; 1024];
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) } < 0 {
        return Err(RpcErrorCode::PathRejected);
    }
    path.truncate(path.iter().position(|b| *b == 0).unwrap_or(path.len()));
    if PathBuf::from(OsString::from_vec(path)).starts_with(root) {
        Ok(())
    } else {
        Err(RpcErrorCode::PathRejected)
    }
}
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn verify_open_file_inside(_: &File, _: &Path) -> RpcResult<()> {
    Err(RpcErrorCode::UnsupportedPlatform)
}

async fn pump<R: AsyncRead + Unpin>(
    mut reader: R,
    stream: RpcOutputStream,
    tx: mpsc::Sender<Result<(RpcOutputStream, Vec<u8>), ()>>,
) {
    let mut buffer = vec![0_u8; MAX_CHUNK_BYTES as usize];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(n) => {
                if tx.send(Ok((stream, buffer[..n].to_vec()))).await.is_err() {
                    break;
                }
            }
            Err(_) => {
                let _ = tx.send(Err(())).await;
                break;
            }
        }
    }
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|n| u64::try_from(n.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(u64::MAX)
}
#[cfg(test)]
mod atomic_write_tests {
    use super::*;

    /// A canonical, Git-less root with one writable child directory.
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../_artifacts/node-rpc-tests")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(path.join("plain")).unwrap();
        fs::canonicalize(path).unwrap()
    }

    fn names(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn write(root: &Path, path: &str, bytes: &[u8]) -> RpcResult<WorkspaceResult> {
        execute_fs(Prepared::Write {
            root: root.to_owned(),
            path: path.into(),
            bytes: bytes.to_vec(),
            authority: None,
        })
    }

    /// The commit is one rename of an already complete sibling: creating and then replacing a
    /// target publishes exactly one entry and never a staged leftover.
    #[test]
    fn write_creates_and_replaces_without_leaving_a_sibling() {
        let root = fixture();
        let workspace = root.join("plain");
        assert!(matches!(
            write(&workspace, "report.md", b"# first\n"),
            Ok(WorkspaceResult::Write {
                bytes_written: 8,
                created: true
            })
        ));
        assert_eq!(fs::read(workspace.join("report.md")).unwrap(), b"# first\n");
        assert!(matches!(
            write(&workspace, "report.md", b"second"),
            Ok(WorkspaceResult::Write {
                bytes_written: 6,
                created: false
            })
        ));
        assert_eq!(fs::read(workspace.join("report.md")).unwrap(), b"second");
        assert_eq!(names(&workspace), vec!["report.md".to_owned()]);
        fs::remove_dir_all(root).unwrap();
    }

    /// A staged sibling is unique, private on Unix and removed when it never publishes, so an
    /// aborted write cannot leave workspace content behind.
    #[test]
    fn unpublished_sibling_is_unique_private_and_removed() {
        let root = fixture();
        let workspace = root.join("plain");
        let target = workspace.join("target.txt");
        let first = WriteTemporary::stage(&workspace, &target, b"one", None).unwrap();
        let second = WriteTemporary::stage(&workspace, &target, b"two", None).unwrap();
        assert_ne!(first.path(), second.path());
        assert_eq!(fs::read(first.path()).unwrap(), b"one");
        assert_eq!(fs::read(second.path()).unwrap(), b"two");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::symlink_metadata(first.path())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        drop(first);
        drop(second);
        assert!(!target.exists());
        assert!(names(&workspace).is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    /// A replacement keeps the mode of the file it replaces instead of the private mode of the
    /// staged sibling, and a target this process may not write is still refused untouched.
    #[cfg(unix)]
    #[test]
    fn replacement_keeps_the_existing_mode_and_refuses_a_read_only_target() {
        use std::os::unix::fs::PermissionsExt;
        let root = fixture();
        let workspace = root.join("plain");
        let script = workspace.join("script.sh");
        fs::write(&script, b"old").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o750)).unwrap();
        assert!(matches!(
            write(&workspace, "script.sh", b"new"),
            Ok(WorkspaceResult::Write {
                bytes_written: 3,
                created: false
            })
        ));
        assert_eq!(fs::read(&script).unwrap(), b"new");
        assert_eq!(
            fs::symlink_metadata(&script).unwrap().permissions().mode() & 0o777,
            0o750
        );
        let locked = workspace.join("locked.txt");
        fs::write(&locked, b"keep").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o400)).unwrap();
        let refused = write(&workspace, "locked.txt", b"clobber");
        if refused.is_err() {
            assert_eq!(refused.err(), Some(RpcErrorCode::StorageUnavailable));
            assert_eq!(fs::read(&locked).unwrap(), b"keep");
            let expected: Vec<String> = vec!["locked.txt".into(), "script.sh".into()];
            assert_eq!(names(&workspace), expected);
        } else {
            // A privileged runner may write a 0400 file, so the refusal is only asserted where
            // the owner probe can actually refuse.
            eprintln!("READ_ONLY_PROBE_SKIPPED: privileged runner may write a 0400 file");
        }
        fs::remove_dir_all(root).unwrap();
    }

    /// A final component swapped for a symlink is refused, the link target keeps every byte and no
    /// staged sibling survives the refusal.
    #[test]
    fn a_symlinked_target_is_refused_and_its_link_target_is_untouched() {
        let root = fixture();
        let workspace = root.join("plain");
        fs::write(root.join("outside.txt"), b"OUTSIDE_SECRET").unwrap();
        let link = workspace.join("link.txt");
        let outside = root.join("outside.txt");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &link);
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&outside, &link);
        if linked.is_err() {
            eprintln!("SYMLINK_PROBE_UNAVAILABLE: OS did not permit fixture link creation");
            fs::remove_dir_all(root).unwrap();
            return;
        }
        assert_eq!(
            write(&workspace, "link.txt", b"ESCAPED").err(),
            Some(RpcErrorCode::PathRejected)
        );
        assert_eq!(
            fs::read(root.join("outside.txt")).unwrap(),
            b"OUTSIDE_SECRET"
        );
        assert_eq!(names(&workspace), vec!["link.txt".to_owned()]);
        fs::remove_dir_all(root).unwrap();
    }

    /// A hard link to a file outside the root is a second name for the same inode. Replacing the
    /// decided entry must leave that other name and its bytes untouched, which an in-place writer
    /// could not do because it wrote through the shared inode.
    #[cfg(unix)]
    #[test]
    fn a_hard_linked_target_is_replaced_without_editing_the_other_name() {
        let root = fixture();
        let workspace = root.join("plain");
        let outside = root.join("outside.txt");
        fs::write(&outside, b"OUTSIDE_SECRET").unwrap();
        fs::hard_link(&outside, workspace.join("linked.txt")).unwrap();
        assert!(matches!(
            write(&workspace, "linked.txt", b"replaced"),
            Ok(WorkspaceResult::Write {
                bytes_written: 8,
                created: false
            })
        ));
        assert_eq!(fs::read(workspace.join("linked.txt")).unwrap(), b"replaced");
        assert_eq!(fs::read(&outside).unwrap(), b"OUTSIDE_SECRET");
        fs::remove_dir_all(root).unwrap();
    }

    /// A parent directory moved out of the authorized root after the sibling was staged must not
    /// commit: the held directory is re-proven against the root and against the parent path's own
    /// identity, the target keeps its bytes and the fd-relative guard removes the sibling.
    #[cfg(unix)]
    #[test]
    fn publish_refuses_a_parent_directory_moved_out_of_the_root() {
        let root = fixture();
        let workspace = root.join("plain");
        let nested = workspace.join("nested");
        fs::create_dir(&nested).unwrap();
        let target = nested.join("kept.txt");
        fs::write(&target, b"ORIGINAL").unwrap();
        let staged = WriteTemporary::stage(&workspace, &target, b"STAGED", None).unwrap();
        // The whole granted subtree leaves the authorized root after the sibling exists.
        let moved = root.join("moved-out");
        fs::rename(&nested, &moved).unwrap();
        assert_eq!(
            staged.publish(&target).err(),
            Some(RpcErrorCode::PathRejected)
        );
        assert_eq!(fs::read(moved.join("kept.txt")).unwrap(), b"ORIGINAL");
        assert_eq!(names(&moved), vec!["kept.txt".to_owned()]);
        fs::remove_dir_all(root).unwrap();
    }

    /// A destination that became a directory between the decision and the commit is refused, and
    /// the staged sibling is cleaned up rather than left inside the workspace.
    #[test]
    fn publish_refuses_a_destination_that_became_a_directory() {
        let root = fixture();
        let workspace = root.join("plain");
        let target = workspace.join("became-a-dir");
        let staged = WriteTemporary::stage(&workspace, &target, b"bytes", None).unwrap();
        fs::create_dir(&target).unwrap();
        assert_eq!(staged.publish(&target).err(), Some(RpcErrorCode::NotFile));
        assert!(target.is_dir());
        assert_eq!(names(&workspace), vec!["became-a-dir".to_owned()]);
        fs::remove_dir_all(root).unwrap();
    }

    /// File operations are decided only by the policy root, the admitted relative names and the
    /// optional prepared identity: a plain authorized directory with no Git metadata at all
    /// reaches the same list/read/write arms a prepared worktree does.
    #[test]
    fn plain_directory_root_serves_list_read_and_write_without_git_metadata() {
        let root = fixture();
        let workspace = root.join("plain");
        assert!(!workspace.join(".git").exists());
        assert!(matches!(
            write(&workspace, "notes.md", b"plain root\n"),
            Ok(WorkspaceResult::Write {
                bytes_written: 11,
                created: true
            })
        ));
        let read = execute_fs(Prepared::Read {
            root: workspace.clone(),
            path: "notes.md".into(),
            offset: 6,
            max_bytes: 8,
            authority: None,
        });
        assert!(matches!(
            &read,
            Ok(WorkspaceResult::Read { data, offset: 6, truncated: false })
                if STANDARD.decode(data.as_bytes()).unwrap() == b"root\n"
        ));
        let list = execute_fs(Prepared::List {
            root: workspace.clone(),
            path: String::new(),
            limit: 8,
            authority: None,
        });
        assert!(matches!(
            &list,
            Ok(WorkspaceResult::List { entries, truncated: false })
                if entries.len() == 1
                    && entries[0].name == "notes.md"
                    && entries[0].kind == EntryKind::File
        ));
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
#[path = "workspace_rpc_tests.rs"]
mod tests;
