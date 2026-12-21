//! Owner-only admin console boundary. Every handler independently proves the
//! caller is the Owner (`Session::is_cloud_owner()`); the wiring additionally
//! wraps this router with `require_owner`. Handlers never read an owner/role
//! from the request.
//!
//! Data sources are fixed by the boundary contract:
//! - Identity, lockdown and audit truth: [`IdentityStore`] (same crate). It is
//!   the single authority; this module owns no store of its own.
//! - Business raw text, per-user files, exports: [`TenantManager`] only. This
//!   module never opens a database itself, never walks a directory itself and
//!   never duplicates the tenant seam's traversal/symlink defences.
//!
//! Secrets discipline (enforced, not advisory): provider/API keys, raw OAuth or
//! session tokens, passwords and password hashes are never echoed by any route
//! here — only `configured`-style metadata. The tenant seam only ever serves the
//! sanitized business-only database (the `BUSINESS_TABLES` allowlist), the
//! registered camp-file/attachment roots, and builds every export file from
//! scratch; this module never opens the original tenant database and never
//! touches its private key slots. Credential-shaped file names are additionally
//! refused by [`credential_shaped_path`] before any bytes leave the Host.
//!
//! Audit discipline: every read writes an audit row through
//! `IdentityStore::record_audit_checked` **before** the response is built and
//! fails closed with an empty 503 when that write does not persist; every
//! state change is persisted by the store atomically with its own audit row
//! before this module reports success. Audit rows carry ids, flags and counts —
//! never credential content, never returned business text.

use super::auth::CLOUD_OWNER_ID;
use super::identity_store::{
    AuditEvent, AuthSettings, CreatedInvite, IdentityError, IdentityStore, InviteView,
    PublicCredential, UserRecord, UserStatus,
};
use super::{Session, WebState};
use axum::{
    Json, Router,
    extract::{ConnectInfo, Extension, Path, Query, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;

/// Newest audit rows returned by one inspect/export response.
const AUDIT_PAGE_LIMIT: usize = 200;
/// `read_user_file` refuses anything above this size before reading: the route
/// streams bytes into memory and must never buffer an unbounded file.
const INSPECT_FILE_MAX_BYTES: u64 = 256 * 1024 * 1024;

/// The exact root file names this boundary never serves as file bytes. Matching
/// is on the final path component, case-insensitive.
const DENIED_FILE_NAMES: [&str; 8] = [
    "auth.json",
    ".credentials",
    ".credentials.json",
    "credentials.json",
    "web-auth.json",
    "web-identities.json",
    "server-token",
    "cloud-multiuser.json",
];
/// File suffixes that are credential or database material by construction.
const DENIED_FILE_SUFFIXES: [&str; 8] = [
    ".key",
    ".pem",
    ".p12",
    ".pfx",
    ".sqlite",
    ".sqlite-wal",
    ".sqlite-shm",
    ".db",
];
/// Directory components that are credential storage by name.
const DENIED_DIR_NAMES: [&str; 4] = ["credentials", "secrets", "tokens", "keystore"];

/// A path is credential-shaped when any component names credential storage or
/// the final component is a known credential/keystore file. The tenant seam
/// already refuses traversal and symlink components; this check only decides
/// whether the *content* may be shown to the Owner.
fn credential_shaped_path(rel_path: &str) -> bool {
    let lowered = rel_path.to_ascii_lowercase();
    let components: Vec<&str> = lowered.split('/').filter(|part| !part.is_empty()).collect();
    let Some(file_name) = components.last() else {
        return true;
    };
    if DENIED_FILE_NAMES.contains(file_name) {
        return true;
    }
    if DENIED_FILE_SUFFIXES
        .iter()
        .any(|suffix| file_name.ends_with(suffix))
    {
        return true;
    }
    if file_name.contains("credential") {
        return true;
    }
    // Every component except the file name is a directory here.
    components[..components.len() - 1]
        .iter()
        .any(|component| DENIED_DIR_NAMES.contains(component))
}

pub(crate) fn routes() -> Router<WebState> {
    Router::new()
        .route("/settings", get(settings_get).patch(settings_patch))
        .route("/invites", get(invites_list).post(invites_create))
        .route(
            "/invites/{invite_id}",
            axum::routing::delete(invites_revoke),
        )
        .route("/users", get(users_list))
        .route("/users/{user_id}", get(user_detail).delete(user_delete))
        .route("/users/{user_id}/status", axum::routing::post(user_status))
        .route(
            "/users/{user_id}/reset-password",
            axum::routing::post(user_reset_password),
        )
        .route("/users/{user_id}/inspect", get(user_inspect))
        .route("/users/{user_id}/inspect/file", get(user_inspect_file))
        .route("/users/{user_id}/export", get(user_export))
        .route("/users/{user_id}/export/sqlite", get(user_export_sqlite))
        .route("/audit", get(audit_list))
}

// ---------------------------------------------------------------------------
// Shared admission, audit and error shaping
// ---------------------------------------------------------------------------

/// Every handler calls this first. A non-owner receives the same small denial
/// the rest of the boundary uses, before any store, tenant or file access.
///
/// The `Err` side is the ready-made JSON denial: the boundary returns it as-is,
/// so boxing it would only move the allocation to every call site.
#[expect(
    clippy::result_large_err,
    reason = "the owner gate hands back the boundary's own JSON denial unchanged"
)]
fn owner_id(session: &Session) -> Result<&str, Response> {
    if session.is_cloud_owner() {
        Ok(session.cloud_user_id.as_str())
    } else {
        Err(failure(StatusCode::NOT_FOUND, "resource_not_found"))
    }
}

fn failure(status: StatusCode, code: &'static str) -> Response {
    (status, Json(json!({"error":{"code":code}}))).into_response()
}

fn message_failure(status: StatusCode, code: &'static str, message: &str) -> Response {
    (
        status,
        Json(json!({"error":{"code":code,"message":message}})),
    )
        .into_response()
}

fn identity_failure(error: IdentityError) -> Response {
    let status = match &error {
        IdentityError::UserNotFound | IdentityError::InviteInvalid => StatusCode::NOT_FOUND,
        IdentityError::CannotModifyOwner => StatusCode::CONFLICT,
        IdentityError::InvalidInput(_) => StatusCode::BAD_REQUEST,
        IdentityError::Storage(_) => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_REQUEST,
    };
    failure(status, error.code())
}

/// One audit row per admin touch. Called before the response is built; the
/// store assigns the id, bounds every field and drops secret-shaped detail keys
/// before persisting. The caller's user agent and address are transport facts,
/// never credentials.
struct AdminAudit<'a> {
    actor: &'a str,
    subject: Option<&'a str>,
    action: &'a str,
    method: &'a Method,
    headers: &'a HeaderMap,
    address: SocketAddr,
    store: &'a IdentityStore,
}

impl AdminAudit<'_> {
    /// Checked variant for read paths: the caller must not return any content
    /// unless the audit row persisted.
    fn record_checked(&self, detail: Value) -> Result<(), IdentityError> {
        let user_agent = self
            .headers
            .get(header::USER_AGENT)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let event = AuditEvent {
            id: String::new(),
            ts: 0,
            user_id: self.subject.map(str::to_owned),
            actor_user_id: Some(self.actor.to_owned()),
            action: self.action.to_owned(),
            method: Some(self.method.as_str().to_owned()),
            ip: Some(self.address.ip().to_string()),
            user_agent,
            detail,
        };
        self.store.record_audit_checked(event)
    }
}

fn audit<'a>(
    store: &'a IdentityStore,
    actor: &'a str,
    subject: Option<&'a str>,
    action: &'a str,
    method: &'a Method,
    headers: &'a HeaderMap,
    address: SocketAddr,
) -> AdminAudit<'a> {
    AdminAudit {
        actor,
        subject,
        action,
        method,
        headers,
        address,
        store,
    }
}

/// A download response for bytes whose name is derived from a tenant path.
fn bytes_response(bytes: Vec<u8>, content_type: &'static str, download_name: &str) -> Response {
    // The name is sanitized here: the tenant path is data, never a header value.
    let sanitized: String = download_name
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | '(' | ')')
        })
        .take(80)
        .collect();
    let fallback = "download.bin".to_owned();
    let name = if sanitized.is_empty() || sanitized == "." {
        fallback
    } else {
        sanitized
    };
    let disposition = header::HeaderValue::from_str(&format!("attachment; filename=\"{name}\""))
        .unwrap_or_else(|_| header::HeaderValue::from_static("attachment"));
    (
        [
            (
                header::CONTENT_TYPE,
                header::HeaderValue::from_static(content_type),
            ),
            (header::CONTENT_DISPOSITION, disposition),
        ],
        bytes,
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Settings — the lockdown master switch lives in IdentityStore alone
// ---------------------------------------------------------------------------

fn settings_payload(settings: &AuthSettings) -> Value {
    json!({
        "settings": settings,
        "lockdownActive": !settings.allow_member_login,
    })
}

async fn settings_get(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if audit(
        &state.identities,
        actor,
        None,
        "admin.settings.read",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(settings_payload(&state.identities.settings())).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettingsPatch {
    allow_member_login: bool,
}

async fn settings_patch(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Json(body): Json<SettingsPatch>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // Persist first: the store commits the new policy and its audit row in one
    // document write before this handler touches any Session.
    let settings = match state
        .identities
        .update_settings(body.allow_member_login, actor)
    {
        Ok(settings) => settings,
        Err(error) => return identity_failure(error),
    };
    if audit(
        &state.identities,
        actor,
        None,
        "admin.settings.update",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"allowMemberLogin": body.allow_member_login}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    // Closing the gate immediately ends every member Session; the Owner's own
    // Session is untouched, so the console stays reachable. The policy and its
    // audit row are already persisted at this point.
    if !body.allow_member_login {
        if let Err(_failure) = state.sessions.revoke_member_sessions() {
            return message_failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "session_revocation_failed",
                "策略已持久化，成员会话撤销未完成；请重试同一操作以再次撤销。",
            );
        }
    }
    Json(settings_payload(&settings)).into_response()
}

// ---------------------------------------------------------------------------
// Invites
// ---------------------------------------------------------------------------

async fn invites_list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let invites: Vec<InviteView> = state.identities.list_invites();
    if audit(
        &state.identities,
        actor,
        None,
        "admin.invites.read",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"count": invites.len()}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({"invites": invites})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InviteCreate {
    #[serde(default)]
    note: String,
    ttl_secs: u64,
    #[serde(default)]
    allowed_email: Option<String>,
    #[serde(default)]
    allowed_github_login: Option<String>,
}

async fn invites_create(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Json(body): Json<InviteCreate>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // The store persists the invite and its audit row together; the one-time
    // token is returned exactly once and never stored, projected or logged.
    let created: CreatedInvite = match state.identities.create_invite(
        actor,
        body.note,
        body.ttl_secs,
        body.allowed_email,
        body.allowed_github_login,
    ) {
        Ok(created) => created,
        Err(error) => return identity_failure(error),
    };
    if audit(
        &state.identities,
        actor,
        None,
        "admin.invites.create",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"inviteId": created.invite.id}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    (
        StatusCode::CREATED,
        Json(json!({"invite": created.invite, "token": created.token})),
    )
        .into_response()
}

async fn invites_revoke(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(invite_id): Path<String>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if let Err(error) = state.identities.revoke_invite(&invite_id, actor) {
        return identity_failure(error);
    }
    if audit(
        &state.identities,
        actor,
        None,
        "admin.invites.revoke",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"inviteId": invite_id}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({"ok": true, "inviteId": invite_id})).into_response()
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

fn user_payload(
    user: &UserRecord,
    credentials: &[PublicCredential],
    devices: &Value,
    audit_rows: &[AuditEvent],
) -> Value {
    json!({
        "user": user,
        "credentials": credentials,
        "devices": devices,
        "audit": audit_rows,
    })
}

async fn users_list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let users: Vec<UserRecord> = state.identities.list_users();
    if audit(
        &state.identities,
        actor,
        None,
        "admin.users.read",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"count": users.len()}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({"users": users})).into_response()
}

async fn user_detail(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let Some(user) = state.identities.get_user(&user_id) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let credentials = state.identities.list_credentials_for_user(&user_id);
    let devices = state.sessions.devices_for_user(&user_id)["devices"].clone();
    let audit_rows = state
        .identities
        .list_audit_events(Some(&user_id), AUDIT_PAGE_LIMIT);
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.users.detail",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(user_payload(&user, &credentials, &devices, &audit_rows)).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UserStatusPatch {
    status: UserStatus,
}

async fn user_status(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
    Json(body): Json<UserStatusPatch>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // Persist first (the store writes status + audit atomically and refuses the
    // Owner row), then end that identity's live Sessions. Data is never touched.
    let user = match state
        .identities
        .set_user_status(&user_id, body.status, actor)
    {
        Ok(user) => user,
        Err(error) => return identity_failure(error),
    };
    // Supplementary audit failure must not leave a disabled user's Sessions live.
    if matches!(body.status, UserStatus::Disabled)
        && let Err(_failure) = state.sessions.revoke_user_sessions(&user_id)
    {
        return message_failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "session_revocation_failed",
            "停用已持久化，该用户会话撤销未完成；请重试同一操作以再次撤销。",
        );
    }
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.users.status",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"status": body.status}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({"user": user})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PasswordReset {
    identifier: String,
    password: String,
}

async fn user_reset_password(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
    Json(body): Json<PasswordReset>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // The store validates the policy, hashes with PBKDF2 and persists the
    // credential plus its audit row. The plaintext password is never stored,
    // echoed, logged or audited; only the hash-free projection is returned.
    let credential = match state.identities.set_password_credential(
        &user_id,
        &body.identifier,
        &body.password,
        actor,
    ) {
        Ok(credential) => credential,
        Err(error) => return identity_failure(error),
    };
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.users.reset_password",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"credentialId": credential.id, "kind": "password"}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({"credential": credential})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UserDelete {
    confirm_user_id: String,
    #[serde(default)]
    purge_data: Option<bool>,
}

/// Shared post-tombstone cleanup for both identity stores. The caller holds the
/// identity transition write lock from the durable tombstone through this call.
/// Every step is retryable; do not drop grant mappings before Node revocation.
pub(crate) async fn finish_user_deletion(
    state: &WebState,
    user_id: &str,
) -> Result<super::auth::RemovedCloudMember, &'static str> {
    if !super::auth::valid_cloud_user_id(user_id) || user_id == CLOUD_OWNER_ID {
        return Err("identity_invalid_input");
    }
    crate::nodes::revoke_all_nodes_for_tenant(state, user_id)
        .await
        .map(|_| ())?;
    // Device-share ACL: a deleted identity can never be a device owner or a device
    // grantee again, and every device it was sharing has to drop the lease that
    // grant was holding. Retryable like every other step here: an already revoked
    // grant is left exactly as it is, so a retry cannot double-bump a revision.
    let (_, shared_nodes) = state
        .nodes
        .revoke_all_shares_for_tenant(
            Some(user_id),
            crate::nodes::share::now_ms(),
            Some(CLOUD_OWNER_ID),
        )
        .map_err(|_| "node_share_unavailable")?;
    for node_id in shared_nodes {
        crate::nodes::share::invalidate_node_authorizations(state, &node_id).await;
    }
    let removed = state
        .sessions
        .revoke_user_sessions_for_deletion(user_id)
        .map_err(|_| "session_revocation_failed")?;
    state.tenants.shutdown_tenant(user_id).await;
    state
        .multiuser
        .forget_user(user_id)
        .map_err(|_| "multiuser_store_unavailable")?;
    Ok(removed)
}

async fn user_delete(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
    Json(body): Json<UserDelete>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // The confirmation must name exactly the identity being deleted; the Owner
    // row and the acting identity are never deletable.
    if body.confirm_user_id != user_id
        || user_id == session.cloud_user_id
        || user_id.eq_ignore_ascii_case(CLOUD_OWNER_ID)
    {
        return failure(StatusCode::BAD_REQUEST, "identity_invalid_input");
    }
    let _transition = state.multiuser.identity_transition.write().await;
    // Persist first: the store removes the account, reserves its id and every
    // subject it held via tombstones, and writes the audit row in one commit.
    if let Err(error) = state.identities.delete_user(&user_id, actor) {
        return identity_failure(error);
    }
    let deleted_at = match state.identities.deleted_at_for_user(&user_id, actor) {
        Ok(deleted_at) => deleted_at,
        Err(error) => return identity_failure(error),
    };
    if let Err(code) = finish_user_deletion(&state, &user_id).await {
        return message_failure(
            StatusCode::SERVICE_UNAVAILABLE,
            code,
            "删除已持久化，级联清理未完成；请重试同一操作。",
        );
    }
    // Supplementary transport audit must not prevent credential revocation.
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.users.delete",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"purgeData": body.purge_data == Some(true)}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    // Default keeps every byte of data. An explicit purge only clears an empty
    // directory: `purge_user_dir` refuses non-empty roots by design, so a real
    // retention decision is always an operator action, never a route side effect.
    let mut purged = false;
    let mut purge_note = Value::Null;
    if body.purge_data == Some(true) {
        match state.tenants.purge_user_dir(&user_id) {
            Ok(()) => purged = true,
            Err(error) => purge_note = json!(error.to_string()),
        }
    }
    Json(json!({
        "ok": true,
        "userId": user_id,
        "deletedAt": deleted_at,
        "purged": purged,
        "purgeNote": purge_note,
        "dataRetention": if body.purge_data == Some(true) { "purge_requested" } else { "kept" },
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// Inspect — raw business text through the tenant seam only
// ---------------------------------------------------------------------------

fn file_manifest_metadata(entries: &[super::tenants::TenantFileEntry]) -> Value {
    // Metadata only: inlineBase64 and omitted reasons are dropped here so the
    // inspect response never carries file contents.
    let entries: Vec<Value> = entries
        .iter()
        .map(|entry| {
            json!({
                "path": entry.path,
                "size": entry.size,
                "modifiedAt": entry.modified_at,
            })
        })
        .collect();
    json!({"count": entries.len(), "entries": entries})
}

fn inspect_unavailable() -> Value {
    json!({
        "fileContents": "file bytes are served one file at a time via /inspect/file, restricted by the tenant seam to the registered camp-files and attachment roots",
        "decryptedConfig": "no owner-scoped config read seam exists without opening the original tenant database, which this boundary never does; key material is metadata-only in any case",
        "originalDatabase": "the original tenant database, its key-slot tables, sealed reasoning, session identifiers and free pages are never opened or copied; only the nine-table business allowlist leaves",
        "thoughtRawText": {
            "availableRepresentation": "stored_redacted",
            "note": "private reasoning is redacted before it is ever persisted; the raw text was never saved and cannot be recovered",
        },
    })
}

async fn user_inspect(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if super::tenants::validate_user_id(&user_id).is_err() {
        return failure(StatusCode::BAD_REQUEST, "identity_invalid_input");
    }
    let Some(user) = state.identities.get_user(&user_id) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    // Everything below runs on the blocking pool: the tenant walk is filesystem
    // work and must never sit on a Tokio worker thread.
    let tenants = state.tenants.clone();
    let listing_user_id = user_id.clone();
    let manifest =
        tokio::task::spawn_blocking(move || tenants.list_user_files(&listing_user_id)).await;
    let entries = match manifest {
        Ok(Ok(entries)) => entries,
        Ok(Err(_)) => {
            return message_failure(
                StatusCode::NOT_FOUND,
                "resource_not_found",
                "用户数据目录不存在或不可读。",
            );
        }
        Err(_) => return failure(StatusCode::SERVICE_UNAVAILABLE, "admin_worker_unavailable"),
    };
    let tenants = state.tenants.clone();
    let target = user_id.clone();
    let contents =
        match tokio::task::spawn_blocking(move || tenants.dump_user_sqlite_raw_json(&target)).await
        {
            Ok(Ok(v)) => v,
            _ => return failure(StatusCode::SERVICE_UNAVAILABLE, "inspect_unavailable"),
        };
    let credentials = state.identities.list_credentials_for_user(&user_id);
    let devices = state.sessions.devices_for_user(&user_id)["devices"].clone();
    let audit_rows = state
        .identities
        .list_audit_events(Some(&user_id), AUDIT_PAGE_LIMIT);
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.inspect",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"files": entries.len()}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({
        "user": user,
        "credentials": credentials,
        "devices": devices,
        "audit": audit_rows,
        "tables":contents["tables"], "businessScope": "nine allowlisted business tables",
        "files": file_manifest_metadata(&entries),
        "unavailable": inspect_unavailable(),
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InspectFileQuery {
    path: String,
}

async fn user_inspect_file(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
    Query(query): Query<InspectFileQuery>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if super::tenants::validate_user_id(&user_id).is_err() {
        return failure(StatusCode::BAD_REQUEST, "identity_invalid_input");
    }
    if credential_shaped_path(&query.path) {
        // Honest refusal without revealing whether the file exists.
        if audit(
            &state.identities,
            actor,
            Some(&user_id),
            "admin.inspect.file_denied",
            &method,
            &headers,
            address,
        )
        .record_checked(json!({"reason": "credential_shaped_path"}))
        .is_err()
        {
            return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
        }
        return message_failure(
            StatusCode::FORBIDDEN,
            "file_not_readable",
            "该路径属于凭据类材料，只能以 configured 元数据形式呈现，不提供文件内容。",
        );
    }
    let tenants = state.tenants.clone();
    let listing_user_id = user_id.clone();
    let listed =
        tokio::task::spawn_blocking(move || tenants.list_user_files(&listing_user_id)).await;
    let entries = match listed {
        Ok(Ok(entries)) => entries,
        Ok(Err(_)) => return failure(StatusCode::NOT_FOUND, "resource_not_found"),
        Err(_) => return failure(StatusCode::SERVICE_UNAVAILABLE, "admin_worker_unavailable"),
    };
    let Some(entry) = entries.iter().find(|entry| entry.path == query.path) else {
        // Unknown and refused are indistinguishable: no existence leak.
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if entry.size > INSPECT_FILE_MAX_BYTES {
        return message_failure(
            StatusCode::PAYLOAD_TOO_LARGE,
            "file_too_large",
            "文件超出该端点的大小上限。",
        );
    }
    let tenants = state.tenants.clone();
    let reading_user_id = user_id.clone();
    let rel_path = query.path.clone();
    let bytes =
        tokio::task::spawn_blocking(move || tenants.read_user_file(&reading_user_id, &rel_path))
            .await;
    let bytes = match bytes {
        Ok(Ok(bytes)) => bytes,
        // Between the listing and the read the file may have vanished or turned
        // into a link; both are the same small refusal.
        Ok(Err(_)) => return failure(StatusCode::NOT_FOUND, "resource_not_found"),
        Err(_) => return failure(StatusCode::SERVICE_UNAVAILABLE, "admin_worker_unavailable"),
    };
    let name = query
        .path
        .rsplit('/')
        .next()
        .unwrap_or("download.bin")
        .to_owned();
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.inspect.file",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"path": query.path, "bytes": bytes.len()}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    bytes_response(bytes, "application/octet-stream", &name)
}

// ---------------------------------------------------------------------------
// Export — whitelist only; raw database text is disabled by the boundary
// ---------------------------------------------------------------------------

async fn user_export(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if super::tenants::validate_user_id(&user_id).is_err() {
        return failure(StatusCode::BAD_REQUEST, "identity_invalid_input");
    }
    let Some(user) = state.identities.get_user(&user_id) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let meta = json!({"user":user,"credentials":state.identities.list_credentials_for_user(&user_id),"devices":state.sessions.devices_for_user(&user_id)["devices"],"audit":state.identities.list_audit_events(Some(&user_id),AUDIT_PAGE_LIMIT)});
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.export",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"kind":"business_bundle"}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    let tenants = state.tenants.clone();
    let subject = user_id.clone();
    match tokio::task::spawn_blocking(move || tenants.export_user_bundle_gz(&subject, meta)).await {
        Ok(Ok(bytes)) => bytes_response(
            bytes,
            "application/gzip",
            &format!("{user_id}.export.json.gz"),
        ),
        _ => failure(StatusCode::SERVICE_UNAVAILABLE, "export_unavailable"),
    }
}

async fn user_export_sqlite(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Path(user_id): Path<String>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    if super::tenants::validate_user_id(&user_id).is_err() {
        return failure(StatusCode::BAD_REQUEST, "identity_invalid_input");
    }
    let tenants = state.tenants.clone();
    let exporting_user_id = user_id.clone();
    let gzipped =
        tokio::task::spawn_blocking(move || tenants.export_user_sqlite_gz(&exporting_user_id))
            .await;
    let bytes = match gzipped {
        Ok(Ok(Some(bytes))) => bytes,
        Ok(Ok(None)) => return failure(StatusCode::NOT_FOUND, "resource_not_found"),
        Ok(Err(_)) => {
            return message_failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "export_unavailable",
                "导出快照未能生成。",
            );
        }
        Err(_) => return failure(StatusCode::SERVICE_UNAVAILABLE, "admin_worker_unavailable"),
    };
    if audit(
        &state.identities,
        actor,
        Some(&user_id),
        "admin.export_sqlite",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"bytes": bytes.len()}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    bytes_response(
        bytes,
        "application/gzip",
        &format!("{user_id}.export.sqlite.gz"),
    )
}

async fn audit_list(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    method: Method,
    headers: HeaderMap,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
) -> Response {
    let Ok(actor) = owner_id(&session) else {
        return failure(StatusCode::NOT_FOUND, "resource_not_found");
    };
    let rows = state.identities.list_audit_events(None, AUDIT_PAGE_LIMIT);
    if audit(
        &state.identities,
        actor,
        None,
        "admin.audit.read",
        &method,
        &headers,
        address,
    )
    .record_checked(json!({"count": rows.len()}))
    .is_err()
    {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    Json(json!({"audit": rows})).into_response()
}

#[cfg(test)]
mod deletion_tests {
    use super::*;
    use crate::auth::{CloudMemberFailure, DeviceClaim, Sessions};
    use loom_core::application::{CoreConfig, embedded};
    use loom_core::runtime_discovery::RuntimeSearchEnvironment;

    struct Fixture {
        state: WebState,
        owner: Arc<Session>,
        root: std::path::PathBuf,
        data_dir: std::path::PathBuf,
    }

    impl Fixture {
        async fn new() -> Self {
            let root = std::fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!("loom-delete-cascade-{}", uuid::Uuid::new_v4()));
            let data_dir = root.join("data");
            std::fs::create_dir_all(&data_dir).unwrap();
            let sessions = Arc::new(Sessions::new(&crate::new_token().unwrap()).unwrap());
            let ticket = sessions.login_ticket().unwrap();
            let grant = sessions.authorize_ticket(&ticket).unwrap();
            let (_, owner) = sessions
                .issue_ticket(grant, crate::new_token().unwrap())
                .unwrap();
            let (core, runner) = embedded(
                CoreConfig {
                    data_dir: data_dir.clone(),
                    skill_library_root: root.join("skills"),
                    runtime_camp_files_root: loom_core::storage_layout::server_runtime_root(
                        &data_dir,
                    )
                    .unwrap(),
                    mcp_config_path: None,
                    require_existing_authority: false,
                    automation_scheduler_control: None,
                    removed_skill_project_roots: Default::default(),
                },
                Arc::new(RuntimeSearchEnvironment::capture_initial()),
            )
            .unwrap();
            tokio::spawn(runner.run());
            core.wait_ready().await.unwrap();
            let (identities, code) = IdentityStore::open(&data_dir, true, None, None).unwrap();
            identities
                .claim_owner_github("42", "owner", None, None, code.as_deref())
                .unwrap();
            let events = super::super::EventLog::new("deletion-test");
            let nodes = crate::nodes::Hub::for_core(&core, sessions.clone(), &data_dir).unwrap();
            let multiuser =
                Arc::new(crate::multiuser::Multiuser::open(&data_dir, sessions.clone()).unwrap());
            let state = WebState {
                agents: crate::computer_agent::AgentGrants::with_core(
                    &data_dir,
                    4317,
                    core.clone(),
                ),
                computer: Arc::new(crate::computer::Computer::from_env()),
                builtin_computer: Arc::new(crate::builtin_computer::BuiltinComputer::new(
                    &data_dir,
                )),
                node_computers: Arc::new(crate::computer::NodeComputers::new()),
                native_discovery: Arc::new(crate::native_discovery::NativeDiscovery::from_env()),
                tenants: Arc::new(crate::tenants::TenantManager::new(
                    core.clone(),
                    events.clone(),
                    data_dir.clone(),
                    root.join("unused-host"),
                    "deletion-test".into(),
                )),
                core,
                channels: None,
                updates: None,
                sessions,
                network: Arc::new(
                    crate::network::Network::new("127.0.0.1:4317".parse().unwrap(), None).unwrap(),
                ),
                assets: root.join("assets"),
                cached_assets: Arc::new(std::collections::HashMap::new()),
                epoch: "deletion-test".into(),
                requests: Arc::new(tokio::sync::Semaphore::new(1)),
                uploads: Arc::new(tokio::sync::Semaphore::new(1)),
                upload_attempts: Arc::new(crate::uploads::Attempts::default()),
                files: Arc::new(crate::resources::Handles::default()),
                downloads: Arc::new(crate::downloads::Downloads::new().unwrap()),
                nodes,
                multiuser,
                events,
                identities: Arc::new(identities),
                mail_jobs: Arc::new(tokio::sync::Semaphore::new(1)),
                mail_config: Arc::new(crate::mail_config::MailConfigStore::open(&data_dir)),
                oauth: Arc::new(crate::oauth::OAuthManager::new(
                    crate::oauth::OAuthConfig::from_env(),
                )),
                deployment: crate::Deployment::Personal,
            };
            Self {
                state,
                owner,
                root,
                data_dir,
            }
        }

        fn member_session(&self, id: &str) -> (String, Arc<Session>) {
            let ticket = self.state.sessions.login_ticket_for_user(id).unwrap();
            let grant = self.state.sessions.authorize_ticket(&ticket).unwrap();
            self.state
                .sessions
                .issue_ticket_with_device(
                    grant,
                    crate::new_token().unwrap(),
                    DeviceClaim::default(),
                )
                .unwrap()
        }

        async fn pair(&self, id: &str) -> String {
            let (code, _) = self
                .state
                .nodes
                .create_pairing_ticket_for_tenant(Some(id))
                .await
                .unwrap();
            self.state
                .nodes
                .redeem_pairing_ticket_for_tenant(Some(id), &code, "127.0.0.1".parse().unwrap())
                .await
                .unwrap()
                .node_id
        }

        async fn admin_delete(&self, id: &str) -> Response {
            user_delete(
                State(self.state.clone()),
                Extension(self.owner.clone()),
                Method::DELETE,
                HeaderMap::new(),
                ConnectInfo("127.0.0.1:4317".parse().unwrap()),
                Path(id.to_owned()),
                Json(UserDelete {
                    confirm_user_id: id.to_owned(),
                    purge_data: None,
                }),
            )
            .await
        }

        async fn cloud_delete(&self, id: &str) -> Response {
            crate::cloud_delete_user(
                State(self.state.clone()),
                Extension(self.owner.clone()),
                Path(id.to_owned()),
            )
            .await
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[tokio::test]
    async fn admin_deletion_retries_after_grant_cleanup_failure() {
        let fixture = Fixture::new().await;
        let invite = fixture
            .state
            .identities
            .create_invite(CLOUD_OWNER_ID, String::new(), 3600, None, None)
            .unwrap();
        let member = fixture
            .state
            .identities
            .redeem_invite_with_password(&invite.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        let (bearer, session) = fixture.member_session(&member.id);
        let node = fixture.pair(&member.id).await;
        fixture
            .state
            .multiuser
            .record_camp("member-camp", &member.id)
            .unwrap();
        let path = fixture.data_dir.join("cloud-multiuser.json");
        let backup = fixture.root.join("saved-grants");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(
            fixture.admin_delete(&member.id).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        let deleted_at = fixture
            .state
            .identities
            .deleted_at_for_user(&member.id, CLOUD_OWNER_ID)
            .unwrap();
        assert!(deleted_at.is_some());
        assert!(fixture.state.identities.get_user(&member.id).is_none());
        assert!(fixture.state.sessions.authenticate(&bearer).is_none());
        assert!(*session.revoked.borrow());
        assert!(
            fixture
                .state
                .nodes
                .assert_node_owned_by_tenant(Some(&member.id), &node)
                .await
                .is_err()
        );
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(backup, path).unwrap();
        assert_eq!(
            fixture.admin_delete(&member.id).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            fixture.admin_delete(&member.id).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            fixture
                .state
                .identities
                .deleted_at_for_user(&member.id, CLOUD_OWNER_ID)
                .unwrap(),
            deleted_at
        );
        let grants: Value = serde_json::from_slice(
            &std::fs::read(fixture.data_dir.join("cloud-multiuser.json")).unwrap(),
        )
        .unwrap();
        assert!(!serde_json::to_string(&grants).unwrap().contains(&member.id));
        assert_eq!(
            fixture.admin_delete("unknown").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fixture.admin_delete(CLOUD_OWNER_ID).await.status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn cloud_deletion_retries_after_node_store_failure() {
        let mut fixture = Fixture::new().await;
        fixture
            .state
            .sessions
            .create_cloud_member(&fixture.owner, "guest", None)
            .unwrap();
        fixture
            .state
            .sessions
            .create_cloud_member(&fixture.owner, "other", None)
            .unwrap();
        let (bearer, session) = fixture.member_session("guest");
        let (other_bearer, _) = fixture.member_session("other");
        let node = fixture.pair("guest").await;
        fixture
            .state
            .multiuser
            .record_camp("member-camp", "guest")
            .unwrap();
        // A broken ownership side table refuses Node cleanup before credentials
        // or grant mappings are touched. The durable auth tombstone still gates login.
        let ledger = fixture.data_dir.join("node-tenants.json");
        let original = std::fs::read(&ledger).unwrap();
        std::fs::write(&ledger, b"broken").unwrap();
        // Ownership is cached once per Hub. Reopen the Hub to exercise the
        // restart path instead of assuming a live cache rereads disk.
        fixture.state.nodes = crate::nodes::Hub::start(
            fixture.state.sessions.clone(),
            fixture.state.nodes.store.clone(),
        );
        assert_eq!(
            fixture.cloud_delete("guest").await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert!(fixture.state.sessions.find_cloud_user("guest").is_none());
        assert!(
            fixture
                .state
                .sessions
                .login_ticket_for_user("guest")
                .is_err()
        );
        std::fs::write(&ledger, original).unwrap();
        fixture.state.nodes = crate::nodes::Hub::start(
            fixture.state.sessions.clone(),
            fixture.state.nodes.store.clone(),
        );
        assert_eq!(fixture.cloud_delete("guest").await.status(), StatusCode::OK);
        assert_eq!(fixture.cloud_delete("guest").await.status(), StatusCode::OK);
        assert!(fixture.state.sessions.authenticate(&bearer).is_none());
        assert!(*session.revoked.borrow());
        assert!(fixture.state.sessions.authenticate(&other_bearer).is_some());
        assert!(
            fixture
                .state
                .nodes
                .assert_node_owned_by_tenant(Some("guest"), &node)
                .await
                .is_err()
        );
        assert_eq!(
            fixture
                .state
                .sessions
                .create_cloud_member(&fixture.owner, "guest", None)
                .err()
                .unwrap(),
            CloudMemberFailure::Reserved
        );
        assert_eq!(
            fixture.cloud_delete("unknown").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fixture.cloud_delete(CLOUD_OWNER_ID).await.status(),
            StatusCode::NOT_FOUND
        );
    }
}
