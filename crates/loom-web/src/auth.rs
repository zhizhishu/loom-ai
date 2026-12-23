use anyhow::{Context, Result, ensure};
#[cfg(any(not(windows), test))]
use loom_core::platform::{atomic_write_private_bytes, open_private_read_file};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::{Semaphore, oneshot, watch};

pub const SESSION_LIFETIME: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub const RENEWAL_WINDOW: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub const LOGIN_TICKET_LIFETIME: Duration = Duration::from_secs(120);
const MAX_SESSIONS: usize = 32;
const EVENT_STREAMS_PER_SESSION: usize = 4;
/// Concurrent login tickets. A ticket is one-time, short-lived and bound to one
/// exact cloud identity, so several can be outstanding at once: the desktop Owner
/// ticket plus one per member login the Web gateway mints after verifying the
/// identity store. Aging is explicit (expired rows first, then the oldest), so a
/// burst of logins can never lock the boundary out.
const MAX_LOGIN_TICKETS: usize = 32;
/// Login-device registry bound for the private v2 document. Aging is explicit:
/// revoked rows are eviction candidates before live-capable rows, so repeated
/// revocation cannot permanently consume every login slot.
const MAX_DEVICES: usize = 16;
const DEVICE_LABEL_MAX: usize = 60;
const DEFAULT_DEVICE_LABEL: &str = "Web 设备";
const LOGIN_ATTEMPTS: usize = 12;
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const STORE_FILE: &str = "web-auth.json";
/// Additional fixed member identities for boundary multi-user simulation are
/// read from this environment variable as `userId=token,userId=token`. The token
/// text only bounds and de-duplicates the configured rows: a configured Token is
/// no longer a login credential, and only the roster projection survives.
pub const CLOUD_USERS_ENV: &str = "LOOM_CLOUD_USERS";
/// The administrator Token is always the fixed Owner identity of this boundary.
pub const CLOUD_OWNER_ID: &str = "owner";
const CLOUD_USER_ID_LIMIT: usize = 64;
/// Durable Owner-created member accounts: live rows plus the tombstones that
/// reserve deleted ids. A deleted id is reserved permanently, so this bounds the
/// total lifetime slot count rather than a churning live count: recycling an
/// identity that a persisted camp membership or agent ownership still references
/// would silently hand one former member's resources to the next account.
/// Hitting the bound is an explicit `Capacity` refusal, never silent reuse.
pub const MAX_CLOUD_MEMBERS: usize = 64;

type Registry = HashMap<[u8; 32], Arc<Session>>;
// Credentials deliberately have no Debug implementation. Host owns the private
// document under its admitted data-dir lease; no raw Bearer or editor proof is stored.
pub struct Sessions {
    state: Mutex<SessionState>,
    path: Option<PathBuf>,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
}
struct SessionState {
    enabled: bool,
    administrator: [u8; 32],
    administrator_plaintext: String,
    sessions: Registry,
    /// Login devices introduced by the v2 document; v1 stores load this empty.
    devices: Vec<StoredDevice>,
    attempts: VecDeque<Instant>,
    generation: u64,
    /// Outstanding one-time login tickets, each bound to the exact identity it may
    /// issue. Memory-only: a restart, `rotate`, `close` or `suspend` drops them.
    tickets: Vec<LoginTicket>,
    /// Configuration members plus the durable (Owner-created) member table.
    cloud_users: CloudUsers,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredAuth {
    version: u32,
    administrator_token: String,
    sessions: Vec<StoredSession>,
    /// Present in v2 and omitted by v1 documents.
    #[serde(default)]
    devices: Vec<StoredDevice>,
    /// Owner-created member accounts. Omitted by every document written before
    /// dynamic accounts existed; those reopen with no durable member at all.
    #[serde(default)]
    members: Vec<StoredMember>,
    /// Tombstones of deleted members. The id stays reserved across restarts.
    #[serde(default)]
    reserved_members: Vec<ReservedMember>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredSession {
    digest: [u8; 32],
    client_id: String,
    expires_at: u64,
    #[serde(default)]
    last_used_at: u64,
    /// Cloud identity of the credential. Stores written before multi-user
    /// simulation carry no field and reopen as the Owner.
    #[serde(default = "default_cloud_user_id")]
    cloud_user_id: String,
    /// Empty only for credentials written before device binding existed.
    #[serde(default)]
    device_id: String,
}
/// One persisted login device. Revocation is credential-level: the row stays
/// visible with `revokedAt` set and its Sessions are removed in the same write.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredDevice {
    id: String,
    label: String,
    cloud_user_id: String,
    paired_at: u64,
    #[serde(default)]
    last_used_at: u64,
    #[serde(default)]
    revoked_at: Option<u64>,
}
/// One persisted Owner-created member account. The row keeps its historical
/// shape - one unique 32-byte digest per member - but that digest no longer
/// authenticates anything: the value hashed into it is discarded at creation, so
/// no credential exists that could ever match it. A copied document therefore
/// yields no usable member credential.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredMember {
    id: String,
    display_name: String,
    /// Opaque, unique 32-byte value kept only for the historical row shape and its
    /// uniqueness invariant. Reading it authenticates nothing.
    digest: [u8; 32],
    created_at: u64,
}
impl StoredMember {
    fn project(&self) -> CloudUser {
        CloudUser {
            id: self.id.clone(),
            display_name: self.display_name.clone(),
            role: CloudRole::Member,
        }
    }
}
/// Tombstone of one deleted member. Dropping the digest makes the old Token
/// unusable; keeping the id reserved keeps a later account from inheriting the
/// deleted identity's camp memberships, agent ownership and device rows.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReservedMember {
    id: String,
    revoked_at: u64,
}
/// Durable member state, committed by exactly one private-document write.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct MemberTable {
    members: Vec<StoredMember>,
    reserved: Vec<ReservedMember>,
}
impl MemberTable {
    fn slots(&self) -> usize {
        self.members.len() + self.reserved.len()
    }
    fn is_reserved(&self, id: &str) -> bool {
        self.reserved.iter().any(|member| member.id == id)
    }
    /// The tombstone time of a deleted member, if the id is reserved. It is the
    /// stable answer for every retry: the deletion happened once, at that time.
    fn reserved_revoked_at(&self, id: &str) -> Option<u64> {
        self.reserved
            .iter()
            .find(|member| member.id == id)
            .map(|member| member.revoked_at)
    }
    fn live(&self, id: &str) -> Option<&StoredMember> {
        self.members.iter().find(|member| member.id == id)
    }
}
/// Exact v1 shape used only by the explicit downgrade path. `deny_unknown_fields`
/// keeps the rollback document free of v2-only `devices`/`deviceId` keys.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredAuthV1 {
    version: u32,
    administrator_token: String,
    sessions: Vec<StoredSessionV1>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredSessionV1 {
    digest: [u8; 32],
    client_id: String,
    expires_at: u64,
    #[serde(default)]
    last_used_at: u64,
    #[serde(default = "default_cloud_user_id")]
    cloud_user_id: String,
}

fn default_cloud_user_id() -> String {
    CLOUD_OWNER_ID.to_owned()
}

/// Trimmed device label rule adapted from Mikka `device-name.ts:1-8`
/// (`DEVICE_NAME_MAX=60`): semantic port only, no upstream source copied.
fn normalize_device_label(label: &str) -> Option<String> {
    let label = label.trim();
    if label.is_empty() || label.chars().count() > DEVICE_LABEL_MAX {
        return None;
    }
    Some(label.to_owned())
}

/// Optional, untrusted device identity supplied by one login. The registry
/// replaces malformed ids/labels and never adopts another identity's device.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeviceClaim {
    pub id: Option<String>,
    pub label: Option<String>,
}

/// Read-only login-device projection. `online` is derived from live Sessions
/// and is never persisted; `lastUsedAt` includes live Session activity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginDevice {
    pub id: String,
    pub label: String,
    pub cloud_user_id: String,
    pub paired_at: u64,
    pub last_used_at: u64,
    pub revoked_at: Option<u64>,
    pub online: bool,
}

/// Response payload for one device revocation, shaped like the node revoke
/// receipt (`deviceId`/`revokedAt`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokedDevice {
    pub device_id: String,
    pub revoked_at: u64,
}

/// Device-aware login failure. Existing paths keep `LoginFailure` unchanged;
/// the HTTP boundary maps `Revoked` to `device_revoked` and the rest as before.
#[derive(Debug)]
pub enum DeviceLoginFailure {
    Login(LoginFailure),
    Revoked,
}
impl DeviceLoginFailure {
    fn into_login(self) -> LoginFailure {
        match self {
            Self::Login(failure) => failure,
            // Only a caller-supplied device id can be revoked; the legacy
            // wrappers always allocate a fresh non-revoked row.
            Self::Revoked => LoginFailure::Unauthorized,
        }
    }
}

/// Unknown and forbidden devices are deliberately indistinguishable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceRevokeFailure {
    NotFound,
    Storage(AuthStoreFailure),
}
struct LoginTicket {
    digest: [u8; 32],
    expires_at: Instant,
    /// The exact identity this ticket may issue. Stored verbatim and compared
    /// verbatim, never normalized or re-derived: a member ticket can only ever
    /// produce a member Session, and only an explicit `owner` ticket can produce
    /// an Owner Session.
    cloud_user_id: String,
}
/// Opaque, single-use admission to one identity. The identity is carried so the
/// HTTP boundary can re-check the identity store before redemption, and so the
/// redeemed ticket itself decides which Session identity is created.
pub struct TicketGrant {
    generation: u64,
    digest: [u8; 32],
    cloud_user_id: String,
}
impl TicketGrant {
    /// Read-only identity of this grant: what the HTTP boundary re-checks against
    /// the identity store, and what redemption binds. It cannot be retargeted.
    pub fn user_id(&self) -> &str {
        &self.cloud_user_id
    }
}
/// Role of a fixed cloud identity on this Web boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CloudRole {
    Owner,
    Member,
}

/// Read-only projection of one cloud identity. Tokens never appear here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudUser {
    pub id: String,
    pub display_name: String,
    pub role: CloudRole,
}

/// One successfully created Owner-created member account. Creation no longer
/// hands out a credential: `token` is always empty. Member login is owned by the
/// Web gateway's identity store (verified in real time) plus a per-user login
/// ticket, so an Owner-issued 64-hex member Token would only be a second, weaker
/// door. No password is accepted or invented anywhere in this path.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedCloudMember {
    pub user: CloudUser,
    /// Always empty. Kept so the route response shape stays additive while the
    /// Host-side issuance route is decommissioned; never a usable credential.
    pub token: String,
    pub created_at: u64,
}
impl std::fmt::Debug for CreatedCloudMember {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // A live credential never reaches a log line, an error chain or a panic
        // message; only the identity and the timestamp are printable.
        f.debug_struct("CreatedCloudMember")
            .field("user", &self.user)
            .field("token", &"<redacted>")
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// Receipt of one Owner-authorized member deletion. The two counters report what
/// the same durable write invalidated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedCloudMember {
    pub user_id: String,
    pub revoked_at: u64,
    pub sessions_removed: usize,
    pub devices_revoked: usize,
}

/// Owner-authorized member management failure. `Forbidden` is decided before any
/// lookup, so a non-Owner caller cannot learn whether an id exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudMemberFailure {
    /// The actor is not a live Owner Session.
    Forbidden,
    /// The id or the display name is malformed.
    Invalid,
    /// The id belongs to the fixed Owner or to a `LOOM_CLOUD_USERS` member.
    Fixed,
    /// A live durable member already owns the id.
    Duplicate,
    /// The id belongs to a deleted member; its reservation forbids reuse.
    Reserved,
    /// No live durable member owns the id.
    NotFound,
    /// Every member slot, live plus reserved, is taken.
    Capacity,
    Storage(AuthStoreFailure),
}
impl CloudMemberFailure {
    /// Stable machine code for the HTTP boundary; never carries a credential.
    pub fn code(self) -> &'static str {
        match self {
            Self::Forbidden => "cloud_member_forbidden",
            Self::Invalid => "invalid_cloud_member",
            Self::Fixed => "fixed_cloud_identity",
            Self::Duplicate => "cloud_member_exists",
            Self::Reserved => "cloud_member_id_reserved",
            Self::NotFound => "resource_not_found",
            Self::Capacity => "cloud_member_capacity",
            Self::Storage(failure) => failure.code(),
        }
    }
}
impl std::fmt::Display for CloudMemberFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Forbidden => f.write_str("只有 Owner 可以管理云成员账号。"),
            Self::Invalid => f.write_str("云成员标识或显示名称不合法。"),
            Self::Fixed => f.write_str("该身份由配置或 Host 固定，无法在运行时创建或删除。"),
            Self::Duplicate => f.write_str("该云成员标识已存在。"),
            Self::Reserved => f.write_str("该云成员标识属于已删除账号，不能再次使用。"),
            Self::NotFound => f.write_str("找不到该云成员账号。"),
            Self::Capacity => f.write_str("云成员账号数量已达上限。"),
            Self::Storage(failure) => f.write_str(failure.message()),
        }
    }
}
impl std::error::Error for CloudMemberFailure {}

/// One identity id: bounded, lowercase ASCII letters, digits, `-` and `_` only.
///
/// `_` is admitted because the identity store mints internal ids such as
/// `usr_0000000000000001`, and that store reuses this check for its own rows
/// (`identity_store.rs`), so the shape rule must never refuse an id the store
/// considers legal. Owner-ness is never derived from this check: it is exact
/// equality with [`CLOUD_OWNER_ID`] on a string that no normalization, trimming
/// or prefix stripping can rewrite, so accepting `_` cannot turn a member id into
/// the Owner (`usr_owner` is a member, `owner` is the Owner).
pub(crate) fn valid_cloud_user_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= CLOUD_USER_ID_LIMIT
        && id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_'
        })
}

/// Cloud identities for boundary multi-user simulation: the Host Token is the
/// Owner, `LOOM_CLOUD_USERS` entries (`userId=token,userId=token`) are configured
/// member rows, and the durable table holds the Owner-created members that
/// survive a restart. Malformed or reserved configuration entries are skipped, so
/// a broken specification fails closed instead of admitting strangers.
///
/// This table is a *roster*: it names identities and supplies display names. It
/// resolves no Token. A configured or durable member row is never a login
/// credential, whatever its digest; member login enters through the identity
/// store at the Web gateway and a per-user login ticket.
#[derive(Debug, Default, Clone)]
pub struct CloudUsers {
    members: Vec<CloudUser>,
    /// Owner-created members persisted with the private auth document.
    durable: MemberTable,
}

impl CloudUsers {
    /// The fixed Owner identity behind the administrator Token.
    pub fn owner() -> CloudUser {
        CloudUser {
            id: CLOUD_OWNER_ID.to_owned(),
            display_name: CLOUD_OWNER_ID.to_owned(),
            role: CloudRole::Owner,
        }
    }
    /// Pure parser, so tests and embedders never depend on the process
    /// environment.
    pub fn parse(spec: &str) -> Self {
        let mut users = Self::default();
        let mut identifiers = std::collections::HashSet::new();
        let mut digests = std::collections::HashSet::new();
        for entry in spec.split(',') {
            let Some((identifier, token)) = entry.split_once('=') else {
                continue;
            };
            let identifier = identifier.trim();
            let token = token.trim();
            if !valid_cloud_user_id(identifier)
                || identifier == CLOUD_OWNER_ID
                || !valid_token(token)
                || !identifiers.insert(identifier.to_owned())
            {
                continue;
            }
            if !digests.insert(digest(b"loom-cloud-user-v1\0", token)) {
                continue;
            }
            users.members.push(CloudUser {
                id: identifier.to_owned(),
                display_name: identifier.to_owned(),
                role: CloudRole::Member,
            });
        }
        users
    }
    pub fn from_env() -> Self {
        std::env::var(CLOUD_USERS_ENV)
            .map(|spec| Self::parse(&spec))
            .unwrap_or_default()
    }
    fn find(&self, id: &str) -> Option<CloudUser> {
        if let Some(user) = self.members.iter().find(|user| user.id == id) {
            return Some(user.clone());
        }
        self.durable
            .members
            .iter()
            .find(|member| member.id == id)
            .map(StoredMember::project)
    }
    /// Identities the process configuration owns: the Host's fixed Owner and
    /// every `LOOM_CLOUD_USERS` member. They cannot be created or deleted at
    /// runtime, and a durable row may never take over their id.
    fn is_fixed(&self, id: &str) -> bool {
        id == CLOUD_OWNER_ID || self.members.iter().any(|user| user.id == id)
    }
    /// Read-only projection: Owner, configured members, then durable members.
    fn roster(&self) -> Vec<CloudUser> {
        let mut users = vec![Self::owner()];
        users.extend(self.members.iter().cloned());
        users.extend(
            self.durable
                .members
                .iter()
                .filter(|member| !self.is_fixed(&member.id))
                .map(StoredMember::project),
        );
        users
    }
}

/// One admitted Token-to-identity binding for login.
pub struct CloudLogin {
    pub generation: u64,
    pub user: CloudUser,
}
pub struct Session {
    pub client_id: String,
    /// Cloud identity bound to this credential (`owner` for the Host Token).
    pub cloud_user_id: String,
    /// Login device row this credential belongs to; empty for v1-era Sessions.
    pub device_id: String,
    pub expires_at: watch::Sender<u64>,
    pub revoked: watch::Sender<bool>,
    event_streams: Mutex<VecDeque<oneshot::Sender<()>>>,
    pub vnc_streams: Arc<Semaphore>,
    pub downloads: Arc<Semaphore>,
    last_used_at: AtomicU64,
}
impl Session {
    fn new(
        client_id: String,
        cloud_user_id: String,
        device_id: String,
        expires_at: u64,
        last_used_at: u64,
    ) -> Arc<Self> {
        Arc::new(Self {
            client_id,
            cloud_user_id,
            device_id,
            expires_at: watch::channel(expires_at).0,
            revoked: watch::channel(false).0,
            event_streams: Mutex::new(VecDeque::with_capacity(EVENT_STREAMS_PER_SESSION)),
            vnc_streams: Arc::new(Semaphore::new(2)),
            downloads: Arc::new(Semaphore::new(2)),
            last_used_at: AtomicU64::new(last_used_at),
        })
    }
    pub(super) fn open_event_stream(&self) -> oneshot::Receiver<()> {
        let mut streams = self
            .event_streams
            .lock()
            .expect("event stream table poisoned");
        streams.retain(|stream| !stream.is_closed());
        if streams.len() == EVENT_STREAMS_PER_SESSION {
            let oldest = streams.pop_front().expect("full event stream table");
            let _ = oldest.send(());
        }
        let (evict, evicted) = oneshot::channel();
        streams.push_back(evict);
        evicted
    }

    pub fn is_cloud_owner(&self) -> bool {
        self.cloud_user_id == CLOUD_OWNER_ID
    }
    pub fn expiry(&self) -> u64 {
        *self.expires_at.borrow()
    }
}
#[derive(Debug)]
pub enum LoginFailure {
    Throttled,
    Unauthorized,
    Capacity,
    Storage(AuthStoreFailure),
}

/// Safe public diagnostics. Internal error chains and credential values never
/// become a Desktop/HTTP error message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthStoreFailure {
    ReadDenied,
    Read,
    SaveDenied,
    Save,
    Content,
    Path,
}
impl AuthStoreFailure {
    pub fn code(self) -> &'static str {
        match self {
            Self::ReadDenied | Self::Read => "HOST_WEB_AUTH_READ_FAILED",
            Self::SaveDenied | Self::Save => "HOST_WEB_AUTH_SAVE_FAILED",
            Self::Content => "HOST_WEB_AUTH_INVALID_CONTENT",
            Self::Path => "HOST_WEB_AUTH_INVALID_PATH",
        }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::ReadDenied => "无法读取登录凭据：操作系统拒绝访问。原文件已保留。",
            Self::Read => {
                "无法读取登录凭据：文件读取失败，请检查文件是否被占用后重试。原文件已保留。"
            }
            Self::SaveDenied => {
                "无法保存登录状态：操作系统拒绝写入或替换凭据文件。原登录凭据未被修改。"
            }
            Self::Save => {
                "无法保存登录状态：写入或原子替换失败，请检查磁盘空间及文件占用后重试。原登录凭据未被修改。"
            }
            Self::Content => {
                "登录凭据文件内容异常，无法使用。请恢复有效的凭据文件；原文件未被覆盖。"
            }
            Self::Path => {
                "登录凭据文件路径或身份异常，无法使用。请检查数据目录中的文件路径；原文件已保留。"
            }
        }
    }
    fn io(error: &anyhow::Error, saving: bool) -> Self {
        #[cfg(windows)]
        if error.is::<loom_core::platform::WebAuthPathError>() {
            return Self::Path;
        }
        match error.downcast_ref::<std::io::Error>() {
            Some(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                if saving {
                    Self::SaveDenied
                } else {
                    Self::ReadDenied
                }
            }
            Some(_) => {
                if saving {
                    Self::Save
                } else {
                    Self::Read
                }
            }
            None => Self::Path,
        }
    }
    pub(crate) fn saving(error: anyhow::Error) -> Self {
        error.downcast_ref::<Self>().copied().unwrap_or(Self::Save)
    }
}
impl std::fmt::Display for AuthStoreFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}
impl std::error::Error for AuthStoreFailure {}

fn open_store_file(path: &Path) -> Result<std::fs::File> {
    #[cfg(windows)]
    let opened = loom_core::platform::open_web_auth_read_file(path.parent().expect("store parent"));
    #[cfg(not(windows))]
    let opened = open_private_read_file(path);
    opened.map_err(|error| {
        let failure = AuthStoreFailure::io(&error, false);
        error.context(failure)
    })
}
fn write_store_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(windows)]
    let written = loom_core::platform::atomic_write_web_auth_bytes(
        path.parent().expect("store parent"),
        bytes,
    );
    #[cfg(not(windows))]
    let written = atomic_write_private_bytes(path, bytes);
    written.map_err(|error| {
        let failure = AuthStoreFailure::io(&error, true);
        error.context(failure)
    })
}

fn wall_clock() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn milliseconds(duration: Duration) -> u64 {
    duration.as_millis() as u64
}
pub fn new_token() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("system random source unavailable"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
fn digest(kind: &[u8], token: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(kind);
    hash.update(token.as_bytes());
    hash.finalize().into()
}
fn valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}
fn read_store(path: &Path) -> Result<Option<StoredAuth>> {
    // symlink_metadata also detects a dangling symlink; file admission rejects
    // links and non-regular objects instead of treating them as a new store.
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        result => {
            let metadata = result.map_err(|error| {
                let error = anyhow::Error::from(error);
                let failure = AuthStoreFailure::io(&error, false);
                error.context(failure)
            })?;
            ensure!(
                metadata.is_file() && !metadata.file_type().is_symlink(),
                AuthStoreFailure::Path
            );
        }
    }
    let mut bytes = Vec::new();
    open_store_file(path)?
        .take(65537)
        .read_to_end(&mut bytes)
        .context(AuthStoreFailure::Read)?;
    ensure!(bytes.len() <= 65536, AuthStoreFailure::Content);
    let stored: StoredAuth = serde_json::from_slice(&bytes).context(AuthStoreFailure::Content)?;
    ensure!(
        matches!(stored.version, 1 | 2)
            && valid_token(&stored.administrator_token)
            && stored.sessions.len() <= MAX_SESSIONS
            && stored.sessions.iter().all(|session| {
                valid_token(&session.client_id)
                    && session.expires_at > 0
                    && valid_cloud_user_id(&session.cloud_user_id)
                    && (session.device_id.is_empty() || valid_token(&session.device_id))
            })
            && stored.devices.len() <= MAX_DEVICES
            && stored.devices.iter().all(|device| {
                valid_token(&device.id)
                    && normalize_device_label(&device.label).is_some()
                    && valid_cloud_user_id(&device.cloud_user_id)
                    && device.paired_at > 0
                    && device
                        .revoked_at
                        .is_none_or(|revoked_at| revoked_at >= device.paired_at)
            })
            && stored.members.len() + stored.reserved_members.len() <= MAX_CLOUD_MEMBERS
            && stored.members.iter().all(|member| {
                valid_cloud_user_id(&member.id)
                    && member.id != CLOUD_OWNER_ID
                    && normalize_device_label(&member.display_name).is_some()
                    && member.created_at > 0
            })
            && stored.reserved_members.iter().all(|member| {
                valid_cloud_user_id(&member.id)
                    && member.id != CLOUD_OWNER_ID
                    && member.revoked_at > 0
            }),
        AuthStoreFailure::Content
    );
    let mut digests = std::collections::HashSet::new();
    let mut editors = std::collections::HashSet::new();
    ensure!(
        stored
            .sessions
            .iter()
            .all(|session| digests.insert(session.digest) && editors.insert(&session.client_id)),
        AuthStoreFailure::Content
    );
    let mut devices = std::collections::HashSet::new();
    ensure!(
        stored
            .devices
            .iter()
            .all(|device| devices.insert(&device.id)),
        AuthStoreFailure::Content
    );
    ensure!(
        stored.sessions.iter().all(|session| {
            session.device_id.is_empty()
                || stored
                    .devices
                    .iter()
                    .any(|device| device.id == session.device_id)
        }),
        AuthStoreFailure::Content
    );
    // One id and one Token digest belong to exactly one identity. A reserved id
    // may never reappear as a live member, and a tombstone is never duplicated.
    let mut member_ids = std::collections::HashSet::new();
    let mut member_digests = std::collections::HashSet::new();
    ensure!(
        stored.members.iter().all(|member| {
            member_ids.insert(&member.id) && member_digests.insert(member.digest)
        }),
        AuthStoreFailure::Content
    );
    let mut reserved_ids = std::collections::HashSet::new();
    ensure!(
        stored
            .reserved_members
            .iter()
            .all(|member| { !member_ids.contains(&member.id) && reserved_ids.insert(&member.id) }),
        AuthStoreFailure::Content
    );
    Ok(Some(stored))
}
/// Read-only local Token command. An existing unified document takes precedence
/// over the standalone preview's legacy server-token bootstrap file.
pub fn stored_administrator_token(data_dir: &Path) -> Result<Option<String>> {
    Ok(read_store(&data_dir.join(STORE_FILE))?.map(|stored| stored.administrator_token))
}

/// Explicit v2→v1 store rewrite used by the Host/Server rollback commands.
/// Device rows and per-session device ids are v2-only and are dropped; the
/// administrator token and stored sessions survive so the old binary can reopen
/// the document. Owner-created member accounts and their id reservations are also
/// v2-only: an old binary cannot authenticate them at all, so they are dropped and
/// must be re-created (by configuration or after the upgrade) once LOOM is
/// forward again. Returns false when no store exists.
pub fn downgrade_store_to_v1(data_dir: &Path) -> Result<bool> {
    let path = data_dir.join(STORE_FILE);
    let Some(stored) = read_store(&path)? else {
        return Ok(false);
    };
    let downgrade = StoredAuthV1 {
        version: 1,
        administrator_token: stored.administrator_token,
        sessions: stored
            .sessions
            .into_iter()
            .map(|session| StoredSessionV1 {
                digest: session.digest,
                client_id: session.client_id,
                expires_at: session.expires_at,
                last_used_at: session.last_used_at,
                cloud_user_id: session.cloud_user_id,
            })
            .collect(),
    };
    write_store_file(
        &path,
        &serde_json::to_vec(&downgrade).context(AuthStoreFailure::Save)?,
    )?;
    Ok(true)
}

impl Sessions {
    pub fn new(administrator: &str) -> Result<Self> {
        Self::new_with_cloud_users(administrator, CloudUsers::default())
    }

    /// Test-injectable constructor: the fixed cloud roster is provided
    /// directly, so no test or embedder depends on process environment.
    pub fn new_with_cloud_users(administrator: &str, cloud_users: CloudUsers) -> Result<Self> {
        ensure!(
            valid_token(administrator),
            "administrator token must be 32 random bytes encoded as 64 hexadecimal characters"
        );
        Ok(Self {
            state: Mutex::new(SessionState {
                enabled: true,
                administrator: digest(b"loom-administrator-v1\0", administrator),
                administrator_plaintext: administrator.to_owned(),
                sessions: HashMap::new(),
                devices: Vec::new(),
                attempts: VecDeque::new(),
                generation: 0,
                tickets: Vec::new(),
                cloud_users,
            }),
            path: None,
            clock: Arc::new(wall_clock),
        })
    }
    /// Called only after Core admits the data-dir lease. Invalid or unreadable
    /// state fails closed; ordinary restart never generates replacement credentials.
    pub fn open(data_dir: &Path, bootstrap: Option<&str>) -> Result<Self> {
        Self::open_with_cloud_users(data_dir, bootstrap, CloudUsers::from_env())
    }
    /// Same durable open with an injectable cloud roster.
    pub fn open_with_cloud_users(
        data_dir: &Path,
        bootstrap: Option<&str>,
        cloud_users: CloudUsers,
    ) -> Result<Self> {
        Self::open_inner(data_dir, bootstrap, cloud_users, Arc::new(wall_clock))
    }
    #[cfg(test)]
    fn open_with_clock(
        data_dir: &Path,
        bootstrap: Option<&str>,
        clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Result<Self> {
        Self::open_inner(data_dir, bootstrap, CloudUsers::default(), clock)
    }
    fn open_inner(
        data_dir: &Path,
        bootstrap: Option<&str>,
        cloud_users: CloudUsers,
        clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Result<Self> {
        let path = data_dir.join(STORE_FILE);
        let stored = read_store(&path)?;
        let token = match &stored {
            Some(stored) => stored.administrator_token.clone(),
            None => match bootstrap {
                Some(token) => token.to_owned(),
                None => new_token()?,
            },
        };
        if let Some(bootstrap) = bootstrap {
            ensure!(
                bool::from(token.as_bytes().ct_eq(bootstrap.as_bytes())),
                "A different login Token is already stored; use the existing Token or explicitly reset it"
            );
        }
        let mut result = Self::new_with_cloud_users(&token, cloud_users)?;
        result.path = Some(path);
        result.clock = clock;
        let mut state = result.state.lock().expect("session registry poisoned");
        if let Some(stored) = stored {
            // A revoked device never revives its persisted credentials, even if
            // an external writer left stale Session rows behind. A deleted
            // member's reserved id is the same fence: no Session may reopen
            // bound to an identity that no longer exists on this boundary.
            let revoked: std::collections::HashSet<String> = stored
                .devices
                .iter()
                .filter(|device| device.revoked_at.is_some())
                .map(|device| device.id.clone())
                .collect();
            let reserved: std::collections::HashSet<String> = stored
                .reserved_members
                .iter()
                .map(|member| member.id.clone())
                .collect();
            state.devices = stored.devices;
            state.cloud_users.durable = MemberTable {
                members: stored.members,
                reserved: stored.reserved_members,
            };
            for entry in stored.sessions {
                if entry.expires_at > result.now()
                    && (entry.device_id.is_empty() || !revoked.contains(&entry.device_id))
                    && !reserved.contains(&entry.cloud_user_id)
                {
                    state.sessions.insert(
                        entry.digest,
                        Session::new(
                            entry.client_id,
                            entry.cloud_user_id,
                            entry.device_id,
                            entry.expires_at,
                            entry.last_used_at,
                        ),
                    );
                }
            }
        } else {
            result.persist(
                &state.administrator_plaintext,
                &state.sessions,
                &state.devices,
                &state.cloud_users.durable,
                None,
            )?;
        }
        drop(state);
        Ok(result)
    }
    pub fn now(&self) -> u64 {
        (self.clock)()
    }
    pub fn timing(&self, session: &Session) -> serde_json::Value {
        let now = self.now();
        let expiry = session.expiry();
        serde_json::json!({"expiresAt":expiry,"serverTime":now,
            "expiresInSeconds":expiry.saturating_sub(now) / 1000,
            "renewalWindowSeconds":RENEWAL_WINDOW.as_secs()})
    }
    fn persist(
        &self,
        administrator: &str,
        sessions: &Registry,
        devices: &[StoredDevice],
        members: &MemberTable,
        renewal: Option<(&Session, u64)>,
    ) -> Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let stored = StoredAuth {
            version: 2,
            administrator_token: administrator.to_owned(),
            sessions: sessions
                .iter()
                .map(|(digest, session)| StoredSession {
                    digest: *digest,
                    client_id: session.client_id.clone(),
                    expires_at: renewal
                        .filter(|(renewed, _)| std::ptr::eq(*renewed, session.as_ref()))
                        .map_or_else(|| session.expiry(), |(_, expiry)| expiry),
                    last_used_at: session.last_used_at.load(Ordering::Relaxed),
                    cloud_user_id: session.cloud_user_id.clone(),
                    device_id: session.device_id.clone(),
                })
                .collect(),
            devices: devices.to_vec(),
            members: members.members.clone(),
            reserved_members: members.reserved.clone(),
        };
        write_store_file(
            path,
            &serde_json::to_vec(&stored).context(AuthStoreFailure::Save)?,
        )
    }
    // Publish to disk before changing memory or notifying streams. Renewal and
    // revocation use this same mutex, so a late response cannot resurrect a grant.
    fn replace(&self, state: &mut SessionState, token: &str, sessions: Registry) -> Result<()> {
        let devices = state.devices.clone();
        let members = state.cloud_users.durable.clone();
        self.replace_all(state, token, sessions, devices, members)
    }
    fn replace_all(
        &self,
        state: &mut SessionState,
        token: &str,
        sessions: Registry,
        devices: Vec<StoredDevice>,
        members: MemberTable,
    ) -> Result<()> {
        self.persist(token, &sessions, &devices, &members, None)?;
        for (key, old) in &state.sessions {
            if !sessions.get(key).is_some_and(|next| Arc::ptr_eq(next, old)) {
                old.revoked.send_replace(true);
            }
        }
        state.sessions = sessions;
        state.devices = devices;
        state.cloud_users.durable = members;
        state.administrator = digest(b"loom-administrator-v1\0", token);
        state.administrator_plaintext = token.to_owned();
        Ok(())
    }

    /// One explicit v2→v1 rewrite for binary rollback. The caller must stop
    /// this process before any later write, or the next persist upgrades to v2
    /// again. Device rows and Session device ids are dropped; every stored
    /// Session (and thus login ability) survives for the old reader. Owner-created
    /// member accounts are v2-only too: the old reader cannot resolve their
    /// Tokens, so they are dropped and must be re-created after the upgrade.
    pub fn downgrade(&self) -> Result<()> {
        let state = self.state.lock().expect("session registry poisoned");
        let Some(path) = &self.path else {
            return Ok(());
        };
        let stored = StoredAuthV1 {
            version: 1,
            administrator_token: state.administrator_plaintext.clone(),
            sessions: state
                .sessions
                .iter()
                .map(|(digest, session)| StoredSessionV1 {
                    digest: *digest,
                    client_id: session.client_id.clone(),
                    expires_at: session.expiry(),
                    last_used_at: session.last_used_at.load(Ordering::Relaxed),
                    cloud_user_id: session.cloud_user_id.clone(),
                })
                .collect(),
        };
        write_store_file(
            path,
            &serde_json::to_vec(&stored).context(AuthStoreFailure::Save)?,
        )
    }
    #[cfg(test)]
    pub fn login(
        &self,
        administrator: &str,
    ) -> std::result::Result<(String, Arc<Session>), LoginFailure> {
        let generation = self.authorize_login(administrator)?;
        self.issue(generation, new_token().map_err(|_| LoginFailure::Capacity)?)
    }
    pub fn authorize_login(&self, administrator: &str) -> std::result::Result<u64, LoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        Self::admit_login(&mut state, Instant::now())?;
        let candidate = digest(b"loom-administrator-v1\0", administrator);
        if !valid_token(administrator) || !bool::from(state.administrator.ct_eq(&candidate)) {
            return Err(LoginFailure::Unauthorized);
        }
        Ok(state.generation)
    }
    /// The Host Token is the only password-shaped credential this boundary still
    /// admits, and it resolves to the fixed Owner alone.
    ///
    /// Member Tokens are retired: neither a configured `LOOM_CLOUD_USERS` entry
    /// nor a durable member row can log in here, whatever its digest. Member
    /// login belongs to the Web gateway, which verifies the identity store in real
    /// time and then asks for a per-user login ticket. Keeping a second, weaker
    /// digest door here would let a stale Token outlive its identity.
    pub fn authorize_cloud_login(
        &self,
        token: &str,
    ) -> std::result::Result<CloudLogin, LoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        Self::admit_login(&mut state, Instant::now())?;
        let candidate = digest(b"loom-administrator-v1\0", token);
        if !valid_token(token) || !bool::from(state.administrator.ct_eq(&candidate)) {
            return Err(LoginFailure::Unauthorized);
        }
        Ok(CloudLogin {
            generation: state.generation,
            user: CloudUsers::owner(),
        })
    }
    fn admit_login(
        state: &mut SessionState,
        now: Instant,
    ) -> std::result::Result<(), LoginFailure> {
        if !state.enabled {
            return Err(LoginFailure::Unauthorized);
        }
        while state
            .attempts
            .front()
            .is_some_and(|time| now.duration_since(*time) >= LOGIN_WINDOW)
        {
            state.attempts.pop_front();
        }
        if state.attempts.len() >= LOGIN_ATTEMPTS {
            return Err(LoginFailure::Throttled);
        }
        state.attempts.push_back(now);
        Ok(())
    }
    /// Mints one short-lived, single-use login ticket for an exact identity.
    ///
    /// Tickets are per subject and several can be outstanding at once: the
    /// desktop Owner ticket plus one per member login the Web gateway mints after
    /// it has verified the identity store. The id is stored verbatim and compared
    /// verbatim at redemption, so no ticket can be reinterpreted as another
    /// identity: a member ticket can never produce an Owner Session, and `owner`
    /// is reachable only by explicitly asking for `owner` here. A caller that has
    /// not verified the identity itself cannot widen anything with this call, and
    /// redemption still needs the 256-bit secret.
    pub fn login_ticket_for_user(&self, user_id: &str) -> Result<String> {
        self.mint_login_ticket(user_id, false)
    }
    fn mint_login_ticket(&self, user_id: &str, rotate_subject: bool) -> Result<String> {
        ensure!(
            valid_cloud_user_id(user_id),
            "login ticket subject must be a valid cloud identity id"
        );
        let token = new_token()?;
        let mut state = self.state.lock().expect("session registry poisoned");
        ensure!(state.enabled, "Web service is disabled");
        // A deleted member's reserved id is closed at the door, not only at the
        // durable write: a login that began before the tombstone must not mint a
        // ticket that outlives it. Only durable tombstones are consulted, so an
        // identity-store id that was never an Owner-created member still logs in.
        ensure!(
            !state.cloud_users.durable.is_reserved(user_id),
            "login ticket subject is a deleted cloud identity"
        );
        let now = Instant::now();
        // Expired rows are dropped first, so the bound counts live tickets only.
        state.tickets.retain(|ticket| {
            ticket.expires_at > now && (!rotate_subject || ticket.cloud_user_id != user_id)
        });
        if state.tickets.len() >= MAX_LOGIN_TICKETS {
            // Like the device registry: age out the oldest row instead of refusing
            // forever. A dropped ticket is only a failed login attempt - the
            // secret is never guessable - so this cannot widen access.
            let oldest = state
                .tickets
                .iter()
                .enumerate()
                .min_by_key(|(index, ticket)| (ticket.expires_at, *index))
                .map(|(index, _)| index)
                .expect("a full ticket table has a row to age out");
            state.tickets.remove(oldest);
        }
        state.tickets.push(LoginTicket {
            digest: digest(b"loom-login-ticket-v1\0", &token),
            expires_at: now + LOGIN_TICKET_LIFETIME,
            cloud_user_id: user_id.to_owned(),
        });
        Ok(token)
    }
    /// The desktop Owner ticket. Same shape, lifetime and one-time rule as before;
    /// it is simply one row in the shared ticket table, so a member login in
    /// flight can no longer invalidate it.
    pub fn login_ticket(&self) -> Result<String> {
        self.mint_login_ticket(CLOUD_OWNER_ID, true)
    }
    pub fn authorize_ticket(&self, ticket: &str) -> std::result::Result<TicketGrant, LoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let now = Instant::now();
        Self::admit_login(&mut state, now)?;
        // Drop expired rows on the way in; the grant below must come from a live
        // ticket, and an expired ticket is indistinguishable from an unknown one.
        state.tickets.retain(|stored| stored.expires_at > now);
        if !valid_token(ticket) {
            return Err(LoginFailure::Unauthorized);
        }
        let candidate = digest(b"loom-login-ticket-v1\0", ticket);
        let Some(stored) = state
            .tickets
            .iter()
            .find(|stored| bool::from(stored.digest.ct_eq(&candidate)))
        else {
            return Err(LoginFailure::Unauthorized);
        };
        Ok(TicketGrant {
            generation: state.generation,
            digest: candidate,
            cloud_user_id: stored.cloud_user_id.clone(),
        })
    }
    pub fn issue_ticket(
        &self,
        grant: TicketGrant,
        client_id: String,
    ) -> std::result::Result<(String, Arc<Session>), LoginFailure> {
        self.issue_ticket_with_device(grant, client_id, DeviceClaim::default())
            .map_err(DeviceLoginFailure::into_login)
    }
    /// Redeems one ticket for exactly the identity it was issued to, binding the
    /// requested device row in the same lock/replace as Session issuance.
    ///
    /// The redeemed ticket decides the Session identity, and that identity is
    /// re-compared with the grant before issuance, so a member ticket can never
    /// become an Owner Session and an Owner ticket can never become a member one.
    /// Only a successful issuance consumes the ticket: a refused device leaves it
    /// redeemable, exactly as before.
    pub fn issue_ticket_with_device(
        &self,
        grant: TicketGrant,
        client_id: String,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let now = Instant::now();
        let Some(index) = state.tickets.iter().position(|stored| {
            stored.expires_at > now && bool::from(stored.digest.ct_eq(&grant.digest))
        }) else {
            return Err(DeviceLoginFailure::Login(LoginFailure::Unauthorized));
        };
        if state.tickets[index].cloud_user_id != grant.cloud_user_id {
            return Err(DeviceLoginFailure::Login(LoginFailure::Unauthorized));
        }
        let cloud_user_id = state.tickets[index].cloud_user_id.clone();
        let result = self.issue_locked_with_device(
            &mut state,
            grant.generation,
            client_id,
            cloud_user_id,
            claim,
        )?;
        // Only after the durable commit: a failed write leaves the ticket in place.
        state.tickets.remove(index);
        Ok(result)
    }
    pub fn issue(
        &self,
        generation: u64,
        client_id: String,
    ) -> std::result::Result<(String, Arc<Session>), LoginFailure> {
        self.issue_with_device(generation, client_id, DeviceClaim::default())
            .map_err(DeviceLoginFailure::into_login)
    }
    /// Owner-bound issuance that registers or reuses one device row.
    pub fn issue_with_device(
        &self,
        generation: u64,
        client_id: String,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        self.issue_locked_with_device(
            &mut state,
            generation,
            client_id,
            CLOUD_OWNER_ID.to_owned(),
            claim,
        )
    }
    /// Issues a Session bound to one cloud identity. The identity persists with
    /// the Session, so reopens and forks keep it.
    pub fn issue_cloud(
        &self,
        generation: u64,
        client_id: String,
        user: &CloudUser,
    ) -> std::result::Result<(String, Arc<Session>), LoginFailure> {
        self.issue_cloud_with_device(generation, client_id, user, DeviceClaim::default())
            .map_err(DeviceLoginFailure::into_login)
    }
    /// Cloud issuance with an optional client device id/label. A live id owned
    /// by the same identity is reused and refreshed; another identity's id is
    /// never adopted; a revoked id fails with `DeviceLoginFailure::Revoked`.
    ///
    /// The projection must agree with its own id: a `Member`-role identity can
    /// never be minted under the fixed Owner id, and the Owner id is the only way
    /// to obtain an Owner Session. This is the last fence for "a member is never
    /// mistaken for the Owner" on the issuance path.
    pub fn issue_cloud_with_device(
        &self,
        generation: u64,
        client_id: String,
        user: &CloudUser,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        let role_consistent = (user.id == CLOUD_OWNER_ID) == (user.role == CloudRole::Owner);
        if !role_consistent || !valid_cloud_user_id(&user.id) {
            return Err(DeviceLoginFailure::Login(LoginFailure::Unauthorized));
        }
        let mut state = self.state.lock().expect("session registry poisoned");
        self.issue_locked_with_device(&mut state, generation, client_id, user.id.clone(), claim)
    }
    fn issue_locked_with_device(
        &self,
        state: &mut SessionState,
        generation: u64,
        client_id: String,
        cloud_user_id: String,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        if !state.enabled
            || state.generation != generation
            || !valid_token(&client_id)
            // A preserved tombstone closes every issuance path for that id: a
            // ticket minted or authorized just before the deletion can no longer
            // become a Session, and neither can a stored roster projection. Only
            // durable tombstones are consulted, so an identity-store id that was
            // never an Owner-created member is still issued.
            || state.cloud_users.durable.is_reserved(&cloud_user_id)
        {
            return Err(DeviceLoginFailure::Login(LoginFailure::Unauthorized));
        }
        let now = self.now();
        let (device_id, devices) = self.device_slot(state, &cloud_user_id, claim, now)?;
        self.insert(
            state,
            client_id,
            cloud_user_id,
            device_id,
            devices,
            now + milliseconds(SESSION_LIFETIME),
        )
    }
    /// Select or create the device row without mutating the locked state. The
    /// returned row list is committed by the following insert/replace_all.
    fn device_slot(
        &self,
        state: &SessionState,
        cloud_user_id: &str,
        claim: DeviceClaim,
        now: u64,
    ) -> std::result::Result<(String, Vec<StoredDevice>), DeviceLoginFailure> {
        let DeviceClaim { id, label } = claim;
        let requested = id.filter(|id| valid_token(id));
        if let Some(id) = requested {
            if let Some(index) = state.devices.iter().position(|device| device.id == id) {
                if state.devices[index].revoked_at.is_some() {
                    return Err(DeviceLoginFailure::Revoked);
                }
                if state.devices[index].cloud_user_id == cloud_user_id {
                    let mut devices = state.devices.clone();
                    devices[index].last_used_at = now;
                    if let Some(label) = label.as_deref().and_then(normalize_device_label) {
                        devices[index].label = label;
                    }
                    return Ok((id, devices));
                }
                // Never adopt a live id owned by another identity.
                return self.new_device(state, cloud_user_id, None, label, now);
            }
            return self.new_device(state, cloud_user_id, Some(id), label, now);
        }
        self.new_device(state, cloud_user_id, None, label, now)
    }
    fn new_device(
        &self,
        state: &SessionState,
        cloud_user_id: &str,
        requested_id: Option<String>,
        requested_label: Option<String>,
        now: u64,
    ) -> std::result::Result<(String, Vec<StoredDevice>), DeviceLoginFailure> {
        let label = requested_label
            .as_deref()
            .and_then(normalize_device_label)
            .unwrap_or_else(|| DEFAULT_DEVICE_LABEL.to_owned());
        let mut devices = state.devices.clone();
        if devices.len() >= MAX_DEVICES {
            // A revoked row has no live Session by construction. Age those rows
            // first; only when none exists may an inactive, non-revoked row go.
            // This preserves the visible revocation fence while repeated
            // revoke/re-login cycles cannot exhaust every slot forever.
            let mut candidate = devices
                .iter()
                .enumerate()
                .filter(|(_, device)| device.revoked_at.is_some())
                .min_by_key(|(index, device)| {
                    (
                        device.revoked_at.unwrap_or(0),
                        device.last_used_at,
                        device.paired_at,
                        *index,
                    )
                })
                .map(|(index, _)| index);
            if candidate.is_none() {
                candidate = devices
                    .iter()
                    .enumerate()
                    .filter(|(_, device)| {
                        device.revoked_at.is_none()
                            && !state.sessions.values().any(|session| {
                                session.device_id == device.id && self.live_at(state, session, now)
                            })
                    })
                    .min_by_key(|(index, device)| (device.last_used_at, device.paired_at, *index))
                    .map(|(index, _)| index);
            }
            let Some(candidate) = candidate else {
                return Err(DeviceLoginFailure::Login(LoginFailure::Capacity));
            };
            devices.remove(candidate);
        }
        let id = match requested_id {
            Some(id) => id,
            None => loop {
                let candidate =
                    new_token().map_err(|_| DeviceLoginFailure::Login(LoginFailure::Capacity))?;
                if devices.iter().all(|device| device.id != candidate) {
                    break candidate;
                }
            },
        };
        devices.push(StoredDevice {
            id: id.clone(),
            label,
            cloud_user_id: cloud_user_id.to_owned(),
            paired_at: now,
            last_used_at: now,
            revoked_at: None,
        });
        Ok((id, devices))
    }
    fn insert(
        &self,
        state: &mut SessionState,
        client_id: String,
        cloud_user_id: String,
        device_id: String,
        devices: Vec<StoredDevice>,
        expiry: u64,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        let now = self.now();
        // Select before cloning the registry: a sole Arc belongs to the registry
        // only. Authenticated requests and SSE streams retain their own Arc, so
        // they (including the fork parent) cannot be evicted mid-use. Admission
        // and authentication share this lock; no new reader can race selection.
        let oldest_idle = state
            .sessions
            .iter()
            .filter(|(_, session)| {
                session.expiry() > now
                    && session.client_id != client_id
                    && Arc::strong_count(session) == 1
            })
            .min_by_key(|(key, session)| (session.last_used_at.load(Ordering::Relaxed), **key))
            .map(|(key, _)| *key);
        let mut next = state.sessions.clone();
        next.retain(|_, session| session.expiry() > now && session.client_id != client_id);
        if next.len() >= MAX_SESSIONS {
            let Some(oldest_idle) = oldest_idle else {
                return Err(DeviceLoginFailure::Login(LoginFailure::Capacity));
            };
            next.remove(&oldest_idle);
        }
        let token = new_token().map_err(|_| DeviceLoginFailure::Login(LoginFailure::Capacity))?;
        let session = Session::new(client_id, cloud_user_id, device_id, expiry, now);
        next.insert(digest(b"loom-session-v1\0", &token), session.clone());
        let administrator = state.administrator_plaintext.clone();
        let members = state.cloud_users.durable.clone();
        self.replace_all(state, &administrator, next, devices, members)
            .map_err(|error| {
                DeviceLoginFailure::Login(LoginFailure::Storage(AuthStoreFailure::saving(error)))
            })?;
        Ok((token, session))
    }
    fn live(&self, state: &SessionState, session: &Session) -> bool {
        self.live_at(state, session, self.now())
    }
    fn live_at(&self, state: &SessionState, session: &Session, now: u64) -> bool {
        state.enabled
            && session.expiry() > now
            && !*session.revoked.borrow()
            // The tombstone is the fence, not only the credential sweep: between
            // the begin write and the finish sweep a deleted identity's Session
            // is already unusable, so a crash in that window cannot leave a live
            // credential behind. Reserved ids are the only ones consulted; an
            // identity-store id that was never a durable member stays live.
            && !state
                .cloud_users
                .durable
                .is_reserved(session.cloud_user_id.as_str())
            && (session.device_id.is_empty()
                || !state
                    .devices
                    .iter()
                    .any(|device| device.id == session.device_id && device.revoked_at.is_some()))
            && state
                .sessions
                .values()
                .any(|stored| std::ptr::eq(stored.as_ref(), session))
    }
    pub fn is_live(&self, session: &Session) -> bool {
        self.live(
            &self.state.lock().expect("session registry poisoned"),
            session,
        )
    }
    pub fn fork(
        &self,
        parent: &Session,
        client_id: String,
    ) -> std::result::Result<(String, Arc<Session>), LoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        if !self.live(&state, parent) || !valid_token(&client_id) || client_id == parent.client_id {
            return Err(LoginFailure::Unauthorized);
        }
        let device_id = parent.device_id.clone();
        let now = self.now();
        let mut devices = state.devices.clone();
        if let Some(device) = devices.iter_mut().find(|device| device.id == device_id) {
            if device.revoked_at.is_some() {
                return Err(LoginFailure::Unauthorized);
            }
            device.last_used_at = now;
        }
        self.insert(
            &mut state,
            client_id,
            parent.cloud_user_id.clone(),
            device_id,
            devices,
            parent.expiry(),
        )
        .map_err(DeviceLoginFailure::into_login)
    }
    pub fn renew(&self, session: &Session) -> std::result::Result<serde_json::Value, LoginFailure> {
        let state = self.state.lock().expect("session registry poisoned");
        let now = self.now();
        if !self.live_at(&state, session, now) {
            return Err(LoginFailure::Unauthorized);
        }
        if session.expiry().saturating_sub(now) <= milliseconds(RENEWAL_WINDOW) {
            let expiry = now + milliseconds(SESSION_LIFETIME);
            self.persist(
                &state.administrator_plaintext,
                &state.sessions,
                &state.devices,
                &state.cloud_users.durable,
                Some((session, expiry)),
            )
            .map_err(|error| LoginFailure::Storage(AuthStoreFailure::saving(error)))?;
            session.expires_at.send_replace(expiry);
        }
        Ok(self.timing(session))
    }
    pub fn administrator_token(&self) -> String {
        self.state
            .lock()
            .expect("session registry poisoned")
            .administrator_plaintext
            .clone()
    }

    /// Read-only cloud roster: the Owner, every configured member, then every
    /// durable (Owner-created) member. Tokens are never part of this projection.
    pub fn cloud_users(&self) -> Vec<CloudUser> {
        self.state
            .lock()
            .expect("session registry poisoned")
            .cloud_users
            .roster()
    }

    /// A revoked identity must not regain its resources through a personal-mode
    /// fallback, including after a crash between the registry and sidecar writes.
    pub(crate) fn has_reserved_cloud_users(&self) -> bool {
        !self
            .state
            .lock()
            .expect("session registry poisoned")
            .cloud_users
            .durable
            .reserved
            .is_empty()
    }

    pub fn find_cloud_user(&self, id: &str) -> Option<CloudUser> {
        if id == CLOUD_OWNER_ID {
            return Some(CloudUsers::owner());
        }
        self.state
            .lock()
            .expect("session registry poisoned")
            .cloud_users
            .find(id)
    }

    /// Projection of the identity bound to one live Session.
    pub fn cloud_user(&self, session: &Session) -> CloudUser {
        if session.is_cloud_owner() {
            return CloudUsers::owner();
        }
        self.state
            .lock()
            .expect("session registry poisoned")
            .cloud_users
            .find(&session.cloud_user_id)
            .unwrap_or_else(|| CloudUser {
                id: session.cloud_user_id.clone(),
                display_name: session.cloud_user_id.clone(),
                role: CloudRole::Member,
            })
    }

    /// Owner-authorized creation of one durable member account.
    ///
    /// Creation registers an identity, it does not arm a door: no Token is minted
    /// and the returned `token` is always empty. The row keeps its historical
    /// shape (one unique digest) but the value behind that digest is discarded, so
    /// nothing can ever authenticate against it. Login for the account happens at
    /// the Web gateway's identity store plus a per-user ticket; the retired
    /// 64-hex member Token is a decommissioning step on the Host route side. The id
    /// must be a free `valid_cloud_user_id`: the fixed Owner and `LOOM_CLOUD_USERS`
    /// ids are refused (`Fixed`), a live member is `Duplicate`, and a deleted
    /// member's reserved id is never reusable (`Reserved`). Creation commits
    /// through the same private-document write as the credential table, so a
    /// failed write leaves no member behind.
    pub fn create_cloud_member(
        &self,
        actor: &Session,
        id: &str,
        display_name: Option<&str>,
    ) -> std::result::Result<CreatedCloudMember, CloudMemberFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        if !actor.is_cloud_owner() || !self.live(&state, actor) {
            return Err(CloudMemberFailure::Forbidden);
        }
        let id = id.trim();
        if !valid_cloud_user_id(id) {
            return Err(CloudMemberFailure::Invalid);
        }
        let display_name = match display_name {
            Some(display_name) => {
                normalize_device_label(display_name).ok_or(CloudMemberFailure::Invalid)?
            }
            None => id.to_owned(),
        };
        if state.cloud_users.is_fixed(id) {
            return Err(CloudMemberFailure::Fixed);
        }
        let durable = &state.cloud_users.durable;
        if durable.is_reserved(id) {
            return Err(CloudMemberFailure::Reserved);
        }
        if durable.live(id).is_some() {
            return Err(CloudMemberFailure::Duplicate);
        }
        if durable.slots() >= MAX_CLOUD_MEMBERS {
            return Err(CloudMemberFailure::Capacity);
        }
        // The account row keeps its historical shape (one unique 32-byte digest per
        // member), but no Token is handed out any more: the value hashed here is
        // discarded immediately, so no credential exists that could match this
        // digest. Members log in through the identity store and a per-user ticket.
        let salt = new_token().map_err(|_| CloudMemberFailure::Capacity)?;
        let member = StoredMember {
            id: id.to_owned(),
            display_name,
            digest: digest(b"loom-cloud-user-v1\0", &salt),
            created_at: self.now(),
        };
        let mut members = state.cloud_users.durable.clone();
        members.members.push(member.clone());
        let administrator = state.administrator_plaintext.clone();
        let sessions = state.sessions.clone();
        let devices = state.devices.clone();
        self.replace_all(&mut state, &administrator, sessions, devices, members)
            .map_err(|error| CloudMemberFailure::Storage(AuthStoreFailure::saving(error)))?;
        Ok(CreatedCloudMember {
            user: member.project(),
            token: String::new(),
            created_at: member.created_at,
        })
    }

    /// Owner-authorized begin of one account deletion: reserve the id, drop the
    /// roster row, and change nothing else.
    ///
    /// This is the first half of a two-step deletion. One lock and one durable
    /// write remove the live member row and persist the tombstone, so a reopen
    /// after a crash can never show the account again and the id is never handed
    /// to a later account. Sessions, devices and login tickets are deliberately
    /// left untouched: the shared finish step shuts the identity's node down
    /// first and only then sweeps its credentials. Every login path already
    /// refuses a reserved id (`mint_login_ticket`, `issue_locked_with_device`,
    /// `live_at`), so the window between the two steps can neither mint nor renew
    /// a credential. Repeating the begin on an already-reserved id returns the
    /// original tombstone time and writes nothing; a live member is tombstoned
    /// once, an unknown id is `NotFound`, a fixed id is `Fixed`, and a non-Owner
    /// caller is `Forbidden` before any lookup. A failed write leaves the member
    /// live and the document unchanged.
    pub(crate) fn tombstone_cloud_member(
        &self,
        actor: &Session,
        id: &str,
    ) -> std::result::Result<u64, CloudMemberFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        if !actor.is_cloud_owner() || !self.live(&state, actor) {
            return Err(CloudMemberFailure::Forbidden);
        }
        let id = id.trim();
        if !valid_cloud_user_id(id) {
            return Err(CloudMemberFailure::Invalid);
        }
        if state.cloud_users.is_fixed(id) {
            return Err(CloudMemberFailure::Fixed);
        }
        let mut members = state.cloud_users.durable.clone();
        if let Some(revoked_at) = members.reserved_revoked_at(id) {
            return Ok(revoked_at);
        }
        if members.live(id).is_none() {
            return Err(CloudMemberFailure::NotFound);
        }
        let revoked_at = self.now();
        members.members.retain(|member| member.id != id);
        members.reserved.push(ReservedMember {
            id: id.to_owned(),
            revoked_at,
        });
        let administrator = state.administrator_plaintext.clone();
        // Session and device rows are passed through unchanged (the same Arcs),
        // so this commit fires no `revoked` watch: revocation belongs to the
        // finish step, which runs after the identity's node is shut down.
        let sessions = state.sessions.clone();
        let devices = state.devices.clone();
        self.replace_all(&mut state, &administrator, sessions, devices, members)
            .map_err(|error| CloudMemberFailure::Storage(AuthStoreFailure::saving(error)))?;
        Ok(revoked_at)
    }

    /// Removes every credential of one identity in the already-locked state and
    /// commits the whole change with at most one durable write.
    ///
    /// `members` is the member table to install in the same write, so a caller
    /// that also changes the roster keeps its single-commit guarantee. Nothing is
    /// published before the write succeeds: the removed Sessions have their
    /// `revoked` watch fired by `replace_all` only after the commit, and leftover
    /// login tickets are dropped only then, so a failed write leaves memory, disk,
    /// tickets and every Session exactly as they were. When the requested state is
    /// already on disk - an idempotent retry - nothing is written at all.
    fn revoke_identity_credentials_locked(
        &self,
        state: &mut SessionState,
        user_id: &str,
        revoked_at: u64,
        members: MemberTable,
    ) -> Result<RemovedCloudMember> {
        let mut sessions = state.sessions.clone();
        sessions.retain(|_, session| session.cloud_user_id != user_id);
        let sessions_removed = state.sessions.len() - sessions.len();
        let mut devices = state.devices.clone();
        let mut devices_revoked = 0;
        for device in &mut devices {
            if device.cloud_user_id == user_id && device.revoked_at.is_none() {
                device.revoked_at = Some(revoked_at);
                devices_revoked += 1;
            }
        }
        if members != state.cloud_users.durable || sessions_removed > 0 || devices_revoked > 0 {
            let administrator = state.administrator_plaintext.clone();
            self.replace_all(&mut *state, &administrator, sessions, devices, members)?;
        }
        // Only after the durable commit: a ticket left behind could mint a fresh
        // Session for the identity that was just revoked.
        state
            .tickets
            .retain(|ticket| ticket.cloud_user_id != user_id);
        Ok(RemovedCloudMember {
            user_id: user_id.to_owned(),
            revoked_at,
            sessions_removed,
            devices_revoked,
        })
    }

    /// Owner-authorized deletion of one durable member account in a single commit.
    ///
    /// This is the one-write compatibility path: the member row, its id
    /// reservation, its login devices and its Sessions all change in the same
    /// private-document write, and the removed Sessions have their `revoked` watch
    /// fired after that commit, so no in-flight stream, fork or renewal can outlive
    /// the deletion and a reopened document cannot resurrect any of it. Leftover
    /// login tickets of the identity are dropped after the same commit, so the
    /// credential sweep is complete on this path too. A failed write leaves the
    /// member, its devices, its tickets and its Sessions exactly as they were.
    ///
    /// Retrying a deletion whose tombstone is already durable is not an error: the
    /// original `revokedAt` is reported again and any credential the window between
    /// the two steps left behind is revoked now, with no second tombstone. An
    /// unknown id is `NotFound`, a fixed id is `Fixed`, and a non-Owner caller is
    /// `Forbidden` before any lookup.
    pub fn delete_cloud_member(
        &self,
        actor: &Session,
        id: &str,
    ) -> std::result::Result<RemovedCloudMember, CloudMemberFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        if !actor.is_cloud_owner() || !self.live(&state, actor) {
            return Err(CloudMemberFailure::Forbidden);
        }
        let id = id.trim();
        if !valid_cloud_user_id(id) {
            return Err(CloudMemberFailure::Invalid);
        }
        if state.cloud_users.is_fixed(id) {
            return Err(CloudMemberFailure::Fixed);
        }
        let mut members = state.cloud_users.durable.clone();
        let revoked_at = match members.reserved_revoked_at(id) {
            // Already deleted: keep the original tombstone time and never write a
            // second reservation for the same id.
            Some(revoked_at) => revoked_at,
            None => {
                if members.live(id).is_none() {
                    return Err(CloudMemberFailure::NotFound);
                }
                let revoked_at = self.now();
                members.members.retain(|member| member.id != id);
                members.reserved.push(ReservedMember {
                    id: id.to_owned(),
                    revoked_at,
                });
                revoked_at
            }
        };
        self.revoke_identity_credentials_locked(&mut state, id, revoked_at, members)
            .map_err(|error| CloudMemberFailure::Storage(AuthStoreFailure::saving(error)))
    }

    /// Read-only device list. The Owner sees every row; a member sees only its
    /// own identity's rows, so unknown and forbidden stay indistinguishable.
    pub fn devices(&self, actor: &Session) -> Vec<LoginDevice> {
        let state = self.state.lock().expect("session registry poisoned");
        let now = self.now();
        state
            .devices
            .iter()
            .filter(|device| actor.is_cloud_owner() || device.cloud_user_id == actor.cloud_user_id)
            .map(|device| self.login_device(&state, device, now))
            .collect()
    }

    /// Read-only device projection for one identity, Owner or member.
    ///
    /// There is no actor gate here: the caller is the Host-side boundary, which
    /// passes an identity it has already authorized. The keys match the HTTP device
    /// contract (`lib.rs` projects the same field names). An unknown or malformed
    /// id yields an empty list instead of an error, so this projection never
    /// reveals whether an account exists.
    pub fn devices_for_user(&self, user_id: &str) -> serde_json::Value {
        let state = self.state.lock().expect("session registry poisoned");
        let now = self.now();
        let devices = state
            .devices
            .iter()
            .filter(|device| device.cloud_user_id == user_id)
            .map(|device| {
                let row = self.login_device(&state, device, now);
                serde_json::json!({
                    "deviceId": row.id,
                    "label": row.label,
                    "cloudUserId": row.cloud_user_id,
                    "pairedAt": row.paired_at,
                    "lastUsedAt": row.last_used_at,
                    "revokedAt": row.revoked_at,
                    "online": row.online,
                })
            })
            .collect::<Vec<_>>();
        serde_json::json!({"userId": user_id, "devices": devices})
    }

    /// One device row plus the two values derived from live Sessions only:
    /// `lastUsedAt` (persisted activity plus live Session activity) and `online`
    /// (an unrevoked, unexpired, still-registered Session). Shared by every read
    /// projection so the two rules can never drift apart.
    fn login_device(&self, state: &SessionState, device: &StoredDevice, now: u64) -> LoginDevice {
        let mut last_used_at = device.last_used_at;
        let mut online = false;
        for session in state
            .sessions
            .values()
            .filter(|session| session.device_id == device.id)
        {
            last_used_at = last_used_at.max(session.last_used_at.load(Ordering::Relaxed));
            online |= self.live_at(state, session, now);
        }
        LoginDevice {
            id: device.id.clone(),
            label: device.label.clone(),
            cloud_user_id: device.cloud_user_id.clone(),
            paired_at: device.paired_at,
            last_used_at,
            revoked_at: device.revoked_at,
            online,
        }
    }

    /// Credential-level device revocation adapted from Mikka
    /// `device-revocation.ts:10-37`: one lock and one durable replace mark the
    /// row revoked and remove all of its Sessions; every removed Session's
    /// `revoked` watch wakes its SSE/upload owners. Unknown and cross-identity
    /// ids are the same `NotFound`. The caller may revoke its own device; the
    /// response is built before watches fire.
    pub fn revoke_device(
        &self,
        actor: &Session,
        device_id: &str,
    ) -> std::result::Result<RevokedDevice, DeviceRevokeFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let Some(index) = state
            .devices
            .iter()
            .position(|device| device.id == device_id)
        else {
            return Err(DeviceRevokeFailure::NotFound);
        };
        if !actor.is_cloud_owner() && state.devices[index].cloud_user_id != actor.cloud_user_id {
            return Err(DeviceRevokeFailure::NotFound);
        }
        let revoked_at = state.devices[index]
            .revoked_at
            .unwrap_or_else(|| self.now());
        let response = RevokedDevice {
            device_id: device_id.to_owned(),
            revoked_at,
        };
        let mut devices = state.devices.clone();
        if devices[index].revoked_at.is_none() {
            devices[index].revoked_at = Some(revoked_at);
        }
        let mut next = state.sessions.clone();
        next.retain(|_, session| session.device_id != device_id);
        let token = state.administrator_plaintext.clone();
        let members = state.cloud_users.durable.clone();
        self.replace_all(&mut state, &token, next, devices, members)
            .map_err(|error| DeviceRevokeFailure::Storage(AuthStoreFailure::saving(error)))?;
        Ok(response)
    }

    /// Revokes every credential of one non-Owner identity: its Sessions, its
    /// login devices and its outstanding login tickets.
    ///
    /// The fixed Owner identity is refused before anything is read or written, so
    /// this can never evict the Owner from its own boundary. Device rows stay
    /// visible with `revokedAt` set, exactly like a single device revocation; the
    /// identity row itself and any reserved tombstone are untouched, so no data is
    /// deleted. One lock and one private-document write commit the whole change:
    /// a failed write returns the error with memory, disk and every Session exactly
    /// as they were, so a caller can never be told a kick happened when it did not.
    /// `generation` is deliberately not bumped - that would also invalidate every
    /// other identity's grants for a change that concerns only one of them.
    pub fn revoke_user_sessions(&self, user_id: &str) -> Result<()> {
        ensure!(
            valid_cloud_user_id(user_id),
            "revocation subject must be a valid cloud identity id"
        );
        ensure!(
            user_id != CLOUD_OWNER_ID,
            "the fixed Owner identity can never be mass-revoked"
        );
        self.revoke_all_sessions_for_password_reset(user_id)
    }

    /// Reset-only revocation includes Owner, unlike the administrative member
    /// operation above. The HTTP caller holds identity_transition exclusively
    /// from token validation through credential commit; issuance holds its read
    /// side from authentication/ticket authorization through publication.
    pub(crate) fn revoke_all_sessions_for_password_reset(&self, user_id: &str) -> Result<()> {
        ensure!(valid_cloud_user_id(user_id), "invalid reset identity");
        let mut state = self.state.lock().expect("session registry poisoned");
        let revoked_at = self.now();
        let members = state.cloud_users.durable.clone();
        self.revoke_identity_credentials_locked(&mut state, user_id, revoked_at, members)?;
        Ok(())
    }

    /// Finish-only revocation of one identity that is being deleted.
    ///
    /// Same Owner protection as [`Self::revoke_user_sessions`] - a valid id, never
    /// the fixed Owner - and the same single-lock, write-before-publish transaction
    /// as [`Self::revoke_all_sessions_for_password_reset`], which it reuses so the
    /// two sweeps can never drift apart. Unlike that reset path it reports what the
    /// write actually changed, so the shared deletion finish can hand the Owner a
    /// receipt for the identity's Sessions and devices.
    ///
    /// It is idempotent: a retry after a crash (or after the begin step tombstoned
    /// the id) revokes only what is still live, and reports the tombstone's own
    /// `revokedAt` when one exists, so the receipt time of a deletion never moves.
    /// A failed write reports the error and changes nothing - no Session watch fires
    /// and no ticket is dropped. The roster row and any tombstone are untouched:
    /// this ends credentials, it never deletes or re-creates identity data.
    pub(crate) fn revoke_user_sessions_for_deletion(
        &self,
        user_id: &str,
    ) -> Result<RemovedCloudMember> {
        ensure!(
            valid_cloud_user_id(user_id),
            "revocation subject must be a valid cloud identity id"
        );
        ensure!(
            user_id != CLOUD_OWNER_ID,
            "the fixed Owner identity can never be mass-revoked"
        );
        let mut state = self.state.lock().expect("session registry poisoned");
        let revoked_at = state
            .cloud_users
            .durable
            .reserved_revoked_at(user_id)
            .unwrap_or_else(|| self.now());
        let members = state.cloud_users.durable.clone();
        self.revoke_identity_credentials_locked(&mut state, user_id, revoked_at, members)
    }

    /// Revokes every member credential at once and never touches the Owner.
    ///
    /// Same single-lock, write-before-publish transaction as
    /// [`Self::revoke_user_sessions`]. Owner Sessions, Owner devices and Owner
    /// tickets are never in the affected set, so a wholesale member reset can
    /// never lock the Owner out, and a failed write changes nothing.
    pub fn revoke_member_sessions(&self) -> Result<()> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let revoked_at = self.now();
        let mut sessions = state.sessions.clone();
        sessions.retain(|_, session| session.cloud_user_id == CLOUD_OWNER_ID);
        let mut devices = state.devices.clone();
        for device in &mut devices {
            if device.cloud_user_id != CLOUD_OWNER_ID && device.revoked_at.is_none() {
                device.revoked_at = Some(revoked_at);
            }
        }
        let administrator = state.administrator_plaintext.clone();
        let members = state.cloud_users.durable.clone();
        self.replace_all(&mut state, &administrator, sessions, devices, members)?;
        state
            .tickets
            .retain(|ticket| ticket.cloud_user_id == CLOUD_OWNER_ID);
        Ok(())
    }

    /// Constant-time check that does not record a login attempt.
    ///
    /// The node channel uses this to reject the administrator token without
    /// sharing the login throttle or the administrator digest kind.
    pub fn is_administrator(&self, token: &str) -> bool {
        if !valid_token(token) {
            return false;
        }
        let state = self.state.lock().expect("session registry poisoned");
        let candidate = digest(b"loom-administrator-v1\0", token);
        bool::from(state.administrator.ct_eq(&candidate))
    }
    pub fn authenticate(&self, token: &str) -> Option<Arc<Session>> {
        if !valid_token(token) {
            return None;
        }
        let state = self.state.lock().expect("session registry poisoned");
        let session = state.sessions.get(&digest(b"loom-session-v1\0", token))?;
        self.live(&state, session).then(|| {
            session.last_used_at.store(self.now(), Ordering::Relaxed);
            session.clone()
        })
    }
    pub fn revoke(&self, session: &Session) -> Result<()> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let mut next = state.sessions.clone();
        next.retain(|_, stored| !std::ptr::eq(stored.as_ref(), session));
        let token = state.administrator_plaintext.clone();
        self.replace(&mut state, &token, next)
    }
    pub fn rotate(&self, administrator: &str) -> Result<()> {
        ensure!(valid_token(administrator), "invalid administrator token");
        let mut state = self.state.lock().expect("session registry poisoned");
        self.replace(&mut state, administrator, HashMap::new())?;
        state.generation += 1;
        state.attempts.clear();
        state.tickets.clear();
        Ok(())
    }
    /// Explicit Web disable revokes all Sessions durably but retains the Token.
    pub fn close(&self) -> Result<()> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let token = state.administrator_plaintext.clone();
        self.replace(&mut state, &token, HashMap::new())?;
        state.enabled = false;
        state.generation += 1;
        state.tickets.clear();
        Ok(())
    }
    /// Ordinary process shutdown ends streams/tickets, without altering disk.
    pub fn suspend(&self) {
        let mut state = self.state.lock().expect("session registry poisoned");
        state.enabled = false;
        state.generation += 1;
        state.tickets.clear();
        for session in state.sessions.values() {
            session.revoked.send_replace(true);
        }
    }
    pub fn enable(&self) {
        let mut state = self.state.lock().expect("session registry poisoned");
        state.enabled = true;
        for session in state.sessions.values() {
            session.revoked.send_replace(false);
        }
    }
    pub fn count(&self) -> usize {
        let state = self.state.lock().expect("session registry poisoned");
        state
            .sessions
            .values()
            .filter(|session| self.live(&state, session))
            .count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn login_with_device(
        sessions: &Sessions,
        administrator: &str,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        let generation = sessions
            .authorize_login(administrator)
            .map_err(DeviceLoginFailure::Login)?;
        sessions.issue_with_device(generation, new_token().unwrap(), claim)
    }

    // This pure owner covers credential state transitions; it deliberately has
    // no Core, files, sockets, timers or Runtime fixture.
    #[test]
    fn sessions_are_independent_revocable_expiring_and_do_not_survive_listener_close() {
        // The existing credential lifecycle owner also covers one-time ticket
        // expiry, per-identity ticket binding and the authorization-to-commit
        // race, without timeouts.
        let tickets = Arc::new(Sessions::new(&new_token().unwrap()).unwrap());
        // Refreshing the Desktop QR invalidates both the old QR and any pending
        // grant for it; the replacement remains usable.
        let qr = Sessions::new(&new_token().unwrap()).unwrap();
        let old = qr.login_ticket().unwrap();
        let stale = qr.authorize_ticket(&old).ok().unwrap();
        let replacement = qr.login_ticket().unwrap();
        assert!(qr.authorize_ticket(&old).is_err());
        assert!(qr.issue_ticket(stale, new_token().unwrap()).is_err());
        assert!(qr.authorize_ticket(&replacement).is_ok());

        // Verified web logins for the same subject can be in flight together.
        let first_ticket = tickets.login_ticket_for_user(CLOUD_OWNER_ID).unwrap();
        let first_grant = tickets.authorize_ticket(&first_ticket).ok().unwrap();
        let ticket = tickets.login_ticket_for_user(CLOUD_OWNER_ID).unwrap();
        assert_ne!(first_ticket, ticket);
        // The ticket decides the identity, and the grant exposes it read-only.
        assert_eq!(first_grant.user_id(), CLOUD_OWNER_ID);
        let (_, first_session) = tickets
            .issue_ticket(first_grant, new_token().unwrap())
            .ok()
            .unwrap();
        assert!(first_session.is_cloud_owner());
        // The redeemed ticket is gone for good; its sibling stays redeemable.
        assert!(tickets.authorize_ticket(&first_ticket).is_err());
        assert!(tickets.authorize_ticket(&ticket).is_ok());
        let left = tickets.authorize_ticket(&ticket).ok().unwrap();
        let right = tickets.authorize_ticket(&ticket).ok().unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let workers: Vec<_> = [left, right]
            .into_iter()
            .map(|grant| {
                let tickets = tickets.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    tickets.issue_ticket(grant, new_token().unwrap()).is_ok()
                })
            })
            .collect();
        assert_eq!(
            workers
                .into_iter()
                .map(|worker| usize::from(worker.join().unwrap()))
                .sum::<usize>(),
            1
        );
        assert_eq!(tickets.count(), 2);
        assert!(tickets.authorize_ticket(&ticket).is_err());
        let expired = tickets.login_ticket().unwrap();
        let grant = tickets.authorize_ticket(&expired).ok().unwrap();
        tickets
            .state
            .lock()
            .unwrap()
            .tickets
            .last_mut()
            .expect("the ticket just minted is the newest row")
            .expires_at = Instant::now();
        assert!(tickets.authorize_ticket(&expired).is_err());
        assert!(tickets.issue_ticket(grant, new_token().unwrap()).is_err());
        let before_rotation = tickets.login_ticket().unwrap();
        let grant = tickets.authorize_ticket(&before_rotation).ok().unwrap();
        tickets.rotate(&new_token().unwrap()).unwrap();
        assert!(tickets.authorize_ticket(&before_rotation).is_err());
        assert!(tickets.issue_ticket(grant, new_token().unwrap()).is_err());
        let before_close = tickets.login_ticket().unwrap();
        let grant = tickets.authorize_ticket(&before_close).ok().unwrap();
        tickets.close().unwrap();
        assert!(tickets.authorize_ticket(&before_close).is_err());
        assert!(tickets.issue_ticket(grant, new_token().unwrap()).is_err());
        assert!(tickets.login_ticket().is_err());

        // Same pure lifecycle owner: exact renewal boundaries use a controllable
        // wall clock, never a sleep or a test-only HTTP time override.
        use std::sync::atomic::{AtomicU64, Ordering};
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let stable_token = new_token().unwrap();
        let mut renewable = Sessions::new(&stable_token).unwrap();
        renewable.clock = clock;
        let renewable = Arc::new(renewable);
        let (bearer, live) = renewable.login(&stable_token).ok().unwrap();
        let original = live.expiry();
        assert_eq!(
            original - now.load(Ordering::SeqCst),
            milliseconds(SESSION_LIFETIME)
        );
        now.store(
            original - milliseconds(RENEWAL_WINDOW) - 1,
            Ordering::SeqCst,
        );
        assert_eq!(renewable.renew(&live).ok().unwrap()["expiresAt"], original);
        now.fetch_add(1, Ordering::SeqCst);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let (registry, live, barrier) = (renewable.clone(), live.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    registry.renew(&live).ok().unwrap()["expiresAt"]
                        .as_u64()
                        .unwrap()
                })
            })
            .collect();
        let expected = now.load(Ordering::SeqCst) + milliseconds(SESSION_LIFETIME);
        for worker in workers {
            assert_eq!(worker.join().unwrap(), expected);
        }
        assert!(Arc::ptr_eq(
            &renewable.authenticate(&bearer).unwrap(),
            &live
        ));
        assert_eq!(renewable.administrator_token(), stable_token);
        now.store(expected, Ordering::SeqCst);
        assert!(renewable.authenticate(&bearer).is_none());
        assert!(matches!(
            renewable.renew(&live),
            Err(LoginFailure::Unauthorized)
        ));
        let (_, reauthenticated) = renewable.login(&stable_token).ok().unwrap();
        renewable.revoke(&reauthenticated).unwrap();
        assert!(matches!(
            renewable.renew(&reauthenticated),
            Err(LoginFailure::Unauthorized)
        ));

        let administrator = new_token().unwrap();
        let sessions = Sessions::new(&administrator).unwrap();
        assert!(sessions.authenticate(&administrator).is_none());
        let (first_token, first) = sessions.login(&administrator).ok().unwrap();
        let (second_token, second) = sessions.login(&administrator).ok().unwrap();
        assert_ne!(first.client_id, second.client_id);
        assert_ne!(first_token, second_token);
        assert!(sessions.authenticate(&first_token).is_some());
        let (fork_token, fork) = sessions.fork(&first, new_token().unwrap()).ok().unwrap();
        assert_ne!(fork.client_id, first.client_id);
        assert_eq!(fork.expiry(), first.expiry());
        sessions.revoke(&fork).unwrap();
        assert!(sessions.authenticate(&fork_token).is_none());
        assert!(sessions.authenticate(&first_token).is_some());
        sessions.revoke(&first).unwrap();
        assert!(matches!(
            sessions.fork(&first, new_token().unwrap()),
            Err(LoginFailure::Unauthorized)
        ));
        assert!(*first.revoked.borrow());
        assert!(sessions.authenticate(&first_token).is_none());
        assert!(sessions.authenticate(&second_token).is_some());
        let replacement = new_token().unwrap();
        sessions.rotate(&replacement).unwrap();
        assert!(*second.revoked.borrow());
        assert!(sessions.authenticate(&second_token).is_none());
        assert!(matches!(
            sessions.login(&administrator),
            Err(LoginFailure::Unauthorized)
        ));
        let (expired_token, expired) = sessions.login(&replacement).ok().unwrap();
        drop(expired);
        let key = digest(b"loom-session-v1\0", &expired_token);
        sessions
            .state
            .lock()
            .unwrap()
            .sessions
            .get(&key)
            .unwrap()
            .expires_at
            .send_replace(0);
        assert!(sessions.authenticate(&expired_token).is_none());
        let (live_token, live) = sessions.login(&replacement).ok().unwrap();
        let generation = sessions.authorize_login(&replacement).ok().unwrap();
        sessions.rotate(&administrator).unwrap();
        assert!(matches!(
            sessions.issue(generation, new_token().unwrap()),
            Err(LoginFailure::Unauthorized)
        ));
        sessions.close().unwrap();
        assert!(*live.revoked.borrow());
        assert!(sessions.authenticate(&live_token).is_none());
        assert!(matches!(
            sessions.login(&replacement),
            Err(LoginFailure::Unauthorized)
        ));
        assert_eq!(sessions.count(), 0);
    }

    // Owns private-file commit/reopen failures; the pure lifecycle matrix above
    // cannot prove durability. No database, Core, socket or Runtime is started.
    #[test]
    fn authentication_reopen_preserves_renewals_and_never_resurrects_revocation() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let open = || Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        #[cfg(windows)]
        {
            // A restored file inherits the admitted parent's permissions. It
            // must be readable without rewriting credentials or repairing ACLs.
            let path = root.join(STORE_FILE);
            let bytes = serde_json::to_vec(&StoredAuth {
                version: 1,
                administrator_token: "a".repeat(64),
                sessions: Vec::new(),
                devices: Vec::new(),
                members: Vec::new(),
                reserved_members: Vec::new(),
            })
            .unwrap();
            std::fs::write(&path, &bytes).unwrap();
            assert!(open_private_read_file(&path).is_err());
            assert_eq!(
                stored_administrator_token(&root).unwrap().unwrap(),
                "a".repeat(64)
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            assert!(
                open_private_read_file(&path).is_err(),
                "read must leave the inherited ACL unchanged"
            );
        }
        let registry = open();
        let token = registry.administrator_token();
        let (bearer, session) = registry.login(&token).ok().unwrap();
        let ticket = registry.login_ticket().unwrap();
        now.store(
            session.expiry() - milliseconds(RENEWAL_WINDOW),
            Ordering::SeqCst,
        );
        let expiry = registry.renew(&session).ok().unwrap()["expiresAt"]
            .as_u64()
            .unwrap();
        let (first_closed, _) = registry.fork(&session, new_token().unwrap()).ok().unwrap();
        let mut candidate = first_closed.clone();
        for _ in 0..MAX_SESSIONS * 2 {
            now.fetch_add(1, Ordering::SeqCst);
            let parent = registry.authenticate(&candidate).unwrap();
            let (next, _) = registry.fork(&parent, new_token().unwrap()).ok().unwrap();
            candidate = next;
        }
        assert!(registry.authenticate(&first_closed).is_none());
        registry.suspend();
        drop(registry);
        // The previous persisted format has no activity timestamp. Upgrading
        // must retain its unexpired credentials instead of rejecting the store.
        let path = root.join(STORE_FILE);
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for entry in legacy["sessions"].as_array_mut().unwrap() {
            assert!(
                entry
                    .as_object_mut()
                    .unwrap()
                    .remove("lastUsedAt")
                    .is_some()
            );
        }
        std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let registry = Arc::new(open());
        assert_eq!(stored_administrator_token(&root).unwrap().unwrap(), token);
        let restored = registry.authenticate(&bearer).unwrap();
        assert_eq!(restored.client_id, session.client_id);
        assert_eq!(restored.expiry(), expiry);
        assert_eq!(registry.count(), MAX_SESSIONS);
        assert!(registry.authenticate(&first_closed).is_none());
        assert!(registry.authenticate(&candidate).is_some());
        assert!(registry.authorize_ticket(&ticket).is_err());
        let bytes = std::fs::read_to_string(root.join(STORE_FILE)).unwrap();
        assert!(!bytes.contains(&bearer));
        assert!(!bytes.contains(&ticket));
        now.store(expiry - milliseconds(RENEWAL_WINDOW), Ordering::SeqCst);
        let path = root.join(STORE_FILE);
        let backup = root.join("saved-auth");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(matches!(
            registry.renew(&restored),
            Err(LoginFailure::Storage(_))
        ));
        assert_eq!(restored.expiry(), expiry);
        assert!(registry.revoke(&restored).is_err());
        assert!(registry.close().is_err());
        assert!(registry.rotate(&new_token().unwrap()).is_err());
        assert!(matches!(
            registry.issue(0, new_token().unwrap()),
            Err(LoginFailure::Storage(_))
        ));
        assert_eq!(registry.count(), MAX_SESSIONS);
        assert!(registry.authenticate(&candidate).is_some());
        assert!(registry.authenticate(&bearer).is_some());
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(backup, &path).unwrap();
        // Both lock orders are legal: renew can commit before logout, but no
        // order may restore a revoked Session after this registry is reopened.
        let barrier = Arc::new(std::sync::Barrier::new(2));
        std::thread::scope(|scope| {
            let registry = &registry;
            let restored = &restored;
            let barrier = &barrier;
            scope.spawn(move || {
                barrier.wait();
                let _ = registry.renew(restored);
            });
            scope.spawn(move || {
                barrier.wait();
                registry.revoke(restored).unwrap();
            });
        });
        assert!(registry.authenticate(&bearer).is_none());
        drop(registry);
        let registry = open();
        assert!(registry.authenticate(&bearer).is_none());
        let (expired, live) = registry.login(&token).ok().unwrap();
        now.store(live.expiry(), Ordering::SeqCst);
        drop(registry);
        let registry = open();
        assert!(registry.authenticate(&expired).is_none());
        let (closed, _) = registry.login(&token).ok().unwrap();
        registry.close().unwrap();
        drop(registry);
        let registry = open();
        assert!(registry.authenticate(&closed).is_none());
        assert_eq!(registry.administrator_token(), token);
        let (rotated, _) = registry.login(&token).ok().unwrap();
        let replacement = new_token().unwrap();
        registry.rotate(&replacement).unwrap();
        drop(registry);
        let registry = open();
        assert_eq!(registry.administrator_token(), replacement);
        assert!(registry.authenticate(&rotated).is_none());
        assert!(registry.authorize_login(&token).is_err());
        drop(registry);
        for bytes in [
            b"{broken".to_vec(),
            vec![b' '; 65537],
            serde_json::to_vec(&StoredAuth {
                version: 3,
                administrator_token: replacement.clone(),
                sessions: Vec::new(),
                devices: Vec::new(),
                members: Vec::new(),
                reserved_members: Vec::new(),
            })
            .unwrap(),
        ] {
            // Match credential I/O policy when constructing invalid-content fixtures.
            write_store_file(&path, &bytes).unwrap();
            let error = Sessions::open(&root, None)
                .err()
                .expect("invalid content must fail");
            assert_eq!(
                error.downcast_ref::<AuthStoreFailure>(),
                Some(&AuthStoreFailure::Content)
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn login_admission_bounds_attempts_sessions_and_malformed_credentials() {
        let administrator = new_token().unwrap();
        for invalid in ["", "x", &"g".repeat(64), &"a".repeat(63)] {
            assert!(Sessions::new(invalid).is_err());
        }
        let sessions = Sessions::new(&administrator).unwrap();
        for _ in 0..LOGIN_ATTEMPTS {
            assert!(matches!(
                sessions.login("bad"),
                Err(LoginFailure::Unauthorized)
            ));
        }
        assert!(matches!(
            sessions.login(&administrator),
            Err(LoginFailure::Throttled)
        ));
        sessions.state.lock().unwrap().attempts.clear();
        // A closed tab releases its request/SSE Arc, but its persisted Bearer
        // must still reopen. Repeating beyond the cap owns the accumulation bug.
        let mut reopened = Sessions::new(&administrator).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        reopened.clock = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let pinned = reopened.login(&administrator).ok().unwrap();
        let (mut candidate, _) = reopened.login(&administrator).ok().unwrap();
        let oldest_closed = candidate.clone();
        for index in 0..MAX_SESSIONS * 3 {
            now.fetch_add(1, Ordering::SeqCst);
            let parent = reopened.authenticate(&candidate).unwrap();
            let child = reopened.fork(&parent, new_token().unwrap());
            assert!(
                child.is_ok(),
                "closed tab reopen {index} exhausted Sessions"
            );
            let (token, session) = child.ok().unwrap();
            assert_ne!(session.client_id, parent.client_id);
            assert_eq!(session.expiry(), parent.expiry());
            candidate = token;
            assert!(reopened.count() <= MAX_SESSIONS);
            assert!(reopened.authenticate(&pinned.0).is_some());
            assert!(!*pinned.1.revoked.borrow());
        }
        assert_eq!(reopened.count(), MAX_SESSIONS);
        assert!(reopened.authenticate(&oldest_closed).is_none());
        assert!(
            reopened.login(&administrator).is_ok(),
            "correct long Token can also reclaim an idle slot"
        );
        assert!(reopened.authenticate(&pinned.0).is_some());
        // Cardinality is the property being tested; avoid waiting for rate windows.
        let shared = DeviceClaim {
            id: Some(new_token().unwrap()),
            label: Some("capacity".to_owned()),
        };
        let mut active = Vec::new();
        for _ in 0..MAX_SESSIONS {
            sessions.state.lock().unwrap().attempts.clear();
            active.push(
                login_with_device(&sessions, &administrator, shared.clone())
                    .ok()
                    .unwrap(),
            );
        }
        assert!(matches!(
            login_with_device(&sessions, &administrator, shared),
            Err(DeviceLoginFailure::Login(LoginFailure::Capacity))
        ));
        // A verified editor reauthenticates by replacing its own Session, even
        // when other tabs occupy every remaining slot.
        let first = sessions
            .state
            .lock()
            .unwrap()
            .sessions
            .values()
            .next()
            .unwrap()
            .clone();
        let (replacement_token, replacement) =
            sessions.issue(0, first.client_id.clone()).ok().unwrap();
        assert!(*first.revoked.borrow());
        assert_eq!(sessions.count(), MAX_SESSIONS);
        assert_eq!(replacement.client_id, first.client_id);
        assert!(sessions.authenticate(&replacement_token).is_some());
    }

    // Owns the fixed cloud roster admission: only bounded, distinct member rows
    // from the LOOM_CLOUD_USERS shape are ever visible.
    #[test]
    fn cloud_users_parse_admits_only_bounded_member_entries() {
        let token = "c".repeat(64);
        let users = CloudUsers::parse(&format!(
            "boba={token},owner={token},bad id={token},no-token,short={}",
            "a".repeat(63)
        ));
        assert_eq!(users.members.len(), 1);
        assert_eq!(users.members[0].id, "boba");
        assert_eq!(users.members[0].display_name, "boba");
        assert_eq!(users.members[0].role, CloudRole::Member);
        // The configured Token text grants nothing any more: it only bounded and
        // de-duplicated the row, and no method resolves it to an identity.
        assert!(users.find("boba").is_some());
        assert!(users.find(CLOUD_OWNER_ID).is_none());
        // Duplicate identifiers keep the first entry; the roster stays small.
        let duplicates = CloudUsers::parse(&format!("boba={token},boba={token}"));
        assert_eq!(duplicates.members.len(), 1);
        assert_eq!(CloudUsers::parse("").members.len(), 0);
    }

    // Owns the identity of the login boundary: only the Host Token is a password
    // credential, and a Session keeps the identity it was issued for.
    #[test]
    fn cloud_login_admits_only_the_host_token_and_forks_preserve_identity() {
        let administrator = new_token().unwrap();
        let member_token = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("boba={member_token}"));
        let sessions = Sessions::new_with_cloud_users(&administrator, cloud).unwrap();
        let owner = sessions.authorize_cloud_login(&administrator).ok().unwrap();
        assert_eq!(owner.user, CloudUsers::owner());
        // A configured member Token is retired: it names a roster row and nothing
        // else, so the old environment token can no longer log in at all.
        assert!(sessions.authorize_cloud_login(&member_token).is_err());
        assert!(
            sessions
                .authorize_cloud_login(&new_token().unwrap())
                .is_err()
        );
        // The gateway passes the identity it verified; issuance binds it verbatim.
        let member = sessions
            .find_cloud_user("boba")
            .expect("configured member row");
        assert_eq!(member.role, CloudRole::Member);
        let (_, owner_session) = sessions
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        assert_eq!(owner_session.cloud_user_id, CLOUD_OWNER_ID);
        assert!(owner_session.is_cloud_owner());
        let (member_bearer, member_session) = sessions
            .issue_cloud(owner.generation, new_token().unwrap(), &member)
            .ok()
            .unwrap();
        assert_eq!(member_session.cloud_user_id, "boba");
        assert!(!member_session.is_cloud_owner());
        assert_eq!(sessions.cloud_user(&member_session).id, "boba");
        let roster = sessions.cloud_users();
        assert_eq!(roster.len(), 2);
        assert_eq!(roster[0], CloudUsers::owner());
        assert_eq!(roster[1].id, "boba");
        assert_eq!(
            sessions.find_cloud_user("boba").unwrap().role,
            CloudRole::Member
        );
        assert_eq!(
            sessions.find_cloud_user(CLOUD_OWNER_ID).unwrap(),
            CloudUsers::owner()
        );
        assert!(sessions.find_cloud_user("ghost").is_none());
        let (_, fork) = sessions
            .fork(&member_session, new_token().unwrap())
            .ok()
            .unwrap();
        assert_eq!(fork.cloud_user_id, "boba");
        assert!(sessions.authenticate(&member_bearer).is_some());
    }

    // Owns the durability of the cloud identity: persisted Sessions reopen
    // with it, and stores written before multi-user simulation reopen as Owner.
    #[test]
    fn stored_sessions_reopen_with_cloud_identity_and_legacy_as_owner() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-cloud-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let member_token = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("boba={member_token}"));
        let registry = Sessions::open_with_cloud_users(&root, None, cloud.clone()).unwrap();
        let administrator = registry.administrator_token();
        let (owner_bearer, _) = registry.login(&administrator).ok().unwrap();
        let generation = registry
            .authorize_cloud_login(&administrator)
            .ok()
            .unwrap()
            .generation;
        // The configured member Token no longer logs in; the gateway's verified
        // identity is what issuance binds.
        assert!(registry.authorize_cloud_login(&member_token).is_err());
        let member = registry
            .find_cloud_user("boba")
            .expect("configured member row");
        let (member_bearer, _) = registry
            .issue_cloud(generation, new_token().unwrap(), &member)
            .ok()
            .unwrap();
        drop(registry);
        let reopened = Sessions::open_with_cloud_users(&root, None, cloud).unwrap();
        let restored = reopened.authenticate(&member_bearer).unwrap();
        assert_eq!(restored.cloud_user_id, "boba");
        assert_eq!(reopened.cloud_user(&restored).id, "boba");
        // A store written before the cloud identity existed reopens as Owner.
        let path = root.join(STORE_FILE);
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for entry in legacy["sessions"].as_array_mut().unwrap() {
            assert!(
                entry
                    .as_object_mut()
                    .unwrap()
                    .remove("cloudUserId")
                    .is_some()
            );
        }
        std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let reopened = Sessions::open_with_cloud_users(&root, None, CloudUsers::default()).unwrap();
        let restored = reopened.authenticate(&member_bearer).unwrap();
        assert_eq!(restored.cloud_user_id, CLOUD_OWNER_ID);
        assert!(restored.is_cloud_owner());
        drop(restored);
        let restored = reopened.authenticate(&owner_bearer).unwrap();
        assert_eq!(restored.cloud_user_id, CLOUD_OWNER_ID);
        assert!(reopened.find_cloud_user("boba").is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the forward migration of the private document: a hand-built v1 store
    // opens with legacy credentials live, then the first login writes v2 with
    // device rows while the legacy Session keeps an empty device id.
    #[test]
    fn v1_store_migrates_forward_to_v2_with_legacy_credentials_live() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-v1-forward-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let administrator = new_token().unwrap();
        let legacy_bearer = new_token().unwrap();
        let legacy_client = new_token().unwrap();
        let legacy_last_used = now.load(Ordering::SeqCst) - 5_000;
        let legacy = StoredAuthV1 {
            version: 1,
            administrator_token: administrator.clone(),
            sessions: vec![StoredSessionV1 {
                digest: digest(b"loom-session-v1\0", &legacy_bearer),
                client_id: legacy_client.clone(),
                expires_at: now.load(Ordering::SeqCst) + milliseconds(SESSION_LIFETIME),
                last_used_at: legacy_last_used,
                cloud_user_id: CLOUD_OWNER_ID.to_owned(),
            }],
        };
        let path = root.join(STORE_FILE);
        write_store_file(&path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let restored = registry.authenticate(&legacy_bearer).unwrap();
        assert_eq!(restored.client_id, legacy_client);
        assert!(restored.device_id.is_empty());
        let device = new_token().unwrap();
        let (new_bearer, session) = login_with_device(
            &registry,
            &administrator,
            DeviceClaim {
                id: Some(device.clone()),
                label: Some("  Phone  ".to_owned()),
            },
        )
        .ok()
        .unwrap();
        assert_eq!(session.device_id, device);
        drop(registry);

        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(stored["version"], 2);
        assert_eq!(stored["devices"].as_array().unwrap().len(), 1);
        assert_eq!(stored["devices"][0]["id"], device.as_str());
        assert_eq!(stored["devices"][0]["label"], "Phone");
        assert_eq!(stored["devices"][0]["revokedAt"], serde_json::Value::Null);
        let entries = stored["sessions"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        let legacy_entry = entries
            .iter()
            .find(|entry| entry["clientId"] == legacy_client.as_str())
            .unwrap();
        assert_eq!(legacy_entry["deviceId"], "");
        assert_eq!(legacy_entry["lastUsedAt"], now.load(Ordering::SeqCst));
        let new_entry = entries
            .iter()
            .find(|entry| entry["clientId"] == session.client_id.as_str())
            .unwrap();
        assert_eq!(new_entry["deviceId"], device.as_str());

        // Reopen the same v2 document: both the legacy and bound credentials stay live.
        let reopened = Sessions::open_with_clock(&root, None, clock).unwrap();
        let legacy = reopened.authenticate(&legacy_bearer).unwrap();
        assert_eq!(legacy.client_id, restored.client_id);
        assert!(legacy.device_id.is_empty());
        let bound = reopened.authenticate(&new_bearer).unwrap();
        assert_eq!(bound.device_id, device);
        assert_eq!(reopened.count(), 2);
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the explicit rollback: v2 with devices and a revoked row rewrites an
    // exact v1 document (no devices/deviceId), and every live Session survives.
    #[test]
    fn v2_downgrade_rewrites_v1_before_the_old_binary_starts() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-v2-down-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let administrator = registry.administrator_token();
        let a_id = new_token().unwrap();
        let a_claim = DeviceClaim {
            id: Some(a_id.clone()),
            label: Some("Phone A".to_owned()),
        };
        let (a1_token, a1) = login_with_device(&registry, &administrator, a_claim.clone())
            .ok()
            .unwrap();
        let (a2_token, _) = login_with_device(&registry, &administrator, a_claim)
            .ok()
            .unwrap();
        let b_id = new_token().unwrap();
        let (b_token, _) = login_with_device(
            &registry,
            &administrator,
            DeviceClaim {
                id: Some(b_id.clone()),
                label: Some("Phone B".to_owned()),
            },
        )
        .ok()
        .unwrap();
        let revoked = registry.revoke_device(&a1, &b_id).unwrap();
        assert_eq!(revoked.device_id, b_id);
        assert!(registry.authenticate(&b_token).is_none());
        assert!(registry.authenticate(&a1_token).is_some());
        assert!(registry.authenticate(&a2_token).is_some());
        registry.downgrade().unwrap();

        let path = root.join(STORE_FILE);
        let bytes = std::fs::read(&path).unwrap();
        let document: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(document["version"], 1);
        assert!(document.get("devices").is_none());
        let entries = document["sessions"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|entry| entry.get("deviceId").is_none()));
        // The strict v1 reader shape proves the rollback document has no v2 keys.
        let v1: StoredAuthV1 = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v1.version, 1);
        assert_eq!(v1.sessions.len(), 2);
        drop(registry);

        let reopened = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        assert!(reopened.authenticate(&b_token).is_none());
        let restored = reopened.authenticate(&a1_token).unwrap();
        assert!(restored.device_id.is_empty());
        assert!(reopened.authenticate(&a2_token).is_some());
        assert!(reopened.devices(&restored).is_empty());
        let (_, session) = login_with_device(
            &reopened,
            &administrator,
            DeviceClaim {
                id: Some(new_token().unwrap()),
                label: Some("after rollback".to_owned()),
            },
        )
        .ok()
        .unwrap();
        let device = session.device_id.clone();
        assert!(!device.is_empty());
        drop(reopened);
        let document: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(document["version"], 2);
        assert_eq!(
            document["devices"].as_array().unwrap()[0]["id"],
            device.as_str()
        );

        // The operational rollback helper does not need a running Sessions
        // instance: it rewrites the same v2 file to the strict v1 shape.
        assert!(downgrade_store_to_v1(&root).unwrap());
        let bytes = std::fs::read(&path).unwrap();
        let rolled_back: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(rolled_back["version"], 1);
        assert!(rolled_back.get("devices").is_none());
        assert!(
            rolled_back["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .all(|entry| entry.get("deviceId").is_none())
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the single-lock revocation transaction: all of one device's Sessions
    // die (watch + reopen), other devices stay live, and the row stays revoked.
    #[test]
    fn revoking_a_device_kills_all_its_sessions_and_never_resurrects_them() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-device-revoke-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let administrator = registry.administrator_token();
        let a_id = new_token().unwrap();
        let claim = DeviceClaim {
            id: Some(a_id.clone()),
            label: Some("Phone A".to_owned()),
        };
        let (a1_token, a1) = login_with_device(&registry, &administrator, claim.clone())
            .ok()
            .unwrap();
        let (a2_token, a2) = login_with_device(&registry, &administrator, claim)
            .ok()
            .unwrap();
        let (b_token, b_session) = login_with_device(
            &registry,
            &administrator,
            DeviceClaim {
                id: Some(new_token().unwrap()),
                label: Some("Phone B".to_owned()),
            },
        )
        .ok()
        .unwrap();
        let paired_at = registry
            .devices(&b_session)
            .into_iter()
            .find(|device| device.id == a_id)
            .unwrap()
            .paired_at;
        assert_eq!(a1.device_id, a_id);
        assert_eq!(a2.device_id, a_id);
        assert!(!*a1.revoked.borrow());

        let revoked = registry.revoke_device(&b_session, &a_id).unwrap();
        assert_eq!(revoked.device_id, a_id);
        assert!(revoked.revoked_at >= paired_at);
        assert!(*a1.revoked.borrow());
        assert!(*a2.revoked.borrow());
        assert!(!*b_session.revoked.borrow());
        assert!(registry.authenticate(&a1_token).is_none());
        assert!(registry.authenticate(&a2_token).is_none());
        assert!(registry.authenticate(&b_token).is_some());
        let listed = registry.devices(&b_session);
        let a = listed.iter().find(|device| device.id == a_id).unwrap();
        assert_eq!(a.revoked_at, Some(revoked.revoked_at));
        assert!(!a.online);
        let b = listed
            .iter()
            .find(|device| device.id == b_session.device_id)
            .unwrap();
        assert_eq!(b.revoked_at, None);
        assert!(b.online);
        drop(registry);

        let reopened = Sessions::open_with_clock(&root, None, clock).unwrap();
        assert!(reopened.authenticate(&a1_token).is_none());
        assert!(reopened.authenticate(&a2_token).is_none());
        let b = reopened.authenticate(&b_token).unwrap();
        let a = reopened
            .devices(&b)
            .into_iter()
            .find(|device| device.id == a_id)
            .unwrap();
        assert_eq!(a.revoked_at, Some(revoked.revoked_at));
        assert!(!a.online);
        assert_eq!(reopened.count(), 1);
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the revoked-device login fence: both password and ticket issuance
    // refuse a revoked id without creating a Session or clearing the ticket.
    #[test]
    fn revoked_device_ids_are_rejected_for_password_and_ticket_login() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-device-fence-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let registry = Sessions::open(&root, None).unwrap();
        let administrator = registry.administrator_token();
        let device = new_token().unwrap();
        let (_, session) = login_with_device(
            &registry,
            &administrator,
            DeviceClaim {
                id: Some(device.clone()),
                label: Some("Phone".to_owned()),
            },
        )
        .ok()
        .unwrap();
        registry.revoke_device(&session, &device).unwrap();
        assert_eq!(registry.count(), 0);
        let owner = CloudUsers::owner();
        let refused = registry.issue_cloud_with_device(
            0,
            new_token().unwrap(),
            &owner,
            DeviceClaim {
                id: Some(device.clone()),
                label: Some("Phone".to_owned()),
            },
        );
        assert!(matches!(refused, Err(DeviceLoginFailure::Revoked)));
        let ticket = registry.login_ticket().unwrap();
        let grant = registry.authorize_ticket(&ticket).unwrap();
        let refused = registry.issue_ticket_with_device(
            grant,
            new_token().unwrap(),
            DeviceClaim {
                id: Some(device.clone()),
                label: Some("Phone".to_owned()),
            },
        );
        assert!(matches!(refused, Err(DeviceLoginFailure::Revoked)));
        assert_eq!(registry.count(), 0);
        assert!(registry.authorize_ticket(&ticket).is_ok());
        let fresh = new_token().unwrap();
        let (_, session) = login_with_device(
            &registry,
            &administrator,
            DeviceClaim {
                id: Some(fresh.clone()),
                label: Some("Phone".to_owned()),
            },
        )
        .ok()
        .unwrap();
        assert_eq!(session.device_id, fresh);
        assert_eq!(registry.count(), 1);
        let listed = registry.devices(&session);
        assert_eq!(listed.len(), 2);
        assert!(
            listed
                .iter()
                .any(|row| row.id == device && row.revoked_at.is_some() && !row.online)
        );
        drop(registry);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the pure visibility/revocation gate: Owner sees and may revoke all,
    // a member sees/revokes only its own identity, and forbidden==unknown.
    #[test]
    fn device_visibility_and_revocation_are_scoped_to_owner_or_same_member() {
        let administrator = new_token().unwrap();
        let member_token = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("alice={member_token}"));
        let registry = Sessions::new_with_cloud_users(&administrator, cloud).unwrap();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        // The configured member Token no longer logs in; its identity is a roster
        // row the gateway hands to issuance.
        assert!(registry.authorize_cloud_login(&member_token).is_err());
        let member = registry
            .find_cloud_user("alice")
            .expect("configured member row");
        let owner_device = new_token().unwrap();
        let (owner_token, owner_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &owner.user,
                DeviceClaim {
                    id: Some(owner_device.clone()),
                    label: Some("Owner desktop".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let member_device = new_token().unwrap();
        let member_other = new_token().unwrap();
        let (member_token_one, member_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &member,
                DeviceClaim {
                    id: Some(member_device.clone()),
                    label: Some("Alice phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let (member_token_two, _) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &member,
                DeviceClaim {
                    id: Some(member_other.clone()),
                    label: Some("Alice tablet".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let owner_list = registry.devices(&owner_session);
        assert_eq!(owner_list.len(), 3);
        let member_list = registry.devices(&member_session);
        assert_eq!(member_list.len(), 2);
        assert!(
            member_list
                .iter()
                .all(|device| device.cloud_user_id == "alice")
        );
        assert!(!member_list.iter().any(|device| device.id == owner_device));
        assert!(matches!(
            registry.revoke_device(&member_session, &owner_device),
            Err(DeviceRevokeFailure::NotFound)
        ));
        assert!(matches!(
            registry.revoke_device(&member_session, &new_token().unwrap()),
            Err(DeviceRevokeFailure::NotFound)
        ));
        assert!(registry.authenticate(&owner_token).is_some());
        assert!(
            registry
                .devices(&owner_session)
                .iter()
                .find(|device| device.id == owner_device)
                .is_some_and(|device| device.revoked_at.is_none())
        );
        // Owner may revoke a member's device; a member may revoke its own.
        assert!(
            registry
                .revoke_device(&owner_session, &member_other)
                .is_ok()
        );
        assert!(registry.authenticate(&member_token_two).is_none());
        assert!(
            registry
                .revoke_device(&member_session, &member_device)
                .is_ok()
        );
        assert!(registry.authenticate(&member_token_one).is_none());
        assert!(registry.authenticate(&owner_token).is_some());
        let listed = registry.devices(&owner_session);
        assert!(
            listed
                .iter()
                .find(|device| device.id == member_other)
                .is_some_and(|device| device.revoked_at.is_some())
        );
        assert!(
            listed
                .iter()
                .find(|device| device.id == member_device)
                .is_some_and(|device| device.revoked_at.is_some())
        );
    }

    // Owns the device bound: 16 rows maximum. New devices first evict the
    // oldest revoked row, then the oldest inactive non-revoked row; a full set
    // of live non-revoked devices remains a real capacity refusal.
    #[test]
    fn device_registry_is_bounded_and_revoked_rows_age_out_first() {
        let administrator = new_token().unwrap();
        let registry = Sessions::new(&administrator).unwrap();
        let mut issued = Vec::new();
        for index in 0..MAX_DEVICES {
            let (token, session) = registry
                .issue_with_device(
                    0,
                    new_token().unwrap(),
                    DeviceClaim {
                        id: Some(new_token().unwrap()),
                        label: Some(format!("device-{index}")),
                    },
                )
                .ok()
                .unwrap();
            issued.push((token, session));
        }
        assert_eq!(registry.devices(&issued[0].1).len(), MAX_DEVICES);
        assert!(matches!(
            registry.issue_with_device(0, new_token().unwrap(), DeviceClaim::default()),
            Err(DeviceLoginFailure::Login(LoginFailure::Capacity))
        ));
        assert_eq!(registry.devices(&issued[0].1).len(), MAX_DEVICES);
        assert_eq!(registry.count(), MAX_DEVICES);

        let first = issued[0].1.device_id.clone();
        registry.revoke(&issued[0].1).unwrap();
        let (_, replacement) = registry
            .issue_with_device(0, new_token().unwrap(), DeviceClaim::default())
            .ok()
            .unwrap();
        assert_eq!(registry.devices(&replacement).len(), MAX_DEVICES);
        assert!(
            !registry
                .devices(&replacement)
                .iter()
                .any(|device| device.id == first)
        );

        let second = issued[1].1.device_id.clone();
        let third = issued[2].1.device_id.clone();
        registry.revoke_device(&replacement, &second).unwrap();
        assert!(registry.authenticate(&issued[1].0).is_none());
        registry.revoke(&issued[2].1).unwrap();
        let (_, latest) = registry
            .issue_with_device(0, new_token().unwrap(), DeviceClaim::default())
            .ok()
            .unwrap();
        let listed = registry.devices(&latest);
        assert_eq!(listed.len(), MAX_DEVICES);
        // The revoked row is older than the merely logged-out row, so it is the
        // first one aged out; the non-revoked inactive row stays visible.
        assert!(!listed.iter().any(|device| device.id == second));
        assert!(
            listed
                .iter()
                .find(|device| device.id == third)
                .is_some_and(|device| device.revoked_at.is_none())
        );
        assert!(listed.iter().any(|device| device.id == latest.device_id));

        // Even if every remaining row is revoked, a new login always has an
        // eviction candidate and cannot be permanently locked out.
        let remaining = registry
            .devices(&latest)
            .into_iter()
            .map(|device| device.id)
            .collect::<Vec<_>>();
        for device in remaining {
            let _ = registry.revoke_device(&latest, &device);
        }
        assert!(
            registry
                .issue_with_device(0, new_token().unwrap(), DeviceClaim::default())
                .is_ok()
        );
    }

    // Owns v2 content admission: bad versions, labels, revoke timestamps,
    // dangling Session device ids, duplicate rows and over-cap lists fail closed.
    #[test]
    fn v2_schema_rejects_malformed_devices_and_dangling_session_bindings() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-v2-schema-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let administrator = new_token().unwrap();
        let bearer = new_token().unwrap();
        let client = new_token().unwrap();
        let device = new_token().unwrap();
        let now = wall_clock();
        let baseline = serde_json::json!({
            "version": 2,
            "administratorToken": administrator,
            "sessions": [{
                "digest": serde_json::to_value(digest(b"loom-session-v1\0", &bearer)).unwrap(),
                "clientId": client,
                "expiresAt": now + milliseconds(SESSION_LIFETIME),
                "lastUsedAt": now,
                "cloudUserId": CLOUD_OWNER_ID,
                "deviceId": device,
            }],
            "devices": [{
                "id": device,
                "label": "Phone",
                "cloudUserId": CLOUD_OWNER_ID,
                "pairedAt": now,
                "lastUsedAt": now,
                "revokedAt": serde_json::Value::Null,
            }],
        });
        let path = root.join(STORE_FILE);
        write_store_file(&path, &serde_json::to_vec(&baseline).unwrap()).unwrap();
        assert!(Sessions::open(&root, None).is_ok());

        let mut invalid = Vec::new();
        let mut document = baseline.clone();
        document["version"] = serde_json::json!(3);
        invalid.push(document);
        let mut document = baseline.clone();
        document["devices"][0]["label"] = serde_json::json!("x".repeat(DEVICE_LABEL_MAX + 1));
        invalid.push(document);
        let mut document = baseline.clone();
        document["devices"][0]["label"] = serde_json::json!("   ");
        invalid.push(document);
        let mut document = baseline.clone();
        document["devices"][0]["revokedAt"] = serde_json::json!(now.saturating_sub(1));
        invalid.push(document);
        let mut document = baseline.clone();
        document["sessions"][0]["deviceId"] = serde_json::json!(new_token().unwrap());
        invalid.push(document);
        let mut document = baseline.clone();
        let duplicate = document["devices"][0].clone();
        document["devices"].as_array_mut().unwrap().push(duplicate);
        invalid.push(document);
        let mut document = baseline.clone();
        let copied = document["devices"][0].clone();
        for index in 0..MAX_DEVICES {
            let mut row = copied.clone();
            row["id"] = serde_json::json!(new_token().unwrap());
            row["label"] = serde_json::json!(format!("device-{index}"));
            document["devices"].as_array_mut().unwrap().push(row);
        }
        invalid.push(document);
        for document in invalid {
            write_store_file(&path, &serde_json::to_vec(&document).unwrap()).unwrap();
            let error = Sessions::open(&root, None)
                .err()
                .expect("invalid v2 content must fail");
            assert_eq!(
                error.downcast_ref::<AuthStoreFailure>(),
                Some(&AuthStoreFailure::Content)
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the Owner-authorized account lifecycle without files: creation
    // registers an identity but hands out no credential, the roster and issuance
    // see the account, every fixed identity is refused, and deletion reserves it.
    #[test]
    fn owner_creates_members_without_credentials_and_deletes_them() {
        let administrator = new_token().unwrap();
        let configured = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("carol={configured}"));
        let registry = Sessions::new_with_cloud_users(&administrator, cloud).unwrap();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (owner_bearer, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        // A configured Token is not a login credential any more; the roster row is
        // the identity, and the gateway passes it to issuance after verification.
        assert!(registry.authorize_cloud_login(&configured).is_err());
        let carol = registry
            .find_cloud_user("carol")
            .expect("configured member row");
        let (carol_bearer, carol_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &carol)
            .ok()
            .unwrap();

        // Only a live Owner Session may manage accounts.
        assert_eq!(
            registry
                .create_cloud_member(&carol_session, "dave", Some("Dave"))
                .unwrap_err(),
            CloudMemberFailure::Forbidden
        );
        assert_eq!(
            registry
                .delete_cloud_member(&carol_session, "carol")
                .unwrap_err(),
            CloudMemberFailure::Forbidden
        );

        let created = registry
            .create_cloud_member(&owner_session, "dave", Some("  Dave  "))
            .ok()
            .unwrap();
        assert_eq!(created.user.id, "dave");
        assert_eq!(created.user.display_name, "Dave");
        assert_eq!(created.user.role, CloudRole::Member);
        // Creation mints nothing: no value comes back that could be replayed as a
        // credential, and no login path resolves one.
        assert!(created.token.is_empty());
        assert!(!valid_token(&created.token));
        assert!(created.created_at > 0);
        let dave = registry
            .find_cloud_user("dave")
            .expect("created member row");
        assert_eq!(dave.role, CloudRole::Member);
        let roster = registry.cloud_users();
        assert_eq!(
            roster
                .iter()
                .map(|user| user.id.as_str())
                .collect::<Vec<_>>(),
            [CLOUD_OWNER_ID, "carol", "dave"]
        );
        assert_eq!(
            registry.find_cloud_user("dave").unwrap().display_name,
            "Dave"
        );
        let projected = serde_json::to_string(&roster).unwrap();
        // Neither the Host Token nor the retired configured Token can leak through
        // a roster projection, and the creation receipt stays redacted.
        assert!(!projected.contains(&configured));
        assert!(!projected.contains(&administrator));
        assert!(format!("{created:?}").contains("<redacted>"));
        let (dave_bearer, dave_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &dave,
                DeviceClaim {
                    id: Some(new_token().unwrap()),
                    label: Some("Dave phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        assert_eq!(registry.cloud_user(&dave_session).display_name, "Dave");
        assert_eq!(registry.devices(&dave_session).len(), 1);
        assert!(registry.authenticate(&dave_bearer).is_some());

        // Identities the process configuration owns are never runtime-managed.
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, CLOUD_OWNER_ID, None)
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "carol", None)
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        // Malformed ids and labels stay small refusals, before any lookup.
        for invalid in [
            "",
            "Dave",
            "dave dave",
            &"d".repeat(CLOUD_USER_ID_LIMIT + 1),
        ] {
            assert_eq!(
                registry
                    .create_cloud_member(&owner_session, invalid, None)
                    .unwrap_err(),
                CloudMemberFailure::Invalid
            );
        }
        let long_label = "x".repeat(DEVICE_LABEL_MAX + 1);
        for label in [Some("   "), Some(long_label.as_str())] {
            assert_eq!(
                registry
                    .create_cloud_member(&owner_session, "frank", label)
                    .unwrap_err(),
                CloudMemberFailure::Invalid
            );
        }
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "dave", None)
                .unwrap_err(),
            CloudMemberFailure::Duplicate
        );

        // Deletion invalidates the member, its Sessions and its devices only.
        let removed = registry
            .delete_cloud_member(&owner_session, "dave")
            .ok()
            .unwrap();
        assert_eq!(removed.user_id, "dave");
        assert!(removed.revoked_at > 0);
        assert_eq!(removed.sessions_removed, 1);
        assert_eq!(removed.devices_revoked, 1);
        assert!(*dave_session.revoked.borrow());
        assert!(registry.authenticate(&dave_bearer).is_none());
        assert!(registry.authorize_cloud_login(&created.token).is_err());
        assert!(registry.authenticate(&owner_bearer).is_some());
        assert!(registry.authenticate(&carol_bearer).is_some());
        assert!(
            registry
                .devices(&carol_session)
                .iter()
                .all(|device| device.revoked_at.is_none())
        );
        assert!(registry.find_cloud_user("dave").is_none());
        assert_eq!(
            registry
                .cloud_users()
                .iter()
                .map(|user| user.id.as_str())
                .collect::<Vec<_>>(),
            [CLOUD_OWNER_ID, "carol"]
        );
        // The reserved id is never handed to another account.
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "dave", Some("Dave II"))
                .unwrap_err(),
            CloudMemberFailure::Reserved
        );
        // A retried deletion of an already-reserved id is not a refusal: the same
        // tombstone time comes back, nothing new is reserved, and the credential
        // sweep reports that it had nothing left to revoke.
        let retried = registry
            .delete_cloud_member(&owner_session, "dave")
            .ok()
            .unwrap();
        assert_eq!(retried.user_id, "dave");
        assert_eq!(retried.revoked_at, removed.revoked_at);
        assert_eq!(retried.sessions_removed, 0);
        assert_eq!(retried.devices_revoked, 0);
        assert_eq!(
            registry
                .state
                .lock()
                .unwrap()
                .cloud_users
                .durable
                .reserved
                .len(),
            1
        );
        assert_eq!(
            registry
                .delete_cloud_member(&owner_session, "nobody")
                .unwrap_err(),
            CloudMemberFailure::NotFound
        );
        assert_eq!(
            registry
                .delete_cloud_member(&owner_session, CLOUD_OWNER_ID)
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        assert_eq!(
            registry
                .delete_cloud_member(&owner_session, "carol")
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        let next = registry
            .create_cloud_member(&owner_session, "erin", None)
            .ok()
            .unwrap();
        assert_eq!(next.user.display_name, "erin");
        assert!(next.token.is_empty());
        // Codes stay machine-readable and credential-free. There is no member
        // credential left to leak into one.
        assert_eq!(
            CloudMemberFailure::Reserved.code(),
            "cloud_member_id_reserved"
        );
        assert_eq!(CloudMemberFailure::NotFound.code(), "resource_not_found");
        assert_eq!(
            CloudMemberFailure::Forbidden.code(),
            "cloud_member_forbidden"
        );
        assert_eq!(CloudMemberFailure::Fixed.code(), "fixed_cloud_identity");
        // No credential-shaped value can appear in a refusal message. Member
        // credentials no longer exist, so the Host Token is the value to check.
        assert!(
            !CloudMemberFailure::Duplicate
                .to_string()
                .contains(&administrator)
        );
    }

    // Owns the durable deletion transaction: one document write removes the
    // member, revokes the devices it owned and kills its Sessions, and a reopen
    // proves that no part of it can be resurrected.
    #[test]
    fn deleting_a_member_atomically_revokes_sessions_devices_and_reserves_the_id() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-member-delete-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let administrator = registry.administrator_token();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (owner_bearer, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        let created = registry
            .create_cloud_member(&owner_session, "dave", Some("Dave"))
            .ok()
            .unwrap();
        assert!(created.token.is_empty());
        let dave = registry
            .find_cloud_user("dave")
            .expect("created member row");
        let phone = new_token().unwrap();
        let (phone_bearer, phone_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &dave,
                DeviceClaim {
                    id: Some(phone.clone()),
                    label: Some("Dave phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let tablet = new_token().unwrap();
        let (tablet_bearer, tablet_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &dave,
                DeviceClaim {
                    id: Some(tablet.clone()),
                    label: Some("Dave tablet".to_owned()),
                },
            )
            .ok()
            .unwrap();
        assert_eq!(registry.count(), 3);
        assert_eq!(registry.devices(&owner_session).len(), 3);

        now.fetch_add(1_000, Ordering::SeqCst);
        let removed = registry
            .delete_cloud_member(&owner_session, "dave")
            .ok()
            .unwrap();
        assert_eq!(removed.user_id, "dave");
        assert_eq!(removed.revoked_at, now.load(Ordering::SeqCst));
        assert_eq!(removed.sessions_removed, 2);
        assert_eq!(removed.devices_revoked, 2);
        // Both of the member's Sessions die before their owners can renew, fork
        // or stream again; the Owner Session is untouched.
        assert!(*phone_session.revoked.borrow());
        assert!(*tablet_session.revoked.borrow());
        assert!(!*owner_session.revoked.borrow());
        assert!(registry.authenticate(&phone_bearer).is_none());
        assert!(registry.authenticate(&tablet_bearer).is_none());
        assert!(registry.authenticate(&owner_bearer).is_some());
        assert_eq!(registry.count(), 1);
        // The device rows stay visible as revoked fences, exactly like a device
        // revocation; they are never silently deleted or transferred.
        let dave_devices = registry
            .devices(&owner_session)
            .into_iter()
            .filter(|device| device.cloud_user_id == "dave")
            .collect::<Vec<_>>();
        assert_eq!(dave_devices.len(), 2);
        assert!(
            dave_devices
                .iter()
                .all(|device| device.revoked_at == Some(removed.revoked_at) && !device.online)
        );

        let path = root.join(STORE_FILE);
        let document: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(document["members"].as_array().unwrap().len(), 0);
        assert_eq!(document["reservedMembers"].as_array().unwrap().len(), 1);
        assert_eq!(document["reservedMembers"][0]["id"], "dave");
        assert_eq!(
            document["reservedMembers"][0]["revokedAt"],
            removed.revoked_at
        );
        assert_eq!(document["sessions"].as_array().unwrap().len(), 1);
        assert!(
            document["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .all(|entry| entry["cloudUserId"] == CLOUD_OWNER_ID)
        );
        // No plaintext credential ever reaches the private document. There is no
        // member Token to look for at all - creation mints none - so the only
        // secret-shaped values in play are the Session bearers.
        let bytes = std::fs::read_to_string(&path).unwrap();
        assert!(!bytes.contains(&phone_bearer));
        assert!(!bytes.contains(&tablet_bearer));
        drop(registry);

        let reopened = Sessions::open_with_clock(&root, None, clock).unwrap();
        assert!(reopened.authorize_cloud_login(&created.token).is_err());
        assert!(reopened.authenticate(&phone_bearer).is_none());
        assert!(reopened.find_cloud_user("dave").is_none());
        let owner_session = reopened.authenticate(&owner_bearer).unwrap();
        assert_eq!(
            reopened
                .create_cloud_member(&owner_session, "dave", None)
                .unwrap_err(),
            CloudMemberFailure::Reserved
        );
        let replacement = reopened
            .create_cloud_member(&owner_session, "dave-2", Some("Dave II"))
            .ok()
            .unwrap();
        assert_eq!(replacement.user.id, "dave-2");
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the two-step deletion: the begin reserves the id in one durable write
    // without sweeping credentials, every login path refuses the reserved id in
    // the window that follows, the finish sweep is idempotent at the tombstone's
    // own time, and both a retried begin and a reopen agree with it.
    #[test]
    fn tombstoning_first_closes_logins_and_finish_revokes_idempotently() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-tombstone-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let administrator = registry.administrator_token();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (owner_bearer, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        registry
            .create_cloud_member(&owner_session, "dave", Some("Dave"))
            .ok()
            .unwrap();
        let dave = registry.find_cloud_user("dave").expect("member row");
        let phone = new_token().unwrap();
        let (phone_bearer, phone_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &dave,
                DeviceClaim {
                    id: Some(phone.clone()),
                    label: Some("Dave phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let ticket = registry.login_ticket_for_user("dave").unwrap();

        // Begin: one durable write reserves the id, and it is the identity - not
        // the credential rows - that closes the door.
        let revoked_at = now.load(Ordering::SeqCst);
        assert_eq!(
            registry
                .tombstone_cloud_member(&owner_session, "dave")
                .ok()
                .unwrap(),
            revoked_at
        );
        assert!(registry.find_cloud_user("dave").is_none());
        assert_eq!(
            registry
                .cloud_users()
                .iter()
                .map(|user| user.id.as_str())
                .collect::<Vec<_>>(),
            [CLOUD_OWNER_ID]
        );
        // The Session row survives the begin, but it is already unusable: no
        // authentication, renewal, fork, ticket mint or ticket redemption.
        assert!(registry.authenticate(&phone_bearer).is_none());
        assert!(!registry.is_live(&phone_session));
        assert_eq!(registry.count(), 1);
        assert!(matches!(
            registry.renew(&phone_session),
            Err(LoginFailure::Unauthorized)
        ));
        assert!(matches!(
            registry.fork(&phone_session, new_token().unwrap()),
            Err(LoginFailure::Unauthorized)
        ));
        assert!(registry.login_ticket_for_user("dave").is_err());
        let grant = registry.authorize_ticket(&ticket).ok().unwrap();
        assert_eq!(grant.user_id(), "dave");
        assert!(registry.issue_ticket(grant, new_token().unwrap()).is_err());
        // A stale roster projection is refused by the same issuance fence.
        assert!(
            registry
                .issue_cloud_with_device(
                    owner.generation,
                    new_token().unwrap(),
                    &dave,
                    DeviceClaim::default()
                )
                .is_err()
        );
        // Only durable tombstones are closed: an IdentityStore id still logs in.
        assert!(
            registry
                .login_ticket_for_user("usr_0000000000000001")
                .is_ok()
        );
        // Device rows are untouched by the begin: the finish owns that sweep.
        let listed = registry.devices_for_user("dave");
        assert_eq!(listed["devices"][0]["deviceId"], phone.as_str());
        assert!(listed["devices"][0]["revokedAt"].is_null());
        assert_eq!(listed["devices"][0]["online"], false);

        // A retried begin writes nothing, keeps the original time and never
        // duplicates the tombstone.
        assert_eq!(
            registry
                .tombstone_cloud_member(&owner_session, "dave")
                .ok()
                .unwrap(),
            revoked_at
        );
        let path = root.join(STORE_FILE);
        let document: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(document["members"].as_array().unwrap().len(), 0);
        assert_eq!(document["reservedMembers"].as_array().unwrap().len(), 1);
        assert_eq!(document["reservedMembers"][0]["id"], "dave");
        assert_eq!(document["reservedMembers"][0]["revokedAt"], revoked_at);
        // The unfinished Session is still on disk; only the reservation makes it
        // dead, and a reopen drops it entirely.
        assert!(
            document["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["cloudUserId"] == "dave")
        );

        // Finish: the sweep reports what it actually revoked, at the begin time.
        let finished = registry
            .revoke_user_sessions_for_deletion("dave")
            .ok()
            .unwrap();
        assert_eq!(finished.user_id, "dave");
        assert_eq!(finished.revoked_at, revoked_at);
        assert_eq!(finished.sessions_removed, 1);
        assert_eq!(finished.devices_revoked, 1);
        assert!(*phone_session.revoked.borrow());
        assert!(registry.authenticate(&phone_bearer).is_none());
        assert!(registry.authorize_ticket(&ticket).is_err());
        let rows = registry.devices_for_user("dave");
        assert_eq!(rows["devices"][0]["revokedAt"], revoked_at);
        assert_eq!(rows["devices"][0]["online"], false);
        // Idempotent: a second finish revokes nothing and repeats the same time.
        let again = registry
            .revoke_user_sessions_for_deletion("dave")
            .ok()
            .unwrap();
        assert_eq!(again.revoked_at, revoked_at);
        assert_eq!(again.sessions_removed, 0);
        assert_eq!(again.devices_revoked, 0);
        assert!(*phone_session.revoked.borrow());
        // The Owner is untouched by the whole flow.
        assert!(registry.authenticate(&owner_bearer).is_some());
        drop(registry);

        // Reopen: the reservation survives, the credential does not, and the id
        // is still refused for a later account.
        let reopened = Sessions::open_with_clock(&root, None, clock).unwrap();
        assert!(reopened.find_cloud_user("dave").is_none());
        assert!(reopened.authenticate(&phone_bearer).is_none());
        let owner = reopened.authorize_cloud_login(&administrator).ok().unwrap();
        let (_, owner_session) = reopened
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        assert_eq!(
            reopened
                .create_cloud_member(&owner_session, "dave", None)
                .unwrap_err(),
            CloudMemberFailure::Reserved
        );
        // A crash after the begin but before the finish is recoverable: the
        // reopen (which already dropped the dead Session) can still sweep the
        // device row, and the deletion keeps the begin time.
        let recovered = reopened
            .revoke_user_sessions_for_deletion("dave")
            .ok()
            .unwrap();
        assert_eq!(recovered.revoked_at, revoked_at);
        assert_eq!(recovered.sessions_removed, 0);
        assert_eq!(recovered.devices_revoked, 0);
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the failure contract of both deletion steps: a failed private-document
    // write publishes nothing - no tombstone, no revoked device, no dead Session,
    // no dropped ticket - and the retry after the disk recovers completes the
    // deletion at the time the begin recorded.
    #[test]
    fn failed_deletion_writes_never_publish_a_partial_state() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!(
            "loom-auth-tombstone-failure-{}",
            new_token().unwrap()
        ));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let administrator = registry.administrator_token();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (_, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        registry
            .create_cloud_member(&owner_session, "dave", Some("Dave"))
            .ok()
            .unwrap();
        let dave = registry.find_cloud_user("dave").expect("member row");
        let (dave_bearer, dave_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &dave)
            .ok()
            .unwrap();
        let ticket = registry.login_ticket_for_user("dave").unwrap();
        assert_eq!(registry.count(), 2);

        // The durable write is made impossible: the store path is a directory.
        let path = root.join(STORE_FILE);
        let backup = root.join("saved-auth");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();

        // The one-write compatibility delete publishes nothing at all.
        assert!(matches!(
            registry.delete_cloud_member(&owner_session, "dave"),
            Err(CloudMemberFailure::Storage(_))
        ));
        assert!(registry.find_cloud_user("dave").is_some());
        assert!(registry.authenticate(&dave_bearer).is_some());
        assert!(!*dave_session.revoked.borrow());
        assert!(registry.devices_for_user("dave")["devices"][0]["revokedAt"].is_null());
        // Neither does the begin step.
        assert!(matches!(
            registry.tombstone_cloud_member(&owner_session, "dave"),
            Err(CloudMemberFailure::Storage(_))
        ));
        assert!(registry.find_cloud_user("dave").is_some());
        assert!(registry.authenticate(&dave_bearer).is_some());
        assert!(registry.login_ticket_for_user("dave").is_ok());

        // The store recovers, and the begin commits at the current time.
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&backup, &path).unwrap();
        let revoked_at = now.load(Ordering::SeqCst);
        assert_eq!(
            registry
                .tombstone_cloud_member(&owner_session, "dave")
                .ok()
                .unwrap(),
            revoked_at
        );
        assert!(registry.find_cloud_user("dave").is_none());

        // The finish is made to fail too: nothing is published, so the identity
        // keeps its Session, its unrevoked device row and its ticket.
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(registry.revoke_user_sessions_for_deletion("dave").is_err());
        assert!(!*dave_session.revoked.borrow());
        assert!(registry.devices_for_user("dave")["devices"][0]["revokedAt"].is_null());
        assert!(registry.authorize_ticket(&ticket).is_ok());
        // The reserved id is already closed for new logins even while the sweep
        // keeps failing.
        assert!(registry.login_ticket_for_user("dave").is_err());
        // The single-write delete retry goes through the same failed write and
        // publishes nothing either, so it never fires the revocation watch.
        assert!(matches!(
            registry.delete_cloud_member(&owner_session, "dave"),
            Err(CloudMemberFailure::Storage(_))
        ));
        assert!(!*dave_session.revoked.borrow());
        assert!(registry.devices_for_user("dave")["devices"][0]["revokedAt"].is_null());
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&backup, &path).unwrap();

        // With the disk back, the same finish completes the deletion at the
        // begin time and takes the leftover ticket with it.
        let finished = registry
            .revoke_user_sessions_for_deletion("dave")
            .ok()
            .unwrap();
        assert_eq!(finished.revoked_at, revoked_at);
        assert_eq!(finished.sessions_removed, 1);
        assert_eq!(finished.devices_revoked, 1);
        assert!(*dave_session.revoked.borrow());
        assert!(registry.authenticate(&dave_bearer).is_none());
        assert!(registry.authorize_ticket(&ticket).is_err());
        assert_eq!(
            registry.devices_for_user("dave")["devices"][0]["revokedAt"],
            revoked_at
        );
        // A reservation made by the begin survives the reopen with its time.
        drop(registry);
        let reopened = Sessions::open_with_clock(&root, None, clock).unwrap();
        assert!(reopened.find_cloud_user("dave").is_none());
        assert!(reopened.authenticate(&dave_bearer).is_none());
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the boundary refusals of both deletion steps: the begin is Owner-only
    // and decided before any lookup, fixed and unknown ids are never reserved, and
    // the finish keeps the administrative Owner guard while still serving an
    // identity-store id that was never a durable member.
    #[test]
    fn deletion_steps_keep_owner_fixed_and_unknown_guards() {
        let administrator = new_token().unwrap();
        let configured = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("carol={configured}"));
        let registry = Sessions::new_with_cloud_users(&administrator, cloud).unwrap();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (_, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        let carol = registry
            .find_cloud_user("carol")
            .expect("configured member");
        let (_, carol_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &carol)
            .ok()
            .unwrap();
        registry
            .create_cloud_member(&owner_session, "dave", Some("Dave"))
            .ok()
            .unwrap();
        // A non-roster identity: an IdentityStore id that was never a durable
        // member. No reservation exists for it, so nothing may close it.
        let store_id = "usr_0000000000000001";
        let (store_bearer, store_session) = registry
            .issue_cloud(
                owner.generation,
                new_token().unwrap(),
                &CloudUser {
                    id: store_id.to_owned(),
                    display_name: "Alice".to_owned(),
                    role: CloudRole::Member,
                },
            )
            .ok()
            .unwrap();
        assert!(registry.authenticate(&store_bearer).is_some());
        assert!(registry.login_ticket_for_user(store_id).is_ok());

        // Only a live Owner Session may begin a deletion, and that is decided
        // before any lookup.
        assert_eq!(
            registry
                .tombstone_cloud_member(&carol_session, "dave")
                .unwrap_err(),
            CloudMemberFailure::Forbidden
        );
        assert_eq!(
            registry
                .tombstone_cloud_member(&carol_session, "nobody")
                .unwrap_err(),
            CloudMemberFailure::Forbidden
        );
        // Malformed, fixed and unknown ids never reserve anything.
        for invalid in ["", "Dave", "dave dave"] {
            assert_eq!(
                registry
                    .tombstone_cloud_member(&owner_session, invalid)
                    .unwrap_err(),
                CloudMemberFailure::Invalid
            );
        }
        assert_eq!(
            registry
                .tombstone_cloud_member(&owner_session, CLOUD_OWNER_ID)
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        assert_eq!(
            registry
                .tombstone_cloud_member(&owner_session, "carol")
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        assert_eq!(
            registry
                .tombstone_cloud_member(&owner_session, "nobody")
                .unwrap_err(),
            CloudMemberFailure::NotFound
        );
        // The one-write compatibility path keeps the same refusals.
        assert_eq!(
            registry
                .delete_cloud_member(&carol_session, "dave")
                .unwrap_err(),
            CloudMemberFailure::Forbidden
        );
        assert_eq!(
            registry
                .delete_cloud_member(&owner_session, CLOUD_OWNER_ID)
                .unwrap_err(),
            CloudMemberFailure::Fixed
        );
        assert_eq!(
            registry
                .delete_cloud_member(&owner_session, "nobody")
                .unwrap_err(),
            CloudMemberFailure::NotFound
        );
        // Every refusal above left the table untouched: dave is still a live
        // member and no id is reserved.
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "dave", None)
                .unwrap_err(),
            CloudMemberFailure::Duplicate
        );
        assert!(
            registry
                .state
                .lock()
                .unwrap()
                .cloud_users
                .durable
                .reserved
                .is_empty()
        );
        // The finish refuses the fixed Owner exactly like the administrative
        // revocation it mirrors, and serves the roster-less identity.
        assert!(
            registry
                .revoke_user_sessions_for_deletion(CLOUD_OWNER_ID)
                .is_err()
        );
        assert!(registry.revoke_user_sessions_for_deletion("").is_err());
        let finished = registry
            .revoke_user_sessions_for_deletion(store_id)
            .ok()
            .unwrap();
        assert_eq!(finished.user_id, store_id);
        assert_eq!(finished.sessions_removed, 1);
        assert_eq!(finished.devices_revoked, 1);
        assert!(finished.revoked_at > 0);
        assert!(*store_session.revoked.borrow());
        assert!(registry.authenticate(&store_bearer).is_none());
        // No tombstone exists for that identity, so the gateway can mint a fresh
        // ticket for it after its own verification.
        assert!(registry.login_ticket_for_user(store_id).is_ok());
        // A refused begin never reserves a fixed id, so the configured member and
        // the Owner keep their credentials.
        assert!(registry.find_cloud_user("carol").is_some());
        assert!(registry.login_ticket_for_user("carol").is_ok());
        assert!(registry.login_ticket().is_ok());
        assert!(registry.authenticate(&store_bearer).is_none());
    }

    // Owns the durability of dynamic accounts: only an opaque digest is written,
    // the row keeps its historical shape, and a reopen without any cloud
    // configuration keeps the identity visible - while its retired Token door has
    // no way to work.
    #[test]
    fn durable_members_persist_as_opaque_rows_and_reopen_without_configuration() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-member-store-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let registry = Sessions::open_with_cloud_users(&root, None, CloudUsers::default()).unwrap();
        let administrator = registry.administrator_token();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (_, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        let created = registry
            .create_cloud_member(&owner_session, "frank", Some("Frank"))
            .ok()
            .unwrap();
        assert!(created.token.is_empty());
        let frank = registry
            .find_cloud_user("frank")
            .expect("created member row");
        let (frank_bearer, _) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &frank)
            .ok()
            .unwrap();
        drop(registry);

        let path = root.join(STORE_FILE);
        let document: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(document["version"], 2);
        assert!(document["reservedMembers"].as_array().unwrap().is_empty());
        let members = document["members"].as_array().unwrap();
        assert_eq!(members.len(), 1);
        assert_eq!(members[0]["id"], "frank");
        assert_eq!(members[0]["displayName"], "Frank");
        // The row keeps one opaque 32-byte digest for the historical schema, but no
        // credential exists that could ever match it: the value behind it was
        // discarded at creation, so a copied document yields nothing usable.
        assert_eq!(members[0]["digest"].as_array().unwrap().len(), 32);
        assert!(created.token.is_empty());

        let reopened = Sessions::open_with_cloud_users(&root, None, CloudUsers::default()).unwrap();
        // The account reopens as a roster row; its retired Token door stays shut.
        assert!(reopened.authorize_cloud_login(&created.token).is_err());
        let restored = reopened
            .find_cloud_user("frank")
            .expect("durable member row");
        assert_eq!(restored.id, "frank");
        assert_eq!(restored.display_name, "Frank");
        assert_eq!(restored.role, CloudRole::Member);
        assert_eq!(reopened.cloud_users().len(), 2);
        // The Session persisted with the account keeps its member identity.
        let frank_session = reopened.authenticate(&frank_bearer).unwrap();
        assert_eq!(frank_session.cloud_user_id, "frank");
        assert_eq!(reopened.cloud_user(&frank_session).display_name, "Frank");
        reopened.revoke(&frank_session).unwrap();
        drop(reopened);

        // A v2 document written before dynamic accounts existed still opens: both
        // new keys are optional and absent means "no durable member".
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(legacy.as_object_mut().unwrap().remove("members").is_some());
        assert!(
            legacy
                .as_object_mut()
                .unwrap()
                .remove("reservedMembers")
                .is_some()
        );
        std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let legacy_opened =
            Sessions::open_with_cloud_users(&root, None, CloudUsers::default()).unwrap();
        assert_eq!(legacy_opened.cloud_users(), vec![CloudUsers::owner()]);
        assert!(legacy_opened.find_cloud_user("frank").is_none());
        assert!(legacy_opened.authorize_cloud_login(&created.token).is_err());
        drop(legacy_opened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the bounded slot table: a live row and a reserved tombstone cost the
    // same slot, so id churn is refused explicitly instead of recycling an
    // identity that persisted camp memberships still reference.
    #[test]
    fn member_slots_are_bounded_and_reserved_ids_never_age_out() {
        let administrator = new_token().unwrap();
        let registry = Sessions::new(&administrator).unwrap();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (_, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        for index in 0..MAX_CLOUD_MEMBERS {
            let id = format!("member-{index}");
            registry
                .create_cloud_member(&owner_session, &id, None)
                .ok()
                .unwrap();
            if index % 2 == 1 {
                registry
                    .delete_cloud_member(&owner_session, &id)
                    .ok()
                    .unwrap();
            }
        }
        let facade = registry.cloud_users();
        assert_eq!(facade.len(), MAX_CLOUD_MEMBERS / 2 + 1);
        assert_eq!(facade[0], CloudUsers::owner());
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "one-more", None)
                .unwrap_err(),
            CloudMemberFailure::Capacity
        );
        // Deleting a live member frees no slot: its tombstone keeps it reserved.
        registry
            .delete_cloud_member(&owner_session, "member-0")
            .ok()
            .unwrap();
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "member-0", None)
                .unwrap_err(),
            CloudMemberFailure::Reserved
        );
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "member-2", None)
                .unwrap_err(),
            CloudMemberFailure::Duplicate
        );
        assert_eq!(
            registry
                .create_cloud_member(&owner_session, "fresh", None)
                .unwrap_err(),
            CloudMemberFailure::Capacity
        );
        // Every slot is still taken: 31 live rows and 33 reserved tombstones.
        assert_eq!(registry.cloud_users().len(), MAX_CLOUD_MEMBERS / 2);
    }

    // Owns v2 content admission for the durable member table: a reserved id may
    // not reappear live, ids and digests stay unique, and the slot bound holds.
    #[test]
    fn v2_schema_rejects_malformed_member_tables() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-member-schema-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let administrator = new_token().unwrap();
        let now = wall_clock();
        let member = |id: &str, digest: [u8; 32]| {
            serde_json::json!({
                "id": id,
                "displayName": id,
                "digest": serde_json::to_value(digest).unwrap(),
                "createdAt": now,
            })
        };
        let baseline = serde_json::json!({
            "version": 2,
            "administratorToken": administrator,
            "sessions": [],
            "devices": [],
            "members": [member("alice", [1u8; 32])],
            "reservedMembers": [{"id": "bob", "revokedAt": now}],
        });
        let path = root.join(STORE_FILE);
        write_store_file(&path, &serde_json::to_vec(&baseline).unwrap()).unwrap();
        assert!(Sessions::open_with_cloud_users(&root, None, CloudUsers::default()).is_ok());

        let mut invalid = Vec::new();
        let mut document = baseline.clone();
        document["members"]
            .as_array_mut()
            .unwrap()
            .push(member("bob", [2u8; 32]));
        invalid.push(document);
        let mut document = baseline.clone();
        document["members"]
            .as_array_mut()
            .unwrap()
            .push(member("alice", [3u8; 32]));
        invalid.push(document);
        let mut document = baseline.clone();
        document["members"]
            .as_array_mut()
            .unwrap()
            .push(member("carol", [1u8; 32]));
        invalid.push(document);
        let mut document = baseline.clone();
        document["members"]
            .as_array_mut()
            .unwrap()
            .push(member(CLOUD_OWNER_ID, [4u8; 32]));
        invalid.push(document);
        let mut document = baseline.clone();
        document["members"][0]["displayName"] = serde_json::json!("   ");
        invalid.push(document);
        let mut document = baseline.clone();
        document["members"][0]["createdAt"] = serde_json::json!(0);
        invalid.push(document);
        let mut document = baseline.clone();
        document["reservedMembers"][0]["id"] = serde_json::json!(CLOUD_OWNER_ID);
        invalid.push(document);
        let mut document = baseline.clone();
        document["reservedMembers"][0]["revokedAt"] = serde_json::json!(0);
        invalid.push(document);
        let mut document = baseline.clone();
        let copied = document["reservedMembers"][0].clone();
        document["reservedMembers"]
            .as_array_mut()
            .unwrap()
            .push(copied);
        invalid.push(document);
        let mut document = baseline.clone();
        for index in 0..MAX_CLOUD_MEMBERS {
            let id = format!("m{index}");
            document["members"]
                .as_array_mut()
                .unwrap()
                .push(member(&id, [(index + 50) as u8; 32]));
        }
        invalid.push(document);
        for document in invalid {
            write_store_file(&path, &serde_json::to_vec(&document).unwrap()).unwrap();
            let error = Sessions::open_with_cloud_users(&root, None, CloudUsers::default())
                .err()
                .expect("invalid member content must fail");
            assert_eq!(
                error.downcast_ref::<AuthStoreFailure>(),
                Some(&AuthStoreFailure::Content)
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the per-identity ticket contract: concurrent tickets, exact identity
    // binding, single use, and the two fences that keep a member out of the Owner
    // seat (verbatim ids, role/id agreement at issuance).
    #[test]
    fn login_tickets_are_bound_to_exact_identities_and_never_escalate() {
        let administrator = new_token().unwrap();
        let registry = Sessions::new(&administrator).unwrap();
        let owner_ticket = registry.login_ticket().unwrap();
        // An identity-store id shape: the internal `usr_` prefix must be admitted by
        // the shared id rule, or the gateway could not mint a member ticket at all.
        let member_id = "usr_0000000000000001";
        let member_ticket = registry.login_ticket_for_user(member_id).unwrap();
        assert_ne!(owner_ticket, member_ticket);
        // Both are outstanding at the same time, and each grant reports its subject.
        let owner_grant = registry.authorize_ticket(&owner_ticket).ok().unwrap();
        let member_grant = registry.authorize_ticket(&member_ticket).ok().unwrap();
        assert_eq!(owner_grant.user_id(), CLOUD_OWNER_ID);
        assert_eq!(member_grant.user_id(), member_id);
        // Redemption keeps the ticket's identity: the caller never chooses it.
        let (_, member) = registry
            .issue_ticket(member_grant, new_token().unwrap())
            .ok()
            .unwrap();
        assert_eq!(member.cloud_user_id, member_id);
        assert!(!member.is_cloud_owner());
        // Single use: a redeemed ticket is gone for good.
        assert!(registry.authorize_ticket(&member_ticket).is_err());
        let (_, owner) = registry
            .issue_ticket(owner_grant, new_token().unwrap())
            .ok()
            .unwrap();
        assert!(owner.is_cloud_owner());
        assert!(registry.authorize_ticket(&owner_ticket).is_err());
        // `usr_owner` is a member id, not the Owner: no prefix, case or underscore
        // trick can make a member ticket land on the fixed Owner identity.
        let lookalike = registry.login_ticket_for_user("usr_owner").unwrap();
        let grant = registry.authorize_ticket(&lookalike).ok().unwrap();
        assert_eq!(grant.user_id(), "usr_owner");
        let (_, session) = registry
            .issue_ticket(grant, new_token().unwrap())
            .ok()
            .unwrap();
        assert_eq!(session.cloud_user_id, "usr_owner");
        assert!(!session.is_cloud_owner());
        // Malformed subjects are refused at issuance, never coerced.
        for invalid in [
            "",
            "OWNER",
            "usr owner",
            &"u".repeat(CLOUD_USER_ID_LIMIT + 1),
        ] {
            assert!(registry.login_ticket_for_user(invalid).is_err());
        }
        // The desktop Owner ticket stays available and is still an Owner ticket.
        let desktop = registry.login_ticket().unwrap();
        let grant = registry.authorize_ticket(&desktop).ok().unwrap();
        assert_eq!(grant.user_id(), CLOUD_OWNER_ID);
        // An identity projection that disagrees with its own id can never mint a
        // Session under the Owner id.
        let impostor = CloudUser {
            id: CLOUD_OWNER_ID.to_owned(),
            display_name: "Owner".to_owned(),
            role: CloudRole::Member,
        };
        assert!(matches!(
            registry.issue_cloud(0, new_token().unwrap(), &impostor),
            Err(LoginFailure::Unauthorized)
        ));
        assert_eq!(registry.count(), 3);
    }

    // Owns the targeted revocation transaction: one identity loses its Sessions,
    // devices and tickets in one durable write, the Owner is refused, and a failed
    // write never claims a kick.
    #[test]
    fn revoking_one_identity_is_atomic_and_never_touches_the_owner() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let root = parent.join(format!("loom-auth-user-revoke-{}", new_token().unwrap()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let now = Arc::new(AtomicU64::new(1_800_000_000_000));
        let clock: Arc<dyn Fn() -> u64 + Send + Sync> = {
            let now = now.clone();
            Arc::new(move || now.load(Ordering::SeqCst))
        };
        let registry = Sessions::open_with_clock(&root, None, clock.clone()).unwrap();
        let administrator = registry.administrator_token();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (owner_bearer, owner_session) = registry
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        let created = registry
            .create_cloud_member(&owner_session, "dave", Some("Dave"))
            .ok()
            .unwrap();
        assert!(created.token.is_empty());
        let dave = registry.find_cloud_user("dave").expect("member row");
        let phone = new_token().unwrap();
        let (dave_bearer, dave_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &dave,
                DeviceClaim {
                    id: Some(phone.clone()),
                    label: Some("Dave phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let dave_ticket = registry.login_ticket_for_user("dave").unwrap();
        let dave_grant = registry.authorize_ticket(&dave_ticket).ok().unwrap();
        let owner_ticket = registry.login_ticket().unwrap();

        // The fixed Owner is refused before anything is read or written.
        assert!(registry.revoke_user_sessions(CLOUD_OWNER_ID).is_err());
        assert!(registry.revoke_user_sessions("").is_err());
        assert!(registry.authenticate(&owner_bearer).is_some());
        assert!(registry.authenticate(&dave_bearer).is_some());

        // A failed durable write claims nothing: the Session stays live and the
        // ticket stays redeemable, so no caller can be told a kick happened.
        let path = root.join(STORE_FILE);
        let backup = root.join("saved-auth");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(registry.revoke_user_sessions("dave").is_err());
        assert!(registry.authenticate(&dave_bearer).is_some());
        assert!(!*dave_session.revoked.borrow());
        assert!(registry.authorize_ticket(&dave_ticket).is_ok());
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&backup, &path).unwrap();

        // One identity only, in one transaction.
        now.fetch_add(1_000, Ordering::SeqCst);
        registry.revoke_user_sessions("dave").unwrap();
        assert!(registry.authenticate(&dave_bearer).is_none());
        assert!(*dave_session.revoked.borrow());
        assert!(!*owner_session.revoked.borrow());
        assert!(registry.authenticate(&owner_bearer).is_some());
        // Its tickets are gone, including the grant that was already authorized.
        assert!(registry.authorize_ticket(&dave_ticket).is_err());
        assert!(
            registry
                .issue_ticket(dave_grant, new_token().unwrap())
                .is_err()
        );
        // The Owner's ticket is untouched: no generation bump, no collateral kick.
        assert!(registry.authorize_ticket(&owner_ticket).is_ok());
        // Device rows stay visible as revoked fences, and the identity row survives:
        // revocation ends credentials, it never deletes data.
        let rows = registry.devices_for_user("dave");
        assert_eq!(rows["userId"], "dave");
        let listed = rows["devices"].as_array().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["deviceId"], phone.as_str());
        assert_eq!(listed[0]["revokedAt"], now.load(Ordering::SeqCst));
        assert_eq!(listed[0]["online"], false);
        assert!(registry.find_cloud_user("dave").is_some());
        assert!(
            registry.devices_for_user(CLOUD_OWNER_ID)["devices"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["revokedAt"].is_null())
        );
        drop(registry);

        // Durable: a reopen agrees with every bit of it.
        let reopened = Sessions::open_with_clock(&root, None, clock).unwrap();
        assert!(reopened.authenticate(&dave_bearer).is_none());
        assert!(reopened.authenticate(&owner_bearer).is_some());
        assert!(reopened.find_cloud_user("dave").is_some());
        // Revocation ends credentials, not the account: the gateway can mint a
        // fresh ticket for the same identity once it has verified it again.
        assert!(reopened.login_ticket_for_user("dave").is_ok());
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Reset-specific owner: administrative revocation must still refuse Owner,
    // while possession of a verified reset proof revokes Owner too. Lowest-cost
    // registry fixture; watch/ticket/device effects are the actual outcomes.
    #[test]
    fn password_reset_revokes_owner_without_weakening_administrative_guard() {
        let administrator = new_token().unwrap();
        let registry = Sessions::new(&administrator).unwrap();
        let (bearer, session) =
            login_with_device(&registry, &administrator, DeviceClaim::default()).unwrap();
        let ticket = registry.login_ticket_for_user(CLOUD_OWNER_ID).unwrap();
        assert!(registry.revoke_user_sessions(CLOUD_OWNER_ID).is_err());
        assert!(registry.authenticate(&bearer).is_some());
        registry
            .revoke_all_sessions_for_password_reset(CLOUD_OWNER_ID)
            .unwrap();
        assert!(registry.authenticate(&bearer).is_none());
        assert!(*session.revoked.borrow());
        assert!(registry.authorize_ticket(&ticket).is_err());
        assert!(
            registry
                .state
                .lock()
                .unwrap()
                .devices
                .iter()
                .all(|d| d.revoked_at.is_some())
        );
        // Password reset must not rotate the Host Token or global generation.
        assert!(registry.is_administrator(&administrator));
    }

    // Owns the wholesale member reset: every member credential dies and the Owner
    // keeps its Session, its device and its ticket.
    #[test]
    fn revoking_every_member_keeps_the_owner_signed_in() {
        let administrator = new_token().unwrap();
        let registry = Sessions::new(&administrator).unwrap();
        let owner = registry.authorize_cloud_login(&administrator).ok().unwrap();
        let (owner_bearer, owner_session) = registry
            .issue_cloud_with_device(
                owner.generation,
                new_token().unwrap(),
                &owner.user,
                DeviceClaim {
                    id: Some(new_token().unwrap()),
                    label: Some("Owner desktop".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let owner_ticket = registry.login_ticket().unwrap();
        let mut members = Vec::new();
        for id in ["dave", "erin"] {
            let created = registry
                .create_cloud_member(&owner_session, id, None)
                .ok()
                .unwrap();
            assert!(created.token.is_empty());
            let user = registry.find_cloud_user(id).expect("member row");
            let device = new_token().unwrap();
            let (bearer, session) = registry
                .issue_cloud_with_device(
                    owner.generation,
                    new_token().unwrap(),
                    &user,
                    DeviceClaim {
                        id: Some(device),
                        label: Some(format!("{id} phone")),
                    },
                )
                .ok()
                .unwrap();
            let ticket = registry.login_ticket_for_user(id).unwrap();
            members.push((id.to_owned(), bearer, session, ticket));
        }
        assert_eq!(registry.count(), 3);

        registry.revoke_member_sessions().unwrap();
        assert_eq!(registry.count(), 1);
        assert!(registry.authenticate(&owner_bearer).is_some());
        assert!(!*owner_session.revoked.borrow());
        assert!(registry.authorize_ticket(&owner_ticket).is_ok());
        for (id, bearer, session, ticket) in members {
            assert!(registry.authenticate(&bearer).is_none());
            assert!(*session.revoked.borrow());
            assert!(registry.authorize_ticket(&ticket).is_err());
            assert!(
                registry.devices_for_user(&id)["devices"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|row| !row["revokedAt"].is_null() && row["online"] == false)
            );
        }
        // The Owner's own device row is still live, and the account rows survive:
        // a reset ends credentials, not identities.
        assert!(
            registry.devices_for_user(CLOUD_OWNER_ID)["devices"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["revokedAt"].is_null() && row["online"] == true)
        );
        assert!(registry.find_cloud_user("dave").is_some());
        assert_eq!(
            registry
                .cloud_users()
                .iter()
                .map(|user| user.id.as_str())
                .collect::<Vec<_>>(),
            [CLOUD_OWNER_ID, "dave", "erin"]
        );
    }

    // Owns the per-identity device projection: the same keys as the HTTP contract,
    // one identity's rows only, and an empty list for an unknown id.
    #[test]
    fn devices_for_user_projects_only_one_identity() {
        let administrator = new_token().unwrap();
        let registry = Sessions::new(&administrator).unwrap();
        let owner_device = new_token().unwrap();
        let (owner_bearer, _) = registry
            .issue_with_device(
                0,
                new_token().unwrap(),
                DeviceClaim {
                    id: Some(owner_device.clone()),
                    label: Some("Owner desktop".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let alice = CloudUser {
            id: "usr_0000000000000001".to_owned(),
            display_name: "Alice".to_owned(),
            role: CloudRole::Member,
        };
        let alice_device = new_token().unwrap();
        let (alice_bearer, _) = registry
            .issue_cloud_with_device(
                0,
                new_token().unwrap(),
                &alice,
                DeviceClaim {
                    id: Some(alice_device.clone()),
                    label: Some("Alice phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let rows = registry.devices_for_user(&alice.id);
        assert_eq!(rows["userId"], alice.id);
        let listed = rows["devices"].as_array().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["deviceId"], alice_device.as_str());
        assert_eq!(listed[0]["label"], "Alice phone");
        assert_eq!(listed[0]["cloudUserId"], alice.id);
        assert_eq!(listed[0]["online"], true);
        assert!(listed[0]["pairedAt"].as_u64().unwrap() > 0);
        assert!(listed[0]["revokedAt"].is_null());
        // The Owner's rows never appear in a member projection, and an unknown id
        // is an empty list rather than an error or an existence leak.
        assert!(
            !listed
                .iter()
                .any(|row| row["deviceId"] == owner_device.as_str())
        );
        assert_eq!(
            registry.devices_for_user("ghost")["devices"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        let owner_document = registry.devices_for_user(CLOUD_OWNER_ID)["devices"].clone();
        let owner_rows = owner_document.as_array().unwrap();
        assert_eq!(owner_rows.len(), 1);
        assert_eq!(owner_rows[0]["deviceId"], owner_device.as_str());
        assert!(registry.authenticate(&owner_bearer).is_some());
        assert!(registry.authenticate(&alice_bearer).is_some());
    }
}
