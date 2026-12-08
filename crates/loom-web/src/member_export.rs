//! Self-service adapter for TenantManager's existing business bundle.
//! Reference: mikka-current lib/account/export.ts:13-127 and export-files.ts,
//! commit 1cdc45758a92fa0c0e334d5f02c08ce5d67b1943 (MIT; provenance notice owned by lead).
//! No emailed grant or second export store: the authenticated Session is the grant.

use super::{Session, Sessions, UserRole, WebState};
use crate::identity_store::{AuditEvent, PublicCredential, UserRecord};
use axum::{
    body::{Body, Bytes},
    extract::{Extension, State},
    http::{StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::OwnedSemaphorePermit;

const CHUNK_BYTES: usize = 64 * 1024;
type Capacity = Arc<(OwnedSemaphorePermit, OwnedSemaphorePermit)>;

// No caller-selected subject exists. Reuse the registry and live identity verdict.
fn subject<'a>(
    sessions: &Sessions,
    role: Option<UserRole>,
    session: &'a Session,
) -> Result<&'a str, StatusCode> {
    if !sessions.is_live(session) || role.is_none() {
        return Err(StatusCode::UNAUTHORIZED);
    }
    // This endpoint is the member tenant export, not an export of the Owner's Host.
    if role != Some(UserRole::Member) || session.is_cloud_owner() {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(&session.cloud_user_id)
}

fn current_subject<'a>(state: &WebState, session: &'a Session) -> Result<&'a str, StatusCode> {
    subject(
        &state.sessions,
        super::session_role(state, session),
        session,
    )
}

fn profile(user: &UserRecord) -> Value {
    json!({"id":user.id,"displayName":user.display_name,"email":user.email,
        "role":user.role,"status":user.status,"createdAt":user.created_at,
        "updatedAt":user.updated_at})
}

fn sign_in_method(credential: &PublicCredential) -> Value {
    json!({"kind":credential.kind,"identifier":credential.login_or_email,
        "emailVerified":credential.email_verified,"linkedAt":credential.linked_at})
}

fn audit_event(user_id: &str) -> AuditEvent {
    AuditEvent {
        id: String::new(),
        ts: 0,
        user_id: Some(user_id.to_owned()),
        actor_user_id: Some(user_id.to_owned()),
        action: "member.export".to_owned(),
        method: Some("GET".to_owned()),
        ip: None,
        user_agent: None,
        detail: json!({"kind":"business_bundle","stage":"requested"}),
    }
}

pub(super) async fn export(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    uri: Uri,
) -> Response {
    let user_id = match current_subject(&state, &session) {
        Ok(id) => id.to_owned(),
        Err(status) => return super::error(status, "session_required"),
    };
    if uri.query().is_some() {
        return super::error(StatusCode::FORBIDDEN, "export_subject_not_allowed");
    }
    // downloads' global semaphores are private to that module. Reuse the public
    // request budget instead; take both Session download slots for one export.
    // Capacity stays owned by blocking work even if its HTTP future is cancelled.
    let global = match state.requests.clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => return super::error(StatusCode::TOO_MANY_REQUESTS, "export_capacity"),
    };
    let local = match session.downloads.clone().try_acquire_many_owned(2) {
        Ok(permit) => permit,
        Err(_) => return super::error(StatusCode::TOO_MANY_REQUESTS, "export_capacity"),
    };
    let capacity = Arc::new((global, local));
    let Some(user) = state.identities.get_user(&user_id) else {
        return super::error(StatusCode::UNAUTHORIZED, "session_required");
    };
    if state
        .identities
        .record_audit_checked(audit_event(&user_id))
        .is_err()
    {
        return super::error(StatusCode::SERVICE_UNAVAILABLE, "audit_unavailable");
    }
    // Explicit public projections only. In particular, historical audit detail,
    // request headers and whole credential/session records never enter metadata.
    let credentials: Vec<Value> = state
        .identities
        .list_credentials_for_user(&user_id)
        .iter()
        .map(sign_in_method)
        .collect();
    let devices: Vec<Value> = state
        .sessions
        .devices(&session)
        .iter()
        .filter(|device| device.cloud_user_id == user_id)
        .map(|device| {
            json!({"deviceId":device.id,"label":device.label,
            "pairedAt":device.paired_at,"lastUsedAt":device.last_used_at,
            "revokedAt":device.revoked_at})
        })
        .collect();
    let audit: Vec<Value> = state
        .identities
        .list_audit_events(Some(&user_id), 200)
        .iter()
        .map(|event| {
            json!({"id":event.id,"ts":event.ts,
            "action":event.action,"userId":event.user_id})
        })
        .collect();
    let meta = json!({"user":profile(&user),"credentials":credentials,
        "devices":devices,"audit":audit});
    let worker_state = state.clone();
    let worker_session = session.clone();
    let bytes = super::resources::blocking(capacity.clone(), move || {
        let id = current_subject(&worker_state, &worker_session)
            .map_err(|_| anyhow::anyhow!("session_required"))?;
        worker_state.tenants.export_user_bundle_gz(id, meta)
    })
    .await;
    // A revocation during the blocking build must prevent publishing the result.
    if let Err(status) = current_subject(&state, &session) {
        return super::error(status, "session_required");
    }
    let Ok(bytes) = bytes else {
        return super::error(StatusCode::SERVICE_UNAVAILABLE, "export_unavailable");
    };
    let length = bytes.len();
    let body = export_body(bytes, capacity, move || {
        current_subject(&state, &session).is_ok()
    });
    (
        [
            (header::CONTENT_TYPE, "application/gzip".to_owned()),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"my-data.export.json.gz\"".to_owned(),
            ),
            (header::CONTENT_LENGTH, length.to_string()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (
                header::HeaderName::from_static("x-content-type-options"),
                "nosniff".to_owned(),
            ),
        ],
        body,
    )
        .into_response()
}

fn export_body(
    bytes: Vec<u8>,
    capacity: Capacity,
    is_current: impl Fn() -> bool + Send + 'static,
) -> Body {
    Body::from_stream(async_stream::stream! {
        let _capacity = capacity;
        let mut bytes = Bytes::from(bytes);
        while !bytes.is_empty() {
            if !is_current() {
                yield Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "session_required"));
                break;
            }
            let chunk = bytes.split_to(bytes.len().min(CHUNK_BYTES));
            yield Ok(chunk);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{CloudRole, CloudUser};
    use crate::identity_store::{CredentialKind, UserStatus};

    #[test]
    fn subject_is_session_bound_and_revocation_denies_export() {
        let sessions = Sessions::new(&"a".repeat(64)).unwrap();
        let (token, owner) = sessions.login(&"a".repeat(64)).ok().unwrap();
        assert!(!token.is_empty());
        assert_eq!(
            subject(&sessions, Some(UserRole::Owner), &owner),
            Err(StatusCode::FORBIDDEN)
        );
        let mut members = Vec::new();
        for id in ["u-alice", "u-bob"] {
            let (_, session) = sessions
                .issue_cloud(
                    0,
                    crate::new_token().unwrap(),
                    &CloudUser {
                        id: id.to_owned(),
                        display_name: id.to_owned(),
                        role: CloudRole::Member,
                    },
                )
                .ok()
                .unwrap();
            assert_eq!(subject(&sessions, Some(UserRole::Member), &session), Ok(id));
            assert_eq!(
                subject(&sessions, None, &session),
                Err(StatusCode::UNAUTHORIZED)
            );
            members.push(session);
        }
        assert_ne!(
            subject(&sessions, Some(UserRole::Member), &members[0]).unwrap(),
            subject(&sessions, Some(UserRole::Member), &members[1]).unwrap()
        );
        // Both existing download slots are held atomically; retries cannot overlap.
        let permit = members[0]
            .downloads
            .clone()
            .try_acquire_many_owned(2)
            .unwrap();
        assert!(
            members[0]
                .downloads
                .clone()
                .try_acquire_many_owned(2)
                .is_err()
        );
        drop(permit);
        assert!(
            members[0]
                .downloads
                .clone()
                .try_acquire_many_owned(2)
                .is_ok()
        );
        sessions.revoke(&members[0]).unwrap();
        assert_eq!(
            subject(&sessions, Some(UserRole::Member), &members[0]),
            Err(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            subject(&sessions, Some(UserRole::Member), &members[1]),
            Ok("u-bob")
        );
    }

    #[tokio::test]
    async fn revoked_transfer_errors_and_releases_capacity() {
        use futures_util::StreamExt;
        let sessions = Arc::new(Sessions::new(&"a".repeat(64)).unwrap());
        let (_, session) = sessions.login(&"a".repeat(64)).ok().unwrap();
        let global = Arc::new(tokio::sync::Semaphore::new(1));
        let capacity = Arc::new((
            global.clone().try_acquire_owned().unwrap(),
            session.downloads.clone().try_acquire_many_owned(2).unwrap(),
        ));
        let registry = sessions.clone();
        let caller = session.clone();
        let body = export_body(vec![42; CHUNK_BYTES + 1], capacity, move || {
            registry.is_live(&caller)
        });
        let mut stream = body.into_data_stream();
        assert_eq!(stream.next().await.unwrap().unwrap().len(), CHUNK_BYTES);
        assert_eq!(global.available_permits(), 0);
        sessions.revoke(&session).unwrap();
        assert!(stream.next().await.unwrap().is_err());
        drop(stream);
        assert_eq!(global.available_permits(), 1);
        assert_eq!(session.downloads.available_permits(), 2);
    }

    #[test]
    fn public_metadata_and_audit_never_copy_private_fields() {
        let user = UserRecord {
            id: "u-alice".into(),
            role: UserRole::Member,
            status: UserStatus::Active,
            display_name: "Alice".into(),
            avatar_url: Some("private-avatar".into()),
            email: Some("alice@example.test".into()),
            created_at: 1,
            updated_at: 2,
            last_login_at: Some(3),
            last_login_ip: Some("private-ip".into()),
        };
        let credential = PublicCredential {
            id: "private-credential-id".into(),
            user_id: user.id.clone(),
            kind: CredentialKind::Github,
            subject: "private-provider-subject".into(),
            login_or_email: Some("alice".into()),
            email_verified: Some(true),
            linked_at: 1,
        };
        let meta = json!({"user":profile(&user),"credential":sign_in_method(&credential)});
        assert_eq!(meta["user"]["id"], "u-alice");
        assert!(!meta.to_string().contains("private-"));
        let event = audit_event(&user.id);
        assert_eq!(event.actor_user_id, event.user_id);
        assert_eq!(event.user_id.as_deref(), Some("u-alice"));
        assert!(event.ip.is_none() && event.user_agent.is_none());
        assert_eq!(
            event.detail,
            json!({"kind":"business_bundle","stage":"requested"})
        );
    }
}
