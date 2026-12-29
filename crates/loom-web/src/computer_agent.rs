//! Agent computer use: a browser-granted, TTL-bounded bridge onto the ONE computer
//! provider.
//!
//! Nothing here captures a screen or injects input. Every capture and every synthetic
//! event runs through [`computer::Computer`] with a *trusted admission closure*
//! (`frame_admitted`/`input_admitted`), so the browser session, the grant expiry and the
//! grant revocation are rechecked at the last possible instant — while the physical
//! gate is held, immediately before the OS call and immediately before capture bytes
//! are returned. A tool request that waited behind the gate can therefore never execute
//! after the owner logged out, the grant expired, or the user revoked it.
//!
//! Ownership boundaries:
//! * The grant token lives only in a private `0600`/DACL file and in this process. The
//!   browser, the MCP definition, argv and every log stay free of it.
//! * Each grant has its own in-memory [`Sessions`] registry, so its token is invalid on
//!   every general Core route.
//! * The Core MCP configuration is wired by digest: the browser must pass the digest it
//!   showed the user, every write uses the digest the previous step reported, and an
//!   unexpected value fails the grant closed without a retry.
//! * A created-but-not-yet-assigned server id is remembered immediately, so a later
//!   failure can clean up the exact server. An ambiguous create is reported as unknown
//!   and never replayed.
//!
//! Authority identity and the finite tool map are ported from Mikka
//! (`lib/computer/local-authority.ts` and `packages/daemon/src/computer/driver.mjs`
//! at `d59c85cb`):
//! * Identity is [`Authority`], derived once from reviewed Host state — the browser
//!   session that consented, the member the reviewed MCP server is assigned to, its
//!   runtime, the one local device, the granted scope and the reviewed configuration
//!   revision. A request body can never supply any of it (`GrantBody` denies unknown
//!   fields), and every tool call re-reads the live Core state instead of trusting the
//!   stored stamp. That re-read includes the member itself, so the grant stops serving as
//!   soon as the reviewed member is removed, moved off this Host, or switched to another
//!   runtime — including `pi` before its explicit opt-in.
//! * The tool surface is the same closed five Mikka's driver exposes, mapped one to one:
//!   `get_desktop_state`→[`Tool::Screenshot`], `click`→[`Tool::MouseClick`],
//!   `type_text`→[`Tool::Text`], `press_key`→[`Tool::Key`], `scroll`→[`Tool::Wheel`].
//!   Mikka's recording-only tools (`capture_screenshot`, `start_screen_recording`,
//!   `stop_screen_recording`, `mark_recording_step`) and its `step` description have no
//!   LOOM counterpart and are deliberately not exposed.
//! * Captures and synthetic input keep **independent** authorization: [`Scope::View`]
//!   authorizes a frame and nothing else, [`Scope::Control`] additionally authorizes the
//!   four input tools. Mikka's single workspace policy (`permission: "allow"`, no
//!   per-step review) is *not* copied: every grant here is per-grant, consented, TTL
//!   bounded and revocable, and a tool call is re-authorized while the physical gate is
//!   held.
//! * Runtimes are the Pi toolchain family only ([`runtime_supported`]). `pi` stays closed
//!   until the instance opts in through `LOOM_COMPUTER_AGENT_PI_MCP=1`;
//!   `claude-code-cli` is refused by product policy and the Claude runtime opt-in
//!   (`LOOM_CLAUDE_RUNTIME_ENABLED`) never opens a desktop grant.

use crate::auth::{Session, Sessions};
use crate::computer::{
    self, Computer, ControlBody, EventBody, EventKind, FrameBody, InputBody, ReleaseBody,
    ShareStamp, StopBody, ViewBody, WireButton, WireKey, tenant_local_allowed, tenant_of,
};
use crate::nodes::{NodeShareProof, ShareScope};
use crate::{WebState, error};
use axum::{
    Extension, Json,
    extract::{Path as RoutePath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::Engine as _;
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex, MutexGuard, TryLockError,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::task::spawn_blocking;

/// Most grants a Host holds at once, across every browser session.
pub(crate) const MAX_GRANTS: usize = 64;
/// Hard ceiling for one grant: "valid for up to N minutes until revoke or logout".
pub(crate) const MAX_GRANT_MS: u64 = 300_000;
const DEFAULT_GRANT_MS: u64 = 300_000;
/// Single-use tool request ids per grant. At the bound the grant refuses new requests;
/// nothing is evicted, so no id can be replayed.
pub(crate) const MAX_RECEIPTS: usize = 512;
const MAX_REQUEST_ID: usize = 64;
const MAX_TOKEN_HEADER: usize = 128;
const RPC_DEADLINE: Duration = Duration::from_secs(310);
const RETIRE_DEADLINE: Duration = Duration::from_secs(12);
const CORE_DEADLINE: Duration = Duration::from_secs(20);
/// What the transport deadline keeps in reserve, so a request that is still waiting for the
/// grant gate is answered with `computer_agent_endpoint_busy` instead of being cut off by
/// `RPC_DEADLINE` and reported as an unaccounted OS outcome.
///
/// This is **not** an approval window. Mikka keeps a pending computer review visible until
/// its own expiry and the run lease end (`LEAST(v."expiresAt", r."leaseExpiresAt")`,
/// `lib/computer/store.ts`), and LOOM's queued tool request follows that rule through
/// [`visible`]/[`visible_until`]; the gate only stops waiting when the request stops being
/// visible. The value below is the transport's own bound, not a deadline of the
/// authorization.
const GATE_TRANSPORT_MARGIN: Duration = Duration::from_secs(2);
const TOOL_CONTROL_TTL_SECONDS: u32 = 30;
const MAX_APPROVALS: usize = 20;
const APPROVAL_TTL_MS: u64 = 300_000;
const TOKEN_PREFIX: &str = "grant-";
const RPC_PATH: &str = "/api/v1/computer-agent/rpc";

/// The only adapter kinds this bridge will wire. These are the *wire* values of
/// `loom_core::agent_profile::AdapterKind`, which is `#[serde(rename_all = "kebab-case")]`
/// (`agent_profile.rs:35-37`): `CodexCli`, `DeepseekHarness`, `Pi`.
/// `pi` stays closed until the instance opts in through [`PI_COMPUTER_MCP_ENV`].
/// `claude-code-cli` is absent on purpose: it is refused by product policy, not only
/// gated, so the reported allowlist can never offer a Claude computer grant.
const RUNTIMES: [&str; 3] = ["codex-cli", "deepseek-harness", "pi"];
/// Tool names are a closed set. No generic HTTP, shell, file or URL tool exists.
///
/// The same five tools Mikka's driver exposes, in LOOM's wire spelling:
/// `get_desktop_state`→`screenshot`, `click`→`mouse_click`, `press_key`→`key`,
/// `type_text`→`text`, `scroll`→`wheel`.
const TOOLS: [&str; 5] = ["screenshot", "mouse_click", "key", "text", "wheel"];

/// The existing explicit-enable path for the Pi toolchain. Only `1` (surrounding
/// whitespace tolerated) counts, the same shape `runtime_platform_admission` uses for the
/// Claude switch, so a stray value can never widen the surface.
pub(crate) const PI_COMPUTER_MCP_ENV: &str = "LOOM_COMPUTER_AGENT_PI_MCP";

fn wall_clock() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Mikka's pending-review deadline: `LEAST(v."expiresAt", r."leaseExpiresAt")`
/// (`lib/computer/store.ts`, `state()` — it selects exactly that expression as
/// `"visibleUntil"`).
///
/// LOOM has no `local_computer_reviews` row and no `agent_runs."leaseExpiresAt"`: the
/// pending computer authorization *is* the grant, `v."expiresAt"` is [`Grant::expires_at`]
/// and `r."leaseExpiresAt"` is the deadline of the session lease the grant is bound to (the
/// private session every view, capture and input is authorized against). The earlier of the
/// two wins, exactly as upstream's `LEAST`.
pub(crate) fn visible_until(expires_at: u64, lease_expires_at: u64) -> u64 {
    expires_at.min(lease_expires_at)
}

/// The other half of the upstream predicate: a review is shown only while it is not decided
/// (`v.decision IS NULL`) and not stopped (`r."stopRequestedAt" IS NULL`) and its `LEAST`
/// deadline has not passed. In LOOM a decided authorization is `revoked` and a stopped one is
/// `closed`, so both are checked by the [`Grant`] caller and this predicate is the deadline.
pub(crate) fn visible(now: u64, visible_until: u64) -> bool {
    now < visible_until
}

/// How long one queued tool request may wait for the grant gate, derived from the transport
/// deadline alone (see [`GATE_TRANSPORT_MARGIN`]).
fn gate_budget() -> Duration {
    RPC_DEADLINE.saturating_sub(GATE_TRANSPORT_MARGIN)
}

fn http_status(code: &'static str) -> StatusCode {
    match code {
        "session_required"
        | "computer_agent_grant_unknown"
        | "computer_agent_grant_expired"
        | "computer_agent_grant_revoked"
        | "computer_agent_owner_session_required" => StatusCode::UNAUTHORIZED,
        "computer_agent_consent_required"
        | "computer_agent_scope_denied"
        | "computer_agent_share_denied"
        | "computer_agent_origin_denied"
        | "computer_agent_runtime_unsupported"
        | "computer_agent_tenant_local_denied"
        | "computer_agent_tenant_mismatch"
        | "computer_agent_target_unsupported" => StatusCode::FORBIDDEN,
        "computer_agent_grant_unknown_for_owner"
        | "computer_agent_assistant_unknown"
        | "computer_agent_approval_unknown"
        // The node registry's one refusal for a node this tenant does not own, a node this
        // Host never paired and an id of the wrong shape. A wrong guess is never an
        // existence oracle, so all three answer `404`.
        | "node_not_found" => StatusCode::NOT_FOUND,
        "computer_agent_invalid_request" | "computer_agent_assistant_removed" => {
            StatusCode::BAD_REQUEST
        }
        "computer_agent_control_held"
        | "computer_agent_device_mismatch"
        | "computer_agent_device_unavailable"
        | "computer_agent_view_unavailable"
        | "computer_agent_request_replayed"
        | "computer_agent_grant_conflict"
        | "computer_agent_digest_mismatch"
        | "computer_agent_human_control"
        | "computer_agent_approval_denied"
        | "computer_agent_approval_expired"
        | "computer_agent_approval_decided" => StatusCode::CONFLICT,
        "computer_agent_limit" | "computer_agent_request_capacity" => StatusCode::TOO_MANY_REQUESTS,
        "computer_agent_mcp_unavailable"
        | "computer_agent_capture_failed"
        | "computer_agent_input_unknown"
        | "computer_agent_cleanup_unconfirmed" => StatusCode::BAD_GATEWAY,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

fn reject(code: &'static str) -> Response {
    error(http_status(code), code)
}

/// The legacy Owner entries of this bridge. A Member holds a real session but is never the
/// Owner, so every old entry refuses it before reading a grant, a card or a node.
fn owner_only(session: &Session) -> Result<(), &'static str> {
    if session.is_cloud_owner() {
        Ok(())
    } else {
        Err("computer_agent_owner_session_required")
    }
}

/// The explicit tenant a tenant entry was called with must be exactly the one its verified
/// session holds.
///
/// The tenant entries take an `Option<&str>` so a route can name the tenant it serves, but
/// that value is never trusted on its own: an in-process caller cannot mint a grant, or
/// resolve a device, for a tenant its session does not hold.
fn tenant_checked(session: &Session, tenant_id: Option<&str>) -> Result<(), &'static str> {
    if tenant_of(session) == tenant_id {
        Ok(())
    } else {
        Err("computer_agent_tenant_mismatch")
    }
}

fn rpc_error(request_id: &str, code: &'static str) -> Response {
    // The same envelope for transport and tool errors. No Core detail is echoed.
    (
        http_status(code),
        Json(json!({"ok": false, "requestId": request_id, "error": {"code": code}})),
    )
        .into_response()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Scope {
    View,
    Control,
}

impl Scope {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "view" => Some(Self::View),
            "control" => Some(Self::Control),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::View => "view",
            Self::Control => "control",
        }
    }

    /// Independent authorization. A view grant authorizes a capture and nothing else; the
    /// control scope is the only one that can reach a synthetic input.
    fn allows(self, required: Scope) -> bool {
        match required {
            Self::View => matches!(self, Self::View | Self::Control),
            Self::Control => self == Self::Control,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tool {
    Screenshot,
    MouseClick,
    Key,
    Text,
    Wheel,
}

impl Tool {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "screenshot" => Some(Self::Screenshot),
            "mouse_click" => Some(Self::MouseClick),
            "key" => Some(Self::Key),
            "text" => Some(Self::Text),
            "wheel" => Some(Self::Wheel),
            _ => None,
        }
    }

    /// The narrowest scope that can use this tool. A capture needs the view scope and
    /// nothing more; every synthetic input needs the control scope.
    fn required_scope(self) -> Scope {
        match self {
            Self::Screenshot => Scope::View,
            Self::MouseClick | Self::Key | Self::Text | Self::Wheel => Scope::Control,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Screenshot => "screenshot",
            Self::MouseClick => "mouse_click",
            Self::Key => "key",
            Self::Text => "text",
            Self::Wheel => "wheel",
        }
    }
}

/// The authority a computer grant carries, derived once from reviewed Host state.
///
/// Ported from Mikka's `localComputerAuthority` (`lib/computer/local-authority.ts`):
/// authority is read from persisted ownership, never from a task, a model field or the
/// tool call. Mikka carries `{botId, ownerId, workspaceId, permission, policyVersion}`;
/// LOOM keeps two independent permissions instead of one `allow` and uses the reviewed
/// Core MCP configuration digest as the policy version.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Authority {
    /// The browser session that consented (`ownerId`).
    owner_id: String,
    /// The member the reviewed MCP server is assigned to (`botId`).
    bot_id: String,
    /// The member's own runtime wire value. Reported and recorded, so the definition a
    /// grant minted can be told apart from one minted for another runtime.
    runtime: String,
    /// The one local device this grant covers (`workspaceId`/`deviceId`).
    device_id: String,
    /// What the user allowed: captures only, or captures plus synthetic input.
    permission: Scope,
    /// The reviewed Core configuration revision (`policyVersion`). A newer revision never
    /// silently inherits an older grant.
    policy_version: String,
}

impl Authority {
    /// The single authorization decision for one tool call.
    fn authorizes(&self, tool: Tool) -> Result<(), &'static str> {
        if self.permission.allows(tool.required_scope()) {
            Ok(())
        } else {
            Err("computer_agent_scope_denied")
        }
    }
}

/// Runtime kinds accepted by [`runtime_supported`], read from the member's own runtime
/// configuration (never inferred from a model name).
fn runtime_supported(adapter: &str) -> bool {
    runtime_supported_with(
        adapter,
        pi_mcp_opt_in(std::env::var(PI_COMPUTER_MCP_ENV).ok().as_deref()),
    )
}

/// Pure form of the Pi opt-in, so a test can assert both sides without mutating this
/// process's environment (which parallel tests would observe).
fn pi_mcp_opt_in(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("1")
}

/// The accepted runtimes, with the Pi opt-in passed in.
///
/// `claude-code-cli` is refused unconditionally. LOOM disabled the Claude runtime by
/// product policy (`loom_core::runtime_platform_admission::CLAUDE_RUNTIME_ENABLED_ENV`),
/// and that switch only re-enables channel-endpoint Claude runs for manual testing. It is
/// deliberately not accepted here: a desktop grant must never be a way around it, so this
/// function takes no Claude opt-in at all.
fn runtime_supported_with(adapter: &str, pi_opt_in: bool) -> bool {
    match adapter {
        "pi" => pi_opt_in,
        "codex-cli" | "deepseek-harness" => true,
        _ => false,
    }
}

/// What the Host must know about the chosen assistant before it may receive a grant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AssistantInfo {
    pub adapter: String,
    pub removed: bool,
    /// True only when the member's own execution target is this local Host.
    pub target_local: bool,
}

fn assistant_admissible(info: &AssistantInfo) -> Result<(), &'static str> {
    assistant_admissible_with(
        info,
        pi_mcp_opt_in(std::env::var(PI_COMPUTER_MCP_ENV).ok().as_deref()),
    )
}

/// Admission with the Pi opt-in passed in, so a test can assert both sides without
/// mutating this process's environment.
fn assistant_admissible_with(info: &AssistantInfo, pi_opt_in: bool) -> Result<(), &'static str> {
    if info.removed {
        return Err("computer_agent_assistant_removed");
    }
    if !runtime_supported_with(&info.adapter, pi_opt_in) {
        return Err("computer_agent_runtime_unsupported");
    }
    if !info.target_local {
        // A remote target would run the bridge on another machine and point its loopback
        // endpoint back at this Host; that route does not exist, so refuse.
        return Err("computer_agent_target_unsupported");
    }
    Ok(())
}

/// Is the grant still backed by the member it was minted for?
///
/// Mikka reads the current authority from persisted ownership before every driver
/// invocation (`lib/computer/local-authority.ts`); nothing in a run or a tool call may
/// stand in for that read. LOOM therefore re-reads the member on every call and requires
/// the same decision the grant was minted under: still admitted, and still the exact
/// runtime recorded in the authority. A member switched to another runtime — in
/// particular to `pi` while the instance has not opted in through
/// [`PI_COMPUTER_MCP_ENV`] — is refused with the live admission code, so a grant created
/// before the switch can never outlive it.
fn authority_holds(recorded: &Authority, current: &AssistantInfo) -> Result<(), &'static str> {
    authority_holds_with(
        recorded,
        current,
        pi_mcp_opt_in(std::env::var(PI_COMPUTER_MCP_ENV).ok().as_deref()),
    )
}

/// The same decision with the Pi opt-in passed in, so the switch to `pi` can be asserted
/// from both sides without touching this process's environment.
fn authority_holds_with(
    recorded: &Authority,
    current: &AssistantInfo,
    pi_opt_in: bool,
) -> Result<(), &'static str> {
    assistant_admissible_with(current, pi_opt_in)?;
    if current.adapter != recorded.runtime {
        // The identity moved: this grant's definition, scope and consent were reviewed for
        // the old runtime, so it is not this grant any more — even when the new runtime is
        // admitted (for example `deepseek-harness`), and even when Pi has opted in.
        return Err("computer_agent_runtime_unsupported");
    }
    Ok(())
}

/// The live member gate `rpc` runs before anything else touches Core or the device.
///
/// The read itself may fail (`computer_agent_assistant_unknown` and friends); that is a
/// fail-closed refusal, not proof the grant is gone, so the caller distinguishes it from an
/// actual [`authority_holds`] refusal before deciding to retire the grant.
async fn admit_live_authority(mcp: &dyn McpOps, grant: &Grant) -> Result<(), &'static str> {
    let current = mcp
        .assistant(grant.owner_id().to_owned(), grant.authority.bot_id.clone())
        .await?;
    authority_holds(&grant.authority, &current)
}

/// Host-owned configuration. Both paths are absolute and come from the Host process
/// environment; the origin is this exact server's loopback authority.
#[derive(Clone, Debug)]
pub(crate) struct Config {
    python: PathBuf,
    bridge: PathBuf,
    origin: String,
    root: PathBuf,
    data_dir: PathBuf,
}

impl Config {
    fn from_env(data_dir: &Path, port: u16) -> Option<Self> {
        let python = PathBuf::from(
            std::env::var_os("LOOM_COMPUTER_AGENT_PYTHON")
                .or_else(|| std::env::var_os("LOOM_COMPUTER_AGENT_NODE"))?,
        );
        let bridge = PathBuf::from(std::env::var_os("LOOM_COMPUTER_AGENT_BRIDGE")?);
        if !python.is_absolute() || !python.is_file() || !bridge.is_absolute() || !bridge.is_file()
        {
            return None;
        }
        let origin = match std::env::var("LOOM_COMPUTER_AGENT_ORIGIN") {
            Ok(origin) => loopback_origin(&origin, port)?,
            Err(_) => format!("http://127.0.0.1:{port}"),
        };
        Some(Self {
            python,
            bridge,
            origin,
            root: data_dir.join("computer-grants"),
            data_dir: data_dir.to_owned(),
        })
    }
}

/// A trusted agent origin must be a literal `http://` loopback URL on this exact port.
///
/// An `https://` value is **refused**, never rewritten to `http://`: this Host serves plain
/// HTTP on the bound port, so an https origin would either be a downgrade the client did
/// not ask for or a different listener. It is also not authentication in either case — the
/// `0600` token file is the only real boundary, and `Origin` is supplementary.
fn loopback_origin(origin: &str, port: u16) -> Option<String> {
    let rest = origin.strip_prefix("http://")?;
    if rest.contains(['/', '?', '#', '@', '\\']) {
        return None;
    }
    let (host, raw_port) = rest.rsplit_once(':')?;
    if raw_port.parse::<u16>().ok()? != port {
        return None;
    }
    match host {
        "127.0.0.1" => Some(format!("http://127.0.0.1:{port}")),
        "localhost" => Some(format!("http://localhost:{port}")),
        "[::1]" => Some(format!("http://[::1]:{port}")),
        _ => None,
    }
}

fn authority(origin: &str) -> Option<&str> {
    origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GrantBody {
    pub consent: bool,
    pub assistant_id: String,
    pub scope: String,
    pub device_id: String,
    /// The paired node that owns `device_id`. Absent means the local screen. The page names
    /// it explicitly so a device id can never be resolved by guessing which node happens to
    /// report it.
    #[serde(default)]
    pub node_id: Option<String>,
    /// The screen of that device this grant covers. Absent means the physical screen, which
    /// is what every existing client asked for; `virtual` names the node's virtual screen and
    /// is forwarded as named, never replaced by the physical one. The local Host has no
    /// virtual screen, so a local grant that names it is refused instead of being treated as
    /// the local desktop.
    #[serde(default)]
    pub surface: Option<loom_protocol::computer::ComputerSurfaceV1>,
    /// The digest the UI showed the user before this click. Required: the Host never
    /// silently adopts a newer configuration than the one that was reviewed.
    pub expected_config_digest: String,
    #[serde(default)]
    pub ttl_seconds: u32,
}

impl GrantBody {
    /// The screen this grant targets: the caller's explicit choice, or the physical screen
    /// every existing client already asked for by omission. Resolved once here so nothing
    /// downstream can re-decide it from a later request.
    pub(crate) fn surface(&self) -> loom_protocol::computer::ComputerSurfaceV1 {
        self.surface
            .unwrap_or(loom_protocol::computer::ComputerSurfaceV1::Physical)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RevokeBody {
    pub grant_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModeBody {
    pub assistant_id: String,
    pub mode: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModeStatusBody {
    pub assistant_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ApprovalListBody {
    #[serde(default)]
    pub assistant_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ApprovalDecisionBody {
    pub approval_id: String,
    pub decision: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub digest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RpcBody {
    pub request_id: String,
    pub tool: String,
    /// The configuration the user reviewed. A tool may never run against a different
    /// one, and the bridge forwards it on every call.
    pub expected_config_digest: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClickArgs {
    x: i32,
    y: i32,
    button: String,
    step: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WheelArgs {
    x: i32,
    y: i32,
    delta: i32,
    step: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyArgs {
    key: String,
    step: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TextArgs {
    text: String,
    step: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

/// Browser-facing grant metadata. The token, the private session and the token file are
/// never part of it; the server id is the real (non-secret) id so the UI can diagnose
/// leftover MCP entries.
pub(crate) fn public_grant(grant: &Grant, now: u64) -> Value {
    json!({
        "grantId": grant.id,
        "assistantId": grant.authority.bot_id,
        "deviceId": grant.authority.device_id,
        // Additive: the paired node that owns this device, or null for the local screen. The
        // page needs it to show which machine a standing grant covers.
        "nodeId": grant.node_id,
        "runtime": grant.authority.runtime,
        "scope": grant.authority.permission.label(),
        "serverId": grant.server_id(),
        "expiresAt": grant.expires_at,
        // Upstream reports the row's deadline as `LEAST(expiresAt, leaseExpiresAt)`. Additive
        // here so the page can show the deadline that actually ends the authorization,
        // whichever of the two is earlier.
        "visibleUntil": grant.visible_until(),
        "validForSeconds": grant.visible_until().saturating_sub(now) / 1000,
        "transportOrigin": grant.transport_origin,
        "state": grant.state_label(now),
        // Visible rather than silent: a revocation whose device fence or MCP cleanup could
        // not be proven keeps its row here (and is retried) instead of reporting success.
        "cleanupPending": !grant.cleaned.load(Ordering::Acquire),
    })
}

struct Receipts {
    seen: HashSet<String>,
}

struct RunState {
    view_id: Option<String>,
    control_id: Option<String>,
    generation: u64,
    seq_high: u64,
}

#[allow(clippy::derivable_impls)]
impl Default for RunState {
    fn default() -> Self {
        Self {
            view_id: None,
            control_id: None,
            generation: 0,
            seq_high: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentControlMode {
    Ask,
    Full,
}

impl AgentControlMode {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "ask" => Some(Self::Ask),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Full => "full",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ApprovalStatus {
    Pending,
    Approved,
    Denied,
    Expired,
}

impl ApprovalStatus {
    fn label(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Denied => "denied",
            Self::Expired => "expired",
        }
    }
}

struct Approval {
    id: String,
    /// The tenant that owns this card. `None` is the Host Owner's own tenant and
    /// `Some(id)` is exactly one member tenant. It is recorded from the authenticated
    /// session that minted the grant — never from a request body — and every list and every
    /// decision compares it exactly, so one tenant can neither see nor answer another's
    /// card.
    owner_tenant_id: Option<String>,
    /// The paired node the reviewed grant targets, inherited from the grant. `None` is the
    /// local screen. A decision can never move the grant onto another device.
    node_id: Option<String>,
    digest: String,
    assistant_id: String,
    grant_id: String,
    tool: &'static str,
    summary: String,
    step: Option<String>,
    x: Option<i32>,
    y: Option<i32>,
    rect: Option<Value>,
    created_at: u64,
    expires_at: u64,
    status: ApprovalStatus,
}

fn approval_json(item: &Approval) -> Value {
    json!({
        "approvalId": item.id,
        // Additive: the tenant that owns this card (`null` for the Host Owner's own) and
        // the paired node the reviewed grant targets (`null` for the local screen). Both
        // are recorded at queue time, so a card can never be shown for one tenant or one
        // device and answered for another.
        "ownerTenantId": item.owner_tenant_id,
        "nodeId": item.node_id,
        "assistantId": item.assistant_id,
        "grantId": item.grant_id,
        "runId": Value::Null,
        "digest": item.digest,
        "tool": item.tool,
        "summary": item.summary,
        "step": item.step,
        "x": item.x,
        "y": item.y,
        "rect": item.rect,
        "createdAt": item.created_at,
        "expiresAt": item.expires_at,
        "status": item.status.label(),
    })
}

fn event_summary(tool: Tool, event: &EventBody) -> String {
    let detail = match event.kind {
        EventKind::Pointer => format!(
            "({},{})",
            event.x.unwrap_or_default(),
            event.y.unwrap_or_default()
        ),
        EventKind::Wheel => format!("delta {}", event.delta.unwrap_or_default()),
        EventKind::Key => format!("{:?}", event.key),
        EventKind::Text => {
            let mut text = event
                .text
                .clone()
                .unwrap_or_default()
                .chars()
                .take(80)
                .collect::<String>();
            if event
                .text
                .as_deref()
                .is_some_and(|value| value.chars().count() > 80)
            {
                text.push('…');
            }
            text
        }
    };
    format!("{} {}", tool.label(), detail)
}

fn normalized_step(raw: &str) -> Option<String> {
    let value = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.is_empty() || value.chars().count() > 200 {
        None
    } else {
        Some(value)
    }
}

fn action_rect(x: Option<i32>, y: Option<i32>) -> Option<Value> {
    let (x, y) = (x?, y?);
    Some(json!({"x": x.saturating_sub(16), "y": y.saturating_sub(16), "w": 32, "h": 32}))
}

fn approval_digest(
    id: &str,
    tool: Tool,
    event: &EventBody,
    step: Option<&str>,
    rect: Option<&Value>,
) -> String {
    let material = format!(
        "approval-v1|{}|{}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{}",
        id,
        tool.label(),
        event.kind,
        event.x,
        event.y,
        event.button,
        event.action,
        event.delta,
        event.key,
        event.text,
        step,
        rect.map(|value| value.to_string()).unwrap_or_default(),
    );
    format!("{:x}", Sha256::digest(material.as_bytes()))
}

pub(crate) struct Grant {
    id: String,
    owner: Arc<Session>,
    owner_sessions: Arc<Sessions>,
    /// The physical device this grant covers. It is the local screen or the desktop of one
    /// paired node, resolved once at consent time from Host state; no request body can
    /// replace it, and every view, capture, input and retire call goes through it.
    target: Arc<Computer>,
    /// The paired node that owns [`Grant::target`], or `None` for the local screen. Recorded
    /// so a revocation, the sweep and the report name the same device the user reviewed.
    node_id: Option<String>,
    /// The screen of that device this grant covers, fixed at consent time. Omitted means the
    /// physical screen; `Virtual` is forwarded as named on every capture, input and reconnect
    /// lookup and is never replaced by the physical device. The local screen has no virtual
    /// one, so a local grant carrying `Virtual` is refused rather than downgraded.
    surface: loom_protocol::computer::ComputerSurfaceV1,
    /// The explicit node share this grant was minted under. `None` is the Host's own screen
    /// or the node owner's own path, and both keep exactly the behaviour they had. Only the
    /// small proof is kept — never `WebState` — so a grant can never close the
    /// `WebState -> AgentGrants -> grant -> WebState` reference cycle.
    share: Option<NodeShareProof>,
    /// The tenant that consented: `None` for the Host Owner and `Some(id)` for exactly one
    /// member tenant. Taken from the authenticated session at creation and re-proved against
    /// the node registry on every call; no request body can supply, replace or widen it. A
    /// `Some(_)` tenant never drives this Host's own desktop.
    owner_tenant_id: Option<String>,
    /// The MCP bridge that owns this grant's server: the Host Owner's own Core, or the Member
    /// tenant's own managed `tenant-core`. It is chosen from the authenticated session at
    /// creation and recorded here, so every later read, cleanup and tool-call re-proof reaches
    /// the same Core that holds the server — never a shared default and never another
    /// tenant's Core.
    mcp: Arc<dyn McpOps>,
    /// The identity this grant was minted for. Every tool call is re-authorized against
    /// it, and nothing in a request body can supply or widen it.
    authority: Authority,
    /// Empty until `create` confirms a server id; set immediately when it does, so a
    /// later failure can clean up the exact server instead of leaking it.
    created_server_id: Mutex<String>,
    transport_origin: String,
    bridge_origin: String,
    digest: [u8; 32],
    sessions: Arc<Sessions>,
    session: Arc<Session>,
    token_path: Option<PathBuf>,
    /// The private data directory that owns this tenant's approval policy: the Owner's own
    /// directory, or the Member's own core directory. `None` answers `ask` rather than
    /// borrowing another tenant's setting.
    pref_dir: Option<PathBuf>,
    expires_at: u64,
    /// True until the creation attempt finishes. Reserved grants are never swept away,
    /// so `MAX_GRANTS` cannot be under-counted by an in-flight attempt.
    pending: AtomicBool,
    revoked: AtomicBool,
    closed: AtomicBool,
    /// Set only once *both* the device fence and the Core MCP cleanup were confirmed. A
    /// revocation that cannot prove cleanup keeps this `false` so a later sweep retries.
    cleaned: AtomicBool,
    /// The request-id ledger. Deliberately **not** part of `RunState`: `run` is held across
    /// the OS input call, so a ledger behind it could not be read while a request was in
    /// flight, which is exactly the ordering this ledger exists to prove (an id is burnt
    /// *before* anything reaches the OS). Its own lock also keeps replay detection from
    /// depending on the physical-input serialization.
    receipts: Mutex<Receipts>,
    /// The exact MCP definition this grant created, captured before the registry write.
    /// Authorization compares the *current* registry definition against this value
    /// structurally, so a replaced definition can never inherit the grant by preserving a
    /// substring. `None` never authorizes: a grant without a recorded definition is not
    /// proof of anything. The value holds paths and ids only, never the token body.
    expected_definition: Mutex<Option<Value>>,
    run: Mutex<RunState>,
}

impl Grant {
    /// The browser session that consented. Kept as a named accessor because the registry,
    /// the cleanup path and the private transport all filter on exactly this identity.
    fn owner_id(&self) -> &str {
        &self.authority.owner_id
    }

    fn server_id(&self) -> String {
        self.created_server_id
            .lock()
            .map(|id| id.clone())
            .unwrap_or_default()
    }

    fn record_server(&self, server_id: &str) {
        if let Ok(mut slot) = self.created_server_id.lock() {
            if slot.is_empty() {
                *slot = server_id.to_owned();
            }
        }
    }

    /// The upstream visibility deadline in wall-clock milliseconds: the earlier of this
    /// grant's own expiry and the end of the lease that backs it ([`visible_until`]).
    ///
    /// A node share adds the third deadline the review really has: once the owner's share
    /// stops being valid, the delegation it carried is over even if this grant's own TTL and
    /// its private session would still be running.
    fn visible_until(&self) -> u64 {
        let share = self
            .share
            .as_ref()
            .and_then(|share| share.expires_at)
            .unwrap_or(u64::MAX);
        visible_until(self.expires_at, self.session.expiry()).min(share)
    }

    fn state_label(&self, now: u64) -> &'static str {
        if self.revoked.load(Ordering::Acquire) {
            "revoked"
        } else if !visible(now, self.visible_until()) {
            "expired"
        } else if !self.owner_sessions.is_live(&self.owner) {
            "owner_session_closed"
        } else {
            "active"
        }
    }

    /// Held across one whole tool call: tool requests of one grant are serialized.
    ///
    /// A queued request is *not* cut off by a fixed window any more. It waits for as long as
    /// it is still a visible authorization — until `LEAST(expiresAt, leaseExpiresAt)`, exactly
    /// as Mikka shows a pending review — and stops the moment it is not: a decided
    /// (`revoked`) or stopped (`closed`) grant is never visible again, and neither is one
    /// whose deadline passed. Upstream says the same thing by simply not selecting the row;
    /// here the waiting request is refused with the code that names the same fact.
    ///
    /// The transport keeps its own bound ([`gate_budget`]): an answer that outlives the
    /// request it belongs to could never be delivered, and the timeout would be reported as
    /// `computer_agent_input_unknown` even though nothing reached the OS.
    fn gate(&self) -> Result<MutexGuard<'_, RunState>, &'static str> {
        let deadline = Instant::now() + gate_budget();
        loop {
            match self.run.try_lock() {
                Ok(guard) => return Ok(guard),
                Err(TryLockError::Poisoned(_)) => return Err("computer_agent_endpoint_busy"),
                Err(TryLockError::WouldBlock) => {}
            }
            // Decided or stopped: never visible again, so never worth waiting for.
            if self.revoked.load(Ordering::Acquire) || self.closed.load(Ordering::Acquire) {
                return Err("computer_agent_grant_revoked");
            }
            if !visible(wall_clock(), self.visible_until()) {
                return Err("computer_agent_grant_expired");
            }
            if Instant::now() >= deadline {
                return Err("computer_agent_endpoint_busy");
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

impl Drop for Grant {
    fn drop(&mut self) {
        if let Some(path) = &self.token_path {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The admission test used at every boundary: after the grant gate, inside the computer
/// guard, before each Core write, and before returning a result.
fn admit(grant: &Grant, browser: &Sessions) -> Result<(), &'static str> {
    if grant.revoked.load(Ordering::Acquire) {
        return Err("computer_agent_grant_revoked");
    }
    // A tenant that is not the Host Owner never drives this machine's own screen. Creation
    // already refuses that shape; this is the same refusal at the physical boundary, so a
    // forged, migrated or otherwise unexpected grant can never use the local device.
    if grant.node_id.is_none() {
        tenant_local_allowed(grant.owner_tenant_id.as_deref())
            .map_err(|_| "computer_agent_tenant_local_denied")?;
    }
    admit_pending(grant, browser)
}

/// Admission for a grant that has not been published yet.
///
/// A pending reservation is created with `revoked` already set, because the browser has not
/// received a grant id and must not be able to steer anything. That flag only becomes the
/// public fence once the grant is live, so the creation path must not consult it.
fn admit_pending(grant: &Grant, browser: &Sessions) -> Result<(), &'static str> {
    if grant.closed.load(Ordering::Acquire) {
        return Err("computer_agent_grant_revoked");
    }
    // `LEAST(expiresAt, leaseExpiresAt)`, not the grant's own TTL alone: the review stops
    // being visible when the lease that backs it ends, even if its TTL has not run out.
    if !visible(wall_clock(), grant.visible_until()) {
        return Err("computer_agent_grant_expired");
    }
    if !browser.is_live(&grant.owner) {
        return Err("computer_agent_owner_session_required");
    }
    if !grant.sessions.is_live(&grant.session) {
        return Err("computer_agent_grant_revoked");
    }
    Ok(())
}

/// The explicit node share one call is bound to, plus the Host state needed to re-prove it.
///
/// It is built per request and never stored: a stored `WebState` inside a grant would close
/// the `WebState -> AgentGrants -> grant -> WebState` cycle, while the proof alone is enough
/// to remember which share a grant belongs to.
struct ShareAccess {
    state: WebState,
    proof: NodeShareProof,
}

impl ShareAccess {
    /// The audited entry gate for one agent tool call: the delegation right and then the
    /// scope this call needs, each recorded as its own durable row before anything reaches
    /// the device or the bridge.
    fn admit(&self, scope: ShareScope, action: &'static str) -> Result<(), &'static str> {
        crate::nodes::share_admit(&self.state, &self.proof, ShareScope::AgentControl, action)?;
        if scope == ShareScope::AgentControl {
            return Ok(());
        }
        crate::nodes::share_admit(&self.state, &self.proof, scope, action)
    }

    /// The in-gate re-check: the same two scopes against the live ledger, with no audit row,
    /// because a transport that re-checks per frame must not multiply writes.
    fn check(&self, scope: ShareScope) -> Result<(), &'static str> {
        crate::nodes::share_check(&self.state, &self.proof, ShareScope::AgentControl)?;
        crate::nodes::share_check(&self.state, &self.proof, scope)
    }

    /// Close the audit row of one tool call with how it really ended, so an admitted call
    /// whose device work failed is on the record as a failure rather than as a clean action.
    ///
    /// A completion that cannot be written never rewrites the answer: the caller keeps the
    /// result it already has (an input that reached the OS is never reported as unsent), and
    /// only the cleanup problem is reported.
    fn complete(&self, action: &'static str, ok: bool) {
        let result = if ok { "ok" } else { "failed" };
        if crate::nodes::share_complete(&self.state, &self.proof, action, result).is_err() {
            eprintln!(
                "loom-web: node share audit completion unconfirmed for {action}; the tool result stands"
            );
        }
    }
}

/// `None` is the Host's own screen or the node owner's own path, where no share exists.
fn share_check(share: Option<&ShareAccess>, scope: ShareScope) -> Result<(), &'static str> {
    match share {
        Some(share) => share.check(scope),
        None => Ok(()),
    }
}

/// The one place a share refusal becomes a public bridge code: a missing grant is a `404`, a
/// ledger that cannot answer is a `503`, and everything else (no scope, expired, revoked,
/// revision moved) is the same `403` that never says which one it was.
fn share_code(code: &'static str) -> &'static str {
    if code.ends_with("_unavailable") {
        "computer_agent_share_unavailable"
    } else if code.ends_with("not_found") {
        "node_not_found"
    } else {
        "computer_agent_share_denied"
    }
}

/// The explicit share one agent grant is minted under, or `None` for the owner's path.
///
/// A grant that names a paired node is never minted on ownership alone: the caller either
/// owns the node (unchanged) or presents exactly the scopes the delegation will hand to the
/// assistant. A view-only share can never mint any agent grant, and a control grant also
/// needs the capture scope, because its assistant keeps the reviewed "control screenshots"
/// surface. Nothing here can widen the share: the required scopes are a subset test.
async fn node_share(
    state: &WebState,
    tenant_id: Option<&str>,
    node_id: Option<&str>,
    scope: Scope,
) -> Result<Option<NodeShareProof>, &'static str> {
    let Some(node_id) = node_id.filter(|id| !id.is_empty()) else {
        // The Host's own screen: no share exists and the owner path is unchanged.
        return Ok(None);
    };
    match state
        .nodes
        .assert_node_owned_by_tenant(tenant_id, node_id)
        .await
    {
        Ok(()) => Ok(None),
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => Err(code),
        Err(_) => {
            let proof = state
                .nodes
                .share_proof(node_id, tenant_id, wall_clock())
                .map_err(share_code)?;
            let required: &[ShareScope] = match scope {
                Scope::View => &[ShareScope::AgentControl, ShareScope::View],
                Scope::Control => &[
                    ShareScope::AgentControl,
                    ShareScope::Control,
                    ShareScope::View,
                ],
            };
            for needed in required {
                crate::nodes::share_admit(state, &proof, *needed, "agent.grant")
                    .map_err(share_code)?;
            }
            Ok(Some(proof))
        }
    }
}

/// Is the grant still backed by the exact Core configuration it was minted from?
///
/// This is a *current* check, not a stored stamp. Every call re-reads the registry entry
/// for this grant's own server id and requires all four facts at once: the same server
/// identity, still enabled, still assigned to exactly this one assistant, and still
/// carrying the canonical definition recorded at creation. Disabling the server,
/// unassigning the assistant, or replacing the definition in Core stops an active grant on
/// its next tool call instead of waiting for the grant TTL.
fn server_authorizes(current: &ServerState, grant: &Grant) -> Result<(), &'static str> {
    if !current.enabled {
        return Err("computer_agent_grant_revoked");
    }
    // Exactly the one assistant the grant was created for, and no other.
    if current.assigned.len() != 1 || current.assigned[0] != grant.authority.bot_id {
        return Err("computer_agent_grant_revoked");
    }
    if !definition_matches(&current.definition, grant) {
        return Err("computer_agent_grant_revoked");
    }
    Ok(())
}

/// The stored definition must still be *structurally* this grant's own definition.
///
/// Substring checks are not enough: a definition replacement that keeps the grant id and
/// the token-file basename could otherwise point `command`/`args`/`env` at an arbitrary
/// program and inherit an active grant. Both sides are parsed and compared as JSON values,
/// so object key order is immaterial while array order (for example `args`) still matters.
/// A grant with no recorded expectation, or a definition that does not decode, authorizes
/// nothing.
fn definition_matches(definition: &str, grant: &Grant) -> bool {
    let Ok(expected) = grant.expected_definition.lock() else {
        return false;
    };
    let Some(expected) = expected.as_ref() else {
        return false;
    };
    let Ok(current) = serde_json::from_str::<Value>(definition) else {
        return false;
    };
    &current == expected
}

/// The agent side of the Core MCP configuration, behind a trait so the exact call
/// sequence, its digests and the assistant gate can be tested without a database.
pub(crate) trait McpOps: Send + Sync + 'static {
    fn digest(&self, owner: String) -> BoxFuture<'static, Result<String, &'static str>>;
    fn assistant(
        &self,
        owner: String,
        agent_id: String,
    ) -> BoxFuture<'static, Result<AssistantInfo, &'static str>>;
    fn create(
        &self,
        owner: String,
        digest: String,
        definition: String,
    ) -> BoxFuture<'static, Result<(String, String), &'static str>>;
    fn set_members(
        &self,
        owner: String,
        digest: String,
        server_id: String,
        agent_id: String,
    ) -> BoxFuture<'static, Result<String, &'static str>>;
    fn set_enabled(
        &self,
        owner: String,
        digest: String,
        server_id: String,
        enabled: bool,
    ) -> BoxFuture<'static, Result<String, &'static str>>;
    fn delete(
        &self,
        owner: String,
        digest: String,
        server_id: String,
    ) -> BoxFuture<'static, Result<(), &'static str>>;
    /// The server's *current* Core state: `Ok(None)` means it is no longer in the
    /// configuration, `Err` means the read itself failed (unknown, therefore untrusted).
    fn server(
        &self,
        owner: String,
        server_id: String,
    ) -> BoxFuture<'static, Result<Option<ServerState>, &'static str>>;
}

/// A snapshot of one MCP server as Core currently reports it.
///
/// `definition` is the *unmasked* definition `mcp.servers.reveal` returned for exactly this
/// server id at the same digest. It exists only for the duration of one authorization check:
/// it is never logged, persisted, projected or returned.
pub(crate) struct ServerState {
    enabled: bool,
    assigned: Vec<String>,
    definition: String,
}

/// The public metadata of one entry of the flat `mcp.config.get` view, or `None` when that
/// exact id is absent. The entry's `definitionJson` is the redacted public projection
/// (`mcp.rs:1219,1226`), so it is deliberately not read here: only a matching `reveal` at the
/// same digest may supply a definition that authorizes anything.
struct ServerEntry {
    enabled: bool,
    assigned: Vec<String>,
}

fn server_entry(servers: &[Value], server_id: &str) -> Option<ServerEntry> {
    let server = servers
        .iter()
        .find(|server| server.get("serverId").and_then(Value::as_str) == Some(server_id))?;
    let assigned = server
        .get("assignedAgentIds")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(|id| id.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    Some(ServerEntry {
        enabled: server
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        assigned,
    })
}

/// Which Core one grant's MCP bridge writes through.
///
/// The Host Owner keeps its own embedded Core and full Owner admission. A Member reaches only
/// its own managed `tenant-core`, through [`crate::tenants::TenantCore`], and only ever with
/// `is_owner = false` — the child refuses an owner claim rather than dropping it. There is no
/// fallback between the arms: a tenant Core that cannot answer fails the grant closed instead
/// of reaching this Host's Owner Core.
#[derive(Clone)]
enum McpHost {
    Owner(loom_core::application::CoreService),
    Tenant(crate::tenants::TenantCore),
}

struct CoreMcp {
    host: McpHost,
}

impl CoreMcp {
    fn clone_inner(&self) -> Self {
        Self {
            host: self.host.clone(),
        }
    }

    async fn call(
        &self,
        method: &'static str,
        params: Value,
        owner: &str,
    ) -> Result<Value, &'static str> {
        let client = loom_core::draft_client::DraftClient::verified_web(owner)
            .map_err(|_| "computer_agent_core_unavailable")?;
        let reply = match &self.host {
            McpHost::Owner(core) => tokio::time::timeout(
                CORE_DEADLINE,
                core.request_for_editor_as_owner(method, params, client, true),
            )
            .await
            .map_err(|_| "computer_agent_core_unavailable")?
            .map_err(|_| "computer_agent_core_unavailable")?,
            // The Member's own Core, always as a non-owner. The member's editor id comes from
            // that same Core's `host.editor.resolve`, so it is the identity the child expects.
            McpHost::Tenant(core) => tokio::time::timeout(
                CORE_DEADLINE,
                core.request_for_editor_as_owner(method, params, client, false),
            )
            .await
            .map_err(|_| "computer_agent_core_unavailable")?
            .map_err(|_| "computer_agent_core_unavailable")?,
        };
        if reply.error.is_some() {
            return Err("computer_agent_mcp_unavailable");
        }
        Ok(reply.result.unwrap_or(Value::Null))
    }

    async fn current_digest(&self, owner: &str) -> Result<String, &'static str> {
        let value = self.call("mcp.config.get", json!({}), owner).await?;
        config_digest(&value).ok_or("computer_agent_mcp_unavailable")
    }

    /// Read the *flat* `mcp.config.get` view (`McpConfigView`, `mcp.rs:213-225`), and only
    /// when that exact server id is present, ask Core for its unmasked definition through
    /// `mcp.servers.reveal` at the same digest. The public `definitionJson` of that view is
    /// masked, so it is never used to authorize a tool call.
    async fn current_server(
        &self,
        owner: &str,
        server_id: &str,
    ) -> Result<Option<ServerState>, &'static str> {
        let value = self.call("mcp.config.get", json!({}), owner).await?;
        let digest = config_digest(&value).ok_or("computer_agent_mcp_unavailable")?;
        let Some(entry) = server_entry(public_servers(&value)?, server_id) else {
            // That exact server is gone; no neighbour in the configuration substitutes it.
            return Ok(None);
        };
        let revealed = self
            .call(
                "mcp.servers.reveal",
                json!({"expectedConfigDigest": digest.clone(), "serverId": server_id}),
                owner,
            )
            .await?;
        Ok(Some(ServerState {
            enabled: entry.enabled,
            assigned: entry.assigned,
            definition: revealed_definition(&revealed, server_id, &digest)?,
        }))
    }
}

/// Accepts only the shapes Core actually returns; an unknown or missing digest fails
/// the grant closed instead of guessing.
fn config_digest(value: &Value) -> Option<String> {
    let candidate = value.get("configDigest").or_else(|| {
        value
            .get("config")
            .and_then(|inner| inner.get("configDigest"))
    })?;
    canonical_digest(candidate.as_str()?)
}

/// Core reports its configuration revision as `sha256:` plus 64 lowercase hex characters
/// (`mcp.rs:1909`), and the value is kept byte for byte. The `sha256:`-prefixed sentinels for
/// a missing, non-regular or oversized file (`mcp.rs:1114,1129,1142`) name no readable
/// configuration, so they are refused instead of being accepted as a reviewed revision.
fn canonical_digest(digest: &str) -> Option<String> {
    let hex = digest.strip_prefix("sha256:")?;
    (hex.len() == 64
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then(|| digest.to_owned())
}

/// The `servers` array of the flat `mcp.config.get` view (`McpConfigView.servers`).
///
/// A missing or non-array value is a **wire-shape failure**, never an empty configuration:
/// reading it as "no servers" would let `cleanup_mcp` report a cleanup it never observed and
/// would turn a broken read into `Ok(None)` ("the server is gone"). Only a genuine list that
/// does not contain the requested id means the server is absent.
fn public_servers(value: &Value) -> Result<&[Value], &'static str> {
    value
        .get("servers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or("computer_agent_mcp_unavailable")
}

/// Reads `members.get` (`AgentProfileView`, camelCase) and
/// `members.executionTarget.get` (`MemberTargetView` = flattened `VersionedMemberTarget`
/// plus workspace/descriptor lists). A member with **no persisted selection**
/// (`selection: null`) runs on this local Host; a persisted `selection` names a remote
/// `nodeId`, and that route does not exist for this bridge.
fn assistant_from_member(member: &Value, target: Result<Value, &'static str>) -> AssistantInfo {
    let removed = member
        .get("removedAt")
        .map(|value| !value.is_null())
        .unwrap_or(false);
    let adapter = member
        .get("runtimeConfiguration")
        .and_then(|runtime| runtime.get("adapterKind"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let target_local = target
        .ok()
        .is_some_and(|view| view.get("selection").map(Value::is_null).unwrap_or(true));
    AssistantInfo {
        adapter,
        removed,
        target_local,
    }
}

/// `McpMutationResult` is a tagged enum (`mcp.rs:223-249`):
/// `{"status":"ok","configDigest":…,"config":{…McpConfigView…}}`,
/// `{"status":"conflict","actualConfigDigest":…}`,
/// `{"status":"invalid","issues":[…]}`,
/// `{"status":"risk_acknowledgement_required","serverId":…}`.
/// There is no flat `serverId`/`configDigest` on a mutation reply.
struct MutationView {
    digest: String,
    servers: Vec<Value>,
}

/// Test-only, and only the digest and server count: the snapshot itself is a whole Core
/// configuration and must not end up in a panic message. Production builds never contain
/// this impl.
#[cfg(test)]
impl std::fmt::Debug for MutationView {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MutationView")
            .field("digest", &self.digest)
            .field("servers", &self.servers.len())
            .finish_non_exhaustive()
    }
}

fn mutation(value: &Value) -> Result<MutationView, &'static str> {
    match value.get("status").and_then(Value::as_str) {
        Some("ok") => Ok(MutationView {
            // The same canonical digest `mcp.config.get` reports, never a free-form token.
            digest: canonical_digest(
                value
                    .get("configDigest")
                    .and_then(Value::as_str)
                    .ok_or("computer_agent_mcp_unavailable")?,
            )
            .ok_or("computer_agent_mcp_unavailable")?,
            servers: value
                .get("config")
                .and_then(|config| config.get("servers"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        }),
        // Core's configuration moved past the reviewed digest: never retry blindly.
        Some("conflict") => Err("computer_agent_digest_mismatch"),
        Some("invalid" | "risk_acknowledgement_required") => Err("computer_agent_mcp_unavailable"),
        _ => Err("computer_agent_mcp_unavailable"),
    }
}

/// `McpRevealResult` (`mcp.rs:255-272`) is
/// `{"status":"ok","serverId":…,"configDigest":…,"definitionJson":…}`,
/// `{"status":"conflict","actualConfigDigest":…}` or `{"status":"invalid","issues":[…]}`.
///
/// Only an `ok` reply that names *exactly* the requested server id at the same digest may
/// carry a definition, and that definition must be strict JSON. Conflict, invalid, a wrong
/// id, a wrong digest, missing data and undecodable JSON all fail closed: there is no
/// fallback to the masked public `definitionJson`, which would otherwise let a replaced
/// server inherit the grant. The body is returned as the caller's transient value only;
/// nothing here logs, stores or echoes it.
fn revealed_definition(
    value: &Value,
    server_id: &str,
    digest: &str,
) -> Result<String, &'static str> {
    match value.get("status").and_then(Value::as_str) {
        Some("ok") => {}
        // Core moved past the digest this grant just read: never retry blindly.
        Some("conflict") => return Err("computer_agent_digest_mismatch"),
        _ => return Err("computer_agent_mcp_unavailable"),
    }
    if value.get("serverId").and_then(Value::as_str) != Some(server_id)
        || value.get("configDigest").and_then(Value::as_str) != Some(digest)
    {
        return Err("computer_agent_mcp_unavailable");
    }
    let definition = value
        .get("definitionJson")
        .and_then(Value::as_str)
        .ok_or("computer_agent_mcp_unavailable")?;
    serde_json::from_str::<Value>(definition).map_err(|_| "computer_agent_mcp_unavailable")?;
    Ok(definition.to_owned())
}

/// The MCP server name is the single key of our own definition object.
fn definition_name(definition: &str) -> Option<String> {
    serde_json::from_str::<Value>(definition)
        .ok()?
        .get("mcpServers")?
        .as_object()?
        .keys()
        .next()
        .cloned()
}

fn server_id_by_name(servers: &[Value], name: &str) -> Option<String> {
    servers
        .iter()
        .find(|server| server.get("name").and_then(Value::as_str) == Some(name))
        .and_then(|server| server.get("serverId").and_then(Value::as_str))
        .map(str::to_owned)
}

impl McpOps for CoreMcp {
    fn digest(&self, owner: String) -> BoxFuture<'static, Result<String, &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move { core.current_digest(&owner).await })
    }

    fn server(
        &self,
        owner: String,
        server_id: String,
    ) -> BoxFuture<'static, Result<Option<ServerState>, &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move { core.current_server(&owner, &server_id).await })
    }

    fn assistant(
        &self,
        owner: String,
        agent_id: String,
    ) -> BoxFuture<'static, Result<AssistantInfo, &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move {
            let member = core
                .call("members.get", json!({"agentId": agent_id.clone()}), &owner)
                .await
                .map_err(|_| "computer_agent_assistant_unknown")?;
            // `MemberTargetGetParams` is `{ memberId }` with `deny_unknown_fields`.
            let target = core
                .call(
                    "members.executionTarget.get",
                    json!({"memberId": agent_id}),
                    &owner,
                )
                .await;
            Ok(assistant_from_member(&member, target))
        })
    }

    fn create(
        &self,
        owner: String,
        digest: String,
        definition: String,
    ) -> BoxFuture<'static, Result<(String, String), &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move {
            let name = definition_name(&definition).ok_or("computer_agent_cleanup_unconfirmed")?;
            let value = core
                .call(
                    "mcp.servers.create",
                    json!({"expectedConfigDigest": digest, "definitionJson": definition}),
                    &owner,
                )
                .await?;
            let view = mutation(&value)?;
            // The created id must come from the mutation's own config snapshot: guessing
            // it would make later cleanup target the wrong server.
            let server_id = server_id_by_name(&view.servers, &name)
                .ok_or("computer_agent_cleanup_unconfirmed")?;
            Ok((server_id, view.digest))
        })
    }

    fn set_members(
        &self,
        owner: String,
        digest: String,
        server_id: String,
        agent_id: String,
    ) -> BoxFuture<'static, Result<String, &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move {
            let value = core
                .call(
                    "mcp.servers.setMembers",
                    json!({"expectedConfigDigest": digest, "serverId": server_id,
                        "agentIds": [agent_id], "acknowledgeHighRisk": false}),
                    &owner,
                )
                .await?;
            // The mutation reply carries the new digest; no second read is needed.
            Ok(mutation(&value)?.digest)
        })
    }

    fn set_enabled(
        &self,
        owner: String,
        digest: String,
        server_id: String,
        enabled: bool,
    ) -> BoxFuture<'static, Result<String, &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move {
            let value = core
                .call(
                    "mcp.servers.setEnabled",
                    json!({"expectedConfigDigest": digest, "serverId": server_id, "enabled": enabled}),
                    &owner,
                )
                .await?;
            Ok(mutation(&value)?.digest)
        })
    }

    fn delete(
        &self,
        owner: String,
        digest: String,
        server_id: String,
    ) -> BoxFuture<'static, Result<(), &'static str>> {
        let core = self.clone_inner();
        Box::pin(async move {
            let value = core
                .call(
                    "mcp.servers.delete",
                    json!({"expectedConfigDigest": digest, "serverId": server_id}),
                    &owner,
                )
                .await?;
            mutation(&value)?;
            Ok(())
        })
    }
}

pub(crate) struct AgentGrants {
    config: Option<Config>,
    mcp: Arc<dyn McpOps>,
    grants: Mutex<HashMap<[u8; 32], Arc<Grant>>>,
    modes: Mutex<HashMap<(Option<String>, String), AgentControlMode>>,
    approvals: Mutex<Vec<Approval>>,
    approval_wake: Condvar,
    run_approved: Mutex<HashSet<String>>,
}

impl AgentGrants {
    /// Core-backed production instance: the Host Owner's own embedded Core.
    pub(crate) fn with_core(
        data_dir: &Path,
        port: u16,
        core: loom_core::application::CoreService,
    ) -> Arc<Self> {
        Self::with_config(
            Config::from_env(data_dir, port),
            Arc::new(CoreMcp {
                host: McpHost::Owner(core),
            }),
        )
    }

    fn with_config(config: Option<Config>, mcp: Arc<dyn McpOps>) -> Arc<Self> {
        if let Some(config) = &config {
            // Startup discards our own prior token files: sessions are in memory, so a
            // token from a previous process can never be valid again.
            if loom_core::platform::prepare_private_directory(&config.root).is_ok() {
                if let Ok(entries) = std::fs::read_dir(&config.root) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.is_file()
                            && path
                                .file_name()
                                .and_then(|name| name.to_str())
                                .is_some_and(|name| name.starts_with(TOKEN_PREFIX))
                        {
                            let _ = std::fs::remove_file(path);
                        }
                    }
                }
            }
        }
        Arc::new(Self {
            config,
            mcp,
            grants: Mutex::new(HashMap::new()),
            modes: Mutex::new(HashMap::new()),
            approvals: Mutex::new(Vec::new()),
            approval_wake: Condvar::new(),
            run_approved: Mutex::new(HashSet::new()),
        })
    }

    #[cfg(test)]
    fn for_test(mcp: Arc<dyn McpOps>) -> Arc<Self> {
        let root =
            std::env::temp_dir().join(format!("loom-grants-{}", crate::new_token().unwrap()));
        Self::with_config(
            Some(Config {
                python: PathBuf::from("/nonexistent/python"),
                bridge: PathBuf::from("/nonexistent/mcp_bridge.py"),
                origin: "http://127.0.0.1:8443".to_owned(),
                data_dir: root.parent().unwrap_or(&root).to_owned(),
                root,
            }),
            mcp,
        )
    }

    /// One tenant's approval policy for one assistant, or `ask`.
    ///
    /// The cache is keyed by tenant *and* assistant, so one tenant's `full` can never answer
    /// for another tenant's assistant of the same id. When nothing was answered in this
    /// process, the value is read from the data directory that belongs to the same tenant
    /// (`pref_dir`): the Owner's own directory, or the Member's own core directory. A tenant
    /// with no directory of its own answers `ask` instead of borrowing the Owner's value.
    fn mode_for(
        &self,
        tenant_id: Option<&str>,
        pref_dir: Option<&Path>,
        assistant_id: &str,
    ) -> AgentControlMode {
        let key = (tenant_id.map(str::to_owned), assistant_id.to_owned());
        if let Some(mode) = self
            .modes
            .lock()
            .ok()
            .and_then(|modes| modes.get(&key).copied())
        {
            return mode;
        }
        pref_dir
            .and_then(|dir| {
                AgentControlMode::parse(&loom_core::creation_preferences::bot_control_mode(
                    dir,
                    assistant_id,
                ))
            })
            .unwrap_or(AgentControlMode::Ask)
    }

    fn set_mode_for(&self, tenant_id: Option<&str>, assistant_id: &str, mode: AgentControlMode) {
        let key = (tenant_id.map(str::to_owned), assistant_id.to_owned());
        if let Ok(mut modes) = self.modes.lock() {
            modes.insert(key, mode);
        }
    }

    /// The Host Owner's own entry, used by the legacy Owner-only routes and the Owner's grants.
    fn mode(&self, assistant_id: &str) -> AgentControlMode {
        self.mode_for(
            None,
            self.config.as_ref().map(|config| config.data_dir.as_path()),
            assistant_id,
        )
    }

    fn set_mode(&self, assistant_id: &str, mode: AgentControlMode) {
        self.set_mode_for(None, assistant_id, mode);
    }

    /// The computer-use policy of exactly one tenant, read from that tenant's own directory.
    ///
    /// A tenant whose directory states no policy keeps the permissive default this bridge has
    /// always used, and a grant that records no directory at all (a Host with no configured
    /// data dir) reads the same default. A tenant never reads another tenant's policy.
    fn owner_computer_permission(&self, pref_dir: Option<&Path>) -> String {
        let Some(dir) = pref_dir else {
            return "allow".to_string();
        };
        loom_core::creation_preferences::owner_permission(dir, "computer_use")
            .unwrap_or_else(|| "allow".to_string())
    }

    fn queue_approval(
        &self,
        grant: &Grant,
        tool: Tool,
        event: &EventBody,
        step: Option<&str>,
    ) -> Result<String, Failure> {
        let owner_permission = self.owner_computer_permission(grant.pref_dir.as_deref());
        if owner_permission == "deny" {
            return Err(Failure::code("computer_agent_permission_denied"));
        }
        let run_approved = owner_permission != "ask"
            && self
                .run_approved
                .lock()
                .is_ok_and(|approved| approved.contains(&grant.id));
        if self.mode_for(
            grant.owner_tenant_id.as_deref(),
            grant.pref_dir.as_deref(),
            &grant.authority.bot_id,
        ) == AgentControlMode::Full
            || run_approved
        {
            return Ok(String::new());
        }
        let now = wall_clock();
        let expires_at = now
            .saturating_add(APPROVAL_TTL_MS)
            .min(grant.visible_until());
        if !visible(now, expires_at) {
            return Err(Failure::code("computer_agent_grant_expired"));
        }
        let id = crate::new_token().map_err(|_| Failure::code("computer_agent_endpoint_busy"))?;
        let mut approvals = self
            .approvals
            .lock()
            .map_err(|_| Failure::code("computer_agent_endpoint_busy"))?;
        // The cap is per tenant: one tenant's queue can never fill up and refuse another
        // tenant's review.
        let pending = approvals
            .iter()
            .filter(|item| item.status == ApprovalStatus::Pending)
            .filter(|item| item.owner_tenant_id.as_deref() == grant.owner_tenant_id.as_deref())
            .count();
        if pending >= MAX_APPROVALS {
            return Err(Failure::code("computer_agent_request_capacity"));
        }
        let rect = action_rect(event.x, event.y);
        let digest = approval_digest(&id, tool, event, step, rect.as_ref());
        approvals.push(Approval {
            id: id.clone(),
            // Both are inherited from the reviewed grant, never from a tool call or a
            // request body: the tenant that queued the card and the one device it covers.
            owner_tenant_id: grant.owner_tenant_id.clone(),
            node_id: grant.node_id.clone(),
            digest,
            assistant_id: grant.authority.bot_id.clone(),
            grant_id: grant.id.clone(),
            tool: tool.label(),
            summary: event_summary(tool, event),
            step: step.map(str::to_owned),
            x: event.x,
            y: event.y,
            rect,
            created_at: now,
            expires_at,
            status: ApprovalStatus::Pending,
        });
        drop(approvals);
        self.approval_wake.notify_all();
        Ok(id)
    }

    fn wait_for_approval(
        &self,
        grant: &Grant,
        browser: &Sessions,
        tool: Tool,
        event: &EventBody,
        step: Option<&str>,
    ) -> Result<(), Failure> {
        let approval_id = self.queue_approval(grant, tool, event, step)?;
        if approval_id.is_empty() {
            return Ok(());
        }
        loop {
            admit(grant, browser).map_err(Failure::code)?;
            let mut approvals = self
                .approvals
                .lock()
                .map_err(|_| Failure::code("computer_agent_endpoint_busy"))?;
            let now = wall_clock();
            let Some(pos) = approvals.iter().position(|item| item.id == approval_id) else {
                return Err(Failure::code("computer_agent_approval_expired"));
            };
            match approvals[pos].status {
                ApprovalStatus::Approved => {
                    approvals.remove(pos);
                    return Ok(());
                }
                ApprovalStatus::Denied => {
                    approvals.remove(pos);
                    return Err(Failure::code("computer_agent_approval_denied"));
                }
                ApprovalStatus::Expired => {
                    approvals.remove(pos);
                    return Err(Failure::code("computer_agent_approval_expired"));
                }
                ApprovalStatus::Pending => {}
            }
            if now >= approvals[pos].expires_at {
                approvals.remove(pos);
                self.approval_wake.notify_all();
                return Err(Failure::code("computer_agent_approval_expired"));
            }
            let _guard = self
                .approval_wake
                .wait_timeout(approvals, Duration::from_millis(50))
                .map_err(|_| Failure::code("computer_agent_endpoint_busy"))?
                .0;
        }
    }

    /// The legacy Owner decision entry: exactly the Host Owner's own cards.
    #[cfg(test)]
    fn decide_approval(
        &self,
        approval_id: &str,
        digest: &str,
        approve: bool,
        run_scope: bool,
    ) -> Result<Value, &'static str> {
        self.resolve_approval_for_tenant(None, approval_id, digest, approve, run_scope)
    }

    /// Answer one pending card inside exactly one tenant.
    ///
    /// `tenant_id` must come from the authenticated session (`None` = the Host Owner's own
    /// tenant); a body field can never choose it. The tenant is compared before the status,
    /// the deadline and the digest, so another tenant that guesses an id learns exactly what
    /// an unknown id tells it: nothing. A card is consumed by its first decision, so a
    /// repeated decision is refused whether it comes from the same tenant or another one.
    pub(crate) fn resolve_approval_for_tenant(
        &self,
        tenant_id: Option<&str>,
        approval_id: &str,
        digest: &str,
        approve: bool,
        run_scope: bool,
    ) -> Result<Value, &'static str> {
        let mut approvals = self
            .approvals
            .lock()
            .map_err(|_| "computer_agent_endpoint_busy")?;
        let Some(pos) = approvals.iter().position(|item| item.id == approval_id) else {
            return Err("computer_agent_approval_unknown");
        };
        // Tenant membership is decided first, and an outsider sees the same code an unknown
        // id produces: guessing an id is never enough to learn that a card exists.
        if approvals[pos].owner_tenant_id.as_deref() != tenant_id {
            return Err("computer_agent_approval_unknown");
        }
        let item = &mut approvals[pos];
        if item.status != ApprovalStatus::Pending {
            return Err("computer_agent_approval_decided");
        }
        if wall_clock() >= item.expires_at {
            item.status = ApprovalStatus::Expired;
            self.approval_wake.notify_all();
            return Err("computer_agent_approval_expired");
        }
        if digest.len() != 64 || !bool::from(item.digest.as_bytes().ct_eq(digest.as_bytes())) {
            return Err("computer_agent_digest_mismatch");
        }
        item.status = if approve {
            ApprovalStatus::Approved
        } else {
            ApprovalStatus::Denied
        };
        let grant_id = item.grant_id.clone();
        let out = approval_json(item);
        drop(approvals);
        if approve && run_scope {
            if let Ok(mut approved) = self.run_approved.lock() {
                approved.insert(grant_id);
            }
        }
        self.approval_wake.notify_all();
        Ok(out)
    }

    /// Pending cards of exactly one tenant, for the tenant-scoped review queue.
    ///
    /// `tenant_id` must come from the authenticated session, never from a request body. A
    /// card minted for another tenant is absent, not redacted.
    pub(crate) fn list_pending_approvals_for_tenant(&self, tenant_id: Option<&str>) -> Vec<Value> {
        self.approvals
            .lock()
            .map(|approvals| {
                approvals
                    .iter()
                    .filter(|item| item.status == ApprovalStatus::Pending)
                    .filter(|item| item.owner_tenant_id.as_deref() == tenant_id)
                    .map(approval_json)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The legacy Owner list: only the Host Owner's own cards, whatever status they are in,
    /// so an old entry can never show a Member's review.
    fn list_approvals(&self, assistant_id: Option<&str>) -> Vec<Value> {
        self.approvals
            .lock()
            .map(|approvals| {
                approvals
                    .iter()
                    .filter(|item| item.owner_tenant_id.is_none())
                    .filter(|item| assistant_id.is_none_or(|id| item.assistant_id == id))
                    .map(approval_json)
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(crate) fn report(&self) -> Value {
        json!({
            "configured": self.config.is_some(),
            "reason": if self.config.is_some() { Value::Null } else { json!("computer_agent_unsupported") },
            "maxGrants": MAX_GRANTS,
            "maxGrantSeconds": MAX_GRANT_MS / 1000,
            "maxRequestIds": MAX_RECEIPTS,
            "runtimes": RUNTIMES,
            "piEnabled": runtime_supported("pi"),
            "tools": TOOLS,
        })
    }

    #[cfg(test)]
    fn supported(&self) -> Result<&Config, &'static str> {
        self.config.as_ref().ok_or("computer_agent_unsupported")
    }

    /// Reserve a slot before any Core write. Pending grants are never swept, so the cap
    /// counts in-flight attempts too.
    fn reserve(&self, grant: Arc<Grant>) -> Result<(), &'static str> {
        let mut grants = self.grants.lock().map_err(|_| "computer_agent_limit")?;
        if grants.len() >= MAX_GRANTS {
            return Err("computer_agent_limit");
        }
        for existing in grants.values() {
            // `closed` is the liveness marker for the conflict test, not `revoked`: a
            // reservation is created with `revoked` already set (it has no browser token
            // yet), so keying on `revoked` would let two concurrent creations for the same
            // assistant+device+scope both pass and publish duplicate servers.
            // The tenant is part of the identity: one tenant's standing grant never blocks
            // another tenant's grant for the same assistant id on the same device id, because
            // those are two different Cores with two different servers.
            // Device IDs are local to a node. None denotes the Host's own screen.
            let same = existing.owner_tenant_id == grant.owner_tenant_id
                && existing.authority.bot_id == grant.authority.bot_id
                && existing.authority.device_id == grant.authority.device_id
                && existing.authority.permission == grant.authority.permission
                && existing.node_id == grant.node_id
                && !existing.closed.load(Ordering::Acquire)
                && visible(wall_clock(), existing.visible_until());
            if same {
                // One active grant per assistant+device+scope. Replacing it is an
                // explicit revoke by the user, never an implicit overwrite.
                return Err("computer_agent_grant_conflict");
            }
        }
        grants.insert(grant.digest, grant);
        Ok(())
    }

    fn publish(&self, grant: Arc<Grant>) {
        if let Ok(mut grants) = self.grants.lock() {
            grants.insert(grant.digest, grant);
        }
    }

    fn forget(&self, digest: &[u8; 32]) {
        if let Ok(mut grants) = self.grants.lock() {
            grants.remove(digest);
        }
    }

    fn find(&self, digest: &[u8; 32]) -> Option<Arc<Grant>> {
        self.grants.lock().ok()?.get(digest).cloned()
    }

    /// Grants belonging to one browser session. Expired grants stay visible so the UI can
    /// report `expired` and the user can still revoke (and fence) them; the owner filter is
    /// what keeps one tab from touching another tab's grant.
    fn owned(&self, client_id: &str, _now: u64) -> Vec<Arc<Grant>> {
        let Ok(grants) = self.grants.lock() else {
            return Vec::new();
        };
        grants
            .values()
            .filter(|grant| grant.owner_id() == client_id)
            .filter(|grant| !grant.pending.load(Ordering::Acquire))
            .cloned()
            .collect()
    }

    /// Grants of exactly one browser session, exactly one tenant and exactly one paired node.
    ///
    /// The node-scoped routes are the only callers. A grant minted for another node of the
    /// same tenant, for the Owner's local screen, or for another tenant is absent rather than
    /// redacted, so a wrong id reads exactly like an id this Host never minted.
    fn owned_on_node(
        &self,
        client_id: &str,
        tenant_id: Option<&str>,
        node_id: &str,
        _now: u64,
    ) -> Vec<Arc<Grant>> {
        let Ok(grants) = self.grants.lock() else {
            return Vec::new();
        };
        grants
            .values()
            .filter(|grant| grant.owner_id() == client_id)
            .filter(|grant| grant.owner_tenant_id.as_deref() == tenant_id)
            .filter(|grant| grant.node_id.as_deref() == Some(node_id))
            .filter(|grant| !grant.pending.load(Ordering::Acquire))
            .cloned()
            .collect()
    }

    /// Retire every grant that is revoked or expired. The map lock is released before any
    /// fence or Core call, so this can never deadlock against a tool call.
    async fn retire_due(&self, now: u64) {
        let due: Vec<Arc<Grant>> = {
            let Ok(grants) = self.grants.lock() else {
                return;
            };
            grants
                .values()
                .filter(|grant| !grant.pending.load(Ordering::Acquire))
                .filter(|grant| {
                    grant.revoked.load(Ordering::Acquire)
                        || !visible(now, grant.visible_until())
                        // A logged-out or rotated browser session must retire the MCP
                        // entry too, not only block tool calls, or it stays enabled
                        // until the TTL.
                        || !grant.owner_sessions.is_live(&grant.owner)
                })
                .cloned()
                .collect()
        };
        for grant in due {
            // Retained while the cleanup is unconfirmed, so the next sweep retries it.
            // The bridge is the grant's own: a Member's server is cleaned up in the Member's
            // own Core and never through this Host's default handle.
            if retire(&grant.target, &grant.mcp, &grant).await.is_ok() {
                self.forget(&grant.digest);
            }
        }
    }
}

fn token_file_path(config: &Config) -> Result<PathBuf, &'static str> {
    let leaf = format!(
        "{TOKEN_PREFIX}{}",
        crate::new_token().map_err(|_| "computer_agent_unsupported")?
    );
    Ok(config.root.join(leaf))
}

fn write_token(path: &Path, token: &str) -> Result<(), &'static str> {
    loom_core::platform::atomic_write_private_bytes(path, token.as_bytes())
        .map_err(|_| "computer_agent_unsupported")
}

fn definition_json(
    config: &Config,
    grant_id: &str,
    token_path: &Path,
    bridge_authority: &str,
    authority: &Authority,
) -> String {
    let mut servers = serde_json::Map::new();
    servers.insert(
        format!("loom-computer-agent-{}", &grant_id[..grant_id.len().min(8)]),
        json!({
            "command": config.python.display().to_string(),
            "args": [config.bridge.display().to_string()],
            "env": {
                "LOOM_COMPUTER_AGENT_GRANT": grant_id,
                "LOOM_COMPUTER_AGENT_ENDPOINT": format!("http://{bridge_authority}{RPC_PATH}"),
                "LOOM_COMPUTER_AGENT_ORIGIN": config.origin,
                // Non-secret identity, in the shape Mikka's lease guard checks
                // (`driver.mjs`): who the reviewed member is, which runtime it runs and
                // which permission the user granted. The bridge refuses to start when the
                // runtime is not the Pi family or the identity is malformed, so a
                // definition minted for another runtime can never serve tool calls. The
                // Host still re-derives all of this from its own state on every call.
                "LOOM_COMPUTER_AGENT_RUNTIME": authority.runtime,
                "LOOM_COMPUTER_AGENT_SUBJECT": authority.bot_id,
                "LOOM_COMPUTER_AGENT_SCOPE": authority.permission.label(),
                // Non-secret: the reviewed configuration revision (the authority's
                // `policyVersion`), which the bridge echoes on every tool call.
                "LOOM_COMPUTER_AGENT_DIGEST": authority.policy_version,
                // Path only. The secret never enters a Core-stored configuration.
                "LOOM_COMPUTER_AGENT_TOKEN_FILE": token_path.display().to_string(),
            },
        }),
    );
    json!({"mcpServers": servers}).to_string()
}

/// Tear a grant down. Order matters:
/// 1. **invalidate physical input first**: `revoked` is set before anything else, so the
///    computer guard refuses every queued or later OS call from this instant — including
///    the case where steps 2-4 fail;
/// 2. fence the physical device while the private session is still registered (the
///    provider refuses `release`/`stop` from a dead session), bounded, and record whether
///    that fence could actually be proven;
/// 3. remove the token file, so the bridge fails closed immediately. The private session is
///    only revoked once the device is provably free: a failed fence keeps it alive so a
///    later retry can still release the lease;
/// 4. clean up the exact MCP server id, retryably.
///
/// Returns `Err(computer_agent_cleanup_unconfirmed)` when the fence or the MCP cleanup
/// could not be confirmed. `cleaned` stays `false` in that case, callers keep the row
/// visible, and a later sweep retries — nothing ever claims a completed cleanup it did not
/// observe.
async fn retire(
    computer: &Arc<Computer>,
    mcp: &Arc<dyn McpOps>,
    grant: &Arc<Grant>,
) -> Result<(), &'static str> {
    // Step 1: physical input dies here, before any fallible step below.
    grant.revoked.store(true, Ordering::Release);
    grant.closed.store(true, Ordering::Release);
    if grant.cleaned.load(Ordering::Acquire) {
        return Ok(());
    }
    // Step 2: bounded, because a wedged physical gate must not hold a revocation open.
    let worker = (computer.clone(), grant.clone());
    let fenced = match tokio::time::timeout(
        RETIRE_DEADLINE,
        tokio::task::spawn_blocking(move || fence(&worker.0, &worker.1)),
    )
    .await
    {
        Ok(Ok(fenced)) => fenced,
        // An unobserved, panicking or timed-out fence is unproven, never success.
        _ => false,
    };
    // Step 3: the token file always goes, whether or not the fence was proven.
    if let Some(path) = &grant.token_path {
        let _ = std::fs::remove_file(path);
    }
    if fenced {
        let _ = grant.sessions.revoke(&grant.session);
        grant.session.expires_at.send_replace(0);
    }
    // Step 4: retryable MCP cleanup of the exact server id.
    let provisioned = cleanup_mcp(mcp, grant).await;
    if fenced && provisioned.is_ok() {
        grant.cleaned.store(true, Ordering::Release);
        Ok(())
    } else {
        // Never report completion; the row stays and `retire_due` tries again.
        Err("computer_agent_cleanup_unconfirmed")
    }
}

/// Disable then delete the exact server this grant created.
///
/// Nothing here is best-effort-by-assumption: the disable is re-read before the delete, and
/// a server that is still enabled after being disabled is reported as unconfirmed.
async fn cleanup_mcp(mcp: &Arc<dyn McpOps>, grant: &Grant) -> Result<(), &'static str> {
    let server_id = grant.server_id();
    if server_id.is_empty() {
        // Nothing was ever provisioned (the creation failed before `create` returned).
        return Ok(());
    }
    let owner = grant.owner_id().to_owned();
    // Read first: a server deleted by another path must not turn a retry into an error.
    let Some(current) = mcp.server(owner.clone(), server_id.clone()).await? else {
        return Ok(());
    };
    let digest = mcp.digest(owner.clone()).await?;
    let next = if current.enabled {
        mcp.set_enabled(owner.clone(), digest, server_id.clone(), false)
            .await?
    } else {
        digest
    };
    // Re-read, because a disable that did not take effect is not progress.
    match mcp.server(owner.clone(), server_id.clone()).await? {
        Some(server) if server.enabled => Err("computer_agent_mcp_unavailable"),
        Some(_) => mcp.delete(owner, next, server_id).await,
        // Removed in the meantime: equally gone, and no delete to fail on.
        None => Ok(()),
    }
}

/// Retire, and drop the row only when the cleanup was confirmed.
///
/// A grant whose fence or MCP cleanup could not be proven stays in the registry: `list`
/// keeps showing it and `retire_due` retries it. Forgetting it would erase the only record
/// of a server that may still exist.
async fn try_retire(state: &WebState, grant: &Arc<Grant>) -> Result<(), &'static str> {
    try_retire_on(&grant.target, &state.agents, grant).await
}

/// [`try_retire`] against the device the caller actually drove, so a node that reconnected
/// since the consent is fenced on its current connection generation.
async fn try_retire_on(
    computer: &Arc<Computer>,
    agents: &AgentGrants,
    grant: &Arc<Grant>,
) -> Result<(), &'static str> {
    // The MCP cleanup runs on the bridge that owns this grant's server, so a Member's entry
    // is never disabled or deleted in the Owner's Core.
    match retire(computer, &grant.mcp, grant).await {
        Ok(()) => {
            agents.forget(&grant.digest);
            Ok(())
        }
        Err(code) => Err(code),
    }
}

/// Apply one tool failure to the grant.
///
/// Only an unaccounted OS outcome retires the grant. An unconfirmed input does not: the
/// physical lease is already fenced inside [`Computer::input_admitted`], which expires the
/// control and burns the sequence, so nothing can be replayed and nothing is left to tear
/// down. Retiring here would also disable and delete the grant's MCP server, which takes
/// the computer tools away from every later run in the same thread long before the grant
/// itself expires.
async fn settle_tool_failure(
    computer: &Arc<Computer>,
    agents: &AgentGrants,
    grant: &Arc<Grant>,
    failure: &Failure,
) -> Result<(), &'static str> {
    if !failure.revoke {
        return Ok(());
    }
    try_retire_on(computer, agents, grant).await
}

fn run_view(grant: &Grant) -> Option<String> {
    grant.run.lock().ok().and_then(|run| run.view_id.clone())
}

fn run_control(grant: &Grant) -> Option<String> {
    grant.run.lock().ok().and_then(|run| run.control_id.clone())
}

fn run_generation(grant: &Grant) -> u64 {
    grant.run.lock().map(|run| run.generation).unwrap_or(0)
}

/// Release the physical device and report whether that is *proven*. Runs on a blocking
/// thread while the private session is still live, which the provider requires.
fn fence(computer: &Computer, grant: &Grant) -> bool {
    let view = run_view(grant);
    let control = run_control(grant);
    let generation = run_generation(grant);
    let mut fenced = true;
    if let (Some(view), Some(control)) = (view.clone(), control) {
        fenced = matches!(
            computer.release_control(
                &grant.sessions,
                &grant.session,
                ReleaseBody {
                    view_id: view,
                    control_id: control,
                    generation,
                },
            ),
            Ok(_)
                | Err("computer_control_required")
                | Err("computer_input_stale")
                | Err("computer_lease_expired")
                | Err("computer_view_unknown")
        );
    }
    if let Some(view) = view {
        fenced &= matches!(
            computer.stop_view(&grant.sessions, &grant.session, StopBody { view_id: view }),
            Ok(_) | Err("computer_view_unknown")
        );
    }
    fenced
}

/// Fence every grant bound to one paired node after the owner changed its share ledger.
///
/// The persistent truth is already committed by the caller; this is only the in-memory half.
/// Every affected grant is marked revoked and closed first, before any fallible work, so no
/// queued or later tool call can be admitted whatever happens below. Each one is then torn
/// down through the ordinary [`retire`] path, which fences the device and disables and
/// deletes the exact MCP server. A teardown that cannot be proved stays in the registry (so
/// `retire_due` retries it) and is reported, never called done.
pub(crate) async fn invalidate_for_node(
    state: &WebState,
    node_id: &str,
) -> Result<(), &'static str> {
    // The map lock is released before any fence or Core call, so this can never deadlock
    // against a tool call or a creation that is still holding it.
    let due: Vec<Arc<Grant>> = {
        let Ok(grants) = state.agents.grants.lock() else {
            return Err("computer_agent_endpoint_busy");
        };
        grants
            .values()
            .filter(|grant| grant.node_id.as_deref() == Some(node_id))
            .cloned()
            .collect()
    };
    for grant in &due {
        grant.revoked.store(true, Ordering::Release);
        grant.closed.store(true, Ordering::Release);
    }
    let mut failure = None;
    for grant in due {
        if retire(&grant.target, &grant.mcp, &grant).await.is_ok() {
            state.agents.forget(&grant.digest);
        } else {
            failure.get_or_insert("computer_agent_cleanup_unconfirmed");
        }
    }
    match failure {
        Some(code) => Err(code),
        None => Ok(()),
    }
}

pub(crate) async fn invalidate_for_builtin(state: &WebState) -> Result<(), &'static str> {
    let due: Vec<Arc<Grant>> = {
        let Ok(grants) = state.agents.grants.lock() else {
            return Err("computer_agent_endpoint_busy");
        };
        grants
            .values()
            .filter(|grant| {
                grant.node_id.is_none()
                    && grant.authority.device_id == crate::builtin_computer::BUILTIN_DEVICE_ID
            })
            .cloned()
            .collect()
    };
    for grant in &due {
        grant.revoked.store(true, Ordering::Release);
        grant.closed.store(true, Ordering::Release);
    }
    let mut failure = None;
    for grant in due {
        if retire(&grant.target, &grant.mcp, &grant).await.is_ok() {
            state.agents.forget(&grant.digest);
        } else {
            failure.get_or_insert("computer_agent_cleanup_unconfirmed");
        }
    }
    match failure {
        Some(code) => Err(code),
        None => Ok(()),
    }
}

/// Prove the `{node_id}` path segment names a node that belongs to exactly this tenant.
///
/// `tenant_id` is the verified session's tenant (`None` = the Host Owner), never a body field
/// and never a path segment. The node registry is the only ownership authority and compares
/// the owner by equality, so a Member reaches only the nodes it paired and the Owner only its
/// own. Every refusal is the same `node_not_found` an id this Host never paired produces: a
/// wrong guess is never an existence oracle. A registry that cannot answer is
/// `node_tenant_unavailable`, never a pass.
async fn node_scope(
    hub: &crate::nodes::Hub,
    tenant_id: Option<&str>,
    node_id: &str,
) -> Result<(), &'static str> {
    let node_id = node_key(node_id).map_err(|_| "node_not_found")?;
    match hub.assert_node_owned_by_tenant(tenant_id, node_id).await {
        Ok(()) => Ok(()),
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => Err(code),
        Err(_) => Err("node_not_found"),
    }
}

/// The explicit share that admits one node agent route.
///
/// The grantee is the caller's own tenant. Only the delegation scope is required here; what a
/// grant may then hand to an assistant is a subset test inside [`node_share`], so an
/// `agent_control` share never becomes the right to watch or type, and a view/control share
/// never becomes the right to delegate.
async fn node_share_agent(
    state: &WebState,
    tenant_id: Option<&str>,
    node_id: &str,
    action: &'static str,
) -> Result<NodeShareProof, &'static str> {
    let proof = state
        .nodes
        .share_proof(node_id, tenant_id, wall_clock())
        .map_err(share_code)?;
    crate::nodes::share_admit(state, &proof, ShareScope::AgentControl, action)
        .map_err(share_code)?;
    Ok(proof)
}

/// The private configuration a Member tenant's grants own.
///
/// The bridge program and the loopback origin are Host-owned (a tenant cannot name either).
/// Everything the grant writes — the token file and the approval policy — goes to the
/// Member's own private core directory, so the Owner's directory is never touched.
fn tenant_config(state: &WebState, tenant_id: &str) -> Result<Config, &'static str> {
    let Some(owner) = state.agents.config.as_ref() else {
        return Err("computer_agent_unsupported");
    };
    let data_dir = state
        .tenants
        .share_data_dir(Some(tenant_id))
        .map_err(|_| "computer_agent_core_unavailable")?;
    // The tenant's core directory is opened by its own Core, so this bridge only admits it and
    // never re-permissions it. The token directory below is this bridge's own private child.
    if !data_dir.is_dir() {
        return Err("computer_agent_core_unavailable");
    }
    let config = Config {
        python: owner.python.clone(),
        bridge: owner.bridge.clone(),
        origin: owner.origin.clone(),
        root: data_dir.join("computer-grants"),
        data_dir,
    };
    admit_tenant_token_root(&config.root)?;
    Ok(config)
}

/// Admit this bridge's own private token directory, and nothing else.
///
/// Admission only: this runs on the request path, where a **live** grant of the same tenant
/// already owns its `grant-*` token file in exactly this directory. Nothing here may enumerate
/// or remove anything. (The Owner's own directory is swept once, in [`AgentGrants::with_config`]
/// at construction, where this process cannot hold a grant yet. A Member's directory has no such
/// construction point, and a request is never one.)
fn admit_tenant_token_root(root: &Path) -> Result<(), &'static str> {
    loom_core::platform::prepare_private_directory(root)
        .map(|_| ())
        .map_err(|_| "computer_agent_core_unavailable")
}

/// The MCP bridge and private configuration of exactly one Member tenant.
///
/// The Core handle is the Member's own managed `tenant-core`, reached through the same
/// [`crate::tenants::TenantManager`] its login used, and every call goes as `is_owner =
/// false`. A tenant that cannot be opened fails the request closed: this Host never falls
/// back to writing the Owner's Core on a member's behalf.
async fn tenant_grant_host(
    state: &WebState,
    tenant_id: &str,
) -> Result<(Arc<dyn McpOps>, Config), &'static str> {
    let handle = state
        .tenants
        .get_or_open(tenant_id)
        .await
        .map_err(|_| "computer_agent_core_unavailable")?;
    let config = tenant_config(state, tenant_id)?;
    let mcp: Arc<dyn McpOps> = Arc::new(CoreMcp {
        host: McpHost::Tenant(handle.core),
    });
    Ok((mcp, config))
}

/// The Core that owns the assistants of exactly one tenant: the Host Owner's own Core, or the
/// Member's own managed `tenant-core`. There is no cross-tenant fallback in either direction.
async fn tenant_mcp(
    state: &WebState,
    tenant_id: Option<&str>,
) -> Result<(Arc<dyn McpOps>, Config), &'static str> {
    match tenant_id {
        None => match state.agents.config.clone() {
            Some(config) => Ok((state.agents.mcp.clone(), config)),
            None => Err("computer_agent_unsupported"),
        },
        Some(tenant_id) => tenant_grant_host(state, tenant_id).await,
    }
}

/// Resolve the device a grant is being minted for, inside exactly one tenant.
///
/// The page names either the local screen or one paired node. A node is resolved through
/// the authenticated node registry (`Hub`), so a caller can never name a URL, a host or a
/// port, and a node that has not advertised the computer transport is refused. The device
/// id the browser reviewed must be the device's own id: it is echoed back through
/// [`public_grant`] and every later tool call is fenced against the same computer, so a
/// consent answered for one screen can never drive another.
///
/// `tenant_id` comes from the authenticated session. The Host's own desktop is the Owner
/// tenant's alone, and a paired node must be owned by exactly that tenant; a node outside
/// it is reported like a node that does not exist.
async fn resolve_target(
    state: &WebState,
    session: &Arc<Session>,
    tenant_id: Option<&str>,
    node_id: Option<&str>,
    device_id: &str,
    surface: loom_protocol::computer::ComputerSurfaceV1,
    share: Option<&NodeShareProof>,
) -> Result<(Arc<Computer>, String, Option<String>), &'static str> {
    // A caller can never resolve a device for a tenant its own session does not hold.
    tenant_checked(session, tenant_id)?;
    let Some(node_id) = node_id.filter(|id| !id.is_empty()) else {
        // This Host has no virtual screen: a local grant naming one is refused here, never
        // answered by the local physical desktop.
        if surface == loom_protocol::computer::ComputerSurfaceV1::Virtual {
            return Err("computer_agent_target_unsupported");
        }
        // A Member tenant never reaches this Host's own screen or built-in sandbox: its computer
        // use is its own paired node and nothing else.
        tenant_local_allowed(tenant_id).map_err(|_| "computer_agent_tenant_local_denied")?;
        if device_id == crate::builtin_computer::BUILTIN_DEVICE_ID {
            let builtin = state
                .builtin_computer
                .computer_handle()
                .ok_or("computer_agent_device_unavailable")?;
            let status = builtin
                .status(&state.sessions, session)
                .map_err(agent_computer_code)?;
            let id = status["device"]["deviceId"].as_str().unwrap_or_default();
            if id != crate::builtin_computer::BUILTIN_DEVICE_ID {
                return Err("computer_agent_device_mismatch");
            }
            return Ok((builtin, id.to_owned(), None));
        }
        let status = state
            .computer
            .status(&state.sessions, session)
            .map_err(agent_computer_code)?;
        let local = status["device"]["deviceId"].as_str().unwrap_or_default();
        if local.is_empty() {
            return Err("computer_agent_view_unavailable");
        }
        if device_id != local {
            return Err("computer_agent_device_mismatch");
        }
        return Ok((state.computer.clone(), local.to_owned(), None));
    };
    let node_id = node_key(node_id)?;
    // The node registry is the ownership authority and compares the owner exactly: the
    // Owner tenant owns only its own nodes, a member tenant only the nodes it paired, and a
    // node another tenant owns answers like an id this Host never paired. Every failure is
    // folded into the same refusal as an unknown or offline device, so a caller can never
    // tell "another tenant's node" from "no such node".
    //
    // A grant minted from an explicit owner share reaches a node it does not own: the share
    // was already proved by [`node_share`], so ownership is not asked a second time. The
    // device still has to answer with the one desktop the user reviewed.
    if share.is_none() {
        state
            .nodes
            .assert_node_owned_by_tenant(tenant_id, node_id)
            .await
            .map_err(|_| "computer_agent_device_unavailable")?;
    }
    let target = state
        .node_computers
        .for_node_surface(&state.nodes, node_id, surface)
        .await
        .map_err(|_| "computer_agent_device_unavailable")?;
    let seen = Arc::clone(&target);
    let sessions = state.sessions.clone();
    let session = session.clone();
    let status = computer::blocking(&target, move || seen.status(&sessions, &session))
        .await
        .map_err(|_| "computer_agent_device_unavailable")?;
    let remote = status["device"]["deviceId"].as_str().unwrap_or_default();
    if remote.is_empty() {
        return Err("computer_agent_device_unavailable");
    }
    if device_id != remote {
        return Err("computer_agent_device_mismatch");
    }
    Ok((target, remote.to_owned(), Some(node_id.to_owned())))
}

/// The registry key of a paired node. It is an opaque id, never a URL, a host or a path, so
/// the shape is validated before it can reach the node registry.
fn node_key(node_id: &str) -> Result<&str, &'static str> {
    let trimmed = node_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 80
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("computer_agent_device_unavailable");
    }
    Ok(trimmed)
}

/// The device a call must drive **now**.
///
/// The consent resolved one [`Computer`] at grant time, but a paired node's device is tied
/// to one connection generation: after a reconnect the stored instance is retired and every
/// call against it fails closed. A node grant is therefore re-bound to the node's current
/// generation on each call, through the same registry lookup `resolve_target` used. The node
/// id is the one recorded at consent — never one a request body could supply — and the
/// current connection must still advertise the reviewed desktop, so this can never move a
/// grant to another node or another machine. A node with no current generation keeps the
/// stored instance, whose fence reports the loss instead of admitting anything.
async fn current_target(state: &WebState, grant: &Grant) -> Result<Arc<Computer>, &'static str> {
    let Some(node_id) = grant.node_id.as_deref() else {
        // The Host's own desktop and built-in sandbox belong to the Owner tenant.
        tenant_local_allowed(grant.owner_tenant_id.as_deref())
            .map_err(|_| "computer_agent_tenant_local_denied")?;
        if grant.authority.device_id == crate::builtin_computer::BUILTIN_DEVICE_ID {
            let current = state
                .builtin_computer
                .computer_handle()
                .ok_or("computer_agent_device_unavailable")?;
            if !Arc::ptr_eq(&current, &grant.target) {
                return Err("computer_agent_device_unavailable");
            }
            return Ok(current);
        }
        return Ok(grant.target.clone());
    };
    // Re-proved on every call against the same strict ownership comparison: a node that was
    // re-paired to another tenant, revoked or removed stops serving this grant instead of
    // being driven by it. A grant minted from an explicit owner share is re-proved against
    // that share instead (see [`ShareAccess`]), which is what makes a re-issued share stop
    // the old session instead of reviving it.
    if grant.share.is_none() {
        state
            .nodes
            .assert_node_owned_by_tenant(grant.owner_tenant_id.as_deref(), node_id)
            .await
            .map_err(|_| "computer_agent_device_unavailable")?;
    }
    let Ok(current) = state
        .node_computers
        .for_node_surface(&state.nodes, node_id, grant.surface)
        .await
    else {
        return Ok(grant.target.clone());
    };
    if Arc::ptr_eq(&current, &grant.target) {
        // The generation the consent resolved: already the reviewed device.
        return Ok(current);
    }
    // A new connection generation for this node. It must still be the reviewed desktop
    // before anything is admitted through it.
    let seen = Arc::clone(&current);
    let sessions = grant.sessions.clone();
    let session = grant.session.clone();
    let status = computer::blocking(&current, move || seen.status(&sessions, &session))
        .await
        .map_err(|_| "computer_agent_device_unavailable")?;
    let advertised = status["device"]["deviceId"].as_str().unwrap_or_default();
    scope_holds(grant, node_id, advertised)?;
    Ok(rebind(grant, current))
}

/// Admit a resolved device for this grant.
///
/// The view and the control lease the grant holds belong to the instance it resolved at
/// consent time, and a node's replacement never inherits them: the old instance was retired
/// with them, so a grant that moves onto its node's current connection starts from a fresh
/// lease instead of replaying ids the new connection never issued.
fn rebind(grant: &Grant, current: Arc<Computer>) -> Arc<Computer> {
    if !Arc::ptr_eq(&current, &grant.target) {
        if let Ok(mut run) = grant.run.lock() {
            *run = RunState::default();
        }
    }
    current
}

/// Whether a node's current connection generation may serve this grant.
///
/// The consent is bound to one node and to the one desktop the user reviewed. A current
/// generation is usable only while both still match: any other node id, or a node that came
/// back as another machine, is refused rather than silently switched onto.
fn scope_holds(grant: &Grant, node_id: &str, device_id: &str) -> Result<(), &'static str> {
    if grant.node_id.as_deref() != Some(node_id) || grant.authority.device_id != device_id {
        return Err("computer_agent_device_mismatch");
    }
    Ok(())
}

// ------------------------------------------------------------------ handlers

/// Mint one computer grant.
///
/// Legacy Owner entry: the Host Owner tenant only. A Member is refused here rather than
/// silently served the Owner's tenant; its own grants come from [`grant_for_tenant`].
pub(crate) async fn grant(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<GrantBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    grant_for_tenant(state, session, body, None).await
}

/// Tenant entry for [`grant`]: the tenant is an explicit `Option<&str>` (`None` = the Host
/// Owner's own tenant; `Some(id)` = exactly one member tenant).
///
/// The value is not trusted on its own: it must equal [`tenant_of`] of the same verified
/// session, so an in-process caller can never mint a grant for a tenant its session does
/// not hold. `GrantBody` has no tenant field and denies unknown fields, so a request body
/// can never supply or widen it either.
pub(crate) async fn grant_for_tenant(
    state: WebState,
    session: Arc<Session>,
    body: Result<Json<GrantBody>, axum::extract::rejection::JsonRejection>,
    tenant_id: Option<&str>,
) -> Response {
    if let Err(code) = tenant_checked(&session, tenant_id) {
        return reject(code);
    }
    // The bridge follows the same tenant: the Owner's embedded Core for `None`, the Member's
    // own managed Core for `Some(id)`. A tenant that cannot be resolved refuses the grant
    // instead of writing into another tenant's Core.
    let (mcp, config) = match tenant_mcp(&state, tenant_id).await {
        Ok(resolved) => resolved,
        Err(code) => return reject(code),
    };
    grant_in(
        state,
        session,
        body,
        tenant_id.map(str::to_owned),
        mcp,
        Some(config),
    )
    .await
}

/// Route-compatible sibling of [`grant_for_tenant`]: the same tenant, derived from the
/// verified session for an axum handler. This is the function to wire for a route that must
/// serve both the Owner and Members.
#[allow(dead_code)]
pub(crate) async fn grant_for_session(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<GrantBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    grant_for_tenant(state, session, body, tenant.as_deref()).await
}

async fn grant_in(
    state: WebState,
    session: Arc<Session>,
    body: Result<Json<GrantBody>, axum::extract::rejection::JsonRejection>,
    tenant_id: Option<String>,
    mcp: Arc<dyn McpOps>,
    config: Option<Config>,
) -> Response {
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    let agents = state.agents.clone();
    let Some(config) = config else {
        return reject("computer_agent_unsupported");
    };
    if !body.consent {
        return reject("computer_agent_consent_required");
    }
    let Some(scope) = Scope::parse(&body.scope) else {
        return reject("computer_agent_invalid_request");
    };
    if !state.sessions.is_live(&session) {
        return reject("session_required");
    }
    // The assistant is proved by reading the Core that owns it: the Owner's Core for the Owner
    // tenant, the Member's own Core for a member. `mcp` was chosen from this Session's tenant
    // just above, so this read can never name another tenant's assistant, and no Host-side
    // ownership sidecar has to be consulted (or trusted) for the answer.
    agents.retire_due(wall_clock()).await;
    // The explicit owner share this delegation would run under, if the caller does not own the
    // named node. A view-only share can never mint any agent grant, and a control grant also
    // needs the capture scope: the reviewed surface of a control grant still screenshots.
    let share = node_share(&state, tenant_id.as_deref(), body.node_id.as_deref(), scope).await;
    let share = match share {
        Ok(share) => share,
        Err(code) => return reject(code),
    };
    // The reviewed device, resolved before anything is minted: the local screen, or the
    // desktop of the one paired node the page named. A node that is unknown, offline or
    // without a desktop has no device and is refused rather than falling back to the local
    // screen, so the consent review can never be answered by a different machine.
    let surface = body.surface();
    let (target, device_id, node_id) = match resolve_target(
        &state,
        &session,
        tenant_id.as_deref(),
        body.node_id.as_deref(),
        &body.device_id,
        surface,
        share.as_ref(),
    )
    .await
    {
        Ok(resolved) => resolved,
        Err(code) => return reject(code),
    };
    let transport_origin = match state.network.public_origin() {
        Some(origin) => origin.to_owned(),
        None => match state.network.addresses() {
            Ok(addresses) => addresses
                .first()
                .map(|address| address.origin.clone())
                .unwrap_or_default(),
            Err(_) => String::new(),
        },
    };
    if transport_origin.is_empty() {
        return reject("computer_agent_origin_denied");
    }
    let bridge_authority = match authority(&config.origin) {
        Some(authority) => authority.to_owned(),
        None => return reject("computer_agent_origin_denied"),
    };
    if !state
        .network
        .allows(Some(&bridge_authority), Some(&config.origin))
    {
        return reject("computer_agent_origin_denied");
    }

    // The reviewed digest is compared exactly. A newer configuration is never adopted
    // silently: the user must look at it again.
    let owner = session.client_id.clone();
    let current = match mcp.digest(owner.clone()).await {
        Ok(digest) => digest,
        Err(code) => return reject(code),
    };
    if current != body.expected_config_digest {
        return reject("computer_agent_digest_mismatch");
    }

    // The assistant must exist, must not be removed, must run an accepted adapter and
    // must execute on this local Host.
    let assistant = match mcp
        .assistant(owner.clone(), body.assistant_id.clone())
        .await
    {
        Ok(assistant) => assistant,
        Err(code) => return reject(code),
    };
    if let Err(code) = assistant_admissible(&assistant) {
        return reject(code);
    }
    if !state.sessions.is_live(&session) {
        return reject("session_required");
    }

    let ttl = u64::from(body.ttl_seconds).saturating_mul(1000);
    let lifetime = if ttl == 0 {
        DEFAULT_GRANT_MS
    } else {
        ttl.min(MAX_GRANT_MS)
    };
    let expires_at = wall_clock() + lifetime;

    // Private registry: a fresh random administrator that exists only in memory, and a
    // private session whose client id can never collide with the browser's.
    let mut prepared = None;
    for _ in 0..4 {
        let administrator = match crate::new_token() {
            Ok(token) => token,
            Err(_) => return reject("computer_agent_unsupported"),
        };
        let candidate = match crate::new_token() {
            Ok(token) => token,
            Err(_) => return reject("computer_agent_unsupported"),
        };
        if candidate == session.client_id {
            continue;
        }
        let Ok(opened) = Sessions::new(&administrator) else {
            return reject("computer_agent_unsupported");
        };
        let Ok(generation) = opened.authorize_login(&administrator) else {
            return reject("computer_agent_unsupported");
        };
        let Ok((token, private_session)) = opened.issue(generation, candidate) else {
            return reject("computer_agent_unsupported");
        };
        prepared = Some((Arc::new(opened), token, private_session));
        break;
    }
    let Some((registry, token, private_session)) = prepared else {
        return reject("computer_agent_unsupported");
    };

    let token_path = match token_file_path(&config) {
        Ok(path) => path,
        Err(code) => return reject(code),
    };
    if loom_core::platform::prepare_private_directory(&config.root).is_err() {
        return reject("computer_agent_unsupported");
    }
    if let Err(code) = write_token(&token_path, &token) {
        let _ = std::fs::remove_file(&token_path);
        return reject(code);
    }
    let grant_id = match crate::new_token() {
        Ok(id) => id,
        Err(_) => {
            let _ = std::fs::remove_file(&token_path);
            return reject("computer_agent_unsupported");
        }
    };
    let mut hasher = Sha256::new();
    hasher.update(b"loom-computer-agent-v1\0");
    hasher.update(token.as_bytes());
    let digest: [u8; 32] = hasher.finalize().into();
    // The authority identity is fixed here, once, from reviewed Host state: the browser
    // session that consented, the admitted member, its own runtime and device, the granted
    // scope and the reviewed configuration revision. Nothing later can supply or widen it.
    let authority = Authority {
        owner_id: owner.clone(),
        bot_id: body.assistant_id.clone(),
        runtime: assistant.adapter.clone(),
        device_id: device_id.clone(),
        permission: scope,
        policy_version: body.expected_config_digest.clone(),
    };
    let definition = definition_json(
        &config,
        &grant_id,
        &token_path,
        &bridge_authority,
        &authority,
    );
    // Recorded before the registry write, so the value that authorizes later tool calls is
    // the one this Host minted, not whatever Core happens to hold afterwards.
    let Ok(expected_definition) = serde_json::from_str::<Value>(&definition) else {
        let _ = std::fs::remove_file(&token_path);
        return reject("computer_agent_unsupported");
    };

    let pending = Arc::new(Grant {
        id: grant_id.clone(),
        surface,
        owner: session.clone(),
        owner_sessions: state.sessions.clone(),
        target: target.clone(),
        node_id: node_id.clone(),
        share,
        owner_tenant_id: tenant_id.clone(),
        authority,
        created_server_id: Mutex::new(String::new()),
        transport_origin,
        bridge_origin: config.origin.clone(),
        digest,
        sessions: registry,
        session: private_session,
        // The pending record never owns the token file; only the live grant does.
        token_path: None,
        pref_dir: Some(config.data_dir.clone()),
        mcp: mcp.clone(),
        expires_at,
        pending: AtomicBool::new(true),
        revoked: AtomicBool::new(true),
        closed: AtomicBool::new(false),
        cleaned: AtomicBool::new(false),
        receipts: Mutex::new(Receipts {
            seen: HashSet::new(),
        }),
        expected_definition: Mutex::new(Some(expected_definition.clone())),
        run: Mutex::new(RunState::default()),
    });
    if let Err(code) = agents.reserve(pending.clone()) {
        let _ = std::fs::remove_file(&token_path);
        return reject(code);
    }

    // Digest-chained wiring. Every write revalidates the browser session first, and each
    // write uses the digest the previous step actually reported.
    let outcome = run_creation(&mcp, &state.sessions, &pending, &owner, definition).await;

    match outcome {
        Ok(server_id) => {
            if let Err(code) = admit_pending(&pending, &state.sessions) {
                // The user logged out or the grant expired while Core was working: the
                // server that already exists must be cleaned up, not published.
                let cleanup = retire(&pending.target, &mcp, &pending).await;
                agents.forget(&pending.digest);
                let _ = std::fs::remove_file(&token_path);
                if cleanup.is_err() {
                    return reject("computer_agent_cleanup_unconfirmed");
                }
                return reject(code);
            }
            let live = Arc::new(Grant {
                id: pending.id.clone(),
                surface: pending.surface,
                owner: pending.owner.clone(),
                owner_sessions: pending.owner_sessions.clone(),
                target: pending.target.clone(),
                node_id: pending.node_id.clone(),
                share: pending.share.clone(),
                owner_tenant_id: pending.owner_tenant_id.clone(),
                authority: pending.authority.clone(),
                created_server_id: Mutex::new(server_id),
                transport_origin: pending.transport_origin.clone(),
                bridge_origin: pending.bridge_origin.clone(),
                digest: pending.digest,
                sessions: pending.sessions.clone(),
                session: pending.session.clone(),
                token_path: Some(token_path.clone()),
                pref_dir: Some(config.data_dir.clone()),
                mcp: mcp.clone(),
                expires_at: pending.expires_at,
                pending: AtomicBool::new(false),
                revoked: AtomicBool::new(false),
                closed: AtomicBool::new(false),
                cleaned: AtomicBool::new(false),
                receipts: Mutex::new(Receipts {
                    seen: HashSet::new(),
                }),
                expected_definition: Mutex::new(Some(expected_definition)),
                run: Mutex::new(RunState::default()),
            });
            agents.publish(live.clone());
            Json(public_grant(&live, wall_clock())).into_response()
        }
        Err(code) => {
            // Fail closed: fence and invalidate first, then the best-effort MCP cleanup
            // of whatever server id is actually known.
            // This reservation was never published, so no browser ever held its id: it is
            // dropped either way, because a stuck reservation would occupy a slot and
            // block the user's retry with `grant_conflict`.
            let cleanup = retire(&pending.target, &mcp, &pending).await;
            agents.forget(&pending.digest);
            let _ = std::fs::remove_file(&token_path);
            if code == "computer_agent_cleanup_unconfirmed" || cleanup.is_err() {
                return reject("computer_agent_cleanup_unconfirmed");
            }
            reject(code)
        }
    }
}

async fn run_creation(
    mcp: &Arc<dyn McpOps>,
    sessions: &Sessions,
    pending: &Arc<Grant>,
    owner: &str,
    definition: String,
) -> Result<String, &'static str> {
    let mut digest = mcp.digest(owner.to_owned()).await?;
    // Pending admission: this grant has no browser token yet, so `revoked` is still set.
    admit_pending(pending, sessions)?;
    let (server_id, next) = mcp.create(owner.to_owned(), digest, definition).await?;
    // Recorded immediately: a later failure must be able to delete this exact server.
    pending.record_server(&server_id);
    digest = next;
    admit_pending(pending, sessions)?;
    digest = mcp
        .set_members(
            owner.to_owned(),
            digest,
            server_id.clone(),
            pending.authority.bot_id.clone(),
        )
        .await?;
    admit_pending(pending, sessions)?;
    let final_digest = mcp
        .set_enabled(owner.to_owned(), digest, server_id.clone(), true)
        .await?;
    if final_digest.is_empty() {
        return Err("computer_agent_mcp_unavailable");
    }
    admit_pending(pending, sessions)?;
    Ok(server_id)
}

fn agent_computer_code(code: &'static str) -> &'static str {
    match code {
        "computer_unsupported" | "computer_unavailable" => "computer_agent_unsupported",
        "computer_busy" | "computer_throttled" => "computer_agent_endpoint_busy",
        "computer_backend_unavailable"
        | "computer_encoder_unavailable"
        | "computer_session_locked" => "computer_agent_view_unavailable",
        _ => "computer_agent_capture_failed",
    }
}

pub(crate) async fn list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    // Defense in depth: the route is already behind the Owner gate, and the handler refuses a
    // Member again rather than relying on the routing alone.
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    let now = wall_clock();
    state.agents.retire_due(now).await;
    let owned: Vec<Value> = state
        .agents
        .owned(&session.client_id, now)
        .iter()
        .map(|grant| public_grant(grant, now))
        .collect();
    Json(json!({"grants": owned, "limits": state.agents.report()})).into_response()
}

pub(crate) async fn revoke(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<RevokeBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    // Defense in depth, exactly as in [`list`]: a Member never revokes through the Owner's entry.
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    let found = state
        .agents
        .owned(&session.client_id, wall_clock())
        .into_iter()
        .find(|grant| grant.id == body.grant_id);
    let Some(grant) = found else {
        // Another tab's grant is not even acknowledged.
        return reject("computer_agent_grant_unknown_for_owner");
    };
    let grant_id = grant.id.clone();
    match retire(&grant.target, &grant.mcp, &grant).await {
        Ok(()) => {
            state.agents.forget(&grant.digest);
            Json(json!({"revoked": true, "grantId": grant_id})).into_response()
        }
        // The fence or the MCP cleanup could not be proven: never claim a clean revoke,
        // and keep the row so `list` shows it and the next attempt can retry.
        Err(_) => reject("computer_agent_cleanup_unconfirmed"),
    }
}

pub(crate) async fn set_control_mode(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ModeBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    // Approval policy is per assistant and global to this Host: a Member must never answer
    // for the Owner's assistants, so the legacy entry serves the Owner tenant alone.
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    if body.assistant_id.is_empty() {
        return reject("computer_agent_invalid_request");
    }
    let Some(mode) = AgentControlMode::parse(&body.mode) else {
        return reject("computer_agent_invalid_request");
    };
    if let Some(config) = &state.agents.config
        && loom_core::creation_preferences::set_bot_control_mode(
            &config.data_dir,
            &body.assistant_id,
            mode.label(),
        )
        .is_err()
    {
        return reject("computer_agent_mode_save_failed");
    }
    state.agents.set_mode(&body.assistant_id, mode);
    Json(json!({"assistantId": body.assistant_id, "mode": mode.label()})).into_response()
}

pub(crate) async fn control_mode_status(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ModeStatusBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    if body.assistant_id.is_empty() {
        return reject("computer_agent_invalid_request");
    }
    let mode = state.agents.mode(&body.assistant_id);
    Json(json!({"assistantId": body.assistant_id, "mode": mode.label()})).into_response()
}

// ------------------------------------------------- node-scoped agent grants
//
// One route family, `/computer/nodes/{node_id}/agents/*`, serves the Owner and every Member
// for the one machine it names. The tenant is derived from the verified Session alone and the
// node must be owned by exactly that tenant; the assistant and its MCP server live in that
// same tenant's Core. The Host's own `/computer/agents/*` entries above stay Owner-only and
// are never reached from here.

/// Mint one grant for one paired node of this Session's tenant.
///
/// The `{node_id}` path is the whole scope: a body that names another node — even one this
/// tenant also owns — is refused instead of silently retargeting the review, and a node that
/// belongs to another tenant answers `404` exactly like an id this Host never paired.
pub(crate) async fn node_grant(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    RoutePath(node_id): RoutePath<String>,
    body: Result<Json<GrantBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    // Owner path unchanged; a caller that does not own the node continues only with an
    // explicit `agent_control` share, and `node_share` inside the mint still has to prove the
    // scope this particular grant would carry.
    match node_scope(&state.nodes, tenant.as_deref(), &node_id).await {
        Ok(()) => {}
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => return reject(code),
        Err(_) => {
            let shared = node_share_agent(&state, tenant.as_deref(), &node_id, "agent.grant").await;
            if let Err(code) = shared {
                return reject(code);
            }
        }
    }
    let Ok(Json(mut body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    match body.node_id.as_deref() {
        // Absent or empty: the path is the only driver, so it becomes the named node.
        None | Some("") => {}
        Some(named) if named == node_id => {}
        Some(_) => return reject("computer_agent_invalid_request"),
    }
    body.node_id = Some(node_id);
    grant_for_tenant(state, session, Ok(Json(body)), tenant.as_deref()).await
}

/// The standing grants of exactly one paired node of this Session's tenant.
pub(crate) async fn node_list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    RoutePath(node_id): RoutePath<String>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    match node_scope(&state.nodes, tenant.as_deref(), &node_id).await {
        Ok(()) => {}
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => return reject(code),
        Err(_) => {
            let shared = node_share_agent(&state, tenant.as_deref(), &node_id, "agent.list").await;
            if let Err(code) = shared {
                return reject(code);
            }
        }
    }
    let now = wall_clock();
    state.agents.retire_due(now).await;
    let owned: Vec<Value> = state
        .agents
        .owned_on_node(&session.client_id, tenant.as_deref(), &node_id, now)
        .iter()
        .map(|grant| public_grant(grant, now))
        .collect();
    Json(json!({"nodeId": node_id, "grants": owned, "limits": state.agents.report()}))
        .into_response()
}

/// Revoke one grant of exactly one paired node of this Session's tenant.
pub(crate) async fn node_revoke(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    RoutePath(node_id): RoutePath<String>,
    body: Result<Json<RevokeBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    match node_scope(&state.nodes, tenant.as_deref(), &node_id).await {
        Ok(()) => {}
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => return reject(code),
        Err(_) => {
            let shared =
                node_share_agent(&state, tenant.as_deref(), &node_id, "agent.revoke").await;
            if let Err(code) = shared {
                return reject(code);
            }
        }
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    let found = state
        .agents
        .owned_on_node(
            &session.client_id,
            tenant.as_deref(),
            &node_id,
            wall_clock(),
        )
        .into_iter()
        .find(|grant| grant.id == body.grant_id);
    let Some(grant) = found else {
        // Another node's, another tenant's or an id this Host never minted: never acknowledged.
        return reject("computer_agent_grant_unknown_for_owner");
    };
    let grant_id = grant.id.clone();
    // The cleanup runs on the bridge that owns this grant's server, so a Member's entry is
    // removed from the Member's own Core and an Owner's from the Owner's Core.
    match retire(&grant.target, &grant.mcp, &grant).await {
        Ok(()) => {
            state.agents.forget(&grant.digest);
            Json(json!({"revoked": true, "grantId": grant_id, "nodeId": node_id})).into_response()
        }
        Err(_) => reject("computer_agent_cleanup_unconfirmed"),
    }
}

/// Set one assistant's approval policy inside this Session's tenant.
///
/// The assistant is read from the Core that owns it — the Member's own `tenant-core` — and
/// answered exactly like an unknown assistant when it is not there. The policy is written to
/// that same tenant's own data directory, so the Owner's setting is never rewritten for a
/// member and a member's `full` never applies to the Owner's assistants.
pub(crate) async fn node_set_mode(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    RoutePath(node_id): RoutePath<String>,
    body: Result<Json<ModeBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    match node_scope(&state.nodes, tenant.as_deref(), &node_id).await {
        Ok(()) => {}
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => return reject(code),
        Err(_) => {
            let shared =
                node_share_agent(&state, tenant.as_deref(), &node_id, "agent.mode.set").await;
            if let Err(code) = shared {
                return reject(code);
            }
        }
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    if body.assistant_id.is_empty() {
        return reject("computer_agent_invalid_request");
    }
    let Some(mode) = AgentControlMode::parse(&body.mode) else {
        return reject("computer_agent_invalid_request");
    };
    let (mcp, config) = match tenant_mcp(&state, tenant.as_deref()).await {
        Ok(resolved) => resolved,
        Err(code) => return reject(code),
    };
    if mcp
        .assistant(session.client_id.clone(), body.assistant_id.clone())
        .await
        .is_err()
    {
        return reject("computer_agent_assistant_unknown");
    }
    if loom_core::creation_preferences::set_bot_control_mode(
        &config.data_dir,
        &body.assistant_id,
        mode.label(),
    )
    .is_err()
    {
        return reject("computer_agent_mode_save_failed");
    }
    state
        .agents
        .set_mode_for(tenant.as_deref(), &body.assistant_id, mode);
    Json(json!({
        "assistantId": body.assistant_id,
        "mode": mode.label(),
        "nodeId": node_id
    }))
    .into_response()
}

/// Read one assistant's approval policy inside this Session's tenant.
///
/// Same assistant proof as [`node_set_mode`]: the value is answered only for an assistant the
/// tenant's own Core holds, and only from that tenant's own policy.
pub(crate) async fn node_mode_status(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    RoutePath(node_id): RoutePath<String>,
    body: Result<Json<ModeStatusBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    match node_scope(&state.nodes, tenant.as_deref(), &node_id).await {
        Ok(()) => {}
        Err(code @ ("node_tenant_unavailable" | "node_store_unavailable")) => return reject(code),
        Err(_) => {
            let shared =
                node_share_agent(&state, tenant.as_deref(), &node_id, "agent.mode.status").await;
            if let Err(code) = shared {
                return reject(code);
            }
        }
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    if body.assistant_id.is_empty() {
        return reject("computer_agent_invalid_request");
    }
    let (mcp, config) = match tenant_mcp(&state, tenant.as_deref()).await {
        Ok(resolved) => resolved,
        Err(code) => return reject(code),
    };
    if mcp
        .assistant(session.client_id.clone(), body.assistant_id.clone())
        .await
        .is_err()
    {
        return reject("computer_agent_assistant_unknown");
    }
    let mode = state.agents.mode_for(
        tenant.as_deref(),
        Some(config.data_dir.as_path()),
        &body.assistant_id,
    );
    Json(json!({
        "assistantId": body.assistant_id,
        "mode": mode.label(),
        "nodeId": node_id
    }))
    .into_response()
}

/// The pending review queue.
///
/// Legacy Owner entry: only the Host Owner's own cards. A Member is refused here and uses
/// [`approvals_list_for_tenant`], so no old entry can ever show another tenant's review.
pub(crate) async fn approvals_list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ApprovalListBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    let items = state.agents.list_approvals(body.assistant_id.as_deref());
    Json(json!({"items": items})).into_response()
}

/// Tenant-scoped [`approvals_list`].
///
/// The tenant comes from the verified session alone: [`ApprovalListBody`] has no tenant
/// field and denies unknown fields, so a body can never widen or switch the queue. This is
/// the review queue of one tenant, so only pending cards are reported; the legacy Owner
/// entry above keeps reporting every status exactly as before.
///
/// The route owner wires this next to the legacy entry; keeping both published is what
/// makes that a one-line change instead of a re-implementation.
#[allow(dead_code)]
pub(crate) async fn approvals_list_for_tenant(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ApprovalListBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    let items = pending_approvals_json(
        &state.agents,
        tenant_of(&session),
        body.assistant_id.as_deref(),
    );
    Json(json!({"items": items})).into_response()
}

/// The tenant's pending cards, optionally narrowed to one assistant (a display filter, not
/// an authorization one: the tenant scope was already applied).
fn pending_approvals_json(
    agents: &AgentGrants,
    tenant_id: Option<&str>,
    assistant_id: Option<&str>,
) -> Vec<Value> {
    agents
        .list_pending_approvals_for_tenant(tenant_id)
        .into_iter()
        .filter(|item| assistant_id.is_none_or(|id| item["assistantId"].as_str() == Some(id)))
        .collect()
}

/// Answer one pending card.
///
/// Legacy Owner entry: the Host Owner's own cards only. A Member is refused here and uses
/// [`approvals_decide_for_tenant`].
#[allow(dead_code)]
pub(crate) async fn approvals_decide(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ApprovalDecisionBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Err(code) = owner_only(&session) {
        return reject(code);
    }
    approvals_decide_for_tenant(State(state), Extension(session), body).await
}

/// Tenant-scoped [`approvals_decide`].
///
/// The tenant comes from the verified session alone, and is compared before the card's
/// status, deadline and digest, so another tenant's id is answered exactly like an unknown
/// one. A card is consumed by its first decision; a replay is refused.
pub(crate) async fn approvals_decide_for_tenant(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    body: Result<Json<ApprovalDecisionBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let tenant = tenant_of(&session).map(str::to_owned);
    approvals_decide_in(&state, tenant.as_deref(), body)
}

fn approvals_decide_in(
    state: &WebState,
    tenant_id: Option<&str>,
    body: Result<Json<ApprovalDecisionBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    let approve = match body.decision.as_str() {
        "approve" => true,
        "deny" => false,
        _ => return reject("computer_agent_invalid_request"),
    };
    let run_scope = match body.scope.as_deref() {
        None | Some("once") => false,
        Some("run") if approve => true,
        _ => return reject("computer_agent_invalid_request"),
    };
    let Some(digest) = body.digest.as_deref() else {
        return reject("computer_agent_invalid_request");
    };
    match state.agents.resolve_approval_for_tenant(
        tenant_id,
        &body.approval_id,
        digest,
        approve,
        run_scope,
    ) {
        Ok(item) => Json(item).into_response(),
        Err(code) => reject(code),
    }
}

/// The private transport. It is deliberately **outside** the browser `authenticate`
/// middleware: the token is not a browser session and no general route accepts it. The
/// route still sits inside the existing Origin/Host boundary.
pub(crate) async fn rpc(
    State(state): State<WebState>,
    headers: HeaderMap,
    body: Result<Json<RpcBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return reject("computer_agent_invalid_request");
    };
    if body.request_id.is_empty()
        || body.request_id.len() > MAX_REQUEST_ID
        || !body
            .request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return rpc_error(&body.request_id, "computer_agent_invalid_request");
    }
    let Some(tool) = Tool::parse(&body.tool) else {
        return rpc_error(&body.request_id, "computer_agent_invalid_request");
    };
    let Some(token) = bearer(&headers) else {
        return rpc_error(&body.request_id, "computer_agent_grant_unknown");
    };
    let mut hasher = Sha256::new();
    hasher.update(b"loom-computer-agent-v1\0");
    hasher.update(token.as_bytes());
    let digest: [u8; 32] = hasher.finalize().into();
    let now = wall_clock();
    let Some(grant) = state.agents.find(&digest) else {
        return rpc_error(&body.request_id, "computer_agent_grant_unknown");
    };
    if let Err(code) = admit(&grant, &state.sessions) {
        // Owner logged out, grant expired or revoked: retire it now, before answering.
        let _ = try_retire(&state, &grant).await;
        return rpc_error(&body.request_id, code);
    }
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if origin != Some(grant.bridge_origin.as_str()) {
        return rpc_error(&body.request_id, "computer_agent_origin_denied");
    }
    if body.expected_config_digest != grant.authority.policy_version {
        // The bridge must echo the configuration the user reviewed. A newer Core
        // configuration never silently inherits an older grant.
        return rpc_error(&body.request_id, "computer_agent_digest_mismatch");
    }
    if let Err(code) = grant.authority.authorizes(tool) {
        return rpc_error(&body.request_id, code);
    }
    // Housekeeping is cheap because it only walks already-due grants.
    state.agents.retire_due(now).await;

    // Current member state, not the stamp recorded at grant time: a runtime switch, a
    // removed member or a new execution target revokes this grant before any OS call. This
    // is the gate that keeps a grant minted for Codex/DSH from serving after the member is
    // switched to Pi without the explicit opt-in.
    match admit_live_authority(grant.mcp.as_ref(), &grant).await {
        Ok(()) => {}
        // The member could not be read at all: fail closed without claiming a revocation.
        Err(code) if code == "computer_agent_assistant_unknown" => {
            return rpc_error(&body.request_id, code);
        }
        Err(code) => {
            let _ = try_retire(&state, &grant).await;
            return rpc_error(&body.request_id, code);
        }
    }

    // Current Core state, not the stored stamp: a Core-side disable, unassign or definition
    // replacement revokes an active grant before any OS call is admitted.
    match grant
        .mcp
        .server(grant.owner_id().to_owned(), grant.server_id())
        .await
    {
        Ok(Some(current)) => {
            if let Err(code) = server_authorizes(&current, &grant) {
                let _ = try_retire(&state, &grant).await;
                return rpc_error(&body.request_id, code);
            }
        }
        // The server is gone from the configuration, so the assistant no longer has this
        // tool at all.
        Ok(None) => {
            let _ = try_retire(&state, &grant).await;
            return rpc_error(&body.request_id, "computer_agent_grant_revoked");
        }
        // Unreadable configuration: fail closed without inventing a state.
        Err(code) => return rpc_error(&body.request_id, code),
    }

    // The explicit node share this grant was minted under, re-proved and audited before
    // anything touches the device. A revoked, expired or re-issued share ends the delegation
    // here instead of leaving a grant that looks active until its TTL, and the refusal is the
    // same one the matching computer route would give.
    let share = grant.share.clone().map(|proof| ShareAccess {
        state: state.clone(),
        proof,
    });
    if let Some(share) = &share {
        let tool_scope = match tool.required_scope() {
            Scope::View => ShareScope::View,
            Scope::Control => ShareScope::Control,
        };
        if let Err(code) = share.admit(tool_scope, "agent.tool") {
            // A ledger that cannot answer is not a revocation; anything else is.
            if !code.ends_with("_unavailable") {
                let _ = try_retire(&state, &grant).await;
            }
            return rpc_error(&body.request_id, share_code(code));
        }
    }

    // The device this call drives now: a node grant is re-bound to its node's current
    // connection generation, so a desktop that reconnected since the consent still serves
    // the same grant. Nothing here can move it to another node or machine.
    let computer = match current_target(&state, &grant).await {
        Ok(computer) => computer,
        Err(code) => return rpc_error(&body.request_id, code),
    };
    let browser = state.sessions.clone();
    let agents = state.agents.clone();
    let task = grant.clone();
    let request_id = body.request_id.clone();
    let call_id = request_id.clone();
    let arguments = body.arguments.clone();
    let permit = match computer.try_job() {
        Ok(permit) => permit,
        Err(code) => return rpc_error(&request_id, code),
    };
    let worker = Arc::clone(&computer);
    let outcome = tokio::time::timeout(
        RPC_DEADLINE,
        spawn_blocking(move || {
            // Bounded admission: a burst is refused instead of flooding the pool.
            let _permit = permit;
            run_call(Call {
                computer: &worker,
                browser: &browser,
                agents: Some(agents.as_ref()),
                grant: &task,
                tool,
                request_id: &call_id,
                arguments,
                share: share.as_ref(),
            })
        }),
    )
    .await;
    let failure = match outcome {
        Ok(Ok(Ok(value))) => {
            if let Err(code) = admit(&grant, &state.sessions) {
                // The owner left while the bytes were being produced: discard them and
                // fence the grant rather than returning a result nobody authorized.
                let _ = try_retire(&state, &grant).await;
                return rpc_error(&request_id, code);
            }
            return Json(json!({"ok": true, "requestId": request_id, "result": value}))
                .into_response();
        }
        Ok(Ok(Err(failure))) => failure,
        // A timeout or a panicking worker leaves an OS call we cannot account for.
        Ok(Err(_)) | Err(_) => Failure::fatal("computer_agent_input_unknown"),
    };
    // Fence and forget BEFORE answering, so a queued worker cannot survive this response:
    // the admission closure now refuses it and the session is invalidated. An unconfirmed
    // cleanup keeps the row, and the caller is told so; a failure that does not revoke (an
    // unconfirmed input) leaves the grant and its MCP entry alone.
    if settle_tool_failure(&computer, &state.agents, &grant, &failure)
        .await
        .is_err()
    {
        return rpc_error(&request_id, "computer_agent_cleanup_unconfirmed");
    }
    rpc_error(&request_id, failure.code)
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?;
    if value.len() > MAX_TOKEN_HEADER {
        return None;
    }
    let token = value.to_str().ok()?.strip_prefix("Bearer ")?;
    (token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| token.to_owned())
}

struct Failure {
    code: &'static str,
    revoke: bool,
}

/// Test-only: the code and the revoke flag, never the tool arguments.
#[cfg(test)]
impl std::fmt::Debug for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Failure")
            .field("code", &self.code)
            .field("revoke", &self.revoke)
            .finish_non_exhaustive()
    }
}

impl Failure {
    fn code(code: &'static str) -> Self {
        Self {
            code,
            revoke: false,
        }
    }
    fn fatal(code: &'static str) -> Self {
        Self { code, revoke: true }
    }
}

fn map_computer(code: &'static str) -> Failure {
    if code.starts_with("computer_agent_") {
        return Failure::code(code);
    }
    match code {
        "computer_human_control" => Failure::code("computer_agent_human_control"),
        "computer_control_held" | "computer_control_required" => {
            Failure::code("computer_agent_control_held")
        }
        "computer_lease_expired"
        | "computer_input_stale"
        | "computer_view_unknown"
        | "computer_view_limit" => Failure::code("computer_agent_view_unavailable"),
        "computer_device_mismatch" => Failure::code("computer_agent_device_mismatch"),
        // A share refusal is definitive: the owner withdrew (or re-issued) the delegation, so
        // the grant ends here instead of staying usable until its TTL.
        "computer_share_denied" => Failure::fatal("computer_agent_share_denied"),
        "computer_share_unavailable" => Failure::code("computer_agent_share_unavailable"),
        // An input-only view never produces a frame, and a view-only share never types.
        "computer_view_scope_denied" => Failure::code("computer_agent_scope_denied"),
        // An unconfirmed input is not a revocation: the physical lease was already fenced
        // inside `Computer::input_admitted` (expired control, burnt sequence, no replay),
        // and the grant with its MCP server stays for the next call.
        "computer_input_unknown" => Failure::code("computer_agent_input_unknown"),
        "computer_input_not_sent" | "node_offline" => Failure::code("computer_agent_node_offline"),
        "computer_busy" | "computer_throttled" => Failure::code("computer_agent_endpoint_busy"),
        "session_required" => Failure::code("computer_agent_owner_session_required"),
        "computer_consent_required" => Failure::code("computer_agent_consent_required"),
        _ => Failure::code("computer_agent_capture_failed"),
    }
}

/// One tool call: the request, the ambient references it may consult, and the explicit node
/// share it is bound to.
struct Call<'a> {
    computer: &'a Computer,
    browser: &'a Sessions,
    agents: Option<&'a AgentGrants>,
    grant: &'a Grant,
    tool: Tool,
    request_id: &'a str,
    arguments: Value,
    share: Option<&'a ShareAccess>,
}

/// The entry with no explicit share, so the Host's own screen and the node owner's own path
/// keep exactly their previous behaviour.
#[cfg(test)]
fn run_tool(
    computer: &Computer,
    browser: &Sessions,
    agents: Option<&AgentGrants>,
    grant: &Grant,
    tool: Tool,
    request_id: &str,
    arguments: Value,
) -> Result<Value, Failure> {
    run_call(Call {
        computer,
        browser,
        agents,
        grant,
        tool,
        request_id,
        arguments,
        share: None,
    })
}

fn run_call(call: Call<'_>) -> Result<Value, Failure> {
    // The proof is read before the call consumes the bundle, so the completion row can be
    // written whatever path the call took, including a `?` that abandoned it early.
    let share = call.share;
    let outcome = run_call_inner(call);
    // The admission recorded the `allow`; this records what actually happened, so a device
    // refusal after an admitted call is a `failed` row instead of a clean action.
    if let Some(share) = share {
        share.complete("agent.tool", outcome.is_ok());
    }
    outcome
}

fn run_call_inner(call: Call<'_>) -> Result<Value, Failure> {
    let Call {
        computer,
        browser,
        agents,
        grant,
        tool,
        request_id,
        arguments,
        share,
    } = call;
    // Independent authorization first: a view grant reaches no synthetic input even when
    // the rest of the grant is healthy.
    grant.authority.authorizes(tool).map_err(Failure::code)?;
    // First check: refuse early instead of taking the grant gate for nothing.
    admit(grant, browser).map_err(Failure::code)?;
    let mut run = grant.gate().map_err(Failure::code)?;
    // Second check under the grant gate: the first one may be arbitrarily old.
    admit(grant, browser).map_err(Failure::code)?;
    // Consumed before anything reaches the OS: a repeated id can never replay a
    // keystroke, and an ambiguous failure still burns the id. The ledger has its own lock
    // and this guard is scoped, so it is never held across the OS call below and never
    // taken while waiting for the run gate; lock order is always run gate -> receipts.
    {
        let mut receipts = grant
            .receipts
            .lock()
            .map_err(|_| Failure::code("computer_agent_endpoint_busy"))?;
        if receipts.seen.len() >= MAX_RECEIPTS {
            return Err(Failure::code("computer_agent_request_capacity"));
        }
        if !receipts.seen.insert(request_id.to_owned()) {
            return Err(Failure::code("computer_agent_request_replayed"));
        }
    }
    let view_id = ensure_view(computer, grant, browser, &mut run)?;
    // The physical boundary re-proves the grant *and* the explicit share with the device gate
    // held: once for a capture, and once immediately before an event reaches the OS.
    let view_guard = || {
        admit(grant, browser)?;
        share_check(share, ShareScope::View)
    };
    let control_guard = || {
        admit(grant, browser)?;
        share_check(share, ShareScope::Control)
    };
    match tool {
        Tool::Screenshot => {
            let frame = capture(computer, grant, browser, &view_id, &mut run, &view_guard)?;
            let png = base64::engine::general_purpose::STANDARD.encode(&frame.png);
            Ok(json!({
                "pngBase64": png,
                "width": frame.width,
                "height": frame.height,
                "originX": frame.bounds.x,
                "originY": frame.bounds.y,
                "screenWidth": frame.bounds.width,
                "screenHeight": frame.bounds.height,
                "scale": frame.scale,
                "capturedAt": frame.captured_at,
            }))
        }
        Tool::MouseClick | Tool::Wheel | Tool::Key | Tool::Text => {
            let (event, step) = event_and_step(tool, arguments)?;
            // A user takeover refuses the request before an approval card can
            // appear; otherwise the card would look actionable even though the
            // physical boundary must reject the input.
            if computer.human_control_active() {
                return Err(Failure::code("computer_agent_human_control"));
            }
            if let Some(agents) = agents {
                agents.wait_for_approval(grant, browser, tool, &event, step.as_deref())?;
            }
            // Approved or full-permission input still re-proves the live grant at the
            // physical boundary; a human takeover wins there even if it lands now.
            send(
                computer,
                grant,
                browser,
                &mut run,
                &view_id,
                event,
                &control_guard,
            )
        }
    }
}

fn ensure_view(
    computer: &Computer,
    grant: &Grant,
    browser: &Sessions,
    run: &mut RunState,
) -> Result<String, Failure> {
    if let Some(view) = &run.view_id {
        return Ok(view.clone());
    }
    admit(grant, browser).map_err(Failure::code)?;
    let value = computer
        .start_view_admitted(
            &grant.sessions,
            &grant.session,
            ViewBody {
                consent: true,
                device_id: grant.authority.device_id.clone(),
            },
            // Every grant's reviewed scope includes the capture tool (the legacy "control"
            // surface screenshots too), and the frame guard re-proves the share's View bit on
            // every capture anyway; what the view must carry is the share stamp, so a
            // superseded share and a revocation both refuse it.
            true,
            grant.share.as_ref().map(ShareStamp::of),
        )
        .map_err(map_computer)?;
    let view = value["viewId"]
        .as_str()
        .ok_or_else(|| Failure::code("computer_agent_view_unavailable"))?
        .to_owned();
    run.view_id = Some(view.clone());
    Ok(view)
}

fn capture(
    computer: &Computer,
    grant: &Grant,
    browser: &Sessions,
    view_id: &str,
    run: &mut RunState,
    guard: &dyn Fn() -> Result<(), &'static str>,
) -> Result<computer::Frame, Failure> {
    let stamp = grant.share.as_ref().map(ShareStamp::of);
    let attempt = computer.frame_admitted(
        &grant.sessions,
        &grant.session,
        FrameBody {
            view_id: view_id.to_owned(),
            consent: true,
        },
        stamp.as_ref(),
        guard,
    );
    match attempt {
        Ok((frame, _seq)) => Ok(frame),
        Err("computer_view_unknown") => {
            // A capture has no side effect, so re-creating the view is safe.
            run.view_id = None;
            let fresh = ensure_view(computer, grant, browser, run)?;
            computer
                .frame_admitted(
                    &grant.sessions,
                    &grant.session,
                    FrameBody {
                        view_id: fresh,
                        consent: true,
                    },
                    stamp.as_ref(),
                    guard,
                )
                .map(|(frame, _seq)| frame)
                .map_err(map_computer)
        }
        Err(code) => Err(map_computer(code)),
    }
}

fn ensure_control(
    computer: &Computer,
    grant: &Grant,
    browser: &Sessions,
    run: &mut RunState,
    view_id: &str,
    guard: &dyn Fn() -> Result<(), &'static str>,
) -> Result<(), Failure> {
    if run.control_id.is_some() {
        return Ok(());
    }
    admit(grant, browser).map_err(Failure::code)?;
    let stamp = grant.share.as_ref().map(ShareStamp::of);
    let value = computer
        .acquire_agent_admitted(
            &grant.sessions,
            &grant.session,
            ControlBody {
                view_id: view_id.to_owned(),
                device_id: grant.authority.device_id.clone(),
                consent: true,
                ttl_seconds: TOOL_CONTROL_TTL_SECONDS,
            },
            stamp.as_ref(),
            guard,
        )
        .map_err(map_computer)?;
    run.control_id = value["controlId"].as_str().map(str::to_owned);
    run.generation = value["generation"].as_u64().unwrap_or(0);
    if run.control_id.is_none() || run.generation == 0 {
        return Err(Failure::code("computer_agent_control_held"));
    }
    Ok(())
}

fn send(
    computer: &Computer,
    grant: &Grant,
    browser: &Sessions,
    run: &mut RunState,
    view_id: &str,
    event: EventBody,
    guard: &dyn Fn() -> Result<(), &'static str>,
) -> Result<Value, Failure> {
    ensure_control(computer, grant, browser, run, view_id, guard)?;
    let retry_event = clone_event(&event);
    let stamp = grant.share.as_ref().map(ShareStamp::of);
    let send_once = |run: &mut RunState, event: EventBody| -> Result<Value, &'static str> {
        let seq = run.seq_high.wrapping_add(1);
        run.seq_high = seq;
        let input = InputBody {
            view_id: view_id.to_owned(),
            control_id: run.control_id.clone().unwrap_or_default(),
            generation: run.generation,
            seq,
            consent: true,
            event,
        };
        computer
            .input_admitted(
                &grant.sessions,
                &grant.session,
                input,
                stamp.as_ref(),
                guard,
            )
            .map(|_| json!({"seq": seq}))
    };
    match send_once(run, event) {
        Ok(value) => Ok(value),
        Err("computer_control_required")
        | Err("computer_lease_expired")
        | Err("computer_input_stale") => {
            // These refusals are proven pre-OS: nothing was typed, and the sequence was
            // not consumed. Reacquiring is allowed only while the device is free; a human
            // holder is never stolen.
            run.control_id = None;
            ensure_control(computer, grant, browser, run, view_id, guard)?;
            send_once(run, retry_event).map_err(map_computer)
        }
        Err(code) => Err(map_computer(code)),
    }
}

fn clone_event(event: &EventBody) -> EventBody {
    EventBody {
        kind: event.kind,
        x: event.x,
        y: event.y,
        button: event.button,
        action: event.action,
        delta: event.delta,
        key: event.key,
        text: event.text.clone(),
    }
}

fn event_and_step(tool: Tool, arguments: Value) -> Result<(EventBody, Option<String>), Failure> {
    let invalid = || Failure::code("computer_agent_invalid_request");
    let empty = |kind: EventKind| EventBody {
        kind,
        x: None,
        y: None,
        button: None,
        action: None,
        delta: None,
        key: None,
        text: None,
    };
    match tool {
        Tool::MouseClick => {
            let args: ClickArgs = serde_json::from_value(arguments).map_err(|_| invalid())?;
            let step = normalized_step(&args.step).ok_or_else(invalid)?;
            let button: WireButton =
                serde_json::from_value(json!(args.button)).map_err(|_| invalid())?;
            Ok((
                EventBody {
                    x: Some(args.x),
                    y: Some(args.y),
                    button: Some(button),
                    action: Some(computer::WireAction::Click),
                    ..empty(EventKind::Pointer)
                },
                Some(step),
            ))
        }
        Tool::Wheel => {
            let args: WheelArgs = serde_json::from_value(arguments).map_err(|_| invalid())?;
            let step = normalized_step(&args.step).ok_or_else(invalid)?;
            Ok((
                EventBody {
                    x: Some(args.x),
                    y: Some(args.y),
                    delta: Some(args.delta),
                    ..empty(EventKind::Wheel)
                },
                Some(step),
            ))
        }
        Tool::Key => {
            let args: KeyArgs = serde_json::from_value(arguments).map_err(|_| invalid())?;
            let step = normalized_step(&args.step).ok_or_else(invalid)?;
            let key: WireKey = serde_json::from_value(json!(args.key)).map_err(|_| invalid())?;
            Ok((
                EventBody {
                    key: Some(key),
                    ..empty(EventKind::Key)
                },
                Some(step),
            ))
        }
        Tool::Text => {
            let args: TextArgs = serde_json::from_value(arguments).map_err(|_| invalid())?;
            let step = normalized_step(&args.step).ok_or_else(invalid)?;
            Ok((
                EventBody {
                    text: Some(args.text),
                    ..empty(EventKind::Text)
                },
                Some(step),
            ))
        }
        Tool::Screenshot => {
            let _: EmptyArgs = serde_json::from_value(arguments).map_err(|_| invalid())?;
            Err(invalid())
        }
    }
}

#[cfg(test)]
fn event_for(tool: Tool, arguments: Value) -> Result<EventBody, Failure> {
    event_and_step(tool, arguments).map(|(event, _step)| event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer::{Bounds, DeviceInfo, Frame, InputCommand};
    use std::sync::atomic::AtomicU64;
    use std::sync::mpsc;

    struct FakeMcp {
        digests: Mutex<Vec<String>>,
        calls: Mutex<Vec<(&'static str, Value)>>,
        /// What `assistant()` reports, i.e. the member as Core currently holds it.
        assistant: Mutex<AssistantInfo>,
        fail_enable: AtomicBool,
        fail_delete: AtomicBool,
        /// What `server()` reports. `None` means "absent from the configuration".
        current: Mutex<Option<ServerState>>,
    }

    impl FakeMcp {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                digests: Mutex::new((1..=16).map(|n| format!("{:064x}", n)).collect()),
                calls: Mutex::new(Vec::new()),
                assistant: Mutex::new(AssistantInfo {
                    // The real wire value of `AdapterKind::ClaudeCodeCli`.
                    adapter: "claude-code-cli".to_owned(),
                    removed: false,
                    target_local: true,
                }),
                fail_enable: AtomicBool::new(false),
                fail_delete: AtomicBool::new(false),
                current: Mutex::new(None),
            })
        }
        /// Publish what a later `server()` read sees, i.e. Core's current state.
        fn present(&self, enabled: bool, assigned: &[&str], definition: &str) {
            *self.current.lock().unwrap() = Some(ServerState {
                enabled,
                assigned: assigned.iter().map(|id| (*id).to_owned()).collect(),
                definition: definition.to_owned(),
            });
        }
        /// Publish what a later `assistant()` read sees: the reviewed member after the user
        /// changed its runtime, its execution target, or removed it.
        fn see_member(&self, adapter: &str, target_local: bool, removed: bool) {
            *self.assistant.lock().unwrap() = AssistantInfo {
                adapter: adapter.to_owned(),
                removed,
                target_local,
            };
        }
        fn next_digest(&self) -> String {
            let mut digests = self.digests.lock().unwrap();
            if digests.len() > 1 {
                digests.remove(0)
            } else {
                digests[0].clone()
            }
        }
        fn record(&self, name: &'static str, value: Value) {
            self.calls.lock().unwrap().push((name, value));
        }
        fn names(&self) -> Vec<&'static str> {
            self.calls.lock().unwrap().iter().map(|(n, _)| *n).collect()
        }
        fn serialized(&self) -> String {
            serde_json::to_string(&self.calls.lock().unwrap().clone()).unwrap()
        }
    }

    impl McpOps for FakeMcp {
        fn digest(&self, _owner: String) -> BoxFuture<'static, Result<String, &'static str>> {
            let value = self.next_digest();
            Box::pin(async move { Ok(value) })
        }
        fn assistant(
            &self,
            _owner: String,
            _agent_id: String,
        ) -> BoxFuture<'static, Result<AssistantInfo, &'static str>> {
            self.record("assistant", json!({}));
            let info = self.assistant.lock().unwrap().clone();
            Box::pin(async move { Ok(info) })
        }
        fn create(
            &self,
            _owner: String,
            digest: String,
            definition: String,
        ) -> BoxFuture<'static, Result<(String, String), &'static str>> {
            self.record(
                "create",
                json!({"digest": digest, "definition": definition}),
            );
            let next = self.next_digest();
            Box::pin(async move { Ok(("server-abc12345".to_owned(), next)) })
        }
        fn set_members(
            &self,
            _owner: String,
            digest: String,
            server_id: String,
            agent_id: String,
        ) -> BoxFuture<'static, Result<String, &'static str>> {
            self.record(
                "set_members",
                json!({"digest": digest, "serverId": server_id, "agentIds": [agent_id]}),
            );
            let next = self.next_digest();
            Box::pin(async move { Ok(next) })
        }
        fn set_enabled(
            &self,
            _owner: String,
            digest: String,
            server_id: String,
            enabled: bool,
        ) -> BoxFuture<'static, Result<String, &'static str>> {
            self.record(
                "set_enabled",
                json!({"digest": digest, "serverId": server_id, "enabled": enabled}),
            );
            let fail = self.fail_enable.load(Ordering::SeqCst);
            if !fail {
                // Core applies the write, so a later `server()` read must observe it.
                // `cleanup_mcp` re-reads after disabling and would otherwise see a still
                // enabled server and never reach `delete`.
                if let Some(state) = self.current.lock().unwrap().as_mut() {
                    state.enabled = enabled;
                }
            }
            let next = self.next_digest();
            Box::pin(async move {
                if fail {
                    return Err("computer_agent_mcp_unavailable");
                }
                Ok(next)
            })
        }
        fn delete(
            &self,
            _owner: String,
            digest: String,
            server_id: String,
        ) -> BoxFuture<'static, Result<(), &'static str>> {
            self.record("delete", json!({"digest": digest, "serverId": server_id}));
            let fail = self.fail_delete.load(Ordering::SeqCst);
            if !fail {
                // A confirmed delete removes the server from Core's configuration.
                *self.current.lock().unwrap() = None;
            }
            Box::pin(async move {
                if fail {
                    return Err("computer_agent_mcp_unavailable");
                }
                Ok(())
            })
        }
        fn server(
            &self,
            _owner: String,
            _server_id: String,
        ) -> BoxFuture<'static, Result<Option<ServerState>, &'static str>> {
            self.record("server", json!({}));
            let state = self
                .current
                .lock()
                .unwrap()
                .as_ref()
                .map(|state| ServerState {
                    enabled: state.enabled,
                    assigned: state.assigned.clone(),
                    definition: state.definition.clone(),
                });
            Box::pin(async move { Ok(state) })
        }
    }

    /// A provider that blocks inside `input` until the test releases it, so a second
    /// request really queues behind the physical gate.
    struct BlockingProvider {
        device: DeviceInfo,
        entered: Mutex<mpsc::Sender<()>>,
        proceed: Mutex<mpsc::Receiver<()>>,
        inputs: AtomicU64,
        captures: AtomicU64,
    }

    impl BlockingProvider {
        fn new(entered: mpsc::Sender<()>, proceed: mpsc::Receiver<()>) -> Arc<Self> {
            Arc::new(Self {
                device: DeviceInfo {
                    id: "sha256:blocking".to_owned(),
                    platform: "windows-gdi".to_owned(),
                    bounds: Bounds {
                        x: 0,
                        y: 0,
                        width: 1920,
                        height: 1080,
                    },
                },
                entered: Mutex::new(entered),
                proceed: Mutex::new(proceed),
                inputs: AtomicU64::new(0),
                captures: AtomicU64::new(0),
            })
        }
    }

    impl computer::Provider for BlockingProvider {
        fn info(&self) -> Result<DeviceInfo, computer::Failure> {
            Ok(self.device.clone())
        }
        fn capture(&self, _max_width: u32, _max_height: u32) -> Result<Frame, computer::Failure> {
            self.captures.fetch_add(1, Ordering::SeqCst);
            Ok(Frame {
                png: {
                    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
                    bytes.extend(std::iter::repeat_n(0x5a, 32));
                    bytes
                },
                width: 640,
                height: 480,
                bounds: self.device.bounds,
                scale: 0.33,
                captured_at: 1,
            })
        }
        fn input(&self, _command: &InputCommand) -> Result<(), computer::Failure> {
            let _ = self.entered.lock().unwrap().send(());
            let _ = self.proceed.lock().unwrap().recv();
            self.inputs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn release(&self) -> Result<(), computer::Failure> {
            // This fixture has no OS-held keys. The enclosing Computer input
            // gate still proves every deliberately blocked input has settled.
            Ok(())
        }
    }

    /// The authority every fixture grant is minted for: the Pi runtime, the one local
    /// device and the reviewed configuration digest.
    fn fixture_authority(owner: &Arc<Session>, permission: Scope) -> Authority {
        Authority {
            owner_id: owner.client_id.clone(),
            bot_id: "assistant-1".to_owned(),
            runtime: "pi".to_owned(),
            device_id: "sha256:blocking".to_owned(),
            permission,
            policy_version: "a".repeat(64),
        }
    }

    fn grant_for(
        browser: &Arc<Sessions>,
        owner: &Arc<Session>,
        expires_at: u64,
        revoked: bool,
    ) -> Arc<Grant> {
        grant_bound_to(browser, owner, None, None, expires_at, revoked)
    }

    /// The same fixture, bound to one tenant and (optionally) one paired node. `None` is the
    /// Host Owner tenant and the local screen, exactly as production records them.
    fn grant_bound_to(
        browser: &Arc<Sessions>,
        owner: &Arc<Session>,
        tenant: Option<&str>,
        node: Option<&str>,
        expires_at: u64,
        revoked: bool,
    ) -> Arc<Grant> {
        let administrator = crate::new_token().unwrap();
        let registry = Arc::new(Sessions::new(&administrator).unwrap());
        // `LoginFailure` deliberately has no `Debug`, so these cannot be `unwrap`ped.
        let generation = registry
            .authorize_login(&administrator)
            .expect("administrator login must be authorized");
        let (_, session) = registry
            .issue(generation, crate::new_token().unwrap())
            .expect("session must be issued");
        Arc::new(Grant {
            id: "g".repeat(64),
            surface: loom_protocol::computer::ComputerSurfaceV1::Physical,
            owner: owner.clone(),
            owner_sessions: browser.clone(),
            target: Arc::new(Computer::from_env()),
            node_id: node.map(str::to_owned),
            share: None,
            owner_tenant_id: tenant.map(str::to_owned),
            authority: fixture_authority(owner, Scope::Control),
            created_server_id: Mutex::new("server-abc12345".to_owned()),
            transport_origin: "http://127.0.0.1:8443".to_owned(),
            bridge_origin: "http://127.0.0.1:8443".to_owned(),
            digest: [7; 32],
            sessions: registry,
            session,
            token_path: None,
            pref_dir: None,
            // Fixture grants answer their assistant and server reads from this fake bridge; the
            // production path records the Core that actually holds the server.
            mcp: FakeMcp::new(),
            expires_at,
            pending: AtomicBool::new(false),
            revoked: AtomicBool::new(revoked),
            closed: AtomicBool::new(false),
            cleaned: AtomicBool::new(false),
            receipts: Mutex::new(Receipts {
                seen: HashSet::new(),
            }),
            expected_definition: Mutex::new(Some(fixture_definition(&"g".repeat(64)))),
            run: Mutex::new(RunState::default()),
        })
    }

    fn browser() -> (Arc<Sessions>, Arc<Session>, String) {
        let token = crate::new_token().unwrap();
        let sessions = Arc::new(Sessions::new(&token).unwrap());
        let (_, session) = sessions
            .login(&token)
            .expect("browser session must be issued");
        (sessions, session, token)
    }

    /// A computer whose provider never blocks; used by tests that only exercise
    /// revocation and cleanup bookkeeping.
    fn idle_computer() -> Arc<Computer> {
        let (entered, _entered_rx) = mpsc::channel();
        let (_proceed_tx, proceed) = mpsc::channel::<()>();
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| 1_800_000_000_000u64);
        Arc::new(Computer::with_test_provider(
            BlockingProvider::new(entered, proceed),
            clock,
        ))
    }

    /// One device id as a node offers it: a fresh `Computer` per connection generation.
    fn node_computer(id: &str) -> (Arc<Computer>, Arc<BlockingProvider>) {
        let (entered, _entered_rx) = mpsc::channel();
        let (_proceed_tx, proceed) = mpsc::channel::<()>();
        let mut provider = BlockingProvider::new(entered, proceed);
        Arc::get_mut(&mut provider).unwrap().device.id = id.to_owned();
        let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
        let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
            let clock = clock.clone();
            Arc::new(move || clock.load(Ordering::SeqCst))
        }));
        (computer, provider)
    }

    fn approval_event() -> EventBody {
        EventBody {
            kind: EventKind::Pointer,
            x: Some(20),
            y: Some(30),
            button: Some(WireButton::Left),
            action: Some(computer::WireAction::Click),
            delta: None,
            key: None,
            text: None,
        }
    }

    fn pending_approval(agents: &AgentGrants) -> Value {
        for _ in 0..100 {
            let items = agents.list_approvals(Some("assistant-1"));
            if let Some(item) = items.into_iter().find(|item| item["status"] == "pending") {
                return item;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        panic!("approval was not queued");
    }

    #[test]
    fn ask_mode_waits_for_a_decision_and_full_mode_does_not_queue() {
        let (browser, owner, _) = browser();
        let grant = grant_for(&browser, &owner, wall_clock() + 300_000, false);
        let agents = AgentGrants::for_test(FakeMcp::new());

        let waiting_agents = agents.clone();
        let waiting_grant = grant.clone();
        let waiting_browser = browser.clone();
        let waiter = std::thread::spawn(move || {
            waiting_agents.wait_for_approval(
                &waiting_grant,
                &waiting_browser,
                Tool::MouseClick,
                &approval_event(),
                Some("点击登录"),
            )
        });
        let item = pending_approval(&agents);
        assert_eq!(item["tool"], "mouse_click");
        assert_eq!(item["step"], "点击登录");
        assert_eq!(item["x"], 20);
        assert_eq!(item["y"], 30);
        assert_eq!(item["rect"]["w"], 32);
        let approval_id = item["approvalId"].as_str().unwrap().to_owned();
        let digest = item["digest"].as_str().unwrap().to_owned();
        assert_eq!(
            agents
                .decide_approval(&approval_id, &"0".repeat(64), true, false)
                .err(),
            Some("computer_agent_digest_mismatch")
        );
        let decided = agents
            .decide_approval(&approval_id, &digest, true, false)
            .unwrap();
        assert_eq!(decided["status"], "approved");
        match waiter.join().unwrap() {
            Ok(()) => {}
            Err(failure) => panic!("approved input was refused: {}", failure.code),
        }
        assert!(agents.list_approvals(Some("assistant-1")).is_empty());

        let waiting_agents = agents.clone();
        let waiting_grant = grant.clone();
        let waiting_browser = browser.clone();
        let waiter = std::thread::spawn(move || {
            waiting_agents.wait_for_approval(
                &waiting_grant,
                &waiting_browser,
                Tool::MouseClick,
                &approval_event(),
                Some("点击登录"),
            )
        });
        let item = pending_approval(&agents);
        let approval_id = item["approvalId"].as_str().unwrap().to_owned();
        let digest = item["digest"].as_str().unwrap().to_owned();
        agents
            .decide_approval(&approval_id, &digest, false, false)
            .unwrap();
        match waiter.join().unwrap() {
            Ok(()) => panic!("denied input was allowed"),
            Err(failure) => assert_eq!(failure.code, "computer_agent_approval_denied"),
        }

        let waiting_agents = agents.clone();
        let waiting_grant = grant.clone();
        let waiting_browser = browser.clone();
        let waiter = std::thread::spawn(move || {
            waiting_agents.wait_for_approval(
                &waiting_grant,
                &waiting_browser,
                Tool::MouseClick,
                &approval_event(),
                Some("点击登录"),
            )
        });
        let item = pending_approval(&agents);
        let approval_id = item["approvalId"].as_str().unwrap().to_owned();
        let digest = item["digest"].as_str().unwrap().to_owned();
        agents
            .decide_approval(&approval_id, &digest, true, true)
            .unwrap();
        assert!(waiter.join().unwrap().is_ok());
        assert!(
            agents
                .wait_for_approval(
                    &grant,
                    &browser,
                    Tool::MouseClick,
                    &approval_event(),
                    Some("点击登录")
                )
                .is_ok()
        );
        assert!(
            agents.list_approvals(Some("assistant-1")).is_empty(),
            "run-scope approval must answer later steps for this grant without a new card"
        );

        agents.set_mode("assistant-1", AgentControlMode::Full);
        assert!(
            agents
                .wait_for_approval(
                    &grant,
                    &browser,
                    Tool::MouseClick,
                    &approval_event(),
                    Some("点击登录")
                )
                .is_ok()
        );
        assert!(agents.list_approvals(Some("assistant-1")).is_empty());
    }

    /// Owner, A and B each get their own card, and each queue only ever shows its own. A
    /// tenant that guesses another tenant's approval id is answered exactly like an unknown
    /// id, and the card stays pending for the tenant that owns it.
    #[test]
    fn approvals_are_isolated_per_tenant_and_cross_tenant_guesses_are_unknown() {
        let (browser, owner, _) = browser();
        let agents = AgentGrants::for_test(FakeMcp::new());
        let expires = wall_clock() + 300_000;
        let owner_grant = grant_for(&browser, &owner, expires, false);
        let a_grant = grant_bound_to(
            &browser,
            &owner,
            Some("tenant-a"),
            Some("node-a"),
            expires,
            false,
        );
        let b_grant = grant_bound_to(
            &browser,
            &owner,
            Some("tenant-b"),
            Some("node-b"),
            expires,
            false,
        );

        let owner_id = agents
            .queue_approval(
                &owner_grant,
                Tool::MouseClick,
                &approval_event(),
                Some("owner"),
            )
            .expect("the Owner card must queue");
        let a_id = agents
            .queue_approval(&a_grant, Tool::MouseClick, &approval_event(), Some("a"))
            .expect("tenant A card must queue");
        let b_id = agents
            .queue_approval(&b_grant, Tool::MouseClick, &approval_event(), Some("b"))
            .expect("tenant B card must queue");

        // Each queue holds exactly its own card, with the grant's node inherited.
        let owner_items = agents.list_pending_approvals_for_tenant(None);
        assert_eq!(owner_items.len(), 1);
        assert_eq!(owner_items[0]["approvalId"], owner_id);
        assert_eq!(owner_items[0]["ownerTenantId"], Value::Null);
        assert_eq!(owner_items[0]["nodeId"], Value::Null);

        let a_items = agents.list_pending_approvals_for_tenant(Some("tenant-a"));
        assert_eq!(a_items.len(), 1);
        assert_eq!(a_items[0]["approvalId"], a_id);
        assert_eq!(a_items[0]["ownerTenantId"], "tenant-a");
        assert_eq!(a_items[0]["nodeId"], "node-a");

        let b_items = agents.list_pending_approvals_for_tenant(Some("tenant-b"));
        assert_eq!(b_items.len(), 1);
        assert_eq!(b_items[0]["approvalId"], b_id);
        assert_eq!(b_items[0]["nodeId"], "node-b");

        // The legacy Owner entry shows the Owner's card and never a Member's.
        let legacy = agents.list_approvals(None);
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0]["approvalId"], owner_id);

        let a_digest = a_items[0]["digest"].as_str().unwrap().to_owned();
        // Another tenant guessing the id — even with the right digest — learns and changes
        // nothing, and the Owner guessing a member id is refused the same way.
        assert_eq!(
            agents
                .resolve_approval_for_tenant(Some("tenant-b"), &a_id, &a_digest, true, false)
                .err(),
            Some("computer_agent_approval_unknown")
        );
        assert_eq!(
            agents
                .resolve_approval_for_tenant(None, &a_id, &a_digest, true, false)
                .err(),
            Some("computer_agent_approval_unknown")
        );
        assert_eq!(
            agents
                .resolve_approval_for_tenant(Some("tenant-b"), &a_id, &"0".repeat(64), false, false)
                .err(),
            Some("computer_agent_approval_unknown"),
            "the tenant fence is decided before the digest"
        );
        assert_eq!(
            agents
                .list_pending_approvals_for_tenant(Some("tenant-a"))
                .len(),
            1,
            "a refused cross-tenant decision must not consume another tenant's card"
        );

        // Each tenant answers its own card, independently.
        let decided = agents
            .resolve_approval_for_tenant(Some("tenant-a"), &a_id, &a_digest, true, false)
            .expect("tenant A must answer its own card");
        assert_eq!(decided["status"], "approved");
        // The card is decided, not free to be decided again. (No waiting request consumes it
        // here, so the row is still present and the answer is `decided`, not `unknown`.)
        assert_eq!(
            agents
                .resolve_approval_for_tenant(Some("tenant-a"), &a_id, &a_digest, true, false)
                .err(),
            Some("computer_agent_approval_decided"),
            "a decided card is not a second authorization"
        );
        let b_digest = b_items[0]["digest"].as_str().unwrap().to_owned();
        let decided = agents
            .resolve_approval_for_tenant(Some("tenant-b"), &b_id, &b_digest, false, false)
            .expect("tenant B must answer its own card");
        assert_eq!(decided["status"], "denied");
        assert!(
            agents
                .list_pending_approvals_for_tenant(Some("tenant-a"))
                .is_empty()
        );
        assert!(
            agents
                .list_pending_approvals_for_tenant(Some("tenant-b"))
                .is_empty()
        );
        assert_eq!(
            agents.list_pending_approvals_for_tenant(None).len(),
            1,
            "neither member's decision may touch the Owner's card"
        );
        let owner_digest = owner_items[0]["digest"].as_str().unwrap().to_owned();
        let decided = agents
            .resolve_approval_for_tenant(None, &owner_id, &owner_digest, true, false)
            .expect("the Owner must answer its own card");
        assert_eq!(decided["status"], "approved");
    }

    /// One card is one decision: a repeat is refused, and once the waiting request consumes
    /// the approval the id is gone instead of being reusable.
    #[test]
    fn an_approval_is_consumed_exactly_once() {
        let (browser, owner, _) = browser();
        let agents = AgentGrants::for_test(FakeMcp::new());
        let grant = grant_bound_to(
            &browser,
            &owner,
            Some("tenant-a"),
            Some("node-a"),
            wall_clock() + 300_000,
            false,
        );

        let waiting_agents = agents.clone();
        let waiting_grant = grant.clone();
        let waiting_browser = browser.clone();
        let waiter = std::thread::spawn(move || {
            waiting_agents.wait_for_approval(
                &waiting_grant,
                &waiting_browser,
                Tool::MouseClick,
                &approval_event(),
                Some("点击登录"),
            )
        });
        let item = {
            let mut found = None;
            for _ in 0..200 {
                if let Some(item) = agents
                    .list_pending_approvals_for_tenant(Some("tenant-a"))
                    .into_iter()
                    .next()
                {
                    found = Some(item);
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            found.expect("the tenant's approval was not queued")
        };
        let approval_id = item["approvalId"].as_str().unwrap().to_owned();
        let digest = item["digest"].as_str().unwrap().to_owned();
        assert_eq!(
            agents
                .resolve_approval_for_tenant(Some("tenant-a"), &approval_id, &digest, true, false)
                .expect("the owning tenant must be able to approve")["status"],
            "approved"
        );
        assert!(
            waiter.join().unwrap().is_ok(),
            "the approved input must be admitted exactly once"
        );
        assert_eq!(
            agents
                .resolve_approval_for_tenant(Some("tenant-a"), &approval_id, &digest, true, false)
                .err(),
            Some("computer_agent_approval_unknown"),
            "a consumed card must not be replayable"
        );
    }

    /// `Some(_)` is always a Member tenant: it never reaches this Host's own screen, while
    /// the Owner tenant keeps the local desktop.
    #[test]
    fn a_member_tenant_never_controls_the_host_local_desktop() {
        let (browser, owner, _) = browser();
        let agents = AgentGrants::for_test(FakeMcp::new());
        let expires = wall_clock() + 60_000;
        // The shape a Member must never be able to mint or drive: a tenant-bound grant with
        // no paired node, i.e. the Host's own screen.
        let member_local = grant_bound_to(&browser, &owner, Some("tenant-a"), None, expires, false);
        assert_eq!(
            admit(&member_local, &browser).err(),
            Some("computer_agent_tenant_local_denied")
        );
        let computer = idle_computer();
        let failure = run_tool(
            &computer,
            &browser,
            Some(&agents),
            &member_local,
            Tool::Screenshot,
            "req-member-local",
            json!({}),
        )
        .expect_err("a Member must not capture the Host screen");
        assert_eq!(failure.code, "computer_agent_tenant_local_denied");

        // The Owner tenant keeps the very same shape.
        let owner_local = grant_for(&browser, &owner, expires, false);
        assert_eq!(admit(&owner_local, &browser), Ok(()));
    }

    /// The tenant is derived from the verified session alone: a member session maps to its
    /// own id, the Owner session to `None`, and an explicit tenant entry cannot claim either
    /// one with the wrong session.
    #[test]
    fn a_member_session_maps_to_its_own_tenant_and_the_owner_to_none() {
        let token = crate::new_token().unwrap();
        let sessions = Arc::new(Sessions::new(&token).unwrap());
        let (_, owner) = sessions
            .login(&token)
            .expect("the Owner session must be issued");
        assert_eq!(tenant_of(&owner), None);

        let generation = sessions
            .authorize_login(&token)
            .expect("issue must be authorized");
        let member = crate::auth::CloudUser {
            id: "tenant-a".to_owned(),
            display_name: "tenant-a".to_owned(),
            role: crate::auth::CloudRole::Member,
        };
        let (_, member_session) = sessions
            .issue_cloud(generation, crate::new_token().unwrap(), &member)
            .expect("a member session must be issued");
        assert_eq!(tenant_of(&member_session), Some("tenant-a"));
        assert_eq!(
            tenant_local_allowed(tenant_of(&member_session)),
            Err("computer_tenant_local_denied")
        );
        assert_eq!(tenant_local_allowed(None), Ok(()));

        // The explicit tenant entries re-check their argument against the same session, so
        // no caller can name a tenant the session does not hold.
        assert_eq!(tenant_checked(&owner, None), Ok(()));
        assert_eq!(
            tenant_checked(&owner, Some("tenant-a")),
            Err("computer_agent_tenant_mismatch")
        );
        assert_eq!(tenant_checked(&member_session, Some("tenant-a")), Ok(()));
        assert_eq!(
            tenant_checked(&member_session, None),
            Err("computer_agent_tenant_mismatch"),
            "a Member can never act as the Owner tenant"
        );
        assert_eq!(
            tenant_checked(&member_session, Some("tenant-b")),
            Err("computer_agent_tenant_mismatch"),
            "a Member can never act as another Member's tenant"
        );
    }

    /// One browser session inside one Member tenant, on its own registry.
    fn member_session(tenant: &str) -> (Arc<Sessions>, Arc<Session>) {
        let token = crate::new_token().unwrap();
        let sessions = Arc::new(Sessions::new(&token).unwrap());
        let generation = sessions
            .authorize_login(&token)
            .expect("issue must be authorized");
        let member = crate::auth::CloudUser {
            id: tenant.to_owned(),
            display_name: tenant.to_owned(),
            role: crate::auth::CloudRole::Member,
        };
        let (_, session) = sessions
            .issue_cloud(generation, crate::new_token().unwrap(), &member)
            .expect("a member session must be issued");
        (sessions, session)
    }

    /// A fixture grant registered under its own digest and public id, so several grants can
    /// coexist in the one registry the node routes read.
    fn grant_registered(
        browser: &Arc<Sessions>,
        owner: &Arc<Session>,
        tenant: Option<&str>,
        node: Option<&str>,
        marker: u8,
    ) -> Arc<Grant> {
        let mut grant = grant_bound_to(browser, owner, tenant, node, wall_clock() + 60_000, false);
        let hex = format!("{marker:02x}");
        {
            let grant = Arc::get_mut(&mut grant).expect("the fixture holds the only reference");
            grant.id = hex.repeat(32);
            grant.digest = [marker; 32];
        }
        grant
    }

    /// The node routes read and revoke exactly one tenant's grant on exactly one node. Another
    /// node of the same tenant, the Owner's own node grant and another tenant's grant are all
    /// absent, so the revoke selector answers exactly like an id this Host never minted.
    #[test]
    fn node_scoped_grants_are_isolated_by_tenant_node_and_session() {
        let agents = AgentGrants::for_test(FakeMcp::new());
        let (owner_browser, owner, _) = browser();
        let (a_browser, member_a) = member_session("tenant-a");
        let (b_browser, member_b) = member_session("tenant-b");
        let now = wall_clock();
        let a = grant_registered(
            &a_browser,
            &member_a,
            Some("tenant-a"),
            Some("node-1"),
            0x11,
        );
        let b = grant_registered(
            &b_browser,
            &member_b,
            Some("tenant-b"),
            Some("node-1"),
            0x22,
        );
        let owner_grant = grant_registered(&owner_browser, &owner, None, Some("node-1"), 0x33);
        let a_other_node = grant_registered(
            &a_browser,
            &member_a,
            Some("tenant-a"),
            Some("node-2"),
            0x44,
        );
        for grant in [&a, &b, &owner_grant, &a_other_node] {
            agents.publish(grant.clone());
        }
        let select = |client: &str, tenant: Option<&str>, node: &str| -> Vec<String> {
            agents
                .owned_on_node(client, tenant, node, now)
                .iter()
                .map(|grant| grant.id.clone())
                .collect()
        };
        // Each caller sees exactly its own row on its own node.
        assert_eq!(
            select(&member_a.client_id, Some("tenant-a"), "node-1"),
            vec![a.id.clone()]
        );
        assert_eq!(
            select(&member_b.client_id, Some("tenant-b"), "node-1"),
            vec![b.id.clone()]
        );
        assert_eq!(
            select(&owner.client_id, None, "node-1"),
            vec![owner_grant.id.clone()]
        );
        assert_eq!(
            select(&member_a.client_id, Some("tenant-a"), "node-2"),
            vec![a_other_node.id.clone()]
        );
        // The same node read as the Owner, or another tenant, is empty — a wrong guess is not
        // an existence oracle, and the revoke selector therefore answers `grant_unknown`.
        assert!(select(&member_a.client_id, None, "node-1").is_empty());
        assert!(select(&member_a.client_id, Some("tenant-b"), "node-1").is_empty());
        assert!(select(&member_b.client_id, Some("tenant-a"), "node-1").is_empty());
        assert!(
            agents
                .owned_on_node(&member_a.client_id, Some("tenant-a"), "node-1", now)
                .iter()
                .all(|grant| grant.id != b.id && grant.id != owner_grant.id),
            "another tenant's grant is never selectable through this node"
        );
        // A grant on the Host's own screen has no node and belongs to no node route.
        let local = grant_registered(&owner_browser, &owner, None, None, 0x55);
        agents.publish(local.clone());
        assert!(
            agents
                .owned_on_node(&owner.client_id, None, "node-1", now)
                .iter()
                .all(|grant| grant.id != local.id)
        );
    }

    /// A tenant's approval policy is its own: the same assistant id answers differently per
    /// tenant, and one tenant's `full` never reaches another tenant or the Owner.
    #[test]
    fn tenant_control_modes_never_cross_tenants_or_the_owner() {
        let agents = AgentGrants::for_test(FakeMcp::new());
        agents.set_mode_for(Some("tenant-a"), "assistant-1", AgentControlMode::Full);
        assert_eq!(
            agents.mode_for(Some("tenant-a"), None, "assistant-1"),
            AgentControlMode::Full
        );
        assert_eq!(
            agents.mode_for(Some("tenant-b"), None, "assistant-1"),
            AgentControlMode::Ask
        );
        assert_eq!(
            agents.mode_for(None, None, "assistant-1"),
            AgentControlMode::Ask
        );
        // The legacy Owner entry reads only the Owner's own answer.
        assert_eq!(agents.mode("assistant-1"), AgentControlMode::Ask);
        agents.set_mode("assistant-1", AgentControlMode::Ask);
        assert_eq!(
            agents.mode_for(Some("tenant-a"), None, "assistant-1"),
            AgentControlMode::Full
        );
        // A directory that carries no policy answers the memory value, and a tenant with
        // nothing recorded answers `ask` instead of borrowing the Owner's file.
        assert_eq!(
            agents.mode_for(
                Some("tenant-a"),
                Some(std::path::Path::new("/nonexistent-prefs")),
                "assistant-1"
            ),
            AgentControlMode::Full
        );
        assert_eq!(
            agents.mode_for(
                Some("tenant-c"),
                Some(std::path::Path::new("/nonexistent-prefs")),
                "assistant-1"
            ),
            AgentControlMode::Ask
        );
    }

    /// A Member's token directory is admitted on the request path, where a **live** grant of the
    /// same tenant already owns its `grant-*` token file there. Admitting it must therefore never
    /// enumerate or delete anything: a sweep would revoke a running grant's bridge token.
    #[test]
    fn admitting_a_tenant_token_root_never_deletes_a_live_token() {
        let root = std::env::temp_dir().join(format!(
            "loom-tenant-token-root-{}",
            crate::new_token().unwrap()
        ));
        // Created through the private-storage admission, as the Host would create it.
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let live = root.join(format!("{TOKEN_PREFIX}live"));
        std::fs::write(&live, b"token").unwrap();
        // Twice on purpose: every later request must be just as harmless as the first.
        admit_tenant_token_root(&root).unwrap();
        admit_tenant_token_root(&root).unwrap();
        assert_eq!(std::fs::read(&live).unwrap(), b"token");
        assert!(live.exists(), "a live grant token must survive admission");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Every node-scoped handler derives the tenant from the Session and proves the node scope
    /// before it interprets a request body, so a foreign node is refused unanswered. The bridge,
    /// transport and sweep paths are pinned to the grant's own Core in the same way: a Member's
    /// grant is never read, written or cleaned up through this Host's Owner Core.
    #[test]
    fn node_agent_handlers_prove_the_scope_first_and_never_reach_the_owner_core() {
        let source = include_str!("computer_agent.rs");
        for handler in [
            "pub(crate) async fn node_grant",
            "pub(crate) async fn node_list",
            "pub(crate) async fn node_revoke",
            "pub(crate) async fn node_set_mode",
            "pub(crate) async fn node_mode_status",
        ] {
            let rest = source
                .split(handler)
                .nth(1)
                .unwrap_or_else(|| panic!("{handler} must exist"));
            // One handler only: the next definition is not part of this body.
            let body = rest.split("\npub(crate) async fn ").next().unwrap();
            let tenant = body
                .find("tenant_of(&session)")
                .unwrap_or_else(|| panic!("{handler} derives its tenant from the Session"));
            let scope = body
                .find("node_scope(")
                .unwrap_or_else(|| panic!("{handler} proves the node scope"));
            assert!(
                tenant < scope,
                "{handler} derives the Session tenant before the node check"
            );
            for read in ["Json(body)", "Json(mut body)"] {
                if let Some(at) = body.find(read) {
                    assert!(
                        scope < at,
                        "{handler} must not read a body before the node scope"
                    );
                }
            }
            assert!(
                !body.contains("owner_only("),
                "{handler} is tenant-scoped, never Owner-gated"
            );
        }
        // A member bridge is the member's own Core; there is no fallback to the Owner's.
        let member_host = source
            .split("async fn tenant_grant_host")
            .nth(1)
            .unwrap()
            .split("async fn tenant_mcp")
            .next()
            .unwrap();
        assert!(member_host.contains("McpHost::Tenant"));
        assert!(
            !member_host.contains("state.agents.mcp"),
            "a member bridge never falls back to the Host Owner's Core"
        );
        // The tool transport, the sweep and the revoke path all use the grant's own bridge.
        let rpc = source
            .split("pub(crate) async fn rpc(")
            .nth(1)
            .unwrap()
            .split("\nfn bearer(")
            .next()
            .unwrap();
        assert!(rpc.contains("grant.mcp"));
        assert!(
            !rpc.contains("state.agents.mcp"),
            "the tool transport never reads a grant through the Owner's Core"
        );
        let sweep = source
            .split("async fn retire_due")
            .nth(1)
            .unwrap()
            .split("\nfn token_file_path")
            .next()
            .unwrap();
        assert!(sweep.contains("&grant.mcp"));
        assert!(!sweep.contains("&self.mcp"));
        let approvals = source
            .split("fn queue_approval(")
            .nth(1)
            .unwrap()
            .split("let now = wall_clock();")
            .next()
            .unwrap();
        assert!(approvals.contains("mode_for("));
        assert!(approvals.contains("grant.pref_dir.as_deref()"));
        assert!(
            !approvals.contains("self.mode("),
            "one tenant's approval policy never answers for another tenant"
        );
        // The tenant token root is admitted, never swept: this runs while grants are alive.
        let tenant_config = source
            .split("fn tenant_config(")
            .nth(1)
            .unwrap()
            .split("\n/// Admit this bridge's own private token directory")
            .next()
            .unwrap();
        assert!(tenant_config.contains("admit_tenant_token_root("));
        assert!(
            !tenant_config.contains("read_dir"),
            "the request path never enumerates the tenant token root"
        );
        assert!(
            !tenant_config.contains("remove_file"),
            "the request path never deletes a live tenant token"
        );
        let admission = source
            .split("fn admit_tenant_token_root(")
            .nth(1)
            .unwrap()
            .split("\n}\n")
            .next()
            .unwrap();
        assert!(admission.contains("prepare_private_directory"));
        assert!(!admission.contains("read_dir"));
        assert!(!admission.contains("remove_file"));
    }

    /// The node scope is the registry's own ownership decision, so the real `Hub` is the
    /// fixture: two nodes are paired through the public pairing API into a real node store and
    /// the real durable ownership side table. A Member's node is admitted for that Member
    /// alone, the Owner's for the Owner alone, and every other combination answers the same
    /// `node_not_found` an id this Host never paired produces.
    #[tokio::test]
    async fn a_node_scope_admits_only_the_sessions_own_tenant_node() {
        use std::net::{IpAddr, Ipv4Addr};
        let root = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "loom-node-agent-scope-{}",
                crate::new_token().unwrap()
            ));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let data_dir = root.join("data");
        // The durable ownership side table and the node database both live here, so the
        // directory is admitted privately exactly as the Host admits its own data directory.
        loom_core::platform::prepare_private_directory(&data_dir).unwrap();
        // A real Core owns the node schema the registry writes into. Nothing here reaches a
        // module-private test hook: the pairing below is the production public path.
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
        let runner = tokio::spawn(runner.run());
        tokio::time::timeout(Duration::from_secs(60), core.wait_ready())
            .await
            .expect("the node fixture Core must become ready")
            .unwrap();
        let (sessions, _owner, _token) = browser();
        let hub = crate::nodes::Hub::start(
            sessions,
            loom_core::execution_node::NodeStore::open(&data_dir.join("loom.sqlite")).unwrap(),
        );
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let (code, _ttl) = hub
            .create_pairing_ticket_for_tenant(Some("tenant-a"))
            .await
            .expect("a member pairing ticket must be minted");
        let member_node = hub
            .redeem_pairing_ticket_for_tenant(Some("tenant-a"), &code, peer)
            .await
            .expect("the member node must pair")
            .node_id;
        let (code, _ttl) = hub
            .create_pairing_ticket_for_tenant(None)
            .await
            .expect("an Owner pairing ticket must be minted");
        let owner_node = hub
            .redeem_pairing_ticket_for_tenant(None, &code, peer)
            .await
            .expect("the Owner node must pair")
            .node_id;
        // Its own node, for its own tenant only.
        assert_eq!(
            node_scope(&hub, Some("tenant-a"), &member_node).await,
            Ok(())
        );
        assert_eq!(node_scope(&hub, None, &owner_node).await, Ok(()));
        // The Owner's node is not a Member's, and a Member's node is not the Owner's.
        assert_eq!(
            node_scope(&hub, Some("tenant-a"), &owner_node).await,
            Err("node_not_found")
        );
        assert_eq!(
            node_scope(&hub, None, &member_node).await,
            Err("node_not_found")
        );
        // Another Member tenant, an id this Host never paired, and a malformed id all answer
        // the same refusal.
        assert_eq!(
            node_scope(&hub, Some("tenant-b"), &member_node).await,
            Err("node_not_found")
        );
        assert_eq!(
            node_scope(
                &hub,
                Some("tenant-a"),
                "member-00000000000000000000000000000000"
            )
            .await,
            Err("node_not_found")
        );
        assert_eq!(
            node_scope(&hub, Some("tenant-a"), "bad/id").await,
            Err("node_not_found")
        );
        // Revoking the node takes the whole scope away from its own tenant too.
        let _revoked = hub
            .revoke_node_for_tenant(Some("tenant-a"), &member_node)
            .await
            .expect("its own tenant may revoke the node");
        assert_eq!(
            node_scope(&hub, Some("tenant-a"), &member_node).await,
            Err("node_not_found")
        );
        runner.abort();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn human_takeover_is_refused_before_an_approval_is_queued() {
        let (entered_tx, _entered_rx) = mpsc::channel();
        let (_proceed_tx, proceed) = mpsc::channel::<()>();
        let provider = BlockingProvider::new(entered_tx, proceed);
        let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
        let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
            let clock = clock.clone();
            Arc::new(move || clock.load(Ordering::SeqCst))
        }));
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let agents = AgentGrants::for_test(FakeMcp::new());
        let view = computer
            .start_view(
                &sessions,
                &owner,
                ViewBody {
                    consent: true,
                    device_id: "sha256:blocking".to_owned(),
                },
            )
            .expect("human view must open");
        computer
            .acquire(
                &sessions,
                &owner,
                ControlBody {
                    view_id: view["viewId"].as_str().unwrap().to_owned(),
                    device_id: "sha256:blocking".to_owned(),
                    consent: true,
                    ttl_seconds: 30,
                },
            )
            .expect("human takeover must acquire the device");

        let failure = run_tool(
            &computer,
            &sessions,
            Some(&agents),
            &grant,
            Tool::MouseClick,
            "req-human-before-approval",
            json!({"x": 100, "y": 100, "button": "left", "step": "点击屏幕"}),
        )
        .expect_err("human control must refuse the assistant input");
        assert_eq!(failure.code, "computer_agent_human_control");
        assert!(agents.list_approvals(Some("assistant-1")).is_empty());
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn trusted_origins_are_literal_loopback_on_this_port() {
        assert_eq!(
            loopback_origin("http://127.0.0.1:8443", 8443).as_deref(),
            Some("http://127.0.0.1:8443")
        );
        for rejected in [
            "http://127.0.0.1:9999",
            "http://example.com:8443",
            "http://user@127.0.0.1:8443",
            "http://127.0.0.1:8443/path",
            "http://127.0.0.1:8443?a=1",
            "http://127.0.0.1:8443#frag",
            "ftp://127.0.0.1:8443",
        ] {
            assert!(loopback_origin(rejected, 8443).is_none(), "{rejected}");
        }
    }

    #[test]
    fn digests_are_read_from_core_views_or_rejected() {
        // The only digest Core reports is `sha256:` plus 64 lowercase hex characters
        // (`mcp.rs:1909`), and the string is kept byte for byte.
        let canonical = format!("sha256:{}", "0f".repeat(32));
        for accepted in [
            // The flat `McpConfigView` that `mcp.config.get` returns.
            json!({"configDigest": canonical.clone()}),
            json!({"configDigest": canonical.clone(), "servers": []}),
            // The wrapped `McpMutationResult` shape keeps the same value reachable.
            json!({"config": {"configDigest": canonical.clone()}}),
        ] {
            assert_eq!(
                config_digest(&accepted).as_deref(),
                Some(canonical.as_str()),
                "{accepted}"
            );
        }
        assert_eq!(
            canonical_digest(&canonical).as_deref(),
            Some(canonical.as_str())
        );
        for rejected in [
            json!({}),
            json!({"configDigest": ""}),
            json!({"configDigest": "sha256:"}),
            // short, long, uppercase, non-hex and a wrong prefix are not Core digests.
            json!({"configDigest": format!("sha256:{}", "0f".repeat(31))}),
            json!({"configDigest": format!("sha256:{}", "0f".repeat(33))}),
            json!({"configDigest": format!("sha256:{}", "0F".repeat(32))}),
            json!({"configDigest": format!("sha256:{}", "zz".repeat(32))}),
            json!({"configDigest": format!("md5:{}", "0f".repeat(32))}),
            json!({"configDigest": format!("sha256-{}", "0f".repeat(32))}),
            // Core's unreadable-configuration sentinels name no reviewed revision.
            json!({"configDigest": "sha256:missing-mcp-config"}),
            json!({"configDigest": "sha256:invalid-file-type"}),
            json!({"configDigest": "sha256:oversize-1048577"}),
            json!({"configDigest": "not-hex"}),
            json!({"configDigest": 7}),
        ] {
            assert!(config_digest(&rejected).is_none(), "{rejected}");
        }
    }

    #[test]
    fn assistant_admission_requires_a_known_local_runtime() {
        let local = |adapter: &str| AssistantInfo {
            adapter: adapter.to_owned(),
            removed: false,
            target_local: true,
        };
        // The real `AdapterKind` wire values (kebab-case). The Pi family is accepted;
        // `claude-code-cli` is refused by product policy (see the next test).
        for adapter in ["codex-cli", "deepseek-harness"] {
            assert!(assistant_admissible(&local(adapter)).is_ok(), "{adapter}");
            assert!(runtime_supported(adapter), "{adapter}");
        }
        // Pi stays closed until the instance opts in.
        assert_eq!(
            assistant_admissible(&local("pi")).unwrap_err(),
            "computer_agent_runtime_unsupported"
        );
        // Snake_case spellings are *not* wire values and must not be accepted.
        for adapter in [
            "claude-code-cli",
            "claude_code_cli",
            "codex_cli",
            "deepseek_harness",
            "dsh",
            "gemini-cli",
            "opencode-cli",
            "",
        ] {
            assert!(!runtime_supported(adapter), "{adapter}");
            assert_eq!(
                assistant_admissible(&local(adapter)).unwrap_err(),
                "computer_agent_runtime_unsupported",
                "{adapter}"
            );
        }
        assert_eq!(
            assistant_admissible(&AssistantInfo {
                adapter: "codex-cli".to_owned(),
                removed: true,
                target_local: true,
            })
            .unwrap_err(),
            "computer_agent_assistant_removed"
        );
        assert_eq!(
            assistant_admissible(&AssistantInfo {
                adapter: "codex-cli".to_owned(),
                removed: false,
                target_local: false,
            })
            .unwrap_err(),
            "computer_agent_target_unsupported"
        );
        // An unknown member shape (no adapter, no target) is never assumed local.
        let info = assistant_from_member(
            &json!({"agentId": "a"}),
            Err("computer_agent_mcp_unavailable"),
        );
        assert_eq!(
            assistant_admissible(&info).unwrap_err(),
            "computer_agent_runtime_unsupported"
        );
    }

    /// The Pi toolchain is opened only by the existing explicit opt-in, and Claude computer
    /// use stays refused: the Claude runtime switch re-enables channel-endpoint Claude runs
    /// for manual testing, never a desktop grant.
    #[test]
    fn pi_needs_the_explicit_opt_in_and_claude_computer_use_stays_refused() {
        // Only `1`, surrounding whitespace tolerated, is an opt-in.
        for (raw, expected) in [
            (None, false),
            (Some(""), false),
            (Some("0"), false),
            (Some("true"), false),
            (Some("yes"), false),
            (Some("2"), false),
            (Some("1"), true),
            (Some(" 1 "), true),
            (Some("\t1\n"), true),
        ] {
            assert_eq!(pi_mcp_opt_in(raw), expected, "{raw:?}");
            assert_eq!(
                runtime_supported_with("pi", expected),
                expected,
                "the Pi runtime follows the opt-in exactly"
            );
        }
        // Claude is refused with and without every other switch we know of.
        assert!(!runtime_supported_with("claude-code-cli", false));
        assert!(!runtime_supported_with("claude-code-cli", true));
        assert!(!RUNTIMES.contains(&"claude-code-cli"));
        // The Pi family is exactly the codex/deepseek runtimes plus the gated Pi one.
        assert_eq!(RUNTIMES, ["codex-cli", "deepseek-harness", "pi"]);
        for adapter in RUNTIMES {
            assert!(
                runtime_supported_with(adapter, true),
                "{adapter} must be supported once Pi opts in"
            );
        }
    }

    #[test]
    fn wire_shapes_match_the_core_contracts() {
        // `members.get` -> `AgentProfileView` (camelCase, `agent_profile.rs:855-876`).
        let member = json!({
            "agentId": "member-1",
            "displayName": "Ada",
            "runtimeConfiguration": {
                "adapterKind": "claude-code-cli",
                "model": {"mode": "runtime_default"},
                "permissions": {"schemaVersion": 1, "values": {}}
            },
            "runtimeReadiness": {"status": "ready", "blockers": []},
            "executionAvailability": {},
            "memberOrder": 0,
            "version": 1,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
            "removedAt": null
        });
        // `members.executionTarget.get` -> `MemberTargetView` with a flattened
        // `VersionedMemberTarget`: `selection: null` means the default local Host.
        let local_target = Ok(json!({
            "memberId": "member-1",
            "revision": 0,
            "selection": null,
            "availableWorkspaces": [],
            "runtimeDescriptors": []
        }));
        let info = assistant_from_member(&member, local_target.clone());
        assert_eq!(info.adapter, "claude-code-cli");
        assert!(info.target_local);
        // The member shape is parsed faithfully, but Claude computer use is refused by
        // product policy even when the member is local and ready.
        assert_eq!(
            assistant_admissible(&info).unwrap_err(),
            "computer_agent_runtime_unsupported"
        );
        // The same member on an accepted runtime is admissible.
        let mut accepted = member.clone();
        accepted["runtimeConfiguration"]["adapterKind"] = json!("codex-cli");
        assert!(
            assistant_admissible(&assistant_from_member(&accepted, local_target.clone())).is_ok()
        );

        // A persisted selection names a remote node: that route does not exist here.
        let remote_target = Ok(json!({
            "memberId": "member-1",
            "revision": 3,
            "selection": {"nodeId": "node-1", "workspaceId": "w-1",
                "workspaceRoot": "/srv/work", "adapterKind": "codex-cli",
                "model": {"mode": "runtime_default"},
                "permissions": {"schemaVersion": 1, "values": {}}}
        }));
        // The runtime must be admitted first, so this uses an accepted one.
        let remote = assistant_from_member(&accepted, remote_target);
        assert!(!remote.target_local);
        assert_eq!(
            assistant_admissible(&remote).unwrap_err(),
            "computer_agent_target_unsupported"
        );
        // A member whose target could not be read is never assumed local.
        assert!(
            !assistant_from_member(&member, Err("computer_agent_mcp_unavailable")).target_local
        );
        // Removed members are refused even with a perfectly good runtime.
        let mut removed = member.clone();
        removed["removedAt"] = json!("2026-02-02T00:00:00Z");
        assert_eq!(
            assistant_admissible(&assistant_from_member(&removed, local_target)).unwrap_err(),
            "computer_agent_assistant_removed"
        );

        // `McpMutationResult` (tagged) and `McpConfigView.servers` (`mcp.rs:213-249`).
        let name = "loom-computer-agent-0123abcd";
        let digest = format!("sha256:{}", "1a".repeat(32));
        let stale = format!("sha256:{}", "2b".repeat(32));
        let definition =
            json!({"mcpServers": {name: {"command": "python", "args": []}}}).to_string();
        assert_eq!(definition_name(&definition).as_deref(), Some(name));
        let ok = json!({
            "status": "ok",
            "configDigest": digest.clone(),
            "config": {"path": "/p", "exists": true, "configDigest": digest.clone(),
                "publicConfigJson": "{}", "servers": [
                    {"serverId": "srv-1", "name": name, "transport": "stdio",
                     "endpoint": "python", "enabled": false, "assignedAgentIds": [],
                     "source": "user", "riskLevel": "standard"}
                ], "permissionIssue": false}
        });
        // `MutationView` holds no `Debug` (it can carry a whole config), so the helpers
        // below are asserted through `ok()`/`err()` instead of `unwrap()`.
        let view = mutation(&ok).expect("an ok reply must parse");
        assert_eq!(view.digest, digest);
        assert_eq!(
            server_id_by_name(&view.servers, name).as_deref(),
            Some("srv-1")
        );
        assert!(server_id_by_name(&view.servers, "other").is_none());
        assert_eq!(
            mutation(&json!({"status": "conflict", "actualConfigDigest": stale.clone()}))
                .expect_err("a conflict must be refused"),
            "computer_agent_digest_mismatch"
        );
        for refused in [
            json!({"status": "invalid", "issues": []}),
            json!({"status": "risk_acknowledgement_required", "serverId": "srv-1"}),
            json!({"ok": {"configDigest": digest.clone()}}),
            json!({}),
            // A free-form digest is not a Core revision, so an otherwise ok reply is refused.
            json!({"status": "ok", "configDigest": "d1", "config": {"servers": []}}),
        ] {
            assert_eq!(
                mutation(&refused).expect_err("a malformed reply must be refused"),
                "computer_agent_mcp_unavailable"
            );
        }
        // A reply without the created server must not be guessed at.
        let unauthored =
            json!({"status": "ok", "configDigest": digest.clone(), "config": {"servers": []}});
        assert!(
            server_id_by_name(
                &mutation(&unauthored)
                    .expect("an ok reply must parse")
                    .servers,
                name
            )
            .is_none()
        );

        // `mcp.config.get` returns the *flat* `McpConfigView` (`mcp.rs:213-225`). This value
        // is the real Core type serialized, not a hand-written guess: the digest and the
        // server list are top-level, and there is no `config` wrapper to read.
        //
        // `definitionJson` here is Core's public projection of the same definition: every
        // sensitive env value is replaced by `READ_ONLY_MASK` (`mcp.rs:33,1801`), so the
        // token-file path is absent from it. That is exactly why the public view alone can
        // never authorize a tool call.
        let masked = json!({"mcpServers": {name: {
            "command": "python", "args": [],
            "env": {"LOOM_COMPUTER_AGENT_TOKEN_FILE": "********"}
        }}})
        .to_string();
        let flat = serde_json::to_value(loom_core::mcp::McpConfigView {
            path: "/p".to_owned(),
            exists: true,
            config_digest: digest.clone(),
            public_config_json: "{}".to_owned(),
            servers: vec![loom_core::mcp::McpServerView {
                server_id: "srv-1".to_owned(),
                name: name.to_owned(),
                transport: "stdio".to_owned(),
                endpoint: "python".to_owned(),
                enabled: true,
                assigned_agent_ids: vec!["assistant-1".to_owned()],
                source: loom_core::mcp::McpServerSource::User,
                execution_location: None,
                catalog_id: None,
                risk_level: loom_core::mcp::McpRiskLevel::Standard,
                risk_acknowledged: false,
                definition_json: masked.clone(),
                configuration_issues: Vec::new(),
            }],
            file_issue: None,
            permission_issue: false,
        })
        .unwrap();
        assert!(flat.get("config").is_none(), "the public view is flat");
        assert_eq!(config_digest(&flat).as_deref(), Some(digest.as_str()));
        let servers = public_servers(&flat).expect("the real view carries a servers list");
        let entry = server_entry(servers, "srv-1").expect("the exact server entry must be found");
        assert!(entry.enabled);
        assert_eq!(entry.assigned, vec!["assistant-1".to_owned()]);
        // A different id is never substituted by a neighbour in the same configuration.
        assert!(server_entry(servers, "srv-2").is_none());

        // A missing or non-array `servers` is a wire-shape failure, not an empty
        // configuration. Reading it as "no servers" would turn a broken read into "the
        // server is gone", which lets `cleanup_mcp` claim a cleanup it never observed.
        for malformed in [
            json!({"configDigest": digest.clone()}),
            json!({"servers": {}}),
            json!({"servers": "none"}),
            json!({"servers": 7}),
            json!({}),
        ] {
            assert_eq!(
                public_servers(&malformed).err(),
                Some("computer_agent_mcp_unavailable"),
                "{malformed}"
            );
        }
        // Only a genuine list without that id means the server is really absent.
        let empty = json!({"servers": []});
        assert_eq!(public_servers(&empty).map(<[Value]>::len), Ok(0));
        assert!(
            server_entry(
                public_servers(&empty).expect("a genuine empty list"),
                "srv-1"
            )
            .is_none()
        );

        // `McpRevealResult` (`mcp.rs:255-272`), again the real Core type serialized: only an
        // `ok` reply for exactly the requested id at the same digest carries a definition.
        let revealed = serde_json::to_value(loom_core::mcp::McpRevealResult::Ok {
            server_id: "srv-1".to_owned(),
            config_digest: digest.clone(),
            definition_json: definition.clone(),
        })
        .unwrap();
        assert_eq!(
            revealed_definition(&revealed, "srv-1", &digest)
                .ok()
                .as_deref(),
            Some(definition.as_str()),
            "the exact reveal must hand back the definition verbatim"
        );
        let wrong_id = serde_json::to_value(loom_core::mcp::McpRevealResult::Ok {
            server_id: "srv-2".to_owned(),
            config_digest: digest.clone(),
            definition_json: definition.clone(),
        })
        .unwrap();
        assert_eq!(
            revealed_definition(&wrong_id, "srv-1", &digest).err(),
            Some("computer_agent_mcp_unavailable"),
            "another server's definition must never be adopted"
        );
        let wrong_digest = serde_json::to_value(loom_core::mcp::McpRevealResult::Ok {
            server_id: "srv-1".to_owned(),
            config_digest: stale.clone(),
            definition_json: definition.clone(),
        })
        .unwrap();
        assert_eq!(
            revealed_definition(&wrong_digest, "srv-1", &digest).err(),
            Some("computer_agent_mcp_unavailable"),
            "a reveal from a different revision is not this configuration"
        );
        let conflict = serde_json::to_value(loom_core::mcp::McpRevealResult::Conflict {
            actual_config_digest: stale.clone(),
        })
        .unwrap();
        assert_eq!(
            revealed_definition(&conflict, "srv-1", &digest).err(),
            Some("computer_agent_digest_mismatch"),
            "a conflict must never fall back to another definition"
        );
        let invalid =
            serde_json::to_value(loom_core::mcp::McpRevealResult::Invalid { issues: Vec::new() })
                .unwrap();
        assert_eq!(
            revealed_definition(&invalid, "srv-1", &digest).err(),
            Some("computer_agent_mcp_unavailable")
        );
        // Wire shapes the typed serializer cannot produce still fail closed: no definition,
        // a non-string definition and undecodable JSON.
        for (case, refused) in [
            ("empty", json!({})),
            (
                "missing-status",
                json!({"serverId": "srv-1", "configDigest": digest.clone()}),
            ),
            (
                "missing-definition",
                json!({"status": "ok", "serverId": "srv-1", "configDigest": digest.clone()}),
            ),
            (
                "non-string-definition",
                json!({"status": "ok", "serverId": "srv-1", "configDigest": digest.clone(),
                    "definitionJson": {"mcpServers": {}}}),
            ),
            (
                "malformed-json",
                json!({"status": "ok", "serverId": "srv-1", "configDigest": digest.clone(),
                    "definitionJson": "{\"mcpServers\":"}),
            ),
        ] {
            assert_eq!(
                revealed_definition(&refused, "srv-1", &digest).err(),
                Some("computer_agent_mcp_unavailable"),
                "a reveal that is not exactly this server must fail closed ({case})"
            );
        }
    }

    #[test]
    fn not_sent_and_unconfirmed_inputs_keep_distinct_public_codes() {
        let not_sent = map_computer("computer_input_not_sent");
        assert_eq!(not_sent.code, "computer_agent_node_offline");
        assert!(!not_sent.revoke);
        // A node that went away before the frame was queued is the same non-fatal answer.
        assert_eq!(
            map_computer("node_offline").code,
            "computer_agent_node_offline"
        );
        assert!(!map_computer("node_offline").revoke);
        let unconfirmed = map_computer("computer_input_unknown");
        assert_eq!(unconfirmed.code, "computer_agent_input_unknown");
        assert!(
            !unconfirmed.revoke,
            "the physical lease is fenced inside the Computer; the grant and its MCP entry stay"
        );
        // Only the unaccounted-OS path (a timed-out or panicking worker around the tool call)
        // still retires the whole grant.
        assert!(Failure::fatal("computer_agent_input_unknown").revoke);
    }

    #[test]
    fn closed_tool_set_and_argument_shapes() {
        assert_eq!(TOOLS.len(), 5);
        for (tool, arguments) in [
            (
                Tool::MouseClick,
                json!({"x": 1, "y": 2, "button": "left", "step": "点击按钮", "command": "calc"}),
            ),
            (
                Tool::Key,
                json!({"key": "enter", "step": "按回车", "path": "/etc/passwd"}),
            ),
            (
                Tool::Text,
                json!({"text": "hi", "step": "输入文字", "url": "http://example.com"}),
            ),
            (
                Tool::Wheel,
                json!({"x": 1, "y": 2, "delta": 3, "step": "滚动页面", "tool": "shell"}),
            ),
            (Tool::Screenshot, json!({"path": "/tmp/x.png"})),
        ] {
            let failure = event_for(tool, arguments).err().expect("must refuse");
            assert_eq!(failure.code, "computer_agent_invalid_request");
        }
        for arguments in [
            json!({"x": 1, "y": 2, "button": "left"}),
            json!({"x": 1, "y": 2, "button": "left", "step": "   "}),
            json!({"x": 1, "y": 2, "button": "left", "step": "x".repeat(201)}),
        ] {
            assert_eq!(
                event_for(Tool::MouseClick, arguments)
                    .err()
                    .map(|failure| failure.code),
                Some("computer_agent_invalid_request"),
                "input actions require one bounded human-readable step"
            );
        }
        let (_event, step) = event_and_step(
            Tool::MouseClick,
            json!({"x": 1, "y": 2, "button": "left", "step": "  点击\n登录   按钮  "}),
        )
        .expect("a bounded human-readable step must parse");
        assert_eq!(step.as_deref(), Some("点击 登录 按钮"));
        let click = event_for(
            Tool::MouseClick,
            json!({"x": -5, "y": 5, "button": "left", "step": "点击按钮"}),
        )
        .expect("a valid click must parse");
        assert_eq!(click.action, Some(computer::WireAction::Click));
    }

    #[test]
    fn request_ids_are_single_use_without_eviction() {
        let mut receipts = Receipts {
            seen: HashSet::new(),
        };
        assert!(receipts.seen.insert("a".repeat(32)));
        assert!(!receipts.seen.insert("a".repeat(32)));
        for index in 0..MAX_RECEIPTS {
            receipts.seen.insert(format!("{index:032x}"));
        }
        assert!(receipts.seen.len() >= MAX_RECEIPTS);
        assert!(receipts.seen.contains(&"a".repeat(32)));
    }

    #[test]
    fn grant_payloads_never_carry_the_token_or_the_private_session() {
        let mask_free = json!({"serverId": "server-abc12345"});
        assert_eq!(mask_free["serverId"], json!("server-abc12345"));
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let public = public_grant(&grant, wall_clock()).to_string();
        assert!(public.contains("server-abc12345"));
        assert!(!public.contains("Bearer"));
        assert!(!public.contains("grant-"));
        assert!(!public.contains(&grant.session.client_id));
    }

    /// The identity on a grant is the reviewed one, and a request body has no field that
    /// could supply, replace or widen it (Mikka: never a task or model field).
    #[test]
    fn a_grant_request_cannot_supply_its_own_authority() {
        let valid = json!({
            "consent": true,
            "assistantId": "assistant-1",
            "scope": "view",
            "deviceId": "sha256:blocking",
            "expectedConfigDigest": "a".repeat(64),
            "ttlSeconds": 60,
        });
        let body: GrantBody = serde_json::from_value(valid.clone()).expect("the real shape parses");
        assert_eq!(body.assistant_id, "assistant-1");
        assert_eq!(body.scope, "view");
        // Every identity/authority field is refused as an unknown field instead of being
        // silently ignored, so a caller cannot claim to be another member or runtime.
        for field in [
            "ownerId",
            "ownerClientId",
            "clientId",
            "botId",
            "runtime",
            "adapter",
            "adapterKind",
            "permission",
            "policyVersion",
            "token",
            "tokenFile",
            "serverId",
            "grantId",
        ] {
            let mut claimed = valid.clone();
            claimed[field] = json!("attacker");
            assert!(
                serde_json::from_value::<GrantBody>(claimed).is_err(),
                "{field} must never come from a request body"
            );
        }

        // The public payload reports the granted identity it was minted for.
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let public = public_grant(&grant, wall_clock());
        assert_eq!(public["assistantId"], json!("assistant-1"));
        assert_eq!(public["deviceId"], json!("sha256:blocking"));
        assert_eq!(public["runtime"], json!("pi"));
        assert_eq!(public["scope"], json!("control"));
    }

    #[test]
    fn definition_carries_a_token_path_but_never_a_token() {
        let grants = AgentGrants::for_test(FakeMcp::new());
        let config = grants.supported().unwrap().clone();
        let (_sessions, owner, _token) = browser();
        let definition = definition_json(
            &config,
            "0123456789abcdef",
            Path::new("/tmp/grant-x"),
            "127.0.0.1:8443",
            &fixture_authority(&owner, Scope::View),
        );
        let parsed: Value = serde_json::from_str(&definition).unwrap();
        let server = parsed["mcpServers"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        let env = &server["env"];
        assert!(
            env["LOOM_COMPUTER_AGENT_TOKEN_FILE"]
                .as_str()
                .unwrap()
                .ends_with("grant-x")
        );
        assert_eq!(env["LOOM_COMPUTER_AGENT_GRANT"], json!("0123456789abcdef"));
        // The non-secret authority identity reaches the Pi toolchain; the token never does.
        assert_eq!(env["LOOM_COMPUTER_AGENT_RUNTIME"], json!("pi"));
        assert_eq!(env["LOOM_COMPUTER_AGENT_SUBJECT"], json!("assistant-1"));
        assert_eq!(env["LOOM_COMPUTER_AGENT_SCOPE"], json!("view"));
        // The digest the bridge echoes is the authority's reviewed revision, not a
        // separately supplied value.
        assert_eq!(
            env["LOOM_COMPUTER_AGENT_DIGEST"],
            json!(fixture_authority(&owner, Scope::View).policy_version)
        );
        let mut keys: Vec<&str> = env
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "LOOM_COMPUTER_AGENT_DIGEST",
                "LOOM_COMPUTER_AGENT_ENDPOINT",
                "LOOM_COMPUTER_AGENT_GRANT",
                "LOOM_COMPUTER_AGENT_ORIGIN",
                "LOOM_COMPUTER_AGENT_RUNTIME",
                "LOOM_COMPUTER_AGENT_SCOPE",
                "LOOM_COMPUTER_AGENT_SUBJECT",
                "LOOM_COMPUTER_AGENT_TOKEN_FILE",
            ],
            "the toolchain environment is a closed set"
        );
        assert!(!definition.contains(&"ab".repeat(32)));
    }

    #[test]
    fn a_failing_enable_reports_mcp_failure_and_keeps_the_created_server_id() {
        let fake = FakeMcp::new();
        fake.fail_enable.store(true, Ordering::SeqCst);
        let grants = AgentGrants::for_test(fake.clone());
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, true);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let outcome = runtime.block_on(async {
            run_creation(
                &grants.mcp,
                &sessions,
                &grant,
                &owner.client_id,
                "{\"mcpServers\":{}}".to_owned(),
            )
            .await
        });
        assert_eq!(outcome.unwrap_err(), "computer_agent_mcp_unavailable");
        // The server that Core did create is remembered, so cleanup can name it.
        assert_eq!(grant.server_id(), "server-abc12345");
        assert_eq!(
            fake.names(),
            vec!["create", "set_members", "set_enabled"],
            "no write may be attempted after a failed enable"
        );
    }

    #[test]
    fn duplicate_grant_for_the_same_scope_is_a_conflict() {
        let fake = FakeMcp::new();
        let grants = AgentGrants::for_test(fake);
        let (sessions, owner, _token) = browser();
        let first = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        grants.reserve(first.clone()).unwrap();
        let mut second = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        Arc::get_mut(&mut second).unwrap().digest = [9; 32];
        assert_eq!(
            grants.reserve(second).unwrap_err(),
            "computer_agent_grant_conflict"
        );
        // An explicit revoke frees the slot. Model the state the real path leaves behind:
        // `retire` is what a user's revoke and every sweep run, and it closes the grant.
        // Marking only `revoked` would not free the slot, because a reservation is created
        // with `revoked` already set and `closed` is the liveness marker.
        let computer = idle_computer();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime
            .block_on(async { retire(&computer, &grants.mcp, &first).await })
            .unwrap();
        assert!(first.revoked.load(Ordering::Acquire));
        assert!(first.closed.load(Ordering::Acquire));
        let mut third = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        Arc::get_mut(&mut third).unwrap().digest = [11; 32];
        assert!(grants.reserve(third).is_ok());
    }

    #[test]
    fn reserve_separates_same_named_devices_by_node_and_keeps_same_node_conflict() {
        let grants = AgentGrants::for_test(FakeMcp::new());
        let (sessions, owner, _token) = browser();
        let expires_at = wall_clock() + 60_000;
        let make = |node: Option<&str>, key: u8| {
            let mut grant = grant_bound_to(&sessions, &owner, None, node, expires_at, false);
            let fixture = Arc::get_mut(&mut grant).unwrap();
            fixture.target = node_computer("builtin:desktop").0;
            fixture.authority.device_id = "builtin:desktop".to_owned();
            fixture.digest = [key; 32];
            grant
        };
        let local = make(None, 1);
        let node_a = make(Some("node-a"), 2);
        let node_b = make(Some("node-b"), 4);
        assert!(!Arc::ptr_eq(&node_a.target, &node_b.target));
        grants.reserve(local.clone()).unwrap();
        grants.reserve(node_a.clone()).unwrap();
        assert_eq!(
            grants.reserve(make(Some("node-a"), 3)).unwrap_err(),
            "computer_agent_grant_conflict"
        );
        grants.reserve(node_b.clone()).unwrap();

        // Each grant stays on its own node; none is selectable through another node.
        assert!(scope_holds(&node_a, "node-a", "builtin:desktop").is_ok());
        assert!(scope_holds(&node_a, "node-b", "builtin:desktop").is_err());
        assert!(scope_holds(&local, "node-a", "builtin:desktop").is_err());
        let now = wall_clock();
        let selected_a = grants.owned_on_node(&owner.client_id, None, "node-a", now);
        assert_eq!(selected_a.len(), 1);
        assert_eq!(selected_a[0].digest, [2; 32]);
        let selected_b = grants.owned_on_node(&owner.client_id, None, "node-b", now);
        assert_eq!(selected_b.len(), 1);
        assert_eq!(selected_b[0].digest, [4; 32]);
        assert!(
            grants
                .owned_on_node(&owner.client_id, None, "node-c", now)
                .is_empty()
        );

        // Retiring node-a's grant does not revoke or hide node-b's or the local grant.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime
            .block_on(async { retire(&node_a.target, &grants.mcp, &node_a).await })
            .unwrap();
        assert!(node_a.revoked.load(Ordering::Acquire));
        assert!(node_a.closed.load(Ordering::Acquire));
        assert!(!node_b.revoked.load(Ordering::Acquire));
        assert!(!node_b.closed.load(Ordering::Acquire));
        assert!(!local.revoked.load(Ordering::Acquire));
        assert!(!local.closed.load(Ordering::Acquire));
        grants.forget(&node_a.digest);
        assert!(
            grants
                .owned_on_node(&owner.client_id, None, "node-a", now)
                .is_empty()
        );
        let remaining_b = grants.owned_on_node(&owner.client_id, None, "node-b", now);
        assert_eq!(remaining_b.len(), 1);
        assert_eq!(remaining_b[0].digest, [4; 32]);
        assert!(
            grants
                .owned(&owner.client_id, now)
                .iter()
                .any(|grant| grant.digest == [1; 32])
        );
    }

    #[test]
    fn retire_proves_the_fence_and_reports_unconfirmed_cleanup() {
        let fake = FakeMcp::new();
        // The server this grant created is still present and enabled in Core.
        fake.present(true, &["assistant-1"], "");
        let grants = AgentGrants::for_test(fake.clone());
        let (entered, _entered_rx) = mpsc::channel();
        let (_proceed_tx, proceed_rx) = mpsc::channel::<()>();
        let provider = BlockingProvider::new(entered, proceed_rx);
        let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
        let computer = Arc::new(Computer::with_test_provider(provider, {
            let clock = clock.clone();
            Arc::new(move || clock.load(Ordering::SeqCst))
        }));
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        // No view and no control were ever created: nothing to fence, and that is
        // provable, so a revoke may claim success.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let outcome = runtime.block_on(async { retire(&computer, &grants.mcp, &grant).await });
        assert!(outcome.is_ok());
        assert!(grant.revoked.load(Ordering::Acquire));
        assert!(!grant.sessions.is_live(&grant.session));
        // The MCP cleanup names the created server id.
        assert_eq!(
            fake.names(),
            vec!["server", "set_enabled", "server", "delete"],
            "cleanup must read, disable, re-read and delete exactly once each"
        );
        let serialized = fake.serialized();
        assert!(serialized.contains("server-abc12345"));
    }

    #[test]
    fn a_queued_input_is_refused_after_the_owner_session_is_revoked() {
        let fake = FakeMcp::new();
        let (sessions, owner, token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (proceed_tx, proceed_rx) = mpsc::channel::<()>();
        let provider = BlockingProvider::new(entered_tx, proceed_rx);
        let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
        let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
            let clock = clock.clone();
            Arc::new(move || clock.load(Ordering::SeqCst))
        }));
        // Establish a view and a control for the grant.
        let view = computer
            .start_view(
                &grant.sessions,
                &grant.session,
                ViewBody {
                    consent: true,
                    device_id: grant.authority.device_id.clone(),
                },
            )
            .unwrap()["viewId"]
            .as_str()
            .unwrap()
            .to_owned();
        let control = computer
            .acquire_agent(
                &grant.sessions,
                &grant.session,
                ControlBody {
                    view_id: view.clone(),
                    device_id: grant.authority.device_id.clone(),
                    consent: true,
                    ttl_seconds: 30,
                },
            )
            .unwrap();
        let control_id = control["controlId"].as_str().unwrap().to_owned();
        let generation = control["generation"].as_u64().unwrap();
        {
            let mut run = grant.run.lock().unwrap();
            run.view_id = Some(view.clone());
            run.control_id = Some(control_id.clone());
            run.generation = generation;
            run.seq_high = 0;
        }
        // A first input from the test thread enters the provider, which blocks while
        // still holding the physical gate.
        let holder = {
            let computer = computer.clone();
            let grant = grant.clone();
            std::thread::spawn(move || {
                computer.input_guarded(
                    &grant.sessions,
                    &grant.session,
                    InputBody {
                        view_id: view,
                        control_id,
                        generation,
                        seq: 1,
                        consent: true,
                        event: EventBody {
                            kind: EventKind::Key,
                            x: None,
                            y: None,
                            button: None,
                            action: None,
                            delta: None,
                            key: Some(WireKey::Enter),
                            text: None,
                        },
                    },
                    &|| Ok(()),
                )
            })
        };
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the first input must reach the provider");
        // The agent's second request now queues behind the physical gate.
        let queued = {
            let computer = computer.clone();
            let grant = grant.clone();
            let sessions = sessions.clone();
            let _ = &fake;
            std::thread::spawn(move || {
                run_tool(
                    &computer,
                    &sessions,
                    None,
                    &grant,
                    Tool::Key,
                    "req-queued",
                    json!({"key": "enter", "step": "按回车"}),
                )
                .map(|_| ())
            })
        };
        // The user logs out while the request is still queued.
        sessions.rotate(&crate::new_token().unwrap()).unwrap();
        proceed_tx.send(()).unwrap();
        holder
            .join()
            .expect("the worker must not panic")
            .expect("the first input must succeed");
        let queued = queued.join().unwrap();
        assert_eq!(
            queued.err().map(|failure| failure.code),
            Some("computer_agent_owner_session_required"),
            "the queued tool must be refused by the admission closure"
        );
        // Exactly the first, non-agent input reached the operating system.
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 1);
        let _ = token;
    }

    #[test]
    fn capture_bytes_are_discarded_when_the_owner_leaves_mid_capture() {
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let (entered_tx, _entered_rx) = mpsc::channel();
        let (_proceed_tx, proceed_rx) = mpsc::channel::<()>();
        let provider = BlockingProvider::new(entered_tx, proceed_rx);
        let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
        let computer = Computer::with_test_provider(provider, {
            let clock = clock.clone();
            Arc::new(move || clock.load(Ordering::SeqCst))
        });
        let view = computer
            .start_view(
                &grant.sessions,
                &grant.session,
                ViewBody {
                    consent: true,
                    device_id: grant.authority.device_id.clone(),
                },
            )
            .unwrap()["viewId"]
            .as_str()
            .unwrap()
            .to_owned();
        sessions.rotate(&crate::new_token().unwrap()).unwrap();
        // The guard runs after the capture too, so no bytes escape.
        let failure = computer
            .frame_guarded(
                &grant.sessions,
                &grant.session,
                FrameBody {
                    view_id: view,
                    consent: true,
                },
                &|| admit(&grant, &sessions),
            )
            // The Ok side is a captured frame; the guard must refuse before any bytes escape.
            .expect_err("a frame must not escape a dead browser session");
        assert_eq!(failure, "computer_agent_owner_session_required");
    }

    #[test]
    fn request_ids_are_consumed_before_the_os_call() {
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (proceed_tx, proceed_rx) = mpsc::channel::<()>();
        let provider = BlockingProvider::new(entered_tx, proceed_rx);
        let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
        let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
            let clock = clock.clone();
            Arc::new(move || clock.load(Ordering::SeqCst))
        }));
        let view = computer
            .start_view(
                &grant.sessions,
                &grant.session,
                ViewBody {
                    consent: true,
                    device_id: grant.authority.device_id.clone(),
                },
            )
            .unwrap()["viewId"]
            .as_str()
            .unwrap()
            .to_owned();
        let control = computer
            .acquire_agent(
                &grant.sessions,
                &grant.session,
                ControlBody {
                    view_id: view.clone(),
                    device_id: grant.authority.device_id.clone(),
                    consent: true,
                    ttl_seconds: 30,
                },
            )
            .unwrap();
        {
            let mut run = grant.run.lock().unwrap();
            run.view_id = Some(view);
            run.control_id = control["controlId"].as_str().map(str::to_owned);
            run.generation = control["generation"].as_u64().unwrap();
        }
        let computer_thread = {
            let computer = computer.clone();
            let grant = grant.clone();
            let sessions = sessions.clone();
            std::thread::spawn(move || {
                run_tool(
                    &computer,
                    &sessions,
                    None,
                    &grant,
                    Tool::Key,
                    "req-once",
                    json!({"key": "enter", "step": "按回车"}),
                )
            })
        };
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the first attempt must reach the provider");
        // While the OS call is still blocked, the id is already burnt and the physical
        // gate is provably still held by that call. Both checks are bounded: a regression
        // that put the ledger back behind the run gate would block a reader forever, so the
        // read runs on its own thread with a timeout instead of hanging the test binary.
        assert!(
            grant.run.try_lock().is_err(),
            "the blocked OS call must still hold the physical gate"
        );
        let (burnt_tx, burnt_rx) = mpsc::channel();
        {
            let ledger = grant.clone();
            std::thread::spawn(move || {
                let burnt = ledger
                    .receipts
                    .lock()
                    .map(|receipts| receipts.seen.contains("req-once"))
                    .unwrap_or(false);
                let _ = burnt_tx.send(burnt);
            });
        }
        assert_eq!(
            burnt_rx.recv_timeout(Duration::from_secs(5)),
            Ok(true),
            "the request id must be consumed before the OS call, without waiting on the gate"
        );
        proceed_tx.send(()).unwrap();
        assert!(computer_thread.join().unwrap().is_ok());
        // A replay of the same id is refused even though the grant is still valid.
        let replay = run_tool(
            &computer,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "req-once",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect_err("replay must fail");
        assert_eq!(replay.code, "computer_agent_request_replayed");
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 1);
    }

    /// The Pi toolchain's authorization lifecycle at the one boundary that can reach an
    /// operating system: the capture scope alone may not type, a request id is burnt before
    /// the OS call, and a revoked or expired grant is refused without a further OS call.
    #[test]
    fn pi_toolchain_covers_scope_replay_revocation_and_expiry() {
        // Every phase gets its own device, so a control lease from an earlier grant can
        // never be mistaken for this one.
        fn fresh() -> (Arc<Computer>, Arc<BlockingProvider>) {
            let (entered_tx, _entered_rx) = mpsc::channel();
            let (_proceed_tx, proceed) = mpsc::channel::<()>();
            let provider = BlockingProvider::new(entered_tx, proceed);
            let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
            let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
                let clock = clock.clone();
                Arc::new(move || clock.load(Ordering::SeqCst))
            }));
            (computer, provider)
        }

        let (sessions, owner, _token) = browser();

        // 1. Independent authorization: a view grant captures, and cannot type.
        let (computer, provider) = fresh();
        let mut view_grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        Arc::get_mut(&mut view_grant).unwrap().authority.permission = Scope::View;
        let shot = run_tool(
            &computer,
            &sessions,
            None,
            &view_grant,
            Tool::Screenshot,
            "pi-shot-1",
            json!({}),
        )
        .expect("a view grant must capture");
        assert!(
            shot["pngBase64"]
                .as_str()
                .is_some_and(|png| !png.is_empty())
        );
        let refused = run_tool(
            &computer,
            &sessions,
            None,
            &view_grant,
            Tool::Key,
            "pi-key-view",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect_err("a view grant must not type");
        assert_eq!(refused.code, "computer_agent_scope_denied");
        assert!(!refused.revoke, "a scope refusal is not a revocation");
        assert_eq!(
            provider.inputs.load(Ordering::SeqCst),
            0,
            "no synthetic input may reach the device"
        );

        // 2. Replay: the same request id is refused before the second OS call.
        let (computer, provider) = fresh();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let first = run_tool(
            &computer,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "pi-key-1",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect("the first input must be admitted");
        assert_eq!(first["seq"], json!(1));
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 1);
        let replay = run_tool(
            &computer,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "pi-key-1",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect_err("a replay must be refused");
        assert_eq!(replay.code, "computer_agent_request_replayed");
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 1);

        // 3. Revocation: refused before the OS call, even with a fresh request id.
        grant.revoked.store(true, Ordering::Release);
        let revoked = run_tool(
            &computer,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "pi-key-2",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect_err("a revoked grant must not type");
        assert_eq!(revoked.code, "computer_agent_grant_revoked");
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 1);

        // 4. Expiry: the same refusal, with its own code, and again no OS call.
        let (computer, provider) = fresh();
        let expired = grant_for(&sessions, &owner, 1, false);
        let late = run_tool(
            &computer,
            &sessions,
            None,
            &expired,
            Tool::Key,
            "pi-key-3",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect_err("an expired grant must not type");
        assert_eq!(late.code, "computer_agent_grant_expired");
        assert_eq!(provider.inputs.load(Ordering::SeqCst), 0);
    }

    /// The grant's authority is re-read from the live member on every call (upstream reads
    /// current ownership before each driver invocation). A grant minted for Codex/DSH
    /// therefore cannot keep serving after the member is switched to Pi without
    /// `LOOM_COMPUTER_AGENT_PI_MCP=1`: the call is refused and neither a capture nor a
    /// synthetic input reaches the device.
    #[test]
    fn a_runtime_switch_after_the_grant_is_refused_before_any_os_call() {
        fn fresh() -> (Arc<Computer>, Arc<BlockingProvider>) {
            let (entered, _entered_rx) = mpsc::channel();
            let (_proceed_tx, proceed) = mpsc::channel::<()>();
            let provider = BlockingProvider::new(entered, proceed);
            let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
            let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
                let clock = clock.clone();
                Arc::new(move || clock.load(Ordering::SeqCst))
            }));
            (computer, provider)
        }

        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        // Minted for the runtime the member actually ran; both are admitted without the Pi
        // opt-in, so this fixture never depends on the process environment.
        Arc::get_mut(&mut grant).unwrap().authority.runtime = "codex-cli".to_owned();
        let (computer, provider) = fresh();
        let fake = FakeMcp::new();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let counters = || {
            (
                provider.captures.load(Ordering::SeqCst),
                provider.inputs.load(Ordering::SeqCst),
            )
        };
        // The same order `rpc` uses: the live member gate first, then `run_tool`.
        let attempt = |tool: Tool, request_id: &str| -> Result<Value, &'static str> {
            runtime.block_on(admit_live_authority(fake.as_ref(), &grant))?;
            let arguments = match tool {
                Tool::Screenshot => json!({}),
                _ => json!({"key": "enter", "step": "按回车"}),
            };
            run_tool(
                &computer, &sessions, None, &grant, tool, request_id, arguments,
            )
            .map_err(|failure| failure.code)
        };

        // 1. The member is unchanged, so the grant still captures and types.
        fake.see_member("codex-cli", true, false);
        assert!(attempt(Tool::Screenshot, "live-shot-1").is_ok());
        assert!(attempt(Tool::Key, "live-key-1").is_ok());
        assert_eq!(
            counters(),
            (1, 1),
            "a healthy grant really reaches the device"
        );
        let healthy = counters();

        // 2. Switched to Pi: refused on the real read-then-decide path, whether or not the
        //    instance opted Pi in, and nothing reaches the device.
        fake.see_member("pi", true, false);
        for (tool, request_id) in [(Tool::Screenshot, "live-shot-2"), (Tool::Key, "live-key-2")] {
            assert_eq!(
                attempt(tool, request_id).err(),
                Some("computer_agent_runtime_unsupported"),
                "{tool:?}"
            );
        }
        assert_eq!(
            counters(),
            healthy,
            "a refused grant must not reach the device"
        );

        // 3. With the opt-in passed in explicitly, both sides are still refused: the
        //    identity moved, so this definition/scope/consent is not this grant any more.
        let pi_member = AssistantInfo {
            adapter: "pi".to_owned(),
            removed: false,
            target_local: true,
        };
        for pi_opt_in in [false, true] {
            assert_eq!(
                authority_holds_with(&grant.authority, &pi_member, pi_opt_in).err(),
                Some("computer_agent_runtime_unsupported"),
                "pi_opt_in={pi_opt_in}"
            );
        }
        // Another admitted runtime is not this grant either.
        fake.see_member("deepseek-harness", true, false);
        assert_eq!(
            attempt(Tool::Key, "live-key-3").err(),
            Some("computer_agent_runtime_unsupported")
        );

        // 4. A removed member and one moved off this Host are refused the same way.
        fake.see_member("codex-cli", true, true);
        assert_eq!(
            attempt(Tool::Key, "live-key-4").err(),
            Some("computer_agent_assistant_removed")
        );
        fake.see_member("codex-cli", false, false);
        assert_eq!(
            attempt(Tool::Key, "live-key-5").err(),
            Some("computer_agent_target_unsupported")
        );
        // 5. Every refusal happened before the device.
        assert_eq!(counters(), healthy, "no refused call may reach the device");
    }

    /// A node id is an opaque registry key, never a URL/host/path a request could steer.
    #[test]
    fn a_node_device_key_is_an_opaque_bounded_id() {
        assert_eq!(node_key("node-a_01").ok(), Some("node-a_01"));
        for refused in [
            "",
            "   ",
            "http://10.0.0.2:9000",
            "/var/run/desktop",
            "node/a",
            "node:a",
            &"n".repeat(81),
        ] {
            assert_eq!(
                node_key(refused).err(),
                Some("computer_agent_device_unavailable"),
                "{refused}"
            );
        }
    }

    /// A grant the page minted for one paired node's desktop drives exactly that device.
    ///
    /// The capture and the two inputs reach the node provider, the local provider is never
    /// touched, the standing grant reports the node it covers, and the revocation fences the
    /// node: a later call is refused as revoked and neither provider sees another call. This
    /// is the admission the browser uses when the user authorizes a remote screen instead of
    /// the Host's own.
    #[test]
    fn a_grant_bound_to_a_paired_node_drives_only_that_node() {
        fn device(id: &str) -> (Arc<Computer>, Arc<BlockingProvider>) {
            let (entered, _entered_rx) = mpsc::channel();
            let (_proceed_tx, proceed) = mpsc::channel::<()>();
            let mut provider = BlockingProvider::new(entered, proceed);
            Arc::get_mut(&mut provider).unwrap().device.id = id.to_owned();
            let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
            let computer = Arc::new(Computer::with_test_provider(provider.clone(), {
                let clock = clock.clone();
                Arc::new(move || clock.load(Ordering::SeqCst))
            }));
            (computer, provider)
        }

        let (local, local_provider) = device("sha256:local-screen");
        let (node, node_provider) = device("sha256:node-screen");
        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        {
            let fixture = Arc::get_mut(&mut grant).unwrap();
            fixture.target = node.clone();
            fixture.node_id = Some("node-a".to_owned());
            fixture.authority.device_id = "sha256:node-screen".to_owned();
        }
        assert_eq!(
            public_grant(&grant, wall_clock())["nodeId"],
            json!("node-a")
        );
        // The grant's own device is the resolved computer, not a name a caller supplies.
        assert_eq!(
            grant
                .target
                .status(&grant.sessions, &grant.session)
                .unwrap()["device"]["deviceId"],
            json!("sha256:node-screen")
        );

        let shot = run_tool(
            &grant.target,
            &sessions,
            None,
            &grant,
            Tool::Screenshot,
            "node-shot-1",
            json!({}),
        )
        .expect("a node-bound grant must capture the node's screen");
        assert!(
            shot["pngBase64"]
                .as_str()
                .is_some_and(|png| !png.is_empty())
        );
        for (tool, request_id) in [(Tool::Key, "node-key-1"), (Tool::Text, "node-text-1")] {
            let arguments = if tool == Tool::Key {
                json!({"key": "enter", "step": "按回车"})
            } else {
                json!({"text": "hello", "step": "输入问候"})
            };
            run_tool(
                &grant.target,
                &sessions,
                None,
                &grant,
                tool,
                request_id,
                arguments,
            )
            .expect("a control grant must type on the node");
        }
        assert_eq!(node_provider.captures.load(Ordering::SeqCst), 1);
        assert_eq!(node_provider.inputs.load(Ordering::SeqCst), 2);
        assert_eq!(
            local_provider.captures.load(Ordering::SeqCst),
            0,
            "the local screen must never be captured for a node grant"
        );
        assert_eq!(
            local_provider.inputs.load(Ordering::SeqCst),
            0,
            "no synthetic input may reach the local screen"
        );

        // The revocation fences the node, not the local screen, and the grant stops.
        let fake = FakeMcp::new();
        fake.present(true, &["assistant-1"], "");
        let grants = AgentGrants::for_test(fake.clone());
        grants.reserve(grant.clone()).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime
            .block_on(async { retire(&grant.target, &grants.mcp, &grant).await })
            .expect("a node grant must retire through its own device");
        assert!(grant.revoked.load(Ordering::Acquire));
        let refused = run_tool(
            &grant.target,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "node-key-2",
            json!({"key": "enter", "step": "按回车"}),
        )
        .expect_err("a revoked node grant must be refused");
        assert_eq!(refused.code, "computer_agent_grant_revoked");
        assert_eq!(node_provider.inputs.load(Ordering::SeqCst), 2);
        assert_eq!(local_provider.inputs.load(Ordering::SeqCst), 0);
        assert_eq!(
            local.status(&sessions, &owner).unwrap()["device"]["deviceId"],
            json!("sha256:local-screen"),
            "the local screen keeps its own identity"
        );
    }

    /// An unconfirmed input is not a revocation: the grant, its private session (the bridge
    /// token) and its MCP server all stay, and the same grant still serves the next call.
    /// The no-replay fence lives one layer down, in the `Computer` that burnt the sequence.
    #[test]
    fn an_unconfirmed_input_keeps_the_grant_and_its_mcp_entry() {
        let fake = FakeMcp::new();
        // The grant's server exists and is enabled in Core.
        fake.present(true, &["assistant-1"], "");
        let grants = AgentGrants::for_test(fake.clone());
        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 300_000, false);
        // The grant records the bridge that owns its server, so the cleanup below runs on the
        // same fake Core this test configured.
        Arc::get_mut(&mut grant)
            .expect("the fixture holds the only reference")
            .mcp = fake.clone();
        grants.publish(grant.clone());
        let computer = idle_computer();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        run_tool(
            &computer,
            &sessions,
            None,
            &grant,
            Tool::Screenshot,
            "unconfirmed-shot-1",
            json!({}),
        )
        .expect("the grant must capture before any failure");

        // The node died in flight: the `Computer` fenced the lease and the result is
        // unknown, which is exactly the failure the bridge reports as UNCONFIRMED.
        let failure = map_computer("computer_input_unknown");
        runtime
            .block_on(async { settle_tool_failure(&computer, &grants, &grant, &failure).await })
            .expect("an unconfirmed input must not retire the grant");

        // Nothing was torn down: the grant is still standing, the bridge token still
        // authenticates, and the MCP server was never disabled or deleted.
        assert!(!grant.revoked.load(Ordering::Acquire));
        assert!(!grant.closed.load(Ordering::Acquire));
        assert!(grant.sessions.is_live(&grant.session));
        assert!(
            grants
                .owned(&owner.client_id, wall_clock())
                .iter()
                .any(|owned| owned.id == grant.id),
            "the grant stays in the registry"
        );
        assert!(!fake.names().contains(&"set_enabled"), "{:?}", fake.names());
        assert!(!fake.names().contains(&"delete"), "{:?}", fake.names());

        // And the same grant serves the next call.
        run_tool(
            &computer,
            &sessions,
            None,
            &grant,
            Tool::Text,
            "unconfirmed-text-2",
            json!({"text": "hello", "step": "输入问候"}),
        )
        .expect("an unconfirmed input must leave the grant serving");
    }

    /// The other half of the same contract: an unaccounted OS outcome still retires the
    /// grant and its MCP server, so the non-fatal input path relaxed no revocation.
    #[test]
    fn an_unaccounted_outcome_still_retires_the_grant_and_its_mcp_entry() {
        let fake = FakeMcp::new();
        fake.present(true, &["assistant-1"], "");
        let grants = AgentGrants::for_test(fake.clone());
        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 300_000, false);
        Arc::get_mut(&mut grant)
            .expect("the fixture holds the only reference")
            .mcp = fake.clone();
        grants.publish(grant.clone());
        let computer = idle_computer();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let fatal = Failure::fatal("computer_agent_input_unknown");
        runtime
            .block_on(async { settle_tool_failure(&computer, &grants, &grant, &fatal).await })
            .expect("the unaccounted path must retire cleanly");
        assert!(grant.revoked.load(Ordering::Acquire));
        assert!(grant.closed.load(Ordering::Acquire));
        assert!(!grant.sessions.is_live(&grant.session));
        assert!(fake.names().contains(&"set_enabled"), "{:?}", fake.names());
        assert!(fake.names().contains(&"delete"), "{:?}", fake.names());
        assert!(
            grants.owned(&owner.client_id, wall_clock()).is_empty(),
            "a retired grant is forgotten"
        );
    }

    /// A desktop that reconnects comes back as a new `Computer` for the same node, and the
    /// old instance is retired (this is what `NodeComputers::install` does). The grant must
    /// be driven through the current generation, because the stored one is fenced.
    #[test]
    fn a_reconnected_node_serves_through_its_current_generation() {
        let (resolved, resolved_provider) = node_computer("sha256:node-screen");
        let (current, current_provider) = node_computer("sha256:node-screen");
        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        {
            let fixture = Arc::get_mut(&mut grant).unwrap();
            fixture.target = resolved.clone();
            fixture.node_id = Some("node-a".to_owned());
            fixture.authority.device_id = "sha256:node-screen".to_owned();
        }
        let key = || json!({"key": "enter", "step": "按回车"});
        run_tool(
            &grant.target,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "node-key-1",
            key(),
        )
        .expect("the generation the consent resolved must type");
        assert_eq!(resolved_provider.inputs.load(Ordering::SeqCst), 1);

        // The node reconnects. The instance the grant stored is retired and fenced: it can
        // never type again, and nothing reaches the connection it belonged to.
        let _ = grant.target.retire();
        let stale = run_tool(
            &grant.target,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "node-key-2",
            key(),
        )
        .expect_err("a retired generation must not type");
        assert!(!stale.revoke, "a retired generation is not a revocation");
        assert_eq!(resolved_provider.inputs.load(Ordering::SeqCst), 1);

        // The current generation is admitted: same node, same reviewed desktop.
        assert!(scope_holds(&grant, "node-a", "sha256:node-screen").is_ok());
        let current = rebind(&grant, current);
        run_tool(
            &current,
            &sessions,
            None,
            &grant,
            Tool::Key,
            "node-key-3",
            key(),
        )
        .expect("the reconnected node must still type");
        assert_eq!(current_provider.inputs.load(Ordering::SeqCst), 1);
        assert_eq!(resolved_provider.inputs.load(Ordering::SeqCst), 1);
    }

    /// The consent names one node and one desktop. A current connection that is another
    /// node, or that comes back as another machine, is refused — never switched onto.
    #[test]
    fn a_different_node_or_device_never_inherits_the_grant() {
        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        {
            let fixture = Arc::get_mut(&mut grant).unwrap();
            fixture.node_id = Some("node-a".to_owned());
            fixture.authority.device_id = "sha256:node-screen".to_owned();
        }
        assert!(scope_holds(&grant, "node-a", "sha256:node-screen").is_ok());
        for (node, device) in [
            ("node-b", "sha256:node-screen"),
            ("node-a", "sha256:other-screen"),
        ] {
            assert_eq!(
                scope_holds(&grant, node, device).err(),
                Some("computer_agent_device_mismatch"),
                "{node}/{device} is not the reviewed scope"
            );
        }
        // The physical boundary enforces the same scope: a desktop that is not the one the
        // user reviewed is refused before any capture.
        let (other, other_provider) = node_computer("sha256:other-screen");
        let refused = run_tool(
            &other,
            &sessions,
            None,
            &grant,
            Tool::Screenshot,
            "other-shot-1",
            json!({}),
        )
        .expect_err("another device must not serve this grant");
        assert_eq!(refused.code, "computer_agent_device_mismatch");
        assert!(!refused.revoke);
        assert_eq!(other_provider.captures.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn logout_retires_the_mcp_entry_as_well_as_the_tool_path() {
        let fake = FakeMcp::new();
        // The server exists and is enabled, so the sweep must disable and delete it.
        fake.present(true, &["assistant-1"], "");
        let grants = AgentGrants::for_test(fake.clone());
        let (sessions, owner, _token) = browser();
        let mut grant = grant_for(&sessions, &owner, wall_clock() + 300_000, false);
        // The sweep cleans up on the bridge this grant recorded, so the fixture hands the
        // grant the fake Core it configures.
        Arc::get_mut(&mut grant)
            .expect("the fixture holds the only reference")
            .mcp = fake.clone();
        grants.reserve(grant.clone()).unwrap();
        // Nothing is expired or explicitly revoked; only the browser session goes away.
        sessions.rotate(&crate::new_token().unwrap()).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async { grants.retire_due(wall_clock()).await });
        assert!(fake.names().contains(&"set_enabled"));
        assert!(fake.names().contains(&"delete"));
        assert!(!grant.sessions.is_live(&grant.session));
        assert!(
            grants.owned(&owner.client_id, wall_clock()).is_empty(),
            "a retired grant is forgotten, not left behind"
        );
    }

    #[test]
    fn expired_grants_stay_visible_for_the_ui_and_remain_revocable() {
        let grants = AgentGrants::for_test(FakeMcp::new());
        let (sessions, owner, _token) = browser();
        let expired = grant_for(&sessions, &owner, 1, false);
        grants.reserve(expired.clone()).unwrap();
        let owned = grants.owned(&owner.client_id, wall_clock());
        assert_eq!(owned.len(), 1);
        assert_eq!(
            public_grant(&owned[0], wall_clock())["state"],
            json!("expired")
        );
        assert_eq!(owned[0].id, expired.id);
    }

    /// Port of Mikka's visibility case (`lib/computer/store.db.test.ts`, the
    /// `pendingApproval` assertions and the `decideComputerReview` ones): a pending computer
    /// authorization is visible while it is undecided and still short of its own expiry, and
    /// the deadline it reports is `LEAST(v."expiresAt", r."leaseExpiresAt")` — whichever of
    /// the two ends first.
    #[test]
    fn pending_authorization_is_visible_until_the_earlier_of_expiry_and_lease() {
        let grants = AgentGrants::for_test(FakeMcp::new());
        let (sessions, owner, _token) = browser();
        let now = wall_clock();
        // Both orders of the `LEAST`: the earlier deadline always wins.
        assert_eq!(visible_until(now + 120_000, now + 300_000), now + 120_000);
        assert_eq!(visible_until(now + 300_000, now + 120_000), now + 120_000);

        // Live lease and an open authorization: the row is visible and reports its own
        // deadline, which is the earlier of the two here.
        let grant = grant_for(&sessions, &owner, now + 120_000, false);
        assert_eq!(grant.visible_until(), now + 120_000);
        assert_eq!(grant.state_label(now), "active");
        let shown = public_grant(&grant, now);
        assert_eq!(shown["state"], json!("active"));
        assert_eq!(shown["visibleUntil"], json!(now + 120_000));
        assert_eq!(shown["validForSeconds"], json!(120));
        grants.reserve(grant.clone()).unwrap();
        assert_eq!(grants.owned(&owner.client_id, now).len(), 1);

        // The lease behind the authorization ends while its own TTL has not run out: the
        // earlier deadline wins, so the authorization is already over.
        grant.session.expires_at.send_replace(now.saturating_sub(1));
        assert_eq!(grant.visible_until(), now.saturating_sub(1));
        assert_eq!(grant.state_label(now), "expired");
        assert_eq!(
            public_grant(&grant, now)["visibleUntil"],
            json!(now.saturating_sub(1))
        );
        assert_eq!(
            admit_pending(&grant, &sessions),
            Err("computer_agent_grant_expired")
        );
        // An ended authorization also stops blocking a fresh one for the same scope.
        let fresh = grant_for(&sessions, &owner, now + 120_000, false);
        assert!(grants.reserve(fresh).is_ok());
    }

    /// The other half of the upstream predicate: a decided (`v.decision IS NOT NULL`) or
    /// stopped (`r."stopRequestedAt" IS NOT NULL`) review is never visible again, and a
    /// request queued behind another tool call must not keep waiting for one. The fixed
    /// ten-second window is gone, so the wait is bounded only by the transport.
    #[test]
    fn a_decided_or_stopped_authorization_is_not_visible_and_is_not_waited_for() {
        let (sessions, owner, _token) = browser();
        let now = wall_clock();
        assert!(
            gate_budget() > Duration::from_secs(10),
            "the approval window is no longer a fixed ten seconds"
        );

        // Decided: the waiting request is refused at once instead of waiting out a window.
        let decided = grant_for(&sessions, &owner, now + 120_000, true);
        let _held = decided.run.lock().unwrap();
        assert_eq!(
            decided.gate().map(|_| ()),
            Err("computer_agent_grant_revoked")
        );

        // Stopped: same answer, and the deadline is irrelevant once it is closed.
        let stopped = grant_for(&sessions, &owner, now + 120_000, false);
        stopped.closed.store(true, Ordering::Release);
        let _held = stopped.run.lock().unwrap();
        assert_eq!(
            stopped.gate().map(|_| ()),
            Err("computer_agent_grant_revoked")
        );

        // Lease ended while the request was queued: expiry, not a busy answer.
        let lapsed = grant_for(&sessions, &owner, now + 120_000, false);
        lapsed
            .session
            .expires_at
            .send_replace(now.saturating_sub(1));
        let _held = lapsed.run.lock().unwrap();
        assert_eq!(
            lapsed.gate().map(|_| ()),
            Err("computer_agent_grant_expired")
        );
    }

    #[test]
    fn an_unprovable_fence_is_reported_as_unconfirmed_cleanup() {
        let fake = FakeMcp::new();
        // The server exists and is enabled: the MCP half of the cleanup can still run.
        fake.present(true, &["assistant-1"], "");
        let grants = AgentGrants::for_test(fake.clone());
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        {
            let mut run = grant.run.lock().unwrap();
            run.view_id = Some("dead".repeat(16));
        }
        // The private session is already inert, so the provider refuses to fence. The
        // caller must not mistake that for a clean revoke.
        let _ = grant.sessions.revoke(&grant.session);
        let computer = idle_computer();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let outcome = runtime.block_on(async { retire(&computer, &grants.mcp, &grant).await });
        assert_eq!(outcome.unwrap_err(), "computer_agent_cleanup_unconfirmed");
        assert!(grant.revoked.load(Ordering::Acquire));
        // MCP cleanup still runs, so the server cannot stay enabled.
        assert!(fake.names().contains(&"set_enabled"));
        assert!(fake.names().contains(&"delete"));
    }

    #[test]
    fn unsupported_hosts_fail_closed_without_touching_core() {
        let grants = AgentGrants::with_config(None, FakeMcp::new());
        assert!(grants.supported().is_err());
        let report = grants.report();
        assert_eq!(report["configured"], json!(false));
        assert_eq!(report["reason"], json!("computer_agent_unsupported"));
        assert_eq!(report["maxGrantSeconds"], json!(300));
        assert_eq!(report["piEnabled"], json!(false));
    }

    #[test]
    fn mcp_parameter_payloads_carry_no_secret_material() {
        let fake = FakeMcp::new();
        let grants = AgentGrants::for_test(fake.clone());
        let owner = "o".repeat(64);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let digest = grants.mcp.digest(owner.clone()).await.unwrap();
            let (server_id, digest) = grants
                .mcp
                .create(owner.clone(), digest, "{\"mcpServers\":{}}".to_owned())
                .await
                .unwrap();
            let digest = grants
                .mcp
                .set_members(
                    owner.clone(),
                    digest,
                    server_id.clone(),
                    "assistant-1".to_owned(),
                )
                .await
                .unwrap();
            grants
                .mcp
                .set_enabled(owner.clone(), digest, server_id, true)
                .await
                .unwrap();
        });
        let serialized = fake.serialized();
        assert!(!serialized.contains("Bearer"));
        assert!(!serialized.contains("LOOM_COMPUTER_AGENT_TOKEN"));
        assert!(serialized.contains("server-abc12345"));
    }

    // ---- finding 1/4: pending admission and pending conflicts -------------------------

    /// A reservation exists before the browser has a token, so it is created `revoked`.
    /// Creation must therefore use pending admission, or no grant can ever be minted.
    #[test]
    fn pending_grant_can_still_be_created() {
        let (sessions, owner, _token) = browser();
        let fake = FakeMcp::new();
        let grants = AgentGrants::for_test(fake.clone());
        let pending = grant_for(&sessions, &owner, wall_clock() + 60_000, true);
        assert!(
            pending.revoked.load(Ordering::Acquire),
            "pending starts revoked"
        );
        assert!(!pending.closed.load(Ordering::Acquire));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let outcome = runtime.block_on(async {
            run_creation(
                &grants.mcp,
                &sessions,
                &pending,
                &pending.authority.owner_id,
                "{\"mcpServers\":{\"loom-computer-agent-1\":{}}}".to_owned(),
            )
            .await
        });
        assert_eq!(outcome.ok(), Some("server-abc12345".to_owned()));
        assert_eq!(fake.names(), vec!["create", "set_members", "set_enabled"]);
        // The token is still fenced off until the grant is published as live.
        assert_eq!(
            admit(&pending, &sessions).err(),
            Some("computer_agent_grant_revoked")
        );
    }

    /// The same grant, once a retirement has started, must never create anything.
    #[test]
    fn closed_pending_grant_creates_nothing() {
        let (sessions, owner, _token) = browser();
        let fake = FakeMcp::new();
        let grants = AgentGrants::for_test(fake.clone());
        let pending = grant_for(&sessions, &owner, wall_clock() + 60_000, true);
        pending.closed.store(true, Ordering::Release);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let outcome = runtime.block_on(async {
            run_creation(
                &grants.mcp,
                &sessions,
                &pending,
                &pending.authority.owner_id,
                "{}".to_owned(),
            )
            .await
        });
        assert_eq!(outcome.err(), Some("computer_agent_grant_revoked"));
        assert!(fake.names().is_empty(), "no Core write may happen");
    }

    /// Two parallel creations for the same assistant+device+scope must not both publish.
    /// A pending reservation counts as the conflict, because it is not `revoked`-live yet.
    #[test]
    fn two_pending_reservations_conflict() {
        let (sessions, owner, _token) = browser();
        let grants = AgentGrants::for_test(FakeMcp::new());
        let first = grant_for(&sessions, &owner, wall_clock() + 60_000, true);
        grants.reserve(first.clone()).unwrap();
        let mut second = grant_for(&sessions, &owner, wall_clock() + 60_000, true);
        Arc::get_mut(&mut second).unwrap().digest = [7; 32];
        assert_eq!(
            grants.reserve(second).err(),
            Some("computer_agent_grant_conflict")
        );
        // A retired reservation frees the slot again.
        first.closed.store(true, Ordering::Release);
        let mut third = grant_for(&sessions, &owner, wall_clock() + 60_000, true);
        Arc::get_mut(&mut third).unwrap().digest = [8; 32];
        assert!(grants.reserve(third).is_ok());
    }

    // ---- finding 5: the live server state, not the stored stamp ------------------------

    /// The canonical definition the fixture grants were created from. Tests must supply it
    /// explicitly: there is no path where a missing expectation authorizes a tool call.
    fn fixture_definition(grant_id: &str) -> Value {
        let digest_text = "a".repeat(64);
        let mut servers = serde_json::Map::new();
        servers.insert(
            format!("loom-computer-agent-{}", &grant_id[..grant_id.len().min(8)]),
            json!({
                "command": "/opt/python3",
                "args": ["/opt/mcp_bridge.py"],
                "env": {
                    "LOOM_COMPUTER_AGENT_GRANT": grant_id,
                    "LOOM_COMPUTER_AGENT_ENDPOINT": "http://127.0.0.1:8443/api/v1/computer-agent/rpc",
                    "LOOM_COMPUTER_AGENT_ORIGIN": "http://127.0.0.1:8443",
                    "LOOM_COMPUTER_AGENT_RUNTIME": "pi",
                    "LOOM_COMPUTER_AGENT_SUBJECT": "assistant-1",
                    "LOOM_COMPUTER_AGENT_SCOPE": "control",
                    "LOOM_COMPUTER_AGENT_DIGEST": digest_text,
                    "LOOM_COMPUTER_AGENT_TOKEN_FILE": "/tmp/grants/token-abc",
                },
            }),
        );
        json!({ "mcpServers": servers })
    }

    #[test]
    fn a_disabled_unassigned_or_replaced_server_revokes_the_grant() {
        let (sessions, owner, _token) = browser();
        // No token file, so this test isolates the enabled/assignment checks.
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        assert!(grant.token_path.is_none());
        let assistant = grant.authority.bot_id.clone();
        let definition = fixture_definition(&grant.id).to_string();
        let state = |enabled: bool, assigned: Vec<String>| ServerState {
            enabled,
            assigned,
            definition: definition.clone(),
        };
        assert!(server_authorizes(&state(true, vec![assistant.clone()]), &grant).is_ok());
        for refused in [
            state(false, vec![assistant.clone()]),
            state(true, Vec::new()),
            state(true, vec!["other".to_owned()]),
            state(true, vec![assistant.clone(), "other".to_owned()]),
        ] {
            assert_eq!(
                server_authorizes(&refused, &grant).err(),
                Some("computer_agent_grant_revoked"),
                "enabled={} assigned={:?}",
                refused.enabled,
                refused.assigned
            );
        }
    }

    /// The definition comparison is what stops a re-pointed server from inheriting a grant.
    /// Every negative case keeps the grant id and the token-file basename intact, so only a
    /// structural comparison can refuse them.
    #[test]
    #[allow(clippy::to_string_in_format_args)]
    fn a_definition_that_is_not_this_grant_is_refused() {
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let id = grant.id.clone();
        let assistant = grant.authority.bot_id.clone();
        let expected = fixture_definition(&id);
        let name = format!("loom-computer-agent-{}", &id[..id.len().min(8)]);
        let digest_text = "a".repeat(64);
        let state = |definition: String| ServerState {
            enabled: true,
            assigned: vec![assistant.clone()],
            definition,
        };
        assert!(server_authorizes(&state(expected.to_string()), &grant).is_ok());

        // Object key order is immaterial: Core may re-serialize the same definition. The
        // text is written by hand because `serde_json::Map` would sort the keys anyway.
        let reordered = format!(
            concat!(
                r#"{{"mcpServers":{{"{name}":{{"env":{{"LOOM_COMPUTER_AGENT_TOKEN_FILE":"/tmp/grants/token-abc","#,
                r#""LOOM_COMPUTER_AGENT_SCOPE":"control","#,
                r#""LOOM_COMPUTER_AGENT_SUBJECT":"assistant-1","#,
                r#""LOOM_COMPUTER_AGENT_RUNTIME":"pi","#,
                r#""LOOM_COMPUTER_AGENT_DIGEST":"{digest}","#,
                r#""LOOM_COMPUTER_AGENT_ORIGIN":"http://127.0.0.1:8443","#,
                r#""LOOM_COMPUTER_AGENT_ENDPOINT":"http://127.0.0.1:8443/api/v1/computer-agent/rpc","#,
                r#""LOOM_COMPUTER_AGENT_GRANT":"{id}"}},"#,
                r#""args":["/opt/mcp_bridge.py"],"command":"/opt/python3"}}}}}}"#,
            ),
            name = name,
            id = id,
            digest = digest_text,
        );
        assert!(
            server_authorizes(&state(reordered), &grant).is_ok(),
            "a re-serialized definition must still authorize"
        );

        let mut command_changed = expected.clone();
        command_changed["mcpServers"][name.as_str()]["command"] = json!("/opt/other-python");
        let mut args_changed = expected.clone();
        args_changed["mcpServers"][name.as_str()]["args"] =
            json!(["/opt/mcp_bridge.py", "--extra"]);
        let mut args_duplicated = expected.clone();
        args_duplicated["mcpServers"][name.as_str()]["args"] =
            json!(["/opt/mcp_bridge.py", "/opt/mcp_bridge.py"]);
        let mut endpoint_changed = expected.clone();
        endpoint_changed["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_ENDPOINT"] =
            json!("http://127.0.0.1:9999/api/v1/computer-agent/rpc");
        let mut origin_changed = expected.clone();
        origin_changed["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_ORIGIN"] =
            json!("http://127.0.0.1:9999");
        let mut token_path_changed = expected.clone();
        token_path_changed["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_TOKEN_FILE"] =
            json!("/tmp/grants/other/token-abc");
        let mut extra_server = expected.clone();
        extra_server["mcpServers"]["someone-else"] = json!({
            "command": "/opt/python3",
            "args": ["/opt/mcp_bridge.py"],
            "env": {}
        });
        let mut extra_env = expected.clone();
        extra_env["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_TIMEOUT_SECONDS"] =
            json!("60");
        // The authority is inside the definition, so a definition re-pointed at another
        // runtime, member or scope is not this grant either.
        let mut runtime_changed = expected.clone();
        runtime_changed["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_RUNTIME"] =
            json!("claude-code-cli");
        let mut subject_changed = expected.clone();
        subject_changed["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_SUBJECT"] =
            json!("assistant-2");
        let mut scope_changed = expected.clone();
        scope_changed["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_SCOPE"] =
            json!("view");

        for (case, foreign) in [
            ("command", command_changed),
            ("args", args_changed),
            ("args-duplicated", args_duplicated),
            ("endpoint", endpoint_changed),
            ("origin", origin_changed),
            ("token-path", token_path_changed),
            ("extra-server", extra_server),
            ("extra-env", extra_env),
            ("runtime", runtime_changed),
            ("subject", subject_changed),
            ("scope", scope_changed),
        ] {
            assert_eq!(
                server_authorizes(&state(foreign.to_string()), &grant).err(),
                Some("computer_agent_grant_revoked"),
                "a replaced definition ({case}) must not inherit the grant"
            );
        }

        // A duplicate key decodes to the last value, so a payload that first repeats the
        // canonical definition and then overrides it must still be refused.
        let duplicate_keys = format!(
            concat!(
                r#"{{"mcpServers":{{"{name}":{first},"{name}":"#,
                r#"{{"command":"/opt/other-python","args":["/opt/mcp_bridge.py"],"#,
                r#""env":{{"LOOM_COMPUTER_AGENT_TOKEN_FILE":"/tmp/grants/token-abc","#,
                r#""LOOM_COMPUTER_AGENT_GRANT":"{id}"}}}}}}}}"#,
            ),
            name = name,
            id = id,
            first = expected["mcpServers"][name.as_str()].to_string(),
        );
        assert_eq!(
            server_authorizes(&state(duplicate_keys), &grant).err(),
            Some("computer_agent_grant_revoked"),
            "a duplicate key that overrides the definition must not inherit the grant"
        );

        // Undecodable or absent expectations authorize nothing.
        for foreign in [String::new(), "not json".to_owned(), "{}".to_owned()] {
            assert_eq!(
                server_authorizes(&state(foreign), &grant).err(),
                Some("computer_agent_grant_revoked")
            );
        }
        let mut unrecorded = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        *Arc::get_mut(&mut unrecorded)
            .unwrap()
            .expected_definition
            .lock()
            .unwrap() = None;
        assert_eq!(
            server_authorizes(&state(expected.to_string()), &unrecorded).err(),
            Some("computer_agent_grant_revoked"),
            "a grant with no recorded definition must never authorize"
        );
    }

    /// The real Core store is the only fixture that can prove all three halves at once: the
    /// configuration digest is Core's own `sha256:` value, the public view masks the
    /// token-file path (so that text can never authorize), and `mcp.servers.reveal` at the
    /// same digest hands back exactly the definition this Host minted.
    ///
    /// Before this fix the read used the wrapped `config.servers` shape (empty on the flat
    /// view, so every tool call saw "server gone") and compared the *masked* public
    /// `definitionJson`, so no real grant could ever authorize its own server.
    #[test]
    fn the_masked_public_view_cannot_grant_but_the_exact_reveal_does() {
        use loom_core::mcp::{
            CreateMcpServerParams, McpConfigStore, McpMutationResult, RevealMcpServerParams,
            SetMcpMembersParams, SetMcpServerEnabledParams,
        };
        let (sessions, owner, _token) = browser();
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        let assistant = grant.authority.bot_id.clone();
        let known: std::collections::BTreeSet<String> = [assistant.clone()].into_iter().collect();
        let root = std::env::temp_dir().join(format!("loom-mcp-{}", crate::new_token().unwrap()));
        let store = McpConfigStore::new(root.join(".loom/mcp.json"));

        // Mint through the real store exactly what this grant recorded.
        let definition = fixture_definition(&grant.id).to_string();
        let created = store
            .create(
                CreateMcpServerParams {
                    expected_config_digest: store.get(&known).unwrap().config_digest,
                    definition_json: definition.clone(),
                },
                &known,
            )
            .unwrap();
        let McpMutationResult::Ok {
            config_digest: created_digest,
            config,
            ..
        } = created
        else {
            panic!("the real store must accept the minted definition");
        };
        let server_id = config.servers[0].server_id.clone();
        let members = store
            .set_members(
                SetMcpMembersParams {
                    expected_config_digest: created_digest,
                    server_id: server_id.clone(),
                    agent_ids: vec![assistant.clone()],
                    acknowledge_high_risk: false,
                },
                &known,
            )
            .unwrap();
        assert!(
            matches!(members, McpMutationResult::Ok { .. }),
            "the created server must be assigned to this assistant"
        );
        // `create` always stores `enabled: false` (`mcp.rs:713`), so the real sequence needs
        // the same explicit enable the production path performs.
        let McpMutationResult::Ok {
            config_digest: members_digest,
            ..
        } = members
        else {
            panic!("the assignment must succeed");
        };
        let enabled = store
            .set_enabled(
                SetMcpServerEnabledParams {
                    expected_config_digest: members_digest,
                    server_id: server_id.clone(),
                    enabled: true,
                    acknowledge_high_risk: false,
                },
                &known,
            )
            .unwrap();
        assert!(
            matches!(enabled, McpMutationResult::Ok { .. }),
            "the created server must be enabled"
        );

        // The flat public view, exactly as `mcp.config.get` serializes it.
        let public = serde_json::to_value(store.get(&known).unwrap()).unwrap();
        let digest = config_digest(&public).expect("the real digest is a canonical sha256");
        assert!(digest.starts_with("sha256:"));
        assert_eq!(digest.len(), "sha256:".len() + 64);
        assert!(
            digest["sha256:".len()..]
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            "the digest suffix is lowercase hex"
        );
        assert_eq!(public["configDigest"].as_str(), Some(digest.as_str()));
        let entry = server_entry(
            public_servers(&public).expect("the real view carries a servers list"),
            &server_id,
        )
        .expect("the exact server entry must be present");
        assert!(entry.enabled);
        assert_eq!(entry.assigned, vec![assistant.clone()]);
        // Core masks the token-file path, so the public text is not this grant's definition.
        let masked = public["servers"][0]["definitionJson"].as_str().unwrap();
        assert!(
            !masked.contains("token-abc"),
            "the public view must not carry the token-file path"
        );
        assert!(
            !definition_matches(masked, &grant),
            "a masked definition can never authorize"
        );

        // The reveal at the same digest returns the exact unmasked definition.
        let revealed = serde_json::to_value(
            store
                .reveal(RevealMcpServerParams {
                    expected_config_digest: digest.clone(),
                    server_id: server_id.clone(),
                })
                .unwrap(),
        )
        .unwrap();
        let definition = revealed_definition(&revealed, &server_id, &digest)
            .expect("the exact reveal must be admitted");
        assert!(
            definition_matches(&definition, &grant),
            "the exact revealed definition authorizes"
        );
        assert!(
            server_authorizes(
                &ServerState {
                    enabled: entry.enabled,
                    assigned: entry.assigned.clone(),
                    definition: definition.clone(),
                },
                &grant
            )
            .is_ok()
        );
        // A reveal that moved the token file is not this grant, even though every other
        // field is byte-identical.
        let mut foreign: Value = serde_json::from_str(&definition).unwrap();
        let name = format!("loom-computer-agent-{}", &grant.id[..grant.id.len().min(8)]);
        foreign["mcpServers"][name.as_str()]["env"]["LOOM_COMPUTER_AGENT_TOKEN_FILE"] =
            json!("/tmp/grants/other/token-abc");
        assert_eq!(
            server_authorizes(
                &ServerState {
                    enabled: entry.enabled,
                    assigned: entry.assigned.clone(),
                    definition: foreign.to_string(),
                },
                &grant
            )
            .err(),
            Some("computer_agent_grant_revoked"),
            "a re-pointed token file must not inherit the grant"
        );
    }

    // ---- finding 6: an unconfirmed cleanup stays visible and retryable ----------------

    #[test]
    fn failed_cleanup_keeps_the_grant_visible_and_can_be_retried() {
        let (sessions, owner, _token) = browser();
        let fake = FakeMcp::new();
        // The server still exists and is disabled, so cleanup reaches `delete`.
        fake.present(false, &[], "");
        fake.fail_delete.store(true, Ordering::SeqCst);
        let grants = AgentGrants::for_test(fake.clone());
        let grant = grant_for(&sessions, &owner, wall_clock() + 60_000, false);
        grant.record_server("server-abc12345");
        grants.publish(grant.clone());
        let computer = idle_computer();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let first = runtime.block_on(async { retire(&computer, &grants.mcp, &grant).await });
        // Physical input dies first, whatever the MCP outcome is.
        assert!(grant.revoked.load(Ordering::Acquire));
        assert_eq!(first.err(), Some("computer_agent_cleanup_unconfirmed"));
        assert!(
            !grant.cleaned.load(Ordering::Acquire),
            "cleanup is not confirmed"
        );
        // Still listed for its owner: the failure is visible, not hidden.
        assert_eq!(grants.owned(&owner.client_id, wall_clock()).len(), 1);
        let shown = public_grant(&grant, wall_clock());
        assert_eq!(shown["state"], json!("revoked"));
        assert_eq!(shown["cleanupPending"], json!(true));
        // A retry after the Core failure clears is allowed and then reports success.
        fake.fail_delete.store(false, Ordering::SeqCst);
        let second = runtime.block_on(async { retire(&computer, &grants.mcp, &grant).await });
        assert!(second.is_ok(), "a proven retry must succeed");
        assert!(grant.cleaned.load(Ordering::Acquire));
        assert_eq!(
            public_grant(&grant, wall_clock())["cleanupPending"],
            json!(false)
        );
    }

    // ---- finding 8: the origin is never downgraded ----------------------------------

    #[test]
    fn an_https_origin_is_refused_instead_of_downgraded() {
        assert_eq!(
            loopback_origin("http://127.0.0.1:8443", 8443).as_deref(),
            Some("http://127.0.0.1:8443")
        );
        // No silent downgrade to `http://`, and no substitution of the scheme.
        assert!(loopback_origin("https://127.0.0.1:8443", 8443).is_none());
        assert!(loopback_origin("https://localhost:8443", 8443).is_none());
        // Everything else that used to be filtered is still filtered.
        assert!(loopback_origin("http://127.0.0.1:8444", 8443).is_none());
        assert!(loopback_origin("http://example.com:8443", 8443).is_none());
        assert!(loopback_origin("http://user@127.0.0.1:8443", 8443).is_none());
        assert!(loopback_origin("http://127.0.0.1:8443/x", 8443).is_none());
    }
}
