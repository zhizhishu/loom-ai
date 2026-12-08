//! Transport for Core-authorized workspace calls. This is independent of the
//! native process launcher: the parent agent remains in its existing session.
//! Dispatches carry trusted Core identity; implementors must fence connection
//! generations and persist admission before delivering any side effect.
use crate::{
    db::Database,
    managed_process::{
        ManagedProcess, ManagedProcessLaunchSpec, ManagedProcessPurpose, ManagedStdinPolicy,
        ManagedWindowsArgvDialect,
    },
    runtime_process::{RuntimeExitStatus, RuntimeProcess},
    workspace_rpc::{RequestState, RequestStatus, WorkspaceRpcStore},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use loom_protocol::workspace_rpc::{
    CancelCause, MAX_CHUNK_BYTES, MAX_OUTPUT_BYTES, RPC_VERSION, RpcErrorCode, RpcOutputStream,
    WorkspaceCancel, WorkspaceDispatch, WorkspaceEvent, WorkspaceEventBody,
    WorkspaceExecutionAuthorization, WorkspaceOperation, WorkspaceReplay, WorkspaceResult,
};
use rusqlite::{OptionalExtension, params};
use std::{
    collections::BTreeMap,
    ffi::{OsStr, OsString},
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex as SyncMutex, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::{Mutex, mpsc, watch},
};

pub type WorkspaceRpcFuture<T> =
    Pin<Box<dyn Future<Output = Result<T, RpcErrorCode>> + Send + 'static>>;

pub trait WorkspaceRpcTransport: Send + Sync {
    fn connection_generation(&self, node_id: String) -> WorkspaceRpcFuture<Option<u64>>;
    fn submit(
        &self,
        dispatch: WorkspaceDispatch,
        connection_generation: u64,
    ) -> WorkspaceRpcFuture<()>;
    fn cancel(
        &self,
        owner_node_id: String,
        connection_generation: u64,
        cancel: WorkspaceCancel,
    ) -> WorkspaceRpcFuture<()>;
    fn replay(
        &self,
        owner_node_id: String,
        connection_generation: u64,
        replay: WorkspaceReplay,
    ) -> WorkspaceRpcFuture<()>;
}

// ---------------------------------------------------------------------------
// Core-local execution
// ---------------------------------------------------------------------------

/// The local execution row has exactly one owner: this Core process, on this
/// Host. There is no reconnect to fence and a restart cannot resume an
/// interrupted child — the journal turns every in-flight local request into
/// `Unknown` and nothing is ever replayed. A constant generation is therefore
/// the honest fence, and every event append still has to match it.
pub(crate) const LOCAL_NODE_GENERATION: u64 = 1;

/// Data events one local request may append. The journal reserves its final
/// slot for a terminal event, so this stays well below that bound.
const MAX_OUTPUT_FRAGMENTS: usize = 256;

/// Bounded cleanup after a cancellation or an unconfirmed exit.
const CLEANUP_BUDGET: Duration = Duration::from_secs(3);

/// How often an already running child re-checks its parent Run, its Action and
/// the Mission policy revision. A change kills the process and reports it.
const REVALIDATE_EVERY: Duration = Duration::from_millis(500);

/// The only variables a Core-local workspace command may see. Everything else
/// Core inherited — provider credentials, tokens, unrelated user configuration —
/// is removed before the child is created.
const ALLOWED_ENVIRONMENT: [&str; 7] = [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "HOME",
    "LANG",
];

/// One process-wide table of live local children, keyed by owning node *and*
/// immutable request id so two Core databases in one process can never collide on
/// a request id alone. It is not a queue and not a second scheduler: an entry
/// exists only while exactly one already-journaled child runs, and its only job is
/// to carry a cancellation signal to that child.
type LiveKey = (String, String);

fn live_key(node: &str, request_id: &str) -> LiveKey {
    (node.to_owned(), request_id.to_owned())
}

fn live_executions() -> &'static SyncMutex<BTreeMap<LiveKey, watch::Sender<Option<CancelCause>>>> {
    static LIVE: OnceLock<SyncMutex<BTreeMap<LiveKey, watch::Sender<Option<CancelCause>>>>> =
        OnceLock::new();
    LIVE.get_or_init(|| SyncMutex::new(BTreeMap::new()))
}

fn register_live(
    node: &str,
    request_id: &str,
    signal: &watch::Sender<Option<CancelCause>>,
) -> Result<(), RpcErrorCode> {
    let mut live = live_executions()
        .lock()
        .map_err(|_| RpcErrorCode::StorageUnavailable)?;
    let key = live_key(node, request_id);
    if live.contains_key(&key) {
        return Err(RpcErrorCode::Busy);
    }
    live.insert(key, signal.clone());
    Ok(())
}

fn take_live(node: &str, request_id: &str) {
    if let Ok(mut live) = live_executions().lock() {
        live.remove(&live_key(node, request_id));
    }
}

fn has_live(node: &str, request_id: &str) -> bool {
    live_executions()
        .lock()
        .map(|live| live.contains_key(&live_key(node, request_id)))
        .unwrap_or(false)
}

/// Signal the running child of this request. The first cause wins, exactly as
/// the Node retains the first reason it saw.
fn signal_cancel(node: &str, request_id: &str, cause: CancelCause) -> bool {
    let Ok(live) = live_executions().lock() else {
        return false;
    };
    let Some(signal) = live.get(&live_key(node, request_id)) else {
        return false;
    };
    if signal.borrow().is_none() {
        let _ = signal.send_replace(Some(cause));
    }
    true
}

/// Execute an approved workspace command inside this Core process.
///
/// The root comes from the persisted `mission_workspace` row of this Run's own
/// Mission on this Host, never from model input: the model may only name a
/// workspace id it is already authorized for plus a relative `cwd`. Everything
/// after admission is the lifecycle the Node implements — bounded output, a
/// fixed deadline, cancellation and process-tree cleanup — with the journal as
/// the only evidence.
///
/// `personal_host` is Core's own confinement decision for this *deployment*,
/// captured when the transport is built. It is not a live latch read: a spawned
/// task cannot borrow Core, so the same captured value is re-asserted at the last
/// moment before a child would exist. That value is sound as a deployment fact —
/// `loom_host` starts every tenant Core confined at startup, so a Member's shared
/// cloud Host never reaches transport selection at all, and a later latch flip on
/// a personal Core can only refuse *new* commands, never revoke one already
/// prepared. This residual is deliberate and is not reported as a live recheck.
pub(crate) struct LocalWorkspaceRpcTransport {
    database: Arc<Mutex<Database>>,
    node_id: String,
    personal_host: bool,
}

impl LocalWorkspaceRpcTransport {
    pub(crate) fn new(
        database: Arc<Mutex<Database>>,
        node_id: impl Into<String>,
        personal_host: bool,
    ) -> Self {
        Self {
            database,
            node_id: node_id.into(),
            personal_host,
        }
    }
}

impl WorkspaceRpcTransport for LocalWorkspaceRpcTransport {
    fn connection_generation(&self, node_id: String) -> WorkspaceRpcFuture<Option<u64>> {
        let mine = self.node_id.clone();
        Box::pin(async move { Ok((node_id == mine).then_some(LOCAL_NODE_GENERATION)) })
    }

    fn submit(
        &self,
        dispatch: WorkspaceDispatch,
        connection_generation: u64,
    ) -> WorkspaceRpcFuture<()> {
        let database = self.database.clone();
        let node = self.node_id.clone();
        let personal_host = self.personal_host;
        Box::pin(async move {
            // A Host that serves other people never executes here, whoever the
            // owner is and whatever the request claims. This is the explicit
            // cloud-Member hard refusal, before anything is journaled. The same
            // captured deployment fact is re-asserted immediately before spawn.
            if !personal_host {
                return Err(RpcErrorCode::ToolDenied);
            }
            if dispatch.owner_node_id != node || connection_generation != LOCAL_NODE_GENERATION {
                return Err(RpcErrorCode::WrongNode);
            }
            dispatch.validate()?;
            let authorization = dispatch
                .execution_authorization
                .clone()
                .ok_or(RpcErrorCode::ToolDenied)?;
            if !is_shell_command(&dispatch.request.operation) {
                // This Host owns exactly one prepared directory; list/read/write
                // stay on the remote Node path and are not reinterpreted here.
                return Err(RpcErrorCode::ToolDenied);
            }
            tokio::runtime::Handle::try_current().map_err(|_| RpcErrorCode::UnsupportedPlatform)?;
            let accepted_at = now_ms();
            if accepted_at >= dispatch.deadline_unix_ms
                || accepted_at >= authorization.expires_at_unix_ms
            {
                return Err(RpcErrorCode::DeadlineExceeded);
            }
            // Resolve the launch before the dispatch receipt, so a refused root,
            // cwd or program is still a known-unsent request.
            let (spec, working_directory) = {
                let database = database.lock().await;
                let root = local_workspace_root(database.connection(), &dispatch, &node)?;
                let working_directory = contained_working_directory(&root, &dispatch)?;
                let spec = local_command_spec(&working_directory, &dispatch)?;
                // The exact directory the spec was built from is carried to the
                // last guard: a later, different root must not launch this spec.
                debug_assert_eq!(spec.working_directory(), working_directory.as_path());
                (spec, working_directory)
            };
            let (cancel, cancel_rx) = watch::channel(None);
            register_live(&node, &dispatch.request.request_id, &cancel)?;
            // Durable delivery decision inside one write transaction, so a Run
            // that ended between approval and this line cannot start a child.
            let receipt = {
                let mut database = database.lock().await;
                WorkspaceRpcStore::mark_dispatched_authorized(
                    database.connection_mut(),
                    &dispatch.request.request_id,
                    connection_generation,
                    accepted_at,
                    |conn, stored| {
                        if stored != &dispatch {
                            return Err(RpcErrorCode::RequestConflict);
                        }
                        crate::workspace_rpc_authority::revalidate_dispatch(conn, stored)
                    },
                )
            };
            if let Err(code) = receipt {
                take_live(&node, &dispatch.request.request_id);
                return Err(code);
            }
            let runner_database = database.clone();
            let runner_node = node.clone();
            let runner_dispatch = dispatch.clone();
            tokio::spawn(async move {
                execute_local_command(
                    runner_database,
                    runner_node,
                    connection_generation,
                    runner_dispatch,
                    spec,
                    working_directory,
                    authorization,
                    personal_host,
                    cancel_rx,
                )
                .await;
            });
            Ok(())
        })
    }

    fn cancel(
        &self,
        owner_node_id: String,
        connection_generation: u64,
        cancel: WorkspaceCancel,
    ) -> WorkspaceRpcFuture<()> {
        let database = self.database.clone();
        let node = self.node_id.clone();
        Box::pin(async move {
            if owner_node_id != node || connection_generation != LOCAL_NODE_GENERATION {
                return Err(RpcErrorCode::WrongNode);
            }
            let stored = {
                let database = database.lock().await;
                WorkspaceRpcStore::trusted_status(database.connection(), &cancel.request_id)?
            };
            if stored.dispatch.owner_node_id != node {
                return Err(RpcErrorCode::WrongNode);
            }
            cancel.validate_for(&stored.dispatch)?;
            // Deliberately neither gated by the personal-Host decision nor by the
            // policy: a child already running on this Host must always be
            // stoppable. An absent live entry is a request whose child finished.
            let _ = signal_cancel(&node, &cancel.request_id, cancel.cause);
            Ok(())
        })
    }

    fn replay(
        &self,
        owner_node_id: String,
        connection_generation: u64,
        replay: WorkspaceReplay,
    ) -> WorkspaceRpcFuture<()> {
        let database = self.database.clone();
        let node = self.node_id.clone();
        Box::pin(async move {
            if owner_node_id != node || connection_generation != LOCAL_NODE_GENERATION {
                return Err(RpcErrorCode::WrongNode);
            }
            let stored = {
                let database = database.lock().await;
                WorkspaceRpcStore::trusted_status(database.connection(), &replay.request_id)?
            };
            if stored.dispatch.owner_node_id != node {
                return Err(RpcErrorCode::WrongNode);
            }
            replay.validate_for(&stored.dispatch)?;
            mark_orphaned_local_request(&database, &node, connection_generation, &stored).await
        })
    }
}

/// An in-flight local request with no live child in this process cannot have a
/// future outcome: this Host already lost (or never started) its owner. Report
/// `Unknown` once and never replay, exactly as a restarted Node does. This is the
/// complete startup-recovery story for local execution; Core does not scan the
/// journal on boot, so an interrupted local command stays `Unknown` until the
/// parent polls.
async fn mark_orphaned_local_request(
    database: &Mutex<Database>,
    node: &str,
    generation: u64,
    status: &RequestStatus,
) -> Result<(), RpcErrorCode> {
    if matches!(
        status.state,
        RequestState::Queued
            | RequestState::Completed
            | RequestState::Failed
            | RequestState::Cancelled
            // Already reported unknown once. This runs on every poll, so a second
            // report would append until the journal refuses; the local self-heal
            // is idempotent and nothing about remote replay behaviour changes.
            | RequestState::Unknown
    ) {
        return Ok(());
    }
    if has_live(node, &status.request_id) {
        return Ok(());
    }
    let mut seq = status.last_seq;
    append_local_event(
        database,
        node,
        generation,
        &status.dispatch,
        &mut seq,
        WorkspaceEventBody::Unknown {
            code: RpcErrorCode::UnknownOutcome,
        },
    )
    .await
}

fn is_shell_command(operation: &WorkspaceOperation) -> bool {
    matches!(operation, WorkspaceOperation::Run { tool_id, .. } if tool_id == "shell.command")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// This Run's one current Canonical project root on this Host.
///
/// The row must belong to the *dispatch's own Mission*, live on this Host's local
/// execution node, carry a ready preparation token, and be the only such row —
/// so a second or stale Mission workspace can never be substituted for the
/// current one. The stored paths must still be their own Canonical paths.
fn local_workspace_root(
    connection: &rusqlite::Connection,
    dispatch: &WorkspaceDispatch,
    owner_node_id: &str,
) -> Result<PathBuf, RpcErrorCode> {
    let mut statement = connection
        .prepare(
            "SELECT w.id,w.worktree_path,w.working_directory
               FROM mission_workspace w
               JOIN mission m ON m.id=w.mission_id
               JOIN conversation c ON c.id=?4 AND c.camp_id=w.camp_id
               JOIN agent_run r ON r.id=?1 AND r.conversation_id=c.id
               JOIN execution_node n ON n.node_id=w.execution_host_id
              WHERE w.state='ready' AND length(w.preparation_token)>0
                AND w.execution_host_id=?2 AND m.camp_id=c.camp_id
                AND w.mission_id=?6
                AND n.role='local' AND n.revoked_at IS NULL
                AND r.execution_epoch=?3 AND c.agent_id=?5
                AND r.status IN ('running','waiting') AND r.cancel_requested_at IS NULL
              ORDER BY w.created_at,w.id LIMIT 2",
        )
        .map_err(|_| RpcErrorCode::StorageUnavailable)?;
    let rows = statement
        .query_map(
            params![
                dispatch.scope.run_id,
                owner_node_id,
                i64::from(dispatch.scope.attempt),
                dispatch.scope.session_id,
                dispatch.scope.member_id,
                dispatch.scope.mission_id
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .map_err(|_| RpcErrorCode::StorageUnavailable)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| RpcErrorCode::StorageUnavailable)?;
    let [only] = rows.as_slice() else {
        // No prepared local root, or more than one: this Host has no single
        // current project root, and guessing one would execute in another tree.
        return Err(if rows.is_empty() {
            RpcErrorCode::Unauthorized
        } else {
            RpcErrorCode::PolicyMismatch
        });
    };
    let (workspace_id, worktree, working_directory) = only;
    // The dispatch may only name the Mission's one current local workspace.
    if workspace_id != &dispatch.request.workspace_id {
        return Err(RpcErrorCode::PolicyMismatch);
    }
    let root = canonical_directory(worktree)?;
    let working_directory = canonical_directory(working_directory)?;
    if !working_directory.starts_with(&root) {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(root)
}

fn canonical_directory(path: &str) -> Result<PathBuf, RpcErrorCode> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(RpcErrorCode::PathRejected);
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| RpcErrorCode::NotFound)?;
    // A stored root that is no longer its own canonical path is a replaced,
    // linked or renamed directory: refuse rather than execute in another tree.
    if canonical != path || !canonical.is_dir() {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(canonical)
}

/// `cwd` is workspace-relative and must stay inside the approved prefix and the
/// Canonical root. This is containment, not an operating-system sandbox.
fn contained_working_directory(
    root: &Path,
    dispatch: &WorkspaceDispatch,
) -> Result<PathBuf, RpcErrorCode> {
    let WorkspaceOperation::Run { cwd, .. } = &dispatch.request.operation else {
        return Err(RpcErrorCode::ToolDenied);
    };
    let authorization = dispatch
        .execution_authorization
        .as_ref()
        .ok_or(RpcErrorCode::ToolDenied)?;
    let prefix = authorization.cwd_prefix.as_str();
    if !prefix.is_empty()
        && cwd.as_str() != prefix
        && !cwd
            .strip_prefix(prefix)
            .is_some_and(|suffix| suffix.starts_with('/'))
    {
        return Err(RpcErrorCode::PathRejected);
    }
    let target = if cwd.is_empty() {
        root.to_path_buf()
    } else {
        root.join(cwd)
    };
    let canonical = std::fs::canonicalize(&target).map_err(|_| RpcErrorCode::NotFound)?;
    if !canonical.starts_with(root) {
        return Err(RpcErrorCode::PathRejected);
    }
    if !canonical.is_dir() {
        return Err(RpcErrorCode::NotDirectory);
    }
    Ok(canonical)
}

fn shell_invocation(command: &str) -> Result<(PathBuf, Vec<OsString>), RpcErrorCode> {
    #[cfg(unix)]
    {
        Ok((
            PathBuf::from("/bin/sh"),
            vec![OsString::from("-c"), OsString::from(command)],
        ))
    }
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or(RpcErrorCode::UnsupportedPlatform)?;
        Ok((
            root.join("System32").join("cmd.exe"),
            vec![
                OsString::from("/D"),
                OsString::from("/S"),
                OsString::from("/C"),
                OsString::from(command),
            ],
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = command;
        Err(RpcErrorCode::UnsupportedPlatform)
    }
}

fn environment_key_allowed(key: &OsStr) -> bool {
    let Some(key) = key.to_str() else {
        // A non-UTF-8 name cannot be one of the ASCII allowlist entries.
        return false;
    };
    ALLOWED_ENVIRONMENT.iter().any(|allowed| {
        if cfg!(windows) {
            key.eq_ignore_ascii_case(allowed)
        } else {
            key == *allowed
        }
    })
}

/// Exactly one approved `shell.command` string, the same shape the Node admits.
///
/// The environment is narrowed before the launch snapshot is taken: the first
/// capture enumerates the *complete* inherited environment, every non
/// allow-listed name is explicitly removed from the `Command`, and the second
/// capture is refused outright if anything outside the allowlist survived. The
/// command therefore never inherits Core's provider credentials.
fn local_command_spec(
    working_directory: &Path,
    dispatch: &WorkspaceDispatch,
) -> Result<ManagedProcessLaunchSpec, RpcErrorCode> {
    let WorkspaceOperation::Run { args, .. } = &dispatch.request.operation else {
        return Err(RpcErrorCode::ToolDenied);
    };
    let [command] = args.as_slice() else {
        return Err(RpcErrorCode::ToolDenied);
    };
    if command.trim().is_empty() {
        return Err(RpcErrorCode::ToolDenied);
    }
    let (program, argv) = shell_invocation(command)?;
    let mut command = tokio::process::Command::new(&program);
    command.args(&argv).current_dir(working_directory);
    let ownership = format!("workspace-rpc:{}", dispatch.request.request_id);
    let inherited = ManagedProcessLaunchSpec::capture(
        &command,
        ManagedProcessPurpose::RuntimeOneShot,
        ManagedStdinPolicy::Null,
        ManagedWindowsArgvDialect::MicrosoftCrt,
        ownership.clone(),
    )
    .map_err(|_| RpcErrorCode::ToolDenied)?;
    for key in inherited.environment().keys() {
        if !environment_key_allowed(key) {
            command.env_remove(key);
        }
    }
    let spec = ManagedProcessLaunchSpec::capture(
        &command,
        ManagedProcessPurpose::RuntimeOneShot,
        ManagedStdinPolicy::Null,
        ManagedWindowsArgvDialect::MicrosoftCrt,
        ownership,
    )
    .map_err(|_| RpcErrorCode::ToolDenied)?;
    // Fail closed on the exact snapshot that will be handed to the platform.
    if spec
        .environment()
        .keys()
        .any(|key| !environment_key_allowed(key))
    {
        return Err(RpcErrorCode::ToolDenied);
    }
    Ok(spec)
}

async fn append_local_event(
    database: &Mutex<Database>,
    node: &str,
    generation: u64,
    dispatch: &WorkspaceDispatch,
    seq: &mut u64,
    body: WorkspaceEventBody,
) -> Result<(), RpcErrorCode> {
    let next = seq.checked_add(1).ok_or(RpcErrorCode::SequenceConflict)?;
    *seq = next;
    let event = WorkspaceEvent {
        version: RPC_VERSION,
        request_id: dispatch.request.request_id.clone(),
        run_id: dispatch.scope.run_id.clone(),
        attempt: dispatch.scope.attempt,
        owner_node_id: dispatch.owner_node_id.clone(),
        request_digest: dispatch.request_digest.clone(),
        seq: next,
        body,
    };
    let result = {
        let mut database = database.lock().await;
        WorkspaceRpcStore::append_event(
            database.connection_mut(),
            node,
            generation,
            &event,
            now_ms(),
        )
    };
    if result.is_err() {
        // The event was not stored, so the sequence number is still unused.
        *seq = next - 1;
    }
    result
}

async fn pump_output<R>(
    mut reader: R,
    stream: RpcOutputStream,
    sender: mpsc::Sender<(RpcOutputStream, Vec<u8>)>,
) -> bool
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let mut buffer = vec![0_u8; MAX_CHUNK_BYTES as usize];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) => return true,
            Ok(read) => {
                if sender
                    .send((stream, buffer[..read].to_vec()))
                    .await
                    .is_err()
                {
                    return true;
                }
            }
            Err(_) => return false,
        }
    }
}

fn exit_code(status: &RuntimeExitStatus) -> i32 {
    match status {
        RuntimeExitStatus::Local(status) => status.code().unwrap_or(-1),
        RuntimeExitStatus::Remote(receipt) => receipt.exit_code.unwrap_or(-1),
    }
}

/// Spawn through the ownership-capturing entry so a post-spawn ownership failure
/// keeps the real child reachable and reaps it instead of leaking it, and wrap the
/// result in the existing Runtime process boundary. No second backend is added.
async fn spawn_local_process(spec: ManagedProcessLaunchSpec) -> Result<RuntimeProcess, ()> {
    match ManagedProcess::spawn_owned(spec) {
        Ok(managed) => Ok(RuntimeProcess::from(managed)),
        Err(failure) => {
            // `reap` also reports whether the cleanup itself was confirmed; the
            // outcome stays unknown either way because a leader may have run.
            let _ = failure.reap().await;
            Err(())
        }
    }
}

fn try_wait_local(process: &mut RuntimeProcess) -> std::io::Result<Option<RuntimeExitStatus>> {
    match process {
        RuntimeProcess::Local(managed) => managed
            .try_wait()
            .map(|status| status.map(RuntimeExitStatus::Local)),
        RuntimeProcess::Remote(_) => Ok(None),
    }
}

/// Preserve descendants while the leader is still alive. A later force stop can
/// reparent children, and after that the same launch can no longer enumerate them.
fn capture_local_descendants(process: &mut RuntimeProcess) -> std::io::Result<()> {
    match process {
        RuntimeProcess::Local(managed) => {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                managed.capture_descendants()
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            {
                let _ = managed;
                Ok(())
            }
        }
        RuntimeProcess::Remote(_) => Ok(()),
    }
}

/// Ask this launch's own platform tree API whether the tree is empty. Where the
/// platform cannot answer, the answer is an error and never a claim.
fn local_tree_is_empty(process: &RuntimeProcess) -> std::io::Result<bool> {
    match process {
        RuntimeProcess::Local(managed) => {
            #[cfg(windows)]
            {
                managed.tree_is_empty()
            }
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                managed.captured_tree_is_empty()
            }
            #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
            {
                let _ = managed;
                Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "managed_process.no_tree_query",
                ))
            }
        }
        RuntimeProcess::Remote(_) => Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "managed_process.remote_has_no_local_tree",
        )),
    }
}

enum Terminal {
    Completed(i32),
    Failed(RpcErrorCode),
    Cancelled(CancelCause),
    Unknown(RpcErrorCode),
}

enum LaunchRefusal {
    Cancelled(CancelCause),
    Refused(RpcErrorCode),
}

/// The last gate before any process exists. Two things are checked against the
/// live database, not against the snapshots taken earlier:
///
/// * the journal is `Running` with exactly the `Accepted` event — that event is
///   what moved the row out of `Dispatched`, so this is the state a *first and
///   only* launch must see;
/// * the Core-bound root and `cwd` recompute to the **same** directory the launch
///   spec was built from, so a worktree that moved without a generation bump
///   cannot launch the pre-built spec in the old tree.
fn local_launch_guard(
    database: &Database,
    dispatch: &WorkspaceDispatch,
    node: &str,
    authorization: &WorkspaceExecutionAuthorization,
    working_directory: &Path,
) -> Result<(), LaunchRefusal> {
    let stored =
        WorkspaceRpcStore::trusted_status(database.connection(), &dispatch.request.request_id)
            .map_err(LaunchRefusal::Refused)?;
    match stored.state {
        // `Accepted` is already journaled here (`last_seq == 1`), and appending it
        // is what transitions the request to `Running`. A `Dispatched` row means
        // no acceptance was recorded, so this launch has no evidence yet.
        RequestState::Running if stored.last_seq == 1 => {}
        RequestState::CancelRequested => return Err(LaunchRefusal::Cancelled(CancelCause::User)),
        _ => return Err(LaunchRefusal::Refused(RpcErrorCode::RequestConflict)),
    }
    if stored.dispatch != *dispatch {
        return Err(LaunchRefusal::Refused(RpcErrorCode::RequestConflict));
    }
    crate::workspace_rpc_authority::revalidate_dispatch(database.connection(), &stored.dispatch)
        .map_err(LaunchRefusal::Refused)?;
    let root = local_workspace_root(database.connection(), dispatch, node)
        .map_err(LaunchRefusal::Refused)?;
    let current = contained_working_directory(&root, dispatch).map_err(LaunchRefusal::Refused)?;
    if current != working_directory {
        return Err(LaunchRefusal::Refused(RpcErrorCode::PolicyMismatch));
    }
    if now_ms() >= authorization.expires_at_unix_ms {
        return Err(LaunchRefusal::Refused(RpcErrorCode::DeadlineExceeded));
    }
    Ok(())
}

/// The steady-state fence for an already running child: the Run must still be
/// live in the same conversation and camp, the Journal row must name the **same
/// owner node and the same Mission** as the dispatch, the Mission policy revision
/// unchanged, the Action still executing, and the Core-bound root and `cwd` still
/// the ones this spec was built from. The approval's own expiry deliberately does
/// not apply here — it gates a new launch, not an already running process.
fn local_run_still_live(
    database: &Database,
    dispatch: &WorkspaceDispatch,
    working_directory: &Path,
) -> Result<(), RpcErrorCode> {
    let connection = database.connection();
    let stored = WorkspaceRpcStore::trusted_status(connection, &dispatch.request.request_id)?;
    match stored.state {
        RequestState::Dispatched | RequestState::Running => {}
        RequestState::CancelRequested => return Err(RpcErrorCode::Cancelled),
        _ => return Err(RpcErrorCode::RequestConflict),
    }
    let current: Option<(i64, String, String, String, i64, i64)> = connection
        .query_row(
            "SELECT w.generation,w.mission_id,w.execution_host_id,n.node_id,
                    n.revoked_at IS NULL,
                    EXISTS(SELECT 1 FROM agent_run r
                             JOIN conversation c ON c.id=r.conversation_id
                             JOIN camp_member cm ON cm.camp_id=c.camp_id AND cm.agent_id=c.agent_id
                            WHERE r.id=?1 AND r.execution_epoch=?2 AND c.id=?3
                              AND c.agent_id=?4 AND c.camp_id=w.camp_id
                              AND r.status IN ('running','waiting')
                              AND r.cancel_requested_at IS NULL
                              AND cm.status='active' AND cm.leave_requested_at IS NULL)
               FROM mission_workspace w JOIN execution_node n ON n.node_id=w.execution_host_id
              WHERE w.id=?5 AND w.state='ready'",
            params![
                dispatch.scope.run_id,
                i64::from(dispatch.scope.attempt),
                dispatch.scope.session_id,
                dispatch.scope.member_id,
                dispatch.request.workspace_id
            ],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(|_| RpcErrorCode::StorageUnavailable)?;
    let Some((generation, mission_id, execution_host_id, node_id, node_live, run_live)) = current
    else {
        return Err(RpcErrorCode::PolicyMismatch);
    };
    // Exact owner and Mission binding, not merely "some ready row exists".
    if mission_id != dispatch.scope.mission_id
        || execution_host_id != dispatch.owner_node_id
        || node_id != dispatch.owner_node_id
    {
        return Err(RpcErrorCode::PolicyMismatch);
    }
    if node_live == 0 || run_live == 0 {
        return Err(RpcErrorCode::Cancelled);
    }
    if u64::try_from(generation).ok() != Some(dispatch.policy_revision) {
        return Err(RpcErrorCode::PolicyMismatch);
    }
    // A moved worktree or a `cwd` that now resolves elsewhere stops the child:
    // the running spec was built from these exact paths.
    let root = local_workspace_root(connection, dispatch, &dispatch.owner_node_id)?;
    if contained_working_directory(&root, dispatch)? != working_directory {
        return Err(RpcErrorCode::PathRejected);
    }
    let action_status: Option<String> = connection
        .query_row(
            "SELECT status FROM action_execution WHERE id=?1 AND agent_run_id=?2
                AND source_agent_run_execution_epoch=?3",
            params![
                format!("action_{}", dispatch.request.request_id),
                dispatch.scope.run_id,
                i64::from(dispatch.scope.attempt)
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| RpcErrorCode::StorageUnavailable)?;
    // An Action that is gone or finished while the child still runs means the
    // journal and the effect disagree: stop the child and report cancellation.
    match action_status.as_deref() {
        Some("executing") => Ok(()),
        _ => Err(RpcErrorCode::Cancelled),
    }
}

/// Always confirm the process tree is gone.
///
/// A leader that exited with both pipes closed is not proof: detached
/// descendants can outlive it. This asks the launch's own platform tree API
/// (Windows Job, the captured tree on macOS and Linux) and repeats the force stop
/// until it reports empty within a bounded budget. An API that cannot answer, or
/// a tree that is still non-empty, is reported as *unconfirmed* — never as clean.
async fn terminate_and_confirm(process: &mut RuntimeProcess, leader_reaped: bool) -> bool {
    let _ = capture_local_descendants(process);
    if !leader_reaped {
        let _ = process.request_graceful_termination();
    }
    let _ = process.force_terminate_tree();
    let leader = matches!(
        tokio::time::timeout(CLEANUP_BUDGET, process.wait()).await,
        Ok(Ok(_))
    );
    if !leader {
        return false;
    }
    let budget = tokio::time::Instant::now() + CLEANUP_BUDGET;
    loop {
        match local_tree_is_empty(process) {
            Ok(true) => return true,
            Ok(false) => {
                if tokio::time::Instant::now() >= budget {
                    return false;
                }
                let _ = process.force_terminate_tree();
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(_) => return false,
        }
    }
}

/// One admitted local child, start to terminal journal event.
#[allow(clippy::too_many_arguments)]
async fn execute_local_command(
    database: Arc<Mutex<Database>>,
    node: String,
    generation: u64,
    dispatch: WorkspaceDispatch,
    spec: ManagedProcessLaunchSpec,
    working_directory: PathBuf,
    authorization: WorkspaceExecutionAuthorization,
    personal_host: bool,
    mut cancel: watch::Receiver<Option<CancelCause>>,
) {
    let request_id = dispatch.request.request_id.clone();
    let mut seq = 0_u64;
    let mut output_bytes = 0_u64;
    let mut fragments = 0_usize;
    let mut rejected = 0_u64;

    if append_local_event(
        &database,
        &node,
        generation,
        &dispatch,
        &mut seq,
        WorkspaceEventBody::Accepted,
    )
    .await
    .is_err()
    {
        // Without a durable acceptance there is no honest continuation.
        take_live(&node, &request_id);
        return;
    }

    // The last gate before a process exists. The accepted append above is enough
    // for the Run, the Action, the Mission policy or the Core-bound root to have
    // changed, so everything is recomputed here.
    let refusal = if !personal_host {
        Some(Terminal::Failed(RpcErrorCode::ToolDenied))
    } else if let Some(cause) = *cancel.borrow() {
        Some(Terminal::Cancelled(cause))
    } else {
        let guard = {
            let database = database.lock().await;
            local_launch_guard(
                &database,
                &dispatch,
                &node,
                &authorization,
                &working_directory,
            )
        };
        match guard {
            Ok(()) => None,
            Err(LaunchRefusal::Cancelled(cause)) => Some(Terminal::Cancelled(cause)),
            Err(LaunchRefusal::Refused(code)) => Some(Terminal::Failed(code)),
        }
    };
    if let Some(terminal) = refusal {
        finish_local(
            &database,
            &node,
            generation,
            &dispatch,
            &mut seq,
            output_bytes,
            rejected,
            terminal,
        )
        .await;
        take_live(&node, &request_id);
        return;
    }

    let mut process = match spawn_local_process(spec).await {
        Ok(process) => process,
        // A platform ownership failure can happen after the child existed, so the
        // outcome is unknown and this request is never retried.
        Err(()) => {
            finish_local(
                &database,
                &node,
                generation,
                &dispatch,
                &mut seq,
                output_bytes,
                rejected,
                Terminal::Unknown(RpcErrorCode::SpawnFailed),
            )
            .await;
            take_live(&node, &request_id);
            return;
        }
    };
    let (Some(stdout), Some(stderr)) = (process.take_stdout(), process.take_stderr()) else {
        // No IO boundary means no honest receipt: stop it and report unknown.
        let _ = terminate_and_confirm(&mut process, false).await;
        finish_local(
            &database,
            &node,
            generation,
            &dispatch,
            &mut seq,
            output_bytes,
            rejected,
            Terminal::Unknown(RpcErrorCode::UnknownOutcome),
        )
        .await;
        take_live(&node, &request_id);
        return;
    };
    let (sender, mut receiver) = mpsc::channel::<(RpcOutputStream, Vec<u8>)>(16);
    let stdout_task = tokio::spawn(pump_output(stdout, RpcOutputStream::Stdout, sender.clone()));
    let stderr_task = tokio::spawn(pump_output(stderr, RpcOutputStream::Stderr, sender));
    let deadline = tokio::time::Instant::now()
        + Duration::from_millis(dispatch.deadline_unix_ms.saturating_sub(now_ms()));
    let mut ticker = tokio::time::interval(Duration::from_millis(25));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut verify = tokio::time::interval(REVALIDATE_EVERY);
    verify.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut exit: Option<i32> = None;
    let mut drained = false;
    let mut cancellation: Option<CancelCause> = None;
    let mut io_failed = false;

    loop {
        if let Some(cause) = *cancel.borrow() {
            cancellation = Some(cause);
            break;
        }
        if exit.is_some() && drained {
            break;
        }
        tokio::select! {
            biased;
            changed = cancel.changed() => {
                if changed.is_err() {
                    cancellation = Some(CancelCause::User);
                    break;
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                cancellation = Some(CancelCause::Deadline);
                break;
            }
            message = receiver.recv(), if !drained => {
                match message {
                    None => drained = true,
                    Some((stream, data)) => {
                        let keep = fragments < MAX_OUTPUT_FRAGMENTS
                            && output_bytes.saturating_add(data.len() as u64) <= MAX_OUTPUT_BYTES;
                        if keep {
                            let body = WorkspaceEventBody::Output {
                                stream,
                                data: STANDARD.encode(&data),
                            };
                            match append_local_event(
                                &database, &node, generation, &dispatch, &mut seq, body,
                            ).await {
                                Ok(()) => {
                                    fragments += 1;
                                    output_bytes += data.len() as u64;
                                }
                                Err(_) => rejected = rejected.saturating_add(data.len() as u64),
                            }
                        } else {
                            rejected = rejected.saturating_add(data.len() as u64);
                        }
                    }
                }
            }
            _ = verify.tick() => {
                // A Run that ended, a revoked membership or node, a changed
                // Mission policy revision, a moved worktree or a cancelled
                // journal stops the child now instead of at the next poll.
                let live = {
                    let database = database.lock().await;
                    local_run_still_live(&database, &dispatch, &working_directory)
                };
                if live.is_err() {
                    cancellation = Some(CancelCause::User);
                    break;
                }
            }
            _ = ticker.tick() => {
                // The tree is captured while the leader is still alive, so a
                // later force stop can still reach reparented children.
                let _ = capture_local_descendants(&mut process);
                if exit.is_none() {
                    match try_wait_local(&mut process) {
                        Ok(Some(status)) => exit = Some(exit_code(&status)),
                        Ok(None) => {}
                        Err(_) => {
                            io_failed = true;
                            exit = Some(-1);
                        }
                    }
                }
            }
        }
    }

    // Always confirm the tree: a detected cancellation, an unconfirmed exit, and
    // a clean exit with closed pipes all end here. The readers stay alive while
    // the tree is torn down, so pipe backpressure cannot hold an owner alive.
    let leader_reaped = exit.is_some() && !io_failed && cancellation.is_none();
    let confirmed_tree = terminate_and_confirm(&mut process, leader_reaped).await;
    // A pump that reached end of stream before the loop ended reports its own
    // result. A pump we abort for cleanup proves nothing about the pipe, so an
    // abort never fabricates an unknown outcome.
    let pumps_ok = if drained {
        let stdout_ok = matches!(stdout_task.await, Ok(true));
        let stderr_ok = matches!(stderr_task.await, Ok(true));
        stdout_ok && stderr_ok
    } else {
        stdout_task.abort();
        stderr_task.abort();
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        true
    };
    if !pumps_ok {
        // A real pipe failure means the journaled output is not the whole effect.
        io_failed = true;
    }

    // An unconfirmed tree outranks everything: the effect may still be running.
    // With the tree confirmed, an I/O failure still leaves the outcome unknown,
    // and only then does a cancellation become the honest terminal state.
    let terminal = if !confirmed_tree {
        Terminal::Unknown(RpcErrorCode::UnknownOutcome)
    } else if io_failed {
        Terminal::Unknown(RpcErrorCode::UnknownOutcome)
    } else if let Some(cause) = cancellation {
        Terminal::Cancelled(cause)
    } else {
        match exit {
            Some(code) => Terminal::Completed(code),
            None => Terminal::Unknown(RpcErrorCode::UnknownOutcome),
        }
    };
    finish_local(
        &database,
        &node,
        generation,
        &dispatch,
        &mut seq,
        output_bytes,
        rejected,
        terminal,
    )
    .await;
    take_live(&node, &request_id);
}

/// Journal the explicit truncation, then exactly one terminal event. The
/// `Completed` accounting must equal what the journal actually stored, so both
/// counters are the accepted values, never the produced ones.
#[allow(clippy::too_many_arguments)]
async fn finish_local(
    database: &Mutex<Database>,
    node: &str,
    generation: u64,
    dispatch: &WorkspaceDispatch,
    seq: &mut u64,
    output_bytes: u64,
    rejected: u64,
    terminal: Terminal,
) {
    let mut omitted_bytes = 0_u64;
    if rejected > 0 {
        let body = WorkspaceEventBody::OutputTruncated {
            omitted_bytes: rejected,
        };
        if append_local_event(database, node, generation, dispatch, seq, body)
            .await
            .is_ok()
        {
            omitted_bytes = rejected;
        }
    }
    let body = match terminal {
        Terminal::Completed(code) => WorkspaceEventBody::Completed {
            result: WorkspaceResult::Run {
                exit_code: code,
                output_bytes,
                omitted_bytes,
            },
        },
        Terminal::Failed(code) => WorkspaceEventBody::Failed { code },
        Terminal::Cancelled(cause) => WorkspaceEventBody::Cancelled { cause },
        Terminal::Unknown(code) => WorkspaceEventBody::Unknown { code },
    };
    let _ = append_local_event(database, node, generation, dispatch, seq, body).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        action::{ActionSafetyService, ResolveActionApprovalCommand},
        collaboration::{
            AddThreadMemberCommand, CollaborationService, CreateThreadCommand, ExecutionRequest,
            TestThreadMessageAddress, TestThreadMessageCommand,
        },
        command::{ActorRef, CommandEnvelope, CommandResultStatus},
        team_tool::AuthenticatedTeamToolRun,
        workspace_rpc::TrustedPrincipal,
    };
    use loom_protocol::workspace_rpc::{CallerScope, WorkspaceRequest};
    use rusqlite::params;
    use serde_json::json;
    use sha2::Digest;
    use std::task::{Context, Poll};
    use tokio::io::ReadBuf;

    fn dispatch_with(
        operation: WorkspaceOperation,
        cwd_prefix: &str,
        expires_at_unix_ms: u64,
    ) -> WorkspaceDispatch {
        let request = WorkspaceRequest {
            version: RPC_VERSION,
            request_id: "wrpc_local".into(),
            workspace_id: "workspace-local".into(),
            timeout_ms: 30_000,
            operation,
        };
        WorkspaceDispatch::new(
            request,
            CallerScope {
                run_id: "run".into(),
                attempt: 1,
                session_id: "session".into(),
                member_id: "member".into(),
                mission_id: "mission".into(),
            },
            "host".into(),
            1,
            1_700_000_000_000,
        )
        .unwrap()
        .with_execution_authorization(WorkspaceExecutionAuthorization {
            action_id: "action_wrpc_local".into(),
            action_digest: "a".repeat(64),
            cwd_prefix: cwd_prefix.into(),
            expires_at_unix_ms,
        })
        .unwrap()
    }

    fn run_dispatch(cwd: &str) -> WorkspaceDispatch {
        dispatch_with(
            WorkspaceOperation::Run {
                tool_id: "shell.command".into(),
                args: vec!["printf hello".into()],
                cwd: cwd.into(),
            },
            cwd,
            1_700_000_000_000 + 15 * 60 * 1000,
        )
    }

    fn fixture_database(root: &Path) -> rusqlite::Connection {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection
            .execute_batch(&format!(
                "CREATE TABLE agent_run(id TEXT,conversation_id TEXT,execution_epoch INTEGER,status TEXT,cancel_requested_at TEXT);
                 CREATE TABLE conversation(id TEXT,agent_id TEXT,camp_id TEXT);
                 CREATE TABLE mission(id TEXT,camp_id TEXT);
                 CREATE TABLE mission_workspace(id TEXT,mission_id TEXT,camp_id TEXT,execution_host_id TEXT,
                     worktree_path TEXT,working_directory TEXT,state TEXT,preparation_token TEXT,created_at TEXT);
                 CREATE TABLE execution_node(node_id TEXT,role TEXT,revoked_at TEXT);
                 INSERT INTO agent_run VALUES('run','session',1,'running',NULL);
                 INSERT INTO conversation VALUES('session','member','camp');
                 INSERT INTO mission VALUES('mission','camp');
                 INSERT INTO execution_node VALUES('host','local',NULL);
                 INSERT INTO mission_workspace VALUES('workspace-local','mission','camp','host','{}','{}','ready','prepared','2026-01-01');",
                root.to_str().unwrap(),
                root.to_str().unwrap(),
            ))
            .unwrap();
        connection
    }

    fn temporary_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "loom-local-transport-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::canonicalize(&root).unwrap()
    }

    #[test]
    fn the_root_is_the_missions_one_current_local_workspace() {
        let root = temporary_root("root");
        let connection = fixture_database(&root);
        let dispatch = run_dispatch("");
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "host").unwrap(),
            root
        );
        // Another node's execution row is not this Host's directory.
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "node-b").unwrap_err(),
            RpcErrorCode::Unauthorized
        );
        // A row that is not ready cannot be executed in.
        connection
            .execute("UPDATE mission_workspace SET state='cleanup_pending'", [])
            .unwrap();
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "host").unwrap_err(),
            RpcErrorCode::Unauthorized
        );
        connection
            .execute("UPDATE mission_workspace SET state='ready'", [])
            .unwrap();
        // A dispatch naming a different Mission than the row is refused.
        let mut foreign_mission = dispatch.clone();
        foreign_mission.scope.mission_id = "other-mission".into();
        assert_eq!(
            local_workspace_root(&connection, &foreign_mission, "host").unwrap_err(),
            RpcErrorCode::Unauthorized
        );
        // A dispatch naming a different workspace row is refused.
        let mut foreign_workspace = dispatch.clone();
        foreign_workspace.request.workspace_id = "workspace-other".into();
        assert_eq!(
            local_workspace_root(&connection, &foreign_workspace, "host").unwrap_err(),
            RpcErrorCode::PolicyMismatch
        );
        // A directory that was replaced or renamed is refused, never followed.
        connection
            .execute(
                "UPDATE mission_workspace SET worktree_path=?1",
                [format!("{}-moved", root.display())],
            )
            .unwrap();
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "host").unwrap_err(),
            RpcErrorCode::NotFound
        );
        connection
            .execute(
                "UPDATE mission_workspace SET worktree_path=?1",
                [root.to_str().unwrap()],
            )
            .unwrap();
        // Two ready local workspaces for one Mission are never guessed between.
        connection
            .execute(
                "INSERT INTO mission_workspace VALUES('workspace-local-two','mission','camp','host',?1,?1,'ready','prepared','2026-01-02')",
                [root.to_str().unwrap()],
            )
            .unwrap();
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "host").unwrap_err(),
            RpcErrorCode::PolicyMismatch
        );
        connection
            .execute(
                "DELETE FROM mission_workspace WHERE id='workspace-local-two'",
                [],
            )
            .unwrap();
        // The Run's live epoch and the conversation's camp still fence the row.
        connection
            .execute("UPDATE agent_run SET execution_epoch=2", [])
            .unwrap();
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "host").unwrap_err(),
            RpcErrorCode::Unauthorized
        );
        connection
            .execute("UPDATE agent_run SET execution_epoch=1", [])
            .unwrap();
        connection
            .execute("UPDATE conversation SET camp_id='other-camp'", [])
            .unwrap();
        assert_eq!(
            local_workspace_root(&connection, &dispatch, "host").unwrap_err(),
            RpcErrorCode::Unauthorized
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn the_working_directory_is_contained_in_the_root_and_the_approved_prefix() {
        let root = temporary_root("cwd");
        std::fs::create_dir(root.join("src")).unwrap();
        let dispatch = run_dispatch("");
        assert_eq!(contained_working_directory(&root, &dispatch).unwrap(), root);
        let nested = run_dispatch("src");
        assert_eq!(
            contained_working_directory(&root, &nested).unwrap(),
            root.join("src")
        );
        // A directory that does not exist cannot be launched in.
        let missing = run_dispatch("missing");
        assert_eq!(
            contained_working_directory(&root, &missing).unwrap_err(),
            RpcErrorCode::NotFound
        );
        // A cwd outside the approved prefix is refused at authorization binding (before any filesystem probe).
        let outside_err = WorkspaceDispatch::new(
            WorkspaceRequest {
                version: RPC_VERSION,
                request_id: "wrpc_outside".into(),
                workspace_id: "ws".into(),
                operation: WorkspaceOperation::Run {
                    tool_id: "shell.command".into(),
                    args: vec!["printf hello".into()],
                    cwd: "src".into(),
                },
                timeout_ms: 5_000,
            },
            CallerScope {
                run_id: "run".into(),
                attempt: 1,
                session_id: "session".into(),
                member_id: "member".into(),
                mission_id: "mission".into(),
            },
            "host".into(),
            1,
            1_700_000_000_000,
        )
        .unwrap()
        .with_execution_authorization(WorkspaceExecutionAuthorization {
            action_id: "action_wrpc_local".into(),
            action_digest: "a".repeat(64),
            cwd_prefix: "other".into(),
            expires_at_unix_ms: 1_700_000_000_000 + 15 * 60 * 1000,
        })
        .unwrap_err();
        assert_eq!(outside_err, RpcErrorCode::PathRejected);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn the_child_environment_is_reduced_to_the_allowlist_and_fails_closed() {
        for allowed in ALLOWED_ENVIRONMENT {
            assert!(environment_key_allowed(OsStr::new(allowed)), "{allowed}");
        }
        for refused in ["OPENAI_API_KEY", "USER", "AWS_SECRET_ACCESS_KEY", "ComSpec"] {
            assert!(!environment_key_allowed(OsStr::new(refused)), "{refused}");
        }
        // Windows environment names are case-insensitive; POSIX names are not.
        assert_eq!(environment_key_allowed(OsStr::new("path")), cfg!(windows));
        let root = temporary_root("env");
        let dispatch = run_dispatch("");
        let spec = local_command_spec(&root, &dispatch).unwrap();
        assert!(
            spec.environment()
                .keys()
                .all(|key| environment_key_allowed(key)),
            "a captured launch may only carry allow-listed variables"
        );
        assert_eq!(spec.working_directory(), root.as_path());
        // Exactly one approved command string, never a caller-supplied program.
        let (_, expected_argv) = shell_invocation("printf hello").unwrap();
        assert_eq!(spec.arguments(), expected_argv.as_slice());
        for args in [
            vec![],
            vec!["a".to_string(), "b".to_string()],
            vec!["  ".to_string()],
        ] {
            let mut changed = dispatch.clone();
            changed.request.operation = WorkspaceOperation::Run {
                tool_id: "shell.command".into(),
                args,
                cwd: String::new(),
            };
            assert_eq!(
                local_command_spec(&root, &changed).unwrap_err(),
                RpcErrorCode::ToolDenied
            );
        }
        let mut git = dispatch.clone();
        git.request.operation = WorkspaceOperation::Run {
            tool_id: "git.status".into(),
            args: vec![],
            cwd: String::new(),
        };
        assert_eq!(
            local_command_spec(&root, &git).unwrap_err(),
            RpcErrorCode::ToolDenied
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cancellation_reaches_only_the_matching_node_and_request_and_keeps_the_first_cause() {
        let (signal, receiver) = watch::channel(None);
        register_live("host", "wrpc_one", &signal).unwrap();
        assert!(has_live("host", "wrpc_one"));
        assert!(!has_live("other-host", "wrpc_one"));
        assert!(!signal_cancel("host", "wrpc_two", CancelCause::User));
        assert!(!signal_cancel("other-host", "wrpc_one", CancelCause::User));
        assert!(signal_cancel("host", "wrpc_one", CancelCause::User));
        assert_eq!(*receiver.borrow(), Some(CancelCause::User));
        // The first cause is retained, exactly as the Node keeps it.
        assert!(signal_cancel("host", "wrpc_one", CancelCause::Deadline));
        assert_eq!(*receiver.borrow(), Some(CancelCause::User));
        // A second registration of the same node and request can never exist.
        assert_eq!(
            register_live("host", "wrpc_one", &signal).unwrap_err(),
            RpcErrorCode::Busy
        );
        take_live("host", "wrpc_one");
        assert!(!has_live("host", "wrpc_one"));
        assert!(!signal_cancel("host", "wrpc_one", CancelCause::Deadline));
    }

    #[tokio::test]
    async fn a_confined_host_refuses_every_local_command_before_the_journal() {
        let (database, directory) = crate::test_support::seeded_runtime_database();
        let database = Arc::new(Mutex::new(database));
        let transport = LocalWorkspaceRpcTransport::new(database.clone(), "host", false);
        assert_eq!(
            transport
                .connection_generation("host".into())
                .await
                .unwrap(),
            Some(LOCAL_NODE_GENERATION)
        );
        assert_eq!(
            transport
                .connection_generation("node-b".into())
                .await
                .unwrap(),
            None
        );
        let dispatch = run_dispatch("");
        // The explicit cloud-Member refusal does not depend on the owner role.
        assert_eq!(
            transport
                .submit(dispatch.clone(), LOCAL_NODE_GENERATION)
                .await
                .unwrap_err(),
            RpcErrorCode::ToolDenied
        );
        let personal = LocalWorkspaceRpcTransport::new(database, "host", true);
        assert_eq!(
            personal.submit(dispatch.clone(), 2).await.unwrap_err(),
            RpcErrorCode::WrongNode
        );
        // No journal row exists, so nothing is delivered and nothing stays live.
        assert!(
            personal
                .submit(dispatch, LOCAL_NODE_GENERATION)
                .await
                .is_err()
        );
        assert!(!has_live("host", "wrpc_local"));
        std::fs::remove_dir_all(&directory).ok();
    }

    // --- The real approved path: prepare, approve, claim, admit, submit. ---

    fn user_envelope<P>(command_id: &str, camp_id: Option<&str>, payload: P) -> CommandEnvelope<P> {
        CommandEnvelope {
            command_id: command_id.to_string(),
            actor: ActorRef::User {
                user_id: "local_user".to_string(),
            },
            camp_id: camp_id.map(str::to_string),
            expected_versions: Vec::new(),
            execution_epoch: None,
            payload,
        }
    }

    struct ApprovedLocal {
        database: Arc<Mutex<Database>>,
        directory: PathBuf,
        worktree: PathBuf,
        camp_id: String,
        node: String,
        principal: TrustedPrincipal,
        request_id: String,
    }

    struct PreparedLocal {
        approved: ApprovedLocal,
        dispatch: WorkspaceDispatch,
        authorization: WorkspaceExecutionAuthorization,
    }

    /// A personal Host with one ready local worktree and one approved command,
    /// driven through the real Action service. Its request id is unique per test,
    /// because the live-child table is process-global and keyed by node plus id.
    async fn prepare_approved_local(label: &str, command: &str) -> PreparedLocal {
        let (mut database, directory) = crate::test_support::seeded_runtime_database();
        let worktree = std::env::temp_dir().join(format!(
            "loom-local-approved-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&worktree).unwrap();
        let worktree = std::fs::canonicalize(&worktree).unwrap();
        let collaboration = CollaborationService::default();
        let created = collaboration
            .create_camp(
                &mut database,
                &user_envelope(
                    "local-approved-camp",
                    None,
                    CreateThreadCommand::for_test_with_members(
                        worktree.to_string_lossy().to_string(),
                        &["agent_2"],
                        "agent_2",
                    ),
                ),
            )
            .unwrap();
        let camp_id = created.result.payload["threadId"]
            .as_str()
            .unwrap()
            .to_string();
        collaboration
            .add_camp_member(
                &mut database,
                &user_envelope(
                    "local-approved-member",
                    Some(&camp_id),
                    AddThreadMemberCommand {
                        camp_id: camp_id.clone(),
                        agent_id: "agent_2".to_string(),
                        expected_membership_generation: 1,
                        capability_overrides: json!({}),
                        source: None,
                    },
                ),
            )
            .unwrap();
        let turn = collaboration
            .send_test_camp_message(
                &mut database,
                &user_envelope(
                    "local-approved-run",
                    Some(&camp_id),
                    TestThreadMessageCommand {
                        camp_id: camp_id.clone(),
                        draft_revision: None,
                        body: "run an approved command".to_string(),
                        prepared_attachment_ids: Vec::new(),
                        address: TestThreadMessageAddress::Default,
                        reply_to_camp_message_id: None,
                        execution: Some(ExecutionRequest {
                            task_id: None,
                            purpose: "local command".to_string(),
                            completion_role: "required".to_string(),
                            budget: None,
                        }),
                    },
                ),
            )
            .unwrap();
        let run_id = turn.result.payload["agentRunIds"][0]
            .as_str()
            .unwrap()
            .to_string();
        let node: String = database
            .connection()
            .query_row(
                "SELECT id FROM mission_execution_host WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        database
            .connection()
            .execute(
                "UPDATE agent_run SET status='running',execution_epoch=1,runtime_adapter_kind='pi'
                  WHERE id=?1",
                [&run_id],
            )
            .unwrap();
        // The seeded primary is the second admitted spelling of the managed Pi:
        // the reserved slug is freed first so the unique slug index stays valid.
        database
            .connection()
            .execute(
                "UPDATE agent_profile SET slug=id WHERE slug=?1",
                [crate::agent_profile::LOOM_BUILTIN_PI_PRIMARY_SLUG],
            )
            .unwrap();
        database
            .connection()
            .execute(
                "UPDATE agent_profile SET slug=?2 WHERE id='agent_2'",
                params![
                    "agent_2",
                    crate::agent_profile::LOOM_BUILTIN_PI_PRIMARY_SLUG
                ],
            )
            .unwrap();
        database
            .connection()
            .execute(
                "INSERT INTO mission(id,number,camp_id,title,description,status,created_at,updated_at)
                 VALUES('local-mission',9201,?1,'Local command','','in_progress',?2,?2)",
                params![camp_id, now],
            )
            .unwrap();
        database
            .connection()
            .execute(
                "INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,
                 repository_root,git_common_dir,worktree_path,working_directory,base_branch,branch,
                 base_sha,preparation_token,generation,state,created_at,updated_at)
                 VALUES('workspace-local','local-mission',?1,?2,?3,?3,?4,?3,?3,'main','local-approved',
                 'base','prepared',1,'ready',?5,?5)",
                params![
                    camp_id,
                    node,
                    worktree.to_str().unwrap(),
                    format!("{}/.git", worktree.display()),
                    now
                ],
            )
            .unwrap();
        let auth = AuthenticatedTeamToolRun {
            camp_id: camp_id.clone(),
            agent_id: "agent_2".into(),
            agent_run_id: run_id.clone(),
            execution_epoch: 1,
        };
        let request = WorkspaceRequest {
            version: RPC_VERSION,
            request_id: format!(
                "wrpc_{:x}",
                sha2::Sha256::digest(uuid::Uuid::new_v4().to_string())
            ),
            workspace_id: "workspace-local".into(),
            timeout_ms: 30_000,
            operation: WorkspaceOperation::Run {
                tool_id: "shell.command".into(),
                args: vec![command.to_string()],
                cwd: String::new(),
            },
        };
        let service = ActionSafetyService::default();
        service
            .prepare_workspace_run(&mut database, &auth, request.clone())
            .unwrap();
        let status = service
            .workspace_run_status(&database, &auth, &request.request_id)
            .unwrap()
            .unwrap()
            .1;
        assert_eq!(status["state"], "awaitingApproval");
        let approval_id = status["approvalId"].as_str().unwrap().to_string();
        let resolved = service
            .resolve_approval(
                &mut database,
                &user_envelope(
                    "local-approved-allow",
                    Some(&camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "workspace.allow_once".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(resolved.result.status, CommandResultStatus::Applied);
        let (claimed, authorization) = service
            .claim_workspace_run(&mut database, &auth, &request.request_id)
            .unwrap()
            .unwrap();
        let (principal, grant) = crate::workspace_rpc_authority::resolve_workspace_authority(
            database.connection(),
            &auth,
            &claimed.workspace_id,
            Some(LOCAL_NODE_GENERATION),
        )
        .unwrap();
        let admission = WorkspaceRpcStore::admit_authorized(
            database.connection_mut(),
            &principal,
            &grant,
            claimed,
            now_ms(),
            Some(authorization.clone()),
        )
        .unwrap();
        let crate::workspace_rpc::Admission::Dispatch(dispatch) = admission else {
            panic!("a fresh local request must dispatch");
        };
        PreparedLocal {
            approved: ApprovedLocal {
                database: Arc::new(Mutex::new(database)),
                directory,
                worktree,
                camp_id,
                node,
                principal,
                request_id: request.request_id,
            },
            dispatch,
            authorization,
        }
    }

    async fn approved_local(label: &str, command: &str) -> ApprovedLocal {
        let PreparedLocal {
            approved,
            dispatch,
            authorization: _,
        } = prepare_approved_local(label, command).await;
        let transport =
            LocalWorkspaceRpcTransport::new(approved.database.clone(), approved.node.clone(), true);
        transport
            .submit(dispatch, LOCAL_NODE_GENERATION)
            .await
            .unwrap();
        approved
    }

    /// Poll the journal until it is terminal and return the whole page, so a test
    /// can assert the exact stream contents and not only a byte count.
    async fn replay_until_terminal(
        approved: &ApprovedLocal,
    ) -> crate::workspace_rpc::ReplayResponse {
        for _ in 0..400 {
            let page = {
                let mut database = approved.database.lock().await;
                WorkspaceRpcStore::replay(
                    database.connection_mut(),
                    &approved.principal,
                    &approved.request_id,
                    0,
                    256,
                )
            };
            if let Ok(page) = page {
                let settled = matches!(
                    page.status.state,
                    RequestState::Completed | RequestState::Cancelled | RequestState::Failed
                ) || page.events.iter().any(|event| {
                    matches!(
                        event.body,
                        WorkspaceEventBody::Failed { .. } | WorkspaceEventBody::Unknown { .. }
                    )
                });
                if settled {
                    return page;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the local command never settled");
    }

    /// Decode every journaled chunk of exactly one stream, in sequence order.
    fn decoded_stream(
        page: &crate::workspace_rpc::ReplayResponse,
        stream: RpcOutputStream,
    ) -> String {
        let mut text = String::new();
        for event in &page.events {
            if let WorkspaceEventBody::Output {
                stream: actual,
                data,
            } = &event.body
            {
                if *actual == stream {
                    if let Ok(bytes) = STANDARD.decode(data) {
                        text.push_str(&String::from_utf8_lossy(&bytes));
                    }
                }
            }
        }
        text
    }

    async fn live_entry_released(node: &str, request_id: &str) -> bool {
        for _ in 0..100 {
            if !has_live(node, request_id) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    /// A read error on either pipe is a failed pump, which the runner turns into an
    /// unknown outcome instead of a clean completion.
    struct FailingReader {
        chunk: Option<Vec<u8>>,
    }

    impl AsyncRead for FailingReader {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            match self.chunk.take() {
                Some(bytes) => {
                    buffer.put_slice(&bytes);
                    Poll::Ready(Ok(()))
                }
                None => Poll::Ready(Err(std::io::Error::other("pipe failed"))),
            }
        }
    }

    #[tokio::test]
    async fn a_pipe_read_failure_is_reported_and_an_abort_never_fabricates_one() {
        let (sender, mut receiver) = mpsc::channel(4);
        let task = tokio::spawn(pump_output(
            FailingReader {
                chunk: Some(b"partial".to_vec()),
            },
            RpcOutputStream::Stdout,
            sender,
        ));
        assert_eq!(receiver.recv().await.unwrap().1, b"partial".to_vec());
        assert!(
            receiver.recv().await.is_none(),
            "the channel closes after the failure"
        );
        assert!(
            !task.await.unwrap(),
            "a failing read must report a failed pump"
        );
        // An aborted pump yields no result at all, so cleanup can never invent one.
        let (sender, receiver) = mpsc::channel::<(RpcOutputStream, Vec<u8>)>(4);
        drop(receiver);
        let aborted = tokio::spawn(pump_output(
            FailingReader { chunk: None },
            RpcOutputStream::Stderr,
            sender,
        ));
        aborted.abort();
        assert!(aborted.await.is_err(), "an aborted pump has no verdict");
    }

    /// The local self-heal reports `Unknown` once. Every later poll must not append
    /// another one until the journal refuses the request.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_orphan_report_is_idempotent() {
        let PreparedLocal {
            approved,
            dispatch,
            authorization: _,
        } = prepare_approved_local("orphan", "printf hello").await;
        {
            let mut database = approved.database.lock().await;
            WorkspaceRpcStore::mark_dispatched_authorized(
                database.connection_mut(),
                &dispatch.request.request_id,
                LOCAL_NODE_GENERATION,
                now_ms(),
                |conn, stored| {
                    if stored != &dispatch {
                        return Err(RpcErrorCode::RequestConflict);
                    }
                    crate::workspace_rpc_authority::revalidate_dispatch(conn, stored)
                },
            )
            .unwrap();
        }
        for _ in 0..3 {
            let stored = {
                let database = approved.database.lock().await;
                WorkspaceRpcStore::trusted_status(database.connection(), &approved.request_id)
                    .unwrap()
            };
            mark_orphaned_local_request(
                &approved.database,
                &approved.node,
                LOCAL_NODE_GENERATION,
                &stored,
            )
            .await
            .unwrap();
        }
        let stored = {
            let database = approved.database.lock().await;
            WorkspaceRpcStore::trusted_status(database.connection(), &approved.request_id).unwrap()
        };
        assert_eq!(stored.state, RequestState::Unknown);
        assert_eq!(stored.last_seq, 1, "exactly one unknown report");
        std::fs::remove_dir_all(&approved.worktree).ok();
        std::fs::remove_dir_all(&approved.directory).ok();
    }

    /// A real approved command runs on this Host: both streams reach the journal
    /// as their own exact text and the recorded exit code is the process's own.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_approved_local_command_journals_stdout_and_its_exit_code() {
        let approved = approved_local("stdout", "printf hello; printf oops 1>&2").await;
        let page = replay_until_terminal(&approved).await;
        assert_eq!(page.status.state, RequestState::Completed);
        assert_eq!(decoded_stream(&page, RpcOutputStream::Stdout), "hello");
        assert_eq!(decoded_stream(&page, RpcOutputStream::Stderr), "oops");
        let result = page
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.body {
                WorkspaceEventBody::Completed { result } => Some(result.clone()),
                _ => None,
            })
            .expect("the local command must complete");
        match result {
            WorkspaceResult::Run {
                exit_code: code,
                output_bytes,
                omitted_bytes,
            } => {
                assert_eq!(code, 0);
                assert_eq!(output_bytes, 5 + 4, "hello plus oops, nothing else");
                assert_eq!(omitted_bytes, 0);
            }
            other => panic!("unexpected local result: {other:?}"),
        }
        assert!(
            live_entry_released(&approved.node, &approved.request_id).await,
            "a finished local command must release its live entry"
        );
        std::fs::remove_dir_all(&approved.worktree).ok();
        std::fs::remove_dir_all(&approved.directory).ok();
        let _ = &approved.camp_id;
    }

    /// Regression for the launch-state bug: the `Accepted` event is what moves the
    /// request out of `Dispatched`, so the last guard must refuse a `Dispatched`
    /// row and accept the `Running` row that carries it — without needing a
    /// process at all.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_last_guard_refuses_dispatched_and_accepts_the_accepted_running_state() {
        let PreparedLocal {
            approved,
            dispatch,
            authorization,
        } = prepare_approved_local("guard", "printf hello").await;
        let captured = {
            let database = approved.database.lock().await;
            let root =
                local_workspace_root(database.connection(), &dispatch, &approved.node).unwrap();
            contained_working_directory(&root, &dispatch).unwrap()
        };
        {
            let database = approved.database.lock().await;
            let stored =
                WorkspaceRpcStore::trusted_status(database.connection(), &approved.request_id)
                    .unwrap();
            assert_eq!(
                stored.state,
                RequestState::Queued,
                "admission alone queues the request"
            );
        }
        // Journal the delivery decision exactly as the transport does, with the
        // same production callback; the fixture itself stays untouched so the
        // submitting tests still start from a queued request.
        {
            let mut database = approved.database.lock().await;
            WorkspaceRpcStore::mark_dispatched_authorized(
                database.connection_mut(),
                &dispatch.request.request_id,
                LOCAL_NODE_GENERATION,
                now_ms(),
                |conn, stored| {
                    if stored != &dispatch {
                        return Err(RpcErrorCode::RequestConflict);
                    }
                    crate::workspace_rpc_authority::revalidate_dispatch(conn, stored)
                },
            )
            .unwrap();
        }
        {
            let database = approved.database.lock().await;
            let stored =
                WorkspaceRpcStore::trusted_status(database.connection(), &approved.request_id)
                    .unwrap();
            assert_eq!(stored.state, RequestState::Dispatched);
            assert_eq!(stored.last_seq, 0);
            assert!(matches!(
                local_launch_guard(
                    &database,
                    &dispatch,
                    &approved.node,
                    &authorization,
                    &captured
                ),
                Err(LaunchRefusal::Refused(RpcErrorCode::RequestConflict))
            ));
        }
        // Journal exactly the event the runner journals before a spawn.
        {
            let mut database = approved.database.lock().await;
            let event = WorkspaceEvent {
                version: RPC_VERSION,
                request_id: dispatch.request.request_id.clone(),
                run_id: dispatch.scope.run_id.clone(),
                attempt: dispatch.scope.attempt,
                owner_node_id: dispatch.owner_node_id.clone(),
                request_digest: dispatch.request_digest.clone(),
                seq: 1,
                body: WorkspaceEventBody::Accepted,
            };
            WorkspaceRpcStore::append_event(
                database.connection_mut(),
                &approved.node,
                LOCAL_NODE_GENERATION,
                &event,
                now_ms(),
            )
            .unwrap();
        }
        {
            let database = approved.database.lock().await;
            let stored =
                WorkspaceRpcStore::trusted_status(database.connection(), &approved.request_id)
                    .unwrap();
            assert_eq!(stored.state, RequestState::Running, "accepted is Running");
            assert_eq!(stored.last_seq, 1, "exactly the accepted event");
            assert!(
                local_launch_guard(
                    &database,
                    &dispatch,
                    &approved.node,
                    &authorization,
                    &captured
                )
                .is_ok(),
                "the accepted Running state must reach a launch"
            );
        }
        // A different Core-bound root is a stale launch, not a valid launch.
        {
            let moved = approved.worktree.join("elsewhere");
            std::fs::create_dir_all(&moved).unwrap();
            let database = approved.database.lock().await;
            assert!(matches!(
                local_launch_guard(&database, &dispatch, &approved.node, &authorization, &moved),
                Err(LaunchRefusal::Refused(RpcErrorCode::PolicyMismatch))
            ));
        }
        std::fs::remove_dir_all(&approved.worktree).ok();
        std::fs::remove_dir_all(&approved.directory).ok();
    }

    /// Cancellation stops the real child and is journaled only after its tree is
    /// confirmed gone, never before.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancelled_local_command_stops_its_process_tree() {
        let approved = approved_local("cancel", "sleep 30").await;
        let cancel = {
            let mut database = approved.database.lock().await;
            let outcome = WorkspaceRpcStore::cancel(
                database.connection_mut(),
                &approved.principal,
                &approved.request_id,
                CancelCause::User,
                now_ms(),
            )
            .unwrap();
            match outcome {
                crate::workspace_rpc::CancelOutcome::Forward(cancel) => cancel,
                other => panic!("a delivered local request must forward its cancel: {other:?}"),
            }
        };
        let transport =
            LocalWorkspaceRpcTransport::new(approved.database.clone(), approved.node.clone(), true);
        transport
            .cancel(approved.node.clone(), LOCAL_NODE_GENERATION, cancel)
            .await
            .unwrap();
        let mut cancelled = false;
        for _ in 0..400 {
            let state = {
                let database = approved.database.lock().await;
                WorkspaceRpcStore::trusted_status(database.connection(), &approved.request_id)
            };
            if let Ok(status) = state {
                if status.state == RequestState::Cancelled {
                    cancelled = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            cancelled,
            "a cancelled local command must reach the journal"
        );
        assert!(
            live_entry_released(&approved.node, &approved.request_id).await,
            "a cancelled local command must release its live entry"
        );
        std::fs::remove_dir_all(&approved.worktree).ok();
        std::fs::remove_dir_all(&approved.directory).ok();
        let _ = &approved.camp_id;
    }
}
