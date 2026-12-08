//! Public share boundary (S1): authenticated share CRUD (through the caller's
//! own Core — the Owner's embedded Core or the member's tenant child) plus the
//! public, session-free share routes (`/s/{token}`, the metadata endpoint and the
//! sandboxed frame), with the issuer's live identity re-checked on every
//! anonymous request.
//!
//! Upstream: mikka-current `app/api/artifacts/shared/[token]/route.ts` (private
//! headers) and `app/api/artifacts/shared/[token]/frame/route.ts` (frame route),
//! MIT, recorded for the lead's THIRD_PARTY_NOTICES entry. LOOM differences: the
//! generic 404 `share_unavailable` (no expired/revoked/unknown distinction for
//! strangers), `no-store` instead of the five-minute cache, no `allow-popups`, and tokens
//! resolved by a read-only scan over the Owner/Member database roots (bounded,
//! indexed probes — no second index store).
//!
//! Response shapes follow the S2 client verbatim (`apps/web/src/shares-client.ts`,
//! single-format contract): one ISO string or null for every timestamp, no
//! aliases. The trusted owner id is injected only at the share method gate
//! (`run_share_operation`), derived from the verified HTTP session — a client
//! body can never carry it (`deny_unknown_fields`), and every anonymous serve
//! re-checks that the row's own owner matches the database it was found in.

use super::*;
use loom_core::share_snapshot;
use loom_core::shares::{self, ShareContent, SharedObject};
use serde::Deserialize;

/// The largest public frame/content body, the same ceiling the media preview
/// already uses; generated pages and shared files stay far below it.
const PUBLIC_BODY_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// A share found by its token, with the subject whose space it lives in
/// (`None` = the Owner's own data dir, `Some(id)` = one User tenant).
struct LiveShare {
    subject: Option<String>,
    object: SharedObject,
    data_dir: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateShareBody {
    /// The authorized source object, exactly the shape the composer/download
    /// paths already use (`OpenFilePreviewRequest`) or `{kind:'artifact',
    /// missionId, artifactId}`. Never a bare path and never a user id: the Core
    /// op arm re-derives the object reference from an authorized resolution and
    /// `shares::create` re-checks the object in its own space.
    pub source: Value,
    /// 1 / 7 / 30 days, or absent for never.
    #[serde(default)]
    pub expires_in_days: Option<u32>,
}

/// A share that is expired, revoked or was never minted is gone for every
/// stranger, so the public endpoints answer a plain 404 (`share_unavailable`):
/// revoking stops the old link immediately, without telling visitors whether the
/// row was stopped or simply never existed.
fn share_unavailable() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({"error": {"code": "share_unavailable"}})),
    )
        .into_response()
}

/// The same 404 for the sandboxed frame route, which can only be reached from the
/// share page: the parent already shows its own not-found/revoked card, so this
/// body is the last-resort document instead of a second explanation.
fn share_unavailable_page() -> Response {
    let html = concat!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
        "<title>链接不存在或已失效</title></head><body>",
        "<p>链接不存在或已失效。</p><p>This link does not exist or is no longer available.</p></body></html>"
    );
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::HeaderName::from_static("x-robots-tag"), "noindex"),
        ],
        html,
    )
        .into_response()
}

/// True when the token is exactly `lo_` + 32 hex characters — the same shape the
/// storage layer enforces, checked before any scan work.
fn share_token_shape(token: &str) -> bool {
    loom_core::shares::valid_share_token(token)
}

/// Finds a live share by token across the bounded subject roots: the Owner's own
/// database first, then every identity's tenant database — one read-only,
/// hash-indexed probe each. Chosen over any second index store so shares created
/// Core-side (the S3 tool) are found without a Web-side registry.
fn find_live_share(state: &WebState, token: &str) -> Option<LiveShare> {
    let mut subjects: Vec<Option<String>> = vec![None];
    subjects.extend(
        state
            .identities
            .list_users()
            .into_iter()
            .map(|user| Some(user.id)),
    );
    for subject in subjects {
        let Ok(Some(connection)) = state.tenants.open_share_database(subject.as_deref()) else {
            continue;
        };
        let Ok(data_dir) = state.tenants.share_data_dir(subject.as_deref()) else {
            continue;
        };
        match shares::resolve_anonymous(&connection, &data_dir, token) {
            Ok(Some(object)) => {
                return Some(LiveShare {
                    subject,
                    object,
                    data_dir,
                });
            }
            _ => continue,
        }
    }
    None
}

/// The owner claims a main-database row may carry — all minted by this tree:
/// the Core's own user id (the web gate and the Pi tool share it), the personal
/// Owner literal, and a claimed Owner's store id. Anything else is not ours.
fn owner_row_permitted(owner_user_id: &str, claimed_owner_ids: &[String]) -> bool {
    owner_user_id == loom_core::current_user::CURRENT_USER_ID
        || owner_user_id == auth::CLOUD_OWNER_ID
        || claimed_owner_ids.iter().any(|id| id == owner_user_id)
}

/// Finds a live share and re-checks the issuer's live authority through the full
/// role gate (`identity_role`: active identity, member login door, deployment
/// owner binding), and the subject whose database the row lives in must be the
/// row's own owner — a spoofed row in another identity's space never resolves,
/// and a disabled or deleted sharer never leaves an anonymous back door
/// (mikka store.ts:287-289).
///
/// The `Err` side is the finished 404 page/JSON refusal that the caller returns
/// unchanged; boxing it would only add an unbox at each of the three call sites.
#[expect(
    clippy::result_large_err,
    reason = "every caller returns the ready-made share refusal as-is"
)]
fn find_authorized_share(state: &WebState, token: &str) -> Result<LiveShare, Response> {
    if !share_token_shape(token) {
        return Err(share_unavailable());
    }
    let live = find_live_share(state, token).ok_or_else(share_unavailable)?;
    match &live.subject {
        // The Owner's main database: the issuer is the Owner context, whose
        // rows carry the fixed alias set above (Pi tool and web gate share
        // `local_user`; the personal literal and a claimed store id are the
        // same tree's earlier forms).
        None => {
            let claimed_owner_ids: Vec<String> = state
                .identities
                .list_users()
                .into_iter()
                .filter(|user| user.role == UserRole::Owner)
                .map(|user| user.id)
                .collect();
            if !owner_row_permitted(&live.object.owner_user_id, &claimed_owner_ids) {
                return Err(share_unavailable());
            }
            let owner_id = claimed_owner_ids
                .first()
                .cloned()
                .unwrap_or_else(|| auth::CLOUD_OWNER_ID.to_string());
            if super::identity_role(state, &owner_id).is_none() {
                return Err(share_unavailable());
            }
        }
        // A member's own database: the row's owner must be that member, exact.
        Some(subject) => {
            if &live.object.owner_user_id != subject {
                return Err(share_unavailable());
            }
            if super::identity_role(state, subject).is_none() {
                return Err(share_unavailable());
            }
        }
    }
    Ok(live)
}

/// One authenticated share-op on the caller's own Core: the Owner runs on the
/// embedded Core, a member on their own tenant child — the same transport the
/// composer and upload paths use. This is the share method gate: it injects the
/// HTTP-derived trusted owner id into the operation params here and nowhere
/// else, so a client body can never select another identity's space (the body
/// schema rejects unknown fields) and the Core arm re-checks the object in that
/// owner's space before writing the row.
///
/// Issuer mapping (one fixed alias, no config, no caller input): the Owner
/// context writes the Core's own user id, exactly what the Pi share tool mints,
/// so tool- and web-created rows share one canonical value in the main
/// database; a member keeps their own cloud id in their own database.
fn share_operation_owner_id(state: &WebState, session: &Session) -> String {
    match super::session_role(state, session) {
        Some(UserRole::Owner) => loom_core::current_user::CURRENT_USER_ID.to_string(),
        _ => session.cloud_user_id.clone(),
    }
}

async fn run_share_operation(
    state: &WebState,
    session: &Session,
    method: &str,
    mut params: Value,
) -> Result<Value, Response> {
    let role = super::session_role(state, session)
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "session_required"))?;
    params["ownerUserId"] = Value::String(share_operation_owner_id(state, session));
    let editor = DraftClient::verified_web(&session.client_id)
        .map_err(|_| error(StatusCode::UNAUTHORIZED, "session_required"))?;
    let reply = match role {
        UserRole::Owner => {
            state
                .core
                .request_for_editor_as_owner(method, params, editor, session.is_cloud_owner())
                .await
        }
        _ => {
            let tenant = state
                .tenants
                .get_or_open(&session.cloud_user_id)
                .await
                .map_err(|failure| {
                    eprintln!("loom-web: share tenant unavailable: {failure:#}");
                    error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable")
                })?;
            tenant
                .core
                .request_for_editor_as_owner(method, params, editor, false)
                .await
        }
    };
    match reply {
        Ok(reply) => {
            if let Some(failure) = reply.error {
                let code = failure["code"]
                    .as_str()
                    .unwrap_or("share_object_not_allowed");
                let status = match code {
                    "share_invalid_expiry"
                    | "share_invalid_source"
                    | "invalid_expiry"
                    | "invalid_source" => StatusCode::BAD_REQUEST,
                    "resource_not_found" => StatusCode::NOT_FOUND,
                    _ => StatusCode::FORBIDDEN,
                };
                return Err(error(status, "share_object_not_allowed"));
            }
            reply.result.ok_or_else(|| {
                error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "share_object_not_allowed",
                )
            })
        }
        Err(failure) => {
            eprintln!("loom-web: share operation failed: {failure:#}");
            Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "share_object_not_allowed",
            ))
        }
    }
}

fn audit_share_event(state: &WebState, session: &Session, action: &str, detail: Value) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or_default();
    state
        .identities
        .record_audit(crate::identity_store::AuditEvent {
            id: super::new_token().unwrap_or_default(),
            ts,
            user_id: Some(session.cloud_user_id.clone()),
            actor_user_id: Some(session.cloud_user_id.clone()),
            action: action.to_string(),
            method: None,
            ip: None,
            user_agent: None,
            detail,
        });
}

/// `POST /api/v1/shares`: one share of an authorized source, latest-version
/// semantics for artifacts (mikka store.ts:257-268). The op reply carries the
/// full row plus the once-only token; this handler swaps the token for the
/// `/s/<token>` URL and forwards the row verbatim (S2 `ShareCreation`).
pub(crate) async fn create_share(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(body): Json<CreateShareBody>,
) -> Response {
    share_create(
        State(state),
        Extension(session),
        Json(body),
        "shares.create",
    )
    .await
}

/// `POST /api/v1/shares/copy`: the frozen-copy variant — an immutable attachment
/// or a snapshot-directory freeze (S3 store).
pub(crate) async fn create_copy(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(body): Json<CreateShareBody>,
) -> Response {
    share_create(State(state), Extension(session), Json(body), "shares.copy").await
}

async fn share_create(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(body): Json<CreateShareBody>,
    method: &str,
) -> Response {
    let expires_in_days = match body.expires_in_days {
        None => Value::Null,
        Some(days) if shares::SHARE_EXPIRY_DAYS.contains(&days) => json!(days),
        Some(_) => return error(StatusCode::BAD_REQUEST, "invalid_expiry"),
    };
    // The source flows verbatim (S2 `ShareSource`): the Core arm
    // (`application/share_page.rs`) reads its nested shape itself and runs the
    // SAME editor-scoped attachment/workspace authorization the preview and
    // download paths use; a bare path never reaches this boundary.
    let params = json!({"source": body.source, "expiresInDays": expires_in_days});
    let result = match run_share_operation(&state, &session, method, params).await {
        Ok(result) => result,
        Err(response) => return response,
    };
    let share_id = result["share"]["id"].as_str().map(str::to_owned);
    // The reply's `token` carries the once-only plaintext; it becomes the
    // `/s/<token>` URL, is never logged and never repeated in the row.
    let url = result["token"]
        .as_str()
        .filter(|token| loom_core::shares::valid_share_token(token))
        .map(|token| format!("/s/{token}"));
    if let Some(share_id) = &share_id {
        audit_share_event(
            &state,
            &session,
            if method == "shares.copy" {
                "share.copy"
            } else {
                "share.create"
            },
            json!({"shareId": share_id, "expiresInDays": body.expires_in_days}),
        );
    }
    // The reply already carries the full row (read back from the owner's list
    // by the arm), so `readShareCreation` gets its `ShareRow` directly.
    let share = if share_id.is_some() {
        result.get("share").cloned()
    } else {
        None
    };
    Json(json!({"share": share, "url": url})).into_response()
}

/// `GET /api/v1/shares`: the caller's own shares, newest first, shaped exactly
/// like the S2 `ShareRow` (no token — hash-only storage).
pub(crate) async fn list_shares(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    let result = match run_share_operation(&state, &session, "shares.list", json!({})).await {
        Ok(result) => result,
        Err(response) => return response,
    };
    // The arm wraps the rows itself; no tokens ever appear in them.
    let rows = match result.get("shares").and_then(Value::as_array) {
        Some(rows) => Value::Array(rows.clone()),
        None => Value::Array(Vec::new()),
    };
    Json(json!({"shares": rows})).into_response()
}

/// `DELETE /api/v1/shares/{share_id}`: immediate revoke of one own share (L07).
pub(crate) async fn revoke_share(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(share_id): Path<String>,
) -> Response {
    if share_id.len() > 64 || share_id.trim().is_empty() {
        return error(StatusCode::NOT_FOUND, "resource_not_found");
    }
    let params = json!({"shareId": share_id});
    let result = match run_share_operation(&state, &session, "shares.revoke", params).await {
        Ok(result) => result,
        Err(response) => return response,
    };
    let revoked = result["revoked"].as_i64().unwrap_or(0);
    if revoked > 0 {
        audit_share_event(
            &state,
            &session,
            "share.revoke",
            json!({"shareId": share_id}),
        );
        Json(json!({"ok": true})).into_response()
    } else {
        error(StatusCode::NOT_FOUND, "resource_not_found")
    }
}

/// True when `token` resolves to an active, unrevoked, unexpired public share.
pub(crate) fn is_public_share_available(state: &WebState, token: &str) -> bool {
    find_authorized_share(state, token).is_ok()
}

/// `GET /api/v1/shares/public/{token}`: public metadata for the share page,
/// exactly the S2 `PublicShareContent` — title, kind, inline markdown body for
/// markdown shares, the frame path for page shares, and the copy's frozen
/// entry list with same-origin `/s/.../file/...` hrefs. Expired, revoked and
/// unknown tokens all answer the same generic 404.
pub(crate) async fn public_metadata(
    State(state): State<WebState>,
    Path(token): Path<String>,
) -> Response {
    let live = match find_authorized_share(&state, &token) {
        Ok(live) => live,
        Err(response) => return response,
    };
    let object = &live.object;
    let html = object
        .media_type
        .as_deref()
        .is_some_and(|media| media.eq_ignore_ascii_case("text/html"));
    // Text artifacts carry their body inline (`markdown` is the S2 field that
    // renders it); pages render through the sandboxed frame instead.
    let inline_text = object
        .media_type
        .as_deref()
        .is_some_and(|media| {
            media.eq_ignore_ascii_case("text/markdown")
                || media.eq_ignore_ascii_case("text/x-markdown")
                || media.eq_ignore_ascii_case("text/plain")
        })
        .then(|| read_share_bytes(&state, &live))
        .and_then(|read| read.ok())
        .flatten()
        .filter(|bytes| (bytes.len() as u64) <= PUBLIC_BODY_MAX_BYTES)
        .and_then(|bytes| String::from_utf8(bytes).ok());
    let mut metadata = json!({
        "title": object.title.clone().unwrap_or_default(),
        "kind": object.kind,
        "markdown": inline_text,
        "framePath": html.then(|| format!("/s/{token}/frame")),
        "entries": public_entries(&live, &token),
    });
    if metadata["entries"].is_null() {
        metadata["entries"] = json!([]);
    }
    Json(metadata).into_response()
}

/// The frozen entry list for copy shares (L06): recursively flat manifest
/// entries, each with a same-origin content href. Artifact and page shares
/// have no entry list.
fn public_entries(live: &LiveShare, token: &str) -> Value {
    match &live.object.content {
        ShareContent::Snapshot {
            snapshot_id,
            manifest_sha256,
        } => {
            let Ok(manifest) = share_snapshot::read_share_snapshot_manifest(
                &live.data_dir,
                snapshot_id,
                manifest_sha256,
            ) else {
                return Value::Null;
            };
            json!(
                manifest
                    .entries
                    .iter()
                    .map(|entry| json!({
                        "name": entry.path,
                        "size": entry.byte_size,
                        "directory": false,
                        "href": format!("/s/{token}/file/{}", entry.path),
                    }))
                    .collect::<Vec<_>>()
            )
        }
        ShareContent::AttachmentFile {
            attachment_id,
            storage_path,
            ..
        } => {
            let name = storage_path
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(storage_path);
            json!([{
                "name": name,
                "size": live.object.byte_size,
                "directory": false,
                "href": format!("/s/{token}/file/{attachment_id}"),
            }])
        }
        ShareContent::Blob { sha256 } => {
            // A non-inline artifact's bytes stay reachable for the visitor.
            if live.object.media_type.as_deref().is_some_and(|media| {
                media.eq_ignore_ascii_case("text/html") || media.starts_with("text/markdown")
            }) {
                return Value::Null;
            }
            json!([{
                "name": live.object.title.clone().unwrap_or_default(),
                "size": live.object.byte_size,
                "directory": false,
                "href": format!("/s/{token}/file/{sha256}"),
            }])
        }
    }
}

/// `GET /s/{token}/frame`: the shared page's HTML inside the share page's
/// sandboxed iframe. The sandbox CSP and `no-store` are applied by the boundary;
/// this handler only proves the share, reads digest-verified bytes and serves
/// them with no identity leak.
pub(crate) async fn public_frame(
    State(state): State<WebState>,
    Path(token): Path<String>,
) -> Response {
    let live = match find_authorized_share(&state, &token) {
        Ok(live) => live,
        Err(_) => return share_unavailable_page(),
    };
    let html = live
        .object
        .media_type
        .as_deref()
        .is_some_and(|media| media.eq_ignore_ascii_case("text/html"));
    if !html {
        return share_unavailable_page();
    }
    match read_share_bytes(&state, &live) {
        Ok(Some(bytes)) => {
            if bytes.len() as u64 > PUBLIC_BODY_MAX_BYTES {
                return share_unavailable_page();
            }
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                    (header::HeaderName::from_static("x-robots-tag"), "noindex"),
                ],
                bytes,
            )
                .into_response()
        }
        _ => share_unavailable_page(),
    }
}

/// `GET /s/{token}/file/{*key}`: one frozen file of a share, same-origin for the
/// public page's entry hrefs. The key's meaning follows the share's content — a
/// manifest-relative path for directory snapshots, the attachment id for file
/// copies, the blob digest for artifacts — and every read is digest-verified
/// against the trusted manifest or row before anything is served.
pub(crate) async fn public_file(
    State(state): State<WebState>,
    Path((token, key)): Path<(String, String)>,
) -> Response {
    let live = match find_authorized_share(&state, &token) {
        Ok(live) => live,
        Err(response) => return response,
    };
    let bytes = match &live.object.content {
        ShareContent::Snapshot {
            snapshot_id,
            manifest_sha256,
        } => {
            let Ok(manifest) = share_snapshot::read_share_snapshot_manifest(
                &live.data_dir,
                snapshot_id,
                manifest_sha256,
            ) else {
                return share_unavailable();
            };
            let Some(entry) = manifest.entries.iter().find(|entry| entry.path == key) else {
                return share_unavailable();
            };
            let Ok(verified) =
                share_snapshot::open_snapshot_entry(&live.data_dir, snapshot_id, &entry.path)
            else {
                return share_unavailable();
            };
            if verified.sha256 != entry.sha256 || verified.byte_size != entry.byte_size {
                return share_unavailable();
            }
            std::fs::read(&verified.path).ok().filter(|bytes| {
                bytes.len() as u64 == entry.byte_size
                    && (bytes.len() as u64) <= PUBLIC_BODY_MAX_BYTES
            })
        }
        ShareContent::AttachmentFile { attachment_id, .. } => state
            .tenants
            .read_share_attachment_bytes(live.subject.as_deref(), attachment_id)
            .ok()
            .flatten()
            .filter(|bytes| (bytes.len() as u64) <= PUBLIC_BODY_MAX_BYTES),
        ShareContent::Blob { sha256 } => {
            if sha256 != &key {
                return share_unavailable();
            }
            state
                .tenants
                .read_share_blob(live.subject.as_deref(), sha256)
                .ok()
                .filter(|bytes| (bytes.len() as u64) <= PUBLIC_BODY_MAX_BYTES)
        }
    };
    let Some(bytes) = bytes else {
        return share_unavailable();
    };
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CONTENT_DISPOSITION, "attachment"),
        ],
        bytes,
    )
        .into_response()
}

/// Digest-verified bytes for a resolved share. Every read goes through the
/// checked roots of the subject's own space; a mismatch or a missing file is
/// the same generic unavailability, never a partial serve.
fn read_share_bytes(state: &WebState, live: &LiveShare) -> Result<Option<Vec<u8>>> {
    let subject = live.subject.as_deref();
    match &live.object.content {
        ShareContent::Blob { sha256 } => Ok(Some(state.tenants.read_share_blob(subject, sha256)?)),
        ShareContent::AttachmentFile { attachment_id, .. } => state
            .tenants
            .read_share_attachment_bytes(subject, attachment_id),
        ShareContent::Snapshot {
            snapshot_id,
            manifest_sha256,
        } => {
            let manifest = share_snapshot::read_share_snapshot_manifest(
                &live.data_dir,
                snapshot_id,
                manifest_sha256,
            )?;
            let entry = manifest
                .entries
                .first()
                .ok_or_else(|| anyhow::anyhow!("snapshot has no entries"))?;
            let verified =
                share_snapshot::open_snapshot_entry(&live.data_dir, snapshot_id, &entry.path)?;
            if verified.sha256 != entry.sha256 || verified.byte_size != entry.byte_size {
                return Ok(None);
            }
            Ok(Some(std::fs::read(&verified.path)?))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_shape_is_exact() {
        assert!(share_token_shape("lo_0123456789abcdef0123456789abcdef"));
        assert!(!share_token_shape("lo_0123456789ABCDEF0123456789abcdef"));
        assert!(!share_token_shape("lo_0123456789abcdef0123456789abcde"));
        assert!(!share_token_shape("mks_0123456789abcdef0123456789abcdef"));
        assert!(!share_token_shape(""));
    }

    /// One owner for the public refusal status of both shapes (JSON metadata/file
    /// and the frame document): a revoked link must stop working as a 404 right
    /// away, not linger as a 410 "Gone" that browsers, proxies and the SPA card
    /// historically treated as a separate state.
    #[test]
    fn unavailable_responses_are_generic_404() {
        let response = share_unavailable();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let page = share_unavailable_page();
        assert_eq!(page.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn owner_row_claims_are_the_tree_minted_set_only() {
        let claimed = vec!["owner-github-42".to_string()];
        // The fixed alias set: the Core user id, the personal literal, the claim.
        assert!(owner_row_permitted(
            loom_core::current_user::CURRENT_USER_ID,
            &claimed
        ));
        assert!(owner_row_permitted(auth::CLOUD_OWNER_ID, &claimed));
        assert!(owner_row_permitted("owner-github-42", &claimed));
        // A member id, a foreign id and an empty id never pass.
        assert!(!owner_row_permitted("member-a", &claimed));
        assert!(!owner_row_permitted("", &claimed));
        assert!(!owner_row_permitted("owner-github-43", &claimed));
    }
}
