//! Parent-pipe adapter. Dispatch is acknowledged immediately; the Core queue
//! must remain free while Desktop's existing service calls Core and persists
//! publication progress. Losing an HTTP waiter never cancels Desktop work.
//!
//! ## Scope of this adapter
//! The only channel coordinator behind this pipe is the Owner's Desktop service
//! (`apps/desktop/src/main/host-channels.ts`): one account set, one credential
//! store, one publication state, all of it the Owner's. This module therefore
//! serves exactly that scope. A Cloud member identity is **refused before any
//! `host.channels.dispatch` frame exists** — see
//! [`ChannelHost::handle_for_tenant`] — because forwarding it would publish,
//! retry or re-approve against the Owner's configuration and credentials.
//! A tenant is only servable by registering a tenant-capable delegate in
//! [`TenantChannelHosts`]; no such delegate exists in this build, so tenant
//! channel work is a named functional gap, not a simulated success. The
//! per-tenant storage contract that delegate must use
//! ([`TenantChannelScope`], [`TenantChannelState`]) is implemented and tested
//! here, and creates nothing until a delegate is wired.
use loom_core::application::{CoreService, HostControlError};
use loom_web::{ChannelFuture, ChannelHost, ChannelRequest};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Semaphore, oneshot};

/// One admitted channel exchange.
struct Pending {
    request: Value,
    dispatched: bool,
    reply: oneshot::Sender<Value>,
    /// The channel authority this waiter belongs to. `None` is the Owner's
    /// Desktop coordinator; `Some` is one tenant's own adapter.
    tenant: Option<String>,
    /// Single-use ownership proof for a tenant waiter. The legacy Owner pipe
    /// never receives or echoes it, so its reply shape is unchanged.
    proof: String,
}

impl Pending {
    /// A callback may only touch the waiter whose authority it proves. An Owner
    /// waiter never carries a tenant claim; a tenant waiter requires both its own
    /// id and its own proof, so neither another tenant nor the Owner can answer,
    /// retry or cancel it.
    fn owned_by(&self, tenant: Option<&str>, proof: Option<&str>) -> bool {
        match &self.tenant {
            None => tenant.is_none(),
            Some(owner) => tenant == Some(owner.as_str()) && proof == Some(self.proof.as_str()),
        }
    }
}

/// A callback's claimed authority. Anything that is not an admitted tenant id is
/// refused rather than compared, so a claim can never be a path or a wildcard.
fn tenant_claim(params: &Value) -> Result<Option<&str>, HostControlError> {
    match &params["tenantId"] {
        Value::Null => Ok(None),
        Value::String(tenant) if ChannelRequest::tenant_id_admitted(tenant) => Ok(Some(tenant)),
        _ => Err(invalid()),
    }
}

/// The waiter table, separate from [`DesktopChannels`] so dispatch and callback
/// ownership are testable without a Core process.
#[derive(Default)]
struct Waiters {
    pending: Mutex<HashMap<String, Pending>>,
}

impl Waiters {
    fn insert(&self, id: String, pending: Pending) -> bool {
        let Ok(mut waiting) = self.pending.lock() else {
            return false;
        };
        waiting.insert(id, pending);
        true
    }

    fn dispatch(&self, params: &Value) -> Result<Value, HostControlError> {
        let id = params["requestId"].as_str().ok_or_else(invalid)?;
        let tenant = tenant_claim(params)?;
        let proof = params["ownershipProof"].as_str();
        let mut waiting = self.pending.lock().map_err(|_| invalid())?;
        let request = waiting.get_mut(id).ok_or_else(invalid)?;
        // A dispatcher that does not own this waiter can neither read nor re-send
        // it, and a second dispatch of the same waiter is always refused.
        if request.dispatched || !request.owned_by(tenant, proof) {
            return Err(invalid());
        }
        request.dispatched = true;
        let mut dispatched = json!({"requestId":id,"request":request.request});
        if let Some(tenant) = &request.tenant {
            // Never emitted on the Owner's path: the legacy frame is unchanged.
            dispatched["tenantId"] = json!(tenant);
            dispatched["ownershipProof"] = json!(request.proof);
        }
        Ok(dispatched)
    }

    fn reply(&self, params: &Value) -> Result<Value, HostControlError> {
        let id = params["requestId"].as_str().ok_or_else(invalid)?;
        let tenant = tenant_claim(params)?;
        let proof = params["ownershipProof"].as_str();
        let mut waiting = self.pending.lock().map_err(|_| invalid())?;
        // Ownership is checked before anything is removed: a foreign callback can
        // never cancel another tenant's (or the Owner's) admitted work.
        if waiting
            .get(id)
            .is_some_and(|owned| !owned.owned_by(tenant, proof))
        {
            return Err(invalid());
        }
        let Some(pending) = waiting.remove(id) else {
            // A late result after a disconnected browser is normal. Desktop work
            // already persisted its original identity and remains independently owned.
            return Ok(json!({"accepted":true}));
        };
        if !pending.dispatched {
            return Err(invalid());
        }
        let reply = &params["reply"];
        if serde_json::to_vec(reply).map_err(|_| invalid())?.len() > 1024 * 1024 {
            return Err(invalid());
        }
        let _ = pending.reply.send(reply.clone());
        Ok(json!({"accepted":true}))
    }

    fn discard(&self, id: &str) {
        if let Ok(mut waiting) = self.pending.lock() {
            waiting.remove(id);
        }
    }
}

pub struct DesktopChannels {
    core: CoreService,
    sequence: AtomicU64,
    waiters: Waiters,
    capacity: Semaphore,
}

impl DesktopChannels {
    pub fn new(core: CoreService) -> Self {
        Self {
            core,
            sequence: AtomicU64::new(1),
            waiters: Waiters::default(),
            capacity: Semaphore::new(16),
        }
    }

    pub fn dispatch(&self, params: Value) -> Result<Value, HostControlError> {
        self.waiters.dispatch(&params)
    }

    pub fn reply(&self, params: Value) -> Result<Value, HostControlError> {
        self.waiters.reply(&params)
    }
}

fn invalid() -> HostControlError {
    HostControlError {
        code: "HOST_CHANNEL_REQUEST_INVALID",
        message: "Invalid Desktop channel exchange".into(),
    }
}

/// A refusal that borrows nothing: no waiter, Core frame or Desktop state is read
/// or written.
fn refuse(code: &'static str) -> ChannelFuture<'static> {
    Box::pin(async move { Err(code) })
}

/// The only tenant admission this bridge has: validate the identity, then refuse.
///
/// It is a free function on purpose — it cannot reach the Core service, the Owner's
/// waiters or Desktop at all, which is what makes "no tenant frame was ever sent"
/// structural instead of a convention. A tenant becomes servable only when a
/// tenant-capable coordinator is registered in [`TenantChannelHosts`].
fn tenant_admission(tenant_id: &str) -> ChannelFuture<'static> {
    if !ChannelRequest::tenant_id_admitted(tenant_id) {
        return refuse("operation_not_admitted");
    }
    refuse("channel_tenant_unsupported")
}

struct Waiter<'a> {
    bridge: &'a DesktopChannels,
    id: String,
}
impl Drop for Waiter<'_> {
    fn drop(&mut self) {
        self.bridge.waiters.discard(&self.id);
    }
}

impl ChannelHost for DesktopChannels {
    fn call(&self, request: ChannelRequest) -> ChannelFuture<'_> {
        Box::pin(async move {
            let _permit = self
                .capacity
                .try_acquire()
                .map_err(|_| "channel_capacity")?;
            let id = self.sequence.fetch_add(1, Ordering::Relaxed).to_string();
            let proof = loom_web::new_token().map_err(|_| "channel_unavailable")?;
            let (reply, received) = oneshot::channel();
            if !self.waiters.insert(
                id.clone(),
                Pending {
                    request: serde_json::to_value(request).map_err(|_| "operation_not_admitted")?,
                    dispatched: false,
                    reply,
                    tenant: None,
                    proof,
                },
            ) {
                return Err("channel_unavailable");
            }
            let waiter = Waiter { bridge: self, id };
            let exchange = async {
                let dispatch = self
                    .core
                    .request("host.channels.dispatch", json!({"requestId":waiter.id}))
                    .await
                    .map_err(|_| "channel_result_unavailable")?;
                if dispatch.error.is_some() {
                    return Err("channel_unavailable");
                }
                let response = received.await.map_err(|_| "channel_result_unavailable")?;
                // The parent returns only a projected public DTO or a closed
                // failure. Never relay a raw exception or arbitrary error text.
                if let Some(code) = response["error"].as_str() {
                    return Err(match code {
                        "channel_session_expired" => "channel_session_expired",
                        "channel_native_interaction" => "channel_native_interaction",
                        "channel_operation_failed" => "channel_operation_failed",
                        _ => "channel_result_unavailable",
                    });
                }
                let snapshot = &response["result"];
                if snapshot["schemaVersion"] != 4
                    || !snapshot["channels"].is_array()
                    || !snapshot["activeQrAttempt"].is_null()
                {
                    return Err("channel_unavailable");
                }
                Ok(snapshot.clone())
            };
            tokio::time::timeout(Duration::from_secs(60), exchange)
                .await
                .map_err(|_| "channel_result_unavailable")?
        })
    }

    /// The Owner keeps its Desktop pipe byte for byte. A tenant identity is
    /// refused before any frame exists; there is no fallback to `call`.
    fn handle_for_tenant<'a>(
        &'a self,
        tenant_id: Option<&'a str>,
        request: ChannelRequest,
    ) -> ChannelFuture<'a> {
        match tenant_id {
            None => self.call(request),
            Some(tenant) => tenant_admission(tenant),
        }
    }
}

// ---------------------------------------------------------------------------
// Tenant adapter contract (not wired in this build)
// ---------------------------------------------------------------------------
//
// Everything below is the storage and admission contract a tenant-capable channel
// coordinator must use once one exists. Nothing here is reachable from the Owner's
// Desktop pipe today: the registry starts empty (every tenant is refused) and the
// scope/state constructors create no directory. They are `dead_code`-allowed for
// exactly that reason and are covered by the tests at the bottom of this file.

/// One tenant's private channel storage layout.
///
/// Pure derivation: [`TenantChannelScope::open`] validates and encodes, and creates
/// nothing. A refused or probed tenant id therefore cannot make the Host write a
/// directory. This is the only place a config directory, a credential namespace or
/// publication state may come from, so two tenants cannot share one.
///
/// The directory leaf is **not** the tenant id. It is a fixed prefix plus the
/// lowercase hex of the id's UTF-8 bytes ([`TENANT_DIRECTORY_PREFIX`]), which keeps
/// every tenant distinct on a case-insensitive filesystem: `A` and `a` are two
/// identities with two byte sequences and therefore two directories, and no leaf can
/// ever be a Windows reserved device name (`CON`, `PRN`, `NUL`, `COM1`, …) because
/// every leaf starts with the prefix. Identity itself stays the raw string: the
/// registry keys and compares the verbatim id, never this encoding.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TenantChannelScope {
    tenant_id: String,
    dir: PathBuf,
    config_dir: PathBuf,
    credentials_dir: PathBuf,
    credential_namespace: String,
}

/// The fixed, non-reserved prefix of one tenant's directory leaf.
const TENANT_DIRECTORY_PREFIX: &str = "tenant-";
/// The fixed, non-reserved prefix of one tenant's credential namespace.
const TENANT_CREDENTIAL_PREFIX: &str = "cred-";

#[allow(dead_code)]
impl TenantChannelScope {
    /// `<root>/tenant-<lowercase-hex(tenant_id)>/{config,credentials}`.
    ///
    /// The id was already refused unless it is one ASCII segment, and the derived
    /// path is re-checked to stay exactly one normal component below `root`, so a
    /// traversal attempt cannot even reach this constructor. `root` must be
    /// absolute: a relative root would resolve against the process CWD, which is
    /// not a tenant boundary.
    pub fn open(root: &Path, tenant_id: &str) -> Result<Self, &'static str> {
        if !ChannelRequest::tenant_id_admitted(tenant_id) || !root.is_absolute() {
            return Err("operation_not_admitted");
        }
        // Encoded, never the raw id: a case-insensitive filesystem would otherwise
        // fold `A` and `a` onto one directory, and a reserved name could leave the
        // tenant root on Windows.
        let encoded = tenant_hex(tenant_id);
        let mut directory = TENANT_DIRECTORY_PREFIX.to_owned();
        directory.push_str(&encoded);
        let dir = root.join(&directory);
        let represented = dir
            .strip_prefix(root)
            .map_err(|_| "operation_not_admitted")?;
        if represented.components().count() != 1
            || !represented
                .components()
                .all(|component| matches!(component, Component::Normal(_)))
        {
            return Err("operation_not_admitted");
        }
        let config_dir = dir.join("config");
        let credentials_dir = dir.join("credentials");
        let mut namespace = TENANT_CREDENTIAL_PREFIX.to_owned();
        namespace.push_str(&encoded);
        Ok(Self {
            tenant_id: tenant_id.to_owned(),
            dir,
            config_dir,
            credentials_dir,
            credential_namespace: namespace,
        })
    }

    /// The identity exactly as the caller supplied it; never the directory encoding.
    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    /// The encoded directory that belongs to exactly this tenant id.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn credentials_dir(&self) -> &Path {
        &self.credentials_dir
    }

    /// The credential partition one tenant's provider secrets live in. It is an
    /// opaque store key, never a filesystem path, and it is derived from the same
    /// encoded identity as [`Self::dir`], so `A` and `a` can never share a partition.
    pub fn credential_namespace(&self) -> &str {
        &self.credential_namespace
    }

    /// A credential reference inside this tenant's namespace only.
    ///
    /// The result is an opaque store key, never a path: `reference` is restricted to
    /// `[A-Za-z0-9_-]` (1..=128 bytes), so a dot segment, `/`, `\`, a drive colon or
    /// a control byte cannot be smuggled into the key at all.
    pub fn credential_ref(&self, reference: &str) -> Result<String, &'static str> {
        if reference.is_empty()
            || reference.len() > 128
            || !reference
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err("operation_not_admitted");
        }
        let namespace = &self.credential_namespace;
        Ok(format!("{namespace}:{reference}"))
    }
}

/// Lowercase hex of the tenant id's UTF-8 bytes. Injective over the admitted id
/// alphabet, ASCII-only and case-stable, so neither case folding nor a reserved
/// device name can collapse two tenants onto one directory.
fn tenant_hex(tenant_id: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(tenant_id.len() * 2);
    for byte in tenant_id.bytes() {
        hex.push(char::from(HEX[usize::from(byte >> 4)]));
        hex.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    hex
}

/// One tenant's in-flight publication state.
///
/// A state instance belongs to exactly one [`TenantChannelScope`]; there is no
/// lookup by tenant id, so a delegate can only ever read or clear its own tenant's
/// publication slots. Keys are `kind:agentId`, mirroring the Desktop coordinator's
/// per-provider admission gate so a second publication of the same provider+agent
/// is refused while the first is in flight.
#[allow(dead_code)]
pub struct TenantChannelState {
    scope: TenantChannelScope,
    publishing: Mutex<BTreeSet<String>>,
}

/// Bound on one tenant's in-flight publication slots.
const TENANT_CHANNEL_MAX_PUBLICATIONS: usize = 64;

#[allow(dead_code)]
impl TenantChannelState {
    pub fn new(scope: TenantChannelScope) -> Self {
        Self {
            scope,
            publishing: Mutex::new(BTreeSet::new()),
        }
    }

    pub fn scope(&self) -> &TenantChannelScope {
        &self.scope
    }

    pub fn begin_publication(&self, kind: &str, agent_id: &str) -> Result<(), &'static str> {
        let key = publication_key(kind, agent_id)?;
        let mut publishing = self.publishing.lock().map_err(|_| "channel_unavailable")?;
        if publishing.len() >= TENANT_CHANNEL_MAX_PUBLICATIONS {
            return Err("channel_capacity");
        }
        if !publishing.insert(key) {
            return Err("channel_publication_busy");
        }
        Ok(())
    }

    pub fn finish_publication(&self, kind: &str, agent_id: &str) {
        if let (Ok(key), Ok(mut publishing)) =
            (publication_key(kind, agent_id), self.publishing.lock())
        {
            publishing.remove(&key);
        }
    }

    pub fn publishing(&self, kind: &str, agent_id: &str) -> bool {
        publication_key(kind, agent_id).is_ok_and(|key| {
            self.publishing
                .lock()
                .is_ok_and(|publishing| publishing.contains(&key))
        })
    }
}

/// Publication slots are in-memory map keys, never paths: the provider is one of
/// three closed labels and the agent id cannot carry `:` or a control byte.
fn publication_key(kind: &str, agent_id: &str) -> Result<String, &'static str> {
    let kind = match kind {
        "feishu" | "lark" | "dingtalk" => kind,
        _ => return Err("operation_not_admitted"),
    };
    if agent_id.is_empty()
        || agent_id.len() > 256
        || agent_id.chars().any(char::is_control)
        || agent_id.contains(':')
    {
        return Err("operation_not_admitted");
    }
    Ok(format!("{kind}:{agent_id}"))
}

/// The tenant-scoped channel admission table.
///
/// The Owner keeps the exact host it had (`call`, and `handle_for_tenant(None)`).
/// A tenant identity is served **only** by a delegate registered for that exact
/// id: there is no fallback to the Owner's host, no borrowing of another tenant's
/// delegate, and an empty table denies every tenant. Each slot owns a private
/// in-flight budget, so one tenant cannot spend the Owner's or another tenant's.
pub struct TenantChannelHosts {
    owner: Arc<dyn ChannelHost>,
    tenants: Mutex<BTreeMap<String, TenantChannelSlot>>,
}

struct TenantChannelSlot {
    host: Arc<dyn ChannelHost>,
    capacity: Arc<Semaphore>,
}

/// Four concurrent tenant exchanges per tenant, independent of the Owner's 16.
const TENANT_CHANNEL_CAPACITY: usize = 4;

impl TenantChannelHosts {
    pub fn with_owner(owner: Arc<dyn ChannelHost>) -> Self {
        Self {
            owner,
            tenants: Mutex::new(BTreeMap::new()),
        }
    }

    /// Registers one tenant's own channel service and its isolated storage scope.
    ///
    /// This is the only way a tenant becomes servable, and the registration is
    /// bound to the scope's validated id: the delegate is invoked as
    /// `handle_for_tenant(Some(id))` and can never be asked for `None` (the Owner)
    /// through this table. A delegate that has not implemented per-tenant state
    /// still fails closed by the trait default.
    #[allow(dead_code)]
    pub fn register(
        &self,
        scope: TenantChannelScope,
        host: Arc<dyn ChannelHost>,
    ) -> Result<(), &'static str> {
        let tenant_id = scope.tenant_id().to_owned();
        let mut tenants = self.tenants.lock().map_err(|_| "channel_unavailable")?;
        tenants.insert(
            tenant_id,
            TenantChannelSlot {
                host,
                capacity: Arc::new(Semaphore::new(TENANT_CHANNEL_CAPACITY)),
            },
        );
        Ok(())
    }

    /// Removes one tenant's delegate. The next call for that id fails closed again.
    #[allow(dead_code)]
    pub fn unregister(&self, tenant_id: &str) -> bool {
        self.tenants
            .lock()
            .is_ok_and(|mut tenants| tenants.remove(tenant_id).is_some())
    }
}

impl ChannelHost for TenantChannelHosts {
    fn call(&self, request: ChannelRequest) -> ChannelFuture<'_> {
        // The legacy trait entry stays the Owner's, exactly as before.
        self.owner.call(request)
    }

    fn handle_for_tenant<'a>(
        &'a self,
        tenant_id: Option<&'a str>,
        request: ChannelRequest,
    ) -> ChannelFuture<'a> {
        let Some(tenant) = tenant_id else {
            return self.owner.handle_for_tenant(None, request);
        };
        if !ChannelRequest::tenant_id_admitted(tenant) {
            return refuse("operation_not_admitted");
        }
        let slot = match self.tenants.lock() {
            Ok(tenants) => tenants
                .get(tenant)
                .map(|slot| (slot.host.clone(), slot.capacity.clone())),
            Err(_) => return refuse("channel_unavailable"),
        };
        let Some((host, capacity)) = slot else {
            return refuse("channel_tenant_unsupported");
        };
        let tenant = tenant.to_owned();
        Box::pin(async move {
            let _permit = capacity.try_acquire().map_err(|_| "channel_capacity")?;
            // Bound to this exact tenant: an adapter is never handed the Owner's
            // identity and never another tenant's.
            host.handle_for_tenant(Some(tenant.as_str()), request).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use loom_web::ChannelReply;
    use serde_json::json;

    fn get() -> ChannelRequest {
        serde_json::from_value(json!({"operation":"get"})).expect("admitted snapshot request")
    }

    /// `HostControlError` has no `Debug`, so a refused exchange is asserted through
    /// its presence, never through a formatted payload.
    fn admitted<T>(result: Result<T, HostControlError>) -> T {
        match result {
            Ok(value) => value,
            Err(_) => panic!("expected an admitted exchange"),
        }
    }

    fn refused<T>(result: Result<T, HostControlError>) -> bool {
        result.is_err()
    }

    /// Polls a refusal future that must resolve on its first poll: no runtime, no
    /// Owner waiter and no Core frame are involved.
    fn poll_refusal(future: ChannelFuture<'_>) -> ChannelReply {
        let mut future = future;
        let waker = std::task::Waker::noop();
        let mut context = std::task::Context::from_waker(waker);
        match std::future::Future::poll(future.as_mut(), &mut context) {
            std::task::Poll::Ready(reply) => reply,
            std::task::Poll::Pending => panic!("a refusal must be ready on the first poll"),
        }
    }

    /// Records every scope it was asked for. Implements only the Owner contract,
    /// which is what an adapter looks like before it declares tenant support.
    struct OwnerOnly {
        calls: std::sync::atomic::AtomicUsize,
    }

    impl OwnerOnly {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                calls: std::sync::atomic::AtomicUsize::new(0),
            })
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::Relaxed)
        }
    }

    impl ChannelHost for OwnerOnly {
        fn call(&self, _request: ChannelRequest) -> ChannelFuture<'_> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            Box::pin(async { Ok(json!({"host":"owner"})) })
        }
    }

    /// A tenant delegate that answers only its own identity.
    struct TenantToo {
        tenant: &'static str,
        seen: Mutex<Vec<Option<String>>>,
    }

    impl TenantToo {
        fn new(tenant: &'static str) -> Arc<Self> {
            Arc::new(Self {
                tenant,
                seen: Mutex::new(Vec::new()),
            })
        }

        fn seen(&self) -> Vec<Option<String>> {
            self.seen.lock().expect("tenant calls").clone()
        }
    }

    impl ChannelHost for TenantToo {
        fn call(&self, _request: ChannelRequest) -> ChannelFuture<'_> {
            self.seen.lock().expect("tenant calls").push(None);
            refuse("channel_tenant_unsupported")
        }

        fn handle_for_tenant<'a>(
            &'a self,
            tenant_id: Option<&'a str>,
            _request: ChannelRequest,
        ) -> ChannelFuture<'a> {
            self.seen
                .lock()
                .expect("tenant calls")
                .push(tenant_id.map(str::to_owned));
            let Some(tenant) = tenant_id else {
                return refuse("channel_tenant_unsupported");
            };
            if tenant != self.tenant {
                return refuse("channel_tenant_unsupported");
            }
            let tenant = self.tenant;
            Box::pin(async move { Ok(json!({"host":tenant,"tenant":tenant})) })
        }
    }

    fn absolute_root() -> PathBuf {
        std::env::temp_dir().join("loom-channel-tenants")
    }

    #[test]
    fn traversal_ids_never_become_a_tenant_path() {
        let root = absolute_root();
        let member = TenantChannelScope::open(&root, "member_a").expect("admitted tenant");
        // Identity stays verbatim; the directory is the prefixed lowercase hex of it.
        assert_eq!(member.tenant_id(), "member_a");
        assert_eq!(member.dir(), root.join("tenant-6d656d6265725f61"));
        assert_eq!(member.config_dir(), member.dir().join("config"));
        assert_eq!(member.credentials_dir(), member.dir().join("credentials"));
        for refused in [
            "",
            ".",
            "..",
            "../member_b",
            "member_a/../member_b",
            "member_a/child",
            "member_a\\child",
            "member.a",
            "member a",
            "member\u{0}a",
            "mémber",
        ] {
            assert!(
                TenantChannelScope::open(&root, refused).is_err(),
                "{refused:?} must be refused"
            );
        }
        assert!(
            TenantChannelScope::open(Path::new("relative/root"), "member_a").is_err(),
            "a relative root is not a tenant boundary"
        );
        assert!(
            TenantChannelScope::open(&root, &"x".repeat(65)).is_err(),
            "an over-long id is not a directory name this Host admits"
        );
    }

    #[test]
    fn two_tenants_never_share_a_config_credential_or_publication_slot() {
        let root = absolute_root();
        let a = TenantChannelState::new(
            TenantChannelScope::open(&root, "member_a").expect("tenant A scope"),
        );
        let b = TenantChannelState::new(
            TenantChannelScope::open(&root, "member_b").expect("tenant B scope"),
        );
        assert_ne!(a.scope().config_dir(), b.scope().config_dir());
        assert_ne!(a.scope().credentials_dir(), b.scope().credentials_dir());
        assert_ne!(
            a.scope().credential_namespace(),
            b.scope().credential_namespace()
        );
        // The same reference in two stores is two different credentials.
        assert_eq!(
            a.scope().credential_ref("app-secret"),
            Ok("cred-6d656d6265725f61:app-secret".to_owned())
        );
        assert_ne!(
            a.scope().credential_ref("app-secret"),
            b.scope().credential_ref("app-secret")
        );
        // A reference is an opaque key, never a path: no dot segment, separator,
        // backslash, drive colon or control byte can enter it.
        for refused in [
            "",
            ".",
            "..",
            "a/b",
            "a\\b",
            "a:b",
            "a.b",
            "a b",
            "a\u{0}b",
            "other:tenant",
        ] {
            assert!(
                a.scope().credential_ref(refused).is_err(),
                "{refused:?} must be refused"
            );
        }
        assert!(a.scope().credential_ref(&"r".repeat(129)).is_err());
        assert!(a.scope().credential_ref(&"r".repeat(128)).is_ok());

        // Publication state: A's in-flight slot is invisible to B, and the same
        // provider+agent may publish once per tenant.
        assert_eq!(a.begin_publication("feishu", "agent_1"), Ok(()));
        assert!(a.publishing("feishu", "agent_1"));
        assert!(!b.publishing("feishu", "agent_1"));
        assert_eq!(
            a.begin_publication("feishu", "agent_1"),
            Err("channel_publication_busy")
        );
        assert_eq!(b.begin_publication("feishu", "agent_1"), Ok(()));
        assert_eq!(a.begin_publication("dingtalk", "agent_1"), Ok(()));
        assert_eq!(
            a.begin_publication("telegram", "agent_1"),
            Err("operation_not_admitted")
        );
        a.finish_publication("feishu", "agent_1");
        assert!(!a.publishing("feishu", "agent_1"));
        assert!(b.publishing("feishu", "agent_1"));
    }

    #[test]
    fn case_folded_tenants_never_share_a_path_or_credential_key() {
        let root = absolute_root();
        for (upper, lower) in [("A", "a"), ("CON", "con"), ("member_a", "Member_A")] {
            let upper_scope = TenantChannelScope::open(&root, upper).expect("admitted tenant");
            let lower_scope = TenantChannelScope::open(&root, lower).expect("admitted tenant");
            // Identity stays verbatim; only its encoding is compared here.
            assert_eq!(upper_scope.tenant_id(), upper);
            assert_eq!(lower_scope.tenant_id(), lower);
            assert_ne!(upper_scope.dir(), lower_scope.dir());
            assert_ne!(upper_scope.config_dir(), lower_scope.config_dir());
            assert_ne!(upper_scope.credentials_dir(), lower_scope.credentials_dir());
            assert_ne!(
                upper_scope.credential_namespace(),
                lower_scope.credential_namespace()
            );
            assert_ne!(
                upper_scope.credential_ref("app-secret"),
                lower_scope.credential_ref("app-secret")
            );
            // A case-insensitive filesystem folds exactly like this; the two
            // directories must stay distinct after the fold.
            assert_ne!(
                upper_scope.dir().to_string_lossy().to_lowercase(),
                lower_scope.dir().to_string_lossy().to_lowercase()
            );
        }
    }

    #[test]
    fn tenant_directories_are_prefixed_hex_leaves_and_never_reserved_names() {
        let root = absolute_root();
        let reserved = [
            "con", "prn", "aux", "nul", "clock$", "com1", "com2", "com3", "com4", "com5",
            "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5",
            "lpt6", "lpt7", "lpt8", "lpt9",
        ];
        for tenant in [
            "member_a", "A", "a", "CON", "con", "Prn", "NUL", "COM1", "lpt9", "0", "x",
        ] {
            let scope = TenantChannelScope::open(&root, tenant).expect("admitted tenant");
            let leaf = scope
                .dir()
                .file_name()
                .and_then(|name| name.to_str())
                .expect("ascii leaf");
            let Some(hex) = leaf.strip_prefix(TENANT_DIRECTORY_PREFIX) else {
                panic!("{leaf} must carry the fixed prefix");
            };
            assert!(
                !hex.is_empty()
                    && hex
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
                "{leaf} must be lowercase hex only"
            );
            assert_eq!(leaf.len(), TENANT_DIRECTORY_PREFIX.len() + tenant.len() * 2);
            let folded = leaf.to_ascii_lowercase();
            assert!(
                !reserved.contains(&folded.as_str()),
                "{leaf} is a reserved device name"
            );
            assert!(!folded.contains('.'), "{leaf} carries no extension");
            // Identity is the raw id, never the encoded leaf.
            assert_eq!(scope.tenant_id(), tenant);
        }
    }

    #[test]
    fn an_owner_waiter_refuses_a_tenant_claim_without_being_consumed() {
        let waiting = Waiters::default();
        let (reply, mut received) = oneshot::channel();
        assert!(waiting.insert(
            "1".into(),
            Pending {
                request: json!({"operation":"get"}),
                dispatched: false,
                reply,
                tenant: None,
                proof: "proof-owner".into(),
            },
        ));
        let dispatched = admitted(waiting.dispatch(&json!({"requestId":"1"})));
        assert_eq!(
            dispatched,
            json!({"requestId":"1","request":{"operation":"get"}}),
            "the Owner frame keeps its exact shape"
        );
        assert!(refused(waiting.dispatch(&json!({"requestId":"1"}))));
        // A tenant claim cannot read, re-dispatch or answer an Owner waiter.
        assert!(refused(
            waiting.dispatch(&json!({"requestId":"1","tenantId":"member_a"}))
        ));
        assert!(refused(waiting.reply(
            &json!({"requestId":"1","tenantId":"member_a","reply":{"error":"channel_operation_failed"}})
        )));
        assert!(!refused(waiting.reply(
            &json!({"requestId":"1","reply":{"error":"channel_tenant_unsupported"}})
        )));
        assert_eq!(
            received.try_recv().expect("owner reply delivered"),
            json!({"error":"channel_tenant_unsupported"})
        );
    }

    #[test]
    fn a_tenant_waiter_requires_its_own_claim_and_proof() {
        let waiting = Waiters::default();
        let (reply, mut received) = oneshot::channel();
        assert!(waiting.insert(
            "7".into(),
            Pending {
                request: json!({"operation":"get"}),
                dispatched: false,
                reply,
                tenant: Some("member_a".into()),
                proof: "proof-a".into(),
            },
        ));
        // No claim, a foreign tenant, or the right tenant without the proof are
        // all refused; none of them may read the admitted request.
        assert!(refused(waiting.dispatch(&json!({"requestId":"7"}))));
        assert!(refused(
            waiting.dispatch(&json!({"requestId":"7","tenantId":"member_b"}))
        ));
        assert!(refused(
            waiting.dispatch(&json!({"requestId":"7","tenantId":"member_a"}))
        ));
        assert!(refused(
            waiting.dispatch(&json!({"requestId":"7","tenantId":"../member_b"}))
        ));
        let dispatched =
            admitted(waiting.dispatch(
                &json!({"requestId":"7","tenantId":"member_a","ownershipProof":"proof-a"}),
            ));
        assert_eq!(dispatched["tenantId"], json!("member_a"));
        assert_eq!(dispatched["ownershipProof"], json!("proof-a"));
        // Member B cannot answer or cancel A's waiter; A still can.
        assert!(refused(waiting.reply(
            &json!({"requestId":"7","tenantId":"member_b","ownershipProof":"proof-a","reply":{}})
        )));
        assert!(refused(waiting.reply(
            &json!({"requestId":"7","tenantId":"member_a","ownershipProof":"wrong","reply":{}})
        )));
        assert!(!refused(waiting.reply(
            &json!({"requestId":"7","tenantId":"member_a","ownershipProof":"proof-a","reply":{"error":"channel_operation_failed"}})
        )));
        assert_eq!(
            received.try_recv().expect("tenant reply delivered"),
            json!({"error":"channel_operation_failed"})
        );
        // Consumed exactly once.
        assert!(!refused(waiting.reply(
            &json!({"requestId":"7","tenantId":"member_a","ownershipProof":"proof-a","reply":{}})
        )));
        assert!(refused(waiting.dispatch(&json!({"requestId":"7"}))));
    }

    #[test]
    fn a_reply_for_a_waiter_that_was_never_dispatched_is_invalid() {
        let waiting = Waiters::default();
        let (reply, _received) = oneshot::channel();
        assert!(waiting.insert(
            "9".into(),
            Pending {
                request: json!({"operation":"get"}),
                dispatched: false,
                reply,
                tenant: None,
                proof: "proof-owner".into(),
            },
        ));
        assert!(refused(waiting.reply(
            &json!({"requestId":"9","reply":{"error":"channel_operation_failed"}})
        )));
    }

    #[test]
    fn tenant_admission_refuses_before_any_desktop_work() {
        for escaped in ["../owner", "member/other", ""] {
            assert_eq!(
                poll_refusal(tenant_admission(escaped)),
                Err("operation_not_admitted"),
                "{escaped:?}"
            );
        }
        for tenant in ["member_a", "member_b"] {
            assert_eq!(
                poll_refusal(tenant_admission(tenant)),
                Err("channel_tenant_unsupported"),
                "{tenant} has no Desktop coordinator in this build"
            );
        }
    }

    #[tokio::test]
    async fn the_registry_binds_each_tenant_and_never_falls_back_to_the_owner() {
        let owner = OwnerOnly::new();
        let registry = TenantChannelHosts::with_owner(owner.clone());
        let root = absolute_root();

        // The Owner keeps its own host through both entries.
        assert_eq!(registry.call(get()).await, Ok(json!({"host":"owner"})));
        assert_eq!(
            registry.handle_for_tenant(None, get()).await,
            Ok(json!({"host":"owner"}))
        );
        assert_eq!(owner.calls(), 2);

        // Default deny: an unregistered tenant never reaches the Owner.
        assert_eq!(
            registry.handle_for_tenant(Some("member_a"), get()).await,
            Err("channel_tenant_unsupported")
        );
        assert_eq!(
            registry.handle_for_tenant(Some("member_b"), get()).await,
            Err("channel_tenant_unsupported")
        );
        assert_eq!(owner.calls(), 2);

        // Registering A binds exactly A.
        let member_a = TenantToo::new("member_a");
        registry
            .register(
                TenantChannelScope::open(&root, "member_a").expect("tenant A scope"),
                member_a.clone(),
            )
            .expect("tenant A registration");
        assert_eq!(
            registry.handle_for_tenant(Some("member_a"), get()).await,
            Ok(json!({"host":"member_a","tenant":"member_a"}))
        );
        assert_eq!(member_a.seen(), vec![Some("member_a".to_owned())]);
        // B is still denied and A is never asked for B.
        assert_eq!(
            registry.handle_for_tenant(Some("member_b"), get()).await,
            Err("channel_tenant_unsupported")
        );
        assert_eq!(member_a.seen(), vec![Some("member_a".to_owned())]);
        // A delegate is never asked for the Owner through the registry.
        assert!(!member_a.seen().iter().any(std::option::Option::is_none));

        // A delegate without tenant support fails closed even when registered.
        let plain = OwnerOnly::new();
        registry
            .register(
                TenantChannelScope::open(&root, "member_b").expect("tenant B scope"),
                plain.clone(),
            )
            .expect("tenant B registration");
        assert_eq!(
            registry.handle_for_tenant(Some("member_b"), get()).await,
            Err("channel_tenant_unsupported")
        );
        assert_eq!(plain.calls(), 0, "registration is not a capability grant");
        assert_eq!(owner.calls(), 2, "no tenant path reached the Owner");

        // Escape-shaped ids are refused before any lookup.
        assert_eq!(
            registry.handle_for_tenant(Some("../member_a"), get()).await,
            Err("operation_not_admitted")
        );
        assert!(registry.unregister("member_a"));
        assert_eq!(
            registry.handle_for_tenant(Some("member_a"), get()).await,
            Err("channel_tenant_unsupported")
        );
        assert!(!registry.unregister("member_a"));
    }
}
