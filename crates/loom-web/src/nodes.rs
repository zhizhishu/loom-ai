//! Execution nodes for milestones B2, B3, and B4.
//!
//! Node tokens are stored as digests in SQLite, so they survive a server
//! restart. A pairing code is shown once when it is issued, and only its keyed
//! digest stays in memory, so no later read can show that code again. A remote
//! node is only used when `node-exec` targets it; it is not the mission
//! execution host. A CLI the connected node did not report is refused before a
//! process is started. Each dispatched run gets a separate shim credential,
//! scoped to that run and member, which dies when the run ends or the node is
//! revoked.

use crate::auth::{Session, Sessions};
use crate::{WebState, error};
use axum::{
    Json,
    extract::{
        ConnectInfo, Extension, Path, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderName, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use loom_core::execution_node::launch_digest;
use loom_core::execution_node::{
    CliRecord, DispatchRecord, NextAttempt, NodeStore, OutputWrite, RevokeResult, TaskHost,
    WorkspaceRecord,
};
use loom_core::platform::{atomic_write_private_bytes, open_private_read_file};
use loom_protocol::computer::COMPUTER_VERSION;
use loom_protocol::run_bundle::{
    BundleExpectation, RunBundleV1, bundle_digest, bundle_id_for, validate as validate_bundle,
};
use loom_protocol::{
    CONNECT_PATH, CliReport, ClientMessage, OutputStream, RunReport, ServerMessage,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    io::Read,
    net::{IpAddr, SocketAddr},
    path::{Path as FsPath, PathBuf},
    sync::{Arc, Mutex as StdMutex, OnceLock, RwLock},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex, mpsc, oneshot};

pub(crate) mod computer;
mod process_bridge;
pub(crate) mod process_pipe;
/// The device-share ACL of this same side table.
pub(crate) mod share;
/// The share types the transports import. Re-exported at the node level so a
/// transport may name `crate::nodes::{NodeShareProof, ShareScope}` instead of the
/// module path; both resolve to the one definition.
pub(crate) use share::{NodeShareProof, ShareScope};
mod workspace_rpc;

pub const PAIRING_TTL: Duration = Duration::from_secs(10 * 60);
const NODE_WAIT: Duration = Duration::from_secs(30);
const RUN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const HELLO_DEADLINE: Duration = Duration::from_secs(10);
/// Three 20-second heartbeat periods. Any valid protocol text, WS ping or pong
/// keeps the authenticated socket alive; no database presence timer is added.
const SOCKET_LIVENESS_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_FRAME: usize = 2 * 1024 * 1024;
const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const OUTPUT_PAGE: usize = 1000;
const OUTBOUND_QUEUE: usize = 64;
const NODE_KIND: &[u8] = b"loom-node-v1\0";
const RUN_KIND: &[u8] = b"loom-node-run-v1\0";
const PAIRING_KIND: &[u8] = b"loom-node-pairing-v1\0";

/// The private side table that binds every paired node and every dispatched run
/// to the tenant that created it. `loom-core`'s node store owns its own database
/// and schema and has no tenant column, so ownership lives in this Host's own
/// private file beside that store rather than in memory, where a restart would
/// turn one member's node back into an Owner node.
const TENANT_LEDGER_FILE: &str = "node-tenants.json";
/// Version 2 added the device-share map. A version-1 document is still read (it
/// simply granted nothing); a Host older than this refuses the whole file rather
/// than dropping the grants on its next publish, which is the only answer that
/// cannot silently revive a share.
const TENANT_LEDGER_VERSION: u32 = 2;
/// A side table larger than this was not written by this Host. It is refused
/// whole, because a partial read could silently drop a binding.
const MAX_TENANT_LEDGER_BYTES: u64 = 512 * 1024;
/// The two node id shapes. A member-paired node carries the member marker; a node
/// the Owner paired keeps the original shape. A uuid is hexadecimal and never
/// spells `t`, so the shapes cannot collide, and the marker is the durable fact
/// that keeps a member's node from being read as the Owner's when its binding is
/// lost.
const NODE_ID_PREFIX: &str = "node_";
const NODE_ID_MEMBER_PREFIX: &str = "node_t";

/// The two run id shapes, with the same meaning as the node ones: a run a member
/// started carries the member marker, and every run the Owner started (including
/// every run that predates ownership) keeps the original shape. A run's tenant is
/// read from the node it ran on, never from the AI assistant the shim acted as:
/// that member id is Core's assistant identity, not a login tenant.
const RUN_ID_PREFIX: &str = "run_";
const RUN_ID_MEMBER_PREFIX: &str = "run_t";

/// Failed pairing attempts allowed from one TCP peer inside [`PAIRING_WINDOW`].
const PAIRING_FAILURES_PER_ADDRESS: usize = 8;
/// Failed pairing attempts allowed from every peer combined inside the window.
const PAIRING_FAILURES_GLOBAL: usize = 32;
const PAIRING_WINDOW: Duration = Duration::from_secs(60);

/// The pre-pairing socket has no authenticated identity. Limits use the TCP
/// peer address this process accepted, never `X-Forwarded-For` or any other
/// client-supplied header. Behind a reverse proxy every attempt shares the
/// proxy's address, so the per-address limit collapses onto that one peer and
/// only the global limit still bounds the process. Rate-limit this socket at
/// the proxy as well when one sits in front of it.

#[allow(clippy::empty_line_after_doc_comments)]
enum Outbound {
    Text(String),
    Pong(Vec<u8>),
    FlushAcks,
}

// Closing either sender does not discard receipts already queued on the other
// lane. Pattern matching disables only an exhausted lane; both lanes must be
// closed and drained before the writer may stop.
async fn receive_outbound(
    urgent: &mut mpsc::Receiver<Outbound>,
    regular: &mut mpsc::Receiver<Outbound>,
) -> Option<Outbound> {
    tokio::select! {
        biased;
        Some(item) = urgent.recv() => Some(item),
        Some(item) = regular.recv() => Some(item),
        else => None,
    }
}

async fn next_live_frame<S, E>(
    stream: &mut S,
    deadline: tokio::time::Instant,
) -> Result<Option<Result<Message, E>>, tokio::time::error::Elapsed>
where
    S: futures_util::Stream<Item = Result<Message, E>> + Unpin,
{
    tokio::time::timeout_at(deadline, stream.next()).await
}

#[derive(Clone)]
struct Outbox {
    tx: mpsc::Sender<Outbound>,
    urgent: Option<mpsc::Sender<Outbound>>,
    acks: Arc<StdMutex<HashMap<String, u64>>>,
}

impl Outbox {
    fn try_text(&self, text: String) {
        let _ = self.tx.try_send(Outbound::Text(text));
    }

    fn try_pong(&self, data: Vec<u8>) {
        let _ = self.tx.try_send(Outbound::Pong(data));
    }

    fn try_ack(&self, run_id: &str, seq: u64) {
        {
            let mut acks = self.acks.lock().expect("ack map poisoned");
            let entry = acks.entry(run_id.to_owned()).or_insert(0);
            if seq > *entry {
                *entry = seq;
            }
        }
        let _ = self.tx.try_send(Outbound::FlushAcks);
    }

    async fn send_text(&self, text: String) -> bool {
        self.tx.send(Outbound::Text(text)).await.is_ok()
    }
}

struct Node {
    generation: u64,
    outbound: Option<Outbox>,
    cancel: Option<oneshot::Sender<()>>,
    clis: Vec<loom_protocol::CliReport>,
    run_bundle_versions: Vec<u32>,
    process_pipe_versions: Vec<u32>,
    workspace_rpc_versions: Vec<u32>,
    /// Announced only after this node's own metadata probe succeeded. Empty
    /// means the node has no computer capability and must be refused.
    computer_versions: Vec<u32>,
}

struct Run {
    node_id: String,
    attempt: u32,
    done: Option<oneshot::Sender<Result<RunOutcome, &'static str>>>,
}

struct FsWait {
    node_id: String,
    generation: u64,
    ticket: String,
    deadline: Instant,
    done: oneshot::Sender<ClientMessage>,
}

/// What one run is dispatched under. `member_id` is Core's AI assistant identity,
/// not the login tenant: the tenant a run belongs to comes from the node it runs
/// on, and the assistant ownership proof belongs to the HTTP admission.
#[derive(Clone, Default)]
pub(crate) struct RunScope {
    pub(crate) mission_id: Option<String>,
    pub(crate) member_id: Option<String>,
    pub(crate) frozen_bundle: Option<FrozenMemberBundle>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FrozenMemberBundle {
    pub(crate) bundle: RunBundleV1,
    pub(crate) manifest: Value,
}

fn bundle_for_attempt(
    bundle: &RunBundleV1,
    run_id: &str,
    attempt: u32,
    runtime: &str,
) -> Result<RunBundleV1, &'static str> {
    validate_bundle(
        bundle,
        &BundleExpectation {
            run_id: &bundle.run_id,
            attempt: bundle.attempt,
            adapter_kind: runtime,
        },
    )
    .map_err(|error| error.code())?;
    let mut bound = bundle.clone();
    bound.run_id = run_id.to_string();
    bound.attempt = attempt;
    bound.bundle_id = bundle_id_for(run_id, attempt);
    bound.digest = bundle_digest(&bound).map_err(|error| error.code())?;
    validate_bundle(
        &bound,
        &BundleExpectation {
            run_id,
            attempt,
            adapter_kind: runtime,
        },
    )
    .map_err(|error| error.code())?;
    Ok(bound)
}

pub(crate) struct RunOutcome {
    pub(crate) exit_code: i32,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
}

pub(crate) struct Issued {
    pub(crate) node_id: String,
    pub(crate) token: String,
}

struct PairingLimiter {
    by_address: HashMap<IpAddr, VecDeque<Instant>>,
    global: VecDeque<Instant>,
}

impl PairingLimiter {
    fn prune(&mut self, now: Instant) {
        let keep = |queue: &mut VecDeque<Instant>| {
            while queue
                .front()
                .is_some_and(|at| now.duration_since(*at) > PAIRING_WINDOW)
            {
                queue.pop_front();
            }
        };
        keep(&mut self.global);
        self.by_address.retain(|_, queue| {
            keep(queue);
            !queue.is_empty()
        });
    }

    fn limited(&mut self, peer: IpAddr, now: Instant) -> bool {
        self.prune(now);
        self.global.len() >= PAIRING_FAILURES_GLOBAL
            || self
                .by_address
                .get(&peer)
                .is_some_and(|queue| queue.len() >= PAIRING_FAILURES_PER_ADDRESS)
    }

    fn record(&mut self, peer: IpAddr, now: Instant) {
        self.prune(now);
        self.by_address.entry(peer).or_default().push_back(now);
        self.global.push_back(now);
    }
}

/// One outstanding pairing code. `owner_tenant_id` is what the node that this
/// code pairs becomes: `None` is the Owner's own machine, `Some(member)` is that
/// member's machine. It is fixed when the code is minted, so the node can never
/// choose a tenant at redemption time.
struct PairingTicket {
    expires_at: Instant,
    owner_tenant_id: Option<String>,
}

/// One persisted ownership binding.
///
/// `owner_tenant_id` is `None` only for an explicit Owner binding. The file
/// reader rejects bindings without this key before deserialization, so a partial
/// document cannot silently manufacture Owner authority.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct TenantBinding {
    #[serde(default)]
    owner_tenant_id: Option<String>,
}

/// The document this Host keeps in [`TENANT_LEDGER_FILE`].
///
/// Node entries are the ownership of one paired node. Runs need no entry: a run's
/// tenant is read from the node it ran on (see `run_owner_tenant`), so there is
/// nothing to evict and a finished member's output can never turn into the Owner's.
/// The `runs` key is still accepted when an older document has one.
///
/// `shares` is the device-share ACL of exactly the same nodes, keyed by grant id.
/// It lives here rather than in a second table so one lock, one strict reader and
/// one atomic publish decide both ownership and sharing: a grant can never describe
/// a node whose ownership row was published separately.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct TenantLedgerFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    nodes: BTreeMap<String, TenantBinding>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    shares: BTreeMap<String, share::ShareGrantRecord>,
}

/// Node and run ownership, loaded once from the private side table and mutated in
/// memory but published only by [`Self::persist`].
struct TenantLedger {
    /// `None` while this Host has no data directory to own a file in (or one
    /// built over an in-memory store). A member binding is never held in that
    /// state: it is refused, because a binding that only lives in memory is a
    /// binding that could come back as an Owner node after a restart.
    path: Option<PathBuf>,
    loaded: bool,
    /// The file exists and cannot be trusted. Nothing is written over it and no
    /// ownership answer is invented, so a damaged side table can never be
    /// rewritten, or read, into "these were all Owner nodes".
    poisoned: bool,
    file: TenantLedgerFile,
}

impl TenantLedger {
    /// Read the side table once. A missing file is an empty table: this Host has
    /// paired nothing yet, which is where every Host starts.
    fn load(&mut self, path: PathBuf) {
        self.loaded = true;
        match read_tenant_ledger(&path) {
            Ok(Some(file)) => {
                self.file = file;
                self.path = Some(path);
            }
            Ok(None) => self.path = Some(path),
            Err(()) => {
                self.path = Some(path);
                self.poisoned = true;
            }
        }
    }

    /// Every node binding, or `None` when this Host cannot read the side table.
    /// The caller decides what an unreadable table means; it is never an empty
    /// map, because an empty map would say "no member owns anything here".
    fn node_bindings(&self) -> Option<HashMap<String, Option<String>>> {
        if self.poisoned {
            return None;
        }
        Some(
            self.file
                .nodes
                .iter()
                .map(|(node_id, binding)| (node_id.clone(), binding.owner_tenant_id.clone()))
                .collect(),
        )
    }

    /// Record who paired `node_id` before it exists. Member bindings must use
    /// marked ids; an explicit null binding records an Owner node. Only entries
    /// published to disk count: there is no in-memory fallback.
    fn bind_node(&mut self, node_id: &str, tenant_id: Option<&str>) -> Result<(), &'static str> {
        if is_member_node_id(node_id) != tenant_id.is_some() {
            // This Host mints a member's node with the member marker, so a
            // member binding for any other id could not have been written here.
            return Err("node_tenant_unavailable");
        }
        self.file.nodes.insert(
            node_id.to_owned(),
            TenantBinding {
                owner_tenant_id: tenant_id.map(str::to_owned),
            },
        );
        self.persist()
    }

    fn persist(&mut self) -> Result<(), &'static str> {
        let file = self.file.clone();
        self.persist_candidate(file)
    }

    /// Publish one candidate document and commit it in memory only after the
    /// durable write succeeded.
    ///
    /// The ACL needs this shape: a grant is built in a copy of the file, so a failed
    /// write leaves no in-memory grant that a later read could mint a proof from.
    fn persist_candidate(&mut self, file: TenantLedgerFile) -> Result<(), &'static str> {
        if self.poisoned {
            return Err("node_tenant_unavailable");
        }
        let Some(path) = self.path.clone() else {
            // No private file to publish into, so this Host cannot promise the
            // binding survives its own restart.
            return Err("node_tenant_unavailable");
        };
        let mut file = file;
        file.version = TENANT_LEDGER_VERSION;
        let bytes = serde_json::to_vec(&file).map_err(|_| "node_tenant_unavailable")?;
        if bytes.len() as u64 > MAX_TENANT_LEDGER_BYTES {
            return Err("node_tenant_unavailable");
        }
        atomic_write_private_bytes(&path, &bytes).map_err(|_| "node_tenant_unavailable")?;
        self.file = file;
        Ok(())
    }
}

/// The node ownership one decision sees, read from the side table once so a query
/// can never see two answers for the same node.
struct NodeOwnership {
    /// `None` when this Host cannot read the side table at all.
    bindings: Option<HashMap<String, Option<String>>>,
}

impl NodeOwnership {
    /// Who owns one node, or `Err` when this Host cannot say.
    ///
    /// The id itself is evidence: a member-paired node is minted with
    /// [`NODE_ID_MEMBER_PREFIX`], so a marked id whose binding is gone belongs to
    /// nobody this Host can name and is refused, while an unmarked id is the
    /// Owner's own node and stays usable even when the side table is unreadable.
    /// Neither reading can hand a member's machine to the Owner.
    fn owner(&self, node_id: &str) -> Result<Option<String>, &'static str> {
        let member_node = is_member_node_id(node_id);
        let Some(bindings) = self.bindings.as_ref() else {
            return if member_node {
                Err("node_tenant_unavailable")
            } else {
                Ok(None)
            };
        };
        match bindings.get(node_id).cloned().flatten() {
            Some(tenant) => Ok(Some(tenant)),
            // A marked id with no usable binding, and a null binding for one, are
            // both "owner unknown", never the Owner.
            None if member_node => Err("node_not_found"),
            None => Ok(None),
        }
    }

    /// Admission for one node: the tenant has to be the owner, exactly. `None` is
    /// one tenant, the Owner's, and it owns only the unmarked nodes this Host
    /// hosts its own work on.
    fn reaches(&self, tenant_id: Option<&str>, node_id: &str) -> bool {
        self.owner(node_id)
            .is_ok_and(|owner| owner.as_deref() == tenant_id)
    }
}

/// Reads the side table with the same admission policy as the other private
/// documents: `Ok(None)` only for a Host that never wrote one, and `Err(())` for
/// anything this Host could not have written, so a damaged or oversized file is
/// never half-loaded.
fn read_tenant_ledger(path: &FsPath) -> Result<Option<TenantLedgerFile>, ()> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            return Err(());
        }
        Ok(_) => {}
    }
    let mut bytes = Vec::new();
    open_private_read_file(path)
        .map_err(|_| ())?
        .take(MAX_TENANT_LEDGER_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > MAX_TENANT_LEDGER_BYTES {
        return Err(());
    }
    // A partially damaged binding must not deserialize an omitted field as an
    // explicit Owner grant. Every version this Host writes includes all three
    // keys; null ownerTenantId is deliberate, an absent one is not authority.
    let document: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if document.get("version").and_then(Value::as_u64).is_none() {
        return Err(());
    }
    let bindings = document.get("nodes").and_then(Value::as_object).ok_or(())?;
    if bindings.values().any(|binding| {
        !matches!(
            binding.get("ownerTenantId"),
            Some(Value::Null | Value::String(_))
        )
    }) {
        return Err(());
    }
    // The share map is admitted by the ACL itself, strictly and before any authority
    // is read: one bad row refuses the whole document rather than half-loading a
    // grant.
    share::read_ledger_shares(&document)?;
    let file: TenantLedgerFile = serde_json::from_value(document).map_err(|_| ())?;
    // A newer version may mean something this Host cannot read. Refusing is the
    // only answer that cannot downgrade a member's node to the Owner.
    if file.version > TENANT_LEDGER_VERSION {
        return Err(());
    }
    Ok(Some(file))
}

/// `None` is the Owner Host itself. `Some(member)` is exactly one member's
/// tenant, spelled the same way that member's own sessions and database spell
/// it. Whitespace is refused rather than trimmed and the Owner sentinel is never
/// a member tenant, so a caller cannot write the Owner with a string and skip the
/// one check that `None` is the only Owner.
fn member_tenant(tenant_id: &str) -> Result<String, &'static str> {
    let tenant = tenant_id.trim();
    if tenant.is_empty()
        || tenant.len() > 80
        || tenant != tenant_id
        || tenant.chars().any(char::is_control)
        || tenant.eq_ignore_ascii_case(crate::auth::CLOUD_OWNER_ID)
    {
        return Err("invalid_node_tenant");
    }
    Ok(tenant.to_owned())
}

/// One admission rule for every path, and it is equality: a tenant reaches only
/// what records exactly that tenant as the owner. `None` is the Owner's tenant
/// and reaches only the Owner's own nodes and runs, so every legacy zero-argument
/// entry point is confined to Owner data instead of reaching across tenants.
fn tenant_reaches(tenant_id: Option<&str>, owner_tenant_id: Option<&str>) -> bool {
    tenant_id == owner_tenant_id
}

fn is_member_node_id(node_id: &str) -> bool {
    node_id.starts_with(NODE_ID_MEMBER_PREFIX)
}

fn is_member_run_id(run_id: &str) -> bool {
    run_id.starts_with(RUN_ID_MEMBER_PREFIX)
}
struct Inner {
    /// Keyed digest of each outstanding code, its expiry and the tenant the
    /// paired node will belong to. The plaintext is only ever the value returned
    /// by `issue_pairing`; redeeming or expiry drops the digest, so nothing here
    /// can reproduce the code for display.
    pairings: HashMap<[u8; 32], PairingTicket>,
    pairing_failures: PairingLimiter,
    nodes: HashMap<String, Node>,
    runs: HashMap<String, Run>,
    fs_waiters: HashMap<String, FsWait>,
    /// In-flight computer request/reply pairs, keyed by request id and fenced to
    /// the connection generation that accepted them.
    computer_waits: HashMap<String, computer::ComputerWait>,
    /// Node ids whose token was revoked in this process. Registration checks
    /// this under the same lock that `revoke` uses to drop a live socket.
    revoked: HashSet<String>,
}

#[cfg(test)]
struct AttachGate {
    reached: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

pub struct Hub {
    sessions: RwLock<Arc<Sessions>>,
    pub(crate) store: NodeStore,
    core: OnceLock<loom_core::application::CoreService>,
    pipes: OnceLock<Arc<process_pipe::PipeRegistry>>,
    workspace_transport:
        OnceLock<Arc<dyn loom_core::workspace_rpc_transport::WorkspaceRpcTransport>>,
    runtime_directory: OnceLock<std::path::PathBuf>,
    workspace_prepare: Mutex<()>,
    builtin_jobs: Arc<tokio::sync::Semaphore>,
    inner: Mutex<Inner>,
    /// Who paired each node and who started each run, kept in the private side
    /// table so ownership is the same fact across a restart. This lock only ever
    /// covers an in-memory lookup plus, on the two write paths, one bounded
    /// private-file publish, and it is never held across an `.await`.
    tenants: StdMutex<TenantLedger>,
    /// Serializes the whole read-modify-publish of the device-share audit trail.
    ///
    /// It is a separate lock from `tenants`, always taken with **no** ledger guard
    /// held, because a concurrent append that read the file before another one wrote
    /// it would publish over it and silently drop a row. The ledger lock is always
    /// the *inner* one of the two.
    share_audit: StdMutex<()>,
    /// Node ids whose device-share authority was revoked but whose transport state
    /// (views, control lease, agent grants) is not yet confirmed released.
    ///
    /// A gate that detects a deadline or an identity death revokes the row on the
    /// spot, with no request left to follow; this queue is what carries that node to
    /// the one-second sweep, which owns the async release. Bounded and deduplicated:
    /// the grant is already dead when it is enqueued, so evicting an entry only
    /// delays a best-effort release, it never reopens access.
    share_invalidation: StdMutex<Vec<String>>,
    /// Test-only pause after a hello is accepted and before the socket is registered.
    #[cfg(test)]
    attach_gate: Mutex<Option<Arc<AttachGate>>>,
}

impl Hub {
    pub fn start(sessions: Arc<Sessions>, store: NodeStore) -> Arc<Self> {
        let hub = Arc::new(Self::new(sessions, store));
        let expiring = Arc::downgrade(&hub);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let Some(hub) = expiring.upgrade() else {
                    break;
                };
                hub.expire().await;
                if hub.workspace_transport.get().is_some() {
                    workspace_rpc::expire(hub.clone()).await;
                }
            }
        });
        hub
    }

    fn new(sessions: Arc<Sessions>, store: NodeStore) -> Self {
        Self {
            sessions: RwLock::new(sessions),
            store,
            core: OnceLock::new(),
            pipes: OnceLock::new(),
            workspace_transport: OnceLock::new(),
            runtime_directory: OnceLock::new(),
            workspace_prepare: Mutex::new(()),
            builtin_jobs: Arc::new(tokio::sync::Semaphore::new(16)),
            share_audit: StdMutex::new(()),
            share_invalidation: StdMutex::new(Vec::new()),
            inner: Mutex::new(Inner {
                pairings: HashMap::new(),
                pairing_failures: PairingLimiter {
                    by_address: HashMap::new(),
                    global: VecDeque::new(),
                },
                nodes: HashMap::new(),
                runs: HashMap::new(),
                fs_waiters: HashMap::new(),
                computer_waits: HashMap::new(),
                revoked: HashSet::new(),
            }),
            tenants: StdMutex::new(TenantLedger {
                path: None,
                loaded: false,
                poisoned: false,
                file: TenantLedgerFile::default(),
            }),
            #[cfg(test)]
            attach_gate: Mutex::new(None),
        }
    }

    /// The private file the ownership side table lives in: this Host's own data
    /// directory when it has one, otherwise the directory the node store itself
    /// was opened from. An in-memory store has neither, and then this Host has no
    /// durable home for an ownership binding at all.
    fn tenant_ledger_path(&self) -> Option<PathBuf> {
        if let Some(directory) = self.runtime_directory.get() {
            return Some(directory.join(TENANT_LEDGER_FILE));
        }
        self.store
            .sqlite_directory()
            .ok()
            .map(|directory| directory.join(TENANT_LEDGER_FILE))
    }

    /// The ownership side table, read once from its private file on first use.
    ///
    /// Reading is deferred because a Hub can exist before its data directory is
    /// installed; the first decision that needs ownership is always after that.
    fn tenants(&self) -> Result<std::sync::MutexGuard<'_, TenantLedger>, &'static str> {
        let mut ledger = self.tenants.lock().map_err(|_| "node_tenant_unavailable")?;
        if !ledger.loaded
            && let Some(path) = self.tenant_ledger_path()
        {
            ledger.load(path);
        }
        Ok(ledger)
    }

    /// Test-only: point the ownership side table at one private file. A Hub under
    /// test has no data directory and its store is in memory, so this is the only
    /// way a test can prove an ownership binding outlives the Hub that wrote it.
    #[cfg(test)]
    fn use_tenant_ledger_file(&self, path: PathBuf) -> Result<(), &'static str> {
        let mut ledger = self.tenants.lock().map_err(|_| "node_tenant_unavailable")?;
        ledger.load(path);
        Ok(())
    }

    /// Node ownership as one decision sees it, read from the side table once.
    fn node_ownership(&self) -> Result<NodeOwnership, &'static str> {
        Ok(NodeOwnership {
            bindings: self.tenants()?.node_bindings(),
        })
    }

    /// The tenant that created `node_id`, or `Err` when this Host cannot say. The
    /// Owner is `Ok(None)` only for the unmarked ids this Host hosts its own work
    /// on: a member-paired id is never read as the Owner's, not even when its
    /// binding is gone.
    fn node_owner_tenant(&self, node_id: &str) -> Result<Option<String>, &'static str> {
        self.node_ownership()?.owner(node_id)
    }

    /// Shim authority is always an explicit binding read from disk, never the
    /// legacy unmarked-id Owner fallback or a cached ledger after file loss.
    fn shim_owner_tenant(&self, node_id: &str) -> Result<Option<String>, &'static str> {
        let ledger = self.tenants()?;
        if ledger.poisoned {
            return Err("node_tenant_denied");
        }
        let path = ledger.path.as_ref().ok_or("node_tenant_denied")?;
        let file = read_tenant_ledger(path)
            .map_err(|_| "node_tenant_denied")?
            .ok_or("node_tenant_denied")?;
        let binding = file.nodes.get(node_id).ok_or("node_tenant_denied")?;
        match binding.owner_tenant_id.as_deref() {
            Some(tenant) => member_tenant(tenant)
                .map(Some)
                .map_err(|_| "node_tenant_denied"),
            None if !is_member_node_id(node_id) => Ok(None),
            None => Err("node_tenant_denied"),
        }
    }

    /// The tenant that started `run_id`.
    ///
    /// A run belongs to the owner of the node it ran on, and the run id says
    /// whether it can be a member's at all. The run credential's member is
    /// deliberately not used: that id is Core's AI assistant identity, not a login
    /// tenant, and reading it as one would both hand a member's old output to the
    /// Owner and attribute the Owner's own assistant runs to a member.
    ///
    /// `Ok(None)` is the Owner's run. A member-marked run whose node is not a
    /// member's is inconsistent and is refused rather than read as the Owner's.
    fn run_owner_tenant(&self, run_id: &str) -> Result<Option<String>, &'static str> {
        if !is_member_run_id(run_id) {
            // Every run the Owner started, and every run that predates ownership.
            return Ok(None);
        }
        let Some(node_id) = self.run_node(run_id)? else {
            // A member-marked id this Host cannot resolve to a run belongs to
            // nobody it can name.
            return Err("node_run_not_found");
        };
        match self.node_owner_tenant(&node_id)? {
            Some(tenant) => Ok(Some(tenant)),
            None => Err("node_run_not_found"),
        }
    }

    /// The node one run ran on, from the durable dispatch row. `output_from` is the
    /// only run-to-node read the node store exposes; it is bounded by the same
    /// output ceiling as a normal read and is asked for the first page only.
    fn run_node(&self, run_id: &str) -> Result<Option<String>, &'static str> {
        Ok(self
            .store
            .output_from(run_id, 1)
            .map_err(|_| "node_store_unavailable")?
            .map(|(dispatch, _frames)| dispatch.node_id))
    }

    /// The Owner's own zero-argument pairing entry point: every call mints a
    /// fresh code and returns its plaintext exactly once. Only the keyed digest
    /// and the expiry are kept, so a later call cannot repeat an earlier code,
    /// and each code stays redeemable for its own full [`PAIRING_TTL`] until it
    /// is used or expires. Production handlers pass their session's tenant
    /// instead, so this stays the default an owner-only caller can rely on.
    #[allow(dead_code)]
    async fn issue_pairing(&self) -> (String, u64) {
        self.mint_pairing(None).await
    }

    /// Mint one code for the Owner's own machine. `tenant_id == None` is the
    /// Owner; `Some(member)` is exactly one member's tenant, and the node that
    /// redeems this code becomes that member's node and no one else's.
    pub async fn create_pairing_ticket_for_tenant(
        &self,
        tenant_id: Option<&str>,
    ) -> Result<(String, u64), &'static str> {
        let owner_tenant_id = match tenant_id {
            Some(tenant) => Some(member_tenant(tenant)?),
            None => None,
        };
        Ok(self.mint_pairing(owner_tenant_id).await)
    }

    async fn mint_pairing(&self, owner_tenant_id: Option<String>) -> (String, u64) {
        let mut inner = self.inner.lock().await;
        let now = Instant::now();
        inner.pairings.retain(|_, ticket| ticket.expires_at > now);
        let ttl = pairing_ttl();
        let code = random_pairing_code();
        inner.pairings.insert(
            keyed_digest(PAIRING_KIND, &code),
            PairingTicket {
                expires_at: now + ttl,
                owner_tenant_id,
            },
        );
        (code, ttl.as_secs())
    }

    /// Consume one ticket *as one tenant*.
    ///
    /// The ticket's tenant has to be exactly `tenant_id`; otherwise the code is
    /// refused with `pairing_tenant_denied` and left redeemable, so a wrong tenant
    /// can never spend, or learn anything else about, another tenant's ticket. The
    /// check and the consumption share one lock, so no second caller can slip in
    /// between them.
    ///
    /// This is the tenant-explicit form. The socket path ([`Self::redeem`]) keeps
    /// the capability model: an unauthenticated node presents the code and inherits
    /// the tenant that minted it, which is why a code is minted by the tenant whose
    /// machine it may become and never by anyone else.
    #[cfg(test)]
    pub(crate) async fn redeem_pairing_ticket_for_tenant(
        &self,
        tenant_id: Option<&str>,
        code: &str,
        peer: IpAddr,
    ) -> Result<Issued, &'static str> {
        let mut inner = self.inner.lock().await;
        let now = Instant::now();
        if inner.pairing_failures.limited(peer, now) {
            return Err("pairing_rate_limited");
        }
        let digest = keyed_digest(PAIRING_KIND, code);
        match inner.pairings.get(&digest) {
            Some(ticket) if ticket.owner_tenant_id.as_deref() == tenant_id => {}
            Some(_) => return Err("pairing_tenant_denied"),
            None => {
                inner.pairing_failures.record(peer, now);
                return Err("pairing_invalid");
            }
        }
        match self.redeem_code(&mut inner, code) {
            Ok(issued) => Ok(issued),
            Err(code) => {
                inner.pairing_failures.record(peer, now);
                Err(code)
            }
        }
    }

    async fn redeem(&self, code: &str, peer: IpAddr) -> Result<Issued, &'static str> {
        let mut inner = self.inner.lock().await;
        let now = Instant::now();
        if inner.pairing_failures.limited(peer, now) {
            return Err("pairing_rate_limited");
        }
        match self.redeem_code(&mut inner, code) {
            Ok(issued) => Ok(issued),
            Err(code) => {
                inner.pairing_failures.record(peer, now);
                Err(code)
            }
        }
    }

    fn redeem_code(&self, inner: &mut Inner, code: &str) -> Result<Issued, &'static str> {
        if self
            .sessions
            .read()
            .map_err(|_| "session_store_unavailable")?
            .is_administrator(code)
        {
            return Err("administrator_rejected");
        }
        let digest = keyed_digest(PAIRING_KIND, code);
        // The tenant is read from the ticket the node is about to consume, so the
        // id shape and the binding are decided together and the node itself never
        // chooses a tenant.
        let Some(owner_tenant_id) = inner
            .pairings
            .get(&digest)
            .map(|ticket| ticket.owner_tenant_id.clone())
        else {
            return Err("pairing_invalid");
        };
        let node_uuid = uuid::Uuid::new_v4().simple();
        let node_id = match owner_tenant_id.as_deref() {
            // A member's node is minted with the marker, so losing the side table
            // can never make it read as an Owner node.
            Some(_) => format!("{}{node_uuid}", NODE_ID_MEMBER_PREFIX),
            None => format!("{}{node_uuid}", NODE_ID_PREFIX),
        };
        let display_name = format!("node-{}", &node_id[node_id.len() - 8..]);
        let token = crate::new_token().map_err(|_| "token_unavailable")?;
        let token_digest = digest_hex(&token);
        let Some(ticket) = inner.pairings.remove(&digest) else {
            return Err("pairing_invalid");
        };
        if ticket.expires_at <= Instant::now() {
            return Err("pairing_invalid");
        }
        // The node inherits the ticket's tenant, and the binding is on disk
        // before the node exists in the store: a member's node that this Host
        // could not record would be an unowned node after a restart, so the
        // pairing is refused instead and no node is created.
        {
            let mut ledger = self.tenants()?;
            // New Owner nodes also get an explicit durable binding. Legacy Owner
            // nodes remain usable elsewhere, but shim reads never infer ownership.
            if ticket.owner_tenant_id.is_some() || ledger.path.is_some() {
                ledger.bind_node(&node_id, ticket.owner_tenant_id.as_deref())?;
            }
        }
        self.store
            .insert_remote(&node_id, &display_name, &token_digest)
            .map_err(|_| "token_unavailable")?;
        Ok(Issued { node_id, token })
    }

    async fn authorize(&self, node_id: &str, token: &str) -> Result<(), &'static str> {
        if self
            .sessions
            .read()
            .map_err(|_| "session_store_unavailable")?
            .is_administrator(token)
            || !valid_credential(token)
        {
            return Err("administrator_rejected");
        }
        let state = self
            .store
            .token_state(node_id)
            .map_err(|_| "token_rejected")?;
        let Some(state) = state else {
            return Err("token_rejected");
        };
        if state.revoked {
            return Err("token_revoked");
        }
        let digest = digest_hex(token);
        if digest.len() != state.digest_hex.len()
            || !bool::from(digest.as_bytes().ct_eq(state.digest_hex.as_bytes()))
        {
            return Err("token_rejected");
        }
        Ok(())
    }

    async fn attach(
        &self,
        node_id: &str,
        outbound: Outbox,
        cancel: oneshot::Sender<()>,
        os: &str,
        arch: &str,
        clis: Vec<loom_protocol::CliReport>,
    ) -> Result<u64, &'static str> {
        if os.len() > 32 || arch.len() > 32 || clis.len() > 32 {
            return Err("invalid_hello");
        }
        for cli in &clis {
            if cli.adapter_kind.is_empty()
                || cli.adapter_kind.len() > 64
                || cli.path.len() > 4096
                || cli.path.contains('\0')
                || cli
                    .version
                    .as_ref()
                    .is_some_and(|version| version.is_empty() || version.len() > 200)
                || (cli.path_present && is_path_sentinel(&cli.path))
            {
                return Err("invalid_hello");
            }
        }
        let records: Vec<CliRecord> = clis
            .iter()
            .map(|cli| CliRecord {
                adapter_kind: cli.adapter_kind.clone(),
                path: cli.path.clone(),
                version: cli.version.clone(),
                path_present: cli.path_present,
                reported_at: String::new(),
                installation_identity: cli.installation_identity.clone(),
                installation_generation: cli.installation_generation,
            })
            .collect();
        self.store
            .record_hello(node_id, os, arch, &records)
            .map_err(|_| "token_rejected")?;
        #[cfg(test)]
        self.wait_attach_gate().await;
        let generation = {
            let mut inner = self.inner.lock().await;
            if inner.revoked.contains(node_id) {
                return Err("token_revoked");
            }
            let node = inner.nodes.entry(node_id.to_owned()).or_insert(Node {
                generation: 0,
                outbound: None,
                cancel: None,
                clis: Vec::new(),
                run_bundle_versions: Vec::new(),
                process_pipe_versions: Vec::new(),
                workspace_rpc_versions: Vec::new(),
                computer_versions: Vec::new(),
            });
            if let Some(previous) = node.cancel.take() {
                let _ = previous.send(());
            }
            node.generation = node.generation.saturating_add(1);
            node.clis = clis;
            node.run_bundle_versions.clear();
            node.process_pipe_versions.clear();
            node.workspace_rpc_versions.clear();
            node.computer_versions.clear();
            node.outbound = Some(outbound);
            node.cancel = Some(cancel);
            node.generation
        };
        let still_active = self
            .store
            .token_state(node_id)
            .ok()
            .flatten()
            .is_some_and(|state| !state.revoked);
        if !still_active {
            self.detach(node_id, generation).await;
            return Err("token_revoked");
        }
        // The socket that opened last owns the session, and presence is that column pair, never a
        // heartbeat window (decision 2026-11-17-2215). A report that cannot be written does not
        // decide whether this socket is accepted; the next report repairs it.
        self.report_session(node_id, generation, true);
        Ok(generation)
    }

    /// Open or close this exact socket's session. A failure is not fatal, because presence is read
    /// from the columns and the next report rewrites them, but it is reported: a lost open leaves a
    /// live socket offline and a lost close leaves a dead one online. The message names neither the
    /// node, the socket nor a credential, because a log is not an authority.
    fn report_session(&self, node_id: &str, generation: u64, connected: bool) {
        let socket_id = generation.to_string();
        let recorded = if connected {
            self.store.open_device_session(node_id, &socket_id)
        } else {
            self.store.close_device_session(node_id, &socket_id)
        };
        if recorded.is_err() {
            eprintln!(
                "node session {} report failed",
                if connected { "open" } else { "close" }
            );
        }
    }

    async fn set_run_bundle_versions(&self, node_id: &str, generation: u64, versions: Vec<u32>) {
        let mut inner = self.inner.lock().await;
        if let Some(node) = inner.nodes.get_mut(node_id)
            && node.generation == generation
        {
            node.run_bundle_versions = versions;
        }
    }

    /// Capability is a per-connection fact. It is written under the same lock
    /// and the same generation as the socket, so a stale hello can never
    /// enable computer on a replacement connection.
    async fn set_computer_versions(&self, node_id: &str, generation: u64, versions: Vec<u32>) {
        let mut inner = self.inner.lock().await;
        if let Some(node) = inner.nodes.get_mut(node_id)
            && node.generation == generation
        {
            node.computer_versions = versions;
        }
    }

    #[cfg(test)]
    async fn wait_attach_gate(&self) {
        let gate = self.attach_gate.lock().await.clone();
        let Some(gate) = gate else {
            return;
        };
        let release = gate.release.notified();
        tokio::pin!(release);
        gate.reached.notify_one();
        release.await;
    }

    async fn reconcile(
        &self,
        node_id: &str,
        generation: u64,
        reports: &[RunReport],
    ) -> Vec<ServerMessage> {
        let mut inner = self.inner.lock().await;
        if !inner
            .nodes
            .get(node_id)
            .is_some_and(|node| node.generation == generation && node.outbound.is_some())
        {
            return Vec::new();
        }
        let running = match self.store.running_for_node(node_id) {
            Ok(rows) => rows,
            Err(_) => return Vec::new(),
        };
        let mut messages = Vec::new();
        for dispatch in running {
            let matching_report = reports.iter().find(|report| {
                report.run_id == dispatch.run_id && report.attempt == dispatch.attempt
            });
            let run = inner.runs.entry(dispatch.run_id.clone()).or_insert(Run {
                node_id: node_id.to_owned(),
                attempt: dispatch.attempt,
                done: None,
            });
            if run.node_id != node_id || run.attempt != dispatch.attempt {
                continue;
            }
            if matching_report.is_none()
                && let Some(done) = run.done.take()
            {
                let _ = done.send(Err("legacy_outcome_unknown"));
            }
            // Resume is a query/replay operation, never another spawn. A new Node
            // reports unknown if no live owner exists. The A record remains
            // non-retryable without a positive no-process rejection.
            messages.push(ServerMessage::Resume {
                run_id: dispatch.run_id,
                attempt: dispatch.attempt,
                acked_seq: dispatch.acked_seq,
            });
        }
        // A terminal ACK can be lost after A durably finishes and retires its
        // waiter. A fresh A must acknowledge that exact finished report again.
        let mut seen = HashSet::new();
        for report in reports.iter().take(32) {
            if report.process_alive || report.sent_seq == 0 || !seen.insert(&report.run_id) {
                continue;
            }
            if inner
                .runs
                .get(&report.run_id)
                .is_some_and(|run| run.node_id != node_id || run.attempt != report.attempt)
            {
                continue;
            }
            let Ok(Some(dispatch)) = self.store.current_attempt(&report.run_id, report.attempt)
            else {
                continue;
            };
            if dispatch.node_id == node_id
                && dispatch.status == "exited"
                && dispatch.acked_seq == report.sent_seq
            {
                self.complete_waiter_locked(&mut inner, &report.run_id, node_id, report.attempt);
                messages.push(ServerMessage::Ack {
                    run_id: report.run_id.clone(),
                    seq: dispatch.acked_seq,
                });
            }
        }
        messages
    }

    async fn detach(&self, node_id: &str, generation: u64) {
        let mut inner = self.inner.lock().await;
        {
            let Some(node) = inner.nodes.get_mut(node_id) else {
                return;
            };
            // Presence belongs to the socket whose generation is current. Detaching a replaced
            // socket changes nothing, so the replacement keeps its outbound and its open session.
            if node.generation != generation {
                return;
            }
            node.outbound = None;
            node.cancel = None;
        }
        fail_node_waiters(&mut inner, node_id);
        // The socket is gone, so every pending computer request it owned is
        // retired: a caller gets an unknown outcome instead of waiting out a
        // deadline, and no stale frame can be delivered to its replacement.
        computer::fail_computer_waiters(&mut inner, node_id);
        drop(inner);
        // Only the socket that owns the session closes it, and it closes the session its own
        // generation opened: a late close of a replaced socket is ignored above, and the store's
        // socket fence would ignore it as well.
        self.report_session(node_id, generation, false);
        if let Some(pipes) = self.pipes.get() {
            pipes.node_disconnected(node_id, generation).await;
        }
        workspace_rpc::node_disconnected(self, node_id, generation).await;
    }

    pub(crate) async fn call_fs(
        &self,
        node_id: &str,
        request_id: &str,
        message: ServerMessage,
    ) -> Result<ClientMessage, &'static str> {
        let (tx, rx) = oneshot::channel();
        let ticket = uuid::Uuid::new_v4().simple().to_string();
        let outbound = {
            let mut inner = self.inner.lock().await;
            if inner.fs_waiters.contains_key(request_id) {
                return Err("node_fs_busy");
            }
            if inner.fs_waiters.len() >= 32 {
                return Err("node_fs_capacity");
            }
            let node = inner.nodes.get(node_id).ok_or("node_offline")?;
            let outbound = node.outbound.clone().ok_or("node_offline")?;
            let generation = node.generation;
            inner.fs_waiters.insert(
                request_id.to_owned(),
                FsWait {
                    node_id: node_id.to_owned(),
                    generation,
                    ticket: ticket.clone(),
                    deadline: Instant::now() + Duration::from_secs(30),
                    done: tx,
                },
            );
            outbound
        };
        let sent = tokio::time::timeout(
            Duration::from_secs(2),
            outbound.send_text(message.to_json()),
        )
        .await;
        let result = if !matches!(sent, Ok(true)) {
            Err("node_offline")
        } else {
            match tokio::time::timeout(Duration::from_secs(30), rx).await {
                Ok(Ok(message)) => Ok(message),
                _ => Err("node_offline"),
            }
        };
        let mut inner = self.inner.lock().await;
        if inner
            .fs_waiters
            .get(request_id)
            .is_some_and(|wait| wait.ticket == ticket)
        {
            inner.fs_waiters.remove(request_id);
        }
        result
    }

    async fn heartbeat(&self, node_id: &str, generation: u64) {
        let inner = self.inner.lock().await;
        let Some(node) = inner.nodes.get(node_id) else {
            return;
        };
        if node.generation == generation && node.outbound.is_some() {
            drop(inner);
            let _ = self.store.record_heartbeat(node_id);
        }
    }

    async fn expire(&self) {
        let mut inner = self.inner.lock().await;
        let now = Instant::now();
        inner.pairings.retain(|_, ticket| ticket.expires_at > now);
        inner.pairing_failures.prune(now);
        inner.fs_waiters.retain(|_, wait| wait.deadline > now);
    }

    /// Run on whichever node this tenant reaches. `tenant_id == None` is the Owner;
    /// `Some(member)` runs only on a node that member paired, and the run it starts
    /// is minted with the member marker so its output is that member's for good.
    pub(crate) async fn dispatch_for_tenant(
        &self,
        tenant_id: Option<&str>,
        runtime: &str,
        cwd: &str,
        args: &[String],
        existing_run: Option<&str>,
        scope: &RunScope,
    ) -> Result<(String, RunOutcome), &'static str> {
        // `scope.member_id` is the AI assistant the shim acts as, never the login
        // tenant, so it is neither compared with the tenant nor filled from it: the
        // assistant ownership proof belongs to the HTTP admission that has the
        // session (see `exec`), and the run's tenant comes from the node it runs on.

        let (run_id, rx) = if let Some(run_id) = existing_run {
            // A retry cannot fall back to a fresh run or reveal another tenant's run.
            self.assert_run_owned_by_tenant(tenant_id, run_id)?;
            self.try_redispatch(tenant_id, run_id, runtime, cwd, args, scope)
                .await?
        } else {
            let deadline = Instant::now() + NODE_WAIT;
            loop {
                match self
                    .try_dispatch(tenant_id, runtime, cwd, args, scope, None)
                    .await?
                {
                    Some(started) => break started,
                    None if Instant::now() >= deadline => return Err("node_runtime_unavailable"),
                    None => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
        };
        self.await_legacy_dispatch(run_id, rx, RUN_TIMEOUT).await
    }

    async fn await_legacy_dispatch(
        &self,
        run_id: String,
        rx: oneshot::Receiver<Result<RunOutcome, &'static str>>,
        budget: Duration,
    ) -> Result<(String, RunOutcome), &'static str> {
        let result = tokio::time::timeout(budget, rx).await;
        match result {
            Ok(Ok(Ok(outcome))) => Ok((run_id, outcome)),
            Ok(Ok(Err(code))) => Err(code),
            Ok(Err(_)) => Err("node_disconnected"),
            Err(_) => {
                // Expiring the HTTP caller does not attest that B stopped.
                // Keep the dispatch and output owner; explicit retry stays blocked.
                let mut inner = self.inner.lock().await;
                if let Some(run) = inner.runs.get_mut(&run_id)
                    && run.done.as_ref().is_some_and(|done| done.is_closed())
                {
                    run.done.take();
                }
                Err("node_run_timeout")
            }
        }
    }

    async fn try_dispatch(
        &self,
        tenant_id: Option<&str>,
        runtime: &str,
        cwd: &str,
        args: &[String],
        scope: &RunScope,
        only_node: Option<&str>,
    ) -> Result<Option<(String, oneshot::Receiver<Result<RunOutcome, &'static str>>)>, &'static str>
    {
        // A node the caller pinned must be this tenant's before anything is
        // selected, and an unpinned dispatch may only consider that tenant's own
        // nodes. Both answers are strict equality against the persisted ownership,
        // so a restart cannot widen either one.
        if let Some(node_id) = only_node {
            self.assert_node_owned_by_tenant(tenant_id, node_id).await?;
        }
        let ownership = self.node_ownership()?;
        let mut inner = self.inner.lock().await;
        let mut connected = false;
        let mut unsupported_bundle = false;
        let mut selected = None;
        // Unpinned dispatch never chooses the local node. It has no socket.
        // A remote node is only the target when this call pins it, or when
        // it is a connected remote that reported the CLI. B10 still owns
        // making a remote the default mission host.
        if let Some(only) = only_node {
            let Some(node) = inner.nodes.get(only) else {
                return Err("node_runtime_unavailable");
            };
            let Some(outbound) = node.outbound.clone() else {
                return Err("node_runtime_unavailable");
            };
            let Some(cli) = node.clis.iter().find(|cli| cli_is_runnable(cli, runtime)) else {
                return Err("node_cli_unreported");
            };
            if let Some(frozen) = scope.frozen_bundle.as_ref()
                && !node.run_bundle_versions.contains(&frozen.bundle.version)
            {
                return Err("bundle_version_unsupported");
            }
            selected = Some((only.to_owned(), node.generation, cli.path.clone(), outbound));
        }
        for (id, node) in &inner.nodes {
            if only_node.is_some() {
                break;
            }
            // An unpinned dispatch is this tenant's own pool, never every socket
            // this Host happens to hold.
            if !ownership.reaches(tenant_id, id) {
                continue;
            }
            let Some(outbound) = node.outbound.clone() else {
                continue;
            };
            connected = true;
            let Some(cli) = node.clis.iter().find(|cli| cli_is_runnable(cli, runtime)) else {
                continue;
            };
            if let Some(frozen) = scope.frozen_bundle.as_ref()
                && !node.run_bundle_versions.contains(&frozen.bundle.version)
            {
                unsupported_bundle = true;
                continue;
            }
            selected = Some((id.clone(), node.generation, cli.path.clone(), outbound));
            break;
        }
        let Some((node_id, generation, program, outbound)) = selected else {
            if unsupported_bundle {
                return Err("bundle_version_unsupported");
            }
            if connected {
                return Err("node_cli_unreported");
            }
            return Ok(None);
        };
        let run_uuid = uuid::Uuid::new_v4().simple();
        // The id shape carries who can own this run: a member's run is minted with
        // the member marker, so nothing later has to trust the assistant id in the
        // run credential to decide who may read the output.
        let run_id = match tenant_id {
            Some(_) => format!("{}{run_uuid}", RUN_ID_MEMBER_PREFIX),
            None => format!("{}{run_uuid}", RUN_ID_PREFIX),
        };
        let bundle = scope
            .frozen_bundle
            .as_ref()
            .map(|frozen| bundle_for_attempt(&frozen.bundle, &run_id, 1, runtime))
            .transpose()?;
        if let Some(bundle) = bundle.as_ref()
            && scope.member_id.as_deref() != Some(bundle.agent_id.as_str())
        {
            return Err("bundle_member_mismatch");
        }
        self.store
            .begin_dispatch(&run_id, 1, &node_id, runtime)
            .map_err(|_| "node_runtime_unavailable")?;
        if let (Some(bundle), Some(frozen)) = (bundle.as_ref(), scope.frozen_bundle.as_ref()) {
            let mut manifest = frozen.manifest.clone();
            manifest["dispatchScope"] =
                json!({"memberId":scope.member_id,"missionId":scope.mission_id});
            if self
                .store
                .freeze_run_bundle(
                    &run_id,
                    &node_id,
                    &bundle.agent_id,
                    runtime,
                    &launch_digest(runtime, cwd, args),
                    bundle,
                    &manifest,
                )
                .is_err()
            {
                let _ = self.store.interrupt(&run_id, 1);
                return Err("bundle_persistence_failed");
            }
        }
        let shim_token = match self.bind_shim(&run_id, 1, &node_id, scope) {
            Ok(token) => token,
            Err(code) => {
                let _ = self.store.interrupt(&run_id, 1);
                return Err(code);
            }
        };
        let start = ServerMessage::Start {
            run_id: run_id.clone(),
            attempt: 1,
            adapter_kind: runtime.to_owned(),
            program,
            args: args.to_vec(),
            cwd: cwd.to_owned(),
            env: Vec::new(),
            shim_token,
            bundle,
        }
        .to_json();
        if start.len() > MAX_FRAME {
            let _ = self.store.interrupt(&run_id, 1);
            return Err("bundle_transport_size");
        }
        let (tx, rx) = oneshot::channel();
        inner.runs.insert(
            run_id.clone(),
            Run {
                node_id: node_id.clone(),
                attempt: 1,
                done: Some(tx),
            },
        );
        drop(inner);
        if !outbound.send_text(start).await {
            self.abandon_unsent(&node_id, generation, &run_id, 1).await;
            return Err("node_disconnected");
        }
        Ok(Some((run_id, rx)))
    }

    async fn try_redispatch(
        &self,
        tenant_id: Option<&str>,
        run_id: &str,
        runtime: &str,
        cwd: &str,
        args: &[String],
        scope: &RunScope,
    ) -> Result<(String, oneshot::Receiver<Result<RunOutcome, &'static str>>), &'static str> {
        let frozen = self
            .store
            .run_bundle(run_id)
            .map_err(|_| "bundle_persistence_failed")?;
        let mut retry_scope = scope.clone();
        if let Some(frozen) = frozen.as_ref() {
            let saved = frozen
                .manifest
                .get("dispatchScope")
                .ok_or("bundle_scope_mismatch")?;
            let mission_id = match &saved["missionId"] {
                Value::Null => None,
                Value::String(value) if valid_scope_id(value, 200) => Some(value.clone()),
                _ => return Err("bundle_scope_mismatch"),
            };
            if saved["memberId"].as_str() != Some(frozen.member_id.as_str())
                || scope
                    .mission_id
                    .as_ref()
                    .is_some_and(|mission| Some(mission) != mission_id.as_ref())
            {
                return Err("bundle_scope_mismatch");
            }
            retry_scope = RunScope {
                member_id: Some(frozen.member_id.clone()),
                mission_id,
                frozen_bundle: None,
            };
            if frozen.launch_digest != launch_digest(runtime, cwd, args) {
                return Err("bundle_launch_mismatch");
            }
            if scope.frozen_bundle.is_some()
                || scope
                    .member_id
                    .as_ref()
                    .is_some_and(|member| member != &frozen.member_id)
            {
                return Err("bundle_member_mismatch");
            }
        }
        let opened = self
            .store
            .open_next_attempt(run_id)
            .map_err(|_| "node_run_not_found")?;
        let (attempt, node_id, stored_runtime) = match opened {
            NextAttempt::Opened {
                attempt,
                node_id,
                runtime,
            } => (attempt, node_id, runtime),
            NextAttempt::StillRunning { .. } => return Err("node_run_still_active"),
            NextAttempt::NotInterrupted => return Err("node_run_not_interrupted"),
            NextAttempt::Missing => return Err("node_run_not_found"),
        };
        if stored_runtime != runtime {
            let _ = self.store.interrupt(run_id, attempt);
            return Err("invalid_node_exec");
        }
        // The node is the one the original attempt recorded, so a retry cannot
        // move a run. It still has to be this tenant's node: a run recorded
        // before ownership existed must not become a member's way onto the
        // Owner's machine.
        if tenant_id.is_some()
            && let Err(code) = self.assert_node_owned_by_tenant(tenant_id, &node_id).await
        {
            let _ = self.store.interrupt(run_id, attempt);
            return Err(code);
        }
        let mut inner = self.inner.lock().await;
        let Some(node) = inner.nodes.get(&node_id) else {
            drop(inner);
            let _ = self.store.interrupt(run_id, attempt);
            return Err("node_runtime_unavailable");
        };
        if let Some(frozen) = frozen.as_ref()
            && (frozen.node_id != node_id
                || !node.run_bundle_versions.contains(&frozen.bundle.version))
        {
            let _ = self.store.interrupt(run_id, attempt);
            return Err("bundle_version_unsupported");
        }
        let generation = node.generation;
        let connected = node.outbound.is_some();
        let program = node
            .clis
            .iter()
            .find(|cli| cli_is_runnable(cli, runtime))
            .map(|cli| cli.path.clone());
        let outbound = node.outbound.clone();
        if !connected || outbound.is_none() {
            drop(inner);
            let _ = self.store.interrupt(run_id, attempt);
            return Err("node_runtime_unavailable");
        }
        let Some(program) = program else {
            drop(inner);
            let _ = self.store.interrupt(run_id, attempt);
            return Err("node_cli_unreported");
        };
        let Some(outbound) = outbound else {
            drop(inner);
            let _ = self.store.interrupt(run_id, attempt);
            return Err("node_runtime_unavailable");
        };
        let scope = match self.scope_for_attempt(run_id, &retry_scope) {
            Ok(scope) => scope,
            Err(code) => {
                let _ = self.store.interrupt(run_id, attempt);
                return Err(code);
            }
        };
        if let Some(frozen) = frozen.as_ref()
            && scope.member_id.as_deref() != Some(frozen.member_id.as_str())
        {
            let _ = self.store.interrupt(run_id, attempt);
            return Err("bundle_member_mismatch");
        }
        let bundle = match frozen
            .as_ref()
            .map(|frozen| bundle_for_attempt(&frozen.bundle, run_id, attempt, runtime))
            .transpose()
        {
            Ok(bundle) => bundle,
            Err(code) => {
                let _ = self.store.interrupt(run_id, attempt);
                return Err(code);
            }
        };
        let shim_token = match self.bind_shim(run_id, attempt, &node_id, &scope) {
            Ok(token) => token,
            Err(code) => {
                let _ = self.store.interrupt(run_id, attempt);
                return Err(code);
            }
        };
        let start = ServerMessage::Start {
            run_id: run_id.to_owned(),
            attempt,
            adapter_kind: runtime.to_owned(),
            program,
            args: args.to_vec(),
            cwd: cwd.to_owned(),
            env: Vec::new(),
            shim_token,
            bundle,
        }
        .to_json();
        if start.len() > MAX_FRAME {
            let _ = self.store.interrupt(run_id, attempt);
            return Err("bundle_transport_size");
        }
        let (tx, rx) = oneshot::channel();
        inner.runs.insert(
            run_id.to_owned(),
            Run {
                node_id: node_id.clone(),
                attempt,
                done: Some(tx),
            },
        );
        drop(inner);
        if !outbound.send_text(start).await {
            self.abandon_unsent(&node_id, generation, run_id, attempt)
                .await;
            return Err("node_disconnected");
        }
        Ok((run_id.to_owned(), rx))
    }

    /// The task's own pin decides the node, and that node still has to be this
    /// tenant's: a member cannot run another tenant's pinned task, and the
    /// Owner's tasks keep working on the Owner's machines.
    pub(crate) async fn dispatch_task_for_tenant(
        &self,
        tenant_id: Option<&str>,
        task_id: &str,
        runtime: &str,
        cwd: &str,
        args: &[String],
    ) -> Result<(String, RunOutcome), &'static str> {
        let host = match self
            .store
            .task_execution_host(task_id)
            .map_err(|_| "node_store_unavailable")?
        {
            TaskHost::Missing => return Err("task_not_found"),
            TaskHost::Unpinned => return Err("task_host_unpinned"),
            TaskHost::Pinned(host) => host,
        };
        self.dispatch_pinned(tenant_id, &host, runtime, cwd, args, &RunScope::default())
            .await
    }

    /// Run on the node named by a task pin. The local node uses
    /// `ManagedProcess::spawn` in this process. A remote node is used only
    /// when the task names it.
    async fn dispatch_pinned(
        &self,
        tenant_id: Option<&str>,
        node_id: &str,
        runtime: &str,
        cwd: &str,
        args: &[String],
        scope: &RunScope,
    ) -> Result<(String, RunOutcome), &'static str> {
        // Who owns the node decides before its role does, so a member learns the
        // same thing about a node it does not own as about one that is not here.
        self.assert_node_owned_by_tenant(tenant_id, node_id).await?;
        let role = self
            .store
            .node_role(node_id)
            .map_err(|_| "node_store_unavailable")?
            .ok_or("node_not_found")?;
        if role == "local" {
            if scope.frozen_bundle.is_some() {
                return Err("bundle_local_dispatch_unsupported");
            }
            return self.spawn_local(node_id, runtime, cwd, args).await;
        }
        let Some((run_id, rx)) = self
            .try_dispatch(tenant_id, runtime, cwd, args, scope, Some(node_id))
            .await?
        else {
            return Err("node_runtime_unavailable");
        };
        self.await_legacy_dispatch(run_id, rx, RUN_TIMEOUT).await
    }

    async fn spawn_local(
        &self,
        node_id: &str,
        runtime: &str,
        cwd: &str,
        args: &[String],
    ) -> Result<(String, RunOutcome), &'static str> {
        let program = discovered_local_program(runtime)?;
        if !std::path::Path::new(cwd).is_dir() {
            return Err("invalid_node_exec");
        }
        let run_id = format!("run_{}", uuid::Uuid::new_v4().simple());
        // A local run belongs to the Owner: the local node is the Owner's, so only
        // the Owner reaches this path and no run binding is needed.
        self.store
            .begin_dispatch(&run_id, 1, node_id, runtime)
            .map_err(|_| "node_runtime_unavailable")?;
        let outcome = match tokio::time::timeout(
            RUN_TIMEOUT,
            run_managed(&program, args, cwd, &run_id),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => {
                let _ = self.store.interrupt(&run_id, 1);
                return Err("node_run_timeout");
            }
        };
        let outcome = match outcome {
            Ok(outcome) => outcome,
            Err(code) => {
                let _ = self.store.interrupt(&run_id, 1);
                return Err(code);
            }
        };
        let mut seq = 0u64;
        if !outcome.stdout.is_empty() {
            seq += 1;
            if self
                .store
                .append_output(&run_id, 1, seq, "stdout", &outcome.stdout, MAX_OUTPUT)
                .is_err()
            {
                let _ = self.store.interrupt(&run_id, 1);
                return Err("node_store_unavailable");
            }
        }
        if !outcome.stderr.is_empty() {
            seq += 1;
            if self
                .store
                .append_output(&run_id, 1, seq, "stderr", &outcome.stderr, MAX_OUTPUT)
                .is_err()
            {
                let _ = self.store.interrupt(&run_id, 1);
                return Err("node_store_unavailable");
            }
        }
        seq += 1;
        if self
            .store
            .finish(&run_id, 1, seq, outcome.exit_code)
            .is_err()
        {
            let _ = self.store.interrupt(&run_id, 1);
            return Err("node_store_unavailable");
        }
        Ok((run_id, outcome))
    }

    fn scope_for_attempt(
        &self,
        run_id: &str,
        requested: &RunScope,
    ) -> Result<RunScope, &'static str> {
        if requested.mission_id.is_some() || requested.member_id.is_some() {
            return Ok(requested.clone());
        }
        match self
            .store
            .latest_run_scope(run_id)
            .map_err(|_| "node_store_unavailable")?
        {
            Some((member_id, mission_id)) => Ok(RunScope {
                member_id,
                mission_id,
                frozen_bundle: None,
            }),
            None => Ok(requested.clone()),
        }
    }

    fn bind_shim(
        &self,
        run_id: &str,
        attempt: u32,
        node_id: &str,
        scope: &RunScope,
    ) -> Result<String, &'static str> {
        let token = random_hex(32);
        let digest = digest_hex_kind(RUN_KIND, &token);
        self.store
            .issue_run_credential(
                &digest,
                run_id,
                attempt,
                node_id,
                scope.member_id.as_deref(),
                scope.mission_id.as_deref(),
            )
            .map_err(|_| "node_runtime_unavailable")?;
        Ok(token)
    }

    async fn abandon_unsent(&self, node_id: &str, generation: u64, run_id: &str, attempt: u32) {
        // Sender::send returned Err with the unqueued Start value. Bind this
        // positive unsent result to its original socket and exact dispatch.
        let mut inner = self.inner.lock().await;
        if !inner
            .nodes
            .get(node_id)
            .is_some_and(|node| node.generation == generation)
            || !inner
                .runs
                .get(run_id)
                .is_some_and(|run| run.node_id == node_id && run.attempt == attempt)
        {
            return;
        }
        if self
            .store
            .interrupt_unspawned(run_id, attempt)
            .unwrap_or(false)
        {
            inner.runs.remove(run_id);
        }
    }

    async fn apply_output(
        &self,
        node_id: &str,
        generation: u64,
        run_id: &str,
        stream: OutputStream,
        seq: u64,
        data: &str,
    ) {
        let (attempt, outbound, wrote) = {
            // The socket generation, dispatch owner and DB write share this
            // lock. A reconnect cannot slip between admission and persistence.
            let inner = self.inner.lock().await;
            let Some(node) = inner
                .nodes
                .get(node_id)
                .filter(|node| node.generation == generation && node.outbound.is_some())
            else {
                return;
            };
            let Some(run) = inner.runs.get(run_id).filter(|run| run.node_id == node_id) else {
                return;
            };
            let attempt = run.attempt;
            let outbound = node.outbound.clone();
            let stream_name = match stream {
                OutputStream::Stdout => "stdout",
                OutputStream::Stderr => "stderr",
            };
            let wrote = match STANDARD.decode(data) {
                Ok(bytes) => self
                    .store
                    .append_output(run_id, attempt, seq, stream_name, &bytes, MAX_OUTPUT)
                    .map_err(|_| "node_store_unavailable"),
                Err(_) => Err("invalid_output"),
            };
            (attempt, outbound, wrote)
        };
        match wrote {
            Ok(OutputWrite::Stored | OutputWrite::Duplicate) => {
                if let Some(outbound) = outbound {
                    outbound.try_ack(run_id, seq);
                }
            }
            Ok(OutputWrite::Gap) => {
                self.fail_run(node_id, generation, run_id, attempt, "sequence_gap")
                    .await
            }
            Ok(OutputWrite::TooLarge) => {
                self.fail_run(node_id, generation, run_id, attempt, "output_too_large")
                    .await
            }
            Ok(OutputWrite::Missing) => {}
            Err(code) => {
                self.fail_run(node_id, generation, run_id, attempt, code)
                    .await
            }
        }
    }

    async fn apply_exit(&self, node_id: &str, generation: u64, run_id: &str, seq: u64, code: i32) {
        let (attempt, outbound, wrote) = {
            let mut inner = self.inner.lock().await;
            let Some(node) = inner
                .nodes
                .get(node_id)
                .filter(|node| node.generation == generation && node.outbound.is_some())
            else {
                return;
            };
            let outbound = node.outbound.clone();
            let Some(run) = inner.runs.get(run_id).filter(|run| run.node_id == node_id) else {
                return;
            };
            let attempt = run.attempt;
            let wrote = self.store.finish(run_id, attempt, seq, code);
            if matches!(&wrote, Ok(OutputWrite::Stored)) {
                // Persistence, exact-attempt snapshot and waiter retirement stay
                // under the same owner lock. No unbound lookup after unlocking.
                self.complete_waiter_locked(&mut inner, run_id, node_id, attempt);
            }
            (attempt, outbound, wrote)
        };
        match wrote {
            Ok(OutputWrite::Stored | OutputWrite::Duplicate) => {
                if let Some(outbound) = outbound {
                    outbound.try_ack(run_id, seq);
                }
            }
            Ok(OutputWrite::Gap) => {
                self.fail_run(node_id, generation, run_id, attempt, "sequence_gap")
                    .await
            }
            Ok(OutputWrite::Missing | OutputWrite::TooLarge) | Err(_) => {}
        }
    }

    fn complete_waiter_locked(&self, inner: &mut Inner, run_id: &str, node_id: &str, attempt: u32) {
        if !inner
            .runs
            .get(run_id)
            .is_some_and(|run| run.node_id == node_id && run.attempt == attempt)
        {
            return;
        }
        let outcome = self
            .store
            .output_for_attempt(run_id, attempt, 1)
            .ok()
            .flatten();
        let done = inner
            .runs
            .remove(run_id)
            .and_then(|mut run| run.done.take());
        let Some(done) = done else {
            return;
        };
        let Some((dispatch, frames)) = outcome
            .filter(|(dispatch, _)| dispatch.node_id == node_id && dispatch.status == "exited")
        else {
            let _ = done.send(Err("node_run_not_found"));
            return;
        };
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        for frame in frames {
            match frame.stream.as_str() {
                "stdout" => stdout.extend_from_slice(&frame.data),
                "stderr" => stderr.extend_from_slice(&frame.data),
                _ => {}
            }
        }
        let _ = done.send(Ok(RunOutcome {
            exit_code: dispatch.exit_code.unwrap_or(1),
            stdout,
            stderr,
        }));
    }

    async fn fail_run(
        &self,
        node_id: &str,
        generation: u64,
        run_id: &str,
        attempt: u32,
        code: &'static str,
    ) {
        let mut inner = self.inner.lock().await;
        if !inner
            .nodes
            .get(node_id)
            .is_some_and(|node| node.generation == generation && node.outbound.is_some())
        {
            return;
        }
        if let Some(run) = inner.runs.get_mut(run_id)
            && run.node_id == node_id
            && run.attempt == attempt
            && let Some(done) = run.done.take()
        {
            let _ = done.send(Err(code));
        }
        // Keep ownership and dispatch status: invalid/lost output is not proof
        // of process-tree termination and must not enable another attempt.
    }

    async fn note_rejection(
        &self,
        node_id: &str,
        generation: u64,
        run_id: &str,
        attempt: u32,
        code: &'static str,
    ) {
        let mut inner = self.inner.lock().await;
        if !inner
            .nodes
            .get(node_id)
            .is_some_and(|node| node.generation == generation && node.outbound.is_some())
            || !inner
                .runs
                .get(run_id)
                .is_some_and(|run| run.node_id == node_id && run.attempt == attempt)
        {
            return;
        }
        if rejection_proves_no_process(code) {
            // Contradictory output/cursor leaves the live owner and waiter intact.
            if self
                .store
                .interrupt_unspawned(run_id, attempt)
                .unwrap_or(false)
                && let Some(mut run) = inner.runs.remove(run_id)
                && let Some(done) = run.done.take()
            {
                let _ = done.send(Err(code));
            }
            return;
        }
        // A conflicting duplicate Start cannot steal the original caller.
        if matches!(
            code,
            "legacy_start_conflict" | "legacy_start_pending" | "legacy_attempt_conflict"
        ) {
            return;
        }
        if let Some(run) = inner.runs.get_mut(run_id)
            && let Some(done) = run.done.take()
        {
            let _ = done.send(Err(code));
        }
        // Generic old-peer errors and unknown outcomes never permit another spawn.
    }

    /// Admit one control operation against one node.
    ///
    /// `tenant_id == None` is the Owner's own tenant; `Some(member)` is exactly
    /// one member's tenant. `Ok(())` means the node is live (paired, not revoked)
    /// and its owner is exactly that tenant, so the Owner reaches its own nodes
    /// and never a member's. Every other outcome, including a node another tenant
    /// owns, a member-paired node whose binding is gone, and a node this Host
    /// never paired, is `Err("node_not_found")`: a wrong guess is never an
    /// existence oracle. An ownership side table this Host cannot read is
    /// `Err("node_tenant_unavailable")` rather than a pass.
    pub async fn assert_node_owned_by_tenant(
        &self,
        tenant_id: Option<&str>,
        node_id: &str,
    ) -> Result<(), &'static str> {
        if node_id.is_empty() || node_id.len() > 80 {
            return Err("node_not_found");
        }
        // Ownership first: no tenant is told anything about a node it does not
        // own, not even whether this Host has one by that id.
        let ownership = self.node_ownership()?;
        let owner = ownership.owner(node_id)?;
        if owner.as_deref() != tenant_id {
            return Err("node_not_found");
        }
        match self.store.active_node_role(node_id) {
            Ok(Some(_)) => {}
            Ok(None) => return Err("node_not_found"),
            Err(_) => return Err("node_store_unavailable"),
        }
        if self.inner.lock().await.revoked.contains(node_id) {
            return Err("node_not_found");
        }
        Ok(())
    }

    /// Admit one run: every tenant, the Owner included, reads and retries only
    /// the runs its own tenant started. Every other answer is the same
    /// `node_run_not_found` that a run this Host never dispatched gets.
    pub fn assert_run_owned_by_tenant(
        &self,
        tenant_id: Option<&str>,
        run_id: &str,
    ) -> Result<(), &'static str> {
        match self.run_owner_tenant(run_id) {
            Ok(owner) if tenant_reaches(tenant_id, owner.as_deref()) => Ok(()),
            // A run whose owner cannot be named answers exactly like a run this
            // Host never dispatched; only a broken store or side table says 503.
            Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => Err(code),
            _ => Err("node_run_not_found"),
        }
    }

    /// The node list as one tenant sees it: exactly the nodes that tenant owns.
    /// The Owner's view is the Owner's own nodes, so a node a member paired is not
    /// in it, and a member-paired node whose binding is gone is in nobody's.
    pub async fn list_nodes_for_tenant(
        &self,
        tenant_id: Option<&str>,
    ) -> Result<Value, &'static str> {
        let ownership = self.node_ownership()?;
        if ownership.bindings.is_none() && tenant_id.is_some() {
            // A member's answer can only come from the side table, so an
            // unreadable one is a refusal rather than "you own nothing".
            return Err("node_tenant_unavailable");
        }
        let rows: Vec<Value> = self
            .node_views()
            .await?
            .into_iter()
            .filter(|(node_id, _)| ownership.reaches(tenant_id, node_id))
            .map(|(node_id, mut view)| {
                // Additive ownership fact, and the same value the admission just
                // compared: `null` is the Owner's own node.
                if let Ok(owner) = ownership.owner(&node_id) {
                    view["ownerTenantId"] = json!(owner);
                }
                view
            })
            .collect();
        Ok(json!({ "nodes": rows }))
    }

    /// One node, in the same shape [`Self::list_nodes_for_tenant`] returns. A node
    /// another tenant owns answers `node_not_found`, exactly like an id this Host
    /// never paired.
    #[cfg(test)]
    pub async fn get_node_for_tenant(
        &self,
        tenant_id: Option<&str>,
        node_id: &str,
    ) -> Result<Value, &'static str> {
        if node_id.is_empty() || node_id.len() > 80 {
            return Err("node_not_found");
        }
        let ownership = self.node_ownership()?;
        let owner = ownership.owner(node_id)?;
        if owner.as_deref() != tenant_id {
            return Err("node_not_found");
        }
        let Some((_, mut view)) = self
            .node_views()
            .await?
            .into_iter()
            .find(|(id, _)| id == node_id)
        else {
            return Err("node_not_found");
        };
        view["ownerTenantId"] = json!(owner);
        Ok(view)
    }

    /// Every registered node in the JSON shape the list and the single-node
    /// answer share, with its live capability view.
    async fn node_views(&self) -> Result<Vec<(String, Value)>, &'static str> {
        let nodes = self
            .store
            .list_nodes()
            .map_err(|_| "node_store_unavailable")?;
        let live = {
            let inner = self.inner.lock().await;
            inner
                .nodes
                .iter()
                .filter_map(|(id, node)| {
                    node.outbound.as_ref()?;
                    let kinds = node
                        .clis
                        .iter()
                        .filter(|cli| cli_is_runnable(cli, &cli.adapter_kind))
                        .map(|cli| cli.adapter_kind.clone())
                        .collect::<HashSet<_>>();
                    let computer = node.computer_versions.contains(&COMPUTER_VERSION);
                    Some((id.clone(), (kinds, computer)))
                })
                .collect::<HashMap<_, _>>()
        };
        Ok(nodes
            .into_iter()
            .map(|node| {
                let live_kinds = live.get(&node.node_id);
                let node_id = node.node_id.clone();
                let advertised = computer_is_advertised(
                    node.status == "online",
                    node.revoked_at.is_some(),
                    live_kinds.is_some_and(|(_, computer)| *computer),
                );
                let view = json!({                    "nodeId": node.node_id,
                    "displayName": node.display_name,
                    "role": node.role,
                    "revocable": node.revocable,
                    "status": node.status,
                    "os": node.os,
                    "arch": node.arch,
                    "pairedAt": node.paired_at,
                    "revokedAt": node.revoked_at,
                    "lastHeartbeat": node.last_heartbeat,
                    "activeRunCount": node.active_runs.len(),
                    "activeRuns": node.active_runs.iter().map(run_json).collect::<Vec<_>>(),
                    "recentRuns": node.recent_runs.iter().map(run_json).collect::<Vec<_>>(),
                    "clis": node.clis.iter().map(|cli| {
                        let live = live_kinds.is_some_and(|(kinds, _)| kinds.contains(&cli.adapter_kind));
                        json!({
                            "adapterKind": cli.adapter_kind,
                            "path": cli.path,
                            "version": cli.version,
                            "pathPresent": cli.path_present,
                            "reportedAt": cli.reported_at,
                            "availability": cli_availability(node.status == "online", cli.path_present, live),
                        })
                    }).collect::<Vec<_>>(),
                    // Additive: whether this node currently advertises the
                    // computer transport. A node without a desktop reports
                    // false and is never offered as a screen target.
                    "computer": {
                        "advertised": advertised,
                        "version": COMPUTER_VERSION,
                    },
                });
                (node_id, view)
            })
            .collect())
    }

    /// One run's output as its own tenant sees it. Another tenant's run reads as
    /// `node_run_not_found`, whether the id exists or not.
    pub fn output_from_for_tenant(
        &self,
        tenant_id: Option<&str>,
        run_id: &str,
        from_seq: u64,
    ) -> Result<Value, &'static str> {
        self.assert_run_owned_by_tenant(tenant_id, run_id)?;
        let Some((dispatch, mut frames)) = self
            .store
            .output_from(run_id, from_seq)
            .map_err(|_| "node_store_unavailable")?
        else {
            return Err("node_run_not_found");
        };
        let truncated = frames.len() > OUTPUT_PAGE;
        if truncated {
            frames.truncate(OUTPUT_PAGE);
        }
        let next_from = frames.last().map(|frame| frame.seq.saturating_add(1));
        Ok(json!({
            "runId": dispatch.run_id,
            "attempt": dispatch.attempt,
            "nodeId": dispatch.node_id,
            "runtime": dispatch.runtime,
            "status": dispatch.status,
            "ackedSeq": dispatch.acked_seq,
            "exitCode": dispatch.exit_code,
            "frames": frames.iter().map(|frame| json!({
                "seq": frame.seq,
                "stream": frame.stream,
                "data": STANDARD.encode(&frame.data),
            })).collect::<Vec<_>>(),
            "truncated": truncated,
            "nextFrom": next_from,
        }))
    }

    /// The Owner's zero-argument entry point for every Owner path and test that
    /// names no tenant. Production handlers pass their session's tenant instead,
    /// so this stays as the default an owner-only caller can rely on.
    #[allow(dead_code)]
    async fn revoke(&self, node_id: &str) -> Result<Value, &'static str> {
        self.revoke_node_for_tenant(None, node_id).await
    }

    /// Revoke one node as its own tenant would. Another tenant's node answers
    /// `node_not_found` and stays paired and usable, so guessing an id can never
    /// take a machine away from the member that paired it.
    pub async fn revoke_node_for_tenant(
        &self,
        tenant_id: Option<&str>,
        node_id: &str,
    ) -> Result<Value, &'static str> {
        if node_id.is_empty() || node_id.len() > 80 {
            return Err("node_not_found");
        }
        // Ownership decides before the store does anything, including for a node
        // that is already revoked, so no tenant can revoke another tenant's node
        // by guessing its id - the Owner included.
        if !self.node_ownership()?.reaches(tenant_id, node_id) {
            return Err("node_not_found");
        }
        let result = self
            .store
            .revoke(node_id)
            .map_err(|_| "node_store_unavailable")?;
        let revoked_at = match result {
            RevokeResult::Local => return Err("node_not_revocable"),
            RevokeResult::Missing => return Err("node_not_found"),
            RevokeResult::Revoked { revoked_at } | RevokeResult::Already { revoked_at } => {
                revoked_at
            }
        };
        // Every device-share grant on this node dies with it, in the same durable
        // ledger the ownership binding lives in. Idempotent, so the retryable tenant
        // cascade keeps working, and a failed publish never reopens access: the node
        // itself is already revoked and every share gate re-reads the pairing state.
        let _ = self.revoke_shares_for_node(node_id, share::now_ms(), tenant_id);
        let running = self.store.running_for_node(node_id);
        let mut interrupt_failed = running.is_err();
        for run in running.unwrap_or_default() {
            interrupt_failed |= self.store.interrupt(&run.run_id, run.attempt).is_err();
        }
        let mut inner = self.inner.lock().await;
        inner.revoked.insert(node_id.to_owned());
        let generation = inner.nodes.get(node_id).map(|node| node.generation);
        if let Some(node) = inner.nodes.get_mut(node_id) {
            if let Some(outbound) = &node.outbound {
                outbound.try_text(
                    ServerMessage::Error {
                        code: "token_revoked".into(),
                    }
                    .to_json(),
                );
            }
            if let Some(cancel) = node.cancel.take() {
                let _ = cancel.send(());
            }
            node.outbound = None;
            node.generation = node.generation.saturating_add(1);
        }
        fail_node_waiters(&mut inner, node_id);
        computer::fail_computer_waiters(&mut inner, node_id);
        drop(inner);
        if let Some(generation) = generation {
            self.report_session(node_id, generation, false);
            if let Some(pipes) = self.pipes.get() {
                pipes.node_disconnected(node_id, generation).await;
            }
            workspace_rpc::node_disconnected(self, node_id, generation).await;
        }
        if interrupt_failed {
            return Err("node_store_unavailable");
        }
        Ok(json!({
            "nodeId": node_id,
            "revokedAt": revoked_at,
            "status": "offline",
        }))
    }

    /// Snapshot every durable binding for this tenant, including revoked/offline
    /// nodes. No ownership entry is ever removed by revocation.
    fn nodes_for_tenant_revocation(&self, user_id: &str) -> Result<Vec<String>, &'static str> {
        let tenant = if user_id == crate::auth::CLOUD_OWNER_ID {
            None
        } else {
            Some(member_tenant(user_id)?)
        };
        let nodes = self
            .store
            .list_nodes()
            .map_err(|_| "node_store_unavailable")?;
        if nodes.iter().all(|node| node.role == "local") {
            return Ok(Vec::new());
        }
        let ledger = self.tenants()?;
        if ledger.poisoned {
            return Err("node_tenant_unavailable");
        }
        let path = ledger.path.as_ref().ok_or("node_tenant_unavailable")?;
        let file = read_tenant_ledger(path)
            .map_err(|_| "node_tenant_unavailable")?
            .ok_or("node_tenant_unavailable")?;
        Ok(nodes
            .into_iter()
            .filter_map(|node| {
                if node.role == "local" {
                    return None;
                }
                let binding = file.nodes.get(&node.node_id);
                let owned = match tenant.as_deref() {
                    Some(tenant) => binding
                        .is_some_and(|binding| binding.owner_tenant_id.as_deref() == Some(tenant)),
                    None => {
                        !is_member_node_id(&node.node_id)
                            && binding.is_none_or(|binding| binding.owner_tenant_id.is_none())
                    }
                };
                owned.then_some(node.node_id)
            })
            .collect())
    }

    async fn handle(self: Arc<Self>, socket: WebSocket, peer: IpAddr) {
        self.handle_with_liveness(socket, peer, SOCKET_LIVENESS_TIMEOUT)
            .await;
    }

    // The production bound is fixed; tests pass a short per-socket timeout,
    // without a process-global environment knob or a second presence system.
    async fn handle_with_liveness(
        self: Arc<Self>,
        socket: WebSocket,
        peer: IpAddr,
        liveness_timeout: Duration,
    ) {
        let (mut sink, mut stream) = socket.split();
        let acks = Arc::new(StdMutex::new(HashMap::new()));
        let (tx, mut incoming) = mpsc::channel(OUTBOUND_QUEUE);
        let (urgent_tx, mut urgent_incoming) = mpsc::channel(16);
        let writer_acks = Arc::clone(&acks);
        // The writer owns the only sink, so its termination is a socket fact the reader has to see:
        // a sink that died first must not keep the session open behind a read that never returns.
        let (writer_exit_tx, mut writer_exit_rx) = oneshot::channel();
        let mut writer = tokio::spawn(async move {
            loop {
                let Some(item) = receive_outbound(&mut urgent_incoming, &mut incoming).await else {
                    break;
                };
                if flush_acks(&mut sink, &writer_acks).await.is_err() {
                    break;
                }
                let message = match item {
                    Outbound::Text(text) => Message::Text(text.into()),
                    Outbound::Pong(data) => Message::Pong(data.into()),
                    Outbound::FlushAcks => continue,
                };
                if sink.send(message).await.is_err() {
                    break;
                }
            }
            let _ = tokio::time::timeout(Duration::from_secs(1), sink.close()).await;
            let _ = writer_exit_tx.send(());
        });
        let outbound = Outbox {
            tx: tx.clone(),
            urgent: Some(urgent_tx.clone()),
            acks,
        };
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let mut stored_cancel = Some(cancel_tx);
        let mut attached: Option<(String, u64)> = None;
        let deadline = Instant::now() + HELLO_DEADLINE;
        let mut welcomed = false;
        let mut live_deadline = tokio::time::Instant::now() + liveness_timeout;
        loop {
            let frame = if welcomed {
                // timeout_at may poll an immediately ready stream before its
                // timer. Ignored binary traffic must not starve the deadline.
                if tokio::time::Instant::now() >= live_deadline {
                    break;
                }
                tokio::select! {
                    _ = &mut cancel_rx => break,
                    // Nothing can be sent on this socket any more, so the session it opened is
                    // closed now rather than at the peer's next read.
                    _ = &mut writer_exit_rx => break,
                    frame = next_live_frame(&mut stream, live_deadline) => match frame {
                        Ok(frame) => frame,
                        Err(_) => break,
                    },
                }
            } else {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    outbound.try_text(
                        ServerMessage::Error {
                            code: "hello_timeout".into(),
                        }
                        .to_json(),
                    );
                    break;
                }
                tokio::select! {
                    _ = &mut cancel_rx => break,
                    frame = tokio::time::timeout(remaining, stream.next()) => match frame {
                        Ok(frame) => frame,
                        Err(_) => {
                            outbound.try_text(
                                ServerMessage::Error {
                                    code: "hello_timeout".into(),
                                }
                                .to_json(),
                            );
                            break;
                        }
                    },
                }
            };
            let Some(frame) = frame else { break };
            let Ok(frame) = frame else { break };
            match frame {
                Message::Ping(data) => {
                    live_deadline = tokio::time::Instant::now() + liveness_timeout;
                    outbound.try_pong(data.to_vec());
                }
                Message::Pong(_) => {
                    live_deadline = tokio::time::Instant::now() + liveness_timeout;
                }
                Message::Close(_) => break,
                Message::Text(text) => {
                    if text.len() > MAX_FRAME {
                        break;
                    }
                    let message = match serde_json::from_str::<ClientMessage>(text.as_str()) {
                        Ok(message) => message,
                        Err(_) => {
                            outbound.try_text(
                                ServerMessage::Error {
                                    code: "invalid_frame".into(),
                                }
                                .to_json(),
                            );
                            break;
                        }
                    };
                    // Invalid JSON never extends the deadline. A well-formed
                    // protocol frame is liveness, not proof a command completed.
                    live_deadline = tokio::time::Instant::now() + liveness_timeout;
                    match message {
                        ClientMessage::Pair { pairing_code } => {
                            if welcomed {
                                break;
                            }
                            match self.redeem(&pairing_code, peer).await {
                                Ok(issued) => {
                                    outbound.try_text(
                                        ServerMessage::Paired {
                                            node_id: issued.node_id,
                                            token: issued.token,
                                        }
                                        .to_json(),
                                    );
                                }
                                Err(code) => {
                                    outbound.try_text(
                                        ServerMessage::Error { code: code.into() }.to_json(),
                                    );
                                    break;
                                }
                            }
                        }
                        ClientMessage::Hello {
                            node_id,
                            token,
                            os,
                            arch,
                            clis,
                            runs,
                            hostname,
                            run_bundle_versions,
                            process_pipe_versions,
                            workspace_rpc_versions,
                            computer_versions,
                        } => {
                            if run_bundle_versions.len() > 8
                                || process_pipe_versions.len() > 8
                                || workspace_rpc_versions.len() > 8
                                || computer_versions.len() > 8
                                || runs.len() > 32
                                || runs.iter().any(|run| {
                                    run.run_id.len() > 80
                                        || run.run_id.is_empty()
                                        || run.attempt == 0
                                })
                            {
                                outbound.try_text(
                                    ServerMessage::Error {
                                        code: "invalid_hello".into(),
                                    }
                                    .to_json(),
                                );
                                break;
                            }
                            if welcomed {
                                break;
                            }
                            let Some(cancel_tx) = stored_cancel.take() else {
                                break;
                            };
                            match self.authorize(&node_id, &token).await {
                                Err(code) => {
                                    outbound.try_text(
                                        ServerMessage::Error { code: code.into() }.to_json(),
                                    );
                                    break;
                                }
                                Ok(()) => {
                                    match self
                                        .attach(
                                            &node_id,
                                            outbound.clone(),
                                            cancel_tx,
                                            &os,
                                            &arch,
                                            clis,
                                        )
                                        .await
                                    {
                                        Ok(generation) => {
                                            self.set_run_bundle_versions(
                                                &node_id,
                                                generation,
                                                run_bundle_versions,
                                            )
                                            .await;
                                            self.set_process_versions(
                                                &node_id,
                                                generation,
                                                process_pipe_versions,
                                                workspace_rpc_versions,
                                            )
                                            .await;
                                            self.set_computer_versions(
                                                &node_id,
                                                generation,
                                                computer_versions,
                                            )
                                            .await;
                                            let _ = self
                                                .store
                                                .adopt_reported_hostname(&node_id, &hostname);
                                            attached = Some((node_id.clone(), generation));
                                            let resumes =
                                                self.reconcile(&node_id, generation, &runs).await;
                                            welcomed = true;
                                            live_deadline =
                                                tokio::time::Instant::now() + liveness_timeout;
                                            if !outbound
                                                .send_text(
                                                    ServerMessage::Welcome {
                                                        node_id: node_id.clone(),
                                                    }
                                                    .to_json(),
                                                )
                                                .await
                                            {
                                                break;
                                            }
                                            let connected_hub = Arc::clone(&self);
                                            let connected_node = node_id.clone();
                                            tokio::spawn(async move {
                                                if !connected_hub
                                                    .current_connection(&connected_node, generation)
                                                    .await
                                                {
                                                    return;
                                                }
                                                if let Some(pipes) = connected_hub.pipes.get() {
                                                    pipes
                                                        .node_connected(
                                                            &connected_node,
                                                            &generation,
                                                        )
                                                        .await;
                                                }
                                                workspace_rpc::node_connected(
                                                    connected_hub,
                                                    connected_node,
                                                    generation,
                                                )
                                                .await;
                                            });
                                            for resume in resumes {
                                                if !outbound.send_text(resume.to_json()).await {
                                                    break;
                                                }
                                            }
                                        }
                                        Err(code) => {
                                            outbound.try_text(
                                                ServerMessage::Error { code: code.into() }
                                                    .to_json(),
                                            );
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        ClientMessage::ProcessPipeOutput { output } => {
                            if let Some((node_id, generation)) = &attached
                                && self.current_connection(node_id, *generation).await
                                && let Some(pipes) = self.pipes.get()
                            {
                                pipes.on_output(node_id, *generation, output).await;
                            }
                        }
                        ClientMessage::ProcessPipeControl { control } => {
                            if let Some((node_id, generation)) = &attached
                                && self.current_connection(node_id, *generation).await
                                && let Some(pipes) = self.pipes.get()
                            {
                                pipes.on_reply(node_id, *generation, control).await;
                            }
                        }
                        ClientMessage::WorkspaceRpcEvent { event } => {
                            if let Some((node_id, generation)) = &attached
                                && self.current_connection(node_id, *generation).await
                            {
                                workspace_rpc::handle_event(
                                    Arc::clone(&self),
                                    node_id,
                                    *generation,
                                    event,
                                )
                                .await;
                            }
                        }
                        ClientMessage::WorkspaceRpcRejected { rejection } => {
                            if let Some((node_id, generation)) = &attached
                                && self.current_connection(node_id, *generation).await
                            {
                                workspace_rpc::handle_rejection(
                                    Arc::clone(&self),
                                    node_id,
                                    *generation,
                                    rejection,
                                )
                                .await;
                            }
                        }
                        ClientMessage::ComputerReply { reply } => {
                            // The waiter itself re-checks the node id and the
                            // connection generation; a reply from a replaced
                            // socket is discarded, never delivered.
                            if let Some((node_id, generation)) = &attached {
                                self.handle_computer_reply(node_id, *generation, reply)
                                    .await;
                            }
                        }
                        ClientMessage::ComputerFrameChunk { chunk } => {
                            if let Some((node_id, generation)) = &attached {
                                self.handle_computer_chunk(node_id, *generation, chunk)
                                    .await;
                            }
                        }
                        ClientMessage::BuiltinCall { call } => {
                            if let Some((node_id, generation)) = &attached {
                                self.handle_builtin_call(node_id, *generation, call).await;
                            }
                        }
                        ClientMessage::Heartbeat { .. } => {
                            if let Some((node_id, generation)) = &attached {
                                self.heartbeat(node_id, *generation).await;
                                outbound.try_text(ServerMessage::HeartbeatAck.to_json());
                            }
                        }
                        ClientMessage::Output {
                            run_id,
                            stream,
                            seq,
                            data,
                        } => {
                            if let Some((node_id, generation)) = &attached {
                                self.apply_output(
                                    node_id,
                                    *generation,
                                    &run_id,
                                    stream,
                                    seq,
                                    &data,
                                )
                                .await;
                            }
                        }
                        ClientMessage::Exit {
                            run_id,
                            seq,
                            exit_code,
                        } => {
                            if let Some((node_id, generation)) = &attached {
                                self.apply_exit(node_id, *generation, &run_id, seq, exit_code)
                                    .await;
                            }
                        }
                        message @ ClientMessage::FsResult { .. } => {
                            let ClientMessage::FsResult { request_id, .. } = &message else {
                                continue;
                            };
                            let request_id = request_id.clone();
                            let Some((node_id, generation)) = &attached else {
                                continue;
                            };
                            let mut inner = self.inner.lock().await;
                            let current = inner.nodes.get(node_id).is_some_and(|node| {
                                node.generation == *generation && node.outbound.is_some()
                            });
                            let expected = inner.fs_waiters.get(&request_id).is_some_and(|wait| {
                                wait.node_id == *node_id && wait.generation == *generation
                            });
                            if current
                                && expected
                                && let Some(wait) = inner.fs_waiters.remove(&request_id)
                            {
                                let _ = wait.done.send(message);
                            }
                        }
                        ClientMessage::AlreadyRunning { .. } => {}
                        ClientMessage::Rejected {
                            run_id,
                            attempt,
                            code,
                        } => {
                            if let Some((node_id, generation)) = &attached {
                                let failure = node_rejection_code(&code);
                                self.note_rejection(
                                    node_id,
                                    *generation,
                                    &run_id,
                                    attempt,
                                    failure,
                                )
                                .await;
                            }
                        }
                    }
                }
                Message::Binary(_) => {}
            }
        }
        if let Some((node_id, generation)) = attached {
            self.detach(&node_id, generation).await;
        }
        drop(outbound);
        drop(stored_cancel);
        drop(tx);
        drop(urgent_tx);
        match tokio::time::timeout(Duration::from_secs(2), &mut writer).await {
            Ok(Ok(())) => {}
            // A panicked or cancelled writer is reported by its termination alone: what it carried
            // is not repeated in a log.
            Ok(Err(_)) => eprintln!("node writer terminated abnormally"),
            Err(_) => {
                // An unresponsive peer cannot keep a detached writer alive forever.
                // No successful delivery or process completion is inferred here.
                writer.abort();
                let _ = writer.await;
            }
        }
    }
}

async fn flush_acks(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    acks: &StdMutex<HashMap<String, u64>>,
) -> Result<(), ()> {
    let pending: Vec<(String, u64)> = {
        let mut acks = acks.lock().map_err(|_| ())?;
        acks.drain().collect()
    };
    for (run_id, seq) in pending {
        let text = ServerMessage::Ack { run_id, seq }.to_json();
        sink.send(Message::Text(text.into()))
            .await
            .map_err(|_| ())?;
    }
    Ok(())
}

fn run_json(run: &DispatchRecord) -> Value {
    json!({
        "runId": run.run_id,
        "attempt": run.attempt,
        "runtime": run.runtime,
        "status": run.status,
        "ackedSeq": run.acked_seq,
        "exitCode": run.exit_code,
        "startedAt": run.started_at,
    })
}

fn fail_node_waiters(inner: &mut Inner, node_id: &str) {
    let ids: Vec<String> = inner
        .runs
        .iter()
        .filter(|(_, run)| run.node_id == node_id && run.done.is_some())
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        if let Some(run) = inner.runs.get_mut(&id)
            && let Some(done) = run.done.take()
        {
            let _ = done.send(Err("node_disconnected"));
        }
    }
    let fs_ids: Vec<String> = inner
        .fs_waiters
        .iter()
        .filter(|(_, wait)| wait.node_id == node_id)
        .map(|(id, _)| id.clone())
        .collect();
    for id in fs_ids {
        inner.fs_waiters.remove(&id);
    }
}

fn keyed_digest(kind: &[u8], token: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(kind);
    hash.update(token.as_bytes());
    hash.finalize().into()
}

fn digest_hex(token: &str) -> String {
    digest_hex_kind(NODE_KIND, token)
}

fn digest_hex_kind(kind: &[u8], token: &str) -> String {
    keyed_digest(kind, token)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn valid_credential(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Public origin wins, as `wss://` or `ws://` plus the connect path.
/// Without one, the listen address is the only target and the caller must
/// warn that machine B has to be able to reach it.
pub(crate) fn connect_target(listen: SocketAddr, public_origin: Option<&str>) -> (String, bool) {
    if let Some(origin) = public_origin
        .map(str::trim)
        .filter(|origin| !origin.is_empty())
    {
        let base = if let Some(rest) = origin.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = origin.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            origin.to_owned()
        };
        let base = base.trim_end_matches('/');
        return (format!("{base}{CONNECT_PATH}"), false);
    }
    (format!("ws://{listen}{CONNECT_PATH}"), true)
}

fn random_hex(nbytes: usize) -> String {
    let mut buf = vec![0u8; nbytes];
    getrandom::fill(&mut buf).expect("system random source");
    buf.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// RFC 4648 Base32, unpadded, so five random bytes are exactly eight characters
/// a person can read back. The alphabet omits `0`/`1`/`8`/`9` to keep the code
/// unambiguous when it is typed on the second machine.
const PAIRING_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

fn random_pairing_code() -> String {
    let mut buf = [0u8; 5];
    getrandom::fill(&mut buf).expect("system random source");
    base32_code(&buf)
}

fn base32_code(bytes: &[u8]) -> String {
    let mut code = String::with_capacity(bytes.len().div_ceil(5) * 8);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            code.push(char::from(
                PAIRING_ALPHABET[((buffer >> bits) & 0x1f) as usize],
            ));
        }
        buffer &= (1 << bits) - 1;
    }
    if bits > 0 {
        code.push(char::from(
            PAIRING_ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize],
        ));
    }
    code
}

/// Release builds always use [`PAIRING_TTL`]. A debug build may shorten it for a
/// test that must watch a code expire, through `LOOM_TEST_PAIRING_TTL_SECONDS`.
fn pairing_ttl() -> Duration {
    #[cfg(debug_assertions)]
    {
        let raw = std::env::var("LOOM_TEST_PAIRING_TTL_SECONDS").ok();
        if let Some(ttl) = test_pairing_ttl(raw.as_deref()) {
            return ttl;
        }
    }
    PAIRING_TTL
}

/// Test-only knob: an absent or unparsable value means "no override", and a
/// parsed one is clamped to 1..=600 seconds so no test can disable expiry or
/// stretch it past the production TTL.
#[cfg(debug_assertions)]
fn test_pairing_ttl(raw: Option<&str>) -> Option<Duration> {
    raw?.trim()
        .parse::<u64>()
        .ok()
        .map(|seconds| Duration::from_secs(seconds.clamp(1, 600)))
}

/// A remote node channel is admitted on loopback, or through the configured
/// https public origin only when the plaintext request arrived from a same-host
/// trusted TLS terminator. This Host only ever accepts plaintext HTTP, so the
/// socket peer is the transport evidence it can actually trust: a remote client
/// cannot make its accepted TCP peer loopback, while a reverse proxy on this
/// machine can. `Host` must still name the public origin's authority and
/// `Origin`, when the client sends one, must be that origin itself. Browsers
/// always send `Origin`, so a cross-site page is refused; a non-browser
/// loom-node/CLI WebSocket usually omits it and must not be rejected for that.
/// Forwarded-for/proto headers are deliberately not evidence here: a direct
/// caller can write them too. An `allow_insecure_lan` listener deliberately has
/// no say here, so enabling LAN HTTP can never widen this channel.
pub(crate) fn node_channel_transport(
    listen: SocketAddr,
    public_origin: Option<&str>,
    host: Option<&str>,
    origin: Option<&str>,
    peer: IpAddr,
) -> Result<(), &'static str> {
    if listen.ip().is_loopback() {
        return Ok(());
    }
    let public_origin = public_origin
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(public_origin) = public_origin else {
        return Err("node_channel_requires_https");
    };
    let Ok(parsed) = url::Url::parse(public_origin) else {
        return Err("node_channel_requires_https");
    };
    // A bare https origin, as `Network::new` already normalized it: no path,
    // userinfo, query, or fragment may widen the comparison below.
    let bare_origin = parsed.scheme() == "https"
        && parsed.host_str().is_some()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.path() == "/"
        && parsed.origin().ascii_serialization() == public_origin;
    if bare_origin
        && loopback_peer(peer)
        && host.is_some_and(|host| host_matches_origin(host, &parsed))
        && origin.is_none_or(|origin| origin.trim() == public_origin)
    {
        return Ok(());
    }
    Err("node_channel_requires_https")
}

fn loopback_peer(peer: IpAddr) -> bool {
    match peer {
        IpAddr::V4(ip) => ip.is_loopback(),
        IpAddr::V6(ip) => {
            ip.is_loopback()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
    }
}

/// `Host` names the public origin's authority. Only the default port is
/// forgiving: an https origin without an explicit port also matches a client
/// that wrote `:443`. Everything else about the authority has to be exact.
fn host_matches_origin(host: &str, origin: &url::Url) -> bool {
    let Some(expected_host) = origin.host_str() else {
        return false;
    };
    let Some(expected_port) = origin.port_or_known_default() else {
        return false;
    };
    let Some((name, port)) = split_authority(host) else {
        return false;
    };
    // `host_str` keeps IPv6 brackets, which `split_authority` has dropped.
    let expected_host = expected_host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(expected_host);
    // Reached only for https, where a `Host` without a port means 443.
    name.eq_ignore_ascii_case(expected_host) && port.unwrap_or(443) == expected_port
}

#[allow(clippy::manual_pattern_char_comparison)]
fn split_authority(value: &str) -> Option<(&str, Option<u16>)> {
    let value = value.trim();
    if value.is_empty() || value.contains(|ch: char| matches!(ch, '/' | '@' | '?' | '#')) {
        return None;
    }
    if let Some(rest) = value.strip_prefix('[') {
        let (name, tail) = rest.split_once(']')?;
        return match tail {
            "" => Some((name, None)),
            _ => Some((name, Some(tail.strip_prefix(':')?.parse::<u16>().ok()?))),
        };
    }
    match value.split_once(':') {
        Some((name, port)) => Some((name, Some(port.parse::<u16>().ok()?))),
        None => Some((value, None)),
    }
}

fn header_str(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

pub(crate) async fn connect(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<WebState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if let Err(code) = node_channel_transport(
        state.network.listen,
        state.network.public_origin(),
        header_str(&headers, header::HOST),
        header_str(&headers, header::ORIGIN),
        peer.ip(),
    ) {
        return error(StatusCode::FORBIDDEN, code);
    }
    if let Some(token) = bearer(&headers)
        && (state.sessions.is_administrator(token) || state.sessions.authenticate(token).is_some())
    {
        return error(StatusCode::FORBIDDEN, "node_channel_rejects_administrator");
    }
    let hub = Arc::clone(&state.nodes);
    let peer = peer.ip();
    ws.max_frame_size(MAX_FRAME)
        .max_message_size(MAX_FRAME)
        .on_upgrade(move |socket| async move { hub.handle(socket, peer).await })
        .into_response()
}

#[allow(dead_code)]
pub(crate) async fn pair(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    headers: HeaderMap,
) -> Response {
    if let Err(code) = node_channel_transport(
        state.network.listen,
        state.network.public_origin(),
        header_str(&headers, header::HOST),
        header_str(&headers, header::ORIGIN),
        peer.ip(),
    ) {
        return error(StatusCode::FORBIDDEN, code);
    }
    // A code is this machine's admission ticket to remote execution, so this route
    // mints only the Owner's; every member is told the same small denial. A caller
    // that has already admitted a member (lib.rs) uses [`pair_for_tenant`] with that
    // member's tenant instead of re-deriving it from a session here.
    if !session.is_cloud_owner() {
        return error(StatusCode::FORBIDDEN, "node_pair_owner_only");
    }
    pair_for_tenant(&state, None, peer.ip(), &headers).await
}

/// One pairing response for one tenant. `tenant_id == None` is the Owner, which is
/// what [`pair`] passes after its own gate; a caller holding an admitted member
/// passes that member's tenant and the node it pairs becomes that member's.
pub(crate) async fn pair_for_tenant(
    state: &WebState,
    tenant_id: Option<&str>,
    peer: IpAddr,
    headers: &HeaderMap,
) -> Response {
    if let Err(code) = node_channel_transport(
        state.network.listen,
        state.network.public_origin(),
        header_str(headers, header::HOST),
        header_str(headers, header::ORIGIN),
        peer,
    ) {
        return error(StatusCode::FORBIDDEN, code);
    }
    // This response is the only place the plaintext code exists. The hub keeps
    // its keyed digest, so a later request mints a new code instead of returning
    // this one again. The code carries its minting tenant, so the node it pairs can
    // never be claimed by another one.
    let (code, expires_in_seconds) = match state
        .nodes
        .create_pairing_ticket_for_tenant(tenant_id)
        .await
    {
        Ok(ticket) => ticket,
        Err(code) => return error(StatusCode::SERVICE_UNAVAILABLE, code),
    };
    let (connect_url, reachability_warning) =
        connect_target(state.network.listen, state.network.public_origin());
    Json(json!({
        "pairingCode": code,
        "expiresInSeconds": expires_in_seconds,
        "connectUrl": connect_url,
        "reachabilityWarning": reachability_warning,
    }))
    .into_response()
}

pub(crate) async fn list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    match state
        .nodes
        .list_nodes_for_tenant(tenant_scope(&session))
        .await
    {
        Ok(body) => Json(body).into_response(),
        Err(code) => error(StatusCode::SERVICE_UNAVAILABLE, code),
    }
}

pub(crate) async fn output(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path((run_id, from)): Path<(String, u64)>,
) -> Response {
    if run_id.is_empty() || run_id.len() > 80 {
        return error(StatusCode::NOT_FOUND, "node_run_not_found");
    }
    match state
        .nodes
        .output_from_for_tenant(tenant_scope(&session), &run_id, from)
    {
        Ok(body) => Json(body).into_response(),
        Err("node_run_not_found") => error(StatusCode::NOT_FOUND, "node_run_not_found"),
        Err(code) => error(StatusCode::SERVICE_UNAVAILABLE, code),
    }
}

/// Retryable tenant teardown for `admin` / `auth`: call
/// `crate::nodes::revoke_all_nodes_for_tenant(&state, user_id).await`.
/// Returns the number of matching persisted remote nodes (already-revoked nodes
/// count again on retry). On error, earlier revocations remain durable; retry
/// the whole call. Offline nodes and run credentials are revoked too. Ownership
/// bindings are permanent tombstones, never deleted or reassigned to the Owner.
/// Existing socket cancellation, generation fences and waiter failure retain
/// unknown input semantics: this function never replays a command. Online
/// computer devices are retired explicitly. Offline cached devices are already
/// unreachable through the connection fence; their inactive lease state expires
/// under the existing computer lease deadline (no offline-cache API is exposed).
pub(crate) async fn revoke_all_nodes_for_tenant(
    state: &WebState,
    user_id: &str,
) -> Result<usize, &'static str> {
    let tenant = if user_id == crate::auth::CLOUD_OWNER_ID {
        None
    } else {
        member_tenant(user_id)?;
        Some(user_id)
    };
    // Redemption uses this same lock: a previously minted pairing ticket cannot
    // create a late node after the durable-node snapshot is taken.
    state
        .nodes
        .inner
        .lock()
        .await
        .pairings
        .retain(|_, ticket| ticket.owner_tenant_id.as_deref() != tenant);
    let nodes = state.nodes.nodes_for_tenant_revocation(user_id)?;
    let mut failure = None;
    for node_id in &nodes {
        // Capture any live device before revocation makes it inaccessible, and
        // also retire offline cached computer leases immediately.
        let device = state
            .node_computers
            .for_node(&state.nodes, node_id)
            .await
            .ok();
        let result = state.nodes.revoke_node_for_tenant(tenant, node_id).await;
        if let Some(device) = device {
            device.retire();
        }
        state.node_computers.retire_cached(node_id);
        if let Err(code) = result {
            failure.get_or_insert(code);
        }
    }
    match failure {
        Some(code) => Err(code),
        None => Ok(nodes.len()),
    }
}

pub(crate) async fn revoke(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(node_id): Path<String>,
) -> Response {
    if node_id.is_empty() || node_id.len() > 80 {
        return error(StatusCode::NOT_FOUND, "node_not_found");
    }
    match state
        .nodes
        .revoke_node_for_tenant(tenant_scope(&session), &node_id)
        .await
    {
        Ok(body) => Json(body).into_response(),
        Err("node_not_found") => error(StatusCode::NOT_FOUND, "node_not_found"),
        Err("node_not_revocable") => error(StatusCode::CONFLICT, "node_not_revocable"),
        Err(code) => error(StatusCode::SERVICE_UNAVAILABLE, code),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExecRequest {
    runtime: String,
    cwd: String,
    args: Vec<String>,
    #[serde(default)]
    run_id: Option<String>,
    /// Mission the shim's `loom loom status` reads on A. Absent means no mission.
    #[serde(default)]
    mission_id: Option<String>,
    /// Member the shim credential acts as. The child cannot choose another one.
    #[serde(default)]
    member_id: Option<String>,
}

pub(crate) async fn exec(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ExecRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_node_exec");
    };
    if let Err(code) = validate_exec(&body) {
        return error(StatusCode::BAD_REQUEST, code);
    }
    let tenant = tenant_scope(&session);
    if let Some(mission_id) = body.mission_id.as_deref() {
        let thread_id =
            match mission_thread(&state, tenant, Some(&session.client_id), mission_id).await {
                Ok(thread_id) => thread_id,
                Err((status, code)) => return error(status, code),
            };
        if let Some(member_id) = body.member_id.as_deref()
            && let Err((status, code)) =
                mission_member(&state, tenant, &session.client_id, &thread_id, member_id).await
        {
            return error(status, code);
        }
    }
    // On the Owner path (including single-core pre-identity multi-user simulation),
    // verify ownership via `state.multiuser` and freeze from `state.core`. On a real
    // Cloud Member path (`tenant.is_some()`), never touch Owner's `state.core`: freeze
    // exclusively from that Member's own isolated tenant-core.
    if tenant.is_none()
        && let Some(member) = body.member_id.as_deref()
        && state.multiuser.enabled()
        && !state.multiuser.agent_owned(&session.cloud_user_id, member)
    {
        return error(StatusCode::FORBIDDEN, "node_tenant_denied");
    }
    let frozen_bundle = if body.run_id.is_none() {
        if let Some(member_id) = body.member_id.as_ref() {
            let freeze_reply = if let Some(tenant_id) = tenant {
                let Ok(editor) =
                    loom_core::draft_client::DraftClient::verified_web(&session.client_id)
                else {
                    return error(StatusCode::UNAUTHORIZED, "session_required");
                };
                let tenant_handle = match state.tenants.get_or_open(tenant_id).await {
                    Ok(handle) => handle,
                    Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable"),
                };
                tokio::time::timeout(
                    Duration::from_secs(30),
                    tenant_handle.core.request_for_editor_as_owner(
                        "members.runBundle.freeze",
                        json!({"memberId":member_id,"runtime":body.runtime}),
                        editor,
                        false,
                    ),
                )
                .await
            } else {
                tokio::time::timeout(
                    Duration::from_secs(30),
                    state.core.request(
                        "members.runBundle.freeze",
                        json!({"memberId":member_id,"runtime":body.runtime}),
                    ),
                )
                .await
            };
            let reply = match freeze_reply {
                Ok(Ok(reply)) => reply,
                _ => return error(StatusCode::SERVICE_UNAVAILABLE, "bundle_source_unavailable"),
            };
            if let Some(failure) = reply.error {
                if failure["code"]
                    .as_str()
                    .is_some_and(|code| code.starts_with("bundle_"))
                {
                    return (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({"error":failure})),
                    )
                        .into_response();
                }
                return error(StatusCode::SERVICE_UNAVAILABLE, "bundle_source_unavailable");
            }
            match serde_json::from_value::<FrozenMemberBundle>(reply.result.unwrap_or(Value::Null))
            {
                Ok(frozen) => Some(frozen),
                Err(_) => {
                    return error(StatusCode::SERVICE_UNAVAILABLE, "bundle_source_unavailable");
                }
            }
        } else {
            None
        }
    } else {
        None
    };
    let scope = RunScope {
        mission_id: body.mission_id.clone(),
        member_id: body.member_id.clone(),
        frozen_bundle,
    };
    match state
        .nodes
        .dispatch_for_tenant(
            tenant,
            &body.runtime,
            &body.cwd,
            &body.args,
            body.run_id.as_deref(),
            &scope,
        )
        .await
    {
        Ok((run_id, outcome)) => Json(json!({
            "runId": run_id,
            "exitCode": outcome.exit_code,
            "stdout": STANDARD.encode(outcome.stdout),
            "stderr": STANDARD.encode(outcome.stderr),
        }))
        .into_response(),
        Err(code) => exec_error(code),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TaskExecRequest {
    task_id: String,
    runtime: String,
    cwd: String,
    args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PrepareWorkspaceRequest {
    mission_id: String,
    camp_id: String,
    node_id: String,
    source: String,
}

/// The individually admitted `missions.workspace.prepareRemote` params.
///
/// A browser names the Mission, the node and that node's own source root. It
/// never names `campId`: the Host reads the Thread Core already stored for the
/// Mission, so the row this prepares is the one the remote catalog offers back.
/// `campId` and `source` are therefore unknown fields here, not aliases.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PrepareRemoteWorkspaceRequest {
    mission_id: String,
    node_id: String,
    source_root: String,
}

/// One prepare request, whichever admission produced it. The HTTP route and the
/// Web operation both end in [`prepare_workspace_record`]; there is one prepare
/// implementation and this is only its input. `remote_only` is the one thing the
/// two admissions do not share: the operation may only ever prepare a row on a
/// remote node.
pub(crate) struct PrepareWorkspace {
    mission_id: String,
    camp_id: String,
    node_id: String,
    source: String,
    remote_only: bool,
}

impl From<PrepareWorkspaceRequest> for PrepareWorkspace {
    fn from(request: PrepareWorkspaceRequest) -> Self {
        Self {
            mission_id: request.mission_id,
            camp_id: request.camp_id,
            node_id: request.node_id,
            source: request.source,
            remote_only: false,
        }
    }
}

// A remote source is an executor-local path. Only that executor can apply its
// platform's absolute-path rules; prepare_git_worktree rechecks it before Git I/O.
fn valid_workspace_source(source: &str, local: bool) -> bool {
    !source.is_empty()
        && source.len() <= 4096
        && !source.contains('\0')
        && (!local || std::path::Path::new(source).is_absolute())
}

/// Admit one prepare against this Host's node registry. `role` is what the
/// registry says about `node_id`; `None` means this Host never paired that node
/// or has revoked it, which is a refusal before any socket or Git work, never a
/// local fallback.
fn admit_workspace_prepare(
    request: &PrepareWorkspace,
    role: Option<&str>,
) -> Result<String, (StatusCode, &'static str)> {
    if !valid_scope_id(&request.mission_id, 80)
        || !valid_scope_id(&request.camp_id, 80)
        || !valid_scope_id(&request.node_id, 80)
    {
        return Err((StatusCode::BAD_REQUEST, "invalid_workspace"));
    }
    let role = role.ok_or((StatusCode::NOT_FOUND, "node_not_found"))?;
    // `missions.workspace.prepareRemote` has no local capability at all. A local
    // node is not a degraded answer to it, so it gets the same closed refusal as
    // a node this Host never paired.
    if request.remote_only && role != "remote" {
        return Err((StatusCode::NOT_FOUND, "node_not_found"));
    }
    // Only the node's own role decides whether this Host can read the path.
    if !valid_workspace_source(&request.source, role == "local") {
        return Err((StatusCode::BAD_REQUEST, "invalid_workspace"));
    }
    Ok(role.to_owned())
}

/// The operation's params are its own shape: an omitted, extra or renamed field
/// is refused, never folded into the HTTP route's `campId`/`source` body.
fn prepare_remote_params(
    params: Value,
) -> Result<PrepareRemoteWorkspaceRequest, (StatusCode, &'static str)> {
    // serde also reads a JSON sequence as positional struct input, so the shape is
    // checked before any field is read: these params are exactly one object.
    if !params.is_object() {
        return Err((StatusCode::BAD_REQUEST, "invalid_workspace"));
    }
    let request = serde_json::from_value::<PrepareRemoteWorkspaceRequest>(params)
        .map_err(|_| (StatusCode::BAD_REQUEST, "invalid_workspace"))?;
    if !valid_scope_id(&request.mission_id, 80) || !valid_scope_id(&request.node_id, 80) {
        return Err((StatusCode::BAD_REQUEST, "invalid_workspace"));
    }
    // The source root is judged by the node's role inside the shared prepare.
    Ok(request)
}

/// The Thread a Mission owns, read from the projection Core already keeps. The
/// Web Host does not invent a `campId` for a Mission it was only given the id of.
/// For a Member (`tenant_id.is_some()`), this queries that Member's own isolated
/// tenant-core and never the Owner's `state.core`.
async fn mission_member(
    state: &WebState,
    tenant_id: Option<&str>,
    client_id: &str,
    thread_id: &str,
    member_id: &str,
) -> Result<(), (StatusCode, &'static str)> {
    let params = json!({"threadId": thread_id});
    let reply = if let Some(tenant_id) = tenant_id {
        let editor = loom_core::draft_client::DraftClient::verified_web(client_id)
            .map_err(|_| (StatusCode::UNAUTHORIZED, "session_required"))?;
        let tenant = state
            .tenants
            .get_or_open(tenant_id)
            .await
            .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable"))?;
        tokio::time::timeout(
            Duration::from_secs(30),
            tenant
                .core
                .request_for_editor_as_owner("camps.snapshot", params, editor, false),
        )
        .await
    } else {
        tokio::time::timeout(
            Duration::from_secs(30),
            state.core.request("camps.snapshot", params),
        )
        .await
    };
    let reply = match reply {
        Ok(Ok(reply)) if reply.error.is_none() => reply,
        _ => return Err((StatusCode::FORBIDDEN, "node_member_mission_denied")),
    };
    let bound = reply
        .result
        .as_ref()
        .and_then(|result| result["members"].as_array())
        .is_some_and(|members| {
            members.iter().any(|member| {
                member["agentId"].as_str() == Some(member_id)
                    && member["membershipStatus"].as_str() == Some("active")
                    && member["leaveRequestedAt"].is_null()
            })
        });
    if !bound {
        return Err((StatusCode::FORBIDDEN, "node_member_mission_denied"));
    }
    Ok(())
}

async fn mission_thread(
    state: &WebState,
    tenant_id: Option<&str>,
    editor_client_id: Option<&str>,
    mission_id: &str,
) -> Result<String, (StatusCode, &'static str)> {
    let reply = if let Some(tenant_id) = tenant_id {
        let client_id = editor_client_id.ok_or((StatusCode::UNAUTHORIZED, "session_required"))?;
        let editor = loom_core::draft_client::DraftClient::verified_web(client_id)
            .map_err(|_| (StatusCode::UNAUTHORIZED, "session_required"))?;
        let tenant = state
            .tenants
            .get_or_open(tenant_id)
            .await
            .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable"))?;
        match tokio::time::timeout(
            Duration::from_secs(30),
            tenant.core.request_for_editor_as_owner(
                "missions.get",
                json!({ "missionId": mission_id }),
                editor,
                false,
            ),
        )
        .await
        {
            Ok(Ok(reply)) => reply,
            _ => return Err((StatusCode::SERVICE_UNAVAILABLE, "core_unavailable")),
        }
    } else {
        match tokio::time::timeout(
            Duration::from_secs(30),
            state
                .core
                .request("missions.get", json!({ "missionId": mission_id })),
        )
        .await
        {
            Ok(Ok(reply)) => reply,
            _ => return Err((StatusCode::SERVICE_UNAVAILABLE, "core_unavailable")),
        }
    };
    if reply.error.is_some() {
        return Err((StatusCode::NOT_FOUND, "mission_not_found"));
    }
    reply
        .result
        .as_ref()
        .and_then(|mission| mission.get("threadId"))
        .and_then(Value::as_str)
        .filter(|thread_id| valid_scope_id(thread_id, 80))
        .map(str::to_owned)
        .ok_or((StatusCode::SERVICE_UNAVAILABLE, "core_unavailable"))
}

pub(crate) async fn prepare_workspace(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<PrepareWorkspaceRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return workspace_error(StatusCode::BAD_REQUEST, "invalid_workspace");
    };
    match prepare_workspace_record(&state, tenant_scope(&session), body.into()).await {
        Ok(workspace) => Json(workspace).into_response(),
        Err((status, code)) => workspace_error(status, code),
    }
}

/// `missions.workspace.prepareRemote`: the same prepare, reached through the
/// individually admitted operation surface. It answers in the `/request`
/// envelope with the identical workspace projection, so a browser sees exactly
/// the fields `POST /api/v1/nodes/workspaces` returns.
pub(crate) async fn prepare_remote_workspace(state: &WebState, params: Value) -> Response {
    // The boundary admits this operation only for the Owner, which is why it
    // carries no session and prepares as the Owner's own tenant.
    prepare_remote_workspace_for_tenant(state, None, None, params).await
}

/// The same operation for one tenant. The Owner's call above is this function
/// with `None`, so there is one prepare and one ownership rule for both.
pub(crate) async fn prepare_remote_workspace_for_tenant(
    state: &WebState,
    tenant_id: Option<&str>,
    editor_client_id: Option<&str>,
    params: Value,
) -> Response {
    let prepared = async {
        let request = prepare_remote_params(params)?;
        let camp_id =
            mission_thread(state, tenant_id, editor_client_id, &request.mission_id).await?;
        prepare_workspace_record(
            state,
            tenant_id,
            PrepareWorkspace {
                mission_id: request.mission_id,
                camp_id,
                node_id: request.node_id,
                source: request.source_root,
                // The operation prepares on a remote node and nowhere else.
                remote_only: true,
            },
        )
        .await
    }
    .await;
    match prepared {
        Ok(workspace) => Json(json!({ "result": workspace, "error": null })).into_response(),
        Err((status, code)) => (
            status,
            Json(json!({
                "result": null,
                "error": { "code": code, "message": workspace_message(code) }
            })),
        )
            .into_response(),
    }
}

async fn prepare_workspace_record(
    state: &WebState,
    tenant_id: Option<&str>,
    request: PrepareWorkspace,
) -> Result<Value, (StatusCode, &'static str)> {
    let role = match state.nodes.store.active_node_role(&request.node_id) {
        Ok(role) => role,
        Err(_) => return Err((StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable")),
    };
    // The node has to be this tenant's before its role decides anything, and a
    // member never learns whether a node it does not own exists at all.
    match state
        .nodes
        .assert_node_owned_by_tenant(tenant_id, &request.node_id)
        .await
    {
        Ok(()) => {}
        Err(code @ ("node_store_unavailable" | "node_tenant_unavailable")) => {
            return Err((StatusCode::SERVICE_UNAVAILABLE, code));
        }
        Err(_) => return Err((StatusCode::NOT_FOUND, "node_not_found")),
    }
    let role = admit_workspace_prepare(&request, role.as_deref())?;
    // A row on another host is a different execution root. Only the same Mission
    // on the same node is already prepared, so a local row neither answers a
    // remote prepare nor suppresses creating the remote one.
    if let Ok(Some(existing)) = state
        .nodes
        .store
        .workspace_by_mission_and_host(&request.mission_id, &request.node_id)
    {
        return Ok(workspace_json(&existing));
    }
    let branch = match loom_protocol::safe_branch(&request.mission_id) {
        Ok(branch) => branch,
        Err(code) => return Err((StatusCode::BAD_REQUEST, code)),
    };
    let workspace_id = format!("ws_{}", uuid::Uuid::new_v4().simple());
    let prepared = if role == "local" {
        let directory = match state.nodes.store.sqlite_directory() {
            Ok(directory) => directory,
            Err(_) => {
                return Err((StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable"));
            }
        };
        let worktree = directory.join("worktrees").join(branch.replace('/', "_"));
        match loom_protocol::prepare_git_worktree(
            std::path::Path::new(&request.source),
            &worktree,
            &branch,
        ) {
            Ok(prepared) => prepared,
            Err(code) => return Err((StatusCode::CONFLICT, code)),
        }
    } else {
        let request_id = workspace_id.clone();
        let message = match state
            .nodes
            .call_fs(
                &request.node_id,
                &request_id,
                ServerMessage::PrepareWorktree {
                    request_id: request_id.clone(),
                    source: request.source.clone(),
                    worktree: String::new(),
                    branch: branch.clone(),
                },
            )
            .await
        {
            Ok(message) => message,
            Err(code) => return Err((StatusCode::CONFLICT, code)),
        };
        let ClientMessage::FsResult {
            code,
            worktree,
            source,
            common_dir,
            base_sha,
            branch,
            ..
        } = message
        else {
            return Err((StatusCode::CONFLICT, "node_offline"));
        };
        if !code.is_empty() {
            return Err((StatusCode::CONFLICT, leak_code(&code)));
        }
        loom_protocol::PreparedWorktree {
            worktree,
            source,
            common_dir,
            base_sha,
            branch,
        }
    };
    let record = WorkspaceRecord {
        id: workspace_id,
        mission_id: request.mission_id,
        camp_id: request.camp_id,
        execution_host_id: request.node_id,
        source_directory: prepared.source.clone(),
        repository_root: prepared.source,
        git_common_dir: prepared.common_dir,
        worktree_path: prepared.worktree,
        branch: prepared.branch,
        base_sha: prepared.base_sha,
        owner_name: String::new(),
        owner_role: role,
        last_heartbeat: None,
    };
    if state.nodes.store.save_workspace(&record).is_err() {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable"));
    }
    let Some(saved) = state
        .nodes
        .store
        .workspace_by_mission_and_host(&record.mission_id, &record.execution_host_id)
        .ok()
        .flatten()
    else {
        return Err((StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable"));
    };
    Ok(workspace_json(&saved))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceFilesQuery {
    mission_id: Option<String>,
    thread_id: Option<String>,
    #[serde(default)]
    relative: String,
    #[serde(default)]
    op: String,
}

// A remote workspace root is opaque to this Host. In particular a Windows
// drive path is not an absolute Linux Path. Only the execution node can
// resolve its root and enforce the canonical/symlink jail. The Host still
// rejects every non-portable or parent-relative request before dispatch.
pub(crate) fn workspace_query_relative(
    role: &str,
    root: &str,
    raw: &str,
) -> Result<String, &'static str> {
    if role == "local" {
        return loom_protocol::workspace_relative(root, raw);
    }
    if role != "remote"
        || raw.len() > 4096
        || raw.contains('\0')
        || raw.contains(':')
        || raw.starts_with('/')
        || raw.starts_with('\\')
    {
        return Err("path_rejected");
    }
    let portable = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for part in portable.split('/') {
        if part == ".." || (part != "." && (part.ends_with('.') || part.ends_with(' '))) {
            return Err("path_rejected");
        }
        if !part.is_empty() && part != "." {
            parts.push(part);
        }
    }
    Ok(parts.join("/"))
}

pub(crate) async fn workspace_files(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<WorkspaceFilesQuery>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(query)) = body else {
        return workspace_error(StatusCode::BAD_REQUEST, "invalid_workspace");
    };
    let record = if let Some(mission_id) = query.mission_id.as_deref() {
        if !valid_scope_id(mission_id, 80) {
            return workspace_error(StatusCode::BAD_REQUEST, "invalid_workspace");
        }
        state.nodes.store.workspace_by_mission(mission_id)
    } else if let Some(thread_id) = query.thread_id.as_deref() {
        if !valid_scope_id(thread_id, 80) {
            return workspace_error(StatusCode::BAD_REQUEST, "invalid_workspace");
        }
        state.nodes.store.workspace_by_camp(thread_id)
    } else {
        return workspace_error(StatusCode::BAD_REQUEST, "invalid_workspace");
    };
    let record = match record {
        Ok(Some(record)) => record,
        Ok(None) => return workspace_error(StatusCode::NOT_FOUND, "workspace_not_found"),
        Err(_) => {
            return workspace_error(StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable");
        }
    };
    // A row belongs to the tenant that prepared it on its own node, and the rule is
    // the same one for every tenant: a member never reads a row on a node it did not
    // pair, and the Owner never reads a row on a member's node. The Owner's own rows
    // (including the local Host's) answer exactly as before.
    if state
        .nodes
        .assert_node_owned_by_tenant(tenant_scope(&session), &record.execution_host_id)
        .await
        .is_err()
    {
        return workspace_error(StatusCode::NOT_FOUND, "workspace_not_found");
    }
    let relative = match workspace_query_relative(
        &record.owner_role,
        &record.worktree_path,
        &query.relative,
    ) {
        Ok(relative) => relative,
        Err(code) => return workspace_error(StatusCode::BAD_REQUEST, code),
    };
    let read = query.op == "read";
    if record.owner_role == "local" {
        let root = std::path::Path::new(&record.worktree_path);
        return if read {
            match loom_protocol::read_file(root, &query.relative) {
                Ok((bytes, truncated)) => {
                    let size = bytes.len();
                    Json(json!({
                        "ownerName": record.owner_name,
                        "lastHeartbeat": record.last_heartbeat,
                        "relative": query.relative,
                        "data": STANDARD.encode(bytes),
                        "size": size,
                        "truncated": truncated,
                    }))
                    .into_response()
                }
                Err(code) => workspace_failure(StatusCode::BAD_REQUEST, code, Some(&record)),
            }
        } else {
            match loom_protocol::list_directory(root, &query.relative) {
                Ok((entries, truncated)) => Json(json!({
                    "ownerName": record.owner_name,
                    "ownerRole": record.owner_role,
                    "lastHeartbeat": record.last_heartbeat,
                    "online": true,
                    "relative": query.relative,
                    "entries": entries,
                    "truncated": truncated,
                }))
                .into_response(),
                Err(code) => workspace_failure(StatusCode::BAD_REQUEST, code, Some(&record)),
            }
        };
    }
    let request_id = format!("fs_{}", uuid::Uuid::new_v4().simple());
    let message = if read {
        ServerMessage::ReadFile {
            request_id: request_id.clone(),
            root: record.worktree_path.clone(),
            relative: relative.clone(),
        }
    } else {
        ServerMessage::ListDir {
            request_id: request_id.clone(),
            root: record.worktree_path.clone(),
            relative: relative.clone(),
        }
    };
    let reply = match state
        .nodes
        .call_fs(&record.execution_host_id, &request_id, message)
        .await
    {
        Ok(reply) => reply,
        Err(code) => return workspace_failure(StatusCode::CONFLICT, code, Some(&record)),
    };
    let ClientMessage::FsResult {
        code,
        entries,
        data,
        truncated,
        ..
    } = reply
    else {
        return workspace_failure(StatusCode::CONFLICT, "node_offline", Some(&record));
    };
    if !code.is_empty() {
        return workspace_failure(StatusCode::BAD_REQUEST, leak_code(&code), Some(&record));
    }
    if read {
        let size = STANDARD.decode(&data).map(|bytes| bytes.len()).unwrap_or(0);
        Json(json!({
            "ownerName": record.owner_name,
            "lastHeartbeat": record.last_heartbeat,
            "relative": query.relative,
            "data": data,
            "size": size,
            "truncated": truncated,
        }))
        .into_response()
    } else {
        Json(json!({
            "ownerName": record.owner_name,
            "ownerRole": record.owner_role,
            "lastHeartbeat": record.last_heartbeat,
            "online": true,
            "relative": query.relative,
            "entries": entries,
            "truncated": truncated,
        }))
        .into_response()
    }
}

fn workspace_json(record: &WorkspaceRecord) -> Value {
    json!({
        "missionId": record.mission_id,
        "campId": record.camp_id,
        "nodeId": record.execution_host_id,
        "ownerName": record.owner_name,
        "ownerRole": record.owner_role,
        "worktree": record.worktree_path,
        "source": record.source_directory,
        "branch": record.branch,
        "baseSha": record.base_sha,
    })
}

fn workspace_error(status: StatusCode, code: &'static str) -> Response {
    workspace_failure(status, code, None)
}

fn workspace_failure(
    status: StatusCode,
    code: &'static str,
    record: Option<&WorkspaceRecord>,
) -> Response {
    let mut body = json!({"error":{"code":code,"message":workspace_message(code)}});
    if let Some(record) = record {
        body["error"]["ownerName"] = json!(record.owner_name);
        if let Some(heartbeat) = &record.last_heartbeat {
            body["error"]["lastHeartbeat"] = json!(heartbeat);
        }
    }
    (status, Json(body)).into_response()
}

/// One message table for both surfaces, so the operation envelope and the HTTP
/// route explain the same refusal the same way.
fn workspace_message(code: &str) -> &'static str {
    match code {
        "node_offline" => "这台机器不在线",
        "path_rejected" => "路径超出工作区",
        "not_found" | "not_file" => "文件读取失败",
        _ => "",
    }
}

fn leak_code(code: &str) -> &'static str {
    match code {
        "path_rejected" => "path_rejected",
        "not_found" => "not_found",
        "not_directory" => "not_directory",
        "not_file" => "not_file",
        "invalid_workspace" => "invalid_workspace",
        "node_offline" => "node_offline",
        _ => "node_rejected",
    }
}

pub(crate) async fn task_exec(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<TaskExecRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_node_exec");
    };
    if !valid_scope_id(&body.task_id, 200) {
        return error(StatusCode::BAD_REQUEST, "invalid_node_exec");
    }
    let probe = ExecRequest {
        runtime: body.runtime.clone(),
        cwd: body.cwd.clone(),
        args: body.args.clone(),
        run_id: None,
        mission_id: None,
        member_id: None,
    };
    if let Err(code) = validate_exec(&probe) {
        return error(StatusCode::BAD_REQUEST, code);
    }
    match state
        .nodes
        .dispatch_task_for_tenant(
            tenant_scope(&session),
            &body.task_id,
            &body.runtime,
            &body.cwd,
            &body.args,
        )
        .await
    {
        Ok((run_id, outcome)) => Json(json!({
            "runId": run_id,
            "exitCode": outcome.exit_code,
            "stdout": STANDARD.encode(outcome.stdout),
            "stderr": STANDARD.encode(outcome.stderr),
        }))
        .into_response(),
        Err(code) => exec_error(code),
    }
}

fn validate_exec(body: &ExecRequest) -> Result<(), &'static str> {
    if body.runtime.is_empty()
        || body.runtime.len() > 64
        || !body
            .runtime
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("invalid_node_exec");
    }
    if body.cwd.is_empty() || body.cwd.len() > 4096 || body.cwd.contains('\0') {
        return Err("invalid_node_exec");
    }
    if body.args.len() > 64
        || body
            .args
            .iter()
            .any(|arg| arg.len() > 32_768 || arg.contains('\0'))
    {
        return Err("invalid_node_exec");
    }
    if let Some(run_id) = &body.run_id
        && (run_id.is_empty()
            || run_id.len() > 80
            || !run_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'))
    {
        return Err("invalid_node_exec");
    }
    if let Some(mission_id) = &body.mission_id
        && !valid_scope_id(mission_id, 200)
    {
        return Err("invalid_node_exec");
    }
    if let Some(member_id) = &body.member_id
        && !valid_scope_id(member_id, 80)
    {
        return Err("invalid_node_exec");
    }
    Ok(())
}

/// The tenant a session acts for: `None` is the Owner Host itself, `Some` is
/// exactly one member's tenant. A handler that admits a node, a run or a pairing
/// ticket passes this and never a scope a caller could have sent. Every other
/// node-facing surface in this crate (the computer transport, a workspace file
/// read) has to derive it the same way before it calls the hub's guards.
pub(crate) fn tenant_scope(session: &Session) -> Option<&str> {
    (!session.is_cloud_owner()).then_some(session.cloud_user_id.as_str())
}

/// The device-share decision gate. See [`share::check`]: the grant row, the node's
/// current owner, the node's pairing state and both identities are re-read on every
/// call, and a deadline or a dead/changed identity is made permanent. It writes no
/// audit row - a transport that re-checks per frame must not multiply writes.
///
/// Synchronous on purpose: a transport may run it inside the device's own input
/// gate, and it never takes that gate, never awaits and never calls back into the
/// transport.
///
/// Ownership is *not* widened by this gate: `assert_node_owned_by_tenant`, the run
/// and output gates, the workspace gates and the shim binding are untouched, so
/// `exec`, the process pipes, run output and the shim stay owner-only.
pub(crate) fn share_check(
    state: &WebState,
    proof: &NodeShareProof,
    scope: ShareScope,
) -> Result<(), &'static str> {
    share::check(state, proof, scope)
}

/// The admission gate for one operation or one agent tool call: [`share::admit`]
/// runs the same decision and writes one durable `allow`/`deny` row named by the
/// caller, before the caller reaches the device or the bridge. A failed append
/// refuses the call.
pub(crate) fn share_admit(
    state: &WebState,
    proof: &NodeShareProof,
    scope: ShareScope,
    action: &'static str,
) -> Result<(), &'static str> {
    share::admit(state, proof, scope, action)
}

/// Record how an admitted operation ended, when its transport can report it. The
/// stored result is the closed set `"ok"`/`"failed"`; a failed append never
/// reverses work that already reached the device.
pub(crate) fn share_complete(
    state: &WebState,
    proof: &NodeShareProof,
    action: &'static str,
    result: &str,
) -> Result<(), &'static str> {
    share::complete(state, proof, action, result)
}

fn valid_scope_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && !value.contains('\0')
        && !value.chars().any(char::is_control)
}

fn node_rejection_code(code: &str) -> &'static str {
    // Never echo an arbitrary node-supplied string through the trusted error API.
    const KNOWN: &[&str] = &[
        "program_not_allowed",
        "invalid_run_id",
        "process_gone",
        "legacy_environment",
        "legacy_prepare_failed",
        "legacy_no_process",
        "legacy_start_pending",
        "legacy_start_conflict",
        "legacy_attempt_conflict",
        "legacy_outcome_unknown",
        "legacy_history_unknown",
        "legacy_journal_storage",
        "legacy_journal_busy",
        "legacy_journal_identity",
        "legacy_launch_identity",
        "legacy_phase_conflict",
        "legacy_platform_unsupported",
        "legacy_capacity",
        "legacy_stopping",
        "bundle_version",
        "bundle_identity",
        "bundle_run_identity",
        "bundle_adapter",
        "bundle_digest",
        "bundle_path",
        "bundle_duplicate",
        "bundle_order",
        "bundle_count",
        "bundle_size",
        "bundle_content",
        "bundle_artifact",
        "bundle_missing_bootstrap",
        "bundle_skill_root",
        "bundle_skill_index",
        "bundle_native_config",
        "bundle_native_arg_conflict",
        "bundle_hooks_trust_required",
        "bundle_private_storage",
        "bundle_native_args_too_large",
        "bundle_platform_unsupported",
    ];
    KNOWN
        .iter()
        .copied()
        .find(|known| *known == code)
        .unwrap_or("node_rejected")
}

fn rejection_proves_no_process(code: &str) -> bool {
    // Only new Nodes emit this after an exact durable NoProcess transition.
    // Old peers may validate a conflicting Start before looking up its live owner.
    code == "legacy_no_process"
}

fn exec_error(code: &'static str) -> Response {
    let status = match code {
        "invalid_node_exec" => StatusCode::BAD_REQUEST,
        "node_tenant_denied" => StatusCode::FORBIDDEN,
        code if code.starts_with("bundle_") => StatusCode::UNPROCESSABLE_ENTITY,
        "node_runtime_unavailable"
        | "node_run_still_active"
        | "node_run_not_interrupted"
        | "node_cli_unreported"
        | "task_host_unpinned" => StatusCode::CONFLICT,
        "node_run_not_found" | "task_not_found" | "node_not_found" => StatusCode::NOT_FOUND,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    error(status, code)
}

fn discovered_local_program(runtime: &str) -> Result<std::path::PathBuf, &'static str> {
    let path = std::env::var_os("PATH").ok_or("node_cli_unreported")?;
    let Some((_, names)) = loom_protocol::CLI_CATALOG
        .iter()
        .find(|(kind, _)| *kind == runtime)
    else {
        return Err("node_cli_unreported");
    };
    for dir in std::env::split_paths(&path) {
        for name in *names {
            let candidate = dir.join(name);
            if !candidate.is_file() {
                continue;
            }
            let canonical = std::fs::canonicalize(&candidate).unwrap_or(candidate);
            let report = CliReport {
                adapter_kind: (*runtime).to_owned(),
                path: canonical.display().to_string(),
                version: None,
                path_present: true,
                installation_identity: None,
                installation_generation: None,
            };
            if cli_is_runnable(&report, runtime) {
                return Ok(canonical);
            }
        }
    }
    Err("node_cli_unreported")
}

async fn read_capped(pipe: Option<impl tokio::io::AsyncRead + Unpin>, cap: usize) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let Some(mut pipe) = pipe else {
        return Vec::new();
    };
    let mut kept = Vec::new();
    let mut chunk = [0_u8; 8192];
    loop {
        let count = match pipe.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(count) => count,
        };
        let room = cap.saturating_sub(kept.len());
        if room > 0 {
            kept.extend_from_slice(&chunk[..count.min(room)]);
        }
    }
    kept
}

async fn run_managed(
    program: &std::path::Path,
    args: &[String],
    cwd: &str,
    run_id: &str,
) -> Result<RunOutcome, &'static str> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null());
    let spec = loom_core::managed_process::ManagedProcessLaunchSpec::capture(
        &command,
        loom_core::managed_process::ManagedProcessPurpose::RuntimeOneShot,
        loom_core::managed_process::ManagedStdinPolicy::Null,
        loom_core::managed_process::ManagedWindowsArgvDialect::MicrosoftCrt,
        format!("node-run:{run_id}"),
    )
    .map_err(|_| "node_runtime_unavailable")?;
    let mut child = loom_core::managed_process::ManagedProcess::spawn(spec)
        .map_err(|_| "node_runtime_unavailable")?;
    let stdout_pipe = child.take_stdout();
    let stderr_pipe = child.take_stderr();
    let stdout_task = tokio::spawn(async move { read_capped(stdout_pipe, MAX_OUTPUT).await });
    let stderr_task = tokio::spawn(async move { read_capped(stderr_pipe, MAX_OUTPUT).await });
    let status = child.wait().await.map_err(|_| "node_runtime_unavailable")?;
    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    Ok(RunOutcome {
        exit_code: status.code().unwrap_or(1),
        stdout,
        stderr,
    })
}

fn cli_is_runnable(cli: &CliReport, runtime: &str) -> bool {
    cli.adapter_kind == runtime && cli.path_present && !is_path_sentinel(&cli.path)
}

fn is_path_sentinel(path: &str) -> bool {
    path.is_empty() || path == "path_missing"
}

/// `path_missing` only when the node itself said the path was gone.
/// Offline, or a path the latest hello did not repeat, stays `last_seen`.
fn cli_availability(online: bool, path_present: bool, live: bool) -> &'static str {
    if !path_present {
        "path_missing"
    } else if online && live {
        "reported"
    } else {
        "last_seen"
    }
}

/// The read-only computer projection needs the stored presence to say online,
/// the durable row to be unrevoked, and the current live connection to have
/// declared this version. A live map left behind by a race cannot advertise.
fn computer_is_advertised(online: bool, revoked: bool, declared: bool) -> bool {
    online && !revoked && declared
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ShimRequest {
    args: Vec<String>,
}

/// The `loom` shim on a node calls this with its per-run token. Administrator
/// tokens and node tokens are rejected. The mission and member come from the
/// credential, not from the request.
pub(crate) async fn shim(
    State(state): State<WebState>,
    headers: HeaderMap,
    body: Result<Json<ShimRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Some(token) = bearer(&headers) else {
        return error(StatusCode::UNAUTHORIZED, "shim_token_invalid");
    };
    if state.sessions.is_administrator(token) {
        return error(StatusCode::FORBIDDEN, "administrator_rejected");
    }
    if !valid_credential(token) {
        return error(StatusCode::UNAUTHORIZED, "shim_token_invalid");
    }
    match state.nodes.store.remote_digest_exists(&digest_hex(token)) {
        Ok(true) => return error(StatusCode::FORBIDDEN, "node_token_rejected"),
        Ok(false) => {}
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable"),
    }
    let grant = match state
        .nodes
        .store
        .run_grant(&digest_hex_kind(RUN_KIND, token))
    {
        Ok(grant) => grant,
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "node_store_unavailable"),
    };
    let Some(grant) = grant.filter(|grant| grant.usable) else {
        return error(StatusCode::UNAUTHORIZED, "shim_token_invalid");
    };
    let owner_tenant = match state.nodes.shim_owner_tenant(&grant.node_id) {
        Ok(owner) => owner,
        Err(code) => return error(StatusCode::FORBIDDEN, code),
    };
    if let Some(user_id) = owner_tenant.as_deref()
        && !matches!(
            state.identities.is_user_active_for_session(user_id),
            Ok(crate::identity_store::UserRole::Member)
        )
    {
        return error(StatusCode::FORBIDDEN, "shim_tenant_denied");
    }
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_shim_request");
    };
    if body.args.len() > 8
        || body
            .args
            .iter()
            .any(|arg| arg.len() > 256 || arg.contains('\0'))
    {
        return error(StatusCode::BAD_REQUEST, "invalid_shim_request");
    }
    if body.args != ["loom".to_owned(), "status".to_owned()] {
        return error(StatusCode::FORBIDDEN, "shim_operation_denied");
    }
    // `grant.member_id` is the caller. The request cannot name a different one.
    let Some(mission_id) = grant
        .mission_id
        .filter(|mission_id| !mission_id.trim().is_empty())
    else {
        return Json(json!({
            "exitCode": 1,
            "stdout": "{\"error\":{\"code\":\"loom.current_unavailable\",\"message\":\"The current Thread has no Mission; LOOM works inside a Mission Thread\",\"recovery\":\"stop\"}}\n",
            "stderr": "",
        }))
        .into_response();
    };
    let stdout = match owner_tenant.as_deref() {
        Some(user_id) => state
            .tenants
            .read_loom_status_for_shim(&state.identities, user_id, &mission_id)
            .await
            .map_err(|_| "shim_tenant_denied"),
        None => read_loom_status(&state.core, &mission_id).await,
    };
    // Re-check after awaited tenant I/O: a concurrent revoke, deletion or ledger
    // loss must not publish the status read under an authority that has ended.
    if !state
        .nodes
        .store
        .run_grant(&digest_hex_kind(RUN_KIND, token))
        .ok()
        .flatten()
        .is_some_and(|current| current.usable && current.node_id == grant.node_id)
    {
        return error(StatusCode::UNAUTHORIZED, "shim_token_invalid");
    }
    if state.nodes.shim_owner_tenant(&grant.node_id) != Ok(owner_tenant.clone()) {
        return error(StatusCode::FORBIDDEN, "node_tenant_denied");
    }
    match stdout {
        Ok(stdout) => Json(json!({
            "exitCode": 0,
            "stdout": stdout,
            "stderr": "",
        }))
        .into_response(),
        Err("shim_tenant_denied") => error(StatusCode::FORBIDDEN, "shim_tenant_denied"),
        Err(code) => error(StatusCode::SERVICE_UNAVAILABLE, code),
    }
}

async fn read_loom_status(
    core: &loom_core::application::CoreService,
    mission_id: &str,
) -> Result<String, &'static str> {
    let plan = core_value(core, "loom.plan.get", mission_id).await?;
    let tasks = core_value(core, "loom.tasks.list", mission_id).await?;
    let dependencies = core_value(core, "loom.dependencies.list", mission_id).await?;
    let claims = core_value(core, "loom.claims.list", mission_id).await?;
    let evaluated_at = claims.get("evaluatedAt").cloned().unwrap_or(Value::Null);
    let claim_rows = claims.get("claims").cloned().unwrap_or_else(|| json!([]));
    let document = json!({
        "missionId": mission_id,
        "plan": plan,
        "tasks": tasks,
        "dependencies": dependencies,
        "claims": claim_rows,
        "evaluatedAt": evaluated_at,
    });
    let mut text = serde_json::to_string(&document).map_err(|_| "shim_unavailable")?;
    text.push('\n');
    Ok(text)
}

async fn core_value(
    core: &loom_core::application::CoreService,
    method: &str,
    mission_id: &str,
) -> Result<Value, &'static str> {
    let reply = core
        .request(method, json!({"missionId": mission_id}))
        .await
        .map_err(|_| "shim_unavailable")?;
    if reply.error.is_some() {
        return Err("shim_unavailable");
    }
    Ok(reply.result.unwrap_or(Value::Null))
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use loom_protocol::run_bundle::RUN_BUNDLE_VERSION;
    use std::net::Ipv4Addr;

    #[test]
    fn remote_file_query_preserves_foreign_root_but_rejects_escape_before_dispatch() {
        for root in [r"C:\Users\fixture\worktree", "/srv/fixture/worktree"] {
            assert_eq!(
                workspace_query_relative("remote", root, ""),
                Ok(String::new())
            );
            assert_eq!(
                workspace_query_relative("remote", root, "probe.txt"),
                Ok("probe.txt".into())
            );
            assert_eq!(
                workspace_query_relative("remote", root, r"folder\proof.md"),
                Ok("folder/proof.md".into())
            );
            for raw in [
                "../secret",
                r"..\secret",
                "a/../../secret",
                "/etc/passwd",
                r"C:\secret",
                r"C:secret",
                r"\\server\share",
                r"\secret",
                "file:stream",
                "a/.. /secret",
                "a/.../secret",
                "a\0b",
            ] {
                assert_eq!(
                    workspace_query_relative("remote", root, raw),
                    Err("path_rejected"),
                    "{raw:?}"
                );
            }
        }
        let root = std::env::temp_dir().join("loom-query-local");
        let root = root.to_str().unwrap();
        assert_eq!(
            workspace_query_relative("local", root, "probe.txt"),
            loom_protocol::workspace_relative(root, "probe.txt")
        );
        assert_eq!(
            workspace_query_relative("remote", "opaque", &"a".repeat(4097)),
            Err("path_rejected")
        );
        assert_eq!(
            workspace_query_relative("unknown", "opaque", "probe.txt"),
            Err("path_rejected")
        );
    }

    #[tokio::test]
    async fn closing_one_outbound_lane_never_discards_the_other_lanes_receipt() {
        let (urgent_tx, mut urgent_rx) = mpsc::channel(2);
        let (regular_tx, mut regular_rx) = mpsc::channel(2);
        urgent_tx
            .send(Outbound::Text("urgent_receipt".into()))
            .await
            .unwrap();
        regular_tx
            .send(Outbound::Text("administrator_rejected".into()))
            .await
            .unwrap();
        drop(urgent_tx);
        drop(regular_tx);
        assert!(
            matches!(receive_outbound(&mut urgent_rx, &mut regular_rx).await,
            Some(Outbound::Text(text)) if text == "urgent_receipt")
        );
        assert!(
            matches!(receive_outbound(&mut urgent_rx, &mut regular_rx).await,
            Some(Outbound::Text(text)) if text == "administrator_rejected")
        );
        assert!(
            receive_outbound(&mut urgent_rx, &mut regular_rx)
                .await
                .is_none()
        );

        let (urgent_tx, mut urgent_rx) = mpsc::channel(1);
        let (regular_tx, mut regular_rx) = mpsc::channel(1);
        drop(regular_tx);
        // A closed regular lane must not end a still-live urgent lane.
        assert!(
            tokio::time::timeout(
                Duration::from_millis(10),
                receive_outbound(&mut urgent_rx, &mut regular_rx)
            )
            .await
            .is_err()
        );
        urgent_tx.send(Outbound::Pong(vec![7])).await.unwrap();
        assert!(
            matches!(receive_outbound(&mut urgent_rx, &mut regular_rx).await,
            Some(Outbound::Pong(bytes)) if bytes == vec![7])
        );
        drop(urgent_tx);
        assert!(
            receive_outbound(&mut urgent_rx, &mut regular_rx)
                .await
                .is_none()
        );
    }

    /// One private directory for every test Hub's ownership side table. A Hub under
    /// test has an in-memory store, so this is the only durable home it can have.
    fn test_tenant_root() -> &'static std::path::Path {
        static ROOT: OnceLock<std::path::PathBuf> = OnceLock::new();
        ROOT.get_or_init(|| {
            let root = std::fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join("loom-node-tenants-tests");
            loom_core::platform::prepare_private_directory(&root).unwrap();
            root
        })
    }

    fn test_hub() -> Hub {
        let admin = crate::new_token().unwrap();
        let sessions = Arc::new(Sessions::new(&admin).unwrap());
        let hub = Hub::new(sessions, NodeStore::open_ephemeral().unwrap());
        // A hub whose side table has no home refuses to record an ownership that
        // only lives in memory, which is the behaviour the member tests prove; a
        // plain hub gets a real file so the Owner paths keep working as before.
        hub.use_tenant_ledger_file(
            test_tenant_root().join(format!("{}.json", uuid::Uuid::new_v4().simple())),
        )
        .unwrap();
        hub
    }

    #[tokio::test]
    async fn pairing_code_is_single_use_and_administrator_token_is_not_a_node() {
        let admin = crate::new_token().unwrap();
        let sessions = Arc::new(Sessions::new(&admin).unwrap());
        let hub = Hub::new(sessions.clone(), NodeStore::open_ephemeral().unwrap());
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let (code, _) = hub.issue_pairing().await;
        match hub.redeem(&admin, peer).await {
            Err("administrator_rejected") => {}
            Err(code) => panic!("unexpected pairing error {code}"),
            Ok(_) => panic!("administrator token was accepted as a pairing code"),
        }
        let issued = hub.redeem(&code, peer).await.expect("pairing code");
        match hub.redeem(&code, peer).await {
            Err("pairing_invalid") => {}
            Err(code) => panic!("unexpected pairing error {code}"),
            Ok(_) => panic!("pairing code was accepted twice"),
        }
        assert!(sessions.is_administrator(&admin));
        assert!(!sessions.is_administrator(&issued.token));
        assert!(hub.authorize(&issued.node_id, &issued.token).await.is_ok());
        assert_eq!(
            hub.authorize(&issued.node_id, &admin).await,
            Err("administrator_rejected")
        );
        assert!(matches!(
            sessions.authorize_login(&issued.token),
            Err(crate::auth::LoginFailure::Unauthorized)
        ));
        let reopened = Hub::new(sessions, hub.store.clone());
        assert!(
            reopened
                .authorize(&issued.node_id, &issued.token)
                .await
                .is_ok(),
            "node token must survive a new hub on the same store"
        );
    }

    #[tokio::test]
    async fn failed_pairing_is_limited_per_address_and_globally() {
        let hub = test_hub();
        let local = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));
        let other = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2));
        for _ in 0..PAIRING_FAILURES_PER_ADDRESS {
            assert!(matches!(
                hub.redeem("not-a-code", local).await,
                Err("pairing_invalid")
            ));
        }
        let (kept, _) = hub.issue_pairing().await;
        assert!(matches!(
            hub.redeem(&kept, local).await,
            Err("pairing_rate_limited")
        ));
        assert!(
            hub.redeem(&kept, other).await.is_ok(),
            "a different peer can still redeem the code the limited peer did not consume"
        );

        let global = test_hub();
        for index in 0..PAIRING_FAILURES_GLOBAL {
            let peer = IpAddr::V4(Ipv4Addr::new(
                10,
                (index / 256) as u8,
                (index % 256) as u8,
                1,
            ));
            assert!(matches!(
                global.redeem("not-a-code", peer).await,
                Err("pairing_invalid")
            ));
        }
        let fresh = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1));
        assert!(matches!(
            global.redeem("not-a-code", fresh).await,
            Err("pairing_rate_limited")
        ));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_pairing_failures_cannot_exceed_the_limit() {
        let hub = Arc::new(test_hub());
        let peer = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5));
        let burst = PAIRING_FAILURES_PER_ADDRESS + 16;
        let mut tasks = Vec::with_capacity(burst);
        for _ in 0..burst {
            let hub = Arc::clone(&hub);
            tasks.push(tokio::spawn(
                async move { hub.redeem("not-a-code", peer).await },
            ));
        }
        let mut invalid = 0;
        let mut limited = 0;
        for task in tasks {
            match task.await.expect("pairing task") {
                Err("pairing_invalid") => invalid += 1,
                Err("pairing_rate_limited") => limited += 1,
                Ok(_) => panic!("invalid pairing code was accepted"),
                Err(code) => panic!("unexpected pairing result {code}"),
            }
        }
        assert_eq!(invalid, PAIRING_FAILURES_PER_ADDRESS);
        assert_eq!(limited, burst - PAIRING_FAILURES_PER_ADDRESS);
    }

    #[test]
    fn availability_keeps_a_present_path_as_last_seen_when_offline() {
        assert_eq!(cli_availability(false, true, false), "last_seen");
        assert_eq!(cli_availability(false, true, true), "last_seen");
        assert_eq!(cli_availability(true, true, false), "last_seen");
        assert_eq!(cli_availability(true, true, true), "reported");
        assert_eq!(cli_availability(true, false, true), "path_missing");
        assert_eq!(cli_availability(false, false, false), "path_missing");
    }

    #[tokio::test]
    async fn a_missing_node_is_still_waited_for() {
        let hub = test_hub();
        let started = Instant::now();
        let pending = hub
            .try_dispatch(None, "codex-cli", "/work", &[], &RunScope::default(), None)
            .await
            .unwrap();
        assert!(pending.is_none());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn unreported_cli_is_refused_before_node_wait() {
        let hub = test_hub();
        let (node_id, mut frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/opt/codex", true)]).await;
        let started = Instant::now();
        let err = match hub
            .dispatch_for_tenant(
                None,
                "claude-code-cli",
                "/work",
                &["-p".into()],
                None,
                &RunScope::default(),
            )
            .await
        {
            Err(code) => code,
            Ok(_) => panic!("unreported CLI was launched"),
        };
        assert_eq!(err, "node_cli_unreported");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "refusing an unreported CLI waited {:?}",
            started.elapsed()
        );
        assert!(
            frames.try_recv().is_err(),
            "refused launch still queued a frame"
        );
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let node = remote_node(&listed, &node_id);
        assert_eq!(node["activeRunCount"], 0);
        assert_eq!(node["clis"][0]["adapterKind"], "codex-cli");
        assert_eq!(node["clis"][0]["path"], "/opt/codex");
        assert_eq!(node["clis"][0]["availability"], "reported");
        assert!(node["clis"][0]["reportedAt"].as_str().unwrap().len() > 10);
    }

    #[tokio::test]
    async fn omitted_cli_stays_last_seen_with_its_report_time() {
        let hub = test_hub();
        let (node_id, _frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/opt/codex", true)]).await;
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let reported_at = remote_node(&listed, &node_id)["clis"][0]["reportedAt"]
            .as_str()
            .unwrap()
            .to_owned();
        tokio::time::sleep(Duration::from_millis(20)).await;
        let (tx, _rx) = mpsc::channel(2);
        let (cancel_tx, _cancel_rx) = oneshot::channel();
        hub.attach(
            &node_id,
            Outbox {
                tx,
                urgent: None,
                acks: Arc::new(StdMutex::new(HashMap::new())),
            },
            cancel_tx,
            "linux",
            "x86_64",
            Vec::new(),
        )
        .await
        .unwrap();
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let cli = &remote_node(&listed, &node_id)["clis"][0];
        assert_eq!(cli["adapterKind"], "codex-cli");
        assert_eq!(cli["path"], "/opt/codex");
        assert_eq!(cli["pathPresent"], true);
        assert_eq!(cli["reportedAt"], reported_at);
        assert_eq!(cli["availability"], "last_seen");
        assert_ne!(cli["path"], "path_missing");
        let started = Instant::now();
        match hub
            .dispatch_for_tenant(
                None,
                "codex-cli",
                "/work",
                &["exec".into()],
                None,
                &RunScope::default(),
            )
            .await
        {
            Err(code) => assert_eq!(code, "node_cli_unreported"),
            Ok(_) => panic!("omitted CLI was launched"),
        }
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn node_saying_the_path_is_gone_keeps_the_path_string() {
        let hub = test_hub();
        let (node_id, _frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/opt/codex", false)]).await;
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let cli = &remote_node(&listed, &node_id)["clis"][0];
        assert_eq!(cli["path"], "/opt/codex");
        assert_eq!(cli["pathPresent"], false);
        assert_eq!(cli["availability"], "path_missing");
        assert_ne!(cli["path"], "path_missing");
        assert!(cli["reportedAt"].as_str().unwrap().len() > 10);
        match hub
            .dispatch_for_tenant(
                None,
                "codex-cli",
                "/work",
                &["exec".into()],
                None,
                &RunScope::default(),
            )
            .await
        {
            Err(code) => assert_eq!(code, "node_cli_unreported"),
            Ok(_) => panic!("missing path was launched"),
        }
    }

    #[tokio::test]
    async fn revoke_between_hello_and_register_does_not_leave_the_socket() {
        let hub = Arc::new(test_hub());
        let (code, _) = hub.issue_pairing().await;
        let issued = hub
            .redeem(&code, IpAddr::V4(Ipv4Addr::LOCALHOST))
            .await
            .unwrap();
        let gate = Arc::new(AttachGate {
            reached: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        });
        *hub.attach_gate.lock().await = Some(Arc::clone(&gate));
        let node_id = issued.node_id.clone();
        let attaching = Arc::clone(&hub);
        let reached = gate.reached.notified();
        tokio::pin!(reached);
        let join = tokio::spawn(async move {
            let (tx, _rx) = mpsc::channel(2);
            let (cancel_tx, _cancel_rx) = oneshot::channel();
            attaching
                .attach(
                    &node_id,
                    Outbox {
                        tx,
                        urgent: None,
                        acks: Arc::new(StdMutex::new(HashMap::new())),
                    },
                    cancel_tx,
                    "linux",
                    "x86_64",
                    vec![cli_report("codex-cli", "/opt/codex", true)],
                )
                .await
        });
        reached.await;
        hub.revoke(&issued.node_id).await.unwrap();
        gate.release.notify_one();
        assert_eq!(join.await.unwrap(), Err("token_revoked"));
        let inner = hub.inner.lock().await;
        assert!(
            inner
                .nodes
                .get(&issued.node_id)
                .and_then(|node| node.outbound.as_ref())
                .is_none(),
            "revoked hello stayed registered"
        );
    }

    // This owner crosses capability negotiation, dispatch persistence and retry.
    // A pure packet/store owner cannot catch a Start that silently drops a
    // bundle or rereads a later catalog. No process/network/provider is started.
    // Smallest command: cargo test -p loom-web --lib bundle_dispatch
    #[tokio::test]
    async fn bundle_dispatch_requires_capability_and_retries_the_original_snapshot() {
        use loom_protocol::run_bundle::{BundleArtifact, BundleFile};
        let hub = test_hub();
        let (node_id, mut frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/fixture/codex", true)]).await;
        let prompt = b"frozen selected rule";
        let mut bundle = RunBundleV1 {
            version: RUN_BUNDLE_VERSION,
            bundle_id: bundle_id_for("run_snapshot", 1),
            run_id: "run_snapshot".into(),
            attempt: 1,
            agent_id: "member_fixture".into(),
            adapter_kind: "codex-cli".into(),
            selection_revision: "selection1".into(),
            source_skill_root: None,
            digest: String::new(),
            files: vec![BundleFile {
                artifact: BundleArtifact::BootstrapPrompt,
                label: "bootstrap".into(),
                path: "bootstrap.txt".into(),
                bytes: prompt.len(),
                content: STANDARD.encode(prompt),
            }],
        };
        bundle.digest = bundle_digest(&bundle).unwrap();
        let mut scope = RunScope {
            member_id: Some("member_fixture".into()),
            mission_id: Some("mission_fixture".into()),
            frozen_bundle: Some(FrozenMemberBundle {
                bundle,
                manifest: json!({"assets":[]}),
            }),
        };
        let args = vec!["exec".to_string(), "fixture task".to_string()];
        assert!(matches!(
            hub.try_dispatch(None, "codex-cli", "/work", &args, &scope, Some(&node_id))
                .await,
            Err("bundle_version_unsupported")
        ));
        assert!(frames.try_recv().is_err());
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        hub.set_run_bundle_versions(&node_id, generation, vec![RUN_BUNDLE_VERSION])
            .await;
        let (run_id, _result) = hub
            .try_dispatch(None, "codex-cli", "/work", &args, &scope, Some(&node_id))
            .await
            .unwrap()
            .unwrap();
        let first = match frames.recv().await.unwrap() {
            Outbound::Text(text) => match serde_json::from_str::<ServerMessage>(&text).unwrap() {
                ServerMessage::Start {
                    bundle: Some(bundle),
                    attempt: 1,
                    ..
                } => bundle,
                _ => panic!("member dispatch lost its frozen bundle"),
            },
            _ => panic!("expected Start"),
        };
        assert_eq!(first.run_id, run_id);
        assert_eq!(first.files[0].content, STANDARD.encode(prompt));
        let persisted = hub.store.run_bundle(&run_id).unwrap().unwrap();
        assert_eq!(
            persisted.manifest["dispatchScope"]["missionId"],
            "mission_fixture"
        );
        hub.note_rejection(&node_id, generation, &run_id, 1, "legacy_no_process")
            .await;

        // A new catalog value held by the caller never replaces the stored one.
        scope
            .frozen_bundle
            .as_mut()
            .unwrap()
            .bundle
            .selection_revision = "changed".into();
        assert!(matches!(
            hub.try_redispatch(None, &run_id, "codex-cli", "/work", &args, &scope)
                .await,
            Err("bundle_member_mismatch")
        ));
        let changed_args = vec!["exec".to_string(), "changed task".to_string()];
        assert!(matches!(
            hub.try_redispatch(
                None,
                &run_id,
                "codex-cli",
                "/work",
                &changed_args,
                &RunScope::default()
            )
            .await,
            Err("bundle_launch_mismatch")
        ));
        let changed_scope = RunScope {
            mission_id: Some("different_mission".into()),
            ..RunScope::default()
        };
        assert!(matches!(
            hub.try_redispatch(None, &run_id, "codex-cli", "/work", &args, &changed_scope)
                .await,
            Err("bundle_scope_mismatch")
        ));
        let (_run, _result) = hub
            .try_redispatch(
                None,
                &run_id,
                "codex-cli",
                "/work",
                &args,
                &RunScope::default(),
            )
            .await
            .unwrap();
        let retry = match frames.recv().await.unwrap() {
            Outbound::Text(text) => match serde_json::from_str::<ServerMessage>(&text).unwrap() {
                ServerMessage::Start {
                    bundle: Some(bundle),
                    attempt: 2,
                    ..
                } => bundle,
                _ => panic!("retry did not carry the original bundle"),
            },
            _ => panic!("expected retry Start"),
        };
        assert_eq!(retry.files, first.files);
        assert_eq!(retry.selection_revision, first.selection_revision);
        assert_ne!(retry.digest, first.digest); // attempt envelope is distinct
        assert_eq!(
            hub.store.run_bundle(&run_id).unwrap().unwrap().bundle,
            first
        );
        let inherited = hub.store.latest_run_scope(&run_id).unwrap().unwrap();
        assert_eq!(
            inherited,
            (
                Some("member_fixture".into()),
                Some("mission_fixture".into())
            )
        );
        hub.note_rejection(&node_id, generation, &run_id, 2, "legacy_no_process")
            .await;
    }

    // No process or network is started. Exercise the real timeout/store/owner
    // seam, not a replacement fake state machine.
    #[tokio::test]
    async fn legacy_waiter_loss_and_unmatched_rejection_preserve_the_attempt() {
        let hub = test_hub();
        let (node_id, mut frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/fixture/codex", true)]).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        let (run_id, rx) = hub
            .try_dispatch(
                None,
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await
            .unwrap()
            .unwrap();
        frames.recv().await.unwrap();
        assert!(matches!(
            hub.await_legacy_dispatch(run_id.clone(), rx, Duration::from_millis(1))
                .await,
            Err("node_run_timeout")
        ));
        assert!(hub.inner.lock().await.runs.contains_key(&run_id));
        assert!(matches!(
            hub.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::StillRunning { attempt: 1 }
        ));

        let (foreign, _frames) = attach_reports(&hub, Vec::new()).await;
        let foreign_generation = hub.inner.lock().await.nodes[&foreign].generation;
        hub.note_rejection(
            &foreign,
            foreign_generation,
            &run_id,
            1,
            "legacy_no_process",
        )
        .await;
        hub.note_rejection(&node_id, generation, &run_id, 2, "legacy_no_process")
            .await;
        hub.note_rejection(
            &node_id,
            generation.saturating_sub(1),
            &run_id,
            1,
            "legacy_no_process",
        )
        .await;
        hub.note_rejection(&node_id, generation, &run_id, 1, "legacy_start_conflict")
            .await;
        hub.note_rejection(&node_id, generation, &run_id, 1, "legacy_outcome_unknown")
            .await;
        assert!(matches!(
            hub.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::StillRunning { attempt: 1 }
        ));

        // Only an exact, positive no-spawn receipt opens the explicit next try.
        hub.note_rejection(&node_id, generation, &run_id, 1, "legacy_no_process")
            .await;
        let (_id, _rx) = hub
            .try_redispatch(
                None,
                &run_id,
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
            )
            .await
            .unwrap();
        frames.recv().await.unwrap();
        hub.note_rejection(&node_id, generation, &run_id, 1, "legacy_no_process")
            .await;
        assert!(matches!(
            hub.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::StillRunning { attempt: 2 }
        ));
        {
            let mut inner = hub.inner.lock().await;
            fail_node_waiters(&mut inner, &node_id);
            assert_eq!(inner.runs[&run_id].attempt, 2);
        }
        let resumes = hub.reconcile(&node_id, generation, &[]).await;
        assert!(resumes.iter().any(|message| matches!(message,
            ServerMessage::Resume { run_id: id, attempt: 2, .. } if id == &run_id)));
        assert!(matches!(
            hub.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::StillRunning { attempt: 2 }
        ));
    }

    #[tokio::test]
    async fn legacy_no_process_receipt_cannot_override_output_or_a_conflicting_duplicate() {
        let hub = test_hub();
        let (node_id, mut frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/fixture/codex", true)]).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        let (run_id, mut rx) = hub
            .try_dispatch(
                None,
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await
            .unwrap()
            .unwrap();
        frames.recv().await.unwrap();
        for code in [
            "legacy_start_conflict",
            "legacy_start_pending",
            "legacy_attempt_conflict",
        ] {
            hub.note_rejection(&node_id, generation, &run_id, 1, code)
                .await;
            assert!(matches!(
                rx.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
        }
        hub.apply_output(
            &node_id,
            generation,
            &run_id,
            OutputStream::Stdout,
            1,
            &STANDARD.encode(b"owned"),
        )
        .await;
        hub.note_rejection(&node_id, generation, &run_id, 1, "legacy_no_process")
            .await;
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(matches!(
            hub.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::StillRunning { attempt: 1 }
        ));
        hub.apply_exit(&node_id, generation, &run_id, 2, 0).await;
        let outcome = rx.await.unwrap().unwrap();
        assert_eq!(outcome.stdout, b"owned");
        assert_eq!(outcome.exit_code, 0);
        assert!(!hub.inner.lock().await.runs.contains_key(&run_id));
    }

    #[tokio::test]
    async fn legacy_generic_rejection_and_unmatched_unsent_result_never_open_retry() {
        let hub = test_hub();
        let (node_id, mut frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/fixture/codex", true)]).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        let (run_id, _rx) = hub
            .try_dispatch(
                None,
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await
            .unwrap()
            .unwrap();
        frames.recv().await.unwrap();
        for code in [
            "bundle_digest",
            "program_not_allowed",
            "legacy_prepare_failed",
        ] {
            hub.note_rejection(&node_id, generation, &run_id, 1, code)
                .await;
        }
        hub.abandon_unsent(&node_id, generation + 1, &run_id, 1)
            .await;
        hub.abandon_unsent(&node_id, generation, &run_id, 2).await;
        assert!(matches!(
            hub.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::StillRunning { attempt: 1 }
        ));
        // Exercise Sender::send's actual closed-channel, unqueued-value path.
        drop(frames);
        let failed = hub
            .try_dispatch(
                None,
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await;
        assert!(matches!(failed, Err("node_disconnected")));
        assert_eq!(hub.store.running_for_node(&node_id).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn legacy_terminal_ack_is_replayed_from_durable_store_after_a_reopen() {
        let hub = test_hub();
        let (node_id, mut frames) =
            attach_reports(&hub, vec![cli_report("codex-cli", "/fixture/codex", true)]).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        let (run_id, rx) = hub
            .try_dispatch(
                None,
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await
            .unwrap()
            .unwrap();
        frames.recv().await.unwrap();
        hub.apply_exit(&node_id, generation, &run_id, 1, 0).await;
        assert_eq!(rx.await.unwrap().unwrap().exit_code, 0);
        assert!(!hub.inner.lock().await.runs.contains_key(&run_id));
        let reopened = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            hub.store.clone(),
        );
        let (tx, _frames) = mpsc::channel(4);
        let (cancel, _) = oneshot::channel();
        let generation = reopened
            .attach(
                &node_id,
                Outbox {
                    tx,
                    urgent: None,
                    acks: Arc::new(StdMutex::new(HashMap::new())),
                },
                cancel,
                "windows",
                "x86_64",
                Vec::new(),
            )
            .await
            .unwrap();
        for (attempt, alive, sent_seq) in [(2, false, 1), (1, true, 1), (1, false, 2)] {
            let messages = reopened
                .reconcile(
                    &node_id,
                    generation,
                    &[RunReport {
                        run_id: run_id.clone(),
                        attempt,
                        process_alive: alive,
                        sent_seq,
                    }],
                )
                .await;
            assert!(messages.is_empty());
        }
        let messages = reopened
            .reconcile(
                &node_id,
                generation,
                &[RunReport {
                    run_id: run_id.clone(),
                    attempt: 1,
                    process_alive: false,
                    sent_seq: 1,
                }],
            )
            .await;
        assert!(matches!(messages.as_slice(),
            [ServerMessage::Ack { run_id: id, seq: 1 }] if id == &run_id));
        assert!(matches!(
            reopened.store.open_next_attempt(&run_id).unwrap(),
            NextAttempt::NotInterrupted
        ));
    }

    async fn attach_reports(hub: &Hub, clis: Vec<CliReport>) -> (String, mpsc::Receiver<Outbound>) {
        let (code, _) = hub.issue_pairing().await;
        let issued = hub
            .redeem(&code, IpAddr::V4(Ipv4Addr::LOCALHOST))
            .await
            .expect("pair");
        let (tx, rx) = mpsc::channel(4);
        let (cancel_tx, _cancel_rx) = oneshot::channel();
        hub.attach(
            &issued.node_id,
            Outbox {
                tx,
                urgent: None,
                acks: Arc::new(StdMutex::new(HashMap::new())),
            },
            cancel_tx,
            "linux",
            "x86_64",
            clis,
        )
        .await
        .expect("attach");
        (issued.node_id, rx)
    }

    /// The computer transport is routed by capability *and* by the current
    /// connection generation, on the way out and on the way back in.
    #[tokio::test]
    async fn computer_requests_need_an_advertised_capability_and_the_current_generation() {
        use loom_protocol::computer::{
            ComputerCodeV1, ComputerOpV1, ComputerReplyV1, ComputerRequestV1,
        };
        let hub = Arc::new(test_hub());
        let (node_id, mut frames) = attach_reports(&hub, Vec::new()).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        let info = |id: &str| ComputerRequestV1 {
            version: COMPUTER_VERSION,
            request_id: id.to_owned(),
            op: ComputerOpV1::Info {},
            surface: None,
        };

        // Not advertised: refused before a single byte reaches the socket.
        assert_eq!(hub.computer_generation(&node_id).await, None);
        assert_eq!(
            hub.computer_request(
                &node_id,
                generation,
                info("req_1"),
                Duration::from_millis(50)
            )
            .await
            .err(),
            Some("computer_version_unsupported")
        );
        assert!(frames.try_recv().is_err());

        hub.set_computer_versions(&node_id, generation, vec![COMPUTER_VERSION])
            .await;
        assert_eq!(hub.computer_generation(&node_id).await, Some(generation));

        // A stale generation is refused at the sender, not silently sent.
        assert_eq!(
            hub.send_node_message_generation(
                &node_id,
                generation + 9,
                ServerMessage::Computer {
                    request: info("req_2")
                },
                false,
            )
            .await,
            Err("node_connection_changed")
        );
        assert!(frames.try_recv().is_err());

        // Current generation: the request goes out, a reply from a replaced
        // generation is discarded, and the matching one completes the waiter.
        let call = tokio::spawn({
            let hub = Arc::clone(&hub);
            let node_id = node_id.clone();
            async move {
                hub.computer_request(&node_id, generation, info("req_3"), Duration::from_secs(5))
                    .await
            }
        });
        let Some(Outbound::Text(text)) = frames.recv().await else {
            panic!("no computer frame was sent")
        };
        let Ok(ServerMessage::Computer { request: sent }) =
            serde_json::from_str::<ServerMessage>(&text)
        else {
            panic!("the frame was not a computer request")
        };
        assert_eq!(sent.request_id, "req_3");
        assert_eq!(sent.op, ComputerOpV1::Info {});

        hub.handle_computer_reply(
            &node_id,
            generation + 1,
            ComputerReplyV1::refusal("req_3", ComputerCodeV1::Ok),
        )
        .await;
        assert!(
            !call.is_finished(),
            "a reply from a replaced generation completed the waiter"
        );
        hub.handle_computer_reply(
            &node_id,
            generation,
            ComputerReplyV1::refusal("req_3", ComputerCodeV1::Ok),
        )
        .await;
        assert!(call.await.expect("join").is_ok());
        assert!(hub.inner.lock().await.computer_waits.is_empty());
    }

    #[test]
    fn computer_advertised_requires_online_unrevoked_and_declared() {
        assert!(computer_is_advertised(true, false, true));
        assert!(!computer_is_advertised(true, false, false));
        assert!(!computer_is_advertised(false, false, true));
        assert!(!computer_is_advertised(true, true, true));
    }

    #[tokio::test]
    async fn computer_projection_does_not_advertise_from_stale_live_information() {
        let hub = test_hub();
        let (node_id, _frames) = attach_reports(&hub, Vec::new()).await;

        // The online connection has not declared computer yet.
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let node = remote_node(&listed, &node_id);
        assert_eq!(node["status"], "online");
        assert_eq!(node["computer"]["advertised"], false);
        assert_eq!(node["computer"]["version"], json!(COMPUTER_VERSION));

        // The current connection declares the version: the projection follows.
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        hub.set_computer_versions(&node_id, generation, vec![COMPUTER_VERSION])
            .await;
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let node = remote_node(&listed, &node_id);
        assert_eq!(node["status"], "online");
        assert_eq!(node["computer"]["advertised"], true);
        let views = hub.node_views().await.unwrap();
        let view = views
            .iter()
            .find(|(id, _)| id == &node_id)
            .expect("the node is projected");
        assert_eq!(view.1["computer"]["advertised"], true);

        // A stored close leaves the live map carrying the socket and declaration,
        // while the session pair already reads offline: the projection must not
        // advertise from the stale live map.
        let socket_id = generation.to_string();
        assert!(
            hub.store
                .close_device_session(&node_id, &socket_id)
                .unwrap()
        );
        assert_eq!(hub.computer_generation(&node_id).await, Some(generation));
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let node = remote_node(&listed, &node_id);
        assert_eq!(node["status"], "offline");
        assert_eq!(node["computer"]["advertised"], false);
        let single = hub.get_node_for_tenant(None, &node_id).await.unwrap();
        assert_eq!(single["computer"]["advertised"], false);

        // A separate fresh online node, revoked directly in the store while its
        // live socket still declares computer, also cannot advertise.
        let (revoked_id, _revoked_frames) = attach_reports(&hub, Vec::new()).await;
        let generation = hub.inner.lock().await.nodes[&revoked_id].generation;
        hub.set_computer_versions(&revoked_id, generation, vec![COMPUTER_VERSION])
            .await;
        assert!(matches!(
            hub.store.revoke(&revoked_id).unwrap(),
            RevokeResult::Revoked { .. }
        ));
        assert_eq!(hub.computer_generation(&revoked_id).await, Some(generation));
        let listed = hub.list_nodes_for_tenant(None).await.unwrap();
        let node = remote_node(&listed, &revoked_id);
        assert_eq!(node["status"], "offline");
        assert!(node["revokedAt"].as_str().is_some());
        assert_eq!(node["computer"]["advertised"], false);
    }

    /// A completed remote capture reports the same device the node captured.
    ///
    /// The node sends the device with the reply header and the pixels afterwards, in
    /// separate frames. The completion used to rebuild the reply without that device, so
    /// every real remote capture was refused by the provider's shape check while the node
    /// had answered correctly. This pins the device (and the decoded pixels) end to end.
    #[tokio::test]
    #[allow(clippy::clone_on_copy)]
    async fn a_completed_remote_capture_keeps_the_device_and_the_pixels() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD as B64;
        use loom_protocol::computer::{
            ComputerBoundsV1, ComputerCodeV1, ComputerDeviceV1, ComputerFrameChunkV1,
            ComputerFrameHeaderV1, ComputerOpV1, ComputerReplyV1, ComputerRequestV1, chunk_count,
        };
        let hub = Arc::new(test_hub());
        let (node_id, mut frames) = attach_reports(&hub, Vec::new()).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        hub.set_computer_versions(&node_id, generation, vec![COMPUTER_VERSION])
            .await;
        let png = {
            let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
            bytes.extend(std::iter::repeat_n(0x5a, 40));
            bytes
        };
        let device = ComputerDeviceV1 {
            device_id: "sha256:remote-screen".to_owned(),
            platform: "linux-x11".to_owned(),
            bounds: ComputerBoundsV1 {
                x: 0,
                y: 0,
                width: 1280,
                height: 900,
            },
        };
        let chunk_bytes = loom_protocol::computer::MAX_CHUNK_BYTES;
        let header = ComputerFrameHeaderV1 {
            width: 1280,
            height: 900,
            scale_millis: 1000,
            captured_at: 1_700_000_000_000,
            chunk_bytes,
            chunk_count: chunk_count(png.len() as u32, chunk_bytes).unwrap() as u32,
            total_bytes: png.len() as u32,
            mime_type: None,
        };
        let call = tokio::spawn({
            let hub = Arc::clone(&hub);
            let node_id = node_id.clone();
            async move {
                hub.computer_request(
                    &node_id,
                    generation,
                    ComputerRequestV1 {
                        version: COMPUTER_VERSION,
                        request_id: "capture_1".to_owned(),
                        op: ComputerOpV1::Frame {
                            max_width: 4096,
                            max_height: 4096,
                        },
                        surface: None,
                    },
                    Duration::from_secs(5),
                )
                .await
            }
        });
        let Some(Outbound::Text(text)) = frames.recv().await else {
            panic!("no computer frame was sent")
        };
        let Ok(ServerMessage::Computer { request }) = serde_json::from_str::<ServerMessage>(&text)
        else {
            panic!("the frame was not a computer request")
        };
        assert_eq!(request.request_id, "capture_1");
        let mut reply = ComputerReplyV1::refusal("capture_1", ComputerCodeV1::Ok);
        reply.device = Some(device.clone());
        reply.frame = Some(header.clone());
        hub.handle_computer_reply(&node_id, generation, reply).await;
        for (index, slice) in png.chunks(chunk_bytes as usize).enumerate() {
            hub.handle_computer_chunk(
                &node_id,
                generation,
                ComputerFrameChunkV1 {
                    version: COMPUTER_VERSION,
                    request_id: "capture_1".to_owned(),
                    seq: (index as u32) + 1,
                    data: B64.encode(slice),
                },
            )
            .await;
        }
        let outcome = call
            .await
            .expect("join")
            .expect("the completed capture must be delivered");
        assert_eq!(outcome.reply.device.as_ref(), Some(&device));
        assert_eq!(outcome.reply.frame.as_ref(), Some(&header));
        assert_eq!(outcome.png.as_deref(), Some(png.as_slice()));
        assert!(hub.inner.lock().await.computer_waits.is_empty());
    }

    /// The rework's exact interleaving: a caller's connection pre-check passes on
    /// generation `g`, the node then reconnects (and re-advertises computer on the
    /// replacement socket) *before* the request is registered, and the request
    /// still names `g`.
    ///
    /// Registration is the fence. Because the expected generation is compared in
    /// the same critical section that inserts the waiter — and that same value is
    /// what the frame is sent under — the stale request is refused instead of being
    /// re-read as "whatever is current now" and delivered on the replacement
    /// socket. The positive control then proves that same socket still carries a
    /// fresh input, so the zero below cannot pass by delivering nothing at all.
    #[tokio::test]
    async fn an_input_admitted_before_a_reconnect_never_reaches_the_new_socket() {
        use loom_protocol::computer::{
            ComputerCodeV1, ComputerInputV1, ComputerOpV1, ComputerReplyV1, ComputerRequestV1,
        };
        let hub = Arc::new(test_hub());
        let (node_id, mut first_frames) = attach_reports(&hub, Vec::new()).await;
        let first_generation = hub.inner.lock().await.nodes[&node_id].generation;
        hub.set_computer_versions(&node_id, first_generation, vec![COMPUTER_VERSION])
            .await;
        // Step 1 of the race: the provider's own pre-check passes, because the
        // connection it was built for is still the current one right now.
        assert_eq!(
            hub.computer_generation(&node_id).await,
            Some(first_generation)
        );
        // Step 2: the same node reconnects and re-advertises computer on the
        // replacement socket. The request below was admitted for the old one.
        let (tx, mut second_frames) = mpsc::channel(4);
        let (cancel, _cancel_rx) = oneshot::channel();
        let second_generation = hub
            .attach(
                &node_id,
                Outbox {
                    tx,
                    urgent: None,
                    acks: Arc::new(StdMutex::new(HashMap::new())),
                },
                cancel,
                "linux",
                "x86_64",
                Vec::new(),
            )
            .await
            .expect("reconnect");
        assert!(second_generation > first_generation);
        hub.set_computer_versions(&node_id, second_generation, vec![COMPUTER_VERSION])
            .await;
        let input = |id: &str| ComputerRequestV1 {
            version: COMPUTER_VERSION,
            request_id: id.to_owned(),
            op: ComputerOpV1::Input {
                input: ComputerInputV1::Text {
                    text: "a".to_owned(),
                },
            },
            surface: None,
        };
        // Step 3: registered under the old generation, after the reconnect.
        assert_eq!(
            hub.computer_request(
                &node_id,
                first_generation,
                input("req_stale"),
                Duration::from_millis(500)
            )
            .await
            .err(),
            Some("node_connection_changed"),
            "an input admitted for the replaced socket was registered instead of refused"
        );
        // The refusal is total: the replacement receives nothing, the dead socket
        // receives nothing, and no waiter survives to be completed by a later reply.
        assert!(
            tokio::time::timeout(Duration::from_millis(100), second_frames.recv())
                .await
                .is_err(),
            "the replaced connection's input reached the new socket"
        );
        assert!(first_frames.try_recv().is_err());
        assert!(
            hub.inner.lock().await.computer_waits.is_empty(),
            "a refused request left a waiter behind"
        );
        // Positive control: the replacement socket does carry a fresh input, and
        // its own reply completes the call.
        let call = tokio::spawn({
            let hub = Arc::clone(&hub);
            let node_id = node_id.clone();
            async move {
                hub.computer_request(
                    &node_id,
                    second_generation,
                    input("req_fresh"),
                    Duration::from_secs(5),
                )
                .await
            }
        });
        let Some(Outbound::Text(text)) = second_frames.recv().await else {
            panic!("the fresh input was not sent on the new connection")
        };
        let Ok(ServerMessage::Computer { request: sent }) =
            serde_json::from_str::<ServerMessage>(&text)
        else {
            panic!("the frame was not a computer request")
        };
        assert_eq!(sent.request_id, "req_fresh");
        assert!(matches!(sent.op, ComputerOpV1::Input { .. }));
        hub.handle_computer_reply(
            &node_id,
            second_generation,
            ComputerReplyV1::refusal("req_fresh", ComputerCodeV1::Ok),
        )
        .await;
        assert!(
            call.await.expect("join").is_ok(),
            "a fresh input on the current connection must still be delivered"
        );
        assert!(hub.inner.lock().await.computer_waits.is_empty());
    }

    /// A disconnect retires pending computer calls instead of leaving a caller
    /// to wait out a deadline for a socket that is already gone. An input that
    /// was already queued is unconfirmed, not the same result as a call that
    /// never left the Host.
    #[tokio::test]
    async fn detach_marks_a_sent_pending_input_unconfirmed_instead_of_not_sent() {
        use loom_protocol::computer::{ComputerInputV1, ComputerOpV1, ComputerRequestV1};
        let hub = Arc::new(test_hub());
        let (node_id, mut frames) = attach_reports(&hub, Vec::new()).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        hub.set_computer_versions(&node_id, generation, vec![COMPUTER_VERSION])
            .await;
        let call = tokio::spawn({
            let hub = Arc::clone(&hub);
            let node_id = node_id.clone();
            async move {
                hub.computer_request(
                    &node_id,
                    generation,
                    ComputerRequestV1 {
                        version: COMPUTER_VERSION,
                        request_id: "req_pending".to_owned(),
                        op: ComputerOpV1::Input {
                            input: ComputerInputV1::Text {
                                text: "a".to_owned(),
                            },
                        },
                        surface: None,
                    },
                    Duration::from_secs(30),
                )
                .await
            }
        });
        assert!(frames.recv().await.is_some(), "the request was not sent");
        hub.detach(&node_id, generation).await;
        assert_eq!(
            call.await.expect("join").err(),
            Some("computer_input_unconfirmed"),
            "a sent input on a detached node must be unconfirmed, not not-sent"
        );
        assert!(hub.inner.lock().await.computer_waits.is_empty());
    }

    /// The deadline is also after the frame was queued. It must be reported as
    /// an unconfirmed input, never as node_offline/not-sent.
    #[tokio::test]
    async fn an_input_deadline_is_reported_as_unconfirmed_and_is_not_replayed() {
        use loom_protocol::computer::{ComputerInputV1, ComputerOpV1, ComputerRequestV1};
        let hub = Arc::new(test_hub());
        let (node_id, mut frames) = attach_reports(&hub, Vec::new()).await;
        let generation = hub.inner.lock().await.nodes[&node_id].generation;
        hub.set_computer_versions(&node_id, generation, vec![COMPUTER_VERSION])
            .await;
        let call = tokio::spawn({
            let hub = Arc::clone(&hub);
            let node_id = node_id.clone();
            async move {
                hub.computer_request(
                    &node_id,
                    generation,
                    ComputerRequestV1 {
                        version: COMPUTER_VERSION,
                        request_id: "req_timeout".to_owned(),
                        op: ComputerOpV1::Input {
                            input: ComputerInputV1::Text {
                                text: "a".to_owned(),
                            },
                        },
                        surface: None,
                    },
                    Duration::from_millis(50),
                )
                .await
            }
        });
        assert!(frames.recv().await.is_some(), "the request was not sent");
        assert_eq!(
            call.await.expect("join").err(),
            Some("computer_timeout"),
            "a sent input deadline must not be reported as not-sent"
        );
        assert!(
            frames.try_recv().is_err(),
            "a timed-out input must not be replayed"
        );
        assert!(hub.inner.lock().await.computer_waits.is_empty());
    }

    fn cli_report(kind: &str, path: &str, path_present: bool) -> CliReport {
        CliReport {
            adapter_kind: kind.to_owned(),
            path: path.to_owned(),
            version: Some("b3".into()),
            path_present,
            installation_identity: None,
            installation_generation: None,
        }
    }

    fn remote_node<'a>(listed: &'a Value, node_id: &str) -> &'a Value {
        listed["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|node| node["nodeId"] == node_id)
            .unwrap_or_else(|| panic!("missing {node_id} in {listed}"))
    }

    #[tokio::test]
    async fn pairing_code_is_shown_once_and_kept_only_as_its_keyed_digest() {
        let hub = test_hub();
        let (first, first_ttl) = hub.issue_pairing().await;
        let (second, second_ttl) = hub.issue_pairing().await;
        // Only issuance hands out plaintext, so a second issue cannot repeat an
        // earlier code, and neither code loses the lifetime it was issued with.
        assert_ne!(first, second, "an issued code must not be shown again");
        // The TTL a code reports is the one it was issued with: the production
        // ten minutes, or a debug test's shortened knob.
        let issued_ttl = pairing_ttl().as_secs();
        assert_eq!(first_ttl, issued_ttl);
        assert_eq!(second_ttl, issued_ttl);
        {
            let inner = hub.inner.lock().await;
            assert_eq!(inner.pairings.len(), 2, "one digest per issued code");
            for code in [first.as_str(), second.as_str()] {
                let ticket = inner
                    .pairings
                    .get(&keyed_digest(PAIRING_KIND, code))
                    .expect("the keyed digest is the only stored form of a code");
                assert!(
                    ticket.expires_at > Instant::now(),
                    "issued code is still inside its TTL"
                );
                assert!(
                    ticket.expires_at <= Instant::now() + PAIRING_TTL,
                    "no issued code outlives the 10 minute TTL"
                );
                // The Owner's own ticket cannot name a tenant, so the node it
                // pairs stays the Owner's and every member is kept out of it.
                assert_eq!(ticket.owner_tenant_id, None);
            }
        }
        // The caller holds the plaintext; the hub only holds digests, so both
        // codes redeem inside their TTL and using one drops even its digest.
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        hub.redeem(&first, peer).await.expect("pairing code");
        assert_eq!(hub.inner.lock().await.pairings.len(), 1);
        hub.redeem(&second, peer).await.expect("pairing code");
        assert!(
            hub.inner.lock().await.pairings.is_empty(),
            "a redeemed code leaves no digest behind"
        );
        assert!(matches!(
            hub.redeem(&first, peer).await,
            Err("pairing_invalid")
        ));
    }

    #[tokio::test]
    async fn expired_pairing_code_is_rejected_and_its_digest_is_dropped() {
        let hub = test_hub();
        let (code, _) = hub.issue_pairing().await;
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        // Past its expiry the entry is unredeemable and the same sweep the
        // background ticker runs removes it. The clock is written directly so
        // the boundary is proven without sleeping out the 10 minute TTL.
        {
            let mut inner = hub.inner.lock().await;
            inner.pairings.insert(
                keyed_digest(PAIRING_KIND, &code),
                PairingTicket {
                    expires_at: Instant::now() - Duration::from_millis(1),
                    owner_tenant_id: None,
                },
            );
        }
        hub.expire().await;
        assert!(hub.inner.lock().await.pairings.is_empty());
        assert!(matches!(
            hub.redeem(&code, peer).await,
            Err("pairing_invalid")
        ));
    }

    // `allow_insecure_lan` is not a parameter of this gate on purpose: an http
    // LAN listener can never widen the node channel, whatever the config says.
    #[test]
    fn node_channel_transport_admits_loopback_and_a_matching_https_origin() {
        let loopback: SocketAddr = "127.0.0.1:8767".parse().unwrap();
        assert_eq!(
            node_channel_transport(loopback, None, None, None, loopback.ip()),
            Ok(())
        );
        assert_eq!(
            node_channel_transport(
                loopback,
                Some("http://10.1.2.3:8443"),
                Some("evil.example"),
                None,
                loopback.ip()
            ),
            Ok(()),
            "a loopback listener needs neither a public origin nor headers"
        );
        let lan: SocketAddr = "0.0.0.0:8767".parse().unwrap();
        let proxy_peer: IpAddr = "127.0.0.1".parse().unwrap();
        let public_origin = Some("https://loom.trycloudflare.com");
        // The origin has no explicit port, so a client that wrote the default
        // `:443` in `Host` is the same authority.
        for host in ["loom.trycloudflare.com", "loom.trycloudflare.com:443"] {
            assert_eq!(
                node_channel_transport(lan, public_origin, Some(host), public_origin, proxy_peer),
                Ok(()),
                "{host}"
            );
        }
        // A non-browser loom-node/CLI dial sends no `Origin` header at all, so
        // its absence must not reject a `Host` that already names the origin.
        assert_eq!(
            node_channel_transport(
                lan,
                public_origin,
                Some("loom.trycloudflare.com"),
                None,
                proxy_peer
            ),
            Ok(()),
            "a matching Host with no Origin is the loom-node/CLI case"
        );
        // The paired node dials the wss target derived from that same origin.
        assert_eq!(
            connect_target(lan, public_origin).0,
            "wss://loom.trycloudflare.com/api/v1/nodes/connect"
        );
        // An explicit non-default port stays part of the authority.
        assert_eq!(
            node_channel_transport(
                lan,
                Some("https://loom.trycloudflare.com:8443"),
                Some("loom.trycloudflare.com:8443"),
                Some("https://loom.trycloudflare.com:8443"),
                proxy_peer
            ),
            Ok(())
        );
    }

    #[test]
    fn node_channel_transport_refuses_any_off_origin_lan_request() {
        let lan: SocketAddr = "0.0.0.0:8767".parse().unwrap();
        let proxy_peer: IpAddr = "127.0.0.1".parse().unwrap();
        let refused = Err::<(), &'static str>("node_channel_requires_https");
        let public_origin = Some("https://loom.trycloudflare.com");
        for (origin_config, host, request_origin) in [
            // No usable public origin, which is every plain LAN listener.
            (None, Some("loom.trycloudflare.com"), public_origin),
            (Some("   "), Some("loom.trycloudflare.com"), public_origin),
            // An http public origin never qualifies, however well it matches.
            (
                Some("http://loom.trycloudflare.com"),
                Some("loom.trycloudflare.com"),
                Some("http://loom.trycloudflare.com"),
            ),
            (
                Some("http://10.1.2.3:8443"),
                Some("10.1.2.3:8443"),
                Some("http://10.1.2.3:8443"),
            ),
            // A path, userinfo, or query in the origin is not an origin.
            (
                Some("https://loom.trycloudflare.com/api"),
                Some("loom.trycloudflare.com"),
                Some("https://loom.trycloudflare.com/api"),
            ),
            (
                Some("https://user@loom.trycloudflare.com"),
                Some("loom.trycloudflare.com"),
                public_origin,
            ),
            (
                Some("https://loom.trycloudflare.com/?next=1"),
                Some("loom.trycloudflare.com"),
                public_origin,
            ),
            // `Host` has to name that authority.
            (public_origin, Some("evil.example"), public_origin),
            (
                public_origin,
                Some("loom.trycloudflare.com.evil"),
                public_origin,
            ),
            (
                public_origin,
                Some("evil@loom.trycloudflare.com"),
                public_origin,
            ),
            (public_origin, None, public_origin),
            // A non-default port cannot be dropped from `Host`.
            (
                Some("https://loom.trycloudflare.com:8443"),
                Some("loom.trycloudflare.com"),
                Some("https://loom.trycloudflare.com:8443"),
            ),
            // `Origin`, when present, must be that exact origin.
            (
                public_origin,
                Some("loom.trycloudflare.com"),
                Some("https://evil.example"),
            ),
            (
                public_origin,
                Some("loom.trycloudflare.com"),
                Some("https://loom.trycloudflare.com:8443"),
            ),
            // A bare "null" or scheme-less origin is not an origin either.
            (public_origin, Some("loom.trycloudflare.com"), Some("null")),
        ] {
            assert_eq!(
                node_channel_transport(lan, origin_config, host, request_origin, proxy_peer),
                refused,
                "{origin_config:?} {host:?} {request_origin:?}"
            );
        }
    }

    #[test]
    fn node_channel_transport_refuses_a_forged_public_origin_from_a_network_peer() {
        let lan: SocketAddr = "0.0.0.0:8767".parse().unwrap();
        let public_origin = Some("https://loom.trycloudflare.com");
        let host = Some("loom.trycloudflare.com");
        for peer in ["192.0.2.10", "2001:db8::10", "::ffff:192.0.2.10"] {
            let peer: IpAddr = peer.parse().unwrap();
            assert_eq!(
                node_channel_transport(lan, public_origin, host, public_origin, peer),
                Err("node_channel_requires_https"),
                "{peer} can write the same Host/Origin bytes but cannot be the trusted local proxy"
            );
        }
        for peer in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            let peer: IpAddr = peer.parse().unwrap();
            assert_eq!(
                node_channel_transport(lan, public_origin, host, public_origin, peer),
                Ok(()),
                "{peer} is the same-host proxy boundary, including IPv4-mapped loopback"
            );
        }
    }

    #[test]
    fn pairing_code_is_eight_base32_characters_from_five_random_bytes() {
        // RFC 4648 vectors pin every five bit lane of the encoder. The shape of
        // a real code is then the same rule: `^[A-Z2-7]{8}$`.
        assert_eq!(base32_code(b"fooba"), "MZXW6YTB");
        assert_eq!(base32_code(&[0x00; 5]), "AAAAAAAA");
        assert_eq!(base32_code(&[0xff; 5]), "77777777");
        for _ in 0..64 {
            let code = random_pairing_code();
            assert_eq!(code.len(), 8, "{code}");
            assert!(
                code.bytes()
                    .all(|byte| matches!(byte, b'A'..=b'Z' | b'2'..=b'7')),
                "{code} is not ^[A-Z2-7]{{8}}$"
            );
        }
    }

    #[test]
    fn pairing_ttl_is_ten_minutes_and_its_test_knob_is_clamped() {
        if std::env::var("LOOM_TEST_PAIRING_TTL_SECONDS").is_err() {
            assert_eq!(pairing_ttl(), PAIRING_TTL);
        }
        #[cfg(debug_assertions)]
        {
            assert_eq!(test_pairing_ttl(None), None);
            assert_eq!(test_pairing_ttl(Some("")), None);
            assert_eq!(test_pairing_ttl(Some("not-a-number")), None);
            assert_eq!(test_pairing_ttl(Some("-5")), None);
            assert_eq!(test_pairing_ttl(Some("0")), Some(Duration::from_secs(1)));
            assert_eq!(test_pairing_ttl(Some("45")), Some(Duration::from_secs(45)));
            assert_eq!(
                test_pairing_ttl(Some(" 600 ")),
                Some(Duration::from_secs(600))
            );
            assert_eq!(
                test_pairing_ttl(Some("601")),
                Some(Duration::from_secs(600))
            );
            assert_eq!(test_pairing_ttl(Some("999999")), Some(PAIRING_TTL));
        }
    }

    #[test]
    fn prepare_workspace_remote_sources_keep_executor_path_syntax() {
        for source in [
            "/home/loom/fixture/source",
            r"C:\fixture\source",
            r"\\server\share\source",
            r"\\?\C:\fixture\source",
        ] {
            assert!(valid_workspace_source(source, false), "{source}");
        }
        // Deferring host-specific syntax does not remove the executor's gate.
        let worktree = std::env::temp_dir().join("loom-relative-source-rejected");
        assert_eq!(
            loom_protocol::prepare_git_worktree(
                std::path::Path::new("relative-source"),
                &worktree,
                "loom-fixture",
            ),
            Err("invalid_workspace")
        );
    }

    #[test]
    fn prepare_workspace_local_source_keeps_absolute_and_bounded_contract() {
        let source = std::env::temp_dir().join("loom-local-source");
        assert!(valid_workspace_source(&source.to_string_lossy(), true));
        for relative in ["source", ".", "../source"] {
            assert!(!valid_workspace_source(relative, true), "{relative}");
        }
        for local in [false, true] {
            assert!(!valid_workspace_source("", local));
            assert!(!valid_workspace_source("/source\0suffix", local));
            assert!(!valid_workspace_source(&"x".repeat(4097), local));
        }
        #[cfg(windows)]
        assert!(!valid_workspace_source("/home/loom/fixture/source", true));
        #[cfg(unix)]
        assert!(!valid_workspace_source(r"C:\fixture\source", true));
    }

    #[test]
    fn prepare_remote_operation_takes_only_mission_node_and_source_root() {
        let admitted = prepare_remote_params(json!({
            "missionId":"mission_a", "nodeId":"node_b", "sourceRoot": r"C:\fixture\source"
        }))
        .expect("admitted params");
        assert_eq!(admitted.mission_id, "mission_a");
        assert_eq!(admitted.node_id, "node_b");
        assert_eq!(admitted.source_root, r"C:\fixture\source");
        for refused in [
            // The HTTP route's own body is not this operation's params.
            json!({"missionId":"mission_a","nodeId":"node_b","source":r"C:\fixture\source"}),
            json!({"missionId":"mission_a","campId":"thread_c","nodeId":"node_b","sourceRoot":"/srv/source"}),
            json!({"missionId":"mission_a","nodeId":"node_b"}),
            json!({"missionId":"","nodeId":"node_b","sourceRoot":"/srv/source"}),
            json!({"missionId":"mission_a","nodeId":"node\u{0}b","sourceRoot":"/srv/source"}),
            json!(["mission_a", "node_b", "/srv/source"]),
        ] {
            assert!(prepare_remote_params(refused.clone()).is_err(), "{refused}");
        }
    }

    #[test]
    fn an_unknown_node_is_refused_before_any_prepare_work() {
        let store = NodeStore::open_ephemeral().unwrap();
        // A relative root is the interesting case here: it is whatever the remote
        // executor's own platform accepts, and only a local role refuses it.
        let mut request = PrepareWorkspace {
            mission_id: "mission_a".into(),
            camp_id: "thread_c".into(),
            node_id: "node_missing".into(),
            source: "relative/source".into(),
            remote_only: false,
        };
        // The registry answers `None` for a node this Host never paired, and that is
        // exactly the answer the operation refuses instead of preparing anywhere.
        assert_eq!(store.node_role("node_missing").unwrap(), None);
        assert_eq!(
            admit_workspace_prepare(
                &request,
                store.node_role(&request.node_id).unwrap().as_deref()
            ),
            Err((StatusCode::NOT_FOUND, "node_not_found"))
        );
        // A known remote node judges the source root with the executor's own rules.
        assert_eq!(
            admit_workspace_prepare(&request, Some("remote")),
            Ok("remote".into())
        );
        // The same request on this Host would have to name an absolute path.
        assert_eq!(
            admit_workspace_prepare(&request, Some("local")),
            Err((StatusCode::BAD_REQUEST, "invalid_workspace"))
        );
        request.source = std::env::temp_dir().to_string_lossy().into_owned();
        assert_eq!(
            admit_workspace_prepare(&request, Some("local")),
            Ok("local".into())
        );
    }

    /// `missions.workspace.prepareRemote` prepares a remote row and nothing else:
    /// a local node, a node this Host never paired and a revoked node are all
    /// refused before any Git work, never downgraded to a local prepare.
    #[test]
    fn prepare_remote_admits_only_a_live_remote_node() {
        let store = NodeStore::open_ephemeral().unwrap();
        store
            .insert_remote("node_b", "desk-b", &"ab".repeat(32))
            .unwrap();
        let request = PrepareWorkspace {
            mission_id: "mission_a".into(),
            camp_id: "thread_c".into(),
            node_id: "node_b".into(),
            source: "/srv/fixture/source".into(),
            remote_only: true,
        };
        let live = store.active_node_role(&request.node_id).unwrap();
        assert_eq!(
            admit_workspace_prepare(&request, live.as_deref()),
            Ok("remote".into())
        );
        // A local node is a refusal, not a local prepare of a remote root.
        assert_eq!(
            admit_workspace_prepare(&request, Some("local")),
            Err((StatusCode::NOT_FOUND, "node_not_found"))
        );
        assert_eq!(
            admit_workspace_prepare(
                &request,
                store.active_node_role("node_missing").unwrap().as_deref()
            ),
            Err((StatusCode::NOT_FOUND, "node_not_found"))
        );
        // Revocation removes the role the admission reads, so the same node stops
        // answering even though the row and its role string remain stored.
        assert!(matches!(
            store.revoke("node_b").unwrap(),
            RevokeResult::Revoked { .. }
        ));
        assert_eq!(
            store.node_role("node_b").unwrap().as_deref(),
            Some("remote")
        );
        assert_eq!(store.active_node_role("node_b").unwrap(), None);
        assert_eq!(
            admit_workspace_prepare(
                &request,
                store.active_node_role(&request.node_id).unwrap().as_deref()
            ),
            Err((StatusCode::NOT_FOUND, "node_not_found"))
        );
    }

    #[test]
    fn connect_target_uses_public_origin_and_otherwise_warns() {
        let listen: SocketAddr = "127.0.0.1:8767".parse().unwrap();
        let (tunnel, warn) = connect_target(listen, Some("https://loom.trycloudflare.com"));
        assert_eq!(tunnel, "wss://loom.trycloudflare.com/api/v1/nodes/connect");
        assert!(!warn);
        let (lan, warn) = connect_target(listen, Some("http://10.1.2.3:8443"));
        assert_eq!(lan, "ws://10.1.2.3:8443/api/v1/nodes/connect");
        assert!(!warn);
        let (fallback, warn) = connect_target(listen, None);
        assert_eq!(fallback, "ws://127.0.0.1:8767/api/v1/nodes/connect");
        assert!(warn);
        let v6: SocketAddr = "[::1]:8767".parse().unwrap();
        let (loopback, warn) = connect_target(v6, Some("  "));
        assert_eq!(loopback, "ws://[::1]:8767/api/v1/nodes/connect");
        assert!(warn);
    }

    /// A Hub over an in-memory node store and a *real* private ownership side
    /// table, so a test can prove an ownership binding outlives the Hub that
    /// wrote it. The directory is private and removed when the fixture drops.
    struct TenantFixture {
        root: std::path::PathBuf,
        hub: Arc<Hub>,
        peer: IpAddr,
    }

    impl Drop for TenantFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    impl TenantFixture {
        fn ledger_path(&self) -> std::path::PathBuf {
            self.root.join(TENANT_LEDGER_FILE)
        }

        fn ledger_document(&self) -> Value {
            let text = std::fs::read_to_string(self.ledger_path()).expect("ownership side table");
            serde_json::from_str(&text).expect("ownership side table is JSON")
        }

        /// One pairing code for `tenant_id`, redeemed by the node it pairs, then
        /// registered with its hello: the whole path a real node walks.
        async fn pair_and_attach(
            &self,
            tenant_id: Option<&str>,
            clis: Vec<CliReport>,
        ) -> (Issued, mpsc::Receiver<Outbound>) {
            let (code, _) = self
                .hub
                .create_pairing_ticket_for_tenant(tenant_id)
                .await
                .expect("mint one ticket");
            let issued = self.hub.redeem(&code, self.peer).await.expect("pair");
            let (tx, rx) = mpsc::channel(8);
            let (cancel_tx, _cancel_rx) = oneshot::channel();
            self.hub
                .attach(
                    &issued.node_id,
                    Outbox {
                        tx,
                        urgent: None,
                        acks: Arc::new(StdMutex::new(HashMap::new())),
                    },
                    cancel_tx,
                    "linux",
                    "x86_64",
                    clis,
                )
                .await
                .expect("attach");
            (issued, rx)
        }
    }

    fn tenant_fixture() -> TenantFixture {
        let root = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "loom-node-tenants-{}",
                uuid::Uuid::new_v4().simple()
            ));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let hub = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            NodeStore::open_ephemeral().unwrap(),
        );
        hub.use_tenant_ledger_file(root.join(TENANT_LEDGER_FILE))
            .expect("install the ownership side table");
        TenantFixture {
            root,
            hub: Arc::new(hub),
            peer: IpAddr::V4(Ipv4Addr::LOCALHOST),
        }
    }

    async fn security_state(
        fixture: &TenantFixture,
    ) -> (WebState, Vec<tokio::task::JoinHandle<anyhow::Result<()>>>) {
        let mut jobs = Vec::new();
        let core = security_core(
            &fixture.root.join("owner"),
            "owner_mission",
            "OWNER_SECRET",
            &mut jobs,
        )
        .await;
        let member_core = security_core(
            &fixture.root.join("member"),
            "member_mission",
            "MEMBER_STATUS",
            &mut jobs,
        )
        .await;
        let (identities, _) = crate::identity_store::IdentityStore::open(
            &fixture.root.join("identity"),
            false,
            None,
            None,
        )
        .unwrap();
        identities
            .claim_owner_github("12345", "test-owner", None, None, None)
            .unwrap();
        let invite = identities
            .create_invite(
                crate::auth::CLOUD_OWNER_ID,
                "node test".into(),
                3600,
                None,
                None,
            )
            .unwrap();
        let member = identities
            .redeem_invite_with_password(
                &invite.token,
                "Member",
                "node-member",
                "node-test-password-123!",
            )
            .unwrap();
        let events = crate::EventLog::new("security-test");
        let tenants = Arc::new(crate::tenants::TenantManager::new(
            core.clone(),
            events.clone(),
            fixture.root.clone(),
            fixture.root.join("missing-tenant-executable"),
            "security-test".into(),
        ));
        tenants
            .install_test_tenant(crate::tenants::TenantHandle {
                user_id: member.id,
                core: crate::tenants::TenantCore::Embedded(member_core),
                events: crate::EventLog::new("member-test"),
                data_dir: fixture.root.join("member/data"),
            })
            .await;
        let sessions = fixture.hub.sessions.read().unwrap().clone();
        let state = WebState {
            agents: crate::computer_agent::AgentGrants::with_core(&fixture.root, 0, core.clone()),
            computer: Arc::new(crate::computer::Computer::from_env()),
            builtin_computer: Arc::new(crate::builtin_computer::BuiltinComputer::new(
                &fixture.root,
            )),
            node_computers: Arc::new(crate::computer::NodeComputers::new()),
            native_discovery: Arc::new(crate::native_discovery::NativeDiscovery::from_env()),
            core,
            channels: None,
            updates: None,
            sessions: sessions.clone(),
            network: Arc::new(
                crate::network::Network::new("127.0.0.1:12345".parse().unwrap(), None).unwrap(),
            ),
            assets: fixture.root.clone(),
            cached_assets: Arc::new(HashMap::new()),
            epoch: "security-test".into(),
            requests: Arc::new(tokio::sync::Semaphore::new(4)),
            uploads: Arc::new(tokio::sync::Semaphore::new(1)),
            upload_attempts: Arc::new(crate::uploads::Attempts::default()),
            files: Arc::new(crate::resources::Handles::default()),
            downloads: Arc::new(crate::downloads::Downloads::new().unwrap()),
            nodes: fixture.hub.clone(),
            multiuser: Arc::new(
                crate::multiuser::Multiuser::open(&fixture.root, sessions).unwrap(),
            ),
            events,
            identities: Arc::new(identities),
            mail_jobs: Arc::new(tokio::sync::Semaphore::new(1)),
            mail_config: Arc::new(crate::mail_config::MailConfigStore::open(&fixture.root)),
            oauth: Arc::new(crate::oauth::OAuthManager::new(
                crate::oauth::OAuthConfig::from_env(),
            )),
            tenants,
            deployment: crate::Deployment::Personal,
        };
        (state, jobs)
    }

    async fn security_core(
        root: &FsPath,
        mission_id: &str,
        goal: &str,
        jobs: &mut Vec<tokio::task::JoinHandle<anyhow::Result<()>>>,
    ) -> loom_core::application::CoreService {
        let data_dir = root.join("data");
        loom_core::platform::prepare_private_directory(&data_dir).unwrap();
        let (core, runner) = loom_core::application::embedded(
            loom_core::application::CoreConfig {
                data_dir: data_dir.clone(),
                skill_library_root: root.join("skills"),
                runtime_camp_files_root: loom_core::storage_layout::server_runtime_root(&data_dir)
                    .unwrap(),
                mcp_config_path: Some(root.join("mcp.json")),
                require_existing_authority: false,
                automation_scheduler_control: None,
                removed_skill_project_roots: Default::default(),
            },
            Arc::new(loom_core::runtime_discovery::RuntimeSearchEnvironment::capture_initial()),
        )
        .unwrap();
        jobs.push(tokio::spawn(runner.run()));
        tokio::time::timeout(Duration::from_secs(60), core.wait_ready())
            .await
            .unwrap()
            .unwrap();
        let connection = rusqlite::Connection::open(data_dir.join("loom.sqlite")).unwrap();
        connection.busy_timeout(Duration::from_secs(5)).unwrap();
        connection
            .create_scalar_function(
                "loom_runtime_camp_files_root",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
                |_| Ok(String::new()),
            )
            .unwrap();
        connection
            .create_scalar_function(
                "loom_runtime_camp_files_root_identity_digest",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
                |_| Ok(String::new()),
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO camp(id,title,project_binding_kind,project_path,created_at,updated_at)
             VALUES(?1,'Node security test','quick_chat','',?2,?2)",
                rusqlite::params![mission_id, "2026-01-01T00:00:00Z"],
            )
            .unwrap();
        connection.execute(
            "INSERT INTO mission(id,number,camp_id,title,description,status,created_at,updated_at)
             VALUES(?1,1,?1,'Node mission','','not_started',?2,?2)",
            rusqlite::params![mission_id, "2026-01-01T00:00:00Z"],
        ).unwrap();
        connection.execute(
            "INSERT INTO loom_plan(plan_id,mission_id,goal,acceptance_criteria_json,created_at,revision)
             VALUES(?1,?1,?2,'[]',?3,1)",
            rusqlite::params![mission_id, goal, "2026-01-01T00:00:00Z"],
        ).unwrap();
        core
    }

    async fn shim_response(state: &WebState, token: &str) -> Response {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        shim(
            State(state.clone()),
            headers,
            Ok(Json(ShimRequest {
                args: vec!["loom".into(), "status".into()],
            })),
        )
        .await
    }

    fn issue_shim(hub: &Hub, node_id: &str, mission_id: &str) -> String {
        let run_id = format!("run_t{}", uuid::Uuid::new_v4().simple());
        hub.store
            .begin_dispatch(&run_id, 1, node_id, "codex-cli")
            .unwrap();
        hub.bind_shim(
            &run_id,
            1,
            node_id,
            &RunScope {
                mission_id: Some(mission_id.into()),
                member_id: None,
                frozen_bundle: None,
            },
        )
        .unwrap()
    }

    #[tokio::test]
    async fn shim_and_exec_never_read_the_owner_core_for_a_member_node() {
        let fixture = tenant_fixture();
        let (state, jobs) = security_state(&fixture).await;
        let member = state
            .identities
            .list_users()
            .into_iter()
            .find(|user| user.role == crate::identity_store::UserRole::Member)
            .unwrap();
        let (issued, _frames) = fixture.pair_and_attach(Some(&member.id), Vec::new()).await;
        let forbidden = issue_shim(&fixture.hub, &issued.node_id, "owner_mission");
        let response = shim_response(&state, &forbidden).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(response.into_body(), MAX_FRAME)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("OWNER_SECRET"));

        state.sessions.enable();
        let ticket = state.sessions.login_ticket_for_user(&member.id).unwrap();
        let grant = state.sessions.authorize_ticket(&ticket).unwrap();
        let (_, session) = state.sessions.issue_ticket(grant, "a".repeat(64)).unwrap();
        let response = exec(
            State(state.clone()),
            Extension(session.clone()),
            Ok(Json(ExecRequest {
                runtime: "codex-cli".into(),
                cwd: "/work".into(),
                args: Vec::new(),
                run_id: None,
                mission_id: Some("owner_mission".into()),
                member_id: None,
            })),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = exec(
            State(state.clone()),
            Extension(session),
            Ok(Json(ExecRequest {
                runtime: "codex-cli".into(),
                cwd: "/work".into(),
                args: Vec::new(),
                run_id: None,
                mission_id: Some("member_mission".into()),
                member_id: Some("foreign_member".into()),
            })),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            fixture
                .hub
                .store
                .running_for_node(&issued.node_id)
                .unwrap()
                .len(),
            1,
            "exec must refuse before writing a dispatch or credential"
        );

        assert_eq!(
            shim_response(&state, &issued.token).await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            shim_response(&state, &state.sessions.administrator_token())
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        let own = issue_shim(&fixture.hub, &issued.node_id, "member_mission");
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {own}").parse().unwrap(),
        );
        assert_eq!(
            shim(
                State(state.clone()),
                headers,
                Ok(Json(ShimRequest {
                    args: vec!["loom".into(), "status".into(), "owner_mission".into()],
                }))
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert!(
            serde_json::from_value::<ShimRequest>(json!({
                "args":["loom","status"], "missionId":"owner_mission", "tenantId":"owner",
            }))
            .is_err()
        );
        let response = shim_response(&state, &own).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), MAX_FRAME)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body["stdout"].as_str().unwrap().contains("MEMBER_STATUS"));
        assert!(!body["stdout"].as_str().unwrap().contains("OWNER_SECRET"));

        let (owner_node, _owner_frames) = fixture.pair_and_attach(None, Vec::new()).await;
        let owner_token = issue_shim(&fixture.hub, &owner_node.node_id, "owner_mission");
        let response = shim_response(&state, &owner_token).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), MAX_FRAME)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains("OWNER_SECRET"));
        fixture
            .hub
            .revoke_node_for_tenant(Some(&member.id), &issued.node_id)
            .await
            .unwrap();
        assert_eq!(
            shim_response(&state, &own).await.status(),
            StatusCode::UNAUTHORIZED
        );
        for job in jobs {
            job.abort();
            let _ = job.await;
        }
    }

    #[tokio::test]
    async fn shim_refuses_missing_corrupt_or_deleted_ownership() {
        let fixture = tenant_fixture();
        let (state, jobs) = security_state(&fixture).await;
        let member = state
            .identities
            .list_users()
            .into_iter()
            .find(|user| user.role == crate::identity_store::UserRole::Member)
            .unwrap();
        let (issued, _frames) = fixture.pair_and_attach(Some(&member.id), Vec::new()).await;
        let token = issue_shim(&fixture.hub, &issued.node_id, "member_mission");
        let ledger = std::fs::read(fixture.ledger_path()).unwrap();
        for damaged in [
            None,
            Some(b"not JSON".as_slice()),
            Some(b"{\"version\":1,\"nodes\":{}}".as_slice()),
            Some(b"{\"version\":1,\"nodes\":{\"node_owner\":{}}}".as_slice()),
        ] {
            match damaged {
                None => std::fs::remove_file(fixture.ledger_path()).unwrap(),
                Some(bytes) => atomic_write_private_bytes(&fixture.ledger_path(), bytes).unwrap(),
            }
            assert_eq!(
                shim_response(&state, &token).await.status(),
                StatusCode::FORBIDDEN
            );
            atomic_write_private_bytes(&fixture.ledger_path(), &ledger).unwrap();
        }
        state
            .identities
            .delete_user(&member.id, crate::auth::CLOUD_OWNER_ID)
            .unwrap();
        assert_eq!(
            shim_response(&state, &token).await.status(),
            StatusCode::FORBIDDEN
        );
        for job in jobs {
            job.abort();
            let _ = job.await;
        }
    }

    #[tokio::test]
    async fn tenant_cascade_revokes_online_offline_runs_and_keeps_tombstones_on_retry() {
        let fixture = tenant_fixture();
        let (state, jobs) = security_state(&fixture).await;
        let member = state
            .identities
            .list_users()
            .into_iter()
            .find(|user| user.role == crate::identity_store::UserRole::Member)
            .unwrap();
        let (online, _frames) = fixture.pair_and_attach(Some(&member.id), Vec::new()).await;
        let (offline, _frames) = fixture.pair_and_attach(Some(&member.id), Vec::new()).await;
        let (other, _frames) = fixture
            .pair_and_attach(Some("another_member"), Vec::new())
            .await;
        let (owner, _frames) = fixture.pair_and_attach(None, Vec::new()).await;
        let generation = fixture.hub.inner.lock().await.nodes[&offline.node_id].generation;
        fixture.hub.detach(&offline.node_id, generation).await;
        let online_token = issue_shim(&fixture.hub, &online.node_id, "member_mission");
        let offline_token = issue_shim(&fixture.hub, &offline.node_id, "member_mission");
        let generation = fixture.hub.inner.lock().await.nodes[&online.node_id].generation;
        fixture
            .hub
            .set_computer_versions(&online.node_id, generation, vec![COMPUTER_VERSION])
            .await;
        let device = state
            .node_computers
            .for_node(&state.nodes, &online.node_id)
            .await
            .unwrap();
        let ledger = fixture.ledger_document();
        let (late_code, _) = fixture
            .hub
            .create_pairing_ticket_for_tenant(Some(&member.id))
            .await
            .unwrap();
        state.sessions.enable();
        for _ in 0..2 {
            assert_eq!(revoke_all_nodes_for_tenant(&state, &member.id).await, Ok(2));
            for token in [&online_token, &offline_token] {
                assert!(
                    !fixture
                        .hub
                        .store
                        .run_grant(&digest_hex_kind(RUN_KIND, token))
                        .unwrap()
                        .unwrap()
                        .usable
                );
            }
            for issued in [&online, &offline] {
                assert_eq!(
                    fixture.hub.authorize(&issued.node_id, &issued.token).await,
                    Err("token_revoked")
                );
                assert!(
                    fixture
                        .hub
                        .store
                        .running_for_node(&issued.node_id)
                        .unwrap()
                        .is_empty()
                );
                assert_eq!(
                    fixture
                        .hub
                        .node_owner_tenant(&issued.node_id)
                        .unwrap()
                        .as_deref(),
                    Some(member.id.as_str())
                );
                assert!(
                    !fixture
                        .hub
                        .node_ownership()
                        .unwrap()
                        .reaches(None, &issued.node_id)
                );
                assert!(
                    fixture.hub.inner.lock().await.nodes[&issued.node_id]
                        .outbound
                        .is_none()
                );
            }
            assert_eq!(fixture.ledger_document(), ledger);
            assert!(
                fixture
                    .hub
                    .authorize(&other.node_id, &other.token)
                    .await
                    .is_ok()
            );
            assert!(
                fixture
                    .hub
                    .authorize(&owner.node_id, &owner.token)
                    .await
                    .is_ok()
            );
        }
        assert_eq!(
            fixture.hub.redeem(&late_code, fixture.peer).await.err(),
            Some("pairing_invalid")
        );
        let ticket = state.sessions.login_ticket_for_user(&member.id).unwrap();
        let grant = state.sessions.authorize_ticket(&ticket).unwrap();
        let (_, session) = state.sessions.issue_ticket(grant, "b".repeat(64)).unwrap();
        let sessions = state.sessions.clone();
        assert_eq!(
            tokio::task::spawn_blocking(move || device.status(&sessions, &session))
                .await
                .unwrap()
                .err(),
            Some("computer_unavailable")
        );
        for job in jobs {
            job.abort();
            let _ = job.await;
        }
    }

    #[tokio::test]
    async fn a_live_frame_deadline_expires_and_old_generation_cleanup_is_fenced() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        let old = fixture.hub.inner.lock().await.nodes[&issued.node_id].generation;
        let mut silent = futures_util::stream::pending::<Result<Message, std::io::Error>>();
        assert!(
            next_live_frame(
                &mut silent,
                tokio::time::Instant::now() + Duration::from_millis(5)
            )
            .await
            .is_err()
        );
        let (tx, _rx) = mpsc::channel(8);
        let (cancel, _cancel_rx) = oneshot::channel();
        let new = fixture
            .hub
            .attach(
                &issued.node_id,
                Outbox {
                    tx,
                    urgent: None,
                    acks: Arc::new(StdMutex::new(HashMap::new())),
                },
                cancel,
                "linux",
                "x86_64",
                Vec::new(),
            )
            .await
            .unwrap();
        assert!(new > old);
        fixture.hub.detach(&issued.node_id, old).await;
        assert!(fixture.hub.current_connection(&issued.node_id, new).await);
        let mut pong =
            futures_util::stream::iter([Ok::<_, std::io::Error>(Message::Pong(Vec::new().into()))]);
        assert!(matches!(
            next_live_frame(
                &mut pong,
                tokio::time::Instant::now() + Duration::from_secs(1)
            )
            .await,
            Ok(Some(Ok(Message::Pong(_))))
        ));
        fixture.hub.detach(&issued.node_id, new).await;
        assert!(!fixture.hub.current_connection(&issued.node_id, new).await);
    }

    #[tokio::test]
    async fn an_authenticated_silent_websocket_is_closed_by_liveness_timeout() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let fixture = tenant_fixture();
        let (code, _) = fixture
            .hub
            .create_pairing_ticket_for_tenant(Some("member_a"))
            .await
            .unwrap();
        let issued = fixture.hub.redeem(&code, fixture.peer).await.unwrap();
        let hub = fixture.hub.clone();
        let app = axum::Router::new().route(
            "/socket",
            axum::routing::get(move |upgrade: WebSocketUpgrade| {
                let hub = hub.clone();
                async move {
                    upgrade.on_upgrade(move |socket| async move {
                        hub.handle_with_liveness(
                            socket,
                            IpAddr::V4(Ipv4Addr::LOCALHOST),
                            Duration::from_millis(100),
                        )
                        .await;
                    })
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
        client.write_all(format!("GET /socket HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").as_bytes()).await.unwrap();
        let mut response = Vec::new();
        while !response.ends_with(b"\r\n\r\n") {
            response.push(client.read_u8().await.unwrap());
            assert!(response.len() < 4096);
        }
        assert!(String::from_utf8_lossy(&response).starts_with("HTTP/1.1 101"));
        let hello = json!({"type":"hello", "nodeId":issued.node_id, "token":issued.token,
            "os":"linux", "arch":"x86_64", "clis":[], "runs":[]})
        .to_string();
        let mask = [1_u8, 2, 3, 4];
        let mut frame = vec![0x81];
        if hello.len() < 126 {
            frame.push(0x80 | hello.len() as u8);
        } else {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(hello.len() as u16).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        frame.extend(
            hello
                .bytes()
                .enumerate()
                .map(|(index, byte)| byte ^ mask[index % 4]),
        );
        client.write_all(&frame).await.unwrap();
        let text = tokio::time::timeout(Duration::from_secs(2), async {
            let opcode = client.read_u8().await.unwrap();
            assert_eq!(opcode & 0x0f, 1);
            let length = client.read_u8().await.unwrap() & 0x7f;
            let length = if length == 126 {
                client.read_u16().await.unwrap() as usize
            } else {
                length as usize
            };
            let mut text = vec![0; length];
            client.read_exact(&mut text).await.unwrap();
            String::from_utf8(text).unwrap()
        })
        .await
        .unwrap();
        assert!(text.contains("welcome"));
        let closed = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let mut bytes = [0; 512];
                match client.read(&mut bytes).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "silent authenticated socket must close");
        assert!(
            fixture.hub.inner.lock().await.nodes[&issued.node_id]
                .outbound
                .is_none()
        );
        server.abort();
        let _ = server.await;
    }

    fn node_count(listed: &Value) -> usize {
        listed["nodes"].as_array().expect("nodes array").len()
    }

    /// A node a member paired belongs to that member and to no one else: the Owner
    /// reaches only its own nodes, in both directions.
    #[tokio::test]
    async fn a_member_paired_node_is_reachable_only_by_that_member() {
        let fixture = tenant_fixture();
        let (issued, mut frames) = fixture
            .pair_and_attach(
                Some("member_a"),
                vec![cli_report("codex-cli", "/opt/codex", true)],
            )
            .await;
        let node_id = issued.node_id.clone();

        // The Owner's own view is the Owner's nodes: a node a member paired is
        // not in it, and the Owner cannot name, read, revoke or execute on it.
        let owner_list = fixture.hub.list_nodes_for_tenant(None).await.unwrap();
        assert_eq!(node_count(&owner_list), 0);
        assert_eq!(
            fixture.hub.get_node_for_tenant(None, &node_id).await.err(),
            Some("node_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .assert_node_owned_by_tenant(None, &node_id)
                .await,
            Err("node_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .revoke_node_for_tenant(None, &node_id)
                .await
                .err(),
            Some("node_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .try_dispatch(
                    None,
                    "codex-cli",
                    "/work",
                    &[],
                    &RunScope::default(),
                    Some(&node_id),
                )
                .await
                .err(),
            Some("node_not_found")
        );
        // ... and the Owner's unpinned pool never selects it either.
        assert!(
            fixture
                .hub
                .try_dispatch(None, "codex-cli", "/work", &[], &RunScope::default(), None)
                .await
                .unwrap()
                .is_none(),
            "the Owner's unpinned dispatch selected a member's node"
        );
        // A member sees exactly its own node.
        let member_list = fixture
            .hub
            .list_nodes_for_tenant(Some("member_a"))
            .await
            .unwrap();
        assert_eq!(node_count(&member_list), 1);
        assert_eq!(member_list["nodes"][0]["nodeId"], node_id.as_str());
        assert_eq!(member_list["nodes"][0]["ownerTenantId"], "member_a");
        // Another member sees nothing and cannot name, read or reach it.
        let other_list = fixture
            .hub
            .list_nodes_for_tenant(Some("member_b"))
            .await
            .unwrap();
        assert_eq!(node_count(&other_list), 0);
        assert_eq!(
            fixture
                .hub
                .get_node_for_tenant(Some("member_b"), &node_id)
                .await
                .err(),
            Some("node_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .get_node_for_tenant(Some("member_a"), &node_id)
                .await
                .unwrap()["ownerTenantId"],
            "member_a"
        );
        assert_eq!(
            fixture
                .hub
                .assert_node_owned_by_tenant(Some("member_b"), &node_id)
                .await,
            Err("node_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .assert_node_owned_by_tenant(Some("member_a"), &node_id)
                .await,
            Ok(())
        );

        // Execution follows the same rule, pinned and unpinned.
        let (run_id, _rx) = fixture
            .hub
            .try_dispatch(
                Some("member_a"),
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(
            frames.try_recv().is_ok(),
            "member A's Start reached its own node"
        );
        assert_eq!(
            fixture
                .hub
                .try_dispatch(
                    Some("member_b"),
                    "codex-cli",
                    "/work",
                    &[],
                    &RunScope::default(),
                    Some(&node_id),
                )
                .await
                .err(),
            Some("node_not_found")
        );
        assert!(
            frames.try_recv().is_err(),
            "the refused dispatch queued nothing on member A's node"
        );
        // The unpinned pool is the member's own nodes, so the second member
        // never selects A's machine.
        assert!(
            fixture
                .hub
                .try_dispatch(
                    Some("member_b"),
                    "codex-cli",
                    "/work",
                    &[],
                    &RunScope::default(),
                    None,
                )
                .await
                .unwrap()
                .is_none(),
            "member B's unpinned dispatch selected another tenant's node"
        );
        // The run belongs to A, and both bindings are on disk.
        assert_eq!(
            fixture.hub.run_owner_tenant(&run_id).unwrap().as_deref(),
            Some("member_a")
        );
        // The run id says it can only be a member's, and its tenant is read from
        // the node it ran on, so the side table holds no run entry to lose.
        assert!(is_member_run_id(&run_id));
        let document = fixture.ledger_document();
        assert_eq!(
            document["nodes"][node_id.as_str()]["ownerTenantId"],
            "member_a"
        );
        assert!(document.get("runs").is_none());
    }

    /// A node the Owner paired stays the Owner's and no member reaches it. This is
    /// also the rule for every node that predates ownership being recorded.
    #[tokio::test]
    async fn an_owner_paired_node_stays_the_owners_and_every_member_is_refused() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture
            .pair_and_attach(None, vec![cli_report("codex-cli", "/opt/codex", true)])
            .await;
        let node_id = issued.node_id.clone();
        let owner_list = fixture.hub.list_nodes_for_tenant(None).await.unwrap();
        assert_eq!(
            remote_node(&owner_list, &node_id)["ownerTenantId"],
            Value::Null
        );
        for tenant in ["member_a", "member_b"] {
            assert_eq!(
                node_count(
                    &fixture
                        .hub
                        .list_nodes_for_tenant(Some(tenant))
                        .await
                        .unwrap()
                ),
                0
            );
            assert_eq!(
                fixture
                    .hub
                    .get_node_for_tenant(Some(tenant), &node_id)
                    .await
                    .err(),
                Some("node_not_found")
            );
            assert_eq!(
                fixture
                    .hub
                    .assert_node_owned_by_tenant(Some(tenant), &node_id)
                    .await,
                Err("node_not_found")
            );
            assert_eq!(
                fixture
                    .hub
                    .revoke_node_for_tenant(Some(tenant), &node_id)
                    .await
                    .err(),
                Some("node_not_found")
            );
            assert_eq!(
                fixture
                    .hub
                    .try_dispatch(
                        Some(tenant),
                        "codex-cli",
                        "/work",
                        &[],
                        &RunScope::default(),
                        Some(&node_id),
                    )
                    .await
                    .err(),
                Some("node_not_found")
            );
        }
        // Every refused revoke left the Owner's node paired and live.
        assert_eq!(
            fixture
                .hub
                .assert_node_owned_by_tenant(None, &node_id)
                .await,
            Ok(())
        );
        assert!(
            fixture
                .hub
                .revoke_node_for_tenant(None, &node_id)
                .await
                .is_ok()
        );
        assert_eq!(
            fixture
                .hub
                .assert_node_owned_by_tenant(None, &node_id)
                .await,
            Err("node_not_found")
        );
    }

    /// Ownership is the node's, not the token's: a node token only ever proves its
    /// own node, and a new Hub is not allowed to promote a member's node.
    #[tokio::test]
    async fn a_member_node_stays_the_members_across_a_new_hub() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        assert!(
            fixture
                .hub
                .authorize(&issued.node_id, &issued.token)
                .await
                .is_ok()
        );
        let reopened = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            fixture.hub.store.clone(),
        );
        reopened
            .use_tenant_ledger_file(fixture.ledger_path())
            .unwrap();
        // A fresh Hub reads ownership from the private file, not from memory.
        assert_eq!(
            reopened
                .node_owner_tenant(&issued.node_id)
                .unwrap()
                .as_deref(),
            Some("member_a")
        );
        assert!(
            reopened
                .authorize(&issued.node_id, &issued.token)
                .await
                .is_ok(),
            "the node token still authenticates its own node"
        );
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(Some("member_a"), &issued.node_id)
                .await,
            Ok(())
        );
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(Some("member_b"), &issued.node_id)
                .await,
            Err("node_not_found")
        );
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(None, &issued.node_id)
                .await,
            Err("node_not_found"),
            "a new Hub promoted the member's node to the Owner"
        );
        assert_eq!(
            reopened
                .get_node_for_tenant(Some("member_b"), &issued.node_id)
                .await
                .err(),
            Some("node_not_found")
        );
        let document = fixture.ledger_document();
        assert_eq!(document["version"], json!(TENANT_LEDGER_VERSION));
        assert_eq!(
            document["nodes"][issued.node_id.as_str()]["ownerTenantId"],
            "member_a"
        );
    }

    /// A run belongs to the member that started it: its output, its retry and its
    /// existence are one refusal for every other tenant.
    #[tokio::test]
    async fn a_member_run_output_and_retry_are_scoped_to_that_member() {
        let fixture = tenant_fixture();
        let (issued, mut frames) = fixture
            .pair_and_attach(
                Some("member_a"),
                vec![cli_report("codex-cli", "/opt/codex", true)],
            )
            .await;
        let node_id = issued.node_id;
        let generation = fixture.hub.inner.lock().await.nodes[&node_id].generation;
        let (run_id, rx) = fixture
            .hub
            .try_dispatch(
                Some("member_a"),
                "codex-cli",
                "/work",
                &[],
                &RunScope::default(),
                Some(&node_id),
            )
            .await
            .unwrap()
            .unwrap();
        frames.recv().await.expect("Start");
        fixture
            .hub
            .apply_output(
                &node_id,
                generation,
                &run_id,
                OutputStream::Stdout,
                1,
                &STANDARD.encode(b"member a output"),
            )
            .await;
        fixture
            .hub
            .apply_exit(&node_id, generation, &run_id, 2, 0)
            .await;
        assert_eq!(rx.await.unwrap().unwrap().stdout, b"member a output");

        let own = fixture
            .hub
            .output_from_for_tenant(Some("member_a"), &run_id, 0)
            .unwrap();
        assert_eq!(own["runId"], run_id.as_str());
        assert_eq!(
            fixture
                .hub
                .output_from_for_tenant(Some("member_b"), &run_id, 0)
                .err(),
            Some("node_run_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .assert_run_owned_by_tenant(Some("member_b"), &run_id)
                .err(),
            Some("node_run_not_found")
        );
        // The reverse direction too: the Owner does not read a member's output.
        assert_eq!(
            fixture.hub.output_from_for_tenant(None, &run_id, 0).err(),
            Some("node_run_not_found")
        );
        // Only the original tenant may learn the run already completed.
        for (tenant, id, expected) in [
            ("member_a", run_id.as_str(), "node_run_not_interrupted"),
            ("member_b", run_id.as_str(), "node_run_not_found"),
            ("member_b", "run_never_dispatched", "node_run_not_found"),
        ] {
            assert_eq!(
                fixture
                    .hub
                    .dispatch_for_tenant(
                        Some(tenant),
                        "codex-cli",
                        "/work",
                        &[],
                        Some(id),
                        &RunScope::default(),
                    )
                    .await
                    .err(),
                Some(expected)
            );
        }
        let original = fixture.hub.store.current_attempt(&run_id, 1).unwrap();
        assert!(
            original.is_some(),
            "a refused retry must not advance the attempt"
        );
        // A new Hub reads the run's owner from the same side table.
        let reopened = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            fixture.hub.store.clone(),
        );
        reopened
            .use_tenant_ledger_file(fixture.ledger_path())
            .unwrap();
        assert!(
            reopened
                .output_from_for_tenant(Some("member_a"), &run_id, 0)
                .is_ok()
        );
        assert_eq!(
            reopened
                .output_from_for_tenant(Some("member_b"), &run_id, 0)
                .err(),
            Some("node_run_not_found")
        );
    }

    /// A side table this Host cannot read refuses every member, and it is never
    /// rewritten into "these were all Owner nodes".
    #[tokio::test]
    async fn an_unreadable_ownership_side_table_refuses_members_and_is_never_rewritten() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        let path = fixture.ledger_path();
        std::fs::write(&path, b"{not json").unwrap();
        let reopened = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            fixture.hub.store.clone(),
        );
        reopened.use_tenant_ledger_file(path.clone()).unwrap();
        assert_eq!(
            reopened.list_nodes_for_tenant(Some("member_a")).await.err(),
            Some("node_tenant_unavailable")
        );
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(Some("member_a"), &issued.node_id)
                .await,
            Err("node_tenant_unavailable")
        );
        assert_eq!(
            reopened
                .get_node_for_tenant(Some("member_a"), &issued.node_id)
                .await
                .err(),
            Some("node_tenant_unavailable")
        );
        // The Owner is refused it too: a damaged table cannot make it the Owner's.
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(None, &issued.node_id)
                .await,
            Err("node_tenant_unavailable")
        );
        // A member cannot pair a node into a table that cannot hold the binding.
        let (code, _) = reopened
            .create_pairing_ticket_for_tenant(Some("member_b"))
            .await
            .unwrap();
        assert_eq!(
            reopened.redeem(&code, fixture.peer).await.err(),
            Some("node_tenant_unavailable")
        );
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"{not json",
            "a damaged side table was overwritten"
        );
        // The Owner still sees the Host it owns; only members are closed.
        assert!(reopened.list_nodes_for_tenant(None).await.is_ok());
    }

    /// The downgrade this file exists to prevent: a member-paired node whose
    /// binding is gone belongs to nobody, so it is refused to every tenant rather
    /// than handed to the Owner, and it is never listed as the Owner's.
    #[tokio::test]
    async fn a_member_node_with_a_lost_binding_never_becomes_the_owners() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        // The node keeps its id and its token; only the ownership record is gone.
        std::fs::remove_file(fixture.ledger_path()).unwrap();
        let reopened = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            fixture.hub.store.clone(),
        );
        reopened
            .use_tenant_ledger_file(fixture.ledger_path())
            .unwrap();
        assert!(
            reopened
                .authorize(&issued.node_id, &issued.token)
                .await
                .is_ok(),
            "the token still proves the node it was issued for"
        );
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(None, &issued.node_id)
                .await,
            Err("node_not_found"),
            "a lost binding made the Owner the member's node"
        );
        assert_eq!(
            reopened
                .assert_node_owned_by_tenant(Some("member_a"), &issued.node_id)
                .await,
            Err("node_not_found")
        );
        assert_eq!(
            reopened
                .get_node_for_tenant(None, &issued.node_id)
                .await
                .err(),
            Some("node_not_found")
        );
        assert_eq!(
            reopened
                .revoke_node_for_tenant(None, &issued.node_id)
                .await
                .err(),
            Some("node_not_found")
        );
        let owner_list = reopened.list_nodes_for_tenant(None).await.unwrap();
        assert_eq!(node_count(&owner_list), 0);
        assert!(
            reopened.store.node_role(&issued.node_id).unwrap().is_some(),
            "the node row itself is untouched; only ownership is unknown"
        );
    }

    /// A ticket is minted for exactly one tenant and can only be spent by it. A
    /// refusal is a refusal, not a consumption: the code stays redeemable, so a
    /// wrong tenant can neither pair the machine nor destroy the ticket.
    #[tokio::test]
    async fn a_ticket_can_only_be_spent_by_the_tenant_that_minted_it() {
        let fixture = tenant_fixture();
        let (code, _) = fixture
            .hub
            .create_pairing_ticket_for_tenant(Some("member_a"))
            .await
            .unwrap();
        for tenant in [Some("member_b"), None] {
            assert_eq!(
                fixture
                    .hub
                    .redeem_pairing_ticket_for_tenant(tenant, &code, fixture.peer)
                    .await
                    .err(),
                Some("pairing_tenant_denied")
            );
        }
        let issued = fixture
            .hub
            .redeem_pairing_ticket_for_tenant(Some("member_a"), &code, fixture.peer)
            .await
            .expect("its own tenant can still spend it");
        assert!(is_member_node_id(&issued.node_id));
        assert_eq!(
            fixture.ledger_document()["nodes"][issued.node_id.as_str()]["ownerTenantId"],
            "member_a"
        );
        // The mirror image: a member cannot spend the Owner's ticket either.
        let (owner_code, _) = fixture.hub.issue_pairing().await;
        assert_eq!(
            fixture
                .hub
                .redeem_pairing_ticket_for_tenant(Some("member_a"), &owner_code, fixture.peer)
                .await
                .err(),
            Some("pairing_tenant_denied")
        );
        let owner_node = fixture
            .hub
            .redeem_pairing_ticket_for_tenant(None, &owner_code, fixture.peer)
            .await
            .unwrap();
        assert!(!is_member_node_id(&owner_node.node_id));
    }

    /// The tenant spelling itself: the Owner is only ever `None`, and no string a
    /// caller can write becomes the Owner.
    #[tokio::test]
    async fn a_tenant_cannot_spell_itself_as_the_owner() {
        assert_eq!(member_tenant("member_a").as_deref(), Ok("member_a"));
        let mut invalid = vec![
            String::new(),
            " owner".to_owned(),
            "owner ".to_owned(),
            "owner".to_owned(),
            "Owner".to_owned(),
            "OWNER".to_owned(),
            "member\0a".to_owned(),
        ];
        invalid.push("m".repeat(81));
        for tenant in &invalid {
            assert_eq!(
                member_tenant(tenant),
                Err("invalid_node_tenant"),
                "{tenant:?} was accepted as a member tenant"
            );
        }
        // Equality, in both directions: the Owner reaches only Owner data.
        assert!(tenant_reaches(None, None));
        assert!(tenant_reaches(Some("member_a"), Some("member_a")));
        assert!(!tenant_reaches(None, Some("member_a")));
        assert!(!tenant_reaches(Some("member_a"), None));
        assert!(!tenant_reaches(Some("member_b"), Some("member_a")));
        assert!(!tenant_reaches(Some("member_b"), None));
        // The id shapes are disjoint, so a lost binding is never the Owner's.
        assert!(!is_member_node_id("node_0123456789abcdef0123456789abcdef"));
        assert!(is_member_node_id("node_t0123456789abcdef0123456789abcdef"));
        assert!(!is_member_run_id("run_0123456789abcdef0123456789abcdef"));
        assert!(is_member_run_id("run_t0123456789abcdef0123456789abcdef"));
        let hub = test_hub();
        assert_eq!(
            hub.create_pairing_ticket_for_tenant(Some("owner"))
                .await
                .err(),
            Some("invalid_node_tenant")
        );
        // The Owner's own zero-argument ticket path is untouched.
        let (code, ttl) = hub.issue_pairing().await;
        assert_eq!(code.len(), 8);
        assert_eq!(ttl, pairing_ttl().as_secs());
    }

    // -----------------------------------------------------------------------
    // Device-share ACL (Wave3 3A)
    // -----------------------------------------------------------------------

    /// A `WebState` session for one identity, minted through the real ticket path so
    /// every handler sees exactly what a browser would.
    fn session_for(state: &WebState, user_id: &str, client: char) -> Arc<Session> {
        let ticket = state
            .sessions
            .login_ticket_for_user(user_id)
            .expect("a login ticket for this identity");
        let grant = state.sessions.authorize_ticket(&ticket).expect("the grant");
        let (_, session) = state
            .sessions
            .issue_ticket(grant, client.to_string().repeat(64))
            .expect("the session");
        session
    }

    async fn response_json(response: Response) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), MAX_FRAME)
            .await
            .expect("a bounded body");
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }

    fn share_body(
        grantee: &str,
        scopes: &[&str],
        expires_at: Option<u64>,
    ) -> share::CreateShareBody {
        share::CreateShareBody {
            grantee_tenant_id: grantee.to_owned(),
            scopes: scopes.iter().map(|scope| (*scope).to_owned()).collect(),
            expires_at,
        }
    }

    /// The stored ACL: one live grant per device and grantee, a revision bump on
    /// every revocation path, idempotent cascades, a bounded audit trail, and a
    /// strict reader that refuses a damaged row instead of half-loading it.
    #[tokio::test]
    async fn share_rows_are_one_per_grantee_bump_revision_and_fail_closed() {
        let fixture = tenant_fixture();
        let member = "member_a";
        let (issued, _frames) = fixture.pair_and_attach(Some(member), Vec::new()).await;
        let node_id = issued.node_id.clone();
        let now = share::now_ms();
        let (first, first_json) = fixture
            .hub
            .create_share_grant(
                &node_id,
                Some(member),
                Some("member_b"),
                &[share::ShareScope::View],
                None,
                member,
                now,
                Some(1),
                Some(2),
            )
            .expect("grant b view");
        assert!(first.starts_with("share_"));
        assert_eq!(first_json["revision"], json!(1));
        assert_eq!(first_json["ownerTenantId"], json!(member));
        assert_eq!(first_json["granteeTenantId"], json!("member_b"));
        assert_eq!(first_json["scopes"], json!(["computer.view"]));
        // A second grant for the same device and grantee revokes the first in the
        // same publish: one live row, so a stale proof can never be chosen.
        let (second, _) = fixture
            .hub
            .create_share_grant(
                &node_id,
                Some(member),
                Some("member_b"),
                &[share::ShareScope::AgentControl],
                None,
                member,
                now + 1,
                Some(1),
                Some(2),
            )
            .expect("grant b agent control");
        let document = fixture.ledger_document();
        assert_eq!(document["version"], json!(TENANT_LEDGER_VERSION));
        assert_eq!(
            document["shares"][first.as_str()]["revokedAt"],
            json!(now + 1)
        );
        assert_eq!(document["shares"][first.as_str()]["revision"], json!(2));
        assert_eq!(document["shares"][second.as_str()]["revision"], json!(1));
        assert_eq!(
            document["nodes"][node_id.as_str()]["ownerTenantId"],
            json!(member),
            "the ownership rows are untouched by the ACL"
        );
        // The live proof is the new grant, and it holds only the new scope.
        let proof = fixture
            .hub
            .share_proof(&node_id, Some("member_b"), now + 2)
            .expect("the live proof");
        assert_eq!(proof.grant_id, second);
        assert_eq!(proof.revision, 1);
        assert!(proof.allows(share::ShareScope::AgentControl));
        assert!(!proof.allows(share::ShareScope::View));
        assert_eq!(
            fixture
                .hub
                .share_guard(&proof, share::ShareScope::Control, now + 2),
            Err("node_share_denied"),
            "control is never implied by another scope"
        );
        // A proof minted from the revoked row carries a stale revision.
        let mut stale = proof.clone();
        stale.grant_id = first.clone();
        stale.revision = 1;
        assert_eq!(
            fixture
                .hub
                .share_guard(&stale, share::ShareScope::View, now + 2),
            Err("node_share_denied")
        );
        // Revocation is idempotent: the second call leaves the revision alone.
        let (_, changed) = fixture
            .hub
            .revoke_share_grant(&node_id, Some(member), &second, now + 3, Some(member))
            .expect("revoke");
        assert!(changed);
        let (_, changed) = fixture
            .hub
            .revoke_share_grant(&node_id, Some(member), &second, now + 4, Some(member))
            .expect("revoke again");
        assert!(!changed, "a retry never bumps the revision twice");
        assert_eq!(
            fixture.ledger_document()["shares"][second.as_str()]["revision"],
            json!(2)
        );
        // A deadline revokes durably, and only once it has passed.
        let (deadline, _) = fixture
            .hub
            .create_share_grant(
                &node_id,
                Some(member),
                Some("member_c"),
                &[share::ShareScope::View],
                Some(now + 100),
                member,
                now + 5,
                Some(1),
                Some(2),
            )
            .expect("grant c view");
        assert_eq!(fixture.hub.expire_shares(now + 50), Ok((0, Vec::new())));
        let (expired, affected) = fixture.hub.expire_shares(now + 101).expect("expire");
        assert_eq!(expired, 1);
        assert_eq!(affected, vec![node_id.clone()]);
        assert_eq!(
            fixture.ledger_document()["shares"][deadline.as_str()]["revokedAt"],
            json!(now + 101)
        );
        assert_eq!(
            fixture.ledger_document()["shares"][deadline.as_str()]["revision"],
            json!(2)
        );
        // Unbinding the device revokes every grant on it, and the cascade is
        // retryable without moving a revision.
        assert!(
            fixture
                .hub
                .revoke_node_for_tenant(Some(member), &node_id)
                .await
                .is_ok()
        );
        // Every durable revocation queued the device for one transport release, and
        // the queue is a set: a second drain is empty.
        let queued = fixture.hub.take_share_invalidations();
        assert!(queued.contains(&node_id), "the revoked device is queued");
        assert!(fixture.hub.take_share_invalidations().is_empty());
        let after_unbind = fixture.ledger_document();
        assert!(
            after_unbind["shares"]
                .as_object()
                .expect("shares")
                .values()
                .all(|row| row["revokedAt"].is_number())
        );
        let (revoked, _) = fixture
            .hub
            .revoke_shares_for_node(&node_id, now + 200, Some(member))
            .expect("a retry");
        assert_eq!(revoked, 0);
        assert_eq!(fixture.ledger_document(), after_unbind);
        // The bounded trail exists, carries the contracted fields, and stays inside
        // its caps.
        let audit_path = fixture.root.join("node-share-audit.json");
        let audit: Value = serde_json::from_slice(&std::fs::read(&audit_path).expect("audit"))
            .expect("audit json");
        let entries = audit["entries"].as_array().expect("entries");
        assert!(!entries.is_empty());
        assert!(entries.len() <= 512);
        assert!(std::fs::metadata(&audit_path).expect("metadata").len() <= 256 * 1024);
        for entry in entries {
            let mut keys: Vec<&str> = entry
                .as_object()
                .expect("object")
                .keys()
                .map(String::as_str)
                .collect();
            keys.sort_unstable();
            assert_eq!(
                keys,
                vec![
                    "action",
                    "actorTenantId",
                    "deviceOwnerTenantId",
                    "grantId",
                    "nodeId",
                    "result",
                    "revision",
                    "timestamp",
                ]
            );
        }
    }

    /// A damaged share map is refused whole: a Host that cannot read its own ACL
    /// never grants, and never half-loads a row into authority.
    #[tokio::test]
    async fn a_damaged_share_map_never_loads_as_authority() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        let now = share::now_ms();
        fixture
            .hub
            .create_share_grant(
                &issued.node_id,
                Some("member_a"),
                Some("member_b"),
                &[share::ShareScope::View],
                None,
                "member_a",
                now,
                None,
                None,
            )
            .expect("grant");
        let mut document = fixture.ledger_document();
        let grant_id = document["shares"]
            .as_object()
            .expect("shares")
            .keys()
            .next()
            .expect("one grant")
            .clone();
        // A scope this Host never writes, and a row missing its identity stamps.
        document["shares"][grant_id.as_str()]["scopes"] = json!(["exec"]);
        atomic_write_private_bytes(
            &fixture.ledger_path(),
            &serde_json::to_vec(&document).unwrap(),
        )
        .expect("write");
        let reopened = Hub::new(
            Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap()),
            NodeStore::open_ephemeral().unwrap(),
        );
        reopened
            .use_tenant_ledger_file(fixture.ledger_path())
            .expect("install");
        assert_eq!(
            reopened
                .share_proof(&issued.node_id, Some("member_b"), now + 1)
                .err(),
            Some("node_share_unavailable")
        );
        assert_eq!(
            reopened
                .create_share_grant(
                    &issued.node_id,
                    Some("member_a"),
                    Some("member_b"),
                    &[share::ShareScope::View],
                    None,
                    "member_a",
                    now + 2,
                    None,
                    None,
                )
                .err(),
            Some("node_share_unavailable"),
            "a poisoned ACL never publishes over itself"
        );
    }

    /// The ledger is mutated for its whole read-modify-publish inside **one** guard,
    /// so two racing writers can never publish over each other.
    ///
    /// Before that guard covered the clone as well, a create that took its snapshot
    /// before a revoke published it afterwards and *resurrected* the revoked grant,
    /// while a revoke that took its snapshot before a create dropped the new one.
    /// This is the regression for both halves.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_grants_and_revocations_never_lose_or_revive_a_row() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        let node_id = issued.node_id.clone();
        let hub = fixture.hub.clone();
        let now = share::now_ms();

        // Twelve owners' worth of grants to one device, all minted at once.
        std::thread::scope(|scope| {
            for index in 0..12 {
                let hub = hub.clone();
                let node_id = node_id.clone();
                scope.spawn(move || {
                    hub.create_share_grant(
                        &node_id,
                        Some("member_a"),
                        Some(&format!("guest{index}")),
                        &[share::ShareScope::View],
                        None,
                        "member_a",
                        now,
                        None,
                        None,
                    )
                    .expect("a concurrent grant is never lost");
                });
            }
        });
        let rows = fixture.ledger_document()["shares"]
            .as_object()
            .expect("shares")
            .clone();
        assert_eq!(rows.len(), 12, "every concurrent grant is durable");
        for index in 0..12 {
            let row = rows
                .values()
                .find(|row| row["granteeTenantId"] == json!(format!("guest{index}")))
                .unwrap_or_else(|| panic!("grant for guest{index} was dropped"));
            assert!(row["revokedAt"].is_null());
            assert_eq!(row["revision"], json!(1));
        }

        // Now revoke six of them while two more are minted: neither side may
        // overwrite the other's publish.
        let ids: Vec<(String, String)> = rows
            .iter()
            .filter_map(|(grant_id, row)| {
                let grantee = row["granteeTenantId"].as_str()?.to_owned();
                let index: usize = grantee.trim_start_matches("guest").parse().ok()?;
                (index < 6).then(|| (grant_id.clone(), grantee))
            })
            .collect();
        assert_eq!(ids.len(), 6);
        std::thread::scope(|scope| {
            for (grant_id, _) in &ids {
                let hub = hub.clone();
                let node_id = node_id.clone();
                let grant_id = grant_id.clone();
                scope.spawn(move || {
                    let (_, changed) = hub
                        .revoke_share_grant(
                            &node_id,
                            Some("member_a"),
                            &grant_id,
                            now + 1,
                            Some("member_a"),
                        )
                        .expect("a concurrent revoke");
                    assert!(changed);
                });
            }
            for index in [12, 13] {
                let hub = hub.clone();
                let node_id = node_id.clone();
                scope.spawn(move || {
                    hub.create_share_grant(
                        &node_id,
                        Some("member_a"),
                        Some(&format!("guest{index}")),
                        &[share::ShareScope::Control],
                        None,
                        "member_a",
                        now + 1,
                        None,
                        None,
                    )
                    .expect("a concurrent grant is never lost");
                });
            }
        });
        let rows = fixture.ledger_document()["shares"]
            .as_object()
            .expect("shares")
            .clone();
        assert_eq!(rows.len(), 14, "the racing creates are both durable");
        for (_, grantee) in &ids {
            let row = rows
                .values()
                .find(|row| row["granteeTenantId"] == json!(grantee))
                .expect("the revoked row still exists");
            assert!(
                row["revokedAt"].is_number(),
                "{grantee} was resurrected by a racing create"
            );
            assert_eq!(
                row["revision"],
                json!(2),
                "one transition, one revision bump for {grantee}"
            );
        }
        for index in [12, 13] {
            let row = rows
                .values()
                .find(|row| row["granteeTenantId"] == json!(format!("guest{index}")))
                .expect("the racing create survives");
            assert!(row["revokedAt"].is_null(), "guest{index} is live");
        }
        // And the gate agrees with the file: only the four surviving guests mint a
        // proof, and only with the scope that was actually granted.
        assert!(hub.share_proof(&node_id, Some("guest0"), now + 2).is_err());
        let live = hub
            .share_proof(&node_id, Some("guest12"), now + 2)
            .expect("guest12 is live");
        assert!(live.allows(share::ShareScope::Control));
        assert!(!live.allows(share::ShareScope::View));
    }

    /// Churn on one device never fills its own cap with history: granting,
    /// replacing and revoking more than the per-device cap of times still grants,
    /// every published document still passes the strict reader, and the proof an
    /// evicted row backed is refused.
    #[tokio::test]
    async fn a_device_keeps_granting_past_its_row_cap_by_dropping_its_own_history() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        let node_id = issued.node_id.clone();
        let now = share::now_ms();
        let mut first_proof = None;
        let mut last_grant = String::new();
        for round in 0..20u64 {
            let (grant_id, _) = fixture
                .hub
                .create_share_grant(
                    &node_id,
                    Some("member_a"),
                    Some("member_b"),
                    &[share::ShareScope::View],
                    None,
                    "member_a",
                    now + round,
                    None,
                    None,
                )
                .unwrap_or_else(|error| panic!("grant {round} was refused with {error}"));
            if first_proof.is_none() {
                first_proof = Some(
                    fixture
                        .hub
                        .share_proof(&node_id, Some("member_b"), now + round)
                        .expect("the live proof"),
                );
            }
            // Every publish is a document this Host can read back whole.
            let document = fixture.ledger_document();
            assert!(
                share::read_ledger_shares(&document).is_ok(),
                "the document published by grant {round} must pass the strict reader"
            );
            assert!(
                document["shares"].as_object().expect("shares").len() <= 16,
                "one device never holds more rows than its cap"
            );
            last_grant = grant_id;
        }
        // Twenty grants, sixteen rows: fifteen are history and only the last is live.
        let document = fixture.ledger_document();
        let rows = document["shares"].as_object().expect("shares").clone();
        assert_eq!(
            rows.len(),
            16,
            "the device is held at its cap, never above it"
        );
        assert_eq!(
            rows.values()
                .filter(|row| row["revokedAt"].is_null())
                .count(),
            1,
            "exactly one live grant"
        );
        let first = first_proof.expect("the first proof");
        assert!(
            !rows.contains_key(&first.grant_id),
            "the oldest history is the row the cap dropped"
        );
        assert_eq!(
            fixture
                .hub
                .share_guard(&first, share::ShareScope::View, now + 100),
            Err("node_share_denied"),
            "a proof whose row was dropped is refused"
        );
        let live = fixture
            .hub
            .share_proof(&node_id, Some("member_b"), now + 100)
            .expect("the live proof");
        assert_eq!(live.grant_id, last_grant);
        assert_eq!(
            fixture
                .hub
                .share_guard(&live, share::ShareScope::View, now + 100),
            Ok(())
        );
    }

    /// The per-device cap counts live grantees, not history: sixteen live grantees
    /// fill it, a seventeenth is refused, and replacing one of the sixteen - whose
    /// revoked row is the dead row the cap then drops - is admitted.
    #[tokio::test]
    async fn a_devices_cap_refuses_a_seventeenth_grantee_but_never_a_replacement() {
        let fixture = tenant_fixture();
        let (issued, _frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
        let node_id = issued.node_id.clone();
        let now = share::now_ms();
        let mut seats = Vec::new();
        for seat in 0..16u64 {
            let grantee = format!("guest{seat}");
            let (grant_id, _) = fixture
                .hub
                .create_share_grant(
                    &node_id,
                    Some("member_a"),
                    Some(&grantee),
                    &[share::ShareScope::View],
                    None,
                    "member_a",
                    now + seat,
                    None,
                    None,
                )
                .expect("one of the sixteen live grantees");
            seats.push((grantee, grant_id));
        }
        // Nothing is dead yet, so there is nothing to drop: the seventeenth grantee
        // is refused and publishes nothing.
        let before = fixture.ledger_document();
        assert_eq!(
            fixture
                .hub
                .create_share_grant(
                    &node_id,
                    Some("member_a"),
                    Some("guest16"),
                    &[share::ShareScope::View],
                    None,
                    "member_a",
                    now + 20,
                    None,
                    None,
                )
                .err(),
            Some("node_share_limit"),
            "sixteen live grantees are the cap"
        );
        assert_eq!(
            fixture.ledger_document(),
            before,
            "a refused grant publishes nothing"
        );
        // Replacing one of the sixteen is not a seventeenth grantee: the same
        // publish revokes its old row, which is the dead row the cap then drops.
        let (replaced_grantee, replaced_grant_id) = seats[3].clone();
        let (replacement, _) = fixture
            .hub
            .create_share_grant(
                &node_id,
                Some("member_a"),
                Some(&replaced_grantee),
                &[share::ShareScope::Control],
                None,
                "member_a",
                now + 21,
                None,
                None,
            )
            .expect("a replacement is never a seventeenth grantee");
        let rows = fixture.ledger_document()["shares"]
            .as_object()
            .expect("shares")
            .clone();
        assert_eq!(rows.len(), 16, "the replacement takes the row it replaced");
        assert!(
            !rows.contains_key(&replaced_grant_id),
            "the replaced row is the history that made room"
        );
        let live = fixture
            .hub
            .share_proof(&node_id, Some(&replaced_grantee), now + 22)
            .expect("the replacement is live");
        assert_eq!(live.grant_id, replacement);
        assert!(live.allows(share::ShareScope::Control));
        assert!(!live.allows(share::ShareScope::View));
    }

    /// The caps bound the rows the file holds, not the authority it carries: after
    /// more grants than the whole-file cap have been created and revoked across
    /// devices, a new grant is still admitted, while a file of 256 live grants
    /// refuses the 257th.
    #[tokio::test]
    async fn revoked_history_never_consumes_the_whole_file_cap() {
        let fixture = tenant_fixture();
        let mut nodes = Vec::new();
        let mut attached = Vec::new();
        for _ in 0..17 {
            let (issued, frames) = fixture.pair_and_attach(Some("member_a"), Vec::new()).await;
            nodes.push(issued.node_id.clone());
            attached.push(frames);
        }
        assert_eq!(attached.len(), nodes.len(), "every device stays attached");
        let mut clock = share::now_ms();
        let mut churned = 0usize;
        for (index, node_id) in nodes.iter().enumerate() {
            for seat in 0..16u64 {
                clock += 1;
                fixture
                    .hub
                    .create_share_grant(
                        node_id,
                        Some("member_a"),
                        Some(&format!("g{index}_{seat}")),
                        &[share::ShareScope::View],
                        None,
                        "member_a",
                        clock,
                        None,
                        None,
                    )
                    .unwrap_or_else(|error| {
                        panic!("grant {index}/{seat} was refused with {error} after {churned}")
                    });
            }
            clock += 1;
            let (revoked, _) = fixture
                .hub
                .revoke_shares_for_node(node_id, clock, Some("member_a"))
                .expect("revoke one device's round");
            assert_eq!(revoked, 16);
            churned += revoked;
            // Every publish is still a document this Host can read back whole, and
            // one both caps admit.
            let document = fixture.ledger_document();
            assert!(
                share::read_ledger_shares(&document).is_ok(),
                "{churned} revoked rows must still be one admissible document"
            );
            assert!(document["shares"].as_object().expect("shares").len() <= 256);
        }
        assert!(
            churned > 256,
            "the churn passed the file cap with {churned} revoked rows"
        );
        // Only dead history was dropped: the file sits at its cap, the first
        // device's rows are what made room for the last, and a new grant still lands.
        let document = fixture.ledger_document();
        let rows = document["shares"].as_object().expect("shares").clone();
        assert_eq!(
            rows.len(),
            256,
            "the file is held at its cap, never above it"
        );
        assert!(
            rows.values().all(|row| row["nodeId"] != json!(nodes[0])),
            "the oldest device's dead rows are what made room"
        );
        let (fresh, _) = fixture
            .hub
            .create_share_grant(
                &nodes[0],
                Some("member_a"),
                Some("fresh"),
                &[share::ShareScope::View],
                None,
                "member_a",
                clock + 1,
                None,
                None,
            )
            .expect("dead history never consumes the cap");
        let document = fixture.ledger_document();
        assert_eq!(document["shares"].as_object().expect("shares").len(), 256);
        assert!(document["shares"][fresh.as_str()]["revokedAt"].is_null());

        // The mirror half, over a document that is all live grants: 256 live rows
        // are the cap, so a paired device with no grant of its own still cannot
        // exceed it, and no live row is dropped to try.
        let now = share::now_ms();
        let seeded_node = |index: u64| format!("{}{index:032x}", NODE_ID_MEMBER_PREFIX);
        let mut seeded = TenantLedgerFile {
            version: TENANT_LEDGER_VERSION,
            ..TenantLedgerFile::default()
        };
        for index in 0..17u64 {
            seeded.nodes.insert(
                seeded_node(index),
                TenantBinding {
                    owner_tenant_id: Some("member_a".to_owned()),
                },
            );
        }
        for grant in 0..256u64 {
            seeded.shares.insert(
                format!("share_{grant:032x}"),
                share::ShareGrantRecord {
                    node_id: seeded_node(grant / 16),
                    owner_tenant_id: Some("member_a".to_owned()),
                    grantee_tenant_id: Some(format!("guest{grant}")),
                    scopes: vec![share::ShareScope::View.as_str().to_owned()],
                    expires_at: None,
                    revoked_at: None,
                    revision: 1,
                    granted_by: "member_a".to_owned(),
                    created_at: now.saturating_sub(1_000) + grant,
                    owner_identity_stamp: None,
                    grantee_identity_stamp: None,
                },
            );
        }
        atomic_write_private_bytes(
            &fixture.ledger_path(),
            &serde_json::to_vec(&seeded).expect("a seeded document"),
        )
        .expect("write");
        fixture
            .hub
            .use_tenant_ledger_file(fixture.ledger_path())
            .expect("install the seeded document");
        let seeded_document = fixture.ledger_document();
        assert_eq!(
            share::read_ledger_shares(&seeded_document)
                .expect("256 live rows are one admissible document")
                .len(),
            256
        );
        assert_eq!(
            fixture
                .hub
                .create_share_grant(
                    &seeded_node(16),
                    Some("member_a"),
                    Some("one_too_many"),
                    &[share::ShareScope::View],
                    None,
                    "member_a",
                    now,
                    None,
                    None,
                )
                .err(),
            Some("node_share_limit"),
            "a file of live grants is the cap"
        );
        assert_eq!(
            fixture.ledger_document(),
            seeded_document,
            "a refused grant drops no live row"
        );
    }

    /// The whole surface through the real handlers: one member shares its node with
    /// two others, and only the granted scope works. Ownership is unchanged for every
    /// other gate, so a share can never become `exec`, output, a pipe or a shim, and a
    /// disable - even one reversed immediately - ends the grant for good.
    #[tokio::test]
    async fn a_share_is_explicit_scoped_and_never_widens_ownership() {
        let fixture = tenant_fixture();
        let (state, jobs) = security_state(&fixture).await;
        state.sessions.enable();
        let member_a = state
            .identities
            .list_users()
            .into_iter()
            .find(|user| user.role == crate::identity_store::UserRole::Member)
            .expect("one member");
        let member_b = {
            let invite = state
                .identities
                .create_invite(
                    crate::auth::CLOUD_OWNER_ID,
                    "share b".into(),
                    3600,
                    None,
                    None,
                )
                .expect("invite b");
            state
                .identities
                .redeem_invite_with_password(
                    &invite.token,
                    "Bee",
                    "share-b",
                    "share-b-password-123!",
                )
                .expect("member b")
        };
        let member_c = {
            let invite = state
                .identities
                .create_invite(
                    crate::auth::CLOUD_OWNER_ID,
                    "share c".into(),
                    3600,
                    None,
                    None,
                )
                .expect("invite c");
            state
                .identities
                .redeem_invite_with_password(
                    &invite.token,
                    "Cee",
                    "share-c",
                    "share-c-password-123!",
                )
                .expect("member c")
        };
        // A pairs the one device it is going to share.
        let (issued, _frames) = fixture
            .pair_and_attach(Some(&member_a.id), Vec::new())
            .await;
        let node_id = issued.node_id.clone();
        let session_a = session_for(&state, &member_a.id, 'a');
        let session_b = session_for(&state, &member_b.id, 'b');
        let session_c = session_for(&state, &member_c.id, 'c');
        let session_owner = session_for(&state, crate::auth::CLOUD_OWNER_ID, '0');

        // Only the node's own owner can mint a grant: another member, and the
        // deployment Owner, get the same 404 as an id this Host never paired.
        for (session, client) in [(session_c.clone(), 'c'), (session_owner.clone(), 'o')] {
            let response = share::create_grant(
                State(state.clone()),
                Extension(session),
                Path(node_id.clone()),
                Ok(Json(share_body(&member_b.id, &["computer.view"], None))),
            )
            .await;
            assert_eq!(
                response.status(),
                StatusCode::NOT_FOUND,
                "{client} may not grant"
            );
        }
        assert!(
            fixture.ledger_document()["shares"].is_null(),
            "a refused grant writes nothing"
        );

        // A grants B view only, and C nothing at all.
        let granted = share::create_grant(
            State(state.clone()),
            Extension(session_a.clone()),
            Path(node_id.clone()),
            Ok(Json(share_body(&member_b.id, &["computer.view"], None))),
        )
        .await;
        assert_eq!(granted.status(), StatusCode::OK);
        let grant = response_json(granted).await;
        let grant_id = grant["grantId"].as_str().expect("grantId").to_owned();
        assert_eq!(grant["ownerTenantId"], json!(member_a.id));
        assert_eq!(grant["granteeTenantId"], json!(member_b.id));
        assert_eq!(grant["scopes"], json!(["computer.view"]));
        assert!(grant["expiresAt"].is_null());

        // An empty scope set, a self share and an unknown scope are all refused.
        for body in [
            share_body(&member_b.id, &[], None),
            share_body(&member_a.id, &["computer.view"], None),
            share_body(&member_c.id, &["computer.exec"], None),
            share_body(&member_c.id, &["computer.view"], Some(1)),
        ] {
            let refused = share::create_grant(
                State(state.clone()),
                Extension(session_a.clone()),
                Path(node_id.clone()),
                Ok(Json(body)),
            )
            .await;
            assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        }

        // Exactly one live grant, and only its own scope answers.
        let proof = fixture
            .hub
            .share_proof(&node_id, Some(&member_b.id), share::now_ms())
            .expect("the proof");
        assert!(
            share_admit(
                &state,
                &proof,
                share::ShareScope::View,
                "computer.view.frame"
            )
            .is_ok()
        );
        assert_eq!(
            share_check(&state, &proof, share::ShareScope::Control),
            Err("node_share_denied")
        );
        assert_eq!(
            share_check(&state, &proof, share::ShareScope::AgentControl),
            Err("node_share_denied")
        );
        // The per-frame trail exists, one row per decision.
        let audit_path = fixture.root.join("node-share-audit.json");
        let audit: Value =
            serde_json::from_slice(&std::fs::read(&audit_path).expect("audit")).expect("json");
        let rows = audit["entries"].as_array().expect("entries");
        assert!(
            rows.iter()
                .filter(|row| row["result"] == json!("allow"))
                .count()
                >= 1,
            "every admitted frame is recorded"
        );
        assert!(
            rows.iter()
                .any(|row| row["action"] == json!("computer.view.frame"))
        );

        // Widening control and agent control is a separate, explicit grant, and each
        // replacement grant replaces the prior scope set rather than accumulating it.
        for (scope, expected, denied) in [
            (
                "computer.control",
                share::ShareScope::Control,
                share::ShareScope::AgentControl,
            ),
            (
                "computer.agent_control",
                share::ShareScope::AgentControl,
                share::ShareScope::Control,
            ),
        ] {
            let granted = share::create_grant(
                State(state.clone()),
                Extension(session_a.clone()),
                Path(node_id.clone()),
                Ok(Json(share_body(
                    &member_b.id,
                    &["computer.view", scope],
                    None,
                ))),
            )
            .await;
            assert_eq!(granted.status(), StatusCode::OK, "{scope}");
            let scoped_proof = fixture
                .hub
                .share_proof(&node_id, Some(&member_b.id), share::now_ms())
                .expect("the scoped proof");
            assert!(share_check(&state, &scoped_proof, share::ShareScope::View).is_ok());
            assert!(share_check(&state, &scoped_proof, expected).is_ok());
            assert_eq!(
                share_check(&state, &scoped_proof, denied),
                Err("node_share_denied"),
                "{scope} must not imply {denied:?}"
            );
        }
        // Granting all three scopes explicitly admits all three.
        let granted_all = share::create_grant(
            State(state.clone()),
            Extension(session_a.clone()),
            Path(node_id.clone()),
            Ok(Json(share_body(
                &member_b.id,
                &[
                    "computer.view",
                    "computer.control",
                    "computer.agent_control",
                ],
                None,
            ))),
        )
        .await;
        assert_eq!(granted_all.status(), StatusCode::OK);
        let proof = fixture
            .hub
            .share_proof(&node_id, Some(&member_b.id), share::now_ms())
            .expect("the proof");
        for scope in share::ShareScope::ALL {
            assert!(share_check(&state, &proof, scope).is_ok());
        }

        // The grantee sees the device, without the owner's runs, paths or the
        // right to revoke the node itself.
        let shared = response_json(
            share::shared_nodes(State(state.clone()), Extension(session_b.clone())).await,
        )
        .await;
        let nodes = shared["nodes"].as_array().expect("nodes");
        assert_eq!(nodes.len(), 1);
        let row = &nodes[0];
        assert_eq!(row["nodeId"], json!(node_id));
        assert_eq!(row["shared"], json!(true));
        assert_eq!(row["ownerTenantId"], json!(member_a.id));
        assert_eq!(row["revocable"], json!(false));
        assert_eq!(row["activeRuns"], json!([]));
        assert_eq!(row["recentRuns"], json!([]));
        for cli in row["clis"].as_array().expect("clis") {
            assert!(cli["path"].is_null(), "the owner's paths never leak");
        }
        // C was granted nothing.
        let empty = response_json(
            share::shared_nodes(State(state.clone()), Extension(session_c.clone())).await,
        )
        .await;
        assert_eq!(empty["nodes"], json!([]));

        // No other gate moved. B still owns nothing: not the node, not a run of it,
        // not the exec target, not the shim binding.
        assert_eq!(
            fixture
                .hub
                .assert_node_owned_by_tenant(Some(&member_b.id), &node_id)
                .await,
            Err("node_not_found")
        );
        assert_eq!(
            fixture
                .hub
                .revoke_node_for_tenant(Some(&member_b.id), &node_id)
                .await
                .err(),
            Some("node_not_found"),
            "a grantee can never take the device away"
        );
        assert_eq!(
            fixture
                .hub
                .try_dispatch(
                    Some(&member_b.id),
                    "codex-cli",
                    "/work",
                    &[],
                    &RunScope::default(),
                    Some(&node_id),
                )
                .await
                .err(),
            Some("node_not_found"),
            "a shared screen is never an exec target"
        );
        assert_eq!(
            fixture
                .hub
                .output_from_for_tenant(
                    Some(&member_b.id),
                    &format!("run_t{}", uuid::Uuid::new_v4().simple()),
                    1
                )
                .err(),
            Some("node_run_not_found"),
            "run output is never shared"
        );
        assert_eq!(
            fixture.hub.shim_owner_tenant(&node_id),
            Ok(Some(member_a.id.clone())),
            "the shim binding never moves to a grantee"
        );

        // Only the owner lists and revokes its own grants.
        for (session, client) in [(session_c.clone(), 'c'), (session_owner.clone(), 'o')] {
            let listed = share::list_grants(
                State(state.clone()),
                Extension(session),
                Path(node_id.clone()),
            )
            .await;
            assert_eq!(
                listed.status(),
                StatusCode::NOT_FOUND,
                "{client} may not list"
            );
        }
        let listed = response_json(
            share::list_grants(
                State(state.clone()),
                Extension(session_a.clone()),
                Path(node_id.clone()),
            )
            .await,
        )
        .await;
        let shares = listed["shares"].as_array().expect("shares");
        assert_eq!(shares.len(), 4);
        assert_eq!(
            shares
                .iter()
                .filter(|row| row["revokedAt"].is_null())
                .count(),
            1,
            "exactly one live grant after replacements"
        );
        assert!(!listed["audit"].as_array().expect("audit").is_empty());
        let refused = share::revoke_grant(
            State(state.clone()),
            Extension(session_c.clone()),
            Path((node_id.clone(), grant_id.clone())),
        )
        .await;
        assert_eq!(
            refused.status(),
            StatusCode::NOT_FOUND,
            "C may not revoke B's grant"
        );
        let proof = fixture
            .hub
            .share_proof(&node_id, Some(&member_b.id), share::now_ms())
            .expect("still live");
        assert!(
            share_admit(
                &state,
                &proof,
                share::ShareScope::View,
                "computer.view.frame"
            )
            .is_ok()
        );

        // Ordinary sign-in (password login) records `last_login_at` without moving
        // `updated_at`, so signing in to view a shared device never revokes the grant.
        state
            .identities
            .update_settings(true, crate::auth::CLOUD_OWNER_ID)
            .expect("enable member login");
        let stamp_before_login = state
            .identities
            .get_user(&member_b.id)
            .map(|user| user.updated_at);
        tokio::time::sleep(Duration::from_millis(5)).await;
        state
            .identities
            .authenticate_password("share-b", "share-b-password-123!", None)
            .expect("ordinary member b password login");
        assert_eq!(
            state
                .identities
                .get_user(&member_b.id)
                .map(|user| user.updated_at),
            stamp_before_login,
            "ordinary sign-in must not move updated_at or revoke active device grants"
        );
        assert!(
            share_admit(
                &state,
                &proof,
                share::ShareScope::View,
                "computer.view.frame"
            )
            .is_ok(),
            "active device share survives an ordinary grantee sign-in"
        );

        // A disable that is reversed immediately still ends the grant: the identity's
        // own `updatedAt` moved, so the consent is revoked for good and the re-enabled
        // account cannot resume it.
        let stamp = fixture
            .hub
            .share_identity_stamps(&proof)
            .expect("stamps")
            .expect("live row")
            .1;
        // Clock resolution: the store stamps whole milliseconds, and this test needs
        // the two status writes to land after the snapshot it just read.
        tokio::time::sleep(Duration::from_millis(5)).await;
        state
            .identities
            .set_user_status(
                &member_b.id,
                crate::identity_store::UserStatus::Disabled,
                crate::auth::CLOUD_OWNER_ID,
            )
            .expect("disable b");
        state
            .identities
            .set_user_status(
                &member_b.id,
                crate::identity_store::UserStatus::Active,
                crate::auth::CLOUD_OWNER_ID,
            )
            .expect("re-enable b");
        assert!(
            state
                .identities
                .is_user_active_for_session(&member_b.id)
                .is_ok(),
            "the account is live again"
        );
        assert_ne!(
            state
                .identities
                .get_user(&member_b.id)
                .map(|user| user.updated_at),
            stamp,
            "a disable moves the identity's own stamp"
        );
        assert_eq!(
            share_check(&state, &proof, share::ShareScope::View),
            Err("node_share_identity_changed"),
            "a re-enabled identity never resumes a device grant"
        );
        // The gate revoked the row with no request left to follow, so the device is
        // on the release queue for the sweep: its lease is not left dangling.
        assert!(
            state.nodes.take_share_invalidations().contains(&node_id),
            "the gate's own revoke queues the device for its release"
        );
        assert!(
            fixture
                .hub
                .share_proof(&node_id, Some(&member_b.id), share::now_ms())
                .is_err(),
            "the revoked grant mints no further proof"
        );
        let document = fixture.ledger_document();
        let live = document["shares"]
            .as_object()
            .expect("shares")
            .values()
            .filter(|row| row["revokedAt"].is_null())
            .count();
        assert_eq!(live, 0, "no grant survives the identity change");
        for job in jobs {
            job.abort();
            let _ = job.await;
        }
    }
}

#[cfg(test)]
mod a6_f45 {
    use super::*;
    #[test]
    fn generated_contract() {
        for port in [443u16, 444, 8443, 65535] {
            for name in ["panel.example.invalid", "a.example.invalid"] {
                let expected = url::Url::parse(&format!("https://{name}:{port}")).unwrap();
                assert!(host_matches_origin(
                    &format!("{}:{port}", name.to_ascii_uppercase()),
                    &expected
                ));
                if port == 443 {
                    assert!(host_matches_origin(name, &expected));
                }
            }
        }
    }
}
