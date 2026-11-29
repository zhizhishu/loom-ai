use anyhow::{Context, Result, ensure};
#[cfg(any(not(windows), test))]
use rovai_core::platform::{atomic_write_private_bytes, open_private_read_file};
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
use tokio::sync::{Semaphore, watch};

pub const SESSION_LIFETIME: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub const RENEWAL_WINDOW: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub const LOGIN_TICKET_LIFETIME: Duration = Duration::from_secs(120);
const MAX_SESSIONS: usize = 32;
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
/// read from this environment variable as `userId=token,userId=token`.
pub const CLOUD_USERS_ENV: &str = "LOOM_CLOUD_USERS";
/// The administrator Token is always the fixed Owner identity of this boundary.
pub const CLOUD_OWNER_ID: &str = "owner";
const CLOUD_USER_ID_LIMIT: usize = 64;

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
    ticket: Option<LoginTicket>,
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
}
pub struct TicketGrant {
    generation: u64,
    digest: [u8; 32],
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

pub(crate) fn valid_cloud_user_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= CLOUD_USER_ID_LIMIT
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Fixed cloud identities for boundary multi-user simulation: the Host Token
/// is the Owner, and `LOOM_CLOUD_USERS` entries (`userId=token,userId=token`)
/// are additional member Tokens. Malformed or reserved entries are skipped, so
/// a broken specification fails closed instead of admitting strangers.
#[derive(Debug, Default, Clone)]
pub struct CloudUsers {
    members: Vec<CloudUser>,
    digests: HashMap<[u8; 32], String>,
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
            let digest = digest(b"rovai-cloud-user-v1\0", token);
            if !digests.insert(digest) {
                continue;
            }
            users.digests.insert(digest, identifier.to_owned());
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
    fn resolve_token(&self, token: &str) -> Option<CloudUser> {
        if !valid_token(token) {
            return None;
        }
        let identifier = self.digests.get(&digest(b"rovai-cloud-user-v1\0", token))?;
        self.find(identifier)
    }
    fn find(&self, id: &str) -> Option<CloudUser> {
        self.members.iter().find(|user| user.id == id).cloned()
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
    pub streams: Arc<Semaphore>,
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
            streams: Arc::new(Semaphore::new(2)),
            downloads: Arc::new(Semaphore::new(2)),
            last_used_at: AtomicU64::new(last_used_at),
        })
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
        if error.is::<rovai_core::platform::WebAuthPathError>() {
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
    let opened =
        rovai_core::platform::open_web_auth_read_file(path.parent().expect("store parent"));
    #[cfg(not(windows))]
    let opened = open_private_read_file(path);
    opened.map_err(|error| {
        let failure = AuthStoreFailure::io(&error, false);
        error.context(failure)
    })
}
fn write_store_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(windows)]
    let written = rovai_core::platform::atomic_write_web_auth_bytes(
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
/// the document. Returns false when no store exists.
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
                administrator: digest(b"rovai-administrator-v1\0", administrator),
                administrator_plaintext: administrator.to_owned(),
                sessions: HashMap::new(),
                devices: Vec::new(),
                attempts: VecDeque::new(),
                generation: 0,
                ticket: None,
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
            // an external writer left stale Session rows behind.
            let revoked: std::collections::HashSet<String> = stored
                .devices
                .iter()
                .filter(|device| device.revoked_at.is_some())
                .map(|device| device.id.clone())
                .collect();
            state.devices = stored.devices;
            for entry in stored.sessions {
                if entry.expires_at > result.now()
                    && (entry.device_id.is_empty() || !revoked.contains(&entry.device_id))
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
        self.replace_all(state, token, sessions, devices)
    }
    fn replace_all(
        &self,
        state: &mut SessionState,
        token: &str,
        sessions: Registry,
        devices: Vec<StoredDevice>,
    ) -> Result<()> {
        self.persist(token, &sessions, &devices, None)?;
        for (key, old) in &state.sessions {
            if !sessions.get(key).is_some_and(|next| Arc::ptr_eq(next, old)) {
                old.revoked.send_replace(true);
            }
        }
        state.sessions = sessions;
        state.devices = devices;
        state.administrator = digest(b"rovai-administrator-v1\0", token);
        state.administrator_plaintext = token.to_owned();
        Ok(())
    }

    /// One explicit v2→v1 rewrite for binary rollback. The caller must stop
    /// this process before any later write, or the next persist upgrades to v2
    /// again. Device rows and Session device ids are dropped; every stored
    /// Session (and thus login ability) survives for the old reader.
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
        let candidate = digest(b"rovai-administrator-v1\0", administrator);
        if !valid_token(administrator) || !bool::from(state.administrator.ct_eq(&candidate)) {
            return Err(LoginFailure::Unauthorized);
        }
        Ok(state.generation)
    }
    /// One login Token resolves to exactly one cloud identity: the Host Token
    /// to the fixed Owner, a configured `LOOM_CLOUD_USERS` Token to its member.
    /// Any other Token is unauthorized.
    pub fn authorize_cloud_login(
        &self,
        token: &str,
    ) -> std::result::Result<CloudLogin, LoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        Self::admit_login(&mut state, Instant::now())?;
        let candidate = digest(b"rovai-administrator-v1\0", token);
        let user = if valid_token(token) && bool::from(state.administrator.ct_eq(&candidate)) {
            CloudUsers::owner()
        } else {
            state
                .cloud_users
                .resolve_token(token)
                .ok_or(LoginFailure::Unauthorized)?
        };
        Ok(CloudLogin {
            generation: state.generation,
            user,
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
    pub fn login_ticket(&self) -> Result<String> {
        let token = new_token()?;
        let mut state = self.state.lock().expect("session registry poisoned");
        ensure!(state.enabled, "Web service is disabled");
        state.ticket = Some(LoginTicket {
            digest: digest(b"rovai-login-ticket-v1\0", &token),
            expires_at: Instant::now() + LOGIN_TICKET_LIFETIME,
        });
        Ok(token)
    }
    pub fn authorize_ticket(&self, ticket: &str) -> std::result::Result<TicketGrant, LoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let now = Instant::now();
        Self::admit_login(&mut state, now)?;
        let candidate = digest(b"rovai-login-ticket-v1\0", ticket);
        if !valid_token(ticket)
            || !state.ticket.as_ref().is_some_and(|stored| {
                stored.expires_at > now && bool::from(stored.digest.ct_eq(&candidate))
            })
        {
            return Err(LoginFailure::Unauthorized);
        }
        Ok(TicketGrant {
            generation: state.generation,
            digest: candidate,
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
    /// Ticket login stays the fixed Owner identity and binds the requested
    /// device row in the same lock/replace as Session issuance.
    pub fn issue_ticket_with_device(
        &self,
        grant: TicketGrant,
        client_id: String,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
        let mut state = self.state.lock().expect("session registry poisoned");
        if !state.ticket.as_ref().is_some_and(|stored| {
            stored.expires_at > Instant::now() && bool::from(stored.digest.ct_eq(&grant.digest))
        }) {
            return Err(DeviceLoginFailure::Login(LoginFailure::Unauthorized));
        }
        let result = self.issue_locked_with_device(
            &mut state,
            grant.generation,
            client_id,
            CLOUD_OWNER_ID.to_owned(),
            claim,
        )?;
        state.ticket = None;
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
    pub fn issue_cloud_with_device(
        &self,
        generation: u64,
        client_id: String,
        user: &CloudUser,
        claim: DeviceClaim,
    ) -> std::result::Result<(String, Arc<Session>), DeviceLoginFailure> {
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
        if !state.enabled || state.generation != generation || !valid_token(&client_id) {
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
        next.insert(digest(b"rovai-session-v1\0", &token), session.clone());
        self.replace_all(state, &state.administrator_plaintext.clone(), next, devices)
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

    /// Read-only cloud roster: the Owner plus every configured member. Tokens
    /// are never part of this projection.
    pub fn cloud_users(&self) -> Vec<CloudUser> {
        let mut users = vec![CloudUsers::owner()];
        users.extend(
            self.state
                .lock()
                .expect("session registry poisoned")
                .cloud_users
                .members
                .clone(),
        );
        users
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

    /// Read-only device list. The Owner sees every row; a member sees only its
    /// own identity's rows, so unknown and forbidden stay indistinguishable.
    pub fn devices(&self, actor: &Session) -> Vec<LoginDevice> {
        let state = self.state.lock().expect("session registry poisoned");
        let now = self.now();
        state
            .devices
            .iter()
            .filter(|device| actor.is_cloud_owner() || device.cloud_user_id == actor.cloud_user_id)
            .map(|device| {
                let mut last_used_at = device.last_used_at;
                let mut online = false;
                for session in state
                    .sessions
                    .values()
                    .filter(|session| session.device_id == device.id)
                {
                    last_used_at = last_used_at.max(session.last_used_at.load(Ordering::Relaxed));
                    online |= self.live_at(&state, session, now);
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
            })
            .collect()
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
        self.replace_all(&mut state, &token, next, devices)
            .map_err(|error| DeviceRevokeFailure::Storage(AuthStoreFailure::saving(error)))?;
        Ok(response)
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
        let candidate = digest(b"rovai-administrator-v1\0", token);
        bool::from(state.administrator.ct_eq(&candidate))
    }
    pub fn authenticate(&self, token: &str) -> Option<Arc<Session>> {
        if !valid_token(token) {
            return None;
        }
        let state = self.state.lock().expect("session registry poisoned");
        let session = state.sessions.get(&digest(b"rovai-session-v1\0", token))?;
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
        state.ticket = None;
        Ok(())
    }
    /// Explicit Web disable revokes all Sessions durably but retains the Token.
    pub fn close(&self) -> Result<()> {
        let mut state = self.state.lock().expect("session registry poisoned");
        let token = state.administrator_plaintext.clone();
        self.replace(&mut state, &token, HashMap::new())?;
        state.enabled = false;
        state.generation += 1;
        state.ticket = None;
        Ok(())
    }
    /// Ordinary process shutdown ends streams/tickets, without altering disk.
    pub fn suspend(&self) {
        let mut state = self.state.lock().expect("session registry poisoned");
        state.enabled = false;
        state.generation += 1;
        state.ticket = None;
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
        // expiry, replacement and the authorization-to-commit race, without timeouts.
        let tickets = Arc::new(Sessions::new(&new_token().unwrap()).unwrap());
        let old_ticket = tickets.login_ticket().unwrap();
        let old_grant = tickets.authorize_ticket(&old_ticket).ok().unwrap();
        let ticket = tickets.login_ticket().unwrap();
        assert!(tickets.authorize_ticket(&old_ticket).is_err());
        assert!(
            tickets
                .issue_ticket(old_grant, new_token().unwrap())
                .is_err()
        );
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
        assert_eq!(tickets.count(), 1);
        assert!(tickets.authorize_ticket(&ticket).is_err());
        let expired = tickets.login_ticket().unwrap();
        let grant = tickets.authorize_ticket(&expired).ok().unwrap();
        tickets
            .state
            .lock()
            .unwrap()
            .ticket
            .as_mut()
            .unwrap()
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
        let key = digest(b"rovai-session-v1\0", &expired_token);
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
        let root = parent.join(format!("rovai-auth-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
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

    // Owns the fixed cloud roster admission: only bounded, distinct member
    // entries from the LOOM_CLOUD_USERS shape are ever usable.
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
        assert!(
            users
                .resolve_token(&token)
                .is_some_and(|user| user.id == "boba")
        );
        assert!(users.resolve_token(&new_token().unwrap()).is_none());
        assert!(users.resolve_token(&"z".repeat(63)).is_none());
        assert!(users.find("boba").is_some());
        assert!(users.find(CLOUD_OWNER_ID).is_none());
        // Duplicate identifiers keep the first entry; the roster stays small.
        let duplicates = CloudUsers::parse(&format!("boba={token},boba={token}"));
        assert_eq!(duplicates.members.len(), 1);
        assert_eq!(CloudUsers::parse("").members.len(), 0);
    }

    // Owns the Token-to-identity mapping of the login boundary.
    #[test]
    fn cloud_login_maps_tokens_to_identities_and_forks_preserve_them() {
        let administrator = new_token().unwrap();
        let member_token = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("boba={member_token}"));
        let sessions = Sessions::new_with_cloud_users(&administrator, cloud).unwrap();
        let owner = sessions.authorize_cloud_login(&administrator).ok().unwrap();
        assert_eq!(owner.user, CloudUsers::owner());
        let member = sessions.authorize_cloud_login(&member_token).ok().unwrap();
        assert_eq!(member.user.id, "boba");
        assert_eq!(member.user.role, CloudRole::Member);
        assert!(
            sessions
                .authorize_cloud_login(&new_token().unwrap())
                .is_err()
        );
        let (_, owner_session) = sessions
            .issue_cloud(owner.generation, new_token().unwrap(), &owner.user)
            .ok()
            .unwrap();
        assert_eq!(owner_session.cloud_user_id, CLOUD_OWNER_ID);
        assert!(owner_session.is_cloud_owner());
        let (member_bearer, member_session) = sessions
            .issue_cloud(member.generation, new_token().unwrap(), &member.user)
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
        let root = parent.join(format!("rovai-auth-cloud-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
        let member_token = new_token().unwrap();
        let cloud = CloudUsers::parse(&format!("boba={member_token}"));
        let registry = Sessions::open_with_cloud_users(&root, None, cloud.clone()).unwrap();
        let administrator = registry.administrator_token();
        let (owner_bearer, _) = registry.login(&administrator).ok().unwrap();
        let member = registry.authorize_cloud_login(&member_token).ok().unwrap();
        let (member_bearer, _) = registry
            .issue_cloud(member.generation, new_token().unwrap(), &member.user)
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
        let root = parent.join(format!("rovai-auth-v1-forward-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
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
                digest: digest(b"rovai-session-v1\0", &legacy_bearer),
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
        let root = parent.join(format!("rovai-auth-v2-down-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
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
        let root = parent.join(format!("rovai-auth-device-revoke-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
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
        let root = parent.join(format!("rovai-auth-device-fence-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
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
        let member = registry.authorize_cloud_login(&member_token).ok().unwrap();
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
                member.generation,
                new_token().unwrap(),
                &member.user,
                DeviceClaim {
                    id: Some(member_device.clone()),
                    label: Some("Alice phone".to_owned()),
                },
            )
            .ok()
            .unwrap();
        let (member_token_two, _) = registry
            .issue_cloud_with_device(
                member.generation,
                new_token().unwrap(),
                &member.user,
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
        let root = parent.join(format!("rovai-auth-v2-schema-{}", new_token().unwrap()));
        rovai_core::platform::prepare_private_directory(&root).unwrap();
        let administrator = new_token().unwrap();
        let bearer = new_token().unwrap();
        let client = new_token().unwrap();
        let device = new_token().unwrap();
        let now = wall_clock();
        let baseline = serde_json::json!({
            "version": 2,
            "administratorToken": administrator,
            "sessions": [{
                "digest": serde_json::to_value(digest(b"rovai-session-v1\0", &bearer)).unwrap(),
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
}
