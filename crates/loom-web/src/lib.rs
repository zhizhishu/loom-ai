// LOOM-1130 债单：以下存量风格 lint 在本 crate 定点压制，增量清理见 docs/development/testing.md。
#![allow(clippy::collapsible_if)]
#![allow(clippy::io_other_error)]

mod auth;
mod identity_store;
mod password;
mod channels;
mod computer;
mod computer_agent;
mod native_discovery;
mod nodes;
pub use channels::{ChannelFuture, ChannelHost, ChannelReply, ChannelRequest};
mod avatars;
mod downloads;
mod multiuser;
mod network;
mod operations;
mod resources;
mod updates;
mod uploads;
mod workspaces;
pub use updates::{UpdateFuture, UpdateHost, UpdateRequest};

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
use loom_core::application::CoreService;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::VecDeque, convert::Infallible, net::SocketAddr, path::PathBuf, sync::Arc,
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{Semaphore, broadcast, oneshot},
    task::JoinHandle,
};

pub const HOST_WEB_PROTOCOL_VERSION: u32 = 5;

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
        Arc::new(Self {
            epoch: epoch.into(),
            state: Default::default(),
            live,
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
    fn record(&self, change: Value) {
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
struct WebState {
    agents: Arc<computer_agent::AgentGrants>,
    computer: Arc<computer::Computer>,
    /// Per-node computer ports. Empty until a paired node advertises the
    /// transport; the local `computer` above stays the default device.
    node_computers: Arc<computer::NodeComputers>,
    native_discovery: Arc<native_discovery::NativeDiscovery>,
    core: CoreService,
    channels: Option<Arc<dyn ChannelHost>>,
    updates: Option<Arc<dyn UpdateHost>>,
    sessions: Arc<Sessions>,
    network: Arc<network::Network>,
    assets: PathBuf,
    cached_assets: Arc<std::collections::HashMap<String, String>>,
    epoch: String,
    requests: Arc<Semaphore>,
    uploads: Arc<Semaphore>,
    upload_attempts: Arc<uploads::Attempts>,
    files: Arc<resources::Handles>,
    downloads: Arc<downloads::Downloads>,
    nodes: Arc<nodes::Hub>,
    multiuser: Arc<multiuser::Multiuser>,
    events: Arc<EventLog>,
}

/// Owns only a network listener and its credentials. Stopping or dropping it
/// never stops, replaces, or creates a Core runner.
pub struct WebServer {
    network: Arc<network::Network>,
    sessions: Arc<Sessions>,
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
        let state = WebState {
            agents: computer_agent::AgentGrants::with_core(data_dir, address.port(), core.clone()),
            computer: Arc::new(computer::Computer::from_env()),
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
            events: EventLog::new(epoch),
        };
        // The hub must be running before the listener admits any `/events`, so a
        // stream never starts from an id no one is assigning.
        start_event_hub(&state.core, state.events.clone());
        sessions.enable();
        let app = routes(state);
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
        Ok(
            json!({"ticket":self.sessions.login_ticket()?,"expiresInSeconds":LOGIN_TICKET_LIFETIME.as_secs()}),
        )
    }
    pub async fn shutdown(mut self) {
        self.sessions.suspend();
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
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
        self.sessions.suspend();
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.task.abort();
    }
}

fn routes(state: WebState) -> Router {
    // Host-global capability: the Host's own machine (its screen, input and the
    // nodes paired to it), Host paths, and the Host's global settings (MCP/skill
    // discovery, channel bridge, release channel, workspace browsing, Host file
    // reads). The multi-user sidecar proves which camps and agents a member owns
    // and never a node, a Host path or a Host setting, so these routes admit the
    // Owner alone while more than one identity exists. A single-identity Host is
    // unaffected.
    let host_global = Router::new()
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
        .route(
            "/computer/agents/approvals/list",
            post(computer_agent::approvals_list),
        )
        .route(
            "/computer/agents/approvals/decide",
            post(computer_agent::approvals_decide),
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
        // Per-node ports. Same bodies and the same admission code as the local
        // routes above; only the device behind them is remote. A node id is
        // resolved against the authenticated node registry, never a URL.
        .route("/computer/nodes/{node_id}", post(computer::node_status))
        .route(
            "/computer/nodes/{node_id}/preview",
            post(computer::node_preview),
        )
        .route("/computer/nodes/{node_id}/view", post(computer::node_view))
        .route(
            "/computer/nodes/{node_id}/frame",
            post(computer::node_frame),
        )
        .route(
            "/computer/nodes/{node_id}/control",
            post(computer::node_control),
        )
        .route(
            "/computer/nodes/{node_id}/control/heartbeat",
            post(computer::node_heartbeat),
        )
        .route(
            "/computer/nodes/{node_id}/control/release",
            post(computer::node_release),
        )
        .route(
            "/computer/nodes/{node_id}/input",
            post(computer::node_input),
        )
        .route(
            "/computer/nodes/{node_id}/view/stop",
            post(computer::node_stop),
        )
        // The node registry itself: pairing mints a code that is this machine's
        // admission ticket to remote execution, and every other route here
        // reaches a paired node's filesystem or process. No node has a
        // per-identity owner row, so a member never reaches any of them.
        .route("/nodes", get(nodes::list))
        .route("/nodes/pair", post(nodes::pair))
        .route("/nodes/exec", post(nodes::exec))
        .route("/nodes/tasks/exec", post(nodes::task_exec))
        .route("/nodes/workspaces", post(nodes::prepare_workspace))
        .route("/nodes/workspaces/files", post(nodes::workspace_files))
        .route("/nodes/runs/{run_id}/output/{from}", get(nodes::output))
        .route("/nodes/{node_id}/revoke", post(nodes::revoke))
        .route(
            "/uploads",
            post(uploads::upload).layer(DefaultBodyLimit::max(uploads::MAX_BYTES + 16384)),
        )
        .route("/uploads/reconcile", post(uploads::reconcile))
        .route(
            "/avatars",
            post(avatars::avatar).layer(DefaultBodyLimit::max(24 * 1024 * 1024)),
        )
        .route("/downloads", post(downloads::prepare))
        .route("/attachments", post(resources::attachment))
        .route("/workspaces", post(workspaces::browse))
        .route("/files", post(resources::files))
        .route("/files/bytes", post(resources::binary))
        .route("/channels", post(channels::request))
        .route("/updates", post(updates::request))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_owner));
    let api = Router::new()
        .route("/capabilities", get(capabilities))
        .route("/request", post(request))
        .route("/events", get(events))
        .route("/logout", post(logout))
        .route("/session", post(resume_session))
        .route("/session/renew", post(renew_session))
        .route("/devices", get(login_devices))
        .route("/devices/{device_id}/revoke", post(revoke_login_device))
        // Boundary multi-user simulation. The roster and one camp's cloud
        // membership are readable by every identity; creating or deleting an
        // identity and changing a camp's membership are the Owner's alone, and
        // no handler reads an owner/role/scope from the caller.
        .route("/cloud/users", get(cloud_users).post(cloud_create_user))
        .route("/cloud/users/{user_id}", delete(cloud_delete_user))
        .route("/cloud/camp-members/{camp_id}", get(cloud_camp_members))
        .route("/cloud/camp-members", post(cloud_add_camp_member))
        .route(
            "/cloud/camp-members/{camp_id}/{user_id}",
            delete(cloud_remove_camp_member),
        )
        .merge(host_global)
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate));
    Router::new()
        .nest("/api/v1", api)
        .route("/api/v1/computer-agent/rpc", post(computer_agent::rpc))
        .route("/api/v1/nodes/connect", get(nodes::connect))
        .route("/api/v1/nodes/shim", post(nodes::shim))
        .route("/api/v1/downloads/{token}", get(downloads::file))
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
        .route("/assets/{*path}", get(asset))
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
    let checked_origin = if preview_asset && origin.is_some_and(|v| v == "null") {
        None
    } else {
        origin.and_then(|v| v.to_str().ok())
    };
    let mut response = if !state.network.allows(host, checked_origin)
        || origin.is_some_and(|value| value.to_str().is_err())
    {
        error(StatusCode::FORBIDDEN, "origin_not_allowed")
    } else if req.uri().query().is_some() && !preview_asset && !settings_link {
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
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; manifest-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"));
    if preview_asset && response.status().is_success() {
        // Preserve the existing resource response policy, including direct navigation.
        response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
            "sandbox allow-scripts; default-src 'none'; script-src http: https: data: 'unsafe-inline' 'unsafe-eval'; style-src http: https: 'unsafe-inline'; img-src http: https: data: blob:; font-src http: https: data:; connect-src http: https: ws: wss:; frame-src http: https: data:; frame-ancestors 'self'; object-src 'none'; base-uri http: https:; form-action 'none'"));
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
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    response
}

/// The one query the Web entry accepts: `/` with `GET`/`HEAD` and exactly one `section`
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

async fn authenticate(State(state): State<WebState>, mut req: Request, next: Next) -> Response {
    let token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let Some(session) = token.and_then(|token| state.sessions.authenticate(token)) else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    // A deleted cloud identity loses its Session even before the registry has
    // revoked it: the boundary never serves an identity it cannot name.
    if state
        .sessions
        .find_cloud_user(&session.cloud_user_id)
        .is_none()
    {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    req.extensions_mut().insert(session);
    next.run(req).await
}

/// Host-global routes: the Host's own machine, its filesystem and its global
/// settings are one shared capability with no per-identity ownership record, so
/// a member is refused here before the handler — and therefore before any node,
/// disk or Core call — runs. The check follows the live identity count, so a
/// single-identity Host keeps its original behavior.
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
    if !session.is_cloud_owner() {
        // The same small denial every other boundary refusal uses.
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    next.run(req).await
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
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_login");
    };
    if body.protocol_version != HOST_WEB_PROTOCOL_VERSION {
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
        state,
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
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_login");
    };
    if body.protocol_version != HOST_WEB_PROTOCOL_VERSION {
        return error(StatusCode::CONFLICT, "protocol_incompatible");
    }
    let grant = match state.sessions.authorize_ticket(&body.ticket) {
        Ok(grant) => grant,
        Err(failure) => return ticket_failure(failure),
    };
    finish_login(
        state,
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
    let identity = match state
        .core
        .request("host.editor.resolve", json!(editor))
        .await
    {
        Ok(reply) if reply.error.is_none() => reply.result.unwrap_or(Value::Null),
        _ => return error(StatusCode::UNAUTHORIZED, "editor_resume_denied"),
    };
    let Some(client_id) = identity["clientId"].as_str() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "editor_unavailable");
    };
    let ticket = matches!(grant, LoginGrant::Ticket(_));
    let result = match grant {
        LoginGrant::Password(login) => state.sessions.issue_cloud_with_device(
            login.generation,
            client_id.to_owned(),
            &login.user,
            device,
        ),
        LoginGrant::Ticket(grant) => {
            state
                .sessions
                .issue_ticket_with_device(grant, client_id.to_owned(), device)
        }
    };
    match result {
        Ok((token, session)) => {
            let mut response = state.sessions.timing(&session);
            response.as_object_mut().expect("session timing").extend(json!({"protocolVersion":HOST_WEB_PROTOCOL_VERSION,"token":token,"clientId":session.client_id,"cloudUser":state.sessions.cloud_user(&session),"deviceId":session.device_id,"editorProof":identity["proof"],"ownerId":identity["ownerId"],"epoch":state.epoch,"fileTransfers":downloads::capabilities(&state),"channels":if state.channels.is_some() { "desktop" } else { "unsupported" }}).as_object().expect("session response").clone());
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
/// The registry's one durable write deletes the account, reserves its id,
/// revokes the devices it owned and drops its Sessions; this boundary then drops
/// every grant the sidecar still holds for it, so a camp it owned becomes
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
    let removed = match state.sessions.delete_cloud_member(&session, &user_id) {
        Ok(removed) => removed,
        Err(failure) => return cloud_member_failure(failure),
    };
    // The identity is gone, so no sidecar record may keep naming it. A failed
    // cleanup is reported, never swallowed: nothing it leaves behind widens
    // access, but the Owner is told the boundary store needs attention.
    if state.multiuser.forget_user(&removed.user_id).is_err() {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "multiuser_store_unavailable",
        );
    }
    Json(json!({
        "ok": true,
        "userId": removed.user_id,
        "revokedAt": removed.revoked_at,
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

async fn capabilities(State(state): State<WebState>) -> Json<Value> {
    Json(
        json!({"protocolVersion":HOST_WEB_PROTOCOL_VERSION,"epoch":state.epoch,"read":true,"composer":true,"uploads":true,"approval":true,"nativeFilePicker":false,"desktopWindow":false,"releaseQualified":false,"fileTransfers":downloads::capabilities(&state),"channels":if state.channels.is_some() { "desktop" } else { "unsupported" }}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OperationRequest {
    operation: operations::Operation,
    #[serde(default)]
    params: Value,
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

async fn request(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: std::result::Result<Json<OperationRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let _transition = state.multiuser.identity_transition.read().await;
    let Ok(Json(mut body)) = body else {
        return error(StatusCode::BAD_REQUEST, "operation_not_admitted");
    };
    let Ok(_permit) = state.requests.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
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
            // operations that must know it consult it (`push.config.generateVapid`).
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

/// The snapshot marker. It carries no event id: it tells the client to take a
/// new authorized snapshot instead of continuing a sequence.
fn resync_frame(state: &WebState) -> Event {
    Event::default()
        .event("resync")
        .data(json!({"epoch":state.epoch,"revision":0}).to_string())
}

/// The one place an invalidation payload is built, shared by replayed and live
/// frames so they are indistinguishable. `revision` is the process-wide id, not
/// a per-connection counter, and the multi-user boundary is applied to both.
fn invalidation_payload(
    state: &WebState,
    session: &Session,
    change: &Value,
    revision: u64,
) -> Value {
    let mut payload = json!({"epoch":state.epoch,"revision":revision});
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
    // Multi-user boundary: drop message invalidations for camps this user cannot
    // see; the thread id never leaks.
    if state.multiuser.enabled() {
        if let Some(messages) = payload.get_mut("messages").and_then(Value::as_array_mut) {
            messages.retain(|message| {
                message["threadId"].as_str().is_some_and(|thread_id| {
                    state
                        .multiuser
                        .camp_visible(&session.cloud_user_id, thread_id)
                })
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

async fn events(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    headers: HeaderMap,
) -> Response {
    let Ok(permit) = session.streams.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "subscription_capacity");
    };
    // Subscribe before snapshotting. Everything the snapshot already accounts
    // for is dropped by the watermark; everything later arrives on `live`.
    let mut live = state.events.subscribe();
    let cursor = last_event_id(&headers);
    let replay = state.events.replay(cursor.as_ref());
    let mut revoked = session.revoked.subscribe();
    let mut expiry = session.expires_at.subscribe();
    let stream = async_stream::stream! {
        let _permit = permit;
        let mut watermark = replay.watermark;
        // Invalidation stream, not a replay of raw internal Core events. A stream
        // that cannot continue from the client's id starts with an authorized
        // snapshot before showing live.
        if replay.resync {
            yield Ok::<_, Infallible>(resync_frame(&state));
        }
        for (seq, change) in replay.frames {
            let payload = invalidation_payload(&state, &session, &change, seq);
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
                            let payload = invalidation_payload(&state, &session, &change, seq);
                            yield Ok::<_, Infallible>(Event::default().id(event_id(&state.epoch, seq)).event("invalidate").data(payload.to_string()));
                            // Bound browser refresh work during Runtime output bursts.
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                        // The hub and this stream publish the same contract: a
                        // dropped invalidation always ends in a snapshot.
                        Ok(HubEvent::Resync) => {
                            yield Ok::<_, Infallible>(resync_frame(&state));
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            yield Ok::<_, Infallible>(resync_frame(&state));
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };
    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
        .into_response()
}

async fn index(State(state): State<WebState>) -> Response {
    static_file(&state, "index.html").await
}
async fn preview_shell(State(state): State<WebState>) -> Response {
    static_file(&state, "preview.html").await
}
async fn asset(State(state): State<WebState>, Path(path): Path<String>) -> Response {
    static_file(&state, &format!("assets/{path}")).await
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
                    "__ROVAI_HOST_KIND__",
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

#[cfg(test)]
mod tests {
    use super::{
        CURSOR_MAX_LEN, EVENT_LOG_CAPACITY, EventCursor, EventLog, HubEvent, Method, event_id,
        is_settings_deep_link, json, last_event_id, parse_cursor,
    };
    use axum::http::{HeaderMap, HeaderValue};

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
}
