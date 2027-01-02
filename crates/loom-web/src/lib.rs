// LOOM-1130 债单：以下存量风格 lint 在本 crate 定点压制，增量清理见 docs/development/testing.md。
#![allow(clippy::collapsible_if)]
#![allow(clippy::io_other_error)]

mod admin;
mod auth;
mod channels;
mod computer;
mod computer_agent;
mod identity_store;
mod mail;
mod mail_config;
mod mcp_http;
mod member_export;
mod native_discovery;
mod nodes;
mod oauth;
mod password;
mod tenants;
pub use channels::{ChannelFuture, ChannelHost, ChannelReply, ChannelRequest};
mod avatars;
mod builtin_computer;
mod downloads;
mod multiuser;
mod network;
mod operations;
mod resources;
mod shares;
#[cfg(test)]
mod tenant_parity_tests;
mod updates;
mod uploads;
mod workspaces;

// The private tenant-core transport repeats the gateway's path validation.
/// Host CLI recovery step: forget the bound Owner GitHub identity so a fresh
/// one-time claim code is minted on the next start. Delegates to the identity
/// store's single recovery path; nothing else may rewrite the anchor.
pub use identity_store::reset_owner_github;
pub use tenants::admit_tenant_workspace_root;
pub use updates::{UpdateFuture, UpdateHost, UpdateRequest};
pub use workspaces::{member_workspace_inspection, validate_member_workspace_params};

use anyhow::{Context, Result, ensure};
pub use auth::{
    AuthStoreFailure, Sessions as WebSessions, downgrade_store_to_v1, new_token,
    stored_administrator_token,
};
use auth::{
    DeviceClaim, DeviceLoginFailure, DeviceRevokeFailure, LOGIN_TICKET_LIFETIME, LoginFailure,
    SESSION_LIFETIME, Session, Sessions, TicketGrant, valid_cloud_user_id,
};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Extension, Path, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{delete, get, post},
};
use identity_store::{CredentialKind, IdentityError, IdentityStore, UserRole};
use loom_core::application::CoreService;
use loom_core::draft_client::DraftClient;
use oauth::{OAuthConfig, OAuthIntent, OAuthManager, OAuthProvider};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    convert::Infallible,
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tenants::TenantManager;
use tokio::{
    net::TcpListener,
    sync::{Semaphore, broadcast, oneshot},
    task::JoinHandle,
};

pub const HOST_WEB_PROTOCOL_VERSION: u32 = 6;

/// The one wire-version admission for both Host/Web login entries.
///
/// The brand hard cut is destructive: a client that still sends the pre-rename
/// version 5 is refused at login with `protocol_incompatible` instead of being
/// served under a namespace that no longer exists. This is exact equality, never
/// a range or a floor, so no older or newer version is admitted by accident.
pub(crate) fn host_web_protocol_admitted(version: u32) -> bool {
    version == HOST_WEB_PROTOCOL_VERSION
}

/// How this Web boundary was deployed.
///
/// The mode is an explicit operator fact (`LOOM_DEPLOYMENT_MODE=personal`), never
/// inferred from whether OAuth secrets happen to be configured: a Server that has
/// not claimed its GitHub Owner stays locked even with no provider configured, and
/// the legacy Desktop Token/ticket door exists only for a `personal` install.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Deployment {
    /// The Desktop's own machine: the local Owner keeps the Host Token identity.
    Personal,
    /// A hosted Server: exactly one GitHub Owner claim, real identities after it.
    Server,
}

impl Deployment {
    /// Fail-closed: a standalone Server stays `Server` unless explicitly opted into
    /// `LOOM_DEPLOYMENT_MODE=personal` (and loopback-only, enforced on startup);
    /// a Desktop Host (`desktop_channels = true`) defaults to `Personal` unless
    /// overridden to another mode such as `server`.
    fn from_host(desktop_channels: bool) -> Self {
        match std::env::var("LOOM_DEPLOYMENT_MODE") {
            Ok(value) if value.trim().eq_ignore_ascii_case("personal") => Self::Personal,
            Err(std::env::VarError::NotPresent) if desktop_channels => Self::Personal,
            _ => Self::Server,
        }
    }

    fn is_personal(self) -> bool {
        matches!(self, Self::Personal)
    }
}

fn nonempty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebConfig {
    pub listen: SocketAddr,
    #[serde(default)]
    pub public_origin: Option<String>,
    #[serde(default)]
    pub allow_insecure_lan: bool,
    pub ui_directory: PathBuf,
}

/// How many invalidations one process retains for replay. A client whose last
/// id has fallen out of this window resynchronizes instead.
const EVENT_LOG_CAPACITY: usize = 2048;
/// Live fan-out backlog per stream; a stream that falls further behind
/// resynchronizes, exactly like a Core lag.
const EVENT_HUB_CAPACITY: usize = 256;

/// One hub frame. Ids are assigned once, by the hub, so every Session observing
/// the same Core change sees the same number.
#[derive(Clone)]
enum HubEvent {
    Invalidate {
        seq: u64,
        change: Value,
    },
    /// The hub itself dropped Core invalidations; no stream can resume across it.
    Resync,
}

#[derive(Default)]
struct EventLogState {
    /// Highest id handed out so far. Ids start at 1 and never repeat.
    last_seq: u64,
    /// Newest frames, oldest first.
    ring: VecDeque<(u64, Value)>,
    /// Smallest last-delivered id from which the ring still holds every later
    /// frame. Ring eviction and hub lag both move it forward.
    floor: u64,
}

/// Process-wide invalidation ids. Memory only: a restart is a new `epoch` and
/// every client takes a fresh snapshot, so no cursor is persisted. The epoch is
/// the process token, compared before any sequence, so a restart can never be
/// resumed even once its fresh sequence catches up with an old cursor.
struct EventLog {
    /// The `WebState.epoch` of the process that assigns these ids.
    epoch: String,
    state: std::sync::Mutex<EventLogState>,
    live: broadcast::Sender<HubEvent>,
    // Same tenant boundary, separate backlog. Preview tokens are never resumable.
    fastloop: broadcast::Sender<Value>,
}

/// What one reconnecting stream gets before it joins the live fan-out.
struct EventReplay {
    frames: Vec<(u64, Value)>,
    /// Highest id this connection already accounts for: live frames at or below
    /// it were either replayed here or covered by the snapshot it is taking.
    watermark: u64,
    resync: bool,
}

impl EventLog {
    fn new(epoch: impl Into<String>) -> Arc<Self> {
        let (live, _) = broadcast::channel(EVENT_HUB_CAPACITY);
        let (fastloop, _) = broadcast::channel(EVENT_HUB_CAPACITY);
        Arc::new(Self {
            epoch: epoch.into(),
            state: Default::default(),
            live,
            fastloop,
        })
    }

    fn subscribe(&self) -> broadcast::Receiver<HubEvent> {
        self.live.subscribe()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, EventLogState> {
        // A panic elsewhere must not turn into a silently dead event stream.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Assign the next id, retain the frame for replay, then publish it. The ring
    /// is updated before the broadcast, so a snapshot always contains every id
    /// that was ever sent and no connection sees a duplicate or a hole.
    fn record(&self, mut change: Value) {
        // Both CoreService::subscribe and the tenant frame reader enter here.
        // Never allocate an invalidation id, even for a malformed preview.
        if change["method"] == "muse.fastloop.delta" {
            if let Some(params) = change.get_mut("params")
                && params["threadId"].as_str().is_some_and(|id| !id.is_empty())
                && params["delta"].is_string()
            {
                let _ = self.fastloop.send(params.take());
            }
            return;
        }
        let (seq, change) = {
            let mut state = self.lock();
            state.last_seq += 1;
            let seq = state.last_seq;
            state.ring.push_back((seq, change.clone()));
            while state.ring.len() > EVENT_LOG_CAPACITY {
                if let Some((dropped, _)) = state.ring.pop_front() {
                    state.floor = state.floor.max(dropped);
                }
            }
            (seq, change)
        };
        let _ = self.live.send(HubEvent::Invalidate { seq, change });
    }

    /// Core outran the hub. The lost changes were never assigned an id, so no
    /// client may resume across them: the next snapshot is required instead.
    fn lag(&self) {
        {
            let mut state = self.lock();
            state.floor = state.floor.max(state.last_seq + 1);
        }
        let _ = self.live.send(HubEvent::Resync);
    }

    /// No usable cursor always resynchronizes, and so does a cursor this process
    /// cannot continue from: another epoch (a restart, even when the new
    /// sequence has already caught up with the old cursor), an id ahead of the
    /// log, or a gap the ring already dropped.
    fn replay(&self, cursor: Option<&EventCursor>) -> EventReplay {
        let state = self.lock();
        let resync = cursor.is_none_or(|cursor| {
            cursor.epoch != self.epoch || cursor.seq > state.last_seq || cursor.seq < state.floor
        });
        match cursor {
            Some(cursor) if !resync => EventReplay {
                frames: state
                    .ring
                    .iter()
                    .filter(|(seq, _)| *seq > cursor.seq)
                    .cloned()
                    .collect(),
                watermark: state.last_seq,
                resync: false,
            },
            _ => EventReplay {
                frames: Vec::new(),
                watermark: state.last_seq,
                resync: true,
            },
        }
    }
}

/// Accepted epoch length. The epoch is a process token (`new_token()` today, so
/// 64 hex characters), never persisted and never migrated.
const CURSOR_EPOCH_MAX_LEN: usize = 64;
/// A sequence is a decimal `u64`, so 20 digits is the widest valid spelling.
const CURSOR_SEQ_MAX_DIGITS: usize = 20;
/// Upper bound on a whole `<epoch>:<seq>` cursor, checked before splitting.
const CURSOR_MAX_LEN: usize = CURSOR_EPOCH_MAX_LEN + 1 + CURSOR_SEQ_MAX_DIGITS;

/// A reconnect cursor: the process epoch the sequence belongs to, plus that
/// sequence. Comparing epochs first is what makes a restart un-resumable.
#[derive(Debug, Clone, PartialEq, Eq)]
struct EventCursor {
    epoch: String,
    seq: u64,
}

/// The wire event id, the one place the `<epoch>:<seq>` format is written.
fn event_id(epoch: &str, seq: u64) -> String {
    format!("{epoch}:{seq}")
}

/// Parse a reconnect cursor. Absent, empty, bare-numeric (a legacy client, which
/// cannot name an epoch and therefore cannot be resumed safely), malformed or
/// oversized values are all "no usable cursor" and take the resynchronize path.
fn parse_cursor(value: &str) -> Option<EventCursor> {
    let value = value.trim();
    if value.is_empty() || value.len() > CURSOR_MAX_LEN {
        return None;
    }
    let (epoch, seq) = value.rsplit_once(':')?;
    if epoch.is_empty() || epoch.len() > CURSOR_EPOCH_MAX_LEN {
        return None;
    }
    if seq.is_empty() || seq.len() > CURSOR_SEQ_MAX_DIGITS {
        return None;
    }
    if !seq.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(EventCursor {
        epoch: epoch.to_string(),
        seq: seq.parse().ok()?,
    })
}

fn last_event_id(headers: &HeaderMap) -> Option<EventCursor> {
    parse_cursor(headers.get("last-event-id")?.to_str().ok()?)
}

/// One task owns id assignment so the sequence stays global across Sessions. It
/// ends when Core's invalidation broadcast closes.
fn start_event_hub(core: &CoreService, events: Arc<EventLog>) -> JoinHandle<()> {
    let mut changes = core.subscribe();
    tokio::spawn(async move {
        loop {
            match changes.recv().await {
                Ok(change) => events.record(change),
                Err(broadcast::error::RecvError::Lagged(_)) => events.lag(),
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

#[derive(Clone)]
pub(crate) struct WebState {
    pub(crate) agents: Arc<computer_agent::AgentGrants>,
    pub(crate) computer: Arc<computer::Computer>,
    pub(crate) builtin_computer: Arc<builtin_computer::BuiltinComputer>,
    /// Per-node computer ports. Empty until a paired node advertises the
    /// transport; the local `computer` above stays the default device.
    pub(crate) node_computers: Arc<computer::NodeComputers>,
    pub(crate) native_discovery: Arc<native_discovery::NativeDiscovery>,
    pub(crate) core: CoreService,
    pub(crate) channels: Option<Arc<dyn ChannelHost>>,
    pub(crate) updates: Option<Arc<dyn UpdateHost>>,
    pub(crate) sessions: Arc<Sessions>,
    pub(crate) network: Arc<network::Network>,
    pub(crate) assets: PathBuf,
    pub(crate) cached_assets: Arc<std::collections::HashMap<String, String>>,
    pub(crate) epoch: String,
    pub(crate) requests: Arc<Semaphore>,
    pub(crate) uploads: Arc<Semaphore>,
    pub(crate) upload_attempts: Arc<uploads::Attempts>,
    pub(crate) files: Arc<resources::Handles>,
    pub(crate) downloads: Arc<downloads::Downloads>,
    pub(crate) nodes: Arc<nodes::Hub>,
    pub(crate) multiuser: Arc<multiuser::Multiuser>,
    pub(crate) events: Arc<EventLog>,
    /// The one identity authority. Every Session decision is re-checked here.
    pub(crate) identities: Arc<IdentityStore>,
    /// Bound background authentication mail work; no unbounded spawn-per-request.
    mail_jobs: Arc<Semaphore>,
    mail_config: Arc<mail_config::MailConfigStore>,
    /// Provider code exchange. Only verified profile data leaves it.
    pub(crate) oauth: Arc<OAuthManager>,
    /// Per-User Core children. A member's business never runs on the Owner's Core.
    pub(crate) tenants: Arc<TenantManager>,
    pub(crate) deployment: Deployment,
}

/// Owns only a network listener and its credentials. Stopping or dropping it
/// never stops, replaces, or creates a Core runner.
pub struct WebServer {
    network: Arc<network::Network>,
    sessions: Arc<Sessions>,
    deployment: Deployment,
    tenants: Arc<TenantManager>,
    builtin_computer: Arc<builtin_computer::BuiltinComputer>,
    reaper: JoinHandle<()>,
    shutdown: Option<oneshot::Sender<()>>,
    task: JoinHandle<std::io::Result<()>>,
}

impl WebServer {
    pub async fn start(
        core: CoreService,
        config: WebConfig,
        administrator: &str,
        data_dir: &std::path::Path,
    ) -> Result<Self> {
        Self::start_with_channels(core, config, administrator, None, data_dir).await
    }

    pub async fn start_with_channels(
        core: CoreService,
        config: WebConfig,
        administrator: &str,
        channels: Option<Arc<dyn ChannelHost>>,
        data_dir: &std::path::Path,
    ) -> Result<Self> {
        Self::start_with_sessions(
            core,
            config,
            Arc::new(Sessions::new(administrator)?),
            channels,
            data_dir,
        )
        .await
    }

    pub async fn start_with_sessions(
        core: CoreService,
        config: WebConfig,
        sessions: Arc<Sessions>,
        channels: Option<Arc<dyn ChannelHost>>,
        data_dir: &std::path::Path,
    ) -> Result<Self> {
        Self::start_with_services(core, config, sessions, channels, None, data_dir).await
    }

    pub async fn start_with_services(
        core: CoreService,
        config: WebConfig,
        sessions: Arc<Sessions>,
        channels: Option<Arc<dyn ChannelHost>>,
        updates: Option<Arc<dyn UpdateHost>>,
        data_dir: &std::path::Path,
    ) -> Result<Self> {
        ensure!(
            config.listen.ip().is_loopback() || config.allow_insecure_lan,
            "LAN HTTP must be explicitly enabled; use HTTPS or a trusted VPN on untrusted networks"
        );
        ensure!(
            config.ui_directory.is_absolute(),
            "Web UI directory must be absolute"
        );
        let assets = tokio::fs::canonicalize(&config.ui_directory)
            .await
            .context("Web UI directory is unavailable")?;
        ensure!(
            assets.is_dir() && assets.join("index.html").is_file(),
            "Web UI build is missing index.html"
        );
        let listener = TcpListener::bind(config.listen)
            .await
            .context("Web address could not be bound")?;
        let address = listener.local_addr()?;
        let network = Arc::new(network::Network::new(address, config.public_origin)?);
        let cached_assets = Arc::new(load_asset_cache(&assets).await);
        let nodes = nodes::Hub::for_core(&core, sessions.clone(), data_dir)?;
        // Boundary multi-user simulation owns a private sidecar next to the
        // credentials; a damaged sidecar fails closed instead of guessing. The
        // identity count it gates on is live, so adding a cloud user turns the
        // boundary on and deleting the last one restores personal mode.
        let multiuser = Arc::new(multiuser::Multiuser::open(data_dir, sessions.clone())?);
        // One process epoch, shared by the SSE wire ids and the event log that
        // validates cursors against it; never persisted.
        let epoch = new_token()?;
        // The Owner's log is built before the tenant manager: it is the manager's
        // owner-side handle, never a copy.
        let events = EventLog::new(epoch.clone());
        // Deployment is an explicit operator fact. A `personal` install is the
        // Desktop's own machine and keeps the legacy Token/ticket door; anything
        // else is a Server, which stays locked until its single Owner GitHub
        // identity is claimed. Nothing here is inferred from whether OAuth secrets
        // happen to be configured, so a Server with no provider stays locked
        // instead of silently becoming its own Owner.
        let deployment = Deployment::from_host(channels.is_some());
        ensure!(
            !deployment.is_personal() || config.listen.ip().is_loopback(),
            "personal deployment must listen on loopback only"
        );
        let (identities, bootstrap_code) = IdentityStore::open(
            data_dir,
            // A Server requires the one-time claim code for the first GitHub claim;
            // a personal install may claim from its own loopback Host without it.
            !deployment.is_personal(),
            nonempty_env("LOOM_OWNER_GITHUB_ID"),
            nonempty_env("LOOM_OWNER_GITHUB_LOGIN"),
        )
        .context("Web identity store is unavailable")?;
        if let Some(code) = bootstrap_code.as_deref() {
            // The one-time code is the only way to become Owner on an unclaimed
            // Server. It is printed once to the Host's own stderr and never stored
            // in clear, echoed by any route, or returned to a browser.
            eprintln!("loom-web: one-time Owner GitHub claim code: {code}");
        }
        let identities = Arc::new(identities);
        let oauth = Arc::new(OAuthManager::new(OAuthConfig::from_env()));
        // Tenant children are the only runtime a member ever reaches. The Host's
        // `tenant-core` entry point refuses the Desktop editor and an owner claim,
        // so the seam is armed against that adapter; `get_or_open` still fails
        // closed per member if a child cannot be started.
        let tenants = Arc::new(
            TenantManager::new(
                core.clone(),
                events.clone(),
                data_dir.to_owned(),
                std::env::current_exe().context("tenant core executable is unavailable")?,
                epoch.clone(),
            )
            .with_verified_editor_identity(true),
        );
        let builtin_computer = Arc::new(builtin_computer::BuiltinComputer::new(data_dir));
        let state = WebState {
            agents: computer_agent::AgentGrants::with_core(data_dir, address.port(), core.clone()),
            computer: Arc::new(computer::Computer::from_env()),
            builtin_computer: builtin_computer.clone(),
            node_computers: Arc::new(computer::NodeComputers::new()),
            native_discovery: Arc::new(native_discovery::NativeDiscovery::from_env()),
            core,
            channels,
            updates,
            sessions: sessions.clone(),
            network: network.clone(),
            assets,
            cached_assets,
            epoch: epoch.clone(),
            requests: Arc::new(Semaphore::new(64)),
            uploads: Arc::new(Semaphore::new(4)),
            upload_attempts: Arc::new(uploads::Attempts::default()),
            files: Arc::new(resources::Handles::default()),
            downloads: Arc::new(downloads::Downloads::new()?),
            nodes,
            multiuser,
            events,
            identities,
            mail_jobs: Arc::new(Semaphore::new(8)),
            mail_config: Arc::new(mail_config::MailConfigStore::open(data_dir)),
            oauth,
            tenants,
            deployment,
        };
        // The hub must be running before the listener admits any `/events`, so a
        // stream never starts from an id no one is assigning.
        start_event_hub(&state.core, state.events.clone());
        sessions.enable();
        let tenants = state.tenants.clone();
        let idle_tenants = tenants.clone();
        // One housekeeping task, not two: the device-share ACL is swept every second
        // (an idle Host reads nothing but its own in-memory ledger and does no I/O)
        // and idle tenants are still evicted on the original minute. The share sweep
        // is what closes the window between two requests: a disabled-then-re-enabled
        // identity moved its `updatedAt`, so its grants are revoked here even if the
        // grantee never sends another request. The task ends with the same abort the
        // idle reaper already relied on.
        let share_state = state.clone();
        let reaper = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut ticks: u64 = 0;
            loop {
                tick.tick().await;
                ticks = ticks.wrapping_add(1);
                nodes::share::sweep_dead_shares(&share_state).await;
                if ticks % 60 == 0 {
                    idle_tenants.evict_idle(Duration::from_secs(15 * 60)).await;
                }
            }
        });
        let app = routes(state, builtin_computer.clone(), data_dir.to_owned());
        let (shutdown, stopped) = oneshot::channel();
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
        });
        Ok(Self {
            network,
            sessions,
            deployment,
            tenants,
            reaper,
            builtin_computer,
            shutdown: Some(shutdown),
            task,
        })
    }

    pub fn status(&self) -> Value {
        let addresses = self.network.addresses().unwrap_or_default();
        let mut status = json!({"enabled":!self.task.is_finished(), "addresses":addresses, "listen":self.network.listen.to_string(), "sessions":self.sessions.count(), "sessionLifetimeSeconds":SESSION_LIFETIME.as_secs()});
        if let Some(address) = addresses.first() {
            status["origin"] = json!(address.origin);
        }
        status
    }
    pub fn administrator_token(&self) -> String {
        self.sessions.administrator_token()
    }
    pub fn rotate(&self) -> Result<String> {
        let token = new_token()?;
        self.sessions.rotate(&token)?;
        Ok(token)
    }
    pub fn login_ticket(&self) -> Result<Value> {
        ensure!(!self.task.is_finished(), "Web service is disabled");
        // The Desktop Owner ticket is a local single-user convenience. On a Server
        // the only way to an Owner Session is the verified GitHub claim plus a
        // per-identity ticket, so this lease is refused outright rather than
        // becoming a second, unverified door.
        ensure!(
            self.deployment.is_personal(),
            "the desktop login ticket exists only in personal deployment; claim the Owner with GitHub instead"
        );
        Ok(
            json!({"ticket":self.sessions.login_ticket()?,"expiresInSeconds":LOGIN_TICKET_LIFETIME.as_secs()}),
        )
    }
    pub async fn shutdown(mut self) {
        self.sessions.suspend();
        self.builtin_computer.close();
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.reaper.abort();
        self.tenants.shutdown_all().await;
        if tokio::time::timeout(Duration::from_secs(1), &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
        }
    }
}

impl Drop for WebServer {
    fn drop(&mut self) {
        self.builtin_computer.close();
        self.reaper.abort();
        self.sessions.suspend();
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.task.abort();
    }
}

fn routes(
    state: WebState,
    builtin: Arc<builtin_computer::BuiltinComputer>,
    data_dir: PathBuf,
) -> Router {
    // Host-global capabilities stay strictly Owner-only: local machine discovery,
    // shared Owner Core MCP grant/mode controls, the Host's own local desktop
    // (`/computer/{status,preview,view,frame,control,input,...}`), shared avatars,
    // and whole-machine updates. Tenant-isolated surfaces (workspaces, files,
    // per-tenant paired nodes, per-node remote desktop, per-tenant approvals, and
    // fail-closed tenant channels) live in `authenticated` below and derive their
    // tenant strictly from the verified Session.
    let host_global = Router::new()
        .route("/computer/builtin/status", get(builtin_computer::status))
        .route("/computer/builtin/start", post(builtin_computer::start))
        .route("/computer/builtin/stop", post(builtin_computer::stop))
        .route("/computer/builtin/ticket", post(builtin_computer::ticket))
        .route("/computer/builtin/vnc", get(builtin_computer::vnc))
        .route("/native-discovery/home", post(native_discovery::set_home))
        .route("/native-discovery", post(native_discovery::catalog))
        .route("/native-discovery/preview", post(native_discovery::preview))
        .route(
            "/native-discovery/import-mcp",
            post(native_discovery::import_mcp),
        )
        .route("/computer/agents/grant", post(computer_agent::grant))
        .route("/computer/agents/list", post(computer_agent::list))
        .route("/computer/agents/revoke", post(computer_agent::revoke))
        .route(
            "/computer/agents/mode",
            post(computer_agent::set_control_mode),
        )
        .route(
            "/computer/agents/mode/status",
            post(computer_agent::control_mode_status),
        )
        .route("/computer/status", post(computer::status))
        .route("/computer/preview", post(computer::preview))
        .route("/computer/view", post(computer::view))
        .route("/computer/frame", post(computer::frame))
        .route("/computer/control", post(computer::control))
        .route("/computer/control/heartbeat", post(computer::heartbeat))
        .route("/computer/control/release", post(computer::release))
        .route("/computer/input", post(computer::input))
        .route("/computer/view/stop", post(computer::stop))
        .route(
            "/avatars",
            post(avatars::avatar).layer(DefaultBodyLimit::max(24 * 1024 * 1024)),
        )
        .route("/updates", post(updates::request))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_owner));
    // The identity surface that must work before any Session exists: the login
    // screen reads the policy, an invite link is validated, and the provider
    // redirect starts and completes. No handler here can act on an account
    // without the identity store's own decision.
    let auth_public: Router<WebState> = Router::new()
        .route("/status", get(auth_status))
        .route("/login", post(auth_login))
        .route("/password/request", post(auth_password_request))
        .route("/password/reset", post(auth_password_reset))
        .route("/email/verify", post(auth_email_verify))
        .route("/invite/validate", post(auth_invite_validate))
        .route("/invite/redeem", post(auth_invite_redeem))
        .route("/oauth/{provider}/start", post(auth_oauth_start))
        .route("/oauth/{provider}/callback", get(auth_oauth_callback));
    // Self-service identity. Every handler reads the identity from the verified
    // Session in the request extensions, never from the body, so a bound caller
    // can only ever act on its own account.
    let auth_self: Router<WebState> = Router::new()
        .route("/me", get(auth_me))
        .route("/me/password", post(auth_me_password))
        .route("/me/email/verification", post(auth_me_email_verification))
        .route(
            "/me/credentials/{credential_id}",
            delete(auth_me_credential_delete),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate));
    let auth: Router<WebState> = Router::new().merge(auth_public).merge(auth_self);
    // The Owner console owns identity, invites, status and business inspection. Its
    // handlers prove Owner-ness themselves; the wiring additionally requires a live
    // Session and the Owner role before any handler runs.
    let admin: Router<WebState> = admin::routes()
        .route(
            "/mail/config",
            get(admin_mail_config).patch(admin_mail_config_save),
        )
        .route("/mail/test", post(auth_admin_mail_test))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_owner))
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate));
    let authenticated: Router<WebState> = Router::new()
        .route(
            "/uploads",
            post(uploads::upload).layer(DefaultBodyLimit::max(uploads::max_bytes() + 16384)),
        )
        .route("/uploads/reconcile", post(uploads::reconcile))
        .route("/downloads", post(downloads::prepare))
        .route(
            "/threads/{thread_id}/workspace-file",
            get(thread_workspace_download),
        )
        .route("/auth/me/export", get(member_export::export))
        .route("/attachments", post(resources::attachment))
        // These handlers derive their root/Core solely from the authenticated Session.
        .route("/workspaces", post(workspaces::browse))
        .route("/workspaces/inspect", post(workspaces::inspect))
        .route("/workspaces/create", post(workspaces::create_directory))
        .route("/workspaces/read", post(workspaces::read_file))
        .route(
            "/workspaces/write",
            post(workspaces::write_file).layer(DefaultBodyLimit::max(2 * 1024 * 1024)),
        )
        .route("/files", post(resources::files))
        .route("/files/bytes", post(resources::binary))
        // Tenant-isolated approval review queue (host local desktop & MCP grant wiring remain Owner-only).
        .route(
            "/computer/agents/approvals/list",
            post(approvals_list_session),
        )
        .route(
            "/computer/agents/approvals/decide",
            post(computer_agent::approvals_decide_for_tenant),
        )
        // Per-node remote desktop ports: each handler derives the tenant solely from
        // the verified Session and enforces persisted node ownership (local host node rejected).
        .route(
            "/computer/nodes/{node_id}",
            post(computer::node_status_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/preview",
            post(computer::node_preview_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/view",
            post(computer::node_view_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/frame",
            post(computer::node_frame_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/control",
            post(computer::node_control_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/control/heartbeat",
            post(computer::node_heartbeat_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/control/release",
            post(computer::node_release_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/input",
            post(computer::node_input_for_tenant),
        )
        .route(
            "/computer/nodes/{node_id}/view/stop",
            post(computer::node_stop_for_tenant),
        )
        // Node-scoped agent screen control: one paired node of this Session's tenant, the
        // assistant and its MCP server from that same tenant's Core. The tenant comes from the
        // verified Session alone and the node must be owned by exactly that tenant. The Host's
        // own `/computer/agents/*` group stays Owner-only (`host_global` above) and is never
        // reached from these paths.
        .route(
            "/computer/nodes/{node_id}/agents/grant",
            post(computer_agent::node_grant),
        )
        .route(
            "/computer/nodes/{node_id}/agents/list",
            post(computer_agent::node_list),
        )
        .route(
            "/computer/nodes/{node_id}/agents/revoke",
            post(computer_agent::node_revoke),
        )
        .route(
            "/computer/nodes/{node_id}/agents/mode",
            post(computer_agent::node_set_mode),
        )
        .route(
            "/computer/nodes/{node_id}/agents/mode/status",
            post(computer_agent::node_mode_status),
        )
        // Tenant-isolated node registry & execution: every route scopes nodes, pairing
        // tickets, workspaces and run output strictly by `Session` tenant ownership.
        .route("/nodes", get(nodes::list))
        .route("/nodes/pair", post(nodes_pair_session))
        .route("/nodes/exec", post(nodes::exec))
        .route("/nodes/tasks/exec", post(nodes::task_exec))
        .route("/nodes/workspaces", post(nodes::prepare_workspace))
        .route("/nodes/workspaces/files", post(nodes::workspace_files))
        // Explicit interactive terminals and the owner-only ordinary-directory
        // routes they need. One merge; every handler derives its tenant from the
        // verified Session and the two directory handlers re-check the live Owner
        // verdict themselves.
        .merge(nodes::process_pipe::terminal::routes())
        .route("/nodes/runs/{run_id}/output/{from}", get(nodes::output))
        .route("/nodes/{node_id}/revoke", post(nodes::revoke))
        // Device-share ACL (Wave3 3A): the owner tenant grants a closed, non-implying
        // scope set of one of its own nodes. The grantee then reaches the *same*
        // node-scoped computer and agent routes above through the proof it was
        // minted; no new transport and no new device path is introduced here. Every
        // handler derives the tenant from the verified Session alone.
        .route(
            "/nodes/{node_id}/shares",
            get(nodes::share::list_grants).post(nodes::share::create_grant),
        )
        .route(
            "/nodes/{node_id}/shares/{grant_id}/revoke",
            post(nodes::share::revoke_grant),
        )
        .route("/computer/shared-nodes", get(nodes::share::shared_nodes))
        // The node list the desktop client has always read. One handler, one
        // projection: `/computer/nodes` is an alias of `/nodes`, never a second
        // implementation and never a different shape.
        .route("/computer/nodes", get(nodes::list))
        // Tenant-keyed channel admission: Owner keeps Desktop channels; Member fails
        // closed (`501 channel_tenant_unsupported`) unless a tenant adapter is mounted.
        .route("/channels", post(channels_request_session))
        .route("/capabilities", get(capabilities))
        // Signed-in member directory (Wave II-1): the device-share picker's minimal
        // roster. The route is in `authenticated`, so a live Session comes first, and
        // the actor is that Session's own identity — never a query or body value.
        .route("/members/directory", get(members_directory))
        .route("/request", post(request))
        .route("/events", get(events))
        .route("/logout", post(logout))
        .route("/session", post(resume_session))
        .route("/session/renew", post(renew_session))
        .route("/devices", get(login_devices))
        .route("/devices/{device_id}/revoke", post(revoke_login_device))
        // Public share links (S1): creation/list/revoke run on the caller's own
        // Core; every handler reads the identity from the verified Session.
        .route(
            "/shares",
            post(shares::create_share).get(shares::list_shares),
        )
        .route("/shares/copy", post(shares::create_copy))
        .route("/shares/{share_id}", delete(shares::revoke_share))
        .merge(host_global)
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate));
    // The pre-identity multi-user simulation (`/cloud/*`) rehearses a shared Host
    // inside one installation: its roster and membership writes are exactly the
    // global identity surface a real Server must not expose. A Server never mounts
    // it; the identity store and `/admin` own that ground there.
    let cloud: Router<WebState> = if state.deployment.is_personal() {
        Router::new()
            .route("/cloud/users", get(cloud_users).post(cloud_create_user))
            .route("/cloud/users/{user_id}", delete(cloud_delete_user))
            .route("/cloud/camp-members/{camp_id}", get(cloud_camp_members))
            .route("/cloud/camp-members", post(cloud_add_camp_member))
            .route(
                "/cloud/camp-members/{camp_id}/{user_id}",
                delete(cloud_remove_camp_member),
            )
            .route_layer(middleware::from_fn_with_state(state.clone(), authenticate))
    } else {
        Router::new()
    };
    let api: Router<WebState> = Router::new()
        .merge(authenticated)
        .merge(cloud)
        .nest("/auth", auth)
        .nest("/admin", admin);
    Router::new()
        .merge(mcp_http::routes(state.clone(), data_dir))
        .nest("/api/v1", api)
        .route("/api/v1/computer-agent/rpc", post(computer_agent::rpc))
        .route("/api/v1/nodes/connect", get(nodes::connect))
        .route("/api/v1/nodes/shim", post(nodes::shim))
        .route("/api/v1/downloads/{token}", get(downloads::file))
        // Public share routes (S1): no session. The token is the only capability;
        // expired, revoked and unknown tokens answer the same generic 410.
        .route(
            "/api/v1/shares/public/{token}",
            get(shares::public_metadata),
        )
        // Same-origin content hrefs for the public page's frozen entry list.
        .route("/s/{token}/file/{*path}", get(shares::public_file))
        .route("/s/{token}", get(share_index))
        .route("/s/{token}/frame", get(shares::public_frame))
        .route("/api/v1/login", post(login))
        .route("/api/v1/login-ticket", post(redeem_login_ticket))
        .route("/", get(index))
        .route("/preview.html", get(preview_shell))
        // Exact root public files. Vite copies apps/web/public verbatim to the
        // Web root; only these names are served, never a directory.
        .route("/loom-favicon-9bd461c1.png", get(favicon_png))
        .route("/loom-favicon.svg", get(favicon_svg))
        // The only service worker: a plain root file that receives push and opens the
        // notification's same-origin link. It has no fetch handler and keeps no cache, so
        // it is never an offline shell; the boundary middleware already answers every
        // non-hashed file `no-store`, and the registration URL carries no query.
        .route("/push-sw.js", get(push_service_worker))
        // Installable-app metadata. Same exact-file allowlist as the favicons:
        // names, never a directory listing. `manifest.webmanifest` plus the
        // `loom-icon-*` names are what the shipped entry and manifest reference
        // today; the bare names are reserved by this contract so a renamed build
        // does not need a Rust change.
        .route("/manifest.webmanifest", get(root_file))
        .route("/apple-touch-icon.png", get(root_file))
        .route("/icon-192.png", get(root_file))
        .route("/icon-512.png", get(root_file))
        .route("/icon-maskable-512.png", get(root_file))
        .route("/loom-icon-192.png", get(root_file))
        .route("/loom-icon-512.png", get(root_file))
        .route("/loom-icon-maskable-192.png", get(root_file))
        .route("/loom-icon-maskable-512.png", get(root_file))
        .route(
            "/preview-assets/{token}/{*path}",
            get(resources::preview_asset),
        )
        .route("/pdfjs/{*path}", get(pdfjs_asset))
        .route("/assets/{*path}", get(asset))
        .layer(Extension(builtin))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), boundary))
        .with_state(state)
}

fn error(status: StatusCode, code: &'static str) -> Response {
    (status, Json(json!({"error":{"code":code}}))).into_response()
}

async fn boundary(State(state): State<WebState>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let origin = req.headers().get(header::ORIGIN);
    let preview_shell = req.uri().path() == "/preview.html";
    let download = req.uri().path().starts_with("/api/v1/downloads/");
    let preview_asset = req.uri().path().starts_with("/preview-assets/")
        && matches!(
            *req.method(),
            axum::http::Method::GET | axum::http::Method::HEAD
        );
    // The Web entry's only address-bar state: `/?section=<id>`. Every other query
    // is still refused below.
    let settings_query = req.uri().query().unwrap_or_default();
    let settings_link = is_settings_deep_link(req.method(), req.uri().path(), settings_query);
    // The provider redirect is the one address-bar GET that carries a query; it is
    // admitted only with the bounded provider keys (see `is_oauth_callback`).
    let oauth_callback = is_oauth_callback(req.method(), req.uri().path(), settings_query);
    // The Owner console's single file-read route carries one bounded `path` and
    // nothing else (see `is_admin_inspect_file`). Auth, the Owner gate and the
    // tenant's own registered-file listing still decide the response.
    let admin_inspect_file = is_admin_inspect_file(req.method(), req.uri().path(), settings_query);
    // The signed-in member directory is the fourth and last query this boundary
    // admits: one exact GET path with at most the three bounded paging keys (see
    // `is_member_directory_query`). The route itself still requires a live Session.
    let member_directory_query =
        is_member_directory_query(req.method(), req.uri().path(), settings_query);
    // Public share routes (S1): the sandboxed frame's subrequests arrive with an
    // opaque origin (`Origin: null`). The same tolerance the preview assets
    // already apply covers exactly these GET routes and nothing else.
    let public_share = is_public_share_route(req.method(), req.uri().path());
    let public_share_frame = is_public_share_frame(req.method(), req.uri().path());
    let checked_origin = if (preview_asset || public_share) && origin.is_some_and(|v| v == "null") {
        None
    } else {
        origin.and_then(|v| v.to_str().ok())
    };
    let member_export_query =
        *req.method() == axum::http::Method::GET && req.uri().path() == "/api/v1/auth/me/export";
    let pdfjs_worker_query = is_pdfjs_worker_query(req.method(), req.uri().path(), settings_query);
    let mut response = if !state.network.allows(host, checked_origin)
        || origin.is_some_and(|value| value.to_str().is_err())
    {
        error(StatusCode::FORBIDDEN, "origin_not_allowed")
    } else if req.uri().query().is_some()
        && !preview_asset
        && !settings_link
        && !oauth_callback
        && !admin_inspect_file
        && !member_export_query
        && !member_directory_query
        && !pdfjs_worker_query
        && workspace_download_path(req.method(), req.uri().path(), settings_query).is_none()
        && builtin_computer::ticket_query(req.method(), req.uri()).is_none()
    {
        // Ordinary credentials and API parameters have no query representation.
        // Download capabilities use a separate, short-lived token route. The one
        // exception is the bounded settings link admitted above.
        error(StatusCode::BAD_REQUEST, "query_not_allowed")
    } else {
        next.run(req).await
    };
    let immutable = response.extensions().get::<ImmutableAsset>().is_some();
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if immutable {
            "public, max-age=31536000, immutable"
        } else if download {
            "no-store, no-transform"
        } else {
            "no-store"
        }),
    );
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; manifest-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; media-src 'self' blob: data:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"));
    if preview_asset && response.status().is_success() {
        // Preserve the existing resource response policy, including direct navigation.
        response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
            "sandbox allow-scripts; default-src 'none'; script-src http: https: data: 'unsafe-inline' 'unsafe-eval'; style-src http: https: 'unsafe-inline'; img-src http: https: data: blob:; font-src http: https: data:; connect-src http: https: ws: wss:; frame-src http: https: data:; frame-ancestors 'self'; object-src 'none'; base-uri http: https:; form-action 'none'"));
    }
    if public_share_frame && response.status().is_success() {
        // The shared page renders inside an opaque-origin sandbox: scripts run,
        // but nothing loads, sends, navigates or submits, and only the share
        // page may frame it. No popups, no forms, no same-origin, no network.
        response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"));
    }
    if preview_shell && response.status().is_success() {
        // Only the trusted HTML preview shell gets these capabilities. Keep its CSP
        // sandbox aligned with the Web iframe; workspace/API policies stay strict.
        response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
            "sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-modals; default-src 'none'; script-src http: https: data: 'unsafe-inline' 'unsafe-eval'; style-src http: https: 'unsafe-inline'; img-src http: https: data: blob:; font-src http: https: data:; connect-src http: https: ws: wss:; frame-src http: https: data:; frame-ancestors 'self'; object-src 'none'; base-uri http: https:; form-action http: https:"));
    }
    if preview_asset {
        response.headers_mut().insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        );
    }
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(if preview_shell || preview_asset || public_share_frame {
            "camera=(), microphone=(), geolocation=()"
        } else {
            "camera=(), microphone=(self), geolocation=()"
        }),
    );
    response
}

/// Public share routes (S1): only these GET/HEAD paths tolerate an opaque
/// `Origin: null` (the sandboxed frame's subrequests) — never an authenticated
/// API path and never another method.
fn is_public_share_route(method: &Method, path: &str) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
        && (path == "/s" || path.starts_with("/s/") || path.starts_with("/api/v1/shares/public/"))
}

/// The sandboxed frame response: `GET /s/<token>/frame` with a well-shaped
/// token. The boundary owns this response's CSP; the handler re-proves the
/// share before serving any bytes.
fn is_public_share_frame(method: &Method, path: &str) -> bool {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return false;
    }
    let Some(rest) = path.strip_prefix("/s/") else {
        return false;
    };
    let Some(token) = rest.strip_suffix("/frame") else {
        return false;
    };
    !token.is_empty() && !token.contains('/') && loom_core::shares::valid_share_token(token)
}

/// The Web entry's address-bar query: `/` with `GET`/`HEAD` and exactly one `section`
/// key whose value is a bounded identifier. Unknown or empty names resolve in the page, so
/// the server keeps no copy of the section list; everything else stays `query_not_allowed`.
fn is_settings_deep_link(method: &Method, path: &str, query: &str) -> bool {
    if path != "/" || !matches!(*method, Method::GET | Method::HEAD) {
        return false;
    }
    let Some(section) = query.strip_prefix("section=") else {
        return false;
    };
    if section.len() > 32 {
        return false;
    }
    // `%`, `&`, `+`, `=`, `#`, `.`, `/` and non-ASCII never match: no encoded delimiter.
    section
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The PDF.js worker script is loaded with a version cache-buster (`?v=<pdfjs version>`).
/// Only that exact worker path with a single bounded ASCII version token is admitted.
fn is_pdfjs_worker_query(method: &Method, path: &str, query: &str) -> bool {
    if path != "/pdfjs/pdf.worker.min.mjs" || !matches!(*method, Method::GET | Method::HEAD) {
        return false;
    }
    let Some(version) = query.strip_prefix("v=") else {
        return false;
    };
    !version.is_empty()
        && version.len() <= 32
        && version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}

/// The provider redirect is the second and last query the boundary admits: `GET
/// /api/v1/auth/oauth/{github|google}/callback` with at most a handful of bounded
/// provider keys. Anything else — an unknown key, an empty value, a raw delimiter —
/// stays `query_not_allowed`, and the OAuth module re-checks the `state`/`code`
/// shape after decoding.
fn is_oauth_callback(method: &Method, path: &str, query: &str) -> bool {
    if !matches!(*method, Method::GET) {
        return false;
    }
    let Some(provider) = path
        .strip_prefix("/api/v1/auth/oauth/")
        .and_then(|rest| rest.strip_suffix("/callback"))
    else {
        return false;
    };
    if !matches!(provider, "github" | "google") {
        return false;
    }
    if query.is_empty() || query.len() > 4096 {
        return false;
    }
    let mut pairs = 0usize;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            return false;
        };
        if !matches!(
            key,
            "code" | "state" | "error" | "error_description" | "error_uri" | "scope" | "prompt"
        ) {
            return false;
        }
        if value.is_empty() || value.len() > 2048 {
            return false;
        }
        // Printable ASCII only: a provider code legitimately carries `/`, `.`, `-`
        // and `_`, so those stay legal, but a control byte, a space or a non-ASCII
        // run is never part of a provider redirect and is refused before decoding.
        if !value.bytes().all(|byte| byte.is_ascii_graphic()) {
            return false;
        }
        pairs += 1;
    }
    pairs <= 8
}

/// Live identity decision for one Session, re-checked on every request and every
/// SSE frame instead of trusted from the Session row.
///
/// `None` means "serve nothing": the identity is unknown or disabled, the Server
/// has not claimed its Owner, the member door is closed, or the row's role and the
/// Session's id disagree about Owner-ness.
fn identity_role(state: &WebState, user_id: &str) -> Option<UserRole> {
    live_role(&state.identities, state.deployment, user_id)
}

/// [`identity_role`] against the handles a long-lived stream may own: the identity
/// store and the deployment mode, nothing else of the Web state.
fn live_role(
    identities: &IdentityStore,
    deployment: Deployment,
    user_id: &str,
) -> Option<UserRole> {
    let personal = deployment.is_personal();
    // Personal Desktop compatibility is exactly this: the one local Owner keeps the
    // Host Token identity without a claimed GitHub account, and without an identity
    // store row at all.
    if personal && user_id == auth::CLOUD_OWNER_ID {
        return Some(UserRole::Owner);
    }
    let settings = identities.settings();
    // An unclaimed Server serves nobody. This is what makes an old Desktop Token, an
    // old Owner ticket and a stale persisted Session dead on a Server.
    if !personal && !settings.owner_github_bound {
        return None;
    }
    match identities.is_user_active_for_session(user_id).ok()? {
        UserRole::Owner => Some(UserRole::Owner),
        UserRole::Member if settings.allow_member_login => Some(UserRole::Member),
        UserRole::Member => None,
    }
}

/// The Session-level form of [`identity_role`]: the fixed Owner id is the only
/// Owner Session, and no other id is ever served as the Owner.
fn session_role(state: &WebState, session: &Session) -> Option<UserRole> {
    let role = identity_role(state, &session.cloud_user_id)?;
    ((role == UserRole::Owner) == session.is_cloud_owner()).then_some(role)
}

fn bearer_session(state: &WebState, headers: &HeaderMap) -> Option<Arc<Session>> {
    let token = headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")?;
    let session = state.sessions.authenticate(token)?;
    session_role(state, &session).map(|_| session)
}

/// The Owner console's one file-read GET is one of the four bounded queries the
/// boundary admits: `GET /api/v1/admin/users/{id}/inspect/file?path=…` with a
/// structurally valid user id and exactly one bounded `path` key.
///
/// This only decides that the query *shape* is admissible. Admission to the file
/// itself stays where it belongs: the route lives under `/admin` (so a live
/// Session and the Owner role are required) and the handler serves only a path its
/// own tenant listing returned, after the credential-shape refusal.
fn is_admin_inspect_file(method: &Method, path: &str, query: &str) -> bool {
    if !matches!(*method, Method::GET) {
        return false;
    }
    let Some(rest) = path.strip_prefix("/api/v1/admin/users/") else {
        return false;
    };
    let Some(user_id) = rest.strip_suffix("/inspect/file") else {
        return false;
    };
    if tenants::validate_user_id(user_id).is_err() {
        return false;
    }
    if query.is_empty() || query.len() > 4096 {
        return false;
    }
    // Exactly one key: `path=` with a non-empty printable-ASCII value. A second
    // `&`-separated pair, a bare key or any other name is refused here.
    let Some(value) = query.strip_prefix("path=") else {
        return false;
    };
    if value.is_empty() || value.contains('&') {
        return false;
    }
    value.bytes().all(|byte| byte.is_ascii_graphic())
}

/// The member directory's own query, parsed once so the boundary and the handler
/// cannot disagree about what a directory request is.
#[derive(Debug, Default, PartialEq, Eq)]
struct MemberDirectoryQuery {
    /// The needle, already percent-decoded. `None` and the empty string both mean
    /// "filter nothing"; the store trims and case-folds it.
    q: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

/// One bounded decimal paging value: digits only, at most six of them, so a
/// caller can neither spell a negative page nor make the store walk past its own
/// rows (the store floors, caps and defaults the two numbers it actually uses).
fn directory_paging_value(value: &str) -> Option<usize> {
    if value.is_empty() || value.len() > 6 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

/// The one admitted form of `GET /api/v1/members/directory`: at most one each of
/// `q`, `limit` and `offset`, no other key, no empty value, no duplicate key and
/// no value longer than 256 bytes. An absent query is the default page, so
/// `?`, `?q=`, and `?q=a&q=b` are three different answers: empty, refused,
/// refused.
fn parse_member_directory_query(query: &str) -> Option<MemberDirectoryQuery> {
    let mut parsed = MemberDirectoryQuery::default();
    if query.is_empty() {
        return Some(parsed);
    }
    if query.len() > 768 {
        return None;
    }
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        if value.is_empty() || value.len() > 256 {
            return None;
        }
        // Printable ASCII only: a `%XX` escape is legal, a raw control byte, a
        // space or a non-ASCII run is not. The decoder below is what turns an
        // escape into the UTF-8 byte run the store compares.
        if !value.bytes().all(|byte| byte.is_ascii_graphic()) {
            return None;
        }
        match key {
            "q" => {
                if parsed.q.is_some() {
                    return None;
                }
                parsed.q = Some(percent_decode(value)?);
            }
            "limit" => {
                if parsed.limit.is_some() {
                    return None;
                }
                parsed.limit = Some(directory_paging_value(value)?);
            }
            "offset" => {
                if parsed.offset.is_some() {
                    return None;
                }
                parsed.offset = Some(directory_paging_value(value)?);
            }
            _ => return None,
        }
    }
    Some(parsed)
}

/// The signed-in member directory is the fourth bounded query the boundary admits:
/// `GET /api/v1/members/directory` with at most the three bounded paging keys above,
/// and nothing else.
///
/// This only decides that the query *shape* is admissible. The route lives in
/// `authenticated`, so a live Session still comes first, and the identity store
/// still decides which rows one page may contain.
fn is_member_directory_query(method: &Method, path: &str, query: &str) -> bool {
    matches!(*method, Method::GET)
        && path == MEMBER_DIRECTORY_PATH
        && parse_member_directory_query(query).is_some()
}

/// The one path the directory rules are written against: the API group is nested
/// under `/api/v1`, so this is the full request path the boundary sees.
const MEMBER_DIRECTORY_PATH: &str = "/api/v1/members/directory";

async fn authenticate(State(state): State<WebState>, mut req: Request, next: Next) -> Response {
    let token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    // Native WebSockets cannot attach an Authorization header. Exchange two
    // one-use proofs only on this exact route. Never accept this cookie as a
    // bearer for any other authenticated request.
    let uri = req
        .extensions()
        .get::<axum::extract::OriginalUri>()
        .map_or(req.uri(), |original| &original.0);
    let session = if let Some(key) = builtin_computer::ticket_query(req.method(), uri) {
        if token
            .and_then(|t| state.sessions.authenticate(t))
            .is_some_and(|s| session_role(&state, &s) == Some(UserRole::Member))
        {
            return error(StatusCode::NOT_FOUND, "resource_not_found");
        }
        let Some(service) = req
            .extensions()
            .get::<Arc<builtin_computer::BuiltinComputer>>()
        else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "builtin_unavailable");
        };
        let Some(admission) = service.consume(&state, req.headers(), key, token) else {
            return error(StatusCode::UNAUTHORIZED, "session_required");
        };
        let session = admission.session.clone();
        req.extensions_mut().insert(admission);
        Some(session)
    } else {
        token.and_then(|token| state.sessions.authenticate(token))
    };
    let Some(session) = session else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    // The identity store, not the Session row, decides whether this Session may be
    // served: a deleted, disabled or unclaimed identity loses its Session on the
    // very next request — including one whose registry row has not been revoked yet.
    if session_role(&state, &session).is_none() {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    req.extensions_mut().insert(session);
    next.run(req).await
}

/// Host-global routes: the Host's own machine, its filesystem and its global
/// settings are one shared capability with no per-identity ownership record, so
/// a member is refused here before the handler — and therefore before any node,
/// disk or Core call — runs. Owner-ness is the identity store's live verdict, so
/// closing or disabling an identity closes this surface on the next request.
async fn require_owner(State(state): State<WebState>, req: Request, next: Next) -> Response {
    // The Session is already in the extensions when the auth layer ran first, and
    // still in the header otherwise; both resolve through the same registry, so
    // this gate does not depend on the order the two layers wrap the route.
    let session = match req.extensions().get::<Arc<Session>>().cloned() {
        Some(session) => Some(session),
        None => req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .and_then(|token| state.sessions.authenticate(token)),
    };
    let Some(session) = session else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    if let Some(denial) = owner_route_denial(session_role(&state, &session)) {
        return denial;
    }
    next.run(req).await
}

fn owner_route_denial(role: Option<UserRole>) -> Option<Response> {
    (role != Some(UserRole::Owner)).then(|| error(StatusCode::NOT_FOUND, "resource_not_found"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Login {
    protocol_version: u32,
    administrator_token: String,
    #[serde(default)]
    editor: Option<EditorResume>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    device_label: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EditorResume {
    client_id: String,
    proof: String,
}

async fn login(
    State(state): State<WebState>,
    body: std::result::Result<Json<Login>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let _transition = state.multiuser.identity_transition.read().await;
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_login");
    };
    // The Host Token is the Desktop's own local convenience and exists only in
    // personal deployment. A Server never admits it, whatever its value, so an
    // unclaimed Server cannot be taken over with the old administrator Token.
    if !state.deployment.is_personal() {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    if !host_web_protocol_admitted(body.protocol_version) {
        return error(StatusCode::CONFLICT, "protocol_incompatible");
    }
    let grant = match state
        .sessions
        .authorize_cloud_login(&body.administrator_token)
    {
        Ok(grant) => grant,
        Err(failure) => return login_failure(failure),
    };
    finish_login(
        state.clone(),
        body.editor,
        LoginGrant::Password(grant),
        DeviceClaim {
            id: body.device_id,
            label: body.device_label,
        },
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TicketLogin {
    protocol_version: u32,
    ticket: String,
    #[serde(default)]
    editor: Option<EditorResume>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    device_label: Option<String>,
}

enum LoginGrant {
    Password(auth::CloudLogin),
    Ticket(TicketGrant),
}

async fn redeem_login_ticket(
    State(state): State<WebState>,
    body: std::result::Result<Json<TicketLogin>, axum::extract::rejection::JsonRejection>,
) -> Response {
    // Fence authorize_ticket through async finish_login and issue. Do not take
    // another read lock in finish_login (a pending writer would deadlock).
    let _transition = state.multiuser.identity_transition.read().await;
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_login");
    };
    if !host_web_protocol_admitted(body.protocol_version) {
        return error(StatusCode::CONFLICT, "protocol_incompatible");
    }
    let grant = match state.sessions.authorize_ticket(&body.ticket) {
        Ok(grant) => grant,
        Err(failure) => return ticket_failure(failure),
    };
    // The ticket only names a subject; the identity store decides whether that
    // subject may become a Session at all. An old Desktop Owner ticket therefore
    // stops working on a Server the moment the Server is not personal - and stays
    // dead there while the Owner claim is outstanding.
    if identity_role(&state, grant.user_id()).is_none() {
        return error(StatusCode::UNAUTHORIZED, "login_ticket_invalid");
    }
    finish_login(
        state.clone(),
        body.editor,
        LoginGrant::Ticket(grant),
        DeviceClaim {
            id: body.device_id,
            label: body.device_label,
        },
    )
    .await
}

async fn finish_login(
    state: WebState,
    editor: Option<EditorResume>,
    grant: LoginGrant,
    device: DeviceClaim,
) -> Response {
    let user_id = match &grant {
        LoginGrant::Password(login) => login.user.id.clone(),
        LoginGrant::Ticket(grant) => grant.user_id().to_owned(),
    };
    // The Session identity is decided here by the live identity store, never by
    // the ticket table or the Host Token alone: unknown, disabled, unclaimed or
    // member-gate-closed identities cannot become a Session.
    let Some(role) = identity_role(&state, &user_id) else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    // Strict Owner agreement: the fixed Owner id is the only Owner Session, and a
    // member row can never be served as one.
    if (role == UserRole::Owner) != (user_id == auth::CLOUD_OWNER_ID) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let member = role == UserRole::Member;
    // A member's editor belongs to the member's own Core. No Owner draft, editor
    // proof or data directory is involved. The temporary transport identity only
    // bootstraps Core's registered editor; only the returned id enters the Session.
    let (client_id, identity) = if member {
        let tenant = match state.tenants.get_or_open(&user_id).await {
            Ok(tenant) => tenant,
            Err(err) => {
                eprintln!("loom-web: tenant get_or_open failed for {user_id}: {err:#}");
                return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable");
            }
        };
        let bootstrap = match new_token().and_then(|id| DraftClient::verified_web(&id)) {
            Ok(client) => client,
            Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable"),
        };
        let identity = match tenant
            .core
            .request_for_editor_as_owner("host.editor.resolve", Value::Null, bootstrap, false)
            .await
        {
            Ok(reply) if reply.error.is_none() => reply.result.unwrap_or(Value::Null),
            _ => return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable"),
        };
        let Some(client_id) = identity["clientId"].as_str().map(str::to_owned) else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable");
        };
        if DraftClient::verified_web(&client_id).is_err() {
            return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable");
        }
        (client_id, Value::Null)
    } else {
        let identity = match state
            .core
            .request("host.editor.resolve", json!(editor))
            .await
        {
            Ok(reply) if reply.error.is_none() => reply.result.unwrap_or(Value::Null),
            _ => return error(StatusCode::UNAUTHORIZED, "editor_resume_denied"),
        };
        let Some(client_id) = identity["clientId"].as_str().map(str::to_owned) else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable");
        };
        (client_id, identity)
    };
    let ticket = matches!(grant, LoginGrant::Ticket(_));
    let result = match grant {
        LoginGrant::Password(login) => {
            state
                .sessions
                .issue_cloud_with_device(login.generation, client_id, &login.user, device)
        }
        LoginGrant::Ticket(grant) => state
            .sessions
            .issue_ticket_with_device(grant, client_id, device),
    };
    match result {
        Ok((token, session)) => {
            let mut body = json!({"protocolVersion":HOST_WEB_PROTOCOL_VERSION,"token":token,"clientId":session.client_id,"cloudUser":state.sessions.cloud_user(&session),"deviceId":session.device_id,"epoch":state.epoch,"channels":if !member && state.channels.is_some() { "desktop" } else { "unsupported" }});
            // Tenant uploads and downloads are resolved from the proved Session;
            // Host channels and Owner editor proofs remain unavailable to members.
            body["fileTransfers"] = downloads::capabilities(&state);
            if !member {
                body["editorProof"] = identity["proof"].clone();
                body["ownerId"] = identity["ownerId"].clone();
            }
            let mut response = state.sessions.timing(&session);
            response
                .as_object_mut()
                .expect("session timing")
                .extend(body.as_object().expect("session response").clone());
            Json(response).into_response()
        }
        Err(DeviceLoginFailure::Revoked) => error(StatusCode::UNAUTHORIZED, "device_revoked"),
        Err(DeviceLoginFailure::Login(failure)) if ticket => ticket_failure(failure),
        Err(DeviceLoginFailure::Login(failure)) => login_failure(failure),
    }
}

fn ticket_failure(failure: LoginFailure) -> Response {
    match failure {
        LoginFailure::Unauthorized => error(StatusCode::UNAUTHORIZED, "login_ticket_invalid"),
        failure => login_failure(failure),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionResume {
    #[serde(default)]
    editor: Option<EditorResume>,
    #[serde(default)]
    fork: bool,
}

// Bearer authentication is checked by the same middleware as every business API.
// Resume verifies both the Session binding and Core-owned editing proof. A copied
// tab may create a fresh editor but cannot choose another editor by submitting an ID.
async fn resume_session(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(body): Json<SessionResume>,
) -> Response {
    let _transition = state.multiuser.identity_transition.read().await;
    // A member has no Owner editor and no Owner draft registry: resume answers from the
    // Session and the identity store alone, and never asks the Owner's Core for an
    // editor on the member's behalf.
    match session_role(&state, &session) {
        Some(UserRole::Member) => {
            if body.fork {
                return error(StatusCode::CONFLICT, "fork_unavailable");
            }
            if body
                .editor
                .as_ref()
                .is_some_and(|editor| editor.client_id != session.client_id)
            {
                return error(StatusCode::UNAUTHORIZED, "editor_resume_denied");
            }
            if !state.sessions.is_live(&session) {
                return error(StatusCode::UNAUTHORIZED, "session_required");
            }
            let mut identity = json!({
                "protocolVersion": HOST_WEB_PROTOCOL_VERSION,
                "clientId": session.client_id,
                "cloudUser": state.sessions.cloud_user(&session),
                "deviceId": session.device_id,
                "fileTransfers": downloads::capabilities(&state),
                "channels": "unsupported",
            });
            identity.as_object_mut().expect("member identity").extend(
                state
                    .sessions
                    .timing(&session)
                    .as_object()
                    .expect("session timing")
                    .clone(),
            );
            return Json(identity).into_response();
        }
        Some(UserRole::Owner) => {}
        None => return error(StatusCode::UNAUTHORIZED, "session_required"),
    }
    // A browser reopened without a tab editor uses its persisted ordinary
    // Bearer only to create a fresh editor. Restoring an existing editor always
    // requires its Core proof; a caller cannot select another tab's drafts.
    if body
        .editor
        .as_ref()
        .is_some_and(|editor| editor.client_id != session.client_id)
        || (!body.fork && body.editor.is_none())
    {
        return error(StatusCode::UNAUTHORIZED, "editor_resume_denied");
    }
    let identity = if let Some(editor) = body.editor {
        match state
            .core
            .request("host.editor.resolve", json!(editor))
            .await
        {
            Ok(reply) if reply.error.is_none() => reply.result.unwrap_or(Value::Null),
            _ => return error(StatusCode::UNAUTHORIZED, "editor_resume_denied"),
        }
    } else {
        Value::Null
    };
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let mut identity = if body.fork {
        match state.core.request("host.editor.resolve", Value::Null).await {
            Ok(reply) if reply.error.is_none() => reply.result.unwrap_or(Value::Null),
            _ => return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable"),
        }
    } else {
        identity
    };
    let mut timing = state.sessions.timing(&session);
    let mut device_id = session.device_id.clone();
    if body.fork {
        let Some(client_id) = identity["clientId"].as_str() else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable");
        };
        match state.sessions.fork(&session, client_id.to_owned()) {
            Ok((token, child)) => {
                timing = state.sessions.timing(&child);
                device_id = child.device_id.clone();
                identity["token"] = json!(token);
            }
            Err(failure) => return login_failure(failure),
        }
    }
    identity
        .as_object_mut()
        .expect("Core identity")
        .extend(timing.as_object().expect("session timing").clone());
    identity["editorProof"] = identity["proof"].take();
    identity
        .as_object_mut()
        .expect("Core identity object")
        .remove("proof");
    identity["protocolVersion"] = json!(HOST_WEB_PROTOCOL_VERSION);
    identity["deviceId"] = json!(device_id);
    identity["fileTransfers"] = downloads::capabilities(&state);
    identity["channels"] = json!(if state.channels.is_some() {
        "desktop"
    } else {
        "unsupported"
    });
    Json(identity).into_response()
}

fn login_failure(failure: LoginFailure) -> Response {
    match failure {
        LoginFailure::Unauthorized => {
            error(StatusCode::UNAUTHORIZED, "invalid_administrator_token")
        }
        LoginFailure::Storage(failure) => storage_failure(failure),
        LoginFailure::Throttled | LoginFailure::Capacity => {
            error(StatusCode::TOO_MANY_REQUESTS, "login_limited")
        }
    }
}

async fn logout(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    match state.sessions.revoke(&session) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(failure) => storage_failure(AuthStoreFailure::saving(failure)),
    }
}

fn storage_failure(failure: AuthStoreFailure) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"error": {
            "code": "session_storage_unavailable", "message": failure.message()
        }})),
    )
        .into_response()
}

async fn renew_session(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    let _transition = state.multiuser.identity_transition.read().await;
    match state.sessions.renew(&session) {
        Ok(timing) => Json(timing).into_response(),
        Err(LoginFailure::Unauthorized) => error(StatusCode::UNAUTHORIZED, "session_required"),
        Err(failure) => login_failure(failure),
    }
}

// Login-device endpoints. Visibility and the Owner/Member gate live in the
// credential registry; the HTTP boundary only projects the agreed field names.
async fn login_devices(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    let devices = state
        .sessions
        .devices(&session)
        .into_iter()
        .map(|device| {
            json!({
                "deviceId": device.id,
                "label": device.label,
                "cloudUserId": device.cloud_user_id,
                "pairedAt": device.paired_at,
                "lastUsedAt": device.last_used_at,
                "revokedAt": device.revoked_at,
                "online": device.online,
            })
        })
        .collect::<Vec<_>>();
    Json(json!({"devices": devices})).into_response()
}

async fn revoke_login_device(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(device_id): Path<String>,
) -> Response {
    match state.sessions.revoke_device(&session, &device_id) {
        Ok(revoked) => Json(revoked).into_response(),
        // Unknown and forbidden devices are indistinguishable, as on the auth
        // registry's own gate. No existence leak through the route.
        Err(DeviceRevokeFailure::NotFound) => error(StatusCode::NOT_FOUND, "resource_not_found"),
        Err(DeviceRevokeFailure::Storage(failure)) => storage_failure(failure),
    }
}

// Boundary multi-user simulation endpoints. The read-only roster never carries
// tokens; identity creation is the only place a token is ever shown, exactly
// once; camp membership and identity deletion are managed by the Owner alone.
async fn cloud_users(
    State(state): State<WebState>,
    Extension(_session): Extension<Arc<Session>>,
) -> Response {
    Json(json!({"users": state.sessions.cloud_users()})).into_response()
}

async fn cloud_camp_members(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(camp_id): Path<String>,
) -> Response {
    match state
        .multiuser
        .visible_camp_members(&session.cloud_user_id, &camp_id)
    {
        Some(member_user_ids) => {
            Json(json!({"campId": camp_id, "memberUserIds": member_user_ids})).into_response()
        }
        // Unknown and forbidden are indistinguishable; existence stays small.
        None => error(StatusCode::NOT_FOUND, "resource_not_found"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CampMemberAdd {
    camp_id: String,
    user_id: String,
}

async fn cloud_add_camp_member(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: std::result::Result<Json<CampMemberAdd>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_camp_member");
    };
    // Only the Owner may extend a camp's member list, and only with a known
    // cloud user; every refusal is the same small denial.
    if !session.is_cloud_owner() || state.sessions.find_cloud_user(&body.user_id).is_none() {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    match state
        .multiuser
        .add_camp_member(&body.camp_id, &session.cloud_user_id, &body.user_id)
    {
        Ok(multiuser::AddMember::Added { member_user_ids }) => Json(
            json!({"ok": true, "campId": body.camp_id, "userId": body.user_id,
                "memberUserIds": member_user_ids}),
        )
        .into_response(),
        Ok(_) => error(StatusCode::NOT_FOUND, "resource_not_found"),
        Err(_) => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "multiuser_store_unavailable",
        ),
    }
}

/// `DELETE /api/v1/cloud/camp-members/{campId}/{userId}`: the Owner removes one
/// cloud user from one camp's cloud membership. The camp's own owner row always
/// stays, and an unknown camp, a foreign camp owner and a non-member are one
/// denial.
async fn cloud_remove_camp_member(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path((camp_id, user_id)): Path<(String, String)>,
) -> Response {
    if !session.is_cloud_owner() {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    match state
        .multiuser
        .remove_camp_member(&camp_id, &session.cloud_user_id, &user_id)
    {
        Ok(multiuser::RemoveMember::Removed { member_user_ids }) => Json(json!({
            "ok": true,
            "campId": camp_id,
            "userId": user_id,
            "memberUserIds": member_user_ids
        }))
        .into_response(),
        Ok(_) => error(StatusCode::NOT_FOUND, "resource_not_found"),
        Err(_) => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "multiuser_store_unavailable",
        ),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CloudUserCreate {
    user_id: String,
    #[serde(default)]
    display_name: String,
}

/// `POST /api/v1/cloud/users`: the Owner adds one cloud identity and receives
/// its one-time login token. Nothing about the identity is taken from the
/// caller except its id and label — a created identity is always a member — and
/// the registry, not this boundary, owns the token. Creating the first member is
/// what turns boundary mode on, so this route works on a personal Host too; only
/// the Owner may call it.
async fn cloud_create_user(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: std::result::Result<Json<CloudUserCreate>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_cloud_user");
    };
    if !session.is_cloud_owner() {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    if !valid_cloud_user_id(&body.user_id) {
        return error(StatusCode::BAD_REQUEST, "invalid_cloud_user");
    }
    let _transition = state.multiuser.identity_transition.write().await;
    if state.sessions.cloud_users().len() == 1 {
        for (method, key, camps) in [
            ("camps.list", "id", true),
            ("camps.hiddenList", "id", true),
            ("members.list", "agentId", false),
        ] {
            let reply = tokio::time::timeout(
                std::time::Duration::from_secs(10),
                state.core.request(method, json!({})),
            )
            .await;
            let Ok(Ok(reply)) = reply else {
                return error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "ownership_inventory_unavailable",
                );
            };
            let Some(rows) = reply
                .result
                .as_ref()
                .and_then(Value::as_array)
                .filter(|_| reply.error.is_none())
            else {
                return error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "ownership_inventory_unavailable",
                );
            };
            if !camps && state.multiuser.backfill_builtin_from_core(rows).is_err() {
                return error(StatusCode::CONFLICT, "builtin_owner_record_conflict");
            }
            if !state.multiuser.inventory_recorded(rows, key, camps) {
                return error(
                    StatusCode::CONFLICT,
                    "legacy_ownership_unverified_restore_verified_ownership_backup",
                );
            }
        }
    }
    let display_name = (!body.display_name.is_empty()).then_some(body.display_name.as_str());
    match state
        .sessions
        .create_cloud_member(&session, &body.user_id, display_name)
    {
        // The token is shown here and nowhere else, exactly once: the registry
        // keeps only its digest, and no roster or log ever carries it.
        Ok(created) => (
            StatusCode::CREATED,
            Json(json!({
                "ok": true,
                "user": created.user,
                "token": created.token,
                "createdAt": created.created_at,
            })),
        )
            .into_response(),
        Err(failure) => cloud_member_failure(failure),
    }
}

/// `DELETE /api/v1/cloud/users/{userId}`: the Owner removes one cloud identity.
/// The registry first persists a tombstone; shared cleanup then revokes its
/// execution nodes, Sessions/devices, tenant core and sidecar grants. A retry
/// accepts that tombstone even after the account row is gone, so a camp it owned becomes
/// invisible instead of outliving its identity. Deleting the last member returns
/// the Host to personal mode. The acting identity may never delete itself, and
/// every refusal is the same small denial.
async fn cloud_delete_user(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(user_id): Path<String>,
) -> Response {
    if !session.is_cloud_owner() || user_id == session.cloud_user_id {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    if !valid_cloud_user_id(&user_id) {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    let _transition = state.multiuser.identity_transition.write().await;
    let revoked_at = match state.sessions.tombstone_cloud_member(&session, &user_id) {
        Ok(revoked_at) => revoked_at,
        Err(failure) => return cloud_member_failure(failure),
    };
    let removed = match admin::finish_user_deletion(&state, &user_id).await {
        Ok(removed) => removed,
        Err(code) => return error(StatusCode::SERVICE_UNAVAILABLE, code),
    };
    Json(json!({
        "ok": true,
        "userId": removed.user_id,
        "revokedAt": revoked_at,
        "sessionsRemoved": removed.sessions_removed,
        "devicesRevoked": removed.devices_revoked,
    }))
    .into_response()
}

/// One mapping for the two identity routes. A refusal is the same small denial
/// the rest of the boundary uses — a non-Owner caller and an unknown id are never
/// told apart — and the identity codes stay the registry's own stable ones.
fn cloud_member_failure(failure: auth::CloudMemberFailure) -> Response {
    let status = match failure {
        // `Forbidden` is decided before any lookup, so it must stay
        // indistinguishable from an unknown id.
        auth::CloudMemberFailure::Forbidden | auth::CloudMemberFailure::NotFound => {
            StatusCode::NOT_FOUND
        }
        auth::CloudMemberFailure::Invalid => StatusCode::BAD_REQUEST,
        auth::CloudMemberFailure::Fixed
        | auth::CloudMemberFailure::Duplicate
        | auth::CloudMemberFailure::Reserved => StatusCode::CONFLICT,
        // Every live and reserved member slot is taken: the same answer the login
        // path gives for its own capacity, never a silent success.
        auth::CloudMemberFailure::Capacity => StatusCode::TOO_MANY_REQUESTS,
        auth::CloudMemberFailure::Storage(failure) => return storage_failure(failure),
    };
    let code = match failure {
        auth::CloudMemberFailure::Forbidden => "resource_not_found",
        failure => failure.code(),
    };
    error(status, code)
}

/// Trusted routing key; never accept tenantId/memberId as a routing selector.
fn session_tenant_key(session: &Session) -> Option<&str> {
    (!session.is_cloud_owner()).then_some(session.cloud_user_id.as_str())
}

// Tenant-isolated node registry and approval queue routes are wired above;
// Member channels stay honestly `"unsupported"` until a tenant-capable Feishu/
// DingTalk backend is registered (the `/channels` route still fails closed).
fn member_nodes_enabled() -> bool {
    true
}
fn member_approval_enabled() -> bool {
    true
}
fn member_channels_enabled() -> bool {
    false
}

async fn nodes_pair_session(
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    headers: HeaderMap,
) -> Response {
    nodes::pair_for_tenant(&state, session_tenant_key(&session), peer.ip(), &headers).await
}

async fn approvals_list_session(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: std::result::Result<
        Json<computer_agent::ApprovalListBody>,
        axum::extract::rejection::JsonRejection,
    >,
) -> Response {
    if session.is_cloud_owner() {
        computer_agent::approvals_list(State(state), Extension(session), body).await
    } else {
        computer_agent::approvals_list_for_tenant(State(state), Extension(session), body).await
    }
}

async fn channels_request_session(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: std::result::Result<
        Json<channels::ChannelRequest>,
        axum::extract::rejection::JsonRejection,
    >,
) -> Response {
    if state.channels.is_none() {
        return error(StatusCode::NOT_IMPLEMENTED, "channels_unsupported");
    }
    let Ok(Json(request)) = body else {
        return error(StatusCode::BAD_REQUEST, "operation_not_admitted");
    };
    channels::request_for_tenant(&state, session_tenant_key(&session), request).await
}

/// Whether this Session may drive the Host's own desktop (screen preview, input,
/// local agent grants). Those routes live in `host_global` and stay Owner-only, so
/// this is the one place a client learns that a local desktop exists for *its*
/// Session: a Member must hide `local` and pick one of its own paired nodes
/// instead of being sent to a route that would refuse it.
fn local_desktop_capability(role: Option<UserRole>, session: &Session) -> bool {
    matches!(role, Some(UserRole::Owner)) && session.is_cloud_owner()
}

async fn capabilities(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Json<Value> {
    // One live identity decision, read once: it decides the branch and the local
    // desktop flag below, so the two can never disagree.
    let role = session_role(&state, &session);
    let local_desktop = local_desktop_capability(role, &session);
    // Member workspace and file access is confined to the Session's tenant.
    match role {
        Some(UserRole::Member) => Json(
            json!({"protocolVersion":HOST_WEB_PROTOCOL_VERSION,"epoch":state.epoch,"read":true,"composer":true,"uploads":true,"approval":member_approval_enabled(),"nativeFilePicker":false,"desktopWindow":false,"releaseQualified":false,"canAccessLocalComputer":local_desktop,"fileTransfers":downloads::capabilities(&state),"channels":if member_channels_enabled() { "desktop" } else { "unsupported" },"workspaces":true,"nodes":member_nodes_enabled(),"updates":false}),
        ),
        _ => Json(
            json!({"protocolVersion":HOST_WEB_PROTOCOL_VERSION,"epoch":state.epoch,"read":true,"composer":true,"uploads":true,"approval":true,"nativeFilePicker":false,"desktopWindow":false,"releaseQualified":false,"canAccessLocalComputer":local_desktop,"fileTransfers":downloads::capabilities(&state),"channels":if state.channels.is_some() { "desktop" } else { "unsupported" }}),
        ),
    }
}

/// One page of the signed-in member directory.
///
/// The route is mounted in `authenticated`, so the caller holds a live Session, and
/// the actor is that Session's own identity — never a query or body value. The
/// identity store owns everything a page may contain (enabled identities only,
/// never the caller, never an address, credential, status, role or token), the
/// paging bounds, the `q` match and the `tenantId` spelling, which is the same
/// `owner`/identity-id spelling `nodes/share.rs` `wire_tenant` uses. This handler
/// therefore adds no second projection and no second tenant rule: it admits one
/// bounded query shape and returns the page exactly as the store wrote it.
async fn members_directory(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    uri: Uri,
) -> Response {
    // A live Session is not enough on its own: a disabled or deleted identity must
    // not enumerate the roster even before its registry row is revoked.
    if session_role(&state, &session).is_none() {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    // The boundary already admitted exactly this shape. It is parsed again through
    // the same function, so a future route change cannot widen one side silently.
    let Some(query) = parse_member_directory_query(uri.query().unwrap_or_default()) else {
        return error(StatusCode::BAD_REQUEST, "directory_query_invalid");
    };
    match state.identities.list_member_directory(
        &session.cloud_user_id,
        query.q.as_deref(),
        query.limit,
        query.offset,
    ) {
        // `{ "items": [...], "nextOffset": number|null }`, straight from the store's
        // own `MemberDirectoryPage`: one projection, one wire spelling.
        Ok(page) => Json(page).into_response(),
        // In single-user / personal mode the Owner has no identity-store row yet;
        // answer an empty directory page rather than surfacing a 404 in the picker.
        Err(identity_store::IdentityError::UserNotFound) if session.is_cloud_owner() => {
            Json(identity_store::MemberDirectoryPage {
                items: Vec::new(),
                next_offset: None,
            })
            .into_response()
        }
        // The store's refusals (unknown/disabled caller, over-long query) keep their
        // own codes; nothing here turns one into a directory-wide error.
        Err(failure) => identity_failure(failure),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OperationRequest {
    operation: operations::Operation,
    #[serde(default)]
    params: Value,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BrowserRequest {
    Existing(OperationRequest),
    Workspace(WorkspaceRequest),
    Muse(MuseRequest),
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MuseRequest {
    #[serde(deserialize_with = "muse_method")]
    operation: String,
    params: Value,
}
fn muse_method<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if matches!(
        s.as_str(),
        "action.grants.list"
            | "action.grants.add"
            | "action.grants.revoke"
            | "memory.muse.log"
            | "memory.muse.clear_log"
            | "memory.muse.undo"
            | "memory.muse.tidy"
            | "memory.muse.embedding_config"
            | "chat.muse.fastloop"
            | "chat.muse.inbox"
    ) {
        Ok(s)
    } else {
        Err(serde::de::Error::custom("operation_not_admitted"))
    }
}

fn owner_muse_method(
    operation: &str,
    role: Option<UserRole>,
    cloud_owner: bool,
) -> std::result::Result<&'static str, (StatusCode, &'static str)> {
    if role != Some(UserRole::Owner) || !cloud_owner {
        return Err((StatusCode::FORBIDDEN, "owner_only"));
    }
    Ok(match operation {
        "action.grants.list" => "action.grants.list",
        "action.grants.add" => "action.grants.add",
        "action.grants.revoke" => "action.grants.revoke",
        "memory.muse.log" => "memory.muse.log",
        "memory.muse.clear_log" => "memory.muse.clear_log",
        "memory.muse.undo" => "memory.muse.undo",
        "memory.muse.tidy" => "memory.muse.tidy",
        "memory.muse.embedding_config" => "memory.muse.embedding_config",
        "chat.muse.fastloop" => "chat.muse.fastloop",
        "chat.muse.inbox" => "chat.muse.inbox",
        _ => return Err((StatusCode::BAD_REQUEST, "operation_not_admitted")),
    })
}

async fn owner_muse_request(
    state: &WebState,
    session: &Arc<Session>,
    body: MuseRequest,
) -> Response {
    let _guard = state.multiuser.identity_transition.read().await;
    let method = match owner_muse_method(
        &body.operation,
        session_role(state, session),
        session.is_cloud_owner(),
    ) {
        Ok(method) => method,
        Err((status, code)) => return error(status, code),
    };
    if method.starts_with("action.grants.") || method.starts_with("chat.muse.") {
        let Some(id) = body.params["threadId"]
            .as_str()
            .filter(|id| loom_core::camp_id::ThreadId::parse(id).is_ok())
        else {
            return error(StatusCode::BAD_REQUEST, "invalid_thread");
        };
        if state.multiuser.enabled() && !state.multiuser.camp_visible(&session.cloud_user_id, id) {
            return error(StatusCode::NOT_FOUND, "resource_not_found");
        }
    }
    let Ok(_slot) = state.requests.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let Ok(editor) = DraftClient::verified_web(&session.client_id) else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    let budget = Duration::from_secs(if method == "chat.muse.fastloop" {
        180
    } else {
        10
    });
    // No generic method forwarding and no raw params, API keys or receipts in diagnostics.
    match tokio::time::timeout(
        budget,
        state
            .core
            .request_for_editor_as_owner(method, body.params, editor, true),
    )
    .await
    {
        Ok(Ok(reply)) if state.sessions.is_live(session) => match reply.error {
            None => Json(json!({"result":reply.result,"error":null})).into_response(),
            Some(failure) => owner_muse_failure(method, &failure),
        },
        _ => error(StatusCode::UNPROCESSABLE_ENTITY, "owner_request_rejected"),
    }
}

fn owner_muse_failure(method: &str, failure: &Value) -> Response {
    // Core uses a fixed conflict message inside its generic request-failure envelope.
    // Project that one conflict, never the original error or its details.
    if method == "memory.muse.clear_log"
        && failure["code"].as_str() == Some("CORE_REQUEST_FAILED")
        && failure["message"].as_str() == Some("memory_log_changed")
    {
        return error(StatusCode::CONFLICT, "memory_log_changed");
    }
    error(StatusCode::UNPROCESSABLE_ENTITY, "owner_request_rejected")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceRequest {
    operation: WorkspaceMethod,
    params: Value,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
enum WorkspaceMethod {
    #[serde(rename = "thread.workspace.files")]
    Files,
    #[serde(rename = "thread.workspace.file.preview")]
    Preview,
    #[serde(rename = "action.approval.resolve_batch")]
    Decisions,
}
impl WorkspaceMethod {
    fn wire(self) -> &'static str {
        match self {
            Self::Files => "thread.workspace.files",
            Self::Preview => "thread.workspace.file.preview",
            Self::Decisions => "action.approval.resolve_batch",
        }
    }
}

fn workspace_file_params(method: &str, p: &Value) -> bool {
    let Some(obj) = p.as_object() else {
        return false;
    };
    if !p["threadId"]
        .as_str()
        .is_some_and(|id| loom_core::camp_id::ThreadId::parse(id).is_ok())
    {
        return false;
    }
    match method {
        "thread.workspace.files" => obj.len() == 1,
        "thread.workspace.file.preview" => {
            obj.keys()
                .all(|s| matches!(s.as_str(), "threadId" | "relativePath" | "download"))
                && p["relativePath"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 1536)
                && obj.get("download").is_none_or(Value::is_boolean)
        }
        _ => false,
    }
}

async fn workspace_result(
    state: &WebState,
    session: &Arc<Session>,
    method: WorkspaceMethod,
    params: Value,
) -> std::result::Result<Value, (StatusCode, &'static str)> {
    let _transition = state.multiuser.identity_transition.read().await;
    let role =
        session_role(state, session).ok_or((StatusCode::UNAUTHORIZED, "session_required"))?;
    let id = params["threadId"]
        .as_str()
        .filter(|id| loom_core::camp_id::ThreadId::parse(id).is_ok())
        .ok_or((StatusCode::BAD_REQUEST, "invalid_thread"))?;
    let owner = role == UserRole::Owner && session.is_cloud_owner();
    if (role == UserRole::Owner && !owner) || (method == WorkspaceMethod::Decisions && !owner) {
        return Err((StatusCode::FORBIDDEN, "owner_only"));
    }
    if method != WorkspaceMethod::Decisions && !workspace_file_params(method.wire(), &params) {
        return Err((StatusCode::BAD_REQUEST, "invalid_workspace_query"));
    }
    if owner
        && state.multiuser.enabled()
        && !state.multiuser.camp_visible(&session.cloud_user_id, id)
    {
        return Err((StatusCode::NOT_FOUND, "resource_not_found"));
    }
    let editor = DraftClient::verified_web(&session.client_id)
        .map_err(|_| (StatusCode::UNAUTHORIZED, "session_required"))?;
    let _permit = state
        .requests
        .clone()
        .try_acquire_owned()
        .map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "request_capacity"))?;
    let query = async {
        if owner {
            state
                .core
                .request_for_editor_as_owner(method.wire(), params, editor, true)
                .await
        } else {
            let tenant_key = session_tenant_key(session).context("tenant_required")?;
            let tenant = state.tenants.get_or_open(tenant_key).await?;
            tenant
                .core
                .request_for_editor_as_owner(method.wire(), params, editor, false)
                .await
        }
    };
    let reply = tokio::time::timeout(Duration::from_secs(80), query)
        .await
        .map_err(|_| (StatusCode::GATEWAY_TIMEOUT, "result_unavailable"))?
        .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "core_unavailable"))?;
    if !state.sessions.is_live(session) {
        return Err((StatusCode::UNAUTHORIZED, "session_required"));
    }
    if reply.error.is_some() {
        return Err((StatusCode::UNPROCESSABLE_ENTITY, "workspace_request_failed"));
    }
    reply
        .result
        .ok_or((StatusCode::SERVICE_UNAVAILABLE, "result_unavailable"))
}

fn workspace_download_path(method: &Method, route: &str, query: &str) -> Option<String> {
    let id = route
        .strip_prefix("/api/v1/threads/")?
        .strip_suffix("/workspace-file")?;
    if *method != Method::GET
        || loom_core::camp_id::ThreadId::parse(id).is_err()
        || query.len() > 6144
    {
        return None;
    }
    let mut path = None;
    let mut download = false;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "path" if path.is_none() && !v.is_empty() && v.len() <= 1536 => {
                path = Some(v.into_owned())
            }
            "download" if !download && v == "1" => download = true,
            _ => return None,
        }
    }
    if download { path } else { None }
}

async fn thread_workspace_download(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(id): Path<String>,
    axum::extract::OriginalUri(uri): axum::extract::OriginalUri,
) -> Response {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let Some(path) = workspace_download_path(&Method::GET, uri.path(), uri.query().unwrap_or(""))
    else {
        return error(StatusCode::BAD_REQUEST, "invalid_download_query");
    };
    let result = workspace_result(
        &state,
        &session,
        WorkspaceMethod::Preview,
        json!({"threadId":id,"relativePath":path,"download":true}),
    )
    .await;
    let source = match result {
        Ok(v) => v,
        Err((status, code)) => return error(status, code),
    };
    if source["kind"] != "download" {
        return error(StatusCode::CONFLICT, "source_changed");
    }
    let Some(bytes) = source["bytesBase64"]
        .as_str()
        .and_then(|s| STANDARD.decode(s).ok())
    else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "download_unavailable");
    };
    if source["byteSize"].as_u64() != Some(bytes.len() as u64) {
        return error(StatusCode::CONFLICT, "source_changed");
    }
    let name = source["fileName"].as_str().unwrap_or("download");
    let encoded: String = name
        .as_bytes()
        .iter()
        .map(|b| format!("%{b:02X}"))
        .collect();
    let mut response = Body::from(bytes).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(value) = HeaderValue::from_str(&format!(
        "attachment; filename=\"download\"; filename*=UTF-8''{encoded}"
    )) {
        response
            .headers_mut()
            .insert(header::CONTENT_DISPOSITION, value);
    }
    response
}

fn scope_web_create_command_id(
    user: &str,
    op: &operations::Operation,
    params: &mut Value,
) -> Option<()> {
    use sha2::{Digest, Sha256};
    let id = params
        .get("commandId")?
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 128)?;
    let digest =
        Sha256::digest(serde_json::to_vec(&("web-create:v1", user, op.method(), id)).ok()?);
    params["commandId"] = json!(uuid::Uuid::from_bytes(digest[..16].try_into().ok()?).to_string());
    Some(())
}

#[test]
fn scoped_create_aliases_share_only_the_same_user_receipt() {
    let scoped = |user: &str, name: &str| {
        let op = serde_json::from_value(json!(name)).unwrap();
        let mut p = json!({"commandId":"original"});
        scope_web_create_command_id(user, &op, &mut p).unwrap();
        p
    };
    assert_eq!(
        scoped("owner", "threads.create"),
        scoped("owner", "camps.create")
    );
    assert_ne!(
        scoped("member", "threads.create"),
        scoped("owner", "camps.create")
    );
}

// These host operations use the same non-enumerating gate as Owner-only HTTP
// routes, before generic /request can select a member's tenant or open its Core.
fn operation_owner_denial(operation: operations::Operation, role: UserRole) -> Option<Response> {
    match operation {
        operations::Operation::McpProbe
        | operations::Operation::McpGet
        | operations::Operation::SkillCreate
        | operations::Operation::SkillUpdateContent
        | operations::Operation::MemberCapabilityListGlobal
        | operations::Operation::MemberCapabilityDeleteItem
        | operations::Operation::MarketplaceCatalog
        | operations::Operation::MarketplaceSkillInstall
        | operations::Operation::MarketplaceMcpInstall => owner_route_denial(Some(role)),
        _ => None,
    }
}

async fn request(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: std::result::Result<Json<BrowserRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let mut body = match body {
        Ok(Json(BrowserRequest::Existing(body))) => body,
        Ok(Json(BrowserRequest::Muse(body))) => {
            return owner_muse_request(&state, &session, body).await;
        }
        Ok(Json(BrowserRequest::Workspace(body))) => {
            return match workspace_result(&state, &session, body.operation, body.params).await {
                Ok(value) => Json(json!({"result":value,"error":null})).into_response(),
                Err((status, code)) => error(status, code),
            };
        }
        Err(_) => return error(StatusCode::BAD_REQUEST, "operation_not_admitted"),
    };
    let _transition = state.multiuser.identity_transition.read().await;
    // Which runtime serves this request is decided by the live identity, not by the
    // Session row alone: a member runs on its own tenant child and never on the
    // Owner's Core, the Owner's event log, a Host node or a Host path.
    let role = match session_role(&state, &session) {
        Some(role) => role,
        None => return error(StatusCode::UNAUTHORIZED, "session_required"),
    };
    // Global distillation is never a tenant operation. Deny before selecting a
    // backend, even if a future admission list becomes more permissive.
    if matches!(
        body.operation.method(),
        "memory.distill.get" | "memory.distill.set" | "memory.distill.run"
    ) && (role != UserRole::Owner || !session.is_cloud_owner())
    {
        return error(StatusCode::FORBIDDEN, "owner_only");
    }
    if let Some(denial) = operation_owner_denial(body.operation, role) {
        return denial;
    }
    let _permit = match state.requests.clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity"),
    };
    if role == UserRole::Member {
        // The Owner-side transition gate is not taken for a member: the tenant
        // boundary owns that work, and the guard must not outlive the move below.
        drop(_transition);
        return member_request(state, session, body).await;
    }
    // Boundary multi-user simulation: admission runs before Core — and before
    // any Host-owned operation below — sees the request, and is skipped entirely
    // in single-user mode. `owner` is the Host's own verdict for this Session,
    // never a scope the caller could have sent.
    if state.multiuser.enabled() || !session.is_cloud_owner() {
        match state.multiuser.gate(
            &session.cloud_user_id,
            session.is_cloud_owner(),
            &body.operation,
            &body.params,
        ) {
            multiuser::Gate::Allow => {}
            multiuser::Gate::Deny => return error(StatusCode::NOT_FOUND, "resource_not_found"),
            multiuser::Gate::Respond(value) => {
                return Json(json!({"result": value, "error": null})).into_response();
            }
        }
    }
    // This admitted operation is owned by the Host, not by Core: it runs the same
    // remote workspace prepare as `POST /api/v1/nodes/workspaces` and answers with
    // that workspace projection. Core has no such method, so it never sees it.
    // It is reached only after the boundary admitted the request, so a member
    // never prepares a workspace on one of the Host's nodes.
    if matches!(
        body.operation,
        operations::Operation::MissionWorkspacePrepareRemote
    ) {
        return nodes::prepare_remote_workspace(&state, body.params).await;
    }
    let preview_release_camp_id = matches!(
        body.operation,
        operations::Operation::CampDelete | operations::Operation::CampDiscardPending
    )
    .then(|| {
        body.params["command"]["threadId"]
            .as_str()
            .map(str::to_string)
    })
    .flatten();
    // Core idempotency receipts use one shared user actor. A caller's raw id must
    // never select another identity's creation receipt at this boundary.
    if matches!(
        body.operation,
        operations::Operation::CampCreate | operations::Operation::MemberCreate
    ) {
        if scope_web_create_command_id(&session.cloud_user_id, &body.operation, &mut body.params)
            .is_none()
        {
            return error(StatusCode::BAD_REQUEST, "invalid_command_id");
        }
    } else if matches!(body.operation, operations::Operation::Reconcile) {
        if let Some(
            op @ (operations::Operation::CampCreate | operations::Operation::MemberCreate),
        ) = body
            .params
            .get("operation")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
        {
            if body
                .params
                .get_mut("params")
                .and_then(|p| scope_web_create_command_id(&session.cloud_user_id, &op, p))
                .is_none()
            {
                return error(StatusCode::BAD_REQUEST, "invalid_command_id");
            }
        }
    }
    let result = tokio::time::timeout(
        body.operation.timeout(),
        state.core.request_for_editor_as_owner(
            body.operation.method(),
            body.params,
            loom_core::draft_client::DraftClient::verified_web(&session.client_id)
                .expect("Host-created editor identity"),
            // The one owner判定 the Host already makes for a Web Session. Only the
            // operations that require this fact consult it.
            session.is_cloud_owner(),
        ),
    )
    .await;
    match result {
        Ok(Ok(reply)) => {
            let accepted = reply.error.is_none()
                && reply
                    .result
                    .as_ref()
                    .and_then(|value| value.get("status"))
                    .and_then(Value::as_str)
                    .is_some_and(|status| matches!(status, "applied" | "accepted"));
            if accepted && let Some(camp_id) = preview_release_camp_id.as_deref() {
                state.files.release_camp(camp_id);
            }
            let mut result = reply.result;
            {
                if accepted {
                    if let Err(failure) = state.multiuser.record_creations(
                        &session.cloud_user_id,
                        &body.operation,
                        result.as_ref(),
                    ) {
                        // Core already committed the create; the boundary keeps
                        // failing closed while the ownership write is broken.
                        eprintln!("cloud multi-user ownership write failed: {failure:#}");
                        return error(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "multiuser_store_unavailable",
                        );
                    }
                }
                if (state.multiuser.enabled() || !session.is_cloud_owner())
                    && let Some(value) = result.as_mut()
                {
                    if !state.multiuser.filter_response(
                        &session.cloud_user_id,
                        &body.operation,
                        value,
                    ) {
                        return error(StatusCode::NOT_FOUND, "resource_not_found");
                    }
                }
            }
            Json(json!({"result":result.map(|value| body.operation.project(value)),"error":reply.error})).into_response()
        }
        Ok(Err(_)) => error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable"),
        Err(_) => error(StatusCode::GATEWAY_TIMEOUT, "result_unavailable"),
    }
}

/// Longest selector value (`agentId`, a Pi dialog id, an evidence id) this browser
/// gate admits. Core's own shapes are shorter; this bound is the boundary's belt,
/// never the validation.
const MEMBER_SELECTOR_MAX: usize = 128;
/// One catalog save cannot carry more selections or hook approvals than a catalog
/// holds, so a body cannot turn the write into a bulk one.
const MEMBER_CATALOG_ITEMS_MAX: usize = 512;
/// A rule/hook body the capability catalog accepts (`capability-service.ts` bounds
/// the same 8000 characters in the renderer).
const MEMBER_CATALOG_BODY_MAX: usize = 8000;

/// The one request-shape rule the own-tenant writes below need: a closed key set.
/// Any extra key is refused, so a body can never smuggle a tenant selector
/// (`tenantId`, `ownerTenantId`, `owner`, `memberId`) past the gate, and the depth
/// checks in each arm only narrow that further.
fn only_keys<'a>(
    params: &'a Value,
    allowed: &[&str],
) -> Option<&'a serde_json::Map<String, Value>> {
    let object = params.as_object()?;
    object
        .keys()
        .all(|key| allowed.contains(&key.as_str()))
        .then_some(object)
}

/// One required, non-empty, bounded string.
fn bounded_text(value: Option<&Value>, max: usize) -> bool {
    value.is_some_and(|value| {
        value
            .as_str()
            .is_some_and(|text| !text.is_empty() && text.len() <= max)
    })
}

/// One optional text field: absent, `null`, or bounded text.
fn optional_text(value: Option<&Value>, max: usize) -> bool {
    value
        .is_none_or(|value| value.is_null() || value.as_str().is_some_and(|text| text.len() <= max))
}

/// A member request never reaches the Owner's Core, the Owner's event log, the Host's
/// nodes, the Host's filesystem, the Host's channels or its update feed. It runs on
/// the member's own tenant child with `is_owner = false`, and a tenant that cannot be
/// opened fails closed with no fallback to any Owner path.
// Exact methods only: newly added Core operations must not gain member access
// by inheriting a namespace. Native agent execution remains off for members.
pub fn member_operation_allowed(method: &str, params: &serde_json::Value) -> bool {
    match method {
        // These two reads additionally require an existing local thread and its bound tenant root.
        "thread.workspace.files" | "thread.workspace.file.preview" => workspace_file_params(method,params),
        "camp.messages.send" => params.as_object().is_some_and(|p| {
            p.keys().all(|k|matches!(k.as_str(), "commandId"|"threadId"|"content"|"sourceAttachments"|"quotes"|"replyToThreadMessageId"|"execution"|"deliveryMode"|"steerTargets"))
            && p.get("quotes").is_none_or(|v|v.as_array().is_some_and(Vec::is_empty))
            && p.get("deliveryMode").is_none_or(|v| v.is_null() || v.as_str() == Some("start"))
            && p.get("steerTargets").is_none_or(|v| v.is_null() || v.as_array().is_some_and(Vec::is_empty))
            && p.get("sourceAttachments").is_none_or(|v| v.as_array().is_some_and(|sources| sources.len() <= 10 && sources.iter().all(|source| serde_json::from_value::<loom_core::local_attachment_source::LocalAttachmentSourceRef>(source.clone()).is_ok())))
            && p.get("execution").is_none_or(|v| v.is_null() || v.as_object().is_some_and(|exec| {
                exec.keys().all(|k| matches!(k.as_str(), "taskId" | "purpose" | "completionRole"))
                && exec.get("taskId").is_none_or(serde_json::Value::is_null)
                && exec.get("purpose").is_none_or(serde_json::Value::is_string)
                && exec.get("completionRole").is_none_or(|r| matches!(r.as_str(), Some("required" | "optional")))
            }))
            && p.get("content").and_then(|v|v.get("segments")).and_then(serde_json::Value::as_array).is_some_and(|v| (!v.is_empty() || p.get("sourceAttachments").and_then(Value::as_array).is_some_and(|sources| !sources.is_empty())) && v.iter().all(|seg|seg.as_object().is_some_and(|o|o.len()==2 && o.get("kind").and_then(|v|v.as_str())==Some("text") && o.get("text").is_some_and(serde_json::Value::is_string))))
        }),
        // Admission is only the first layer. Gateway AND tenant-core normalize
        // these paths against the trusted workspace root before dispatch.
        "workspaces.inspect" | "workspaces.validate" => params.as_object().is_some_and(|p| {
            p.len() == 1 && p.get("path").is_some_and(Value::is_string)
        }),
        "threads.create" | "camps.create" => params.as_object().is_some_and(|p| {
            ["projectPath", "projectRoot", "cwd", "directory", "runtime", "tenantId", "memberId"].iter()
                .all(|key| p.get(*key).is_none_or(serde_json::Value::is_null))
            && p.get("workspace").is_none_or(|v| v.is_null() || v.as_object().is_some_and(|workspace| {
                workspace.len() == 1 && workspace.get("projectPath").is_some_and(Value::is_string)
            }))
            && p.get("projectBindingKind").is_none_or(|v| v.is_null() || v.as_str() == Some("quick_chat"))
        }),
        "missions.create" => params.get("command").and_then(Value::as_object).is_some_and(|command| {
            command.get("projectPath").is_some_and(Value::is_string)
                && command.get("projectBindingKind").and_then(Value::as_str)
                    .is_some_and(|kind| matches!(kind, "directory" | "quick_chat"))
        }),
        // The member capability catalog (Wave II-1). This is the same own-tenant
        // surface the desktop already binds in `capability-service.ts`; the browser
        // gets exactly those keys. `agentId`/`localCampId` name one profile and one
        // local thread inside the member's own tenant Core, and every save key is a
        // fact Core re-validates (revision, selections, reviewed hook digests). No
        // key can name a tenant, an owner or another account.
        "members.capabilityCatalog.get" => {
            only_keys(params, &["agentId", "localCampId"]).is_some_and(|p| {
                bounded_text(p.get("agentId"), MEMBER_SELECTOR_MAX)
                    && optional_text(p.get("localCampId"), MEMBER_SELECTOR_MAX)
            })
        }
        "members.capabilityCatalog.set" => {
            only_keys(
                params,
                &[
                    "agentId",
                    "localCampId",
                    "expectedRevision",
                    "acknowledgeHighRisk",
                    "selections",
                    "reviewedHooks",
                ],
            )
            .is_some_and(|p| {
                bounded_text(p.get("agentId"), MEMBER_SELECTOR_MAX)
                    && optional_text(p.get("localCampId"), MEMBER_SELECTOR_MAX)
                    && bounded_text(p.get("expectedRevision"), MEMBER_SELECTOR_MAX)
                    // Members may never self-approve high-risk hooks on the Host.
                    && p.get("acknowledgeHighRisk")
                        .is_none_or(|value| value == &Value::Bool(false))
                    && p.get("selections").is_some_and(|value| {
                        value.as_array().is_some_and(|items| {
                            items.len() <= MEMBER_CATALOG_ITEMS_MAX
                                && items.iter().all(|item| {
                                    item.as_object().is_some_and(|entry| {
                                        let kind = entry.get("kind").and_then(Value::as_str);
                                        let selected = entry.get("selected").and_then(Value::as_bool);
                                        entry.len() == 3
                                            && bounded_text(entry.get("kind"), 16)
                                            && bounded_text(entry.get("id"), MEMBER_SELECTOR_MAX)
                                            && selected.is_some()
                                            && !(kind == Some("hook") && selected == Some(true))
                                    })
                                })
                        })
                    })
                    && p.get("reviewedHooks")
                        .is_none_or(|value| value.as_array().is_some_and(Vec::is_empty))
            })
        }
        // Creating one catalog item is the only write here that Core turns into a
        // new record, so the key set is closed and Members cannot author local hooks.
        "members.capabilityCatalog.putItem" => {
            only_keys(
                params,
                &[
                    "kind",
                    "itemId",
                    "name",
                    "note",
                    "scope",
                    "body",
                    "sourceLabel",
                    "toolNames",
                ],
            )
            .is_some_and(|p| {
                p.get("kind")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| matches!(kind, "rule" | "skill" | "mcp"))
                    && optional_text(p.get("itemId"), 80)
                    && optional_text(p.get("name"), 120)
                    && optional_text(p.get("note"), 400)
                    && p.get("scope")
                        .is_none_or(|value| {
                            value.is_null() || matches!(value.as_str(), Some("project" | "cloud"))
                        })
                    && optional_text(p.get("body"), MEMBER_CATALOG_BODY_MAX)
                    && optional_text(p.get("sourceLabel"), 120)
                    && p.get("toolNames").is_none_or(|value| {
                        value.as_array().is_some_and(|names| {
                            names.len() <= 32
                                && names.iter().all(|name| {
                                    name.as_str().is_some_and(|name| {
                                        !name.is_empty()
                                            && name.len() <= 80
                                            && name.chars().all(|character| {
                                                character.is_ascii_alphanumeric()
                                                    || matches!(character, '_' | '-' | '.')
                                            })
                                    })
                                })
                        })
                    })
            })
        }
        // One Pi dialog answer for a run this Session's own tenant Core owns. The
        // body is exactly `pi::ExtensionUiAnswer`, which Core deserializes with
        // `deny_unknown_fields`: the same eight keys, no selector, no host choice.
        "pi.extensionUi.respond" => {
            only_keys(
                params,
                &[
                    "threadId",
                    "agentRunId",
                    "executionEpoch",
                    "hostInstanceId",
                    "requestId",
                    "value",
                    "confirmed",
                    "cancelled",
                ],
            )
            .is_some_and(|p| {
                bounded_text(p.get("threadId"), MEMBER_SELECTOR_MAX)
                    && bounded_text(p.get("agentRunId"), MEMBER_SELECTOR_MAX)
                    && p.get("executionEpoch").is_some_and(Value::is_i64)
                    && bounded_text(p.get("hostInstanceId"), MEMBER_SELECTOR_MAX)
                    && bounded_text(p.get("requestId"), MEMBER_SELECTOR_MAX)
                    && optional_text(p.get("value"), 4096)
                    && p.get("confirmed").is_none_or(Value::is_boolean)
                    && p.get("cancelled").is_none_or(Value::is_boolean)
            })
        }
        // The chat's own full-body read of one evidence row it already lists: one
        // thread and one evidence id, both from this tenant's Core.
        "agentRunEvidence.getContent" => {
            only_keys(params, &["threadId", "campId", "evidenceId"]).is_some_and(|p| {
                let threads = usize::from(p.contains_key("threadId"))
                    + usize::from(p.contains_key("campId"));
                threads == 1
                    && p.get("threadId")
                        .or_else(|| p.get("campId"))
                        .is_some_and(|thread| {
                            thread
                                .as_str()
                                .is_some_and(|id| !id.is_empty() && id.len() <= MEMBER_SELECTOR_MAX)
                        })
                    && bounded_text(p.get("evidenceId"), MEMBER_SELECTOR_MAX)
            })
        }
        "state.snapshot" | "bootstrap.get" | "app.info" | "camps.list" | "camps.get" | "camps.open" | "camps.exists" |
        "camps.enter" | "camps.memberTimeline" | "camps.hiddenList" | "camps.creationPreflight" |
        "camps.rename" | "camps.setHidden" | "camps.pendingDraft.setPresence" | "threads.list" | "threads.open" |
        "threads.rename" | "threads.setHidden" | "threads.hiddenList" | "members.list" | "members.get" | "members.create" |
        "messages.list" | "camp.messages.page" | "camp.messages.around" | "camp.messages.replies" |
        "camp.messages.anchors" | "camp.messages.anchorPreview" | "camp.messages.find" | "camp.messages.withdraw" |
        "commands.reconcile" | "navigation.findThread" | "navigation.findCamp" | "navigation.snapshot" |
        "navigation.camps" | "navigation.groupCamps" | "navigation.campViewed" | "missions.list" | "missions.get" |
        "loom.bundles.getMany" | "preferences.tasks.get" | "preferences.newConversation.get" | "teams.list" |
        "pi.extensionUi.pending" | "agentRunExecution.page" | "agentRunExecution.changes" |
        "agentRunEvidence.list" | "threadReferences.list" |
        // Database-only personal actions. Native runtime setup, automation runs,
        // mission start/control dispatch and approval remain explicitly absent.
        "tasks.create" | "tasks.update" |
        "missions.update" | "missions.status" | "missions.linkPr" |
        "missions.activity" | "missions.delivery" |
        "threads.delete" | "camps.delete" | "threads.deletionIssues" | "camps.deletionIssues" |
        "threads.retryDeletion" | "camps.retryDeletion" | "threads.discardPending" | "camps.discardPending" |
        "camps.members.add" | "camps.members.remove" | "camps.members.removalPreview" |
        "camps.changeDefaultLead" | "camps.members.fast.check" | "camps.members.fast.set" |
        "members.update" | "members.removalPreview" | "members.remove" | "members.reorder" |
        "teams.save" | "teams.delete" | "preferences.tasks.set" |
        "preferences.newConversation.setTeam" | "preferences.newConversation.setDefaults" |
        "preferences.newConversation.setOneClick" | "preferences.newConversation.invalidate" |
        "memory.supersede" | "memory.review.schedule" |
        "memory.hearthReviewItems.accept" | "memory.hearthReviewItems.reject" |
        "singleChat.open" | "singleChat.send" | "singleChat.end" |
        "singleChat.pendingInputs.edit" | "singleChat.composerDraft.removeAttachment" |
        "messageQuotes.mutateDraft" | "messageQuotes.capture" |
        "loom.plan.get" | "loom.tasks.list" | "loom.dependencies.list" | "loom.candidates.list" |
        "loom.claims.list" | "loom.artifacts.list" | "loom.artifact.preview" |
        "loom.reviews.list" | "loom.verifications.list" | "loom.control.get" |
        "loom.task.release" | "loom.review.record" | "loom.verification.record" |
        "tasks.list" | "tasks.get" | "memory.list" | "memory.get" | "memory.hearthReviewItems.list" |
        "memory.export" | "memory.assign" | "memory.create" | "memory.revise" | "memory.retire" | "memory.reactivate" |
        "memory.forget" | "notifications.inbox" | "notifications.changesSince" |
        "notifications.threadInterruptions" | "notifications.acknowledgeThreadInterruptions" |
        "notifications.acknowledgeVisibleSources" |
        "notifications.preference.get" | "notifications.preference.update" |
        "notifications.acknowledge" | "singleChat.list" | "singleChat.get" => true,
        _ => false,
    }
}

/// Private Host-to-tenant-child stdin gate: admits member operations plus the
/// exact Host-owned upload/attachment internal RPCs. Browser `/api/v1/request`
/// NEVER calls this — it remains on [`member_operation_allowed`].
pub fn tenant_core_operation_allowed(method: &str, params: &serde_json::Value) -> bool {
    member_operation_allowed(method, params)
        || (method == "host.editor.resolve" && params.is_null())
        || matches!(
            method,
            // Public share links (S1): creation/list/revoke run inside the
            // member's own Core against its own space; the trusted owner id is
            // injected by the share method gate, never by the client body.
            "shares.create" | "shares.copy" | "shares.list" | "shares.revoke"
                | "host.upload.bind"
                | "host.upload.reconcile"
                | "host.upload.pastedTextRoot"
                | "host.upload.removePastedText"
                | "host.upload.discardPastedText"
                | "host.upload.restore"
                | "host.attachment.resolve"
                // Exact-source authorization is internal to the resource handler;
                // it checks the returned path against the Session's workspace root.
                | "filePreview.resolveSource"
                // Internal Host-to-tenant-child RPC used by `POST /api/v1/nodes/exec`
                // so a Member freezes only its own tenant-core assistant bundle.
                | "members.runBundle.freeze"
        )
        // Node-scoped agent grants for one Member's own machine. These six MCP methods
        // write the *member's own* `mcp.json` — the child is started with its own
        // `--mcp-config-path` — so this is the member's own configuration, never the
        // Owner's. The browser `/api/v1/request` path still refuses every one of them:
        // only this private Host pipe admits them, and no parameter can name a tenant,
        // a member or an owner, so a request body cannot redirect the write.
        || (matches!(
            method,
            "mcp.config.get"
                | "mcp.servers.reveal"
                | "mcp.servers.create"
                | "mcp.servers.setMembers"
                | "mcp.servers.setEnabled"
                | "mcp.servers.delete"
        ) && params.as_object().is_some_and(|params| {
            params.len() <= 8
                && ["tenantId", "memberId", "owner", "ownerTenantId"]
                    .iter()
                    .all(|key| !params.contains_key(*key))
        }))
        // The assistant's execution target, read as the same member: the grant review
        // needs it to refuse a member that does not run on this Host.
        || (method == "members.executionTarget.get"
            && params.as_object().is_some_and(|params| {
                params.len() == 1 && params.get("memberId").is_some_and(Value::is_string)
            }))
}

/// A tenant path alone is not a capability: require the same editor's upload
/// receipt in this room, then compare every filesystem-bearing source field.
async fn authorize_member_source(
    state: &WebState,
    session: &Session,
    tenant: &tenants::TenantHandle,
    thread_id: &Value,
    source: &Value,
) -> Result<()> {
    let source: loom_core::local_attachment_source::LocalAttachmentSourceRef =
        serde_json::from_value(source.clone())?;
    let root = state.tenants.user_root_dir(&session.cloud_user_id)?;
    resources::check_tenant_path(&root, std::path::Path::new(&source.source_path))?;
    let reply = tenant
        .core
        .request_for_editor_as_owner(
            "host.upload.restore",
            json!({"threadId":thread_id,"attachmentRefIds":[source.id]}),
            DraftClient::verified_web(&session.client_id)?,
            false,
        )
        .await?;
    ensure!(reply.error.is_none(), "source_not_authorized");
    let views = reply.result.context("source_not_authorized")?;
    let view = &views[0];
    ensure!(
        view["id"] == source.id
            && view["sourcePath"] == source.source_path
            && view["displayName"] == source.display_name
            && view["kind"] == "file"
            && source.kind == loom_core::local_attachment_source::LocalAttachmentKind::File
            && view["mediaType"] == json!(source.media_type)
            && view["byteSize"] == json!(source.observed_byte_size),
        "source_not_authorized"
    );
    Ok(())
}

async fn member_request(
    state: WebState,
    session: Arc<Session>,
    mut body: OperationRequest,
) -> Response {
    let Some(tenant_key) = session_tenant_key(&session) else {
        return error(StatusCode::FORBIDDEN, "session_required");
    };
    if matches!(
        body.operation,
        operations::Operation::MissionWorkspacePrepareRemote
    ) {
        return nodes::prepare_remote_workspace_for_tenant(
            &state,
            Some(tenant_key),
            Some(&session.client_id),
            body.params,
        )
        .await;
    }
    if !member_operation_allowed(body.operation.method(), &body.params) {
        return error(StatusCode::FORBIDDEN, "owner_only");
    }
    let root = match state.tenants.workspace_root_dir(tenant_key) {
        Ok(root) => root,
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable"),
    };
    if validate_member_workspace_params(&root, body.operation.method(), &mut body.params).is_err() {
        return error(StatusCode::FORBIDDEN, "outside_tenant_workspace");
    }
    // Core idempotency receipts are namespaced per identity on the Owner path; the
    // member keeps the same rule so a replayed command id can never collide across
    // accounts inside one installation.
    if matches!(
        body.operation,
        operations::Operation::CampCreate | operations::Operation::MemberCreate
    ) {
        if scope_web_create_command_id(&session.cloud_user_id, &body.operation, &mut body.params)
            .is_none()
        {
            return error(StatusCode::BAD_REQUEST, "invalid_command_id");
        }
    } else if matches!(body.operation, operations::Operation::Reconcile) {
        if let Some(
            op @ (operations::Operation::CampCreate | operations::Operation::MemberCreate),
        ) = body
            .params
            .get("operation")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
        {
            if body
                .params
                .get_mut("params")
                .and_then(|p| scope_web_create_command_id(&session.cloud_user_id, &op, p))
                .is_none()
            {
                return error(StatusCode::BAD_REQUEST, "invalid_command_id");
            }
        }
    }
    let tenant = match state.tenants.get_or_open(&session.cloud_user_id).await {
        Ok(tenant) => tenant,
        Err(failure) => {
            // The Host's own log keeps the typed reason; the browser gets one small
            // refusal. There is no Owner-Core fallback on this path.
            eprintln!(
                "loom-web: member tenant unavailable for {}: {failure:#}",
                session.cloud_user_id
            );
            return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable");
        }
    };
    // The editor is a Host-verified Web identity, the tenant child derives its own
    // non-Desktop editor from it, and `is_owner` is hard `false`.
    let Ok(editor) = DraftClient::verified_web(&session.client_id) else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    if body.operation.method() == "camp.messages.send" {
        if let Some(sources) = body.params["sourceAttachments"].as_array() {
            for source in sources {
                if authorize_member_source(
                    &state,
                    &session,
                    &tenant,
                    &body.params["threadId"],
                    source,
                )
                .await
                .is_err()
                {
                    return error(StatusCode::FORBIDDEN, "source_not_authorized");
                }
            }
        }
    }
    let result = tokio::time::timeout(
        body.operation.timeout(),
        tenant.core.request_for_editor_as_owner(
            body.operation.method(),
            body.params,
            editor,
            false,
        ),
    )
    .await;
    match result {
        Ok(Ok(reply)) => Json(
            json!({"result":reply.result.map(|value| body.operation.project(value)),"error":reply.error}),
        )
        .into_response(),
        Ok(Err(failure)) => {
            eprintln!(
                "loom-web: member core refused {}: {failure:#}",
                session.cloud_user_id
            );
            error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable")
        }
        Err(_) => error(StatusCode::GATEWAY_TIMEOUT, "result_unavailable"),
    }
}

/// The snapshot marker. It carries no event id: it tells the client to take a
/// new authorized snapshot instead of continuing a sequence.
fn resync_frame(epoch: &str) -> Event {
    Event::default()
        .event("resync")
        .data(json!({"epoch":epoch,"revision":0}).to_string())
}

/// The one place an invalidation payload is built, shared by replayed and live
/// frames so they are indistinguishable. `revision` is the log's own id, not a
/// per-connection counter. `visible` is the Owner's multi-user simulation view
/// (`None` for a tenant stream, which is already private to one identity and
/// must never be filtered by the Owner's shared-state rules).
fn invalidation_payload(
    epoch: &str,
    visible: Option<(&multiuser::Multiuser, &str)>,
    change: &Value,
    revision: u64,
) -> Value {
    let mut payload = json!({"epoch":epoch,"revision":revision});
    if change["method"] == "preferences.tasks_changed" {
        payload["tasksChanged"] = json!(true);
    }
    if loom_core::thread_reference::invalidates_directory(
        change["method"].as_str().unwrap_or_default(),
        &change["params"],
    ) {
        payload["referencesChanged"] = json!(true);
    }
    if change["method"] == "teams.changed" {
        payload["teamsChanged"] = json!(true);
    }
    if matches!(
        change["method"].as_str(),
        Some("notification_episode.changed" | "notification_episode.preference_changed")
    ) {
        payload["notificationsChanged"] = json!(true);
    }
    if change["method"] == "thread.messages.changed" {
        let params = &change["params"];
        if let (Some(thread_id), Some(index_changed), Some(through)) = (
            params["threadId"].as_str(),
            params["indexChanged"].as_bool(),
            params["throughGlobalSequence"].as_i64(),
        ) {
            payload["messages"] = json!([{"threadId":thread_id,
                "indexChanged":index_changed,"throughGlobalSequence":through,
                "unavailableMessageIds":params["unavailableMessageIds"].as_array()
                    .map(|ids| ids.iter().filter_map(|id| id.as_str()).collect::<Vec<_>>()).unwrap_or_default()}]);
        }
    }
    // Multi-user boundary (Owner simulation only): drop message invalidations for
    // camps this user cannot see; the thread id never leaks.
    if let Some((multiuser, user)) = visible
        && multiuser.enabled()
    {
        if let Some(messages) = payload.get_mut("messages").and_then(Value::as_array_mut) {
            messages.retain(|message| {
                message["threadId"]
                    .as_str()
                    .is_some_and(|thread_id| multiuser.camp_visible(user, thread_id))
            });
            if messages.is_empty() {
                payload
                    .as_object_mut()
                    .expect("SSE payload")
                    .remove("messages");
            }
        }
    }
    payload
}

fn event_stream_response(
    invalidations: impl futures_util::Stream<Item = Result<Event, Infallible>> + Send + 'static,
    evicted: oneshot::Receiver<()>,
    mut fastloop: broadcast::Receiver<Value>,
    visible: impl Fn(&str) -> bool + Send + 'static,
) -> Response {
    use futures_util::StreamExt;

    // Poll the paced invalidation stream independently, even during replay. A
    // missing token is repaired by the final message, never by a cursor reset.
    let stream = async_stream::stream! {
        tokio::pin!(invalidations);
        loop {
            tokio::select! {
                biased;
                frame = invalidations.next() => match frame {
                    Some(frame) => yield frame,
                    None => break,
                },
                delta = fastloop.recv() => match delta {
                    Ok(payload) => {
                        if payload["threadId"].as_str().is_some_and(&visible) {
                            yield Ok(Event::default().event("fastloop").data(payload.to_string()));
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    };
    // Cancellation must also interrupt replay and its frame pacing, not just live.recv().
    let stream = stream.take_until(async move {
        if evicted.await.is_ok() {
            eprintln!("loom-web: replaced oldest session event stream");
        }
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
        .into_response()
}

async fn events(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    headers: HeaderMap,
) -> Response {
    // Streams are identity-checked at open and on every frame below, so disabling or
    // deleting an identity also ends its long-lived connection.
    match session_role(&state, &session) {
        Some(UserRole::Member) => return member_events(state, session, headers).await,
        Some(UserRole::Owner) => {}
        None => return error(StatusCode::UNAUTHORIZED, "session_required"),
    }
    let evicted = session.open_event_stream();
    // Subscribe before snapshotting. Everything the snapshot already accounts
    // for is dropped by the watermark; everything later arrives on `live`.
    let mut live = state.events.subscribe();
    let fastloop = state.events.fastloop.subscribe();
    let preview_state = state.clone();
    let preview_session = session.clone();
    let cursor = last_event_id(&headers);
    let replay = state.events.replay(cursor.as_ref());
    let mut revoked = session.revoked.subscribe();
    let mut expiry = session.expires_at.subscribe();
    let stream = async_stream::stream! {
        let mut watermark = replay.watermark;
        // Invalidation stream, not a replay of raw internal Core events. A stream
        // that cannot continue from the client's id starts with an authorized
        // snapshot before showing live.
        if replay.resync {
            yield Ok::<_, Infallible>(resync_frame(&state.epoch));
        }
        for (seq, change) in replay.frames {
            let payload = invalidation_payload(&state.epoch, Some((state.multiuser.as_ref(), session.cloud_user_id.as_str())), &change, seq);
            yield Ok::<_, Infallible>(Event::default().id(event_id(&state.epoch, seq)).event("invalidate").data(payload.to_string()));
            // Bound browser refresh work during Runtime output bursts.
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        loop {
            if !state.sessions.is_live(&session) { break; }
            let remaining = Duration::from_millis((*expiry.borrow_and_update()).saturating_sub(state.sessions.now()));
            tokio::select! {
                biased;
                _ = revoked.changed() => break,
                _ = expiry.changed() => continue,
                _ = tokio::time::sleep(remaining.min(Duration::from_secs(60))) => continue,
                frame = live.recv() => {
                    match frame {
                        Ok(HubEvent::Invalidate { seq, change }) => {
                            // Already covered by the snapshot or by the replay above.
                            if seq <= watermark { continue; }
                            watermark = seq;
                            let payload = invalidation_payload(&state.epoch, Some((state.multiuser.as_ref(), session.cloud_user_id.as_str())), &change, seq);
                            yield Ok::<_, Infallible>(Event::default().id(event_id(&state.epoch, seq)).event("invalidate").data(payload.to_string()));
                            // Bound browser refresh work during Runtime output bursts.
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                        // The hub and this stream publish the same contract: a
                        // dropped invalidation always ends in a snapshot.
                        Ok(HubEvent::Resync) => {
                            yield Ok::<_, Infallible>(resync_frame(&state.epoch));
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            yield Ok::<_, Infallible>(resync_frame(&state.epoch));
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };
    event_stream_response(stream, evicted, fastloop, move |thread_id| {
        preview_state.sessions.is_live(&preview_session)
            && session_role(&preview_state, &preview_session) == Some(UserRole::Owner)
            && (!preview_state.multiuser.enabled()
                || preview_state
                    .multiuser
                    .camp_visible(&preview_session.cloud_user_id, thread_id))
    })
}

/// The member invalidation stream. It subscribes to the member's **own** tenant
/// event log (own epoch, own ids) and never to the Owner's log, and it re-checks the
/// identity on every tick so a disabled or deleted account loses its long-lived
/// connection instead of streaming until the Session expires.
async fn member_events(state: WebState, session: Arc<Session>, headers: HeaderMap) -> Response {
    let tenant = match state.tenants.get_or_open(&session.cloud_user_id).await {
        Ok(tenant) => tenant,
        Err(failure) => {
            eprintln!(
                "loom-web: member stream has no tenant for {}: {failure:#}",
                session.cloud_user_id
            );
            return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable");
        }
    };
    let evicted = session.open_event_stream();
    let log = tenant.events.clone();
    let epoch = log.epoch.clone();
    let mut live = log.subscribe();
    let fastloop = log.fastloop.subscribe();
    let preview_session = session.clone();
    let cursor = last_event_id(&headers);
    let replay = log.replay(cursor.as_ref());
    let sessions = state.sessions.clone();
    let identities = state.identities.clone();
    let deployment = state.deployment;
    let user_id = session.cloud_user_id.clone();
    let mut revoked = session.revoked.subscribe();
    let mut expiry = session.expires_at.subscribe();
    let stream = async_stream::stream! {
        let mut watermark = replay.watermark;
        if replay.resync {
            yield Ok::<_, Infallible>(resync_frame(&epoch));
        }
        for (seq, change) in replay.frames {
            let payload = invalidation_payload(&epoch, None, &change, seq);
            yield Ok::<_, Infallible>(Event::default().id(event_id(&epoch, seq)).event("invalidate").data(payload.to_string()));
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        loop {
            // The identity store, not the Session row, decides whether this stream
            // may continue: a disabled member or a closed member door ends it now.
            let live_identity = live_role(&identities, deployment, &user_id).is_some();
            if !live_identity || !sessions.is_live(&session) { break; }
            let remaining = Duration::from_millis((*expiry.borrow_and_update()).saturating_sub(sessions.now()));
            tokio::select! {
                biased;
                _ = revoked.changed() => break,
                _ = expiry.changed() => continue,
                _ = tokio::time::sleep(remaining.min(Duration::from_secs(60))) => continue,
                frame = live.recv() => {
                    match frame {
                        Ok(HubEvent::Invalidate { seq, change }) => {
                            if seq <= watermark { continue; }
                            watermark = seq;
                            let payload = invalidation_payload(&epoch, None, &change, seq);
                            yield Ok::<_, Infallible>(Event::default().id(event_id(&epoch, seq)).event("invalidate").data(payload.to_string()));
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                        Ok(HubEvent::Resync) => {
                            yield Ok::<_, Infallible>(resync_frame(&epoch));
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            yield Ok::<_, Infallible>(resync_frame(&epoch));
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };
    // A private tenant never consults the Owner's camp ids or event feed. This
    // does not grant access to the owner-only chat.muse.* request methods.
    event_stream_response(stream, evicted, fastloop, move |_| {
        state.sessions.is_live(&preview_session)
            && session_role(&state, &preview_session) == Some(UserRole::Member)
    })
}

async fn index(State(state): State<WebState>) -> Response {
    static_file(&state, "index.html").await
}
async fn share_index(State(state): State<WebState>, Path(token): Path<String>) -> Response {
    let available = shares::is_public_share_available(&state, &token);
    let mut response = static_file(&state, "index.html").await;
    if !available && response.status() == StatusCode::OK {
        *response.status_mut() = StatusCode::NOT_FOUND;
    }
    response
}
async fn preview_shell(State(state): State<WebState>) -> Response {
    static_file(&state, "preview.html").await
}
async fn asset(State(state): State<WebState>, Path(path): Path<String>) -> Response {
    static_file(&state, &format!("assets/{path}")).await
}
async fn pdfjs_asset(State(state): State<WebState>, Path(path): Path<String>) -> Response {
    static_file(&state, &format!("pdfjs/{path}")).await
}
async fn favicon_png(State(state): State<WebState>) -> Response {
    static_file(&state, "loom-favicon-9bd461c1.png").await
}
async fn favicon_svg(State(state): State<WebState>) -> Response {
    static_file(&state, "loom-favicon.svg").await
}
async fn push_service_worker(State(state): State<WebState>) -> Response {
    static_file(&state, "push-sw.js").await
}

/// Exact root files that are addressable by name, outside `assets/`.
const ROOT_FILES: [&str; 9] = [
    "manifest.webmanifest",
    "apple-touch-icon.png",
    "icon-192.png",
    "icon-512.png",
    "icon-maskable-512.png",
    "loom-icon-192.png",
    "loom-icon-512.png",
    "loom-icon-maskable-192.png",
    "loom-icon-maskable-512.png",
];

/// One allowlisted root file. The name is the whole identity: no directory, no
/// traversal, and a name outside the list never reaches the disk.
async fn root_file(State(state): State<WebState>, uri: Uri) -> Response {
    let name = uri.path().trim_start_matches('/');
    if !ROOT_FILES.contains(&name) {
        return error(StatusCode::NOT_FOUND, "asset_not_found");
    }
    static_file(&state, name).await
}

async fn static_file(state: &WebState, relative: &str) -> Response {
    if relative.split('/').any(|part| {
        part.is_empty() || part == "." || part == ".." || part.contains('\\') || part.contains('\0')
    }) {
        return error(StatusCode::NOT_FOUND, "asset_not_found");
    }
    let path = state.assets.join(relative);
    let Ok(path) = tokio::fs::canonicalize(path).await else {
        return error(StatusCode::NOT_FOUND, "asset_not_found");
    };
    if !path.starts_with(&state.assets) {
        return error(StatusCode::NOT_FOUND, "asset_not_found");
    }
    let content_type = match path.extension().and_then(|extension| extension.to_str()) {
        Some("html") if matches!(relative, "index.html" | "preview.html") => {
            "text/html; charset=utf-8"
        }
        Some("js") => "text/javascript; charset=utf-8",
        Some("mjs") if relative.starts_with("pdfjs/") => "text/javascript; charset=utf-8",
        Some("wasm") if relative.starts_with("pdfjs/") => "application/wasm",
        Some("bcmap" | "icc" | "pfb") if relative.starts_with("pdfjs/") => {
            "application/octet-stream"
        }
        Some("ttf") if relative.starts_with("pdfjs/") => "font/ttf",
        Some("otf") if relative.starts_with("pdfjs/") => "font/otf",
        Some("ttc") if relative.starts_with("pdfjs/") => "font/collection",
        Some("css") => "text/css; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("png") => "image/png",
        Some("avif") => "image/avif",
        Some("webp") => "image/webp",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("svg") => "image/svg+xml",
        Some("webmanifest") => "application/manifest+json",
        Some("ico") => "image/vnd.microsoft.icon",
        _ => return error(StatusCode::NOT_FOUND, "asset_not_found"),
    };
    let Ok(metadata) = tokio::fs::metadata(&path).await else {
        return error(StatusCode::NOT_FOUND, "asset_not_found");
    };
    if !metadata.is_file() || metadata.len() > 16 * 1024 * 1024 {
        return error(StatusCode::NOT_FOUND, "asset_not_found");
    }
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            use sha2::{Digest, Sha256};
            let immutable = state
                .cached_assets
                .get(relative)
                .is_some_and(|expected| *expected == format!("{:x}", Sha256::digest(&bytes)));
            // Public presentation metadata only. Credentials and capabilities
            // remain behind authentication; the entry itself is never cached.
            let bytes = if relative == "index.html" {
                let Ok(html) = String::from_utf8(bytes) else {
                    return error(StatusCode::INTERNAL_SERVER_ERROR, "invalid_web_entry");
                };
                html.replace(
                    "__LOOM_HOST_KIND__",
                    if state.channels.is_some() {
                        "desktop"
                    } else {
                        "server"
                    },
                )
                .into_bytes()
            } else {
                bytes
            };
            let mut response =
                ([(header::CONTENT_TYPE, content_type)], Body::from(bytes)).into_response();
            if immutable {
                response.extensions_mut().insert(ImmutableAsset);
            }
            response
        }
        Err(_) => error(StatusCode::NOT_FOUND, "asset_not_found"),
    }
}

#[derive(Clone, Copy)]
struct ImmutableAsset;

async fn load_asset_cache(root: &std::path::Path) -> std::collections::HashMap<String, String> {
    use tokio::io::AsyncReadExt;
    let Ok(file) = tokio::fs::File::open(root.join("asset-cache.json")).await else {
        return Default::default();
    };
    let mut bytes = Vec::new();
    if file
        .take(256 * 1024 + 1)
        .read_to_end(&mut bytes)
        .await
        .is_err()
        || bytes.len() > 256 * 1024
    {
        return Default::default();
    }
    let Ok(mut entries) =
        serde_json::from_slice::<std::collections::HashMap<String, String>>(&bytes)
    else {
        return Default::default();
    };
    entries.retain(|path, digest| {
        let Some(name) = path
            .strip_prefix("assets/")
            .filter(|name| !name.contains(['/', '\\']))
        else {
            return false;
        };
        let Some((stem, _extension)) = name.rsplit_once('.') else {
            return false;
        };
        let Some(hash) = stem
            .get(stem.len().saturating_sub(9)..)
            .and_then(|suffix| suffix.strip_prefix('-'))
        else {
            return false;
        };
        hash.len() == 8
            && hash
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            && digest.len() == 64
            && digest.bytes().all(|b| b.is_ascii_hexdigit())
    });
    entries
}

// ---------------------------------------------------------------------------
// Identity HTTP surface (`/api/v1/auth/*`)
//
// Every handler is a thin admission decision over the identity store. None of them
// reads a role, an owner flag or a user id from the request body: the account a
// handler acts on is either the one the store just verified, the one the invite
// admitted, or the one bound to the verified Session.
// ---------------------------------------------------------------------------

fn identity_failure(failure: IdentityError) -> Response {
    let status = match &failure {
        IdentityError::Storage(_) => StatusCode::SERVICE_UNAVAILABLE,
        IdentityError::UserNotFound => StatusCode::NOT_FOUND,
        IdentityError::InvalidCredentials
        | IdentityError::UserDisabled
        | IdentityError::InvalidBootstrapCode
        | IdentityError::InviteInvalid => StatusCode::UNAUTHORIZED,
        IdentityError::MemberLoginDisabled
        | IdentityError::PublicRegistrationDisabled
        | IdentityError::BootstrapLocked
        | IdentityError::OwnerAlreadyBound
        | IdentityError::OwnerMismatch => StatusCode::FORBIDDEN,
        IdentityError::CredentialAlreadyBound | IdentityError::CannotModifyOwner => {
            StatusCode::CONFLICT
        }
        IdentityError::InvalidInput(_) | IdentityError::InvalidLink => StatusCode::BAD_REQUEST,
    };
    error(status, failure.code())
}

fn oauth_failure(failure: oauth::OAuthError) -> Response {
    let status = match failure.code() {
        "oauth_provider_disabled" | "oauth_client_unavailable" => StatusCode::NOT_IMPLEMENTED,
        "oauth_capacity" | "oauth_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        "oauth_https_required" | "oauth_invalid_origin" => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    error(status, failure.code())
}

/// One redirect with no body. The Web entry is a single document app, so the only
/// thing a browser may be sent to is a same-origin fragment: a ticket lands in
/// `/#login-ticket=…`, a refusal in `/#login-error=…`, and a successful bind in
/// `/?section=account`.
fn redirect(location: &str) -> Response {
    let mut response = StatusCode::FOUND.into_response();
    match HeaderValue::from_str(location) {
        Ok(value) => {
            response.headers_mut().insert(header::LOCATION, value);
        }
        Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR, "redirect_invalid"),
    }
    response
}

fn oauth_redirect_error(code: &str) -> Response {
    let bounded: String = code
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        .take(64)
        .collect();
    let code = if bounded.is_empty() {
        "oauth_failed".to_owned()
    } else {
        bounded
    };
    redirect(&format!("/#login-error={code}"))
}

// Semantic port of local MIT Mikka lib/auth-email.ts:29-139: fixed return
// destination, opaque hash-only proof bound to owner/address, generic request
// outcome and detached delivery. LOOM uses its existing store/fence, not a new
// authentication framework or schema. Restart invalidates every mail link.
fn auth_mail_origin(state: &WebState) -> Option<String> {
    fixed_mail_origin(state.network.public_origin()?)
}

fn fixed_mail_origin(origin: &str) -> Option<String> {
    let url = url::Url::parse(origin).ok()?;
    if url.origin().ascii_serialization() != origin
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return None;
    }
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    (url.scheme() == "https" || (url.scheme() == "http" && loopback)).then(|| origin.to_owned())
}

fn auth_mail_enabled(state: &WebState) -> bool {
    auth_mail_origin(state).is_some() && mail::mail_available(&state.mail_config)
}

fn mail_audit(
    store: &IdentityStore,
    action: &str,
    user: Option<&str>,
    ip: Option<&str>,
    outcome: &str,
) -> Result<(), IdentityError> {
    store.record_audit_checked(identity_store::AuditEvent {
        id: String::new(),
        ts: 0,
        user_id: user.map(str::to_owned),
        actor_user_id: user.map(str::to_owned),
        action: action.to_owned(),
        method: Some("email".into()),
        ip: ip.map(str::to_owned),
        user_agent: None,
        detail: json!({"outcome": outcome}),
    })
}

fn spawn_auth_mail(
    state: &WebState,
    issued: identity_store::IssuedMail,
    purpose: identity_store::MailPurpose,
    origin: String,
    permit: tokio::sync::OwnedSemaphorePermit,
) {
    let store = state.identities.clone();
    let mail_config = state.mail_config.clone();
    tokio::spawn(async move {
        let _permit = permit;
        let (subject, fragment) = match purpose {
            identity_store::MailPurpose::Reset => ("重置 LOOM 密码", "reset-token"),
            identity_store::MailPurpose::Verify => ("验证 LOOM 邮箱", "verify-token"),
        };
        let text = format!(
            "{subject}\n\n{origin}/#{fragment}={}\n\n此链接 30 分钟内有效，只能用一次。如果这不是你本人操作的，请忽略这封邮件。",
            issued.token
        );
        // No message, recipient, token, URL, provider body or error reaches logs.
        if mail_audit(
            &store,
            "auth.mail_send",
            Some(&issued.user_id),
            None,
            "attempt",
        )
        .is_err()
        {
            return;
        }
        let result = mail::send_mail(
            &mail_config,
            mail::MailMessage {
                to: &issued.email,
                subject,
                text: &text,
            },
        )
        .await;
        let _ = mail_audit(
            &store,
            "auth.mail_send",
            Some(&issued.user_id),
            None,
            if result.is_ok() {
                "accepted_by_provider"
            } else {
                "failed"
            },
        );
    });
}

fn queue_verification(state: &WebState, user: &str) -> &'static str {
    let status = queue_verification_inner(state, user);
    if mail_audit(
        &state.identities,
        "auth.verify_schedule",
        Some(user),
        None,
        status,
    )
    .is_err()
    {
        return "unavailable";
    }
    status
}

fn queue_verification_inner(state: &WebState, user: &str) -> &'static str {
    let (email, verified) = state.identities.email_verification(user);
    let Some(email) = email.filter(|_| !verified) else {
        return "not_applicable";
    };
    if !auth_mail_enabled(state) {
        return "unavailable";
    }
    let Ok(permit) = state.mail_jobs.clone().try_acquire_owned() else {
        return "throttled";
    };
    match state.identities.issue_mail(
        identity_store::MailPurpose::Verify,
        &email,
        Some(user),
        state.sessions.now(),
    ) {
        Ok(Some(issued)) => {
            spawn_auth_mail(
                state,
                issued,
                identity_store::MailPurpose::Verify,
                auth_mail_origin(state).expect("checked origin"),
                permit,
            );
            "sent"
        }
        Ok(None) => "not_applicable",
        Err(IdentityError::Storage(_)) => "unavailable",
        Err(_) => "throttled",
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MailAddress {
    email: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MailReset {
    token: String,
    password: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyMailRequest {}

async fn auth_password_request(
    State(state): State<WebState>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: Result<Json<MailAddress>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let start = tokio::time::Instant::now();
    // Socket peer only, never Forwarded/X-Forwarded-For. Count every request,
    // even malformed bodies, missing configuration and email-limit denials.
    let ip = peer.ip().to_string();
    let now = state.sessions.now();
    let admitted_ip = state.identities.admit_mail_ip(&ip, now);
    let Ok(Json(body)) = body else {
        let _ = mail_audit(
            &state.identities,
            "auth.reset_request",
            None,
            Some(&ip),
            "invalid_input",
        );
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    if !auth_mail_enabled(&state) {
        let _ = mail_audit(
            &state.identities,
            "auth.reset_request",
            None,
            Some(&ip),
            "unavailable",
        );
        return error(StatusCode::SERVICE_UNAVAILABLE, "identity_mail_unavailable");
    }
    // Rate limits run BEFORE any credential lookup, so 429 never leaks whether
    // an address is registered while still capping per-IP and per-email abuse.
    let admitted = admitted_ip && state.identities.admit_mail_email(&body.email, now);
    if !admitted {
        let _ = mail_audit(
            &state.identities,
            "auth.reset_request",
            None,
            Some(&ip),
            "throttled",
        );
        tokio::time::sleep_until(start + Duration::from_millis(500)).await;
        return error(StatusCode::TOO_MANY_REQUESTS, "identity_rate_limited");
    }
    // Only bounded background work can inspect eligibility or contact mail.
    // Unknown, OAuth-only, unverified, disabled and failed sends all return
    // the same body at 500ms; no 10-second provider timing side channel.
    if let Ok(permit) = state.mail_jobs.clone().try_acquire_owned() {
        let background = state.clone();
        tokio::spawn(async move {
            let _transition = background.multiuser.identity_transition.read().await;
            if mail_audit(
                &background.identities,
                "auth.reset_request",
                None,
                Some(&ip),
                "accepted",
            )
            .is_err()
            {
                return;
            }
            match background.identities.issue_mail_admitted(
                identity_store::MailPurpose::Reset,
                &body.email,
                None,
                background.sessions.now(),
            ) {
                Ok(Some(issued)) => spawn_auth_mail(
                    &background,
                    issued,
                    identity_store::MailPurpose::Reset,
                    auth_mail_origin(&background).expect("checked origin"),
                    permit,
                ),
                result => {
                    let _ = mail_audit(
                        &background.identities,
                        "auth.reset_request",
                        None,
                        None,
                        if result.is_err() {
                            "throttled_or_failed"
                        } else {
                            "unmatched"
                        },
                    );
                }
            }
        });
    } else {
        let _ = mail_audit(
            &state.identities,
            "auth.reset_request",
            None,
            Some(&ip),
            "capacity",
        );
    }
    tokio::time::sleep_until(start + Duration::from_millis(500)).await;
    Json(json!({"status":"accepted", "delivery":"unconfirmed"})).into_response()
}

/// Minimal state projection allows real HTTP proof-consumption tests without
/// starting Core, listening sockets, loading assets or constructing WebState.
#[derive(Clone)]
struct MailTokenState {
    identities: Arc<IdentityStore>,
    sessions: Arc<Sessions>,
    multiuser: Arc<multiuser::Multiuser>,
}
impl axum::extract::FromRef<WebState> for MailTokenState {
    fn from_ref(state: &WebState) -> Self {
        Self {
            identities: state.identities.clone(),
            sessions: state.sessions.clone(),
            multiuser: state.multiuser.clone(),
        }
    }
}

async fn auth_password_reset(
    State(state): State<MailTokenState>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: Result<Json<MailReset>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let ip = peer.ip().to_string();
    let Ok(Json(body)) = body else {
        let _ = mail_audit(
            &state.identities,
            "auth.reset",
            None,
            Some(&ip),
            "invalid_input",
        );
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    let _transition = state.multiuser.identity_transition.write().await;
    if let Err(failure) = mail_audit(&state.identities, "auth.reset", None, Some(&ip), "attempt") {
        return identity_failure(failure);
    }
    let result = state.identities.reset_password_with_mail(
        &body.token,
        &body.password,
        state.sessions.now(),
        |user| {
            state
                .sessions
                .revoke_all_sessions_for_password_reset(user)
                .map_err(|_| IdentityError::Storage("session_storage_unavailable".into()))
        },
    );
    match result {
        Ok(()) => Json(json!({"status":"reset"})).into_response(),
        Err(failure) => {
            let _ = mail_audit(
                &state.identities,
                "auth.reset",
                None,
                Some(&ip),
                failure.code(),
            );
            identity_failure(failure)
        }
    }
}

async fn auth_email_verify(
    State(state): State<MailTokenState>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: Result<Json<InviteToken>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let ip = peer.ip().to_string();
    let Ok(Json(body)) = body else {
        let _ = mail_audit(
            &state.identities,
            "auth.verify",
            None,
            Some(&ip),
            "invalid_input",
        );
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    let _transition = state.multiuser.identity_transition.write().await;
    if let Err(failure) = mail_audit(&state.identities, "auth.verify", None, Some(&ip), "attempt") {
        return identity_failure(failure);
    }
    match state
        .identities
        .verify_email_with_mail(&body.token, state.sessions.now())
    {
        Ok(()) => Json(json!({"status":"verified"})).into_response(),
        Err(failure) => {
            let _ = mail_audit(
                &state.identities,
                "auth.verify",
                None,
                Some(&ip),
                failure.code(),
            );
            identity_failure(failure)
        }
    }
}

async fn auth_me_email_verification(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: Result<Json<EmptyMailRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let _transition = state.multiuser.identity_transition.read().await;
    let ip = peer.ip().to_string();
    let admitted = state.identities.admit_mail_ip(&ip, state.sessions.now());
    if body.is_err() {
        let _ = mail_audit(
            &state.identities,
            "auth.verify_request",
            Some(&session.cloud_user_id),
            Some(&ip),
            "invalid_input",
        );
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    }
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if let Err(failure) = mail_audit(
        &state.identities,
        "auth.verify_request",
        Some(&session.cloud_user_id),
        Some(&ip),
        "attempt",
    ) {
        return identity_failure(failure);
    }
    let status = if admitted {
        queue_verification(&state, &session.cloud_user_id)
    } else {
        "throttled"
    };
    let _ = mail_audit(
        &state.identities,
        "auth.verify_request",
        Some(&session.cloud_user_id),
        Some(&ip),
        status,
    );
    Json(json!({"status": status})).into_response()
}

fn mail_config_response(result: std::result::Result<Value, &'static str>) -> Response {
    match result {
        Ok(view) => Json(view).into_response(),
        Err("mail_config_env") => error(StatusCode::CONFLICT, "mail_config_env"),
        Err("mail_config_storage") => error(StatusCode::SERVICE_UNAVAILABLE, "mail_config_storage"),
        Err(code) => error(StatusCode::BAD_REQUEST, code),
    }
}

async fn admin_mail_config(State(state): State<WebState>) -> Response {
    mail_config_response(state.mail_config.view(auth_mail_origin(&state).is_some()))
}

async fn admin_mail_config_save(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<mail_config::MailPatch>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(input)) = body else {
        return error(StatusCode::BAD_REQUEST, "mail_config_invalid");
    };
    let user = Some(session.cloud_user_id.as_str());
    if let Err(failure) = mail_audit(
        &state.identities,
        "admin.mail_config",
        user,
        None,
        "attempt",
    ) {
        return identity_failure(failure);
    }
    let origin_ready = auth_mail_origin(&state).is_some();
    let store = state.mail_config.clone();
    let result = tokio::task::spawn_blocking(move || store.save(input, origin_ready))
        .await
        .unwrap_or(Err("mail_config_storage"));
    let outcome = if result.is_ok() { "saved" } else { "failed" };
    let _ = mail_audit(&state.identities, "admin.mail_config", user, None, outcome);
    mail_config_response(result)
}

async fn auth_admin_mail_test(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: Result<Json<MailAddress>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let ip = peer.ip().to_string();
    let Ok(Json(body)) = body else {
        let _ = mail_audit(
            &state.identities,
            "auth.mail_test",
            Some(&session.cloud_user_id),
            Some(&ip),
            "invalid_input",
        );
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    let Some(email) = password::normalize_identifier(&body.email)
        .ok()
        .filter(|e| e.contains('@'))
    else {
        let _ = mail_audit(
            &state.identities,
            "auth.mail_test",
            Some(&session.cloud_user_id),
            Some(&ip),
            "invalid_input",
        );
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    if !auth_mail_enabled(&state) {
        let _ = mail_audit(
            &state.identities,
            "auth.mail_test",
            Some(&session.cloud_user_id),
            Some(&ip),
            "unavailable",
        );
        return error(StatusCode::SERVICE_UNAVAILABLE, "identity_mail_unavailable");
    }
    if let Err(failure) = mail_audit(
        &state.identities,
        "auth.mail_test",
        Some(&session.cloud_user_id),
        Some(&ip),
        "attempt",
    ) {
        return identity_failure(failure);
    }
    let Ok(_permit) = state.mail_jobs.clone().try_acquire_owned() else {
        let _ = mail_audit(
            &state.identities,
            "auth.mail_test",
            Some(&session.cloud_user_id),
            Some(&ip),
            "capacity",
        );
        return error(StatusCode::SERVICE_UNAVAILABLE, "mail_delivery_failed");
    };
    let result = mail::send_mail(
        &state.mail_config,
        mail::MailMessage {
            to: &email,
            subject: "LOOM 测试邮件",
            text: "这是一封 LOOM 发信配置测试邮件。",
        },
    )
    .await;
    if let Err(failure) = mail_audit(
        &state.identities,
        "auth.mail_test",
        Some(&session.cloud_user_id),
        Some(&ip),
        if result.is_ok() {
            "accepted_by_provider"
        } else {
            "failed"
        },
    ) {
        return identity_failure(failure);
    }
    match result {
        Ok(()) => Json(json!({"status":"accepted"})).into_response(),
        Err(mail::MailError::Unavailable) => {
            error(StatusCode::SERVICE_UNAVAILABLE, "identity_mail_unavailable")
        }
        Err(mail::MailError::Failed) => {
            error(StatusCode::SERVICE_UNAVAILABLE, "mail_delivery_failed")
        }
    }
}

/// The public policy projection. It carries no credential, hash, invite token or
/// Session, and it is what the login screen needs before any identity exists.
async fn auth_status(State(state): State<WebState>) -> Response {
    let settings = state.identities.settings();
    let (github, google) = state.oauth.providers_enabled();
    Json(json!({
        "deployment": if state.deployment.is_personal() { "personal" } else { "server" },
        "settings": settings,
        "publicRegistration": false,
        "mailEnabled": auth_mail_enabled(&state),
        // Universal guidance, never conditional on the submitted address.
        "passwordResetGuidance": "如果你只用 GitHub 或 Google 登录，请继续用 GitHub 或 Google 登录。",
        "lockdownActive": !settings.allow_member_login,
        "ownerClaimRequired": settings.owner_github_required && !settings.owner_github_bound,
        "bootstrapLocked": settings.owner_github_bound,
        "hasBootstrapCode": settings.has_bootstrap_code,
        "ownerGithubRequired": settings.owner_github_required,
        "ownerGithubBound": settings.owner_github_bound,
        "allowMemberLogin": settings.allow_member_login,
        "providers": {"github": github, "google": google},
        "ownerLogin": {"github": github},
        "memberLogin": {
            "password": settings.allow_member_login,
            "github": settings.allow_member_login && github,
            "google": settings.allow_member_login && google,
            "inviteRequired": true,
        },
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PasswordLogin {
    identifier: String,
    password: String,
}

/// How long one failed password attempt is remembered.
const PASSWORD_FAILURE_WINDOW: Duration = Duration::from_secs(15 * 60);
/// Failures one identifier may accumulate inside one window before the gate
/// answers `429 login_throttled` instead of verifying another secret.
const PASSWORD_FAILURES_PER_SUBJECT: usize = 10;
/// Most subjects this ledger keeps at once; the oldest window is evicted first,
/// so memory stays bounded even while identifiers are attacker-chosen.
const PASSWORD_FAILURE_SUBJECTS: usize = 4096;
/// The key every malformed identifier shares. `password::normalize_identifier`
/// only ever yields `a-z 0-9 . _ - + @`, so a control character can never
/// collide with one a real login could produce.
const PASSWORD_FAILURE_INVALID_SUBJECT: &str = "\u{1}";

#[derive(Default)]
struct PasswordFailureState {
    /// Timestamps of failed attempts, oldest first, per submitted identifier.
    by_subject: std::collections::HashMap<String, VecDeque<Instant>>,
}

/// Bounded, in-memory record of failed password logins.
///
/// Nothing here is persisted, and nothing is keyed by *account*: the key is the
/// submitted identifier, so a known and an unknown identifier are counted,
/// throttled and cleared by exactly the same code — a `429` can never say whether
/// an account exists. Verifying still runs `identity_store`'s own dummy PBKDF2 for
/// an unknown subject, so timing is not a second signal either. A successful
/// login clears that identifier's window; no Redis, no background task, and the
/// whole ledger drops with the process like `auth::Sessions::admit_login`.
#[derive(Default)]
struct PasswordFailures {
    state: std::sync::Mutex<PasswordFailureState>,
}

impl PasswordFailures {
    fn lock(&self) -> std::sync::MutexGuard<'_, PasswordFailureState> {
        // A panic elsewhere must not silently disable the throttle.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Drops every attempt that fell out of the window, then every subject that
    /// attempt pruning left empty. Runs before each read and write, so the ledger
    /// cannot outgrow the window even when nothing else ever touches it.
    fn prune(state: &mut PasswordFailureState, now: Instant) {
        state.by_subject.retain(|_, attempts| {
            while attempts
                .front()
                .is_some_and(|at| now.duration_since(*at) >= PASSWORD_FAILURE_WINDOW)
            {
                attempts.pop_front();
            }
            !attempts.is_empty()
        });
    }

    /// Whether this identifier has spent its window. Kept for unit tests.
    #[cfg(test)]
    fn limited_at(&self, subject: &str, now: Instant) -> bool {
        let mut state = self.lock();
        Self::prune(&mut state, now);
        state
            .by_subject
            .get(subject)
            .is_some_and(|attempts| attempts.len() >= PASSWORD_FAILURES_PER_SUBJECT)
    }

    /// Counts one failed attempt. Kept for unit tests.
    #[cfg(test)]
    fn record_at(&self, subject: &str, now: Instant) {
        let mut state = self.lock();
        Self::prune(&mut state, now);
        // A new subject at the key cap evicts the subject whose oldest attempt is
        // oldest. The scan borrows the map only for its own statement, so the
        // eviction below can take it mutably.
        let at_capacity = !state.by_subject.contains_key(subject)
            && state.by_subject.len() >= PASSWORD_FAILURE_SUBJECTS;
        if at_capacity {
            let oldest = state
                .by_subject
                .iter()
                .filter_map(|(key, attempts)| attempts.front().map(|at| (key.clone(), *at)))
                .min_by_key(|(_, at)| *at)
                .map(|(key, _)| key);
            if let Some(oldest) = oldest {
                state.by_subject.remove(&oldest);
            }
        }
        let attempts = state.by_subject.entry(subject.to_owned()).or_default();
        attempts.push_back(now);
        while attempts.len() > PASSWORD_FAILURES_PER_SUBJECT {
            attempts.pop_front();
        }
    }

    /// Atomically checks the window cap and reserves one attempt slot under a
    /// single lock, eliminating concurrent TOCTOU overshoot.
    fn admit(&self, subject: &str) -> bool {
        self.admit_at(subject, Instant::now())
    }

    fn admit_at(&self, subject: &str, now: Instant) -> bool {
        let mut state = self.lock();
        Self::prune(&mut state, now);
        if state
            .by_subject
            .get(subject)
            .is_some_and(|attempts| attempts.len() >= PASSWORD_FAILURES_PER_SUBJECT)
        {
            return false;
        }
        let at_capacity = !state.by_subject.contains_key(subject)
            && state.by_subject.len() >= PASSWORD_FAILURE_SUBJECTS;
        if at_capacity {
            let oldest = state
                .by_subject
                .iter()
                .filter_map(|(key, attempts)| attempts.front().map(|at| (key.clone(), *at)))
                .min_by_key(|(_, at)| *at)
                .map(|(key, _)| key);
            if let Some(oldest) = oldest {
                state.by_subject.remove(&oldest);
            }
        }
        let attempts = state.by_subject.entry(subject.to_owned()).or_default();
        attempts.push_back(now);
        true
    }

    /// Releases the speculatively reserved slot when authentication failed for
    /// a non-credential reason (e.g. disabled account or transient storage error).
    fn release_last(&self, subject: &str) {
        let mut state = self.lock();
        if let Some(attempts) = state.by_subject.get_mut(subject) {
            attempts.pop_back();
            if attempts.is_empty() {
                state.by_subject.remove(subject);
            }
        }
    }

    /// A verified login clears its own window; no other subject is touched.
    fn clear(&self, subject: &str) {
        self.lock().by_subject.remove(subject);
    }
}

/// The one throttle key for a submitted identifier: its normalized form when it
/// has one, and the shared invalid bucket otherwise. Both decisions are made
/// before the store is consulted, so the ledger never encodes which accounts
/// exist.
fn password_failure_subject(identifier: &str) -> String {
    crate::password::normalize_identifier(identifier)
        .unwrap_or_else(|_| PASSWORD_FAILURE_INVALID_SUBJECT.to_owned())
}

/// The process's one ledger. It deliberately is not a `WebState` field: the
/// throttle is a process fact (like `auth::Sessions::admit_login`), it holds no
/// per-deployment state, and a new `WebState` field would have to be named by
/// every `WebState` literal in the crate. A restart is an empty ledger, which is
/// exactly the intended lifetime.
static PASSWORD_FAILURES: std::sync::OnceLock<PasswordFailures> = std::sync::OnceLock::new();

fn password_failures() -> &'static PasswordFailures {
    PASSWORD_FAILURES.get_or_init(PasswordFailures::default)
}

/// Password login: the store verifies the secret, the policy and the account
/// status, then this handler mints one per-identity ticket. The Session itself is
/// issued at redemption, where the identity is re-checked a third time.
async fn auth_login(
    State(state): State<WebState>,
    body: std::result::Result<Json<PasswordLogin>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let _transition = state.multiuser.identity_transition.read().await;
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    // Atomically check and reserve one failure slot before touching the store so
    // concurrent bursts cannot race past the window cap. Non-credential refusals
    // release the slot; valid logins clear the subject window.
    let subject = password_failure_subject(&body.identifier);
    if !password_failures().admit(&subject) {
        return error(StatusCode::TOO_MANY_REQUESTS, "login_throttled");
    }
    let user = match state
        .identities
        .authenticate_password(&body.identifier, &body.password, None)
    {
        Ok(user) => user,
        Err(failure) => {
            if !matches!(failure, identity_store::IdentityError::InvalidCredentials) {
                password_failures().release_last(&subject);
            }
            return identity_failure(failure);
        }
    };
    password_failures().clear(&subject);
    let ticket = match state.sessions.login_ticket_for_user(&user.id) {
        Ok(ticket) => ticket,
        Err(_) => {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "session_storage_unavailable",
            );
        }
    };
    Json(json!({"ticket": ticket, "user": user})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InviteToken {
    token: String,
}

async fn auth_invite_validate(
    State(state): State<WebState>,
    body: std::result::Result<Json<InviteToken>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    match state.identities.validate_invite(&body.token) {
        Ok(invite) => Json(json!({"invite": invite})).into_response(),
        Err(failure) => identity_failure(failure),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InviteRedeem {
    token: String,
    display_name: String,
    identifier: String,
    password: String,
}

/// Invite redemption with a password. Public registration stays closed for good:
/// an account exists only because an Owner-issued invite admitted it.
async fn auth_invite_redeem(
    State(state): State<WebState>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: std::result::Result<Json<InviteRedeem>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let ip = peer.ip().to_string();
    let mail_admitted = state.identities.admit_mail_ip(&ip, state.sessions.now());
    let _transition = state.multiuser.identity_transition.read().await;
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    let user = match state.identities.redeem_invite_with_password(
        &body.token,
        &body.display_name,
        &body.identifier,
        &body.password,
    ) {
        Ok(user) => user,
        Err(failure) => return identity_failure(failure),
    };
    let ticket = match state.sessions.login_ticket_for_user(&user.id) {
        Ok(ticket) => ticket,
        Err(_) => {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "session_storage_unavailable",
            );
        }
    };
    // An accepted invitation/ticket is never failed because delivery is absent,
    // saturated or rejected. The account page can resend later.
    if mail_admitted {
        let _ = queue_verification(&state, &user.id);
    } else {
        let _ = mail_audit(
            &state.identities,
            "auth.verify_schedule",
            Some(&user.id),
            Some(&ip),
            "throttled",
        );
    }
    Json(json!({"ticket": ticket, "user": user})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OAuthStart {
    #[serde(default)]
    intent: Option<String>,
    #[serde(default)]
    bootstrap_code: Option<String>,
    #[serde(default)]
    invite_token: Option<String>,
}

/// The callback origin the provider is told to return to. An operator-declared
/// public origin wins; otherwise the request's own Host header is used, which the
/// boundary middleware has already matched against a real interface.
fn callback_origin(state: &WebState, headers: &HeaderMap) -> Option<String> {
    if let Some(origin) = state.network.public_origin() {
        return Some(origin.to_owned());
    }
    let host = headers.get(header::HOST)?.to_str().ok()?;
    Some(format!("http://{host}"))
}

/// Start a provider round trip. `bind` is the one intent that needs an existing
/// identity, and it takes that identity from the verified Session — never from the
/// body — after checking the Bearer here, before a redirect exists at all.
async fn auth_oauth_start(
    State(state): State<WebState>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    body: std::result::Result<Json<OAuthStart>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Some(provider) = OAuthProvider::parse(&provider) else {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // An empty body is the plain login intent, which keeps the route usable from a
    // plain link while still demanding JSON when anything is supplied.
    let body = match body {
        Ok(Json(body)) => body,
        Err(_) => OAuthStart {
            intent: None,
            bootstrap_code: None,
            invite_token: None,
        },
    };
    let intent = match body.intent.as_deref().unwrap_or("login") {
        "login" => OAuthIntent::Login,
        "claimOwner" => OAuthIntent::ClaimOwner {
            bootstrap_code: body.bootstrap_code,
        },
        "bind" => {
            let Some(session) = bearer_session(&state, &headers) else {
                return error(StatusCode::UNAUTHORIZED, "session_required");
            };
            OAuthIntent::BindSelf {
                user_id: session.cloud_user_id.clone(),
            }
        }
        "invite" => {
            let Some(token) = body.invite_token else {
                return error(StatusCode::BAD_REQUEST, "identity_invite_invalid");
            };
            // Validated now so an expired or spent invite never starts a provider
            // round trip; redemption re-checks it after the provider answers.
            if state.identities.validate_invite(&token).is_err() {
                return error(StatusCode::BAD_REQUEST, "identity_invite_invalid");
            }
            OAuthIntent::RedeemInvite {
                invite_token: token,
            }
        }
        _ => return error(StatusCode::BAD_REQUEST, "identity_invalid_input"),
    };
    if matches!(&intent, OAuthIntent::ClaimOwner { .. })
        && state.identities.settings().owner_github_bound
    {
        return error(StatusCode::CONFLICT, "identity_owner_already_bound");
    }
    let Some(origin) = callback_origin(&state, &headers) else {
        return error(StatusCode::CONFLICT, "oauth_invalid_origin");
    };
    let secure_cookie = origin.starts_with("https://");
    let started = match state.oauth.start(provider, intent, &origin, secure_cookie) {
        Ok(started) => started,
        Err(failure) => return oauth_failure(failure),
    };
    let mut response = Json(json!({"redirectUrl": started.redirect_url})).into_response();
    match HeaderValue::from_str(&started.set_cookie) {
        Ok(value) => {
            response.headers_mut().insert(header::SET_COOKIE, value);
        }
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "oauth_unavailable"),
    }
    response
}

/// What one completed provider round trip authorizes.
enum OAuthOutcome {
    /// A verified identity that now holds a fresh per-identity ticket.
    Ticket(String),
    /// A credential linked to an account that was already signed in.
    Bound,
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn query_value(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then(|| percent_decode(value)).flatten()
    })
}

fn provider_kind(provider: OAuthProvider) -> CredentialKind {
    match provider {
        OAuthProvider::Github => CredentialKind::Github,
        OAuthProvider::Google => CredentialKind::Google,
    }
}

/// The provider redirect. The browser arriving here carries only the provider's
/// own bounded keys and the state cookie the start call set, so this handler never
/// trusts an identity from the URL: the pending record decides the intent and the
/// store decides whether that intent may succeed.
async fn auth_oauth_callback(
    State(state): State<WebState>,
    Path(provider): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let Some(provider) = OAuthProvider::parse(&provider) else {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let query = uri.query().unwrap_or_default();
    if query_value(query, "error").is_some() {
        // The provider refused or the user cancelled: one bounded code, never the
        // provider's free-text description.
        return oauth_redirect_error("oauth_provider_rejected");
    }
    let Some(code) = query_value(query, "code") else {
        return oauth_redirect_error("oauth_invalid_state");
    };
    let Some(pending_state) = query_value(query, "state") else {
        return oauth_redirect_error("oauth_invalid_state");
    };
    let cookie = headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok());
    let (intent, identity) = match state
        .oauth
        .complete(provider, &code, &pending_state, cookie)
        .await
    {
        Ok(done) => done,
        Err(failure) => return oauth_redirect_error(failure.code()),
    };
    // Provider I/O is complete; fence identity decision through ticket mint.
    let _transition = state.multiuser.identity_transition.read().await;
    let kind = provider_kind(identity.provider);
    let login_or_email = identity.login.clone().or_else(|| identity.email.clone());
    let outcome = match intent {
        OAuthIntent::ClaimOwner { bootstrap_code } => {
            // The Owner anchor is always a GitHub numeric id; the store enforces the
            // pin, the one-time code and uniqueness, and refuses once bound.
            if identity.provider != OAuthProvider::Github {
                return oauth_redirect_error("owner_requires_github");
            }
            let Some(login) = identity.login.as_deref() else {
                return oauth_redirect_error("oauth_invalid_profile");
            };
            state
                .identities
                .claim_owner_github(
                    &identity.subject,
                    login,
                    identity.email.as_deref(),
                    identity.avatar_url.as_deref(),
                    bootstrap_code.as_deref(),
                )
                .map(|user| OAuthOutcome::Ticket(user.id))
        }
        OAuthIntent::Login => state
            .identities
            .authenticate_oauth(kind, &identity.subject, None)
            .map(|user| OAuthOutcome::Ticket(user.id)),
        OAuthIntent::BindSelf { user_id } => {
            // The account must still be the one the start call proved and must still
            // be live: disabling it between start and callback kills the bind.
            if identity_role(&state, &user_id).is_none() {
                return oauth_redirect_error("identity_user_disabled");
            }
            state
                .identities
                .bind_oauth_credential(
                    &user_id,
                    kind,
                    &identity.subject,
                    login_or_email.as_deref(),
                    Some(identity.email_verified),
                )
                .map(|_| OAuthOutcome::Bound)
        }
        OAuthIntent::RedeemInvite { invite_token } => state
            .identities
            .redeem_invite_with_oauth(
                &invite_token,
                kind,
                &identity.subject,
                &identity.display_name,
                login_or_email.as_deref(),
                Some(identity.email_verified),
                identity.avatar_url.as_deref(),
            )
            .map(|user| OAuthOutcome::Ticket(user.id)),
    };
    match outcome {
        Ok(OAuthOutcome::Bound) => redirect("/?section=account"),
        Ok(OAuthOutcome::Ticket(user_id)) => match state.sessions.login_ticket_for_user(&user_id) {
            Ok(ticket) => redirect(&format!("/#login-ticket={ticket}")),
            Err(_) => oauth_redirect_error("session_storage_unavailable"),
        },
        Err(failure) => oauth_redirect_error(failure.code()),
    }
}

fn auth_me_user(
    identities: &IdentityStore,
    deployment: Deployment,
    session: &Session,
) -> Option<identity_store::UserRecord> {
    if let Some(user) = identities.get_user(&session.cloud_user_id) {
        return Some(user);
    }
    // Personal mode allows the local Owner to sign in with the Administrator Token
    // before claiming a GitHub/password account (matching `live_role` and `admin.rs`).
    // Never synthesize an Owner in Server mode or for non-owner sessions.
    if deployment.is_personal() && session.is_cloud_owner() {
        return Some(identity_store::UserRecord {
            id: auth::CLOUD_OWNER_ID.to_owned(),
            role: UserRole::Owner,
            status: identity_store::UserStatus::Active,
            display_name: "Owner".to_owned(),
            avatar_url: None,
            email: None,
            created_at: 0,
            updated_at: 0,
            last_login_at: None,
            last_login_ip: None,
        });
    }
    None
}

/// The caller's own account. It is read from the verified Session and nowhere else,
/// so one identity can never inspect another through this route.
async fn auth_me(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    let Some(user) = auth_me_user(&state.identities, state.deployment, &session) else {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let (github, google) = state.oauth.providers_enabled();
    let (email, verified) = state.identities.email_verification(&session.cloud_user_id);
    Json(json!({
        "user": user,
        "credentials": state.identities.list_credentials_for_user(&session.cloud_user_id),
        "emailVerification": {
            "email": email,
            "verified": verified,
            "available": auth_mail_enabled(&state),
        },
        "cloudUser": state.sessions.cloud_user(&session),
        "deviceId": session.device_id,
        "deployment": if state.deployment.is_personal() { "personal" } else { "server" },
        "providers": {"github": github, "google": google},
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SelfPassword {
    identifier: String,
    password: String,
}

/// Setting or replacing the caller's own password. The actor is the Session's own
/// identity, so this can only ever touch one account; the store still enforces the
/// policy, the length and the hash.
async fn auth_me_password(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<std::net::SocketAddr>,
    body: std::result::Result<Json<SelfPassword>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let ip = peer.ip().to_string();
    let mail_admitted = state.identities.admit_mail_ip(&ip, state.sessions.now());
    let _transition = state.multiuser.identity_transition.write().await;
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "identity_invalid_input");
    };
    let user_id = session.cloud_user_id.clone();
    match state.identities.set_password_credential(
        &user_id,
        &body.identifier,
        &body.password,
        &user_id,
    ) {
        Ok(credential) => {
            if mail_admitted {
                let _ = queue_verification(&state, &user_id);
            } else {
                let _ = mail_audit(
                    &state.identities,
                    "auth.verify_schedule",
                    Some(&user_id),
                    Some(&ip),
                    "throttled",
                );
            }
            Json(json!({"credential": credential})).into_response()
        }
        Err(failure) => identity_failure(failure),
    }
}

/// Removing one of the caller's own credentials. The store refuses the Owner's
/// GitHub anchor and any account's last credential, so this cannot lock an identity
/// out of itself.
async fn auth_me_credential_delete(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(credential_id): Path<String>,
) -> Response {
    match state
        .identities
        .unbind_credential(&session.cloud_user_id, &credential_id)
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(failure) => identity_failure(failure),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CURSOR_MAX_LEN, EVENT_LOG_CAPACITY, EventCursor, EventLog, HOST_WEB_PROTOCOL_VERSION,
        HubEvent, Method, event_id, host_web_protocol_admitted, is_settings_deep_link, json,
        last_event_id, parse_cursor,
    };
    use axum::http::{HeaderMap, HeaderValue};

    // The brand hard cut raises the Host/Web wire version, so both login entries
    // must refuse the pre-rename 5 and admit only the current one. Behaviour is
    // asserted through the same predicate the handlers call; no range or floor may
    // creep in, and a future bump must come with its own explicit expectation.
    #[test]
    fn host_web_protocol_admission_refuses_the_pre_rename_five() {
        assert_eq!(HOST_WEB_PROTOCOL_VERSION, 6);
        assert!(host_web_protocol_admitted(HOST_WEB_PROTOCOL_VERSION));
        for refused in [5, 4, 7, 0, u32::MAX] {
            assert!(
                !host_web_protocol_admitted(refused),
                "wire version {refused} must be refused at login"
            );
        }
    }

    // New HTTP seam owner: real JSON extraction, error/status mapping and shared
    // issuance/reset fence. Store owns the input matrix; no Core/service fixture.
    #[tokio::test]
    async fn mail_reset_http_consumes_once_and_fences_inflight_ticket_issuance() {
        use super::*;
        use tower::ServiceExt;
        for (origin, allowed) in [
            ("https://loom.example.test", true),
            ("http://127.0.0.1:3000", true),
            ("http://loom.example.test", false),
            ("https://user@loom.example.test", false),
            ("https://loom.example.test/path", false),
            ("https://loom.example.test#x", false),
        ] {
            assert_eq!(fixed_mail_origin(origin).is_some(), allowed);
        }
        let identities = Arc::new(IdentityStore::mail_test_store());
        let sessions = Arc::new(Sessions::new(&new_token().unwrap()).unwrap());
        let absent = std::env::temp_dir().join(format!("loom-mail-http-{}", new_token().unwrap()));
        // Reads a missing sidecar only; never creates a filesystem fixture.
        let multiuser = Arc::new(multiuser::Multiuser::open(&absent, sessions.clone()).unwrap());
        identities
            .set_password_credential(
                "owner",
                "owner@example.test",
                "correct horse battery",
                "owner",
            )
            .unwrap();
        let now = sessions.now();
        let proof = identities
            .issue_mail(
                identity_store::MailPurpose::Verify,
                "owner@example.test",
                Some("owner"),
                now,
            )
            .unwrap()
            .unwrap();
        let state = MailTokenState {
            identities: identities.clone(),
            sessions: sessions.clone(),
            multiuser: multiuser.clone(),
        };
        let app = Router::new()
            .route("/reset", post(auth_password_reset))
            .route("/verify", post(auth_email_verify))
            .layer(Extension(axum::extract::ConnectInfo(
                "127.0.0.1:1234".parse::<std::net::SocketAddr>().unwrap(),
            )))
            .with_state(state);
        let request = |path: &str, body: Value| {
            axum::http::Request::builder()
                .method("POST")
                .uri(path)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(body.to_string()))
                .unwrap()
        };
        let response = app
            .clone()
            .oneshot(request("/verify", json!({"token":proof.token})))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let reset = identities
            .issue_mail(
                identity_store::MailPurpose::Reset,
                "owner@example.test",
                None,
                now,
            )
            .unwrap()
            .unwrap();
        let invalid = app
            .clone()
            .oneshot(request(
                "/reset",
                json!({"token":"invalid","password":"replacement password phrase"}),
            ))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(invalid.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["error"]["code"],
            "identity_link_invalid"
        );
        let short = app
            .clone()
            .oneshot(request(
                "/reset",
                json!({"token":reset.token,"password":"short"}),
            ))
            .await
            .unwrap();
        assert_eq!(short.status(), StatusCode::BAD_REQUEST);
        // Mimic the production read-fenced authorize->await->issue path. Poll
        // the actual reset handler until blocked on WRITE, then finish issuance.
        // This is deterministic polling, not sleep/thread scheduling evidence.
        let read = multiuser.identity_transition.read().await;
        let ticket = sessions.login_ticket_for_user("owner").unwrap();
        let grant = sessions.authorize_ticket(&ticket).unwrap();
        let reset_request = app.clone().oneshot(request(
            "/reset",
            json!({"token":reset.token,"password":"replacement password phrase"}),
        ));
        tokio::pin!(reset_request);
        let waker = std::task::Waker::noop();
        let mut context = std::task::Context::from_waker(waker);
        assert!(std::future::Future::poll(reset_request.as_mut(), &mut context).is_pending());
        let (bearer, issued) = sessions.issue_ticket(grant, new_token().unwrap()).unwrap();
        drop(read);
        let response = reset_request.await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"status":"reset"})
        );
        assert!(sessions.authenticate(&bearer).is_none());
        assert!(*issued.revoked.borrow());
        assert!(
            identities
                .authenticate_password("owner@example.test", "correct horse battery", None)
                .is_err()
        );
        assert!(
            identities
                .authenticate_password("owner@example.test", "replacement password phrase", None)
                .is_ok()
        );
        let replay = app
            .oneshot(request(
                "/reset",
                json!({"token":reset.token,"password":"replacement password phrase"}),
            ))
            .await
            .unwrap();
        assert_eq!(replay.status(), StatusCode::BAD_REQUEST);
    }

    /// The desktop client's node list is one handler, not two projections:
    /// `/computer/nodes` is mounted inside the Session-scoped group and runs the
    /// same `nodes::list` as `/nodes`, so the shape can never drift.
    #[test]
    fn computer_nodes_list_is_the_same_handler_as_nodes() {
        let source = include_str!("lib.rs");
        let member = source
            .split("let authenticated: Router<WebState> = Router::new()")
            .nth(1)
            .expect("authenticated group")
            .split("let cloud: Router<WebState>")
            .next()
            .expect("authenticated group end");
        assert!(
            member.contains(r#".route("/computer/nodes", get(nodes::list))"#),
            "the client's node list is the tenant-scoped nodes handler"
        );
        assert!(
            member.contains(r#".route("/nodes", get(nodes::list))"#),
            "/nodes keeps the same handler"
        );
    }

    #[test]
    fn marketplace_and_server_lookup_never_reach_a_member_core() {
        for method in [
            "marketplace.catalog.list",
            "marketplace.skill.install",
            "marketplace.mcp.install",
            "mcp.servers.get",
        ] {
            let params = json!({"isOwner":true});
            let request: super::OperationRequest =
                serde_json::from_value(json!({"operation":method,"params":params})).unwrap();
            let operation = request.operation;
            assert_eq!(operation.method(), method);
            assert!(super::operation_owner_denial(operation, super::UserRole::Owner).is_none());
            let denied = super::operation_owner_denial(operation, super::UserRole::Member).unwrap();
            assert_eq!(denied.status(), axum::http::StatusCode::NOT_FOUND);
            assert!(!super::member_operation_allowed(method, &params));
            assert!(!super::tenant_core_operation_allowed(method, &params));
        }
    }

    #[test]
    fn clearing_muse_history_requires_a_live_owner_before_core_dispatch() {
        use super::UserRole::{Member, Owner};
        use axum::http::StatusCode;

        let wire = "memory.muse.clear_log";
        let params = json!({"expectedLatestChangeId": "change-1"});
        let parsed: super::BrowserRequest =
            serde_json::from_value(json!({"operation": wire, "params": params})).unwrap();
        let super::BrowserRequest::Muse(request) = parsed else {
            panic!("clear history must go through Owner admission")
        };
        assert_eq!(request.params, params);
        assert_eq!(
            super::owner_muse_method(&request.operation, Some(Owner), true).unwrap(),
            wire
        );
        for (role, owner_session) in [
            (Some(Member), false),
            (Some(Member), true),
            (Some(Owner), false),
            (None, true),
        ] {
            assert_eq!(
                super::owner_muse_method(&request.operation, role, owner_session),
                Err((StatusCode::FORBIDDEN, "owner_only"))
            );
        }
        assert_eq!(
            super::owner_muse_method("unknown", Some(Owner), true),
            Err((StatusCode::BAD_REQUEST, "operation_not_admitted"))
        );
        assert!(!super::member_operation_allowed(wire, &params));
        assert!(!super::tenant_core_operation_allowed(wire, &params));
    }

    #[tokio::test]
    async fn only_clear_history_conflicts_project_a_fixed_web_error() {
        let conflict = json!({
            "kind": "infrastructure_failure",
            "code": "CORE_REQUEST_FAILED",
            "message": "memory_log_changed",
            "retryable": false,
            "details": {"private": "never return this"}
        });
        for (method, failure, status, code) in [
            (
                "memory.muse.clear_log",
                conflict.clone(),
                axum::http::StatusCode::CONFLICT,
                "memory_log_changed",
            ),
            (
                "memory.muse.undo",
                conflict.clone(),
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "owner_request_rejected",
            ),
            (
                "memory.muse.clear_log",
                json!({"code":"CORE_REQUEST_FAILED","message":"memory_log_changed: private"}),
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "owner_request_rejected",
            ),
            (
                "memory.muse.clear_log",
                json!({"code":"CORE_REQUEST_FAILED","message":"memory_log_clear_failed"}),
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "owner_request_rejected",
            ),
            (
                "memory.muse.clear_log",
                json!({"code":"other","message":"memory_log_changed"}),
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "owner_request_rejected",
            ),
        ] {
            let response = super::owner_muse_failure(method, &failure);
            assert_eq!(response.status(), status);
            let body = axum::body::to_bytes(response.into_body(), 1024)
                .await
                .unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                json!({"error":{"code":code}})
            );
        }
    }

    #[test]
    fn capability_catalog_edits_are_owner_only_before_core_dispatch() {
        use super::operations::Operation::*;
        for op in [
            SkillCreate,
            SkillUpdateContent,
            MemberCapabilityListGlobal,
            MemberCapabilityDeleteItem,
        ] {
            assert!(super::operation_owner_denial(op, super::UserRole::Owner).is_none());
            assert_eq!(
                super::operation_owner_denial(op, super::UserRole::Member)
                    .unwrap()
                    .status(),
                404
            );
        }
    }

    #[tokio::test]
    async fn tenant_parity_mcp_probe_is_owner_only_before_core_dispatch() {
        let method = "mcp.servers.probe";
        let params = json!({"serverId":"s","expectedConfigDigest":"d"});
        let request: super::OperationRequest =
            serde_json::from_value(json!({"operation":method,"params":params})).unwrap();
        let operation = request.operation;
        assert_eq!(operation.method(), method);
        assert!(super::operation_owner_denial(operation, super::UserRole::Owner).is_none());
        let denial = super::operation_owner_denial(operation, super::UserRole::Member).unwrap();
        assert_eq!(denial.status(), axum::http::StatusCode::NOT_FOUND);
        let body = axum::body::to_bytes(denial.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            json!({"error":{"code":"resource_not_found"}})
        );
        assert!(!super::member_operation_allowed(method, &request.params));
        assert!(!super::tenant_core_operation_allowed(
            method,
            &request.params
        ));

        let facts = json!({"status":"auth_required","classification":"bearer",
            "httpStatus":401,"strategy":"discover","latencyMs":12});
        let mut future_fields = facts.clone();
        future_fields["headers"] = json!({"Authorization":"not a wire field"});
        future_fields["body"] = json!("private");
        assert_eq!(operation.project(future_fields), facts);
    }

    #[tokio::test]
    async fn member_host_routes_keep_the_not_found_owner_gate() {
        let source = include_str!("lib.rs");
        let host_routes = source
            .split("let host_global = Router::new()")
            .nth(1)
            .unwrap()
            .split("let auth_public:")
            .next()
            .unwrap();
        for route in [
            "/native-discovery",
            "/computer/agents/grant",
            "/updates",
            "/computer/status",
            "/computer/input",
            "/avatars",
        ] {
            assert!(
                host_routes.contains(format!("\"{route}\"").as_str()),
                "{route} must stay Owner-only"
            );
        }
        assert!(host_routes.contains("require_owner"));
        let admin_routes = source
            .split("let admin: Router<WebState>")
            .nth(1)
            .unwrap()
            .split("let authenticated:")
            .next()
            .unwrap();
        assert!(admin_routes.contains("require_owner"));
        let denial = super::owner_route_denial(Some(super::UserRole::Member)).unwrap();
        assert_eq!(denial.status(), axum::http::StatusCode::NOT_FOUND);
        let bytes = axum::body::to_bytes(denial.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["error"]["code"],
            "resource_not_found"
        );
        assert!(super::owner_route_denial(Some(super::UserRole::Owner)).is_none());
    }

    /// The node-scoped agent routes are Member-reachable and tenant-owned; the Host's own
    /// `/computer/agents/*` entries stay behind `require_owner`, and the private tenant pipe
    /// admits exactly the seven member-Core operations the node grant needs — never on the
    /// browser `/api/v1/request` path.
    #[test]
    fn node_scoped_agent_routes_are_tenant_owned_while_host_agents_stay_owner_only() {
        let source = include_str!("lib.rs");
        let host_routes = source
            .split("let host_global = Router::new()")
            .nth(1)
            .unwrap()
            .split("let auth_public:")
            .next()
            .unwrap();
        for route in [
            "/computer/agents/grant",
            "/computer/agents/list",
            "/computer/agents/revoke",
            "/computer/agents/mode",
            "/computer/agents/mode/status",
        ] {
            assert!(
                host_routes.contains(format!("\"{route}\"").as_str()),
                "{route} stays Owner-only"
            );
        }
        assert!(host_routes.contains("require_owner"));
        for route in [
            "/computer/nodes/{node_id}/agents/grant",
            "/computer/nodes/{node_id}/agents/list",
            "/computer/nodes/{node_id}/agents/revoke",
            "/computer/nodes/{node_id}/agents/mode",
            "/computer/nodes/{node_id}/agents/mode/status",
        ] {
            assert!(
                !host_routes.contains(format!("\"{route}\"").as_str()),
                "{route} is tenant-scoped, not Owner-gated"
            );
        }
        let member_routes = source
            .split("let authenticated: Router<WebState> = Router::new()")
            .nth(1)
            .unwrap()
            .split("let cloud: Router<WebState>")
            .next()
            .unwrap();
        for (route, handler) in [
            ("/computer/nodes/{node_id}/agents/grant", "node_grant"),
            ("/computer/nodes/{node_id}/agents/list", "node_list"),
            ("/computer/nodes/{node_id}/agents/revoke", "node_revoke"),
            ("/computer/nodes/{node_id}/agents/mode", "node_set_mode"),
            (
                "/computer/nodes/{node_id}/agents/mode/status",
                "node_mode_status",
            ),
        ] {
            assert!(
                member_routes.contains(format!("\"{route}\"").as_str()),
                "{route} is mounted with Session tenant scoping"
            );
            assert!(
                member_routes.contains(format!("computer_agent::{handler}").as_str()),
                "{route} runs the tenant handler"
            );
        }
        // The private tenant pipe admits the member-Core MCP operations the member's own node
        // grant needs, and nothing on the browser request path does.
        for (method, params) in [
            ("mcp.config.get", json!({})),
            (
                "mcp.servers.reveal",
                json!({"expectedConfigDigest":"d","serverId":"s"}),
            ),
            (
                "mcp.servers.create",
                json!({"expectedConfigDigest":"d","definitionJson":"{}"}),
            ),
            (
                "mcp.servers.setMembers",
                json!({"expectedConfigDigest":"d","serverId":"s","agentIds":["a"],"acknowledgeHighRisk":false}),
            ),
            (
                "mcp.servers.setEnabled",
                json!({"expectedConfigDigest":"d","serverId":"s","enabled":true}),
            ),
            (
                "mcp.servers.delete",
                json!({"expectedConfigDigest":"d","serverId":"s"}),
            ),
            ("members.executionTarget.get", json!({"memberId":"a"})),
        ] {
            assert!(
                super::tenant_core_operation_allowed(method, &params),
                "{method} is admitted on the private tenant pipe"
            );
            assert!(
                !super::member_operation_allowed(method, &params),
                "{method} must stay closed to browser /request"
            );
        }
        // No parameter can name another tenant or the Owner, so the pipe cannot be steered.
        for params in [
            json!({"tenantId":"boba","definitionJson":"{}"}),
            json!({"owner":"owner","serverId":"s"}),
            json!({"memberId":"agent","serverId":"s"}),
        ] {
            assert!(
                !super::tenant_core_operation_allowed("mcp.servers.create", &params),
                "{params} must not select a tenant"
            );
        }
        assert!(!super::tenant_core_operation_allowed(
            "members.executionTarget.get",
            &json!({"memberId":7})
        ));
        assert!(!super::tenant_core_operation_allowed(
            "mcp.servers.create",
            &json!(null)
        ));
    }

    #[test]
    fn member_send_keeps_execution_and_workspace_restrictions() {
        let mut params = json!({"commandId":"fixture", "threadId":"fixture",
            "content":{"version":2,"segments":[{"kind":"text","text":"hello"}]},
            "sourceAttachments":[],"quotes":[],"execution":null});
        assert!(super::member_operation_allowed(
            "camp.messages.send",
            &params
        ));
        params["sourceAttachments"] = json!([{"sourcePath":"/etc/passwd"}]);
        assert!(!super::member_operation_allowed(
            "camp.messages.send",
            &params
        ));
        params["sourceAttachments"] = json!([{"id":uuid::Uuid::new_v4().to_string(),
            "sourcePath":"/tenant/core/uploads/attempt/source", "displayName":"own.txt",
            "kind":"file", "mediaType":null,"observedByteSize":8}]);
        assert!(super::member_operation_allowed(
            "camp.messages.send",
            &params
        ));
        params["content"]["segments"] = json!([]);
        assert!(super::member_operation_allowed(
            "camp.messages.send",
            &params
        ));
        params["execution"] = json!({"nodeId":"host"});
        assert!(!super::member_operation_allowed(
            "camp.messages.send",
            &params
        ));
        assert!(!super::member_operation_allowed(
            "camps.create",
            &json!({"workspace":"/host"})
        ));
        assert!(!super::member_operation_allowed("nodes.list", &json!({})));
        let assignment = json!({"commandId":"assign-1","command":{
            "memoryId":"memory-1","expectedVersion":1,"companionAgentId":"agent-1"
        }});
        assert!(super::member_operation_allowed(
            "memory.assign",
            &assignment
        ));
        assert!(super::tenant_core_operation_allowed(
            "memory.assign",
            &assignment
        ));
        assert!(!super::member_operation_allowed(
            "memory.assignAll",
            &assignment
        ));
        for internal in [
            "host.upload.bind",
            "host.upload.reconcile",
            "host.upload.pastedTextRoot",
            "host.upload.removePastedText",
            "host.upload.discardPastedText",
            "host.upload.restore",
            "host.attachment.resolve",
        ] {
            assert!(
                !super::member_operation_allowed(internal, &json!({})),
                "{internal} must remain closed to browser /request"
            );
            assert!(
                super::tenant_core_operation_allowed(internal, &json!({})),
                "{internal} must be admitted on private tenant-core pipe"
            );
        }
        assert!(super::tenant_core_operation_allowed(
            "host.editor.resolve",
            &json!(null)
        ));
        assert!(!super::member_operation_allowed(
            "host.editor.resolve",
            &json!(null)
        ));
        assert!(!super::tenant_core_operation_allowed(
            "host.editor.resolve",
            &json!({})
        ));
        assert!(!super::tenant_core_operation_allowed(
            "host.editor.resolve",
            &json!({"clientId":"a".repeat(64),"proof":"b".repeat(64)})
        ));
        assert!(!super::member_operation_allowed(
            "host.editor.resolve",
            &json!({"clientId":"a".repeat(64),"proof":"b".repeat(64)})
        ));
        assert!(!super::tenant_core_operation_allowed(
            "nodes.list",
            &json!({})
        ));
    }

    /// The epoch of the process under test. Cursors from any other value belong
    /// to another process epoch, which is every restart.
    const EPOCH: &str = "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0";
    const PREVIOUS_EPOCH: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

    fn cursor(epoch: &str, seq: u64) -> EventCursor {
        EventCursor {
            epoch: epoch.to_string(),
            seq,
        }
    }

    fn get(query: &str) -> bool {
        is_settings_deep_link(&Method::GET, "/", query)
    }

    /// Ids are assigned once, in order, and every live subscriber sees the same
    /// number for the same Core change.
    #[tokio::test]
    async fn fastloop_frames_are_live_only_visible_and_never_move_the_cursor() {
        use futures_util::StreamExt;

        let events = EventLog::new(EPOCH);
        let other = EventLog::new("other-tenant");
        let mut foreign = other.fastloop.subscribe();
        let mut live = events.subscribe();
        let (_keep, evicted) = tokio::sync::oneshot::channel();
        let response = super::event_stream_response(
            futures_util::stream::pending(),
            evicted,
            events.fastloop.subscribe(),
            |thread| thread == "mine",
        );
        let mut body = response.into_body().into_data_stream();
        events.record(json!({"method":"first"}));
        for (thread, delta) in [("hidden", "private"), ("mine", "你"), ("mine", "好")] {
            events.record(json!({"method":"muse.fastloop.delta",
                "params":{"threadId":thread,"kind":"text","delta":delta}}));
        }
        events.record(json!({"method":"muse.fastloop.delta","params":{}}));
        events.record(json!({"method":"second"}));
        for expected in ["你", "好"] {
            let bytes = tokio::time::timeout(std::time::Duration::from_secs(2), body.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let frame = std::str::from_utf8(&bytes).unwrap();
            assert!(frame.contains("event: fastloop") && frame.contains(expected));
            assert!(!frame.contains("id:") && !frame.contains("private"));
        }
        assert!(foreign.try_recv().is_err());
        for expected in [1, 2] {
            assert!(
                matches!(live.try_recv(), Ok(HubEvent::Invalidate { seq, .. }) if seq == expected)
            );
        }
        assert!(live.try_recv().is_err());
        let replay = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!replay.resync);
        assert_eq!(replay.watermark, 2);
        assert_eq!(replay.frames, vec![(2, json!({"method":"second"}))]);
    }

    #[test]
    fn event_log_assigns_one_monotonic_id_per_change() {
        let events = EventLog::new(EPOCH);
        let mut live = events.subscribe();
        events.record(json!({"method": "first"}));
        events.record(json!({"method": "second"}));
        let mut ids = Vec::new();
        for expected in 1..=2u64 {
            match live.try_recv() {
                Ok(HubEvent::Invalidate { seq, change }) => {
                    assert_eq!(seq, expected);
                    ids.push(seq);
                    assert_eq!(
                        change["method"],
                        if expected == 1 { "first" } else { "second" }
                    );
                }
                _ => panic!("expected an invalidation {expected}"),
            }
        }
        assert_eq!(ids, vec![1, 2]);
    }

    /// A reconnect continues from its last delivered id: no snapshot marker and
    /// no frame it has already seen.
    #[test]
    fn event_log_replays_only_frames_after_the_last_delivered_id() {
        let events = EventLog::new(EPOCH);
        for method in ["a", "b", "c"] {
            events.record(json!({"method": method}));
        }
        let replay = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!replay.resync);
        assert_eq!(replay.watermark, 3);
        let seqs: Vec<u64> = replay.frames.iter().map(|(seq, _)| *seq).collect();
        assert_eq!(seqs, vec![2, 3]);
        assert_eq!(replay.frames[1].1["method"], "c");
    }

    #[test]
    fn a6_f17_3() {
        let events = EventLog::new(EPOCH);
        for method in ["a", "b", "z1"] {
            events.record(json!({"method": method}));
        }
        let replay = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!replay.resync);
        assert_eq!(replay.watermark, 3);
        let seqs: Vec<u64> = replay.frames.iter().map(|(seq, _)| *seq).collect();
        assert_eq!(seqs, vec![2, 3]);
        assert_eq!(replay.frames[1].1["method"], "z1");
    }

    #[test]
    fn a6_f17_1() {
        let events = EventLog::new(EPOCH);
        for method in ["a", "b", "done"] {
            events.record(json!({"method": method}));
        }
        let replay = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!replay.resync);
        assert_eq!(replay.watermark, 3);
        let seqs: Vec<u64> = replay.frames.iter().map(|(seq, _)| *seq).collect();
        assert_eq!(seqs, vec![2, 3]);
        assert_eq!(replay.frames[1].1["method"], "done");
    }

    #[test]
    fn a6_f17_0() {
        let events = EventLog::new(EPOCH);
        for method in ["a", "b", "d"] {
            events.record(json!({"method": method}));
        }
        let replay = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!replay.resync);
        assert_eq!(replay.watermark, 3);
        let seqs: Vec<u64> = replay.frames.iter().map(|(seq, _)| *seq).collect();
        assert_eq!(seqs, vec![2, 3]);
        assert_eq!(replay.frames[1].1["method"], "d");
    }

    #[test]
    fn a6_f17_2() {
        let events = EventLog::new(EPOCH);
        for method in ["a", "b", "尾部"] {
            events.record(json!({"method": method}));
        }
        let replay = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!replay.resync);
        assert_eq!(replay.watermark, 3);
        let seqs: Vec<u64> = replay.frames.iter().map(|(seq, _)| *seq).collect();
        assert_eq!(seqs, vec![2, 3]);
        assert_eq!(replay.frames[1].1["method"], "尾部");
    }

    /// An up-to-date cursor resumes with nothing to replay and, crucially, no
    /// resynchronize. A cursor at 0 is the ring origin, which no client sends.
    #[test]
    fn event_log_latest_or_zero_cursor_resynchronizes_never() {
        let events = EventLog::new(EPOCH);
        events.record(json!({"method": "a"}));
        events.record(json!({"method": "b"}));
        let latest = events.replay(Some(&cursor(EPOCH, 2)));
        assert!(!latest.resync);
        assert!(latest.frames.is_empty());
        assert_eq!(latest.watermark, 2);
        let origin = events.replay(Some(&cursor(EPOCH, 0)));
        assert!(!origin.resync);
        assert_eq!(origin.frames.len(), 2);
    }

    /// A restart assigns a new epoch, so a cursor from before it must take a
    /// snapshot even once the new sequence has caught up with, or passed, the
    /// old cursor's sequence. This is the regression the bare-number cursor had:
    /// it resumed across a restart as soon as the sequences lined up.
    #[test]
    fn event_log_foreign_epoch_resynchronizes_even_when_the_sequence_catches_up() {
        let events = EventLog::new(EPOCH);
        for method in ["a", "b", "c"] {
            events.record(json!({"method": method}));
        }
        for seq in [0, 1, 2, 3, 4, 1_000] {
            let replay = events.replay(Some(&cursor(PREVIOUS_EPOCH, seq)));
            assert!(
                replay.resync,
                "a cursor from another epoch must resynchronize at seq {seq}"
            );
            assert!(replay.frames.is_empty());
            assert_eq!(replay.watermark, 3);
        }
        // Control: the same sequence in this epoch resumes from where it left off.
        let resumed = events.replay(Some(&cursor(EPOCH, 2)));
        assert!(!resumed.resync);
        assert_eq!(resumed.frames.len(), 1);
        assert_eq!(resumed.frames[0].0, 3);
    }

    /// No header (a first load or an old client) still asks for a snapshot, as
    /// does a this-epoch cursor ahead of the log.
    #[test]
    fn event_log_without_or_ahead_of_the_log_resynchronizes() {
        let events = EventLog::new(EPOCH);
        events.record(json!({"method": "a"}));
        let absent = events.replay(None);
        assert!(absent.resync);
        assert!(absent.frames.is_empty());
        assert_eq!(absent.watermark, 1);
        let ahead = events.replay(Some(&cursor(EPOCH, 1_000)));
        assert!(
            ahead.resync,
            "an id this process never handed out is another epoch"
        );
        assert!(ahead.frames.is_empty());
        assert_eq!(ahead.watermark, 1);
    }

    /// Dropping the oldest frames ends continuity: the ring can no longer serve
    /// every later id, so a cursor at or below the dropped one resynchronizes.
    #[test]
    fn event_log_ring_eviction_resynchronizes_across_the_gap() {
        let events = EventLog::new(EPOCH);
        for index in 0..=EVENT_LOG_CAPACITY as u64 {
            events.record(json!({"index": index}));
        }
        let dropped = events.replay(Some(&cursor(EPOCH, 0)));
        assert!(dropped.resync, "the first frame has been evicted");
        assert!(dropped.frames.is_empty());
        let boundary = events.replay(Some(&cursor(EPOCH, 1)));
        assert!(!boundary.resync, "the dropped id itself is not needed");
        assert_eq!(boundary.frames.len(), EVENT_LOG_CAPACITY);
        assert_eq!(boundary.frames[0].0, 2);
        assert_eq!(boundary.watermark, EVENT_LOG_CAPACITY as u64 + 1);
    }

    /// A hub lag loses changes that were never given an id, so even a client at
    /// the newest id must snapshot; later frames resume normally again.
    #[test]
    fn event_log_hub_lag_resynchronizes_even_at_the_latest_id() {
        let events = EventLog::new(EPOCH);
        let mut live = events.subscribe();
        events.record(json!({"method": "a"}));
        assert!(matches!(
            live.try_recv(),
            Ok(HubEvent::Invalidate { seq: 1, .. })
        ));
        events.lag();
        assert!(matches!(live.try_recv(), Ok(HubEvent::Resync)));
        assert!(events.replay(Some(&cursor(EPOCH, 1))).resync);
        events.record(json!({"method": "b"}));
        let resumed = events.replay(Some(&cursor(EPOCH, 2)));
        assert!(!resumed.resync);
        assert!(resumed.frames.is_empty());
    }

    /// The reconnect cursor is `<epoch>:<seq>`. A bare decimal carries no epoch,
    /// so it cannot be resumed safely: an old client degrades to a full snapshot.
    #[test]
    fn last_event_id_header_needs_an_epoch_qualified_bounded_cursor() {
        let mut headers = HeaderMap::new();
        assert_eq!(last_event_id(&headers), None);
        let wide_epoch = "e".repeat(CURSOR_MAX_LEN);
        let cases: Vec<(String, Option<EventCursor>)> = vec![
            (format!("{EPOCH}:42"), Some(cursor(EPOCH, 42))),
            (format!("{EPOCH}:1"), Some(cursor(EPOCH, 1))),
            ("  abc:7  ".into(), Some(cursor("abc", 7))),
            (":7".into(), None),
            (format!("{EPOCH}:0"), Some(cursor(EPOCH, 0))),
            (
                format!("{EPOCH}:{}", u64::MAX),
                Some(cursor(EPOCH, u64::MAX)),
            ),
            // A legacy client sends the sequence alone: no epoch, no resume.
            ("42".to_string(), None),
            (" 7 ".to_string(), None),
            ("0".to_string(), None),
            (u64::MAX.to_string(), None),
            (String::new(), None),
            (" ".into(), None),
            (format!("{EPOCH}:"), None),
            ("-1".into(), None),
            (format!("{EPOCH}:-1"), None),
            (format!("{EPOCH}:0x10"), None),
            (format!("{EPOCH}:1e3"), None),
            (format!("{EPOCH}:1 2"), None),
            (format!("{EPOCH}:99999999999999999999999"), None),
            (format!("{}:1", "e".repeat(CURSOR_MAX_LEN + 1)), None),
            (format!("{wide_epoch}:1"), None),
        ];
        for (value, expected) in cases {
            headers.insert(
                "last-event-id",
                HeaderValue::from_str(&value).expect("header"),
            );
            assert_eq!(last_event_id(&headers), expected, "{value:?}");
        }
    }

    /// The emitted event id and the accepted reconnect cursor are the same
    /// `<epoch>:<seq>` format, so what a client echoes back is always usable.
    #[test]
    fn event_id_round_trips_through_the_cursor_parser() {
        let id = event_id(EPOCH, 9);
        assert_eq!(id, format!("{EPOCH}:9"));
        assert_eq!(parse_cursor(&id), Some(cursor(EPOCH, 9)));
        assert_eq!(
            parse_cursor(&event_id(PREVIOUS_EPOCH, 1)),
            Some(cursor(PREVIOUS_EPOCH, 1))
        );
    }

    #[test]
    fn settings_deep_link_admits_one_bounded_section_key() {
        for query in [
            "section=account",
            "section=preferences",
            "section=notifications",
            "section=shortcuts",
            "section=memory",
            "section=diagnostics",
            "section=about",
            "section=workspace",
            "section=runtime",
            "section=connections",
            "section=devices",
            // No name is not an unknown name: the page resolves it to its default.
            "section=",
        ] {
            assert!(get(query), "{query}");
        }
        // An unknown identifier is still a well-formed link; the page falls back.
        assert!(get("section=zzz"));
        assert!(is_settings_deep_link(&Method::HEAD, "/", "section=about"));
    }

    #[test]
    fn settings_deep_link_refuses_everything_else() {
        for query in [
            "",
            "section",
            "sections=account",
            "api=v1",
            "access_token=abc",
            "administratorToken=abc",
            "section=account&token=secret",
            "token=secret&section=account",
            "section=account&section=devices",
            "section=account=1",
            "section=%2F",
            "section=a%26b",
            "section=account%20",
            "section=account+1",
            "section=a.b",
            "section=../etc",
            "section=account/../x",
            "section=account#frag",
            "section=账户",
            "section=0123456789012345678901234567890123",
            "Section=account",
            "section=account ",
        ] {
            assert!(!get(query), "{query}");
        }
        // Only the entry document carries the link: not another path, not another method.
        assert!(!is_settings_deep_link(
            &Method::POST,
            "/",
            "section=account"
        ));
        assert!(!is_settings_deep_link(&Method::GET, "", "section=account"));
        assert!(!is_settings_deep_link(
            &Method::GET,
            "/preview.html",
            "section=account"
        ));
        assert!(!is_settings_deep_link(
            &Method::GET,
            "/api/v1/capabilities",
            "section=account"
        ));
        assert!(!is_settings_deep_link(
            &Method::GET,
            "/assets/index.js",
            "section=account"
        ));
    }

    #[test]
    fn pdfjs_worker_query_admits_only_bounded_version_on_worker_script() {
        assert!(super::is_pdfjs_worker_query(
            &Method::GET,
            "/pdfjs/pdf.worker.min.mjs",
            "v=6.4.299"
        ));
        assert!(super::is_pdfjs_worker_query(
            &Method::HEAD,
            "/pdfjs/pdf.worker.min.mjs",
            "v=6.4.299-rc.1"
        ));
        assert!(!super::is_pdfjs_worker_query(
            &Method::POST,
            "/pdfjs/pdf.worker.min.mjs",
            "v=6.4.299"
        ));
        assert!(!super::is_pdfjs_worker_query(
            &Method::GET,
            "/pdfjs/pdf.worker.min.mjs",
            "v="
        ));
        assert!(!super::is_pdfjs_worker_query(
            &Method::GET,
            "/pdfjs/pdf.worker.min.mjs",
            "v=6.4.299&token=abc"
        ));
        assert!(!super::is_pdfjs_worker_query(
            &Method::GET,
            "/assets/index.js",
            "v=6.4.299"
        ));
    }

    // One identifier's window: the tenth failure throttles it, the eleventh
    // arrival after the window expires is admitted again, and another identifier
    // is never affected by it.
    #[test]
    fn password_failures_throttle_one_identifier_and_expire_with_the_window() {
        use super::{PASSWORD_FAILURE_WINDOW, PASSWORD_FAILURES_PER_SUBJECT, PasswordFailures};
        use std::time::{Duration, Instant};
        let failures = PasswordFailures::default();
        let start = Instant::now();
        let at = |seconds: u64| start + Duration::from_secs(seconds);
        for attempt in 0..PASSWORD_FAILURES_PER_SUBJECT {
            let now = at(attempt as u64);
            assert!(!failures.limited_at("alice", now), "attempt {attempt}");
            failures.record_at("alice", now);
        }
        assert!(
            failures.limited_at("alice", at(PASSWORD_FAILURES_PER_SUBJECT as u64)),
            "the window is spent"
        );
        // Another identifier is untouched, and the spent one recovers once every
        // attempt has left the window: no lockout outlives the window.
        assert!(!failures.limited_at("bob", at(30)));
        let expired = PASSWORD_FAILURE_WINDOW + Duration::from_secs(60);
        assert!(!failures.limited_at("alice", start + expired));
        // Counting keeps the queue at the cap instead of growing without bound.
        for second in 0..(PASSWORD_FAILURES_PER_SUBJECT as u64 * 3) {
            failures.record_at("alice", start + expired + Duration::from_secs(second));
        }
        assert_eq!(
            failures
                .lock()
                .by_subject
                .get("alice")
                .map(|attempts| attempts.len()),
            Some(PASSWORD_FAILURES_PER_SUBJECT)
        );
    }

    // The ledger is bounded even while the identifiers are attacker-chosen, and a
    // success clears only its own subject.
    #[test]
    fn password_failures_stay_bounded_and_clear_only_their_own_subject() {
        use super::{PASSWORD_FAILURE_SUBJECTS, PasswordFailures};
        use std::time::Instant;
        let failures = PasswordFailures::default();
        let now = Instant::now();
        for index in 0..(PASSWORD_FAILURE_SUBJECTS + 64) {
            failures.record_at(&format!("subject-{index}"), now);
        }
        let kept = failures.lock().by_subject.len();
        assert_eq!(kept, PASSWORD_FAILURE_SUBJECTS, "the key cap holds");
        let newest = format!("subject-{}", PASSWORD_FAILURE_SUBJECTS + 63);
        assert!(failures.lock().by_subject.contains_key(&newest));
        failures.clear(&newest);
        assert!(!failures.lock().by_subject.contains_key(&newest));
    }

    // Known and unknown identifiers are keyed, throttled and cleared by the same
    // rule, so the ledger cannot encode whether an account exists.
    #[test]
    fn password_failure_subjects_are_identity_blind() {
        use super::{PASSWORD_FAILURE_INVALID_SUBJECT, password_failure_subject};
        assert_eq!(
            password_failure_subject("  Guest@Example.COM "),
            "guest@example.com"
        );
        // Anything that is not a valid identifier shares one bucket, and that
        // bucket can never equal a normalized identifier: normalize only yields
        // `a-z 0-9 . _ - + @`.
        for malformed in ["", "   ", "a b", "guest@@example.com", "guést"] {
            assert_eq!(
                password_failure_subject(malformed),
                PASSWORD_FAILURE_INVALID_SUBJECT
            );
        }
        assert!(!password_failure_subject("owner").is_empty());
        assert_ne!(
            password_failure_subject("owner"),
            PASSWORD_FAILURE_INVALID_SUBJECT
        );
    }

    #[test]
    fn auth_me_user_synthesizes_unclaimed_owner_only_in_personal_mode() {
        let dir = std::env::temp_dir().join(format!(
            "loom-auth-me-personal-{}",
            super::new_token().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let (identities, _) = super::IdentityStore::open(&dir, false, None, None).unwrap();
        let admin_token = super::new_token().unwrap();
        let sessions = super::Sessions::new(&admin_token).unwrap();
        let (_, owner_session) = sessions.login(&admin_token).unwrap();
        assert!(identities.get_user(&owner_session.cloud_user_id).is_none());

        let personal =
            super::auth_me_user(&identities, super::Deployment::Personal, &owner_session)
                .expect("personal mode owner session must resolve via /auth/me");
        assert_eq!(personal.id, super::auth::CLOUD_OWNER_ID);
        assert_eq!(personal.role, super::UserRole::Owner);
        assert_eq!(personal.status, super::identity_store::UserStatus::Active);

        assert!(
            super::auth_me_user(&identities, super::Deployment::Server, &owner_session).is_none(),
            "server mode must never synthesize an unclaimed owner"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
