//! A closed Desktop capability, never a generic Core or Electron RPC proxy.
use crate::{WebState, error};
use axum::{
    Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{future::Future, pin::Pin};

/// The one refusal for a tenant identity this deployment cannot serve.
///
/// It is deliberately distinct from an ordinary operation failure: the caller
/// learns that no tenant channel service exists here instead of retrying, and it
/// is never produced after Owner work has begun.
const TENANT_UNSUPPORTED: &str = "channel_tenant_unsupported";
const OPERATION_NOT_ADMITTED: &str = "operation_not_admitted";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChannelKind {
    Feishu,
    Lark,
    Dingtalk,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum ChannelRequest {
    Get {},
    #[serde(rename_all = "camelCase")]
    Publish {
        kind: ChannelKind,
        agent_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Retry {
        kind: ChannelKind,
        agent_id: String,
    },
    #[serde(rename_all = "camelCase")]
    SelectApprover {
        kind: ChannelKind,
        agent_id: String,
        user_id: String,
    },
}

impl ChannelRequest {
    pub fn valid(&self) -> bool {
        let id = |value: &str| {
            !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
        };
        match self {
            Self::Get {} => true,
            Self::Publish { agent_id, .. } | Self::Retry { agent_id, .. } => id(agent_id),
            Self::SelectApprover {
                kind,
                agent_id,
                user_id,
            } => matches!(kind, ChannelKind::Dingtalk) && id(agent_id) && id(user_id),
        }
    }

    /// Tenant identity admission, shared by the Web boundary and every Host
    /// adapter.
    ///
    /// One tenant identity is one ASCII segment: ASCII alphanumeric, `-` and `_`,
    /// at most 64 bytes. Dots, separators, control characters and non-ASCII bytes
    /// are all refused, so a tenant id can never become `..`, a nested path or an
    /// escape sequence *before* any adapter derives storage from it. This is
    /// the only tenant shape this boundary ever admits; an adapter that derives a
    /// path must refuse anything for which this returns `false`.
    ///
    /// The id is an identity, never a path: an adapter that stores tenant state must
    /// encode it (the Host's tenant channel scope uses a prefixed lowercase-hex
    /// leaf), so `A` and `a` stay two tenants on a case-insensitive filesystem.
    pub fn tenant_id_admitted(tenant_id: &str) -> bool {
        !tenant_id.is_empty()
            && tenant_id.len() <= 64
            && tenant_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    }
}

pub type ChannelReply = Result<Value, &'static str>;
pub type ChannelFuture<'a> = Pin<Box<dyn Future<Output = ChannelReply> + Send + 'a>>;
pub trait ChannelHost: Send + Sync {
    fn call(&self, request: ChannelRequest) -> ChannelFuture<'_>;

    /// Tenant-scoped admission, with the Owner-only contract as the default.
    ///
    /// `None` is the Owner's own Web console and keeps [`ChannelHost::call`]
    /// exactly as it was, so every existing implementation stays source
    /// compatible and the Owner path is unchanged. `Some` is a Cloud member: the
    /// default fails closed *before* any Owner work, because an implementation
    /// that has not declared per-tenant state cannot serve one. An adapter that
    /// really owns tenant state overrides this, binds the call to that exact
    /// tenant, and must never fall back to the Owner's service — nor serve one
    /// tenant from another tenant's store.
    fn handle_for_tenant<'a>(
        &'a self,
        tenant_id: Option<&'a str>,
        request: ChannelRequest,
    ) -> ChannelFuture<'a> {
        match tenant_id {
            None => self.call(request),
            Some(tenant) if ChannelRequest::tenant_id_admitted(tenant) => {
                refuse(TENANT_UNSUPPORTED)
            }
            Some(_) => refuse(OPERATION_NOT_ADMITTED),
        }
    }
}

/// A refusal that borrows nothing: no host, session or tenant state is touched.
fn refuse(code: &'static str) -> ChannelFuture<'static> {
    Box::pin(async move { Err(code) })
}

#[allow(dead_code)]
pub(crate) async fn request(
    State(state): State<WebState>,
    body: Result<Json<ChannelRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    // A deployment without channels reports that before it complains about a
    // body; this is the closed door the Owner console already saw.
    if state.channels.is_none() {
        return error(StatusCode::NOT_IMPLEMENTED, "channels_unsupported");
    }
    let Ok(Json(request)) = body else {
        return error(StatusCode::BAD_REQUEST, OPERATION_NOT_ADMITTED);
    };
    request_for_tenant(&state, None, request).await
}

/// The one channel admission for both scopes.
///
/// The Owner's `/channels` route calls this with `None`, which is exactly the old
/// behaviour. The member route calls it with `Some(&session.cloud_user_id)` —
/// one line in `lib.rs` — and gets the fail-closed tenant path below, never the
/// Owner's Desktop coordinator. Only a host that overrides
/// [`ChannelHost::handle_for_tenant`] can answer a tenant, so routing a member
/// here can never reach the Owner's configuration, credentials or publication
/// state.
pub(crate) async fn request_for_tenant(
    state: &WebState,
    tenant_id: Option<&str>,
    request: ChannelRequest,
) -> Response {
    let Some(host) = state.channels.as_deref() else {
        return error(StatusCode::NOT_IMPLEMENTED, "channels_unsupported");
    };
    admit(host, tenant_id, request).await
}

/// The HTTP projection of one admission decision. Kept separate from [`WebState`]
/// so both scopes are testable without a live server.
async fn admit(
    host: &dyn ChannelHost,
    tenant_id: Option<&str>,
    request: ChannelRequest,
) -> Response {
    if !request.valid()
        || tenant_id.is_some_and(|tenant| !ChannelRequest::tenant_id_admitted(tenant))
    {
        return error(StatusCode::BAD_REQUEST, OPERATION_NOT_ADMITTED);
    }
    match host.handle_for_tenant(tenant_id, request).await {
        Ok(snapshot) => Json(json!({"result":snapshot,"error":null})).into_response(),
        Err(code) if code == TENANT_UNSUPPORTED => {
            error(StatusCode::NOT_IMPLEMENTED, TENANT_UNSUPPORTED)
        }
        Err(code) => error(StatusCode::SERVICE_UNAVAILABLE, code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, sync::Mutex};

    fn admitted(request: Value) -> bool {
        serde_json::from_value::<ChannelRequest>(request).is_ok_and(|request| request.valid())
    }

    fn get() -> ChannelRequest {
        serde_json::from_value(json!({"operation":"get"})).expect("owner snapshot request")
    }

    async fn reply(response: Response) -> (u16, Value) {
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("reply body");
        (
            status,
            serde_json::from_slice(&bytes).expect("reply is JSON"),
        )
    }

    /// Counts every scope it was asked for. It implements only the Owner
    /// contract, which is what every existing Host adapter does today.
    struct OwnerOnly {
        scopes: Mutex<Vec<Option<String>>>,
    }

    impl OwnerOnly {
        fn new() -> Self {
            Self {
                scopes: Mutex::new(Vec::new()),
            }
        }

        fn scopes(&self) -> Vec<Option<String>> {
            self.scopes.lock().expect("scope log").clone()
        }
    }

    impl ChannelHost for OwnerOnly {
        fn call(&self, _request: ChannelRequest) -> ChannelFuture<'_> {
            self.scopes.lock().expect("scope log").push(None);
            Box::pin(async { Ok(json!({"host":"owner"})) })
        }
    }

    /// Serves exactly one tenant and refuses every other identity, including the
    /// Owner: an adapter is never a wildcard and never inherits the Owner's door.
    struct OneTenant {
        tenant: &'static str,
        served: Mutex<Vec<String>>,
    }

    impl OneTenant {
        fn new(tenant: &'static str) -> Self {
            Self {
                tenant,
                served: Mutex::new(Vec::new()),
            }
        }

        fn served(&self) -> Vec<String> {
            self.served.lock().expect("served log").clone()
        }
    }

    impl ChannelHost for OneTenant {
        fn call(&self, _request: ChannelRequest) -> ChannelFuture<'_> {
            refuse(TENANT_UNSUPPORTED)
        }

        fn handle_for_tenant<'a>(
            &'a self,
            tenant_id: Option<&'a str>,
            _request: ChannelRequest,
        ) -> ChannelFuture<'a> {
            let Some(tenant) = tenant_id else {
                return refuse(TENANT_UNSUPPORTED);
            };
            if tenant != self.tenant {
                return refuse(TENANT_UNSUPPORTED);
            }
            self.served
                .lock()
                .expect("served log")
                .push(tenant.to_owned());
            let tenant = self.tenant;
            Box::pin(async move { Ok(json!({"host":tenant,"tenant":tenant})) })
        }
    }

    /// A host that answers every scope it is asked for, so the test can prove the
    /// Web boundary forwards the caller's identity verbatim and never rewrites it
    /// into the Owner or into another tenant.
    struct AnyScope {
        seen: Mutex<BTreeMap<String, usize>>,
    }

    impl AnyScope {
        fn new() -> Self {
            Self {
                seen: Mutex::new(BTreeMap::new()),
            }
        }
    }

    impl ChannelHost for AnyScope {
        fn call(&self, _request: ChannelRequest) -> ChannelFuture<'_> {
            *self
                .seen
                .lock()
                .expect("scope log")
                .entry("owner".into())
                .or_default() += 1;
            Box::pin(async { Ok(json!({"scope":"owner"})) })
        }

        fn handle_for_tenant<'a>(
            &'a self,
            tenant_id: Option<&'a str>,
            request: ChannelRequest,
        ) -> ChannelFuture<'a> {
            let Some(tenant) = tenant_id else {
                return self.call(request);
            };
            *self
                .seen
                .lock()
                .expect("scope log")
                .entry(tenant.to_owned())
                .or_default() += 1;
            let snapshot = json!({"scope":tenant});
            Box::pin(async move { Ok(snapshot) })
        }
    }

    #[test]
    fn lark_is_admitted_for_publish_and_retry_and_round_trips_its_kind() {
        for operation in ["publish", "retry"] {
            for kind in ["feishu", "lark", "dingtalk"] {
                let request = json!({"operation":operation,"kind":kind,"agentId":"agent_1"});
                assert!(admitted(request.clone()), "{operation} {kind}");
                let parsed: ChannelRequest = serde_json::from_value(request.clone()).unwrap();
                assert_eq!(serde_json::to_value(parsed).unwrap(), request);
            }
        }
    }

    #[test]
    fn select_approver_admits_only_dingtalk() {
        let select = |kind: &str| json!({"operation":"selectApprover","kind":kind,"agentId":"agent_1","userId":"user_1"});
        assert!(admitted(select("dingtalk")));
        assert!(!admitted(select("feishu")));
        assert!(!admitted(select("lark")));
    }

    #[test]
    fn unknown_or_miscased_kinds_are_rejected() {
        for kind in [
            json!("Lark"),
            json!("LARK"),
            json!("telegram"),
            json!(""),
            json!(null),
            json!(1),
        ] {
            let request = json!({"operation":"publish","kind":kind,"agentId":"agent_1"});
            assert!(!admitted(request), "{kind}");
        }
    }

    #[test]
    fn tenant_ids_are_one_ascii_directory_segment() {
        for admitted in ["member_a", "A-b_9", "0", &"x".repeat(64)] {
            assert!(
                ChannelRequest::tenant_id_admitted(admitted),
                "{admitted} must be admitted"
            );
        }
        for refused in [
            "",
            ".",
            "..",
            "../owner",
            "member/../owner",
            "member/other",
            "member\\other",
            "member.other",
            "member a",
            "member\0a",
            "member\nA",
            "mem-é",
            &"x".repeat(65),
        ] {
            assert!(
                !ChannelRequest::tenant_id_admitted(refused),
                "{refused:?} must be refused"
            );
        }
    }

    #[tokio::test]
    async fn the_owner_scope_is_unchanged_and_a_tenant_never_reaches_it() {
        let owner = OwnerOnly::new();
        let (status, body) = reply(admit(&owner, None, get()).await).await;
        assert_eq!(status, 200);
        assert_eq!(body, json!({"result":{"host":"owner"},"error":null}));
        assert_eq!(owner.scopes(), vec![None]);

        // Positive/negative pair: a member identity is refused before the Owner's
        // adapter is called even once, and the refusal names the missing service.
        for tenant in ["member_a", "member_b"] {
            let (status, body) = reply(admit(&owner, Some(tenant), get()).await).await;
            assert_eq!(status, 501, "{tenant}");
            assert_eq!(body, json!({"error":{"code":"channel_tenant_unsupported"}}));
        }
        for escape in ["../owner", "member/other", "member.other", ""] {
            let (status, body) = reply(admit(&owner, Some(escape), get()).await).await;
            assert_eq!(status, 400, "{escape:?}");
            assert_eq!(body, json!({"error":{"code":"operation_not_admitted"}}));
        }
        // No tenant attempt, admitted or refused, ever reached the Owner.
        assert_eq!(owner.scopes(), vec![None]);
    }

    #[tokio::test]
    async fn a_tenant_adapter_serves_only_its_own_tenant() {
        let member_a = OneTenant::new("member_a");
        let (status, body) = reply(admit(&member_a, Some("member_a"), get()).await).await;
        assert_eq!(status, 200);
        assert_eq!(
            body,
            json!({"result":{"host":"member_a","tenant":"member_a"},"error":null})
        );

        // Member B is refused by A's adapter and A is not asked for it: no
        // cross-tenant answer, no Owner fallback.
        let (status, body) = reply(admit(&member_a, Some("member_b"), get()).await).await;
        assert_eq!(status, 501);
        assert_eq!(body, json!({"error":{"code":"channel_tenant_unsupported"}}));

        // A tenant adapter must not be usable as the Owner's door either.
        let (status, body) = reply(admit(&member_a, None, get()).await).await;
        assert_eq!(status, 501);
        assert_eq!(body, json!({"error":{"code":"channel_tenant_unsupported"}}));
        assert_eq!(member_a.served(), vec!["member_a".to_owned()]);
    }

    #[tokio::test]
    async fn the_boundary_forwards_each_identity_verbatim() {
        let host = AnyScope::new();
        for tenant in [None, Some("member_a"), Some("member_b")] {
            let (status, _) = reply(admit(&host, tenant, get()).await).await;
            assert_eq!(status, 200, "{tenant:?}");
        }
        let seen = host.seen.lock().expect("scope log").clone();
        assert_eq!(seen.get("owner"), Some(&1));
        assert_eq!(seen.get("member_a"), Some(&1));
        assert_eq!(seen.get("member_b"), Some(&1));
        assert_eq!(seen.len(), 3);
    }

    #[tokio::test]
    async fn an_invalid_request_is_refused_before_any_host_is_called() {
        let owner = OwnerOnly::new();
        let invalid: ChannelRequest =
            serde_json::from_value(json!({"operation":"publish","kind":"feishu","agentId":""}))
                .expect("structurally valid, semantically refused");
        let (status, body) = reply(admit(&owner, None, invalid).await).await;
        assert_eq!(status, 400);
        assert_eq!(body, json!({"error":{"code":"operation_not_admitted"}}));
        assert!(owner.scopes().is_empty());
    }
}
