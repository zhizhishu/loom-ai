//! Minimal device-share ACL (Wave3 3A).
//!
//! One owner tenant may grant another tenant a **closed, non-implying** slice of
//! one paired node's remote-desktop surface. The grants live in the ownership side
//! table this module's parent already owns (`node-tenants.json`), keyed by grant
//! id, so there is no second node table, no second lock and no second atomic
//! publish: `TenantLedgerFile::shares` is the only truth, and every read goes
//! through the same strict document admission as the ownership bindings.
//!
//! What a share can never do, by construction:
//!
//! * It never widens node ownership. `Hub::assert_node_owned_by_tenant`, the
//!   run/output gates, the workspace gates and the shim binding are untouched, so
//!   `exec`, the process pipes, run output and the shim credential stay exactly as
//!   owner-only as they were. A share is admitted by its own gate
//!   (`share_check`/`share_admit`) and by nothing else.
//! * It never implies another scope. `computer.view`, `computer.control` and
//!   `computer.agent_control` are three independent bits: a proof that allows one
//!   answers `node_share_denied` for the other two.
//! * It never survives an identity event. Each grant snapshots the identity
//!   store's own `updatedAt` for the owner and the grantee (`identity_stamp`); any
//!   change to either identity - a disable **and** the re-enable that follows it, a
//!   profile or credential change - durably revokes the grant with a revision bump,
//!   so it can never come back when the identity does.
//! * It never acts unrecorded. Every grant, revocation, expiry, cascade and
//!   admission appends one row to a bounded private `node-share-audit.json` beside
//!   the ledger; a failed append refuses the operation instead of granting
//!   silently.
//!
//! Concurrency: the ledger is mutated for its whole read-modify-publish inside one
//! `tenants()` guard, so two grants can never publish over each other and lose one.
//! The audit trail has its **own** lock, always taken outside the ledger, which
//! serializes the whole read-modify-publish of the file (a concurrent append would
//! otherwise drop a row). [`Hub::share_audit_path`] takes the ledger lock too, so it
//! is only ever called before that guard is taken, never inside it.
//!
//! Revocation, expiry, expiry-by-identity-change and tenant deletion bump the
//! grant's `revision`, so every `NodeShareProof` already handed to a transport is
//! stale from that moment. The runtime release of views, control leases and agent
//! grants is [`invalidate_node_authorizations`] - deliberately **not** called from
//! any gate, because a gate may run inside the device's own input lock.

use super::*;
use crate::auth::CLOUD_OWNER_ID;

/// Grant ids are minted here and nowhere else: `share_` plus 16 random bytes.
const GRANT_PREFIX: &str = "share_";
const GRANT_BODY_HEX: usize = 32;
const MAX_GRANT_ID: usize = GRANT_PREFIX.len() + GRANT_BODY_HEX;

/// Per-node and whole-file caps. A file above either bound was not written here.
/// They bound the rows the file holds, not the authority it carries: a grant that
/// reaches a cap drops the oldest dead rows (see [`evict_oldest_dead`]) and never a
/// live one.
const MAX_SHARES_PER_NODE: usize = 16;
const MAX_SHARES_TOTAL: usize = 256;

/// The bounded private audit trail beside `node-tenants.json`.
const SHARE_AUDIT_FILE: &str = "node-share-audit.json";
const SHARE_AUDIT_VERSION: u32 = 1;
const MAX_SHARE_AUDIT_BYTES: usize = 256 * 1024;
const MAX_SHARE_AUDIT_ROWS: usize = 512;
/// How many of one node's rows the owner's `GET` projects.
const MAX_SHARE_AUDIT_VIEW: usize = 50;
const MAX_AUDIT_ACTION: usize = 64;

const MAX_NODE_ID: usize = 80;

/// How many devices one Host may hold in the release queue at once. A node is only
/// queued when a revocation was already durable, so the cap bounds memory without
/// ever bounding what is authorized.
const MAX_PENDING_INVALIDATIONS: usize = 64;

/// The eight contracted audit fields, in one place so the writer and the test that
/// pins them cannot drift apart.
#[cfg(test)]
const AUDIT_FIELDS: [&str; 8] = [
    "timestamp",
    "actorTenantId",
    "deviceOwnerTenantId",
    "nodeId",
    "action",
    "grantId",
    "revision",
    "result",
];

/// The eleven ledger fields of one grant row (the last two are private identity
/// snapshots and never appear on the wire).
const GRANT_FIELDS: [&str; 11] = [
    "nodeId",
    "ownerTenantId",
    "granteeTenantId",
    "scopes",
    "expiresAt",
    "revokedAt",
    "revision",
    "grantedBy",
    "createdAt",
    "ownerIdentityStamp",
    "granteeIdentityStamp",
];

/// The closed device-share scope set. Each variant is exactly one wire string and
/// no variant implies another, so a caller that needs to look *and* drive asks for
/// both.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum ShareScope {
    View,
    Control,
    AgentControl,
}

impl ShareScope {
    pub(crate) const ALL: [Self; 3] = [Self::View, Self::Control, Self::AgentControl];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::View => "computer.view",
            Self::Control => "computer.control",
            Self::AgentControl => "computer.agent_control",
        }
    }

    /// Exact, case-sensitive, closed set: an unknown or differently cased name is
    /// never a scope.
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|scope| scope.as_str() == raw)
    }
}

/// What one grantee session carries for one node: the grant id and revision it was
/// minted from, the two tenants, the node and the scopes it holds.
///
/// A proof is a *reference*, never authority by itself: `Hub::share_guard`,
/// [`check`] and [`admit`] re-read the live row, the node's current owner and the
/// node's pairing state on every call. A clone minted before a revocation carries a
/// stale revision and is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NodeShareProof {
    pub(crate) grant_id: String,
    pub(crate) revision: u64,
    pub(crate) node_id: String,
    /// `None` is the Owner's own tenant.
    pub(crate) owner_tenant_id: Option<String>,
    /// `None` is the Owner's own tenant.
    pub(crate) grantee_tenant_id: Option<String>,
    pub(crate) scopes: Vec<ShareScope>,
    pub(crate) expires_at: Option<u64>,
}

impl NodeShareProof {
    /// One scope, exactly. No scope stands in for another.
    pub(crate) fn allows(&self, scope: ShareScope) -> bool {
        self.scopes.contains(&scope)
    }
}

/// One grant row as it is stored in `node-tenants.json` and returned on the wire.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub(super) struct ShareGrantRecord {
    pub(super) node_id: String,
    pub(super) owner_tenant_id: Option<String>,
    pub(super) grantee_tenant_id: Option<String>,
    pub(super) scopes: Vec<String>,
    pub(super) expires_at: Option<u64>,
    pub(super) revoked_at: Option<u64>,
    pub(super) revision: u64,
    pub(super) granted_by: String,
    pub(super) created_at: u64,
    /// The owner identity's `updatedAt` when the grant was made.
    pub(super) owner_identity_stamp: Option<u64>,
    /// The grantee identity's `updatedAt` when the grant was made.
    pub(super) grantee_identity_stamp: Option<u64>,
}

impl ShareGrantRecord {
    fn active(&self, now_ms: u64) -> bool {
        self.revoked_at.is_none() && self.expires_at.is_none_or(|expires| now_ms < expires)
    }

    fn scope_set(&self) -> Vec<ShareScope> {
        self.scopes
            .iter()
            .filter_map(|name| ShareScope::parse(name))
            .collect()
    }
}

/// `POST /api/v1/nodes/{node_id}/shares` body. Unknown fields are refused, so a
/// caller can never name the owner, the grant id or the revision.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateShareBody {
    /// `auth::CLOUD_OWNER_ID` is the Owner tenant, as everywhere else in this ACL.
    pub(super) grantee_tenant_id: String,
    pub(super) scopes: Vec<String>,
    /// Epoch milliseconds; absent or null never expires.
    #[serde(default)]
    pub(super) expires_at: Option<u64>,
}

// ---------------------------------------------------------------------------
// Wall clock, wire tenants, identities
// ---------------------------------------------------------------------------

/// Epoch milliseconds, the one timestamp unit on this surface.
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or_default()
}

/// The wire spelling of one tenant: `None` is the Owner, spelled with the same
/// literal the rest of the boundary uses.
fn wire_tenant(tenant: Option<&str>) -> String {
    tenant.unwrap_or(CLOUD_OWNER_ID).to_owned()
}

/// The inverse of [`wire_tenant`]. A member id is admitted by the same
/// `member_tenant` check every node path already uses, so whitespace, the Owner
/// sentinel and control characters can never be smuggled in as a member.
fn tenant_from_wire(raw: &str) -> Result<Option<String>, &'static str> {
    if raw == CLOUD_OWNER_ID {
        return Ok(None);
    }
    super::member_tenant(raw)
        .map(Some)
        .map_err(|_| "node_share_invalid_grantee")
}

fn normalize_scopes(raw: &[String]) -> Result<Vec<ShareScope>, &'static str> {
    if raw.is_empty() || raw.len() > ShareScope::ALL.len() {
        return Err("node_share_invalid_scopes");
    }
    let mut scopes = Vec::new();
    for name in raw {
        let scope = ShareScope::parse(name).ok_or("node_share_invalid_scopes")?;
        if !scopes.contains(&scope) {
            scopes.push(scope);
        }
    }
    scopes.sort();
    Ok(scopes)
}

fn scope_names(scopes: &[ShareScope]) -> Vec<String> {
    scopes
        .iter()
        .map(|scope| scope.as_str().to_owned())
        .collect()
}

/// One identity's durable state as the grant captured it: the store's own
/// `updatedAt`, which every status, profile and credential change advances.
/// `None` means "no identity row at all", which is the personal-mode Owner.
fn identity_stamp(state: &WebState, tenant: Option<&str>) -> Option<u64> {
    let user_id = tenant.unwrap_or(CLOUD_OWNER_ID);
    state
        .identities
        .list_users()
        .iter()
        .find(|user| user.id.as_str() == user_id)
        .map(|user| user.updated_at)
}

/// A live identity, re-read on every decision. A deleted or disabled identity is
/// never live; a member-door policy change is *not* an identity event.
fn identity_active(state: &WebState, tenant: Option<&str>) -> bool {
    let user_id = tenant.unwrap_or(CLOUD_OWNER_ID);
    state.identities.is_user_active_for_session(user_id).is_ok()
}

/// `true` when this side of a grant can never be served again *as the grant knew
/// it*: the row is gone (deleted; ids are permanently reserved) or its `updatedAt`
/// moved (a disable, the re-enable that follows it, or any profile change).
///
/// The Owner side is judged by the same rule but is never "dead" by absence: the
/// Owner row cannot be deleted or disabled, so a vanished stamp there is a
/// deployment condition, which `identity_active` refuses while it lasts.
fn side_died(state: &WebState, tenant: Option<&str>, stamp: Option<u64>) -> bool {
    if identity_stamp(state, tenant) != stamp {
        return true;
    }
    tenant.is_some() && !identity_active(state, tenant)
}

// ---------------------------------------------------------------------------
// Bounded private audit trail
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareAuditRow {
    timestamp: u64,
    actor_tenant_id: String,
    device_owner_tenant_id: String,
    node_id: String,
    action: String,
    grant_id: String,
    revision: u64,
    result: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareAuditFile {
    version: u32,
    entries: Vec<ShareAuditRow>,
}

fn bounded_action(action: &str) -> String {
    let bounded: String = action
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_AUDIT_ACTION)
        .collect();
    if bounded.is_empty() {
        "node.share.unknown".to_owned()
    } else {
        bounded
    }
}

#[allow(clippy::too_many_arguments)]
fn audit_row(
    timestamp: u64,
    actor: Option<&str>,
    device_owner: Option<&str>,
    node_id: &str,
    action: &str,
    grant_id: &str,
    revision: u64,
    result: &str,
) -> ShareAuditRow {
    ShareAuditRow {
        timestamp,
        actor_tenant_id: wire_tenant(actor),
        device_owner_tenant_id: wire_tenant(device_owner),
        node_id: node_id.to_owned(),
        action: bounded_action(action),
        grant_id: grant_id.to_owned(),
        revision,
        result: result.to_owned(),
    }
}

/// The trail this Host last wrote, never more than [`MAX_SHARE_AUDIT_BYTES`].
///
/// A missing file is an empty trail. A file that is not a plain private file, is
/// larger than the cap, or does not parse is *refused whole*: this is evidence, so
/// it is never rewritten over, and every admission fails closed until an operator
/// looks at it.
///
/// The caller holds the audit lock ([`Hub::share_audit`]), which is what makes a
/// read-modify-publish of this file atomic across threads.
fn read_audit(path: &FsPath) -> Result<Vec<ShareAuditRow>, &'static str> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("node_share_audit_unavailable"),
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            return Err("node_share_audit_unavailable");
        }
        Ok(_) => {}
    }
    let mut bytes = Vec::new();
    open_private_read_file(path)
        .map_err(|_| "node_share_audit_unavailable")?
        .take(MAX_SHARE_AUDIT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "node_share_audit_unavailable")?;
    if bytes.len() > MAX_SHARE_AUDIT_BYTES {
        return Err("node_share_audit_unavailable");
    }
    let file: ShareAuditFile =
        serde_json::from_slice(&bytes).map_err(|_| "node_share_audit_unavailable")?;
    if file.version > SHARE_AUDIT_VERSION {
        return Err("node_share_audit_unavailable");
    }
    Ok(file.entries)
}

/// Append one row and republish the bounded trail atomically. The whole operation
/// fails when the trail cannot be read or written, which is what makes an
/// unaudited admission impossible.
fn append_audit(path: Option<PathBuf>, row: ShareAuditRow) -> Result<(), &'static str> {
    let Some(path) = path else {
        return Err("node_share_audit_unavailable");
    };
    let mut entries = read_audit(&path)?;
    entries.push(row);
    while entries.len() > MAX_SHARE_AUDIT_ROWS {
        entries.remove(0);
    }
    loop {
        let file = ShareAuditFile {
            version: SHARE_AUDIT_VERSION,
            entries: entries.clone(),
        };
        let bytes = serde_json::to_vec(&file).map_err(|_| "node_share_audit_unavailable")?;
        if bytes.len() <= MAX_SHARE_AUDIT_BYTES {
            return atomic_write_private_bytes(&path, &bytes)
                .map_err(|_| "node_share_audit_unavailable");
        }
        if entries.is_empty() {
            return Err("node_share_audit_unavailable");
        }
        // One oversized batch is bounded by dropping the oldest quarter, so the
        // file can never grow past the cap even when one row is very long.
        let drop = (entries.len() / 4).max(1);
        entries.drain(0..drop);
    }
}

// ---------------------------------------------------------------------------
// Strict ledger admission
// ---------------------------------------------------------------------------

fn valid_grant_id(grant_id: &str) -> bool {
    grant_id.len() == MAX_GRANT_ID
        && grant_id.starts_with(GRANT_PREFIX)
        && grant_id[GRANT_PREFIX.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn valid_node_id(node_id: &str) -> bool {
    super::valid_scope_id(node_id, MAX_NODE_ID)
}

/// Read and admit the `shares` map of one ledger document.
///
/// Every count, key and type is checked before any authority is read, so a damaged
/// or hand-edited row can never be half-loaded into "this tenant may drive that
/// device". An absent map is a Host that granted nothing yet.
pub(super) fn read_ledger_shares(
    document: &Value,
) -> Result<BTreeMap<String, ShareGrantRecord>, ()> {
    let Some(shares) = document.get("shares") else {
        return Ok(BTreeMap::new());
    };
    let Some(rows) = shares.as_object() else {
        return Err(());
    };
    if rows.len() > MAX_SHARES_TOTAL {
        return Err(());
    }
    let mut records = BTreeMap::new();
    for (grant_id, row) in rows {
        if !valid_grant_id(grant_id) {
            return Err(());
        }
        let Some(row) = row.as_object() else {
            return Err(());
        };
        if row.len() != GRANT_FIELDS.len() {
            return Err(());
        }
        for field in GRANT_FIELDS {
            if !row.contains_key(field) {
                return Err(());
            }
        }
        let node_id = row.get("nodeId").and_then(Value::as_str).ok_or(())?;
        if !valid_node_id(node_id) {
            return Err(());
        }
        for field in ["ownerTenantId", "granteeTenantId"] {
            match row.get(field) {
                Some(Value::Null) => {}
                Some(Value::String(tenant)) if super::member_tenant(tenant).is_ok() => {}
                _ => return Err(()),
            }
        }
        // Both sides the Owner is a self-share, and so is a tenant sharing with
        // itself; neither can have been written by this Host.
        if row.get("ownerTenantId") == row.get("granteeTenantId") {
            return Err(());
        }
        match row.get("scopes") {
            Some(Value::Array(scopes))
                if !scopes.is_empty() && scopes.len() <= ShareScope::ALL.len() =>
            {
                let mut seen = Vec::new();
                for scope in scopes {
                    let Some(name) = scope.as_str() else {
                        return Err(());
                    };
                    let Some(scope) = ShareScope::parse(name) else {
                        return Err(());
                    };
                    if seen.contains(&scope) {
                        return Err(());
                    }
                    seen.push(scope);
                }
            }
            _ => return Err(()),
        }
        for field in [
            "expiresAt",
            "revokedAt",
            "ownerIdentityStamp",
            "granteeIdentityStamp",
        ] {
            match row.get(field) {
                Some(Value::Null) => {}
                Some(value) if value.as_u64().is_some() => {}
                _ => return Err(()),
            }
        }
        if !matches!(row.get("createdAt"), Some(value) if value.as_u64().is_some()) {
            return Err(());
        }
        match row.get("revision") {
            Some(value) if value.as_u64().is_some_and(|value| value >= 1) => {}
            _ => return Err(()),
        }
        match row.get("grantedBy").and_then(Value::as_str) {
            Some(granted_by)
                if !granted_by.is_empty()
                    && granted_by.len() <= 64
                    && !granted_by.chars().any(char::is_control) => {}
            _ => return Err(()),
        }
        let record: ShareGrantRecord =
            serde_json::from_value(Value::Object(row.clone())).map_err(|_| ())?;
        records.insert(grant_id.clone(), record);
    }
    let over_cap = {
        let mut per_node: BTreeMap<&str, usize> = BTreeMap::new();
        for record in records.values() {
            *per_node.entry(record.node_id.as_str()).or_default() += 1;
        }
        per_node.values().any(|count| *count > MAX_SHARES_PER_NODE)
    };
    if over_cap {
        return Err(());
    }
    Ok(records)
}

// ---------------------------------------------------------------------------
// The Hub side: storage, decisions and mutations
// ---------------------------------------------------------------------------

fn grant_json(grant_id: &str, row: &ShareGrantRecord) -> Value {
    json!({
        "grantId": grant_id,
        "nodeId": row.node_id,
        "ownerTenantId": wire_tenant(row.owner_tenant_id.as_deref()),
        "granteeTenantId": wire_tenant(row.grantee_tenant_id.as_deref()),
        "scopes": row.scopes,
        "expiresAt": row.expires_at,
        "revokedAt": row.revoked_at,
        "revision": row.revision,
        "grantedBy": row.granted_by,
        "createdAt": row.created_at,
    })
}

/// Make room under one cap by dropping the **oldest dead** rows in scope.
///
/// Only ever called for a document that already reached a cap, so a revoked or
/// expired row stays readable as history for as long as the caps allow. Rows are
/// dropped oldest first by `(revokedAt or createdAt, createdAt, grantId)`, and a
/// live row is never a candidate: the caps bound history, never authority.
///
/// `node_id` restricts the scope to one device's rows; `None` is the whole file.
fn evict_oldest_dead(
    shares: &mut BTreeMap<String, ShareGrantRecord>,
    now_ms: u64,
    cap: usize,
    node_id: Option<&str>,
) {
    loop {
        let held = shares
            .values()
            .filter(|row| node_id.is_none_or(|node_id| row.node_id == node_id))
            .count();
        if held < cap {
            return;
        }
        let oldest = shares
            .iter()
            .filter(|(_, row)| {
                !row.active(now_ms) && node_id.is_none_or(|node_id| row.node_id == node_id)
            })
            .map(|(grant_id, row)| {
                (
                    row.revoked_at.unwrap_or(row.created_at),
                    row.created_at,
                    grant_id.clone(),
                )
            })
            .min();
        // Nothing dead is left in scope, so the cap is all live rows and the caller
        // refuses instead of widening what this Host wrote.
        let Some((_, _, oldest)) = oldest else {
            return;
        };
        shares.remove(&oldest);
    }
}

/// Owner and grantee stamps are independently optional on a live grant.
type ShareIdentityStamps = (Option<u64>, Option<u64>);

impl Hub {
    /// The private file beside the ledger that holds this ACL's audit trail.
    ///
    /// Read from the loaded side table's own path first, so a Host whose ledger was
    /// installed explicitly (a test, or a Host with no runtime directory) still
    /// audits beside the file it actually writes.
    ///
    /// This reads the ledger's own lock, so a caller must resolve it **before** it
    /// takes `tenants()`: the audit lock is always the outer one, the ledger lock
    /// the inner one, and nothing here is called while the ledger guard is held.
    pub(crate) fn share_audit_path(&self) -> Option<PathBuf> {
        let loaded = self
            .tenants
            .lock()
            .ok()
            .and_then(|ledger| ledger.path.clone());
        let ledger = loaded.or_else(|| self.tenant_ledger_path())?;
        Some(ledger.parent()?.join(SHARE_AUDIT_FILE))
    }

    /// Append one audit row under the audit lock.
    ///
    /// The path is resolved first (it reads the ledger lock briefly) and the audit
    /// lock is taken only afterwards, so the two locks never nest the other way.
    fn append_share_audit(&self, row: ShareAuditRow) -> Result<(), &'static str> {
        let path = self.share_audit_path();
        let _serialized = self
            .share_audit
            .lock()
            .map_err(|_| "node_share_audit_unavailable")?;
        append_audit(path, row)
    }

    /// Queue one node for its transport release. Called only **after** a revocation
    /// is durable and the ledger lock is dropped, never while that lock is held.
    fn note_share_invalidation(&self, node_id: &str) {
        if !valid_node_id(node_id) {
            return;
        }
        let Ok(mut pending) = self.share_invalidation.lock() else {
            return;
        };
        if pending.iter().any(|queued| queued == node_id) {
            return;
        }
        if pending.len() >= MAX_PENDING_INVALIDATIONS {
            // The oldest entry is already dead in the ledger; dropping it only leaves
            // its transport state to expire on its own deadline.
            pending.remove(0);
        }
        pending.push(node_id.to_owned());
    }

    /// Take the whole release queue, leaving it empty. The caller re-queues anything
    /// it could not release, so a failed release is retried on the next sweep instead
    /// of being forgotten.
    pub(crate) fn take_share_invalidations(&self) -> Vec<String> {
        self.share_invalidation
            .lock()
            .map(|mut pending| std::mem::take(&mut *pending))
            .unwrap_or_default()
    }

    /// The one live grant of `(node, grantee)`, or a refusal.
    ///
    /// Two live grants for one device and one grantee would let a stale proof pick
    /// the wrong one, so an ambiguous state is refused instead of resolved. Creation
    /// keeps the invariant by revoking the earlier grant in the same publish.
    pub(crate) fn share_proof(
        &self,
        node_id: &str,
        grantee: Option<&str>,
        now_ms: u64,
    ) -> Result<NodeShareProof, &'static str> {
        if !valid_node_id(node_id) {
            return Err("node_share_denied");
        }
        let ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
        if ledger.poisoned {
            return Err("node_share_unavailable");
        }
        let mut live = ledger.file.shares.iter().filter(|(_, row)| {
            row.node_id == node_id
                && row.grantee_tenant_id.as_deref() == grantee
                && row.active(now_ms)
        });
        let Some((grant_id, row)) = live.next() else {
            return Err("node_share_denied");
        };
        if live.next().is_some() {
            return Err("node_share_denied");
        }
        Ok(NodeShareProof {
            grant_id: grant_id.clone(),
            revision: row.revision,
            node_id: row.node_id.clone(),
            owner_tenant_id: row.owner_tenant_id.clone(),
            grantee_tenant_id: row.grantee_tenant_id.clone(),
            scopes: row.scope_set(),
            expires_at: row.expires_at,
        })
    }

    /// The identity-agnostic half of one decision: the grant row, its scope, the
    /// node's *current* owner and the node's pairing state, all from one consistent
    /// read. Synchronous and free of any device lock, so a transport may call it
    /// inside its own input gate.
    pub(crate) fn share_guard(
        &self,
        proof: &NodeShareProof,
        scope: ShareScope,
        now_ms: u64,
    ) -> Result<(), &'static str> {
        if !proof.allows(scope) {
            return Err("node_share_denied");
        }
        if proof.expires_at.is_some_and(|expires| now_ms >= expires) {
            return Err("node_share_expired");
        }
        let (node_id, owner, grantee, revision, revoked, expires, node_owner) = {
            let ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            let ownership = super::NodeOwnership {
                bindings: ledger.node_bindings(),
            };
            let Some(row) = ledger.file.shares.get(&proof.grant_id) else {
                return Err("node_share_denied");
            };
            (
                row.node_id.clone(),
                row.owner_tenant_id.clone(),
                row.grantee_tenant_id.clone(),
                row.revision,
                row.revoked_at.is_some(),
                row.expires_at,
                ownership
                    .owner(&proof.node_id)
                    .map_err(|_| "node_share_denied")?,
            )
        };
        if node_id != proof.node_id
            || owner != proof.owner_tenant_id
            || grantee != proof.grantee_tenant_id
            || revision != proof.revision
            || revoked
        {
            return Err("node_share_denied");
        }
        if expires.is_some_and(|expires| now_ms >= expires) {
            return Err("node_share_expired");
        }
        // The device is still this owner's, exactly: a re-paired or reassigned node
        // drops every grant the previous owner made.
        if node_owner != proof.owner_tenant_id {
            return Err("node_share_denied");
        }
        // The device is still paired. A revoked node is no longer in the registry,
        // so every share on it dies with it even before the cascade lands.
        match self.store.active_node_role(&proof.node_id) {
            Ok(Some(_)) => Ok(()),
            Ok(None) => Err("node_share_denied"),
            Err(_) => Err("node_share_unavailable"),
        }
    }

    /// The identity snapshots of the live row `proof` names, or `None` when that row
    /// is gone, revoked or no longer the revision the proof carries.
    ///
    /// Evaluated under its own lock, so a revocation that lands between
    /// [`Self::share_guard`] and this read still refuses the operation.
    pub(crate) fn share_identity_stamps(
        &self,
        proof: &NodeShareProof,
    ) -> Result<Option<ShareIdentityStamps>, &'static str> {
        let ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
        if ledger.poisoned {
            return Err("node_share_unavailable");
        }
        Ok(ledger
            .file
            .shares
            .get(&proof.grant_id)
            .filter(|row| row.revision == proof.revision && row.revoked_at.is_none())
            .map(|row| (row.owner_identity_stamp, row.grantee_identity_stamp)))
    }

    /// Every grant of one node, newest first, for the owner's `GET`.
    pub(crate) fn share_rows(
        &self,
        node_id: &str,
        owner: Option<&str>,
    ) -> Result<Vec<Value>, &'static str> {
        if !valid_node_id(node_id) {
            return Err("node_share_not_found");
        }
        let ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
        if ledger.poisoned {
            return Err("node_share_unavailable");
        }
        let ownership = super::NodeOwnership {
            bindings: ledger.node_bindings(),
        };
        if ownership
            .owner(node_id)
            .map_err(|_| "node_share_unavailable")?
            != owner.map(str::to_owned)
        {
            return Err("node_share_not_found");
        }
        let mut rows: Vec<(u64, Value)> = ledger
            .file
            .shares
            .iter()
            .filter(|(_, row)| row.node_id == node_id)
            .map(|(grant_id, row)| (row.created_at, grant_json(grant_id, row)))
            .collect();
        rows.sort_by_key(|row| std::cmp::Reverse(row.0));
        Ok(rows.into_iter().map(|(_, row)| row).collect())
    }

    /// This node's audit rows, newest first, bounded for the owner's `GET`.
    ///
    /// Read under the same lock an append takes, so a projection can never see a
    /// half-published trail.
    pub(crate) fn share_audit_rows(&self, node_id: &str) -> Vec<Value> {
        let path = self.share_audit_path();
        let Ok(_serialized) = self.share_audit.lock() else {
            return Vec::new();
        };
        let Some(path) = path else {
            return Vec::new();
        };
        let Ok(entries) = read_audit(&path) else {
            return Vec::new();
        };
        entries
            .iter()
            .rev()
            .filter(|row| row.node_id == node_id)
            .take(MAX_SHARE_AUDIT_VIEW)
            .map(|row| json!(row))
            .collect()
    }

    /// Grant one node's device surface to one tenant.
    ///
    /// Audit first, then the durable publish: an admission this Host cannot record
    /// is never written. The whole read-modify-publish runs inside one ledger guard,
    /// so two concurrent grants can never publish over each other and lose one. An
    /// older live grant of the same node and grantee is revoked in the same publish,
    /// so a duplicate can never be chosen by a later proof.
    ///
    /// A device or a file that already holds its cap of rows grants by dropping its
    /// own oldest dead rows, so a Host that has churned through more grants than the
    /// cap allows still accepts the next one.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn create_share_grant(
        &self,
        node_id: &str,
        owner: Option<&str>,
        grantee: Option<&str>,
        scopes: &[ShareScope],
        expires_at: Option<u64>,
        granted_by: &str,
        now_ms: u64,
        owner_stamp: Option<u64>,
        grantee_stamp: Option<u64>,
    ) -> Result<(String, Value), &'static str> {
        if !valid_node_id(node_id) {
            return Err("node_share_not_found");
        }
        if owner == grantee {
            return Err("node_share_invalid_grantee");
        }
        if scopes.is_empty() || scopes.iter().any(|scope| !ShareScope::ALL.contains(scope)) {
            return Err("node_share_invalid_scopes");
        }
        if expires_at.is_some_and(|expires| expires <= now_ms) {
            return Err("node_share_invalid_expiry");
        }
        self.append_share_audit(audit_row(
            now_ms,
            owner,
            owner,
            node_id,
            "node.share.grant",
            "",
            0,
            "attempt",
        ))?;
        let grant_id = format!("{GRANT_PREFIX}{}", super::random_hex(16));
        let row = ShareGrantRecord {
            node_id: node_id.to_owned(),
            owner_tenant_id: owner.map(str::to_owned),
            grantee_tenant_id: grantee.map(str::to_owned),
            scopes: scope_names(scopes),
            expires_at,
            revoked_at: None,
            revision: 1,
            granted_by: granted_by.to_owned(),
            created_at: now_ms,
            owner_identity_stamp: owner_stamp,
            grantee_identity_stamp: grantee_stamp,
        };
        let json = grant_json(&grant_id, &row);
        let persisted = {
            // One guard for the whole read-modify-publish: the ownership check, the
            // caps, the superseded grant and the new row are decided against the
            // same document that is written.
            let mut ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            let ownership = super::NodeOwnership {
                bindings: ledger.node_bindings(),
            };
            if ownership
                .owner(node_id)
                .map_err(|_| "node_share_unavailable")?
                != owner.map(str::to_owned)
            {
                return Err("node_share_not_found");
            }
            let mut candidate = ledger.file.clone();
            // One live grant per (node, grantee): the earlier proof must not survive
            // as a second candidate.
            for existing in candidate.shares.values_mut() {
                if existing.node_id == node_id
                    && existing.grantee_tenant_id.as_deref() == grantee
                    && existing.active(now_ms)
                {
                    existing.revoked_at = Some(now_ms);
                    existing.revision = existing.revision.saturating_add(1);
                }
            }
            let total = candidate.shares.len();
            let on_node = candidate
                .shares
                .values()
                .filter(|existing| existing.node_id == node_id)
                .count();
            // A document at a cap makes room out of its own dead history - this
            // device's oldest rows first, then the file's - because revoked and
            // expired rows are history and never authority. Below a cap nothing is
            // dropped, and a cap that is all live rows still refuses: the bound is
            // on what this Host wrote, not on how often it has been asked.
            if total >= MAX_SHARES_TOTAL || on_node >= MAX_SHARES_PER_NODE {
                evict_oldest_dead(
                    &mut candidate.shares,
                    now_ms,
                    MAX_SHARES_PER_NODE,
                    Some(node_id),
                );
                evict_oldest_dead(&mut candidate.shares, now_ms, MAX_SHARES_TOTAL, None);
                let total = candidate.shares.len();
                let on_node = candidate
                    .shares
                    .values()
                    .filter(|existing| existing.node_id == node_id)
                    .count();
                if total >= MAX_SHARES_TOTAL || on_node >= MAX_SHARES_PER_NODE {
                    return Err("node_share_limit");
                }
            }
            candidate.shares.insert(grant_id.clone(), row);
            ledger.persist_candidate(candidate)
        };
        if persisted.is_err() {
            let _ = self.append_share_audit(audit_row(
                now_ms,
                owner,
                owner,
                node_id,
                "node.share.grant",
                &grant_id,
                1,
                "failed",
            ));
            return Err("node_share_unavailable");
        }
        if self
            .append_share_audit(audit_row(
                now_ms,
                owner,
                owner,
                node_id,
                "node.share.grant",
                &grant_id,
                1,
                "grant",
            ))
            .is_err()
        {
            // A consent this Host cannot record is withdrawn before the caller is
            // told it succeeded.
            let _ = self.revoke_share_grant(node_id, owner, &grant_id, now_ms, owner);
            return Err("node_share_audit_unavailable");
        }
        Ok((grant_id, json))
    }

    /// Revoke one grant of one node as its own owner would.
    ///
    /// Idempotent: a retry leaves the row, its revision and the trail alone, which is
    /// what makes the tenant-deletion cascade retryable.
    pub(crate) fn revoke_share_grant(
        &self,
        node_id: &str,
        owner: Option<&str>,
        grant_id: &str,
        now_ms: u64,
        actor: Option<&str>,
    ) -> Result<(Value, bool), &'static str> {
        if !valid_node_id(node_id) || !valid_grant_id(grant_id) {
            return Err("node_share_not_found");
        }
        self.append_share_audit(audit_row(
            now_ms,
            actor,
            owner,
            node_id,
            "node.share.revoke",
            grant_id,
            0,
            "attempt",
        ))?;
        let (row, changed) = {
            let mut ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            let ownership = super::NodeOwnership {
                bindings: ledger.node_bindings(),
            };
            if ownership
                .owner(node_id)
                .map_err(|_| "node_share_unavailable")?
                != owner.map(str::to_owned)
            {
                return Err("node_share_not_found");
            }
            let Some(previous) = ledger.file.shares.get(grant_id).cloned() else {
                return Err("node_share_not_found");
            };
            if previous.node_id != node_id {
                return Err("node_share_not_found");
            }
            if previous.revoked_at.is_some() {
                (previous, false)
            } else {
                let mut candidate = ledger.file.clone();
                let Some(target) = candidate.shares.get_mut(grant_id) else {
                    return Err("node_share_not_found");
                };
                target.revoked_at = Some(now_ms);
                target.revision = target.revision.saturating_add(1);
                let revoked = target.clone();
                ledger.persist_candidate(candidate)?;
                (revoked, true)
            }
        };
        let _ = self.append_share_audit(audit_row(
            now_ms,
            actor,
            row.owner_tenant_id.as_deref(),
            node_id,
            "node.share.revoke",
            grant_id,
            row.revision,
            "revoke",
        ));
        if changed {
            self.note_share_invalidation(node_id);
        }
        Ok((grant_json(grant_id, &row), changed))
    }

    /// Revoke every live grant of one node. Called from the node-revocation path, so
    /// an unpaired device never leaves a grant behind; idempotent, because that path
    /// is retried by the tenant cascade.
    pub(crate) fn revoke_shares_for_node(
        &self,
        node_id: &str,
        now_ms: u64,
        actor: Option<&str>,
    ) -> Result<(usize, Vec<String>), &'static str> {
        self.revoke_shares_where(now_ms, actor, "node.share.unbind", |row| {
            row.node_id == node_id
        })
    }

    /// Revoke every live grant that names `tenant` on either side, and report the
    /// affected devices. The tenant-deletion cascade calls this after the tombstone,
    /// so a deleted identity can never be a device owner or grantee again.
    pub(crate) fn revoke_all_shares_for_tenant(
        &self,
        tenant: Option<&str>,
        now_ms: u64,
        actor: Option<&str>,
    ) -> Result<(usize, Vec<String>), &'static str> {
        if let Some(tenant) = tenant {
            super::member_tenant(tenant).map_err(|_| "node_share_not_found")?;
        }
        self.revoke_shares_where(now_ms, actor, "node.share.cascade", |row| {
            row.owner_tenant_id.as_deref() == tenant || row.grantee_tenant_id.as_deref() == tenant
        })
    }

    fn revoke_shares_where(
        &self,
        now_ms: u64,
        actor: Option<&str>,
        action: &'static str,
        matches: impl Fn(&ShareGrantRecord) -> bool,
    ) -> Result<(usize, Vec<String>), &'static str> {
        let (revoked, affected, audit) = {
            let mut ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            let mut candidate = ledger.file.clone();
            let mut audit = Vec::new();
            let mut affected = Vec::new();
            let mut revoked = 0;
            for (grant_id, row) in candidate.shares.iter_mut() {
                if !matches(row) || row.revoked_at.is_some() {
                    continue;
                }
                row.revoked_at = Some(now_ms);
                row.revision = row.revision.saturating_add(1);
                revoked += 1;
                if !affected.contains(&row.node_id) {
                    affected.push(row.node_id.clone());
                }
                audit.push(audit_row(
                    now_ms,
                    actor,
                    row.owner_tenant_id.as_deref(),
                    &row.node_id,
                    action,
                    grant_id,
                    row.revision,
                    "revoke",
                ));
            }
            if revoked == 0 {
                (0, affected, audit)
            } else {
                ledger.persist_candidate(candidate)?;
                (revoked, affected, audit)
            }
        };
        // The revocation is already durable; a trail this Host cannot extend must
        // never reopen access, so a failed append is simply retried by the next one.
        for row in audit {
            let _ = self.append_share_audit(row);
        }
        for node_id in &affected {
            self.note_share_invalidation(node_id);
        }
        Ok((revoked, affected))
    }

    /// Every live grant past its deadline, revoked durably. The deadline is the only
    /// trigger, so this needs no identity read and stays deterministic in tests.
    pub(crate) fn expire_shares(&self, now_ms: u64) -> Result<(usize, Vec<String>), &'static str> {
        let (revoked, affected, audit) = {
            let mut ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            if !ledger.file.shares.values().any(|row| {
                row.revoked_at.is_none() && row.expires_at.is_some_and(|expires| now_ms >= expires)
            }) {
                // The idle case: no I/O at all, which is what keeps a one-second
                // sweep free on a Host that granted nothing.
                return Ok((0, Vec::new()));
            }
            let mut candidate = ledger.file.clone();
            let mut audit = Vec::new();
            let mut affected = Vec::new();
            let mut revoked = 0;
            for (grant_id, row) in candidate.shares.iter_mut() {
                if row.revoked_at.is_some() || row.expires_at.is_none_or(|expires| now_ms < expires)
                {
                    continue;
                }
                row.revoked_at = Some(now_ms);
                row.revision = row.revision.saturating_add(1);
                revoked += 1;
                if !affected.contains(&row.node_id) {
                    affected.push(row.node_id.clone());
                }
                audit.push(audit_row(
                    now_ms,
                    None,
                    row.owner_tenant_id.as_deref(),
                    &row.node_id,
                    "node.share.expire",
                    grant_id,
                    row.revision,
                    "revoke",
                ));
            }
            ledger.persist_candidate(candidate)?;
            (revoked, affected, audit)
        };
        for row in audit {
            let _ = self.append_share_audit(row);
        }
        for node_id in &affected {
            self.note_share_invalidation(node_id);
        }
        Ok((revoked, affected))
    }

    /// Every grant row, for the liveness sweep's identity comparison.
    pub(super) fn share_rows_snapshot(
        &self,
    ) -> Result<Vec<(String, ShareGrantRecord)>, &'static str> {
        let ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
        if ledger.poisoned {
            return Err("node_share_unavailable");
        }
        Ok(ledger
            .file
            .shares
            .iter()
            .map(|(grant_id, row)| (grant_id.clone(), row.clone()))
            .collect())
    }

    /// Durably revoke one row the gates have already refused, so a dead or changed
    /// identity can never resume the grant it once had. Idempotent.
    pub(crate) fn revoke_dead_share(
        &self,
        grant_id: &str,
        now_ms: u64,
    ) -> Result<(), &'static str> {
        if !valid_grant_id(grant_id) {
            return Err("node_share_not_found");
        }
        let (audit, node_id) = {
            let mut ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            let Some(found) = ledger.file.shares.get(grant_id) else {
                return Ok(());
            };
            if found.revoked_at.is_some() {
                return Ok(());
            }
            let mut candidate = ledger.file.clone();
            let Some(row) = candidate.shares.get_mut(grant_id) else {
                return Ok(());
            };
            row.revoked_at = Some(now_ms);
            row.revision = row.revision.saturating_add(1);
            let node_id = row.node_id.clone();
            let audit = audit_row(
                now_ms,
                None,
                row.owner_tenant_id.as_deref(),
                &row.node_id,
                "node.share.cascade",
                grant_id,
                row.revision,
                "revoke",
            );
            ledger.persist_candidate(candidate)?;
            (audit, node_id)
        };
        let _ = self.append_share_audit(audit);
        // The gate that discovered this death may have no request left to follow, so
        // the device is queued for the sweep's release instead of waiting for one.
        self.note_share_invalidation(&node_id);
        Ok(())
    }

    /// Every node shared with this tenant, in the same row shape the owner's own
    /// `/nodes` list uses, with the owner's private facts emptied.
    ///
    /// `activeRuns`/`recentRuns`, the run counters and every CLI path belong to the
    /// device's owner: a grantee is entitled to a screen and a pointer, never to the
    /// owner's run ids, output or filesystem layout. `revocable` is false because
    /// revoking a node is the owner's act, and `shared` marks the projection.
    pub(crate) async fn shared_nodes_for(
        &self,
        grantee: Option<&str>,
        now_ms: u64,
    ) -> Result<Value, &'static str> {
        let rows: Vec<(String, ShareGrantRecord)> = {
            let ledger = self.tenants().map_err(|_| "node_share_unavailable")?;
            if ledger.poisoned {
                return Err("node_share_unavailable");
            }
            ledger
                .file
                .shares
                .iter()
                .filter(|(_, row)| {
                    row.grantee_tenant_id.as_deref() == grantee && row.active(now_ms)
                })
                .map(|(grant_id, row)| (grant_id.clone(), row.clone()))
                .collect()
        };
        if rows.is_empty() {
            return Ok(json!({"nodes": []}));
        }
        let views = self.node_views().await?;
        let mut nodes = Vec::new();
        for (grant_id, row) in rows {
            let Some((_, view)) = views.iter().find(|(node_id, _)| node_id == &row.node_id) else {
                // The device is no longer in the registry; the sweep and the node
                // revocation cascade retire the grant itself.
                continue;
            };
            let mut projected = view.clone();
            projected["activeRuns"] = json!([]);
            projected["recentRuns"] = json!([]);
            projected["activeRunCount"] = json!(0);
            projected["revocable"] = json!(false);
            if let Some(clis) = projected.get_mut("clis").and_then(Value::as_array_mut) {
                for cli in clis {
                    if let Some(object) = cli.as_object_mut() {
                        // The adapter and its availability are useful to a grantee;
                        // the owner's executable path is not.
                        object.insert("path".to_owned(), Value::Null);
                    }
                }
            }
            projected["shared"] = json!(true);
            projected["ownerTenantId"] = json!(wire_tenant(row.owner_tenant_id.as_deref()));
            projected["grantId"] = json!(grant_id);
            projected["scopes"] = json!(row.scopes);
            projected["expiresAt"] = json!(row.expires_at);
            projected["revision"] = json!(row.revision);
            nodes.push(projected);
        }
        Ok(json!({ "nodes": nodes }))
    }
}

// ---------------------------------------------------------------------------
// The worker-facing gates
// ---------------------------------------------------------------------------

/// The identity-agnostic verdict plus the two identity snapshots: the whole of one
/// decision, with no audit and no provider call.
fn decide(
    state: &WebState,
    proof: &NodeShareProof,
    scope: ShareScope,
    now_ms: u64,
) -> Result<(), &'static str> {
    state.nodes.share_guard(proof, scope, now_ms)?;
    let Some((owner_stamp, grantee_stamp)) = state.nodes.share_identity_stamps(proof)? else {
        return Err("node_share_denied");
    };
    if side_died(state, proof.owner_tenant_id.as_deref(), owner_stamp) {
        let _ = state.nodes.revoke_dead_share(&proof.grant_id, now_ms);
        return Err("node_share_identity_changed");
    }
    if side_died(state, proof.grantee_tenant_id.as_deref(), grantee_stamp) {
        let _ = state.nodes.revoke_dead_share(&proof.grant_id, now_ms);
        return Err("node_share_identity_changed");
    }
    Ok(())
}

/// The pure decision: the grant row, the node's current owner, the node's pairing
/// state and both identities, all re-read on this call.
///
/// No audit row is written here - a transport that re-checks per frame must not
/// multiply writes. A deadline or a dead/changed identity **is** made durable
/// (revoked with a revision bump), so the grant cannot come back and the next
/// `Hub::share_proof` finds nothing to mint.
///
/// Synchronous, so a transport may run it inside the device's own input gate: it
/// never takes that gate, never awaits and never calls back into the transport.
///
/// Ownership is *not* widened by this gate: `assert_node_owned_by_tenant`, the run
/// and output gates, the workspace gates and the shim binding are untouched.
pub(crate) fn check(
    state: &WebState,
    proof: &NodeShareProof,
    scope: ShareScope,
) -> Result<(), &'static str> {
    decide(state, proof, scope, now_ms())
}

/// The admission gate for one API operation or one agent tool call: [`check`] plus
/// one durable `allow`/`deny` audit row named by the caller.
///
/// The row is written **before** the caller reaches the device or the agent bridge,
/// so a grantee can never act unrecorded, and a failed append refuses the call.
pub(crate) fn admit(
    state: &WebState,
    proof: &NodeShareProof,
    scope: ShareScope,
    action: &'static str,
) -> Result<(), &'static str> {
    let now = now_ms();
    let verdict = decide(state, proof, scope, now);
    let row = audit_row(
        now,
        proof.grantee_tenant_id.as_deref(),
        proof.owner_tenant_id.as_deref(),
        &proof.node_id,
        action,
        &proof.grant_id,
        proof.revision,
        if verdict.is_ok() { "allow" } else { "deny" },
    );
    match state.nodes.append_share_audit(row) {
        Ok(()) => verdict,
        // A refusal stays a refusal even when the trail is unwritable; an allow
        // never survives an unrecordable row.
        Err(_) if verdict.is_err() => verdict,
        Err(_) => Err("node_share_audit_unavailable"),
    }
}

/// Record how an admitted operation ended, when its transport can report it.
///
/// The stored result set is closed: anything other than `"ok"` is written as
/// `"failed"`, so a caller can never put free text into the trail. A failed append
/// never reverses work that already reached the device; it is surfaced so the
/// caller can decide what to tell the user.
pub(crate) fn complete(
    state: &WebState,
    proof: &NodeShareProof,
    action: &'static str,
    result: &str,
) -> Result<(), &'static str> {
    let row = audit_row(
        now_ms(),
        proof.grantee_tenant_id.as_deref(),
        proof.owner_tenant_id.as_deref(),
        &proof.node_id,
        action,
        &proof.grant_id,
        proof.revision,
        if result == "ok" { "ok" } else { "failed" },
    );
    state.nodes.append_share_audit(row)
}

// ---------------------------------------------------------------------------
// Runtime release
// ---------------------------------------------------------------------------

/// Close every authority one node's device may still be holding, through the
/// transports that own it.
///
/// Both calls are the runtime contract this module was coordinated against:
/// `crate::computer::invalidate_node_authorizations` releases the device's views,
/// control leases and queued input, and `computer_agent::invalidate_for_node`
/// retires the agent grants minted for the same node. A cached handle is *not*
/// retired here: dropping the cache releases nothing.
///
/// Returns `true` only when both transports confirmed. A failure re-queues the node
/// on the release queue, so the next sweep retries it instead of leaving the lease
/// to its own deadline; and it never reopens access, because the grant rows are
/// already revoked with a bumped revision.
///
/// Never call this from a gate: it is async and a gate may already hold the device's
/// input lock. Every caller runs it after the ledger lock is released.
pub(crate) async fn invalidate_node_authorizations(state: &WebState, node_id: &str) -> bool {
    let mut released = true;
    if let Err(code) = crate::computer::invalidate_node_authorizations(state, node_id).await {
        eprintln!("loom-web: node share release unconfirmed for {node_id}: {code}");
        released = false;
    }
    if let Err(code) = crate::computer_agent::invalidate_for_node(state, node_id).await {
        eprintln!("loom-web: node share agent grants unconfirmed for {node_id}: {code}");
        released = false;
    }
    if !released {
        state.nodes.note_share_invalidation(node_id);
    }
    released
}

/// The one-second liveness sweep: revoke every grant whose deadline passed or whose
/// owner/grantee identity died (deleted, disabled, or changed since the consent),
/// then release every device on the release queue.
///
/// The queue is what closes both windows a request-driven check cannot: an identity
/// that is disabled and re-enabled between two requests still moved its `updatedAt`,
/// and a gate that already revoked a row leaves no request behind to release its
/// lease. An idle Host with nothing queued does no I/O at all.
pub(crate) async fn sweep_dead_shares(state: &WebState) {
    let now = now_ms();
    // Deadline transitions queue their own devices on the release queue.
    let _ = state.nodes.expire_shares(now);
    if let Ok(rows) = state.nodes.share_rows_snapshot() {
        for (grant_id, row) in rows {
            if !row.active(now) {
                continue;
            }
            let died = side_died(
                state,
                row.owner_tenant_id.as_deref(),
                row.owner_identity_stamp,
            ) || side_died(
                state,
                row.grantee_tenant_id.as_deref(),
                row.grantee_identity_stamp,
            );
            if died {
                // A durable revoke queues the device itself; a failure keeps the
                // grant live, and the next tick tries again.
                let _ = state.nodes.revoke_dead_share(&grant_id, now);
            }
        }
    }
    // Drain unconditionally: the queue is the only record of a device that a gate
    // revoked while no request was left to release it. Historical revocations are
    // never revisited, so an owner's own device is never fenced once per second.
    for node_id in state.nodes.take_share_invalidations() {
        invalidate_node_authorizations(state, &node_id).await;
    }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

fn share_failure(code: &'static str) -> Response {
    let status = match code {
        "node_share_not_found" => StatusCode::NOT_FOUND,
        "node_share_invalid_grantee"
        | "node_share_invalid_scopes"
        | "node_share_invalid_expiry"
        | "node_share_invalid_request" => StatusCode::BAD_REQUEST,
        "node_share_limit" => StatusCode::CONFLICT,
        "node_share_denied" | "node_share_expired" | "node_share_identity_changed" => {
            StatusCode::FORBIDDEN
        }
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    error(status, code)
}

/// The owner gate's answer for a share route: another tenant's node, and every id
/// this Host never paired, is the same 404. The deployment Owner is not exempt -
/// this compares against the node's recorded owner tenant only.
fn owner_denial(code: &'static str) -> &'static str {
    match code {
        "node_tenant_unavailable" | "node_store_unavailable" => code,
        _ => "node_share_not_found",
    }
}

/// `POST /api/v1/nodes/{node_id}/shares`: grant one closed scope set of one node.
pub(crate) async fn create_grant(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(node_id): Path<String>,
    body: Result<Json<CreateShareBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(body)) = body else {
        return share_failure("node_share_invalid_request");
    };
    let owner = tenant_scope(&session).map(str::to_owned);
    if let Err(code) = state
        .nodes
        .assert_node_owned_by_tenant(owner.as_deref(), &node_id)
        .await
    {
        return share_failure(owner_denial(code));
    }
    let grantee = match tenant_from_wire(&body.grantee_tenant_id) {
        Ok(grantee) => grantee,
        Err(code) => return share_failure(code),
    };
    if grantee == owner {
        return share_failure("node_share_invalid_grantee");
    }
    // A deleted or disabled identity is never granted a device.
    if !identity_active(&state, grantee.as_deref()) {
        return share_failure("node_share_invalid_grantee");
    }
    let scopes = match normalize_scopes(&body.scopes) {
        Ok(scopes) => scopes,
        Err(code) => return share_failure(code),
    };
    let now = now_ms();
    if body.expires_at.is_some_and(|expires_at| expires_at <= now) {
        return share_failure("node_share_invalid_expiry");
    }
    let created = state.nodes.create_share_grant(
        &node_id,
        owner.as_deref(),
        grantee.as_deref(),
        &scopes,
        body.expires_at,
        &session.cloud_user_id,
        now,
        identity_stamp(&state, owner.as_deref()),
        identity_stamp(&state, grantee.as_deref()),
    );
    let (_, grant) = match created {
        Ok(created) => created,
        Err(code) => return share_failure(code),
    };
    // An earlier grant of the same device to the same tenant was revoked by the
    // same publish, so every proof minted from it is stale. Releasing the device
    // closes whatever that grant's session was still holding.
    invalidate_node_authorizations(&state, &node_id).await;
    Json(grant).into_response()
}

/// `GET /api/v1/nodes/{node_id}/shares`: this node's grants and its own audit rows.
pub(crate) async fn list_grants(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path(node_id): Path<String>,
) -> Response {
    let owner = tenant_scope(&session).map(str::to_owned);
    if let Err(code) = state
        .nodes
        .assert_node_owned_by_tenant(owner.as_deref(), &node_id)
        .await
    {
        return share_failure(owner_denial(code));
    }
    let shares = match state.nodes.share_rows(&node_id, owner.as_deref()) {
        Ok(shares) => shares,
        Err(code) => return share_failure(code),
    };
    let audit = state.nodes.share_audit_rows(&node_id);
    Json(json!({ "shares": shares, "audit": audit })).into_response()
}

/// `POST /api/v1/nodes/{node_id}/shares/{grant_id}/revoke`: revoke one grant. The
/// node's owner only; the deployment Owner is not exempt for another tenant's node.
pub(crate) async fn revoke_grant(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Path((node_id, grant_id)): Path<(String, String)>,
) -> Response {
    let owner = tenant_scope(&session).map(str::to_owned);
    if let Err(code) = state
        .nodes
        .assert_node_owned_by_tenant(owner.as_deref(), &node_id)
        .await
    {
        return share_failure(owner_denial(code));
    }
    let now = now_ms();
    let revoked = state.nodes.revoke_share_grant(
        &node_id,
        owner.as_deref(),
        &grant_id,
        now,
        owner.as_deref(),
    );
    let (grant, _) = match revoked {
        Ok(revoked) => revoked,
        Err(code) => return share_failure(code),
    };
    invalidate_node_authorizations(&state, &node_id).await;
    Json(grant).into_response()
}

/// `GET /api/v1/computer/shared-nodes`: every device shared with this Session's
/// tenant. A member sees only its own grants; the Owner tenant sees the devices
/// members shared with it.
pub(crate) async fn shared_nodes(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
) -> Response {
    match state
        .nodes
        .shared_nodes_for(tenant_scope(&session), now_ms())
        .await
    {
        Ok(body) => Json(body).into_response(),
        Err(code) => share_failure(code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minted() -> String {
        format!("{GRANT_PREFIX}{}", "a".repeat(GRANT_BODY_HEX))
    }

    fn share_document(grant_id: &str, row: Value) -> Value {
        let mut shares = serde_json::Map::new();
        shares.insert(grant_id.to_owned(), row);
        json!({"version": 2, "nodes": {}, "shares": Value::Object(shares)})
    }

    fn good_row() -> Value {
        json!({
            "nodeId": "node_a",
            "ownerTenantId": "member_a",
            "granteeTenantId": "member_b",
            "scopes": ["computer.view"],
            "expiresAt": null,
            "revokedAt": null,
            "revision": 1,
            "grantedBy": "member_a",
            "createdAt": 1,
            "ownerIdentityStamp": 7,
            "granteeIdentityStamp": 9,
        })
    }

    #[test]
    fn scopes_are_a_closed_non_implying_set() {
        // Exactly three wire names, parsed exactly.
        for scope in ShareScope::ALL {
            assert_eq!(ShareScope::parse(scope.as_str()), Some(scope));
        }
        for raw in [
            "",
            "view",
            "computer.View",
            "computer.view ",
            "computer.control.view",
            "agent-control",
            "agent_control",
            "computer.AgentControl",
            "exec",
            "output",
            "pty",
            "shim",
        ] {
            assert_eq!(ShareScope::parse(raw), None, "{raw} is not a scope");
        }
        // One proof never stands in for another scope.
        let proof = NodeShareProof {
            grant_id: minted(),
            revision: 1,
            node_id: "node_a".into(),
            owner_tenant_id: Some("member_a".into()),
            grantee_tenant_id: Some("member_b".into()),
            scopes: vec![ShareScope::View],
            expires_at: None,
        };
        assert!(proof.allows(ShareScope::View));
        assert!(!proof.allows(ShareScope::Control));
        assert!(!proof.allows(ShareScope::AgentControl));
        // The wire names are the frozen contract the transports compile against.
        assert_eq!(ShareScope::View.as_str(), "computer.view");
        assert_eq!(ShareScope::Control.as_str(), "computer.control");
        assert_eq!(ShareScope::AgentControl.as_str(), "computer.agent_control");
    }

    #[test]
    fn the_create_body_refuses_unknown_fields_and_empty_scopes() {
        let parsed: CreateShareBody =
            serde_json::from_str(r#"{"granteeTenantId":"member_b","scopes":["computer.view"]}"#)
                .expect("a member grantee with one scope");
        assert_eq!(parsed.grantee_tenant_id, "member_b");
        assert_eq!(parsed.expires_at, None);
        // The Owner is spelled with the same literal the rest of the boundary uses.
        assert_eq!(tenant_from_wire(CLOUD_OWNER_ID), Ok(None));
        assert_eq!(
            tenant_from_wire("member_b"),
            Ok(Some("member_b".to_string()))
        );
        for raw in ["", " member_b", "Member_B\n", "OWNER", "owner "] {
            assert!(tenant_from_wire(raw).is_err(), "{raw:?} is not a tenant");
        }
        assert!(normalize_scopes(&[]).is_err(), "empty scopes are refused");
        assert!(normalize_scopes(&["exec".to_string()]).is_err());
        assert!(
            normalize_scopes(&["computer.view".to_string(), "computer.view".to_string()]).is_ok()
        );
        assert!(
            normalize_scopes(&[
                "computer.view".to_string(),
                "computer.view".to_string(),
                "computer.control".to_string(),
                "computer.agent_control".to_string(),
            ])
            .is_err(),
            "a body cannot smuggle duplicates past the closed-set cap"
        );
        assert!(
            serde_json::from_str::<CreateShareBody>(
                r#"{"granteeTenantId":"member_b","scopes":["computer.view"],"grantId":"x"}"#
            )
            .is_err(),
            "a client can never name its own grant id"
        );
        assert!(
            serde_json::from_str::<CreateShareBody>(
                r#"{"granteeTenantId":"member_b","scopes":["computer.view"],"ownerTenantId":"member_a"}"#
            )
            .is_err(),
            "a client can never name the owner"
        );
    }

    #[test]
    fn audit_rows_carry_exactly_the_contracted_fields() {
        let row = audit_row(
            1_700_000_000_000,
            Some("member_b"),
            None,
            "node_a",
            "computer.view.frame",
            &minted(),
            3,
            "allow",
        );
        let value = serde_json::to_value(&row).expect("audit row");
        let mut keys: Vec<&str> = value
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        let mut expected = AUDIT_FIELDS.to_vec();
        expected.sort_unstable();
        assert_eq!(keys, expected);
        assert_eq!(value["actorTenantId"], json!("member_b"));
        // `None` is the Owner tenant, spelled the one way this boundary spells it.
        assert_eq!(value["deviceOwnerTenantId"], json!(CLOUD_OWNER_ID));
        assert_eq!(value["nodeId"], json!("node_a"));
        assert_eq!(value["result"], json!("allow"));
        assert_eq!(value["revision"], json!(3));
        // Control characters never reach the trail.
        let bounded = audit_row(0, None, None, "node_a", "bad\nname", "g", 1, "deny");
        assert_eq!(bounded.action, "badname");
    }

    #[test]
    fn grant_ids_are_minted_in_one_shape_only() {
        assert!(valid_grant_id(&minted()));
        for raw in [
            "",
            "share_",
            "share_0123456789ABCDEF0123456789ABCDEF",
            "share_0123456789abcdef0123456789abcde",
            "share_0123456789abcdef0123456789abcdef0",
            "shr_0123456789abcdef0123456789abcdef",
            "share_0123456789abcdef0123456789abcdeg",
        ] {
            assert!(!valid_grant_id(raw), "{raw:?} must not be a grant id");
        }
    }

    #[test]
    fn a_ledger_row_must_be_complete_and_closed() {
        let grant_id = minted();
        let records =
            read_ledger_shares(&share_document(&grant_id, good_row())).expect("a complete row");
        assert_eq!(records.len(), 1);
        assert_eq!(records[&grant_id].revision, 1);
        assert_eq!(records[&grant_id].owner_identity_stamp, Some(7));
        // Every one of these would have been read as authority by a lenient reader.
        let mut unknown_scope = good_row();
        unknown_scope["scopes"] = json!(["exec"]);
        let mut duplicated = good_row();
        duplicated["scopes"] = json!(["computer.view", "computer.view"]);
        let mut empty_scopes = good_row();
        empty_scopes["scopes"] = json!([]);
        let mut self_share = good_row();
        self_share["granteeTenantId"] = json!("member_a");
        let mut owner_self = good_row();
        owner_self["ownerTenantId"] = Value::Null;
        owner_self["granteeTenantId"] = Value::Null;
        let mut zero_revision = good_row();
        zero_revision["revision"] = json!(0);
        let mut no_granter = good_row();
        no_granter["grantedBy"] = json!("");
        let mut extra = good_row();
        extra["extra"] = json!(1);
        let mut missing = good_row();
        missing.as_object_mut().expect("object").remove("createdAt");
        let mut bad_stamp = good_row();
        bad_stamp["granteeIdentityStamp"] = json!("soon");
        let mut bad_tenant = good_row();
        bad_tenant["granteeTenantId"] = json!(" member_b");
        for broken in [
            json!({"nodeId": "node_a"}),
            unknown_scope,
            duplicated,
            empty_scopes,
            self_share,
            owner_self,
            zero_revision,
            no_granter,
            extra,
            missing,
            bad_stamp,
            bad_tenant,
        ] {
            assert!(
                read_ledger_shares(&share_document(&grant_id, broken.clone())).is_err(),
                "{broken}"
            );
        }
        // A document that never granted anything carries no map at all.
        assert!(
            read_ledger_shares(&json!({"version": 2, "nodes": {}}))
                .expect("no shares")
                .is_empty()
        );
        // A grant id that is not this Host's shape is refused before the row is read.
        assert!(read_ledger_shares(&share_document("share_short", good_row())).is_err());
    }

    #[test]
    fn a_grant_row_never_exposes_its_identity_snapshots() {
        let record = ShareGrantRecord {
            node_id: "node_a".into(),
            owner_tenant_id: Some("member_a".into()),
            grantee_tenant_id: None,
            scopes: vec!["computer.agent_control".into()],
            expires_at: None,
            revoked_at: None,
            revision: 4,
            granted_by: "member_a".into(),
            created_at: 11,
            owner_identity_stamp: Some(7),
            grantee_identity_stamp: Some(9),
        };
        let value = grant_json(&minted(), &record);
        let object = value.as_object().expect("object");
        assert_eq!(object.len(), 10, "the wire row is the contract, no extras");
        assert_eq!(value["ownerTenantId"], json!("member_a"));
        // `None` is the Owner tenant on the wire, and the literal the body uses.
        assert_eq!(value["granteeTenantId"], json!(CLOUD_OWNER_ID));
        assert_eq!(value["revision"], json!(4));
        assert!(!value.to_string().contains("IdentityStamp"));
        assert!(!value.to_string().contains("\"9\""));
    }
}

#[cfg(test)]
mod a6_f44 {
    use super::*;
    #[test]
    fn generated_contract() {
        for mask in 0u8..8 {
            let all = ShareScope::ALL;
            let proof = NodeShareProof {
                grant_id: "fixture".into(),
                revision: 1,
                node_id: "fixture".into(),
                owner_tenant_id: None,
                grantee_tenant_id: None,
                scopes: all
                    .iter()
                    .enumerate()
                    .filter_map(|(i, s)| ((mask >> i) & 1 == 1).then_some(*s))
                    .collect(),
                expires_at: None,
            };
            for (i, s) in all.into_iter().enumerate() {
                assert_eq!(
                    proof.allows(s),
                    mask & (1 << i) != 0,
                    "mask={mask} index={i}"
                );
            }
        }
    }
}
