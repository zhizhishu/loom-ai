//! The Web identity store: the one authority for *who* may log in to this Web
//! boundary, on *which* credentials, and under *which* status.
//!
//! # What this document owns
//!
//! `web-identities.json` owns users, their credentials, one-time invites, the
//! bootstrap code digest, tombstones and the audit trail. `web-auth.json`
//! (`crate::auth`) still owns the Host Token, Sessions and login devices: this
//! store never mints, reads or revokes a Session, and it never stores a session
//! token, an OAuth token or a plaintext password.
//!
//! # Invariants
//!
//! - **Exactly one owner.** The owner row always uses the fixed
//!   [`OWNER_USER_ID`] (`"owner"`) so `crate::auth::Session` identity and
//!   `is_cloud_owner` stay coherent. The owner exists only after
//!   [`IdentityStore::claim_owner_github`] binds a *verified* GitHub numeric id;
//!   it can never be re-claimed, disabled, deleted or unbound from that anchor,
//!   and a pinned id is enforced so a bootstrap can never overwrite it.
//! - **Closed by default.** `public_registration` is a constant `false` and no
//!   method creates an account from a login attempt: members appear only through
//!   an invite. `allow_member_login` defaults to `false`, so even an invited
//!   member cannot log in until the owner opens it.
//! - **One subject, one account.** A `(kind, subject)` pair is unique across all
//!   users and permanently reserved by a tombstone once its user is deleted.
//!   An address is a *key*, never a join: nothing here merges accounts that
//!   share an email, and an invite restricted to an address cannot be redeemed
//!   through a self-asserted password identifier.
//! - **Write before publish.** Every mutation builds the next document, writes
//!   it atomically (private file: `0600` on POSIX, private DACL on Windows), and
//!   only then swaps it into memory. A failed write leaves memory and disk
//!   unchanged.
//! - **Bounded.** Users, credentials, invites, tombstones and audit rows all
//!   have hard caps; hitting one is an explicit refusal, never a silent
//!   eviction. Audit is the only ring buffer (oldest entries drop first).
//! - **No secret leaves.** Password material exists only as the PHC string
//!   produced by [`crate::password`]; `AuditEvent::detail` is scrubbed of
//!   secret-shaped keys before it is stored; `CreatedInvite` redacts its token
//!   in `Debug`; no function here logs or prints.
//!
//! # Integration contract (what callers must do themselves)
//!
//! - **Gate the reads.** `settings` is the only projection safe before login.
//!   `list_users`, `get_user`, `list_credentials_for_user`, `list_invites` and
//!   `list_audit_events` have no actor parameter by design; the transport calls
//!   them only for the Owner. `list_member_directory` is the one read that names
//!   its actor: it is the member-facing picker projection, so it re-checks that
//!   the caller is a live identity and refuses an unknown or disabled one before
//!   it enumerates anything.
//! - **Pass the authenticated identity.** Every `actor` argument is the user id
//!   of the live Session. This store re-checks it: an unknown actor and a
//!   non-owner actor return the same error, so a member cannot probe for ids.
//!   `bind_oauth_credential` and `unbind_credential` carry no actor, so their
//!   transport must confirm the Session's user id equals `user_id` first.
//! - **Revoke Sessions elsewhere.** Disabling or deleting a user does not touch
//!   Sessions; the auth owner drops them after this call returns, and the auth
//!   path should consult [`IdentityStore::is_user_active_for_session`] so a
//!   crash between the two cannot leave a usable Session.
//! - **Login throttles remain elsewhere.** The memory-only mail side state
//!   independently bounds mail requests/sends; it adds no persisted fields.
//! - **Verify provider evidence elsewhere.** `subject` values for GitHub and
//!   Google must already be server-verified by the OAuth exchange; this store
//!   only checks their shape and uniqueness.

use crate::{
    auth::{CLOUD_OWNER_ID, valid_cloud_user_id},
    password::{MAX_PASSWORD_BYTES, hash_password, normalize_identifier, verify_password},
};
use anyhow::{Context, bail, ensure};
use loom_core::platform::{atomic_write_private_bytes, open_private_read_file};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;

/// One private JSON document next to the credential store.
const STORE_FILE: &str = "web-identities.json";
const STORE_VERSION: u32 = 1;
/// Whole-document bound. The store is replaced atomically, so this also bounds
/// one write.
const MAX_STORE_BYTES: usize = 4 * 1024 * 1024;
/// The owner row's fixed id, shared with `crate::auth` so Session identity and
/// the roster cannot disagree.
const OWNER_USER_ID: &str = CLOUD_OWNER_ID;
const MAX_USERS: usize = 256;
const MAX_CREDENTIALS: usize = 1024;
const MAX_CREDENTIALS_PER_USER: usize = 8;
const MAX_INVITES: usize = 128;
const MAX_LIVE_INVITES: usize = 32;
const MAX_TOMBSTONES: usize = 1024;
const MAX_AUDIT_EVENTS: usize = 2048;
const MAX_DISPLAY_NAME_CHARS: usize = 60;
const MAX_NOTE_CHARS: usize = 200;
const MAX_IP_CHARS: usize = 45;
const MAX_USER_AGENT_CHARS: usize = 256;
const MAX_AVATAR_URL_BYTES: usize = 512;
/// Directory read bounds. One page is capped here so a caller cannot turn a
/// picker query into a roster dump by naming a huge `limit`.
const MAX_DIRECTORY_PAGE: usize = 50;
const DEFAULT_DIRECTORY_PAGE: usize = 20;
const MAX_DIRECTORY_QUERY_CHARS: usize = 64;
/// A GitHub login is at most 39 bytes and a bare password username at most 64
/// (`crate::password`), so this only ever refuses a value those paths cannot
/// produce — the bound is a belt, not the validation.
const MAX_DIRECTORY_USERNAME_CHARS: usize = 64;
const MAX_DETAIL_BYTES: usize = 2048;
const MAX_DETAIL_DEPTH: usize = 4;
const MAX_DETAIL_KEYS: usize = 32;
const MAX_DETAIL_ITEMS: usize = 32;
const MAX_DETAIL_STRING_CHARS: usize = 256;
/// Minimum password length enforced here (not in `crate::password`, which only
/// bounds the structural shape).
const MIN_PASSWORD_CHARS: usize = 12;
const MIN_INVITE_TTL_SECS: u64 = 60;
const MAX_INVITE_TTL_SECS: u64 = 30 * 24 * 60 * 60;
const BOOTSTRAP_DIGEST_DOMAIN: &[u8] = b"loom-web-owner-bootstrap-v1\0";
const INVITE_DIGEST_DOMAIN: &[u8] = b"loom-web-identity-invite-v1\0";
const ID_PREFIX_USER: &str = "u-";
const ID_PREFIX_CREDENTIAL: &str = "c-";
const ID_PREFIX_INVITE: &str = "i-";
const ID_PREFIX_AUDIT: &str = "a-";

/// Role of one Web identity. Only [`UserRole::Owner`] may administer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UserRole {
    Owner,
    Member,
}

/// Login status of one Web identity. A `Disabled` row keeps its credentials and
/// its resources; it loses login ability only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UserStatus {
    Active,
    Disabled,
}

/// Kind of one credential. `Password` is the only kind that carries a hash;
/// `Github` and `Google` carry a provider-verified subject (GitHub numeric id /
/// Google `sub`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    Github,
    Google,
    Password,
}

impl CredentialKind {
    fn audit_name(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Google => "google",
            Self::Password => "password",
        }
    }
}

/// Public authentication policy. `public_registration` is always `false` and is
/// reported for the login surface; `has_bootstrap_code` means a one-time owner
/// claim code is outstanding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSettings {
    pub public_registration: bool,
    pub allow_member_login: bool,
    pub owner_github_required: bool,
    pub owner_github_bound: bool,
    pub owner_github_id: Option<String>,
    pub owner_github_login: Option<String>,
    pub has_bootstrap_code: bool,
}

/// One Web identity as the boundary may project it. Contains no credential, no
/// hash and no token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserRecord {
    pub id: String,
    pub role: UserRole,
    pub status: UserStatus,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub email: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub last_login_at: Option<u64>,
    pub last_login_ip: Option<String>,
}

/// One credential as the boundary may project it. Never carries the password
/// hash; `subject` is the provider subject or the normalized login identifier
/// and must only be shown to the owner or to the credential's own user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicCredential {
    pub id: String,
    pub user_id: String,
    pub kind: CredentialKind,
    pub subject: String,
    pub login_or_email: Option<String>,
    pub email_verified: Option<bool>,
    pub linked_at: u64,
}

/// One row of the minimal member directory: the four fields a device-share
/// picker needs, and nothing else. `tenant_id` is the ACL's spelling (see
/// [`directory_tenant`]) and `display_name` is always a public name, never an
/// address or a phone number (see [`public_display_name`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberDirectoryEntry {
    pub tenant_id: String,
    pub user_id: String,
    pub display_name: String,
    /// A GitHub login or a password username; `None` when this identity holds no
    /// handle that may leave the boundary.
    pub username: Option<String>,
}

/// One directory page: the rows plus the offset of the next page, or `null` on
/// the last one. The applied window is not echoed, so the body is exactly
/// `{ items, nextOffset }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberDirectoryPage {
    pub items: Vec<MemberDirectoryEntry>,
    pub next_offset: Option<usize>,
}

/// One invite as the boundary may project it. The token itself is never stored,
/// so it cannot appear here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteView {
    pub id: String,
    pub note: String,
    pub created_by: String,
    pub created_at: u64,
    pub expires_at: u64,
    pub used_at: Option<u64>,
    pub used_by_user_id: Option<String>,
    pub revoked_at: Option<u64>,
    pub allowed_email: Option<String>,
    pub allowed_github_login: Option<String>,
}

/// One freshly minted invite. The token is returned exactly once and its `Debug`
/// projection is redacted.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedInvite {
    pub invite: InviteView,
    pub token: String,
}

impl std::fmt::Debug for CreatedInvite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreatedInvite")
            .field("invite", &self.invite)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// One audit row. `detail` is scrubbed of secret-shaped keys before it is
/// stored; `id` is always assigned by the store.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEvent {
    pub id: String,
    pub ts: u64,
    pub user_id: Option<String>,
    pub actor_user_id: Option<String>,
    pub action: String,
    pub method: Option<String>,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    pub detail: Value,
}

/// One refused identity decision. `Storage` carries a bounded internal
/// diagnostic for the Host's own logs: it never contains password material or a
/// token, and it must not be returned verbatim to a browser.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityError {
    /// Reserved refusal: the bootstrap door closes for good once the owner is
    /// bound. Only the test-only `verify_bootstrap_code` path mints it today, so
    /// the variant stays live for `code()`, `Display` and the HTTP mapping while
    /// production reaches the same refusal through `claim_owner_github`.
    #[allow(dead_code)]
    BootstrapLocked,
    OwnerAlreadyBound,
    OwnerMismatch,
    InvalidBootstrapCode,
    MemberLoginDisabled,
    /// Reserved refusal: `public_registration` is a constant closed door, so no
    /// route can mint this code yet. It stays in the taxonomy because `code()`,
    /// `Display` and the exhaustive HTTP mapping already publish it.
    #[allow(dead_code)]
    PublicRegistrationDisabled,
    UserDisabled,
    InvalidCredentials,
    InvalidLink,
    InviteInvalid,
    CredentialAlreadyBound,
    UserNotFound,
    CannotModifyOwner,
    InvalidInput(String),
    Storage(String),
}

impl IdentityError {
    /// Stable machine code for the HTTP boundary. Safe to return: it never
    /// carries input or storage detail.
    pub fn code(&self) -> &'static str {
        match self {
            Self::BootstrapLocked => "identity_bootstrap_locked",
            Self::OwnerAlreadyBound => "identity_owner_already_bound",
            Self::OwnerMismatch => "identity_owner_mismatch",
            Self::InvalidBootstrapCode => "identity_invalid_bootstrap_code",
            Self::MemberLoginDisabled => "identity_member_login_disabled",
            Self::PublicRegistrationDisabled => "identity_public_registration_disabled",
            Self::UserDisabled => "identity_user_disabled",
            Self::InvalidCredentials => "identity_invalid_credentials",
            Self::InvalidLink => "identity_link_invalid",
            Self::InviteInvalid => "identity_invite_invalid",
            Self::CredentialAlreadyBound => "identity_credential_already_bound",
            Self::UserNotFound => "resource_not_found",
            Self::CannotModifyOwner => "identity_cannot_modify_owner",
            Self::InvalidInput(_) => "identity_invalid_input",
            Self::Storage(_) => "identity_storage_unavailable",
        }
    }
}

impl std::fmt::Display for IdentityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BootstrapLocked => f.write_str("所有者已绑定 GitHub，引导码已失效。"),
            Self::OwnerAlreadyBound => f.write_str("所有者已绑定，无法再次绑定。"),
            Self::OwnerMismatch => f.write_str("该 GitHub 账号与固定的所有者不一致。"),
            Self::InvalidBootstrapCode => f.write_str("引导码无效。"),
            Self::MemberLoginDisabled => f.write_str("普通成员登录当前未开放。"),
            Self::PublicRegistrationDisabled => f.write_str("不允许公开注册。"),
            Self::UserDisabled => f.write_str("该账号已停用。"),
            Self::InvalidCredentials => f.write_str("凭据无效。"),
            Self::InvalidLink => f.write_str("这个链接已失效或已被使用。"),
            Self::InviteInvalid => f.write_str("邀请无效或已失效。"),
            Self::CredentialAlreadyBound => f.write_str("该凭据已绑定到其他账号。"),
            Self::UserNotFound => f.write_str("找不到该账号。"),
            Self::CannotModifyOwner => f.write_str("不能修改唯一所有者的锚定身份。"),
            Self::InvalidInput(message) => write!(f, "输入不合法：{message}"),
            Self::Storage(message) => write!(f, "身份存储不可用：{message}"),
        }
    }
}

impl std::error::Error for IdentityError {}

/// One persisted credential. The password hash lives here and nowhere else; this
/// type has no `Debug` so a hash cannot reach a log line or a panic message.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredCredential {
    id: String,
    user_id: String,
    kind: CredentialKind,
    subject: String,
    #[serde(default)]
    login_or_email: Option<String>,
    #[serde(default)]
    email_verified: Option<bool>,
    linked_at: u64,
    /// PHC string from `crate::password`; only `Password` rows carry one.
    #[serde(default)]
    password_hash: Option<String>,
    /// Bumped on every secret change so a verification that started before a
    /// concurrent reset cannot commit a login afterwards.
    #[serde(default)]
    secret_version: u64,
}

impl StoredCredential {
    fn project(&self) -> PublicCredential {
        PublicCredential {
            id: self.id.clone(),
            user_id: self.user_id.clone(),
            kind: self.kind,
            subject: self.subject.clone(),
            login_or_email: self.login_or_email.clone(),
            email_verified: self.email_verified,
            linked_at: self.linked_at,
        }
    }
}

/// One persisted invite. Only the token digest is stored.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredInvite {
    id: String,
    digest: [u8; 32],
    note: String,
    created_by: String,
    created_at: u64,
    expires_at: u64,
    #[serde(default)]
    used_at: Option<u64>,
    #[serde(default)]
    used_by_user_id: Option<String>,
    #[serde(default)]
    revoked_at: Option<u64>,
    #[serde(default)]
    allowed_email: Option<String>,
    #[serde(default)]
    allowed_github_login: Option<String>,
}

impl StoredInvite {
    fn project(&self) -> InviteView {
        InviteView {
            id: self.id.clone(),
            note: self.note.clone(),
            created_by: self.created_by.clone(),
            created_at: self.created_at,
            expires_at: self.expires_at,
            used_at: self.used_at,
            used_by_user_id: self.used_by_user_id.clone(),
            revoked_at: self.revoked_at,
            allowed_email: self.allowed_email.clone(),
            allowed_github_login: self.allowed_github_login.clone(),
        }
    }
}

/// One subject permanently reserved by a deleted account.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReservedSubject {
    kind: CredentialKind,
    subject: String,
}

/// Tombstone of one deleted account: the user id and every credential subject it
/// held stay reserved so no later account can inherit them.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredTombstone {
    user_id: String,
    deleted_at: u64,
    #[serde(default)]
    credentials: Vec<ReservedSubject>,
}

/// The whole private document, exactly as it is persisted.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredIdentityDocument {
    version: u32,
    #[serde(default)]
    owner_github_id: Option<String>,
    #[serde(default)]
    owner_github_login: Option<String>,
    #[serde(default)]
    allow_member_login: bool,
    #[serde(default)]
    bootstrap_code_digest: Option<[u8; 32]>,
    #[serde(default)]
    users: Vec<UserRecord>,
    #[serde(default)]
    credentials: Vec<StoredCredential>,
    #[serde(default)]
    invites: Vec<StoredInvite>,
    #[serde(default)]
    tombstones: Vec<StoredTombstone>,
    #[serde(default)]
    audit: Vec<AuditEvent>,
    #[serde(default)]
    next_sequence: u64,
}

impl StoredIdentityDocument {
    fn empty() -> Self {
        Self {
            version: STORE_VERSION,
            owner_github_id: None,
            owner_github_login: None,
            allow_member_login: false,
            bootstrap_code_digest: None,
            users: Vec::new(),
            credentials: Vec::new(),
            invites: Vec::new(),
            tombstones: Vec::new(),
            audit: Vec::new(),
            next_sequence: 0,
        }
    }
}

/// Durable, process-local Web identity store.
///
/// One mutex serializes every decision; PBKDF2 work and store writes are the only
/// operations that dominate a call, and password verification runs outside the
/// lock on a snapshot that is re-checked before anything is committed.
pub struct IdentityStore {
    path: Option<PathBuf>,
    owner_github_required: bool,
    pinned_owner_github_id: Option<String>,
    /// Pinned owner GitHub login, normalized at open. Nothing reads it yet: the
    /// pinned id is the admission fact and the stored login is the one the store
    /// publishes, but the pin is part of the documented open contract, so the
    /// field stays until a caller needs it.
    #[allow(dead_code)] // open() validates the pinned login; no read path consumes it yet.
    pinned_owner_github_login: Option<String>,
    /// Fixed-cost verification target for unknown identifiers, built on first
    /// use so an unknown account costs the same PBKDF2 as a wrong password.
    dummy_hash: OnceLock<String>,
    state: Mutex<StoredIdentityDocument>,
    /// Deliberately memory-only: restart invalidates outstanding mail links and
    /// rate windows. No schema change. Lock order, when both are needed: mail,
    /// then state. A failed durable commit never consumes a valid mail token.
    mail: Mutex<MailState>,
}

const MAIL_TTL_MS: u64 = 30 * 60 * 1000;

/// Test-only shortening hook for loopback acceptance (`A07` expiry check).
/// Only honored when `LOOM_OAUTH_ALLOW_TEST_ENDPOINTS=1` and strictly clamped
/// to 1..=120s so it can never disable expiry or stretch past `MAIL_TTL_MS`.
fn mail_ttl_ms() -> u64 {
    if std::env::var("LOOM_OAUTH_ALLOW_TEST_ENDPOINTS").as_deref() == Ok("1") {
        if let Ok(raw) = std::env::var("LOOM_TEST_AUTH_MAIL_TTL_MS") {
            if let Ok(ms) = raw.trim().parse::<u64>() {
                return ms.clamp(1_000, 120_000);
            }
        }
    }
    MAIL_TTL_MS
}
const MAIL_EMAIL_WINDOW_MS: u64 = 10 * 60 * 1000;
const MAIL_IP_WINDOW_MS: u64 = 60 * 60 * 1000;
const MAX_MAIL_TOKENS: usize = 64;
const MAX_MAIL_BUCKETS: usize = 4096;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MailPurpose {
    Reset,
    Verify,
}
impl MailPurpose {
    fn domain(self) -> &'static [u8] {
        match self {
            Self::Reset => b"loom-web-password-reset-v1\0",
            Self::Verify => b"loom-web-email-verification-v1\0",
        }
    }
}
struct MailToken {
    digest: [u8; 32],
    purpose: MailPurpose,
    user_id: String,
    credential_id: String,
    email: String,
    secret_version: u64,
    expires_at: u64,
}
struct MailBucket {
    key: [u8; 32],
    times: VecDeque<u64>,
}
#[derive(Default)]
struct MailState {
    tokens: Vec<MailToken>,
    ips: Vec<MailBucket>,
    emails: Vec<MailBucket>,
}
/// Raw token exists only in the immediate delivery job. Never Debug/Serialize.
pub(crate) struct IssuedMail {
    pub user_id: String,
    pub email: String,
    pub token: String,
}

fn mail_address(subject: &str) -> Option<String> {
    normalize_identifier(subject)
        .ok()
        .filter(|email| email.contains('@'))
}

fn admit_bucket(
    buckets: &mut Vec<MailBucket>,
    key: [u8; 32],
    now: u64,
    window: u64,
    limit: usize,
    count_denied: bool,
) -> bool {
    for bucket in buckets.iter_mut() {
        bucket.times.retain(|at| now.saturating_sub(*at) < window);
    }
    buckets.retain(|bucket| !bucket.times.is_empty());
    let index = match buckets.iter().position(|bucket| bucket.key == key) {
        Some(index) => index,
        None if buckets.len() < MAX_MAIL_BUCKETS => {
            buckets.push(MailBucket {
                key,
                times: VecDeque::new(),
            });
            buckets.len() - 1
        }
        // Never evict a live bucket to admit another identity/IP.
        None => return false,
    };
    let bucket = &mut buckets[index];
    let allowed = bucket.times.len() < limit;
    if allowed || count_denied {
        if bucket.times.len() == limit {
            bucket.times.pop_front();
        }
        bucket.times.push_back(now);
    }
    allowed
}

impl IdentityStore {
    /// Opens the sidecar next to the credential store, or starts a new one.
    ///
    /// While no owner is bound a fresh one-time bootstrap code is minted on
    /// every open, persisted as a digest, and returned exactly once — so an
    /// operator always holds a usable code and a stale code from a previous
    /// start can never be replayed after the claim either. Once the owner is
    /// bound no code exists and `None` is returned.
    ///
    /// A damaged, oversized, future-version or link-shaped document fails closed
    /// instead of being treated as empty. A pinned owner id that disagrees with
    /// the stored owner is a hard open error: a bootstrap must never overwrite a
    /// mismatched id. Use [`reset_owner_github`] as the explicit recovery step.
    pub fn open(
        data_dir: &Path,
        owner_github_required: bool,
        pinned_owner_github_id: Option<String>,
        pinned_owner_github_login: Option<String>,
    ) -> anyhow::Result<(Self, Option<String>)> {
        let pinned_owner_github_id = match pinned_owner_github_id {
            Some(id) => {
                Some(normalize_github_id(&id).context("pinned owner GitHub id is invalid")?)
            }
            None => None,
        };
        let pinned_owner_github_login = match pinned_owner_github_login {
            Some(login) => Some(
                normalize_github_login(&login).context("pinned owner GitHub login is invalid")?,
            ),
            None => None,
        };
        let path = data_dir.join(STORE_FILE);
        let mut document = read_document(&path)?.unwrap_or_else(StoredIdentityDocument::empty);
        if let (Some(pinned), Some(bound)) = (&pinned_owner_github_id, &document.owner_github_id) {
            ensure!(
                pinned == bound,
                "the stored owner GitHub id does not match the pinned id; run the owner reset before starting Web"
            );
        }
        let bootstrap = if document.owner_github_id.is_none() {
            let code = new_code()?;
            document.bootstrap_code_digest = Some(digest(BOOTSTRAP_DIGEST_DOMAIN, &code));
            write_document(&path, &document)?;
            Some(code)
        } else if document.bootstrap_code_digest.take().is_some() {
            write_document(&path, &document)?;
            None
        } else {
            None
        };
        Ok((
            Self {
                path: Some(path),
                owner_github_required,
                pinned_owner_github_id,
                pinned_owner_github_login,
                dummy_hash: OnceLock::new(),
                state: Mutex::new(document),
                mail: Mutex::new(MailState::default()),
            },
            bootstrap,
        ))
    }

    /// Count EVERY public request by the socket peer, before email admission or
    /// lookup. Denied requests extend the bounded last-ten sliding window too.
    pub(crate) fn admit_mail_ip(&self, ip: &str, now: u64) -> bool {
        let mut mail = self.mail.lock().expect("mail state poisoned");
        admit_bucket(
            &mut mail.ips,
            digest(b"loom-mail-ip\0", ip),
            now,
            MAIL_IP_WINDOW_MS,
            10,
            true,
        )
    }

    /// Per-email sliding window (3 / 10 min) evaluated before any credential lookup
    /// so rate limiting never leaks whether an address is registered.
    pub(crate) fn admit_mail_email(&self, email: &str, now: u64) -> bool {
        let Some(email) = mail_address(email) else {
            return true;
        };
        let mut mail = self.mail.lock().expect("mail state poisoned");
        admit_bucket(
            &mut mail.emails,
            digest(b"loom-mail-email\0", &email),
            now,
            MAIL_EMAIL_WINDOW_MS,
            3,
            false,
        )
    }

    pub(crate) fn email_verification(&self, user_id: &str) -> (Option<String>, bool) {
        let state = self.state.lock().expect("identity store poisoned");
        state
            .credentials
            .iter()
            .find(|c| c.user_id == user_id && c.kind == CredentialKind::Password)
            .map(|c| (mail_address(&c.subject), c.email_verified == Some(true)))
            .unwrap_or((None, false))
    }

    /// All sends (automatic registration/address changes, resend and reset) share
    /// this email bucket. Public callers receive no eligibility information.
    /// Ok(None) means no eligible password email; Err means throttled/capacity.
    pub(crate) fn issue_mail(
        &self,
        purpose: MailPurpose,
        email: &str,
        user_id: Option<&str>,
        now: u64,
    ) -> Result<Option<IssuedMail>, IdentityError> {
        self.issue_mail_inner(purpose, email, user_id, now, true)
    }

    /// Variant for handlers that already admitted the per-email bucket synchronously
    /// before spawning background delivery (so one request never consumes two slots).
    pub(crate) fn issue_mail_admitted(
        &self,
        purpose: MailPurpose,
        email: &str,
        user_id: Option<&str>,
        now: u64,
    ) -> Result<Option<IssuedMail>, IdentityError> {
        self.issue_mail_inner(purpose, email, user_id, now, false)
    }

    fn issue_mail_inner(
        &self,
        purpose: MailPurpose,
        email: &str,
        user_id: Option<&str>,
        now: u64,
        check_email_quota: bool,
    ) -> Result<Option<IssuedMail>, IdentityError> {
        let Some(email) = mail_address(email) else {
            return Ok(None);
        };
        let mut mail = self.mail.lock().expect("mail state poisoned");
        if check_email_quota
            && !admit_bucket(
                &mut mail.emails,
                digest(b"loom-mail-email\0", &email),
                now,
                MAIL_EMAIL_WINDOW_MS,
                3,
                false,
            )
        {
            return Err(IdentityError::InvalidInput("邮件请求过于频繁。".into()));
        }
        let mut guard = self.state.lock().expect("identity store poisoned");
        let credential = guard.credentials.iter().find(|c| {
            c.kind == CredentialKind::Password
                && c.subject == email
                && user_id.is_none_or(|id| c.user_id == id)
                && c.password_hash.is_some()
                && (purpose != MailPurpose::Reset || c.email_verified == Some(true))
                && guard
                    .users
                    .iter()
                    .any(|u| u.id == c.user_id && u.status == UserStatus::Active)
        });
        let Some(credential) = credential else {
            return Ok(None);
        };
        if purpose == MailPurpose::Verify && credential.email_verified == Some(true) {
            return Ok(None);
        }
        mail.tokens.retain(|t| t.expires_at > now);
        let replacing = mail
            .tokens
            .iter()
            .any(|t| t.user_id == credential.user_id && t.purpose == purpose);
        if !replacing && mail.tokens.len() >= MAX_MAIL_TOKENS {
            return Err(IdentityError::InvalidInput("邮件请求容量已满。".into()));
        }
        let raw = new_code().map_err(|e| storage_error("邮件凭证无法生成", &e))?;
        let token_sha256: String = Sha256::digest(raw.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let token = MailToken {
            digest: digest(purpose.domain(), &raw),
            purpose,
            user_id: credential.user_id.clone(),
            credential_id: credential.id.clone(),
            email: email.clone(),
            secret_version: credential.secret_version,
            expires_at: now.saturating_add(mail_ttl_ms()),
        };
        let issued = IssuedMail {
            user_id: token.user_id.clone(),
            email,
            token: raw,
        };
        let mut next = guard.clone();
        push_audit(
            &mut next,
            AuditDraft {
                action: "auth.mail_issued",
                actor: user_id,
                user_id: Some(&issued.user_id),
                method: Some(if purpose == MailPurpose::Reset {
                    "reset"
                } else {
                    "verify"
                }),
                ip: None,
                detail: json!({"mailSha256": token_sha256}),
            },
        );
        self.commit(&mut guard, next)?;
        mail.tokens
            .retain(|t| !(t.user_id == token.user_id && t.purpose == purpose));
        mail.tokens.push(token);
        Ok(Some(issued))
    }

    /// The caller holds the HTTP identity-transition WRITE fence; all login to
    /// ticket/session paths hold READ. Under mail -> identity locks revalidate
    /// binding, revoke all Sessions first, commit the credential+audit, THEN
    /// consume. Revoke/save errors leave a valid token retryable. No await or
    /// token pre-consumption can open an address/password-change race.
    pub(crate) fn reset_password_with_mail(
        &self,
        raw: &str,
        password: &str,
        now: u64,
        revoke: impl FnOnce(&str) -> Result<(), IdentityError>,
    ) -> Result<(), IdentityError> {
        if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(IdentityError::InvalidLink);
        }
        validate_password_policy(password)?;
        self.consume_mail(
            raw,
            MailPurpose::Reset,
            now,
            || {
                hash_password(password)
                    .map(Some)
                    .map_err(|e| storage_error("密码无法哈希", &e))
            },
            revoke,
        )
    }

    pub(crate) fn verify_email_with_mail(&self, raw: &str, now: u64) -> Result<(), IdentityError> {
        self.consume_mail(raw, MailPurpose::Verify, now, || Ok(None), |_| Ok(()))
    }

    fn consume_mail(
        &self,
        raw: &str,
        purpose: MailPurpose,
        now: u64,
        prepare_hash: impl FnOnce() -> Result<Option<String>, IdentityError>,
        revoke: impl FnOnce(&str) -> Result<(), IdentityError>,
    ) -> Result<(), IdentityError> {
        if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(IdentityError::InvalidLink);
        }
        let mut mail = self.mail.lock().expect("mail state poisoned");
        let candidate = digest(purpose.domain(), raw);
        let token = mail
            .tokens
            .iter()
            .find(|t| {
                t.purpose == purpose && bool::from(t.digest.ct_eq(&candidate)) && t.expires_at > now
            })
            .ok_or(IdentityError::InvalidLink)?;
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let index = next
            .credentials
            .iter()
            .position(|c| {
                c.id == token.credential_id
                    && c.user_id == token.user_id
                    && c.kind == CredentialKind::Password
                    && c.subject == token.email
                    && c.secret_version == token.secret_version
                    && (purpose != MailPurpose::Reset || c.email_verified == Some(true))
            })
            .ok_or(IdentityError::InvalidLink)?;
        let user = user_position(&next, &token.user_id).ok_or(IdentityError::InvalidLink)?;
        if next.users[user].status != UserStatus::Active {
            return Err(IdentityError::InvalidLink);
        }
        // Lazy PBKDF2 only after the live proof AND current credential binding
        // have been checked. Random 64-hex proofs must not do expensive work
        // under the global issuance fence. Keep both locks through commit so
        // proof/address/password cannot change between this check and save.
        let hash = prepare_hash()?;
        revoke(&token.user_id)?;
        match purpose {
            MailPurpose::Reset => {
                next.credentials[index].password_hash = hash;
                next.credentials[index].secret_version = next.credentials[index]
                    .secret_version
                    .checked_add(1)
                    .ok_or(IdentityError::InvalidLink)?;
            }
            MailPurpose::Verify => {
                next.credentials[index].email_verified = Some(true);
                next.users[user].email = Some(token.email.clone());
            }
        }
        next.users[user].updated_at = bump_updated_at(next.users[user].updated_at, now);
        push_audit(
            &mut next,
            AuditDraft {
                action: if purpose == MailPurpose::Reset {
                    "auth.password_reset"
                } else {
                    "auth.email_verified"
                },
                actor: Some(&token.user_id),
                user_id: Some(&token.user_id),
                method: Some("email"),
                ip: None,
                detail: json!({"sessionsRevoked": purpose == MailPurpose::Reset}),
            },
        );
        let user_id = token.user_id.clone();
        self.commit(&mut guard, next)?;
        mail.tokens.retain(|t| {
            !(t.user_id == user_id && (purpose == MailPurpose::Reset || t.purpose == purpose))
        });
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn mail_test_store() -> Self {
        let code = new_code().unwrap();
        let mut document = StoredIdentityDocument::empty();
        document.bootstrap_code_digest = Some(digest(BOOTSTRAP_DIGEST_DOMAIN, &code));
        let store = Self {
            path: None,
            owner_github_required: true,
            pinned_owner_github_id: None,
            pinned_owner_github_login: None,
            dummy_hash: OnceLock::new(),
            state: Mutex::new(document),
            mail: Mutex::new(MailState::default()),
        };
        store
            .claim_owner_github("42", "echo", None, None, Some(&code))
            .unwrap();
        store
    }

    /// Public authentication policy. Safe to read before login: it exposes the
    /// owner's own GitHub identity and no other account.
    pub fn settings(&self) -> AuthSettings {
        let document = self.state.lock().expect("identity store poisoned");
        AuthSettings {
            // Closed for good: no method anywhere accepts a self-registration.
            public_registration: false,
            allow_member_login: document.allow_member_login,
            owner_github_required: self.owner_github_required,
            owner_github_bound: document.owner_github_id.is_some(),
            owner_github_id: document.owner_github_id.clone(),
            owner_github_login: document.owner_github_login.clone(),
            has_bootstrap_code: document.owner_github_id.is_none()
                && document.bootstrap_code_digest.is_some(),
        }
    }

    /// Owner-only toggle for member login. Registration cannot be opened.
    pub fn update_settings(
        &self,
        allow_member_login: bool,
        actor: &str,
    ) -> std::result::Result<AuthSettings, IdentityError> {
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        authorize_owner(&next, actor, self.owner_github_required)?;
        if next.allow_member_login != allow_member_login {
            next.allow_member_login = allow_member_login;
            push_audit(
                &mut next,
                AuditDraft {
                    action: "settings.member_login",
                    actor: Some(actor),
                    user_id: None,
                    method: None,
                    ip: None,
                    detail: json!({ "allowMemberLogin": allow_member_login }),
                },
            );
            self.commit(&mut guard, next)?;
        }
        drop(guard);
        Ok(self.settings())
    }

    /// Every identity. Transport must gate this to the Owner.
    pub fn list_users(&self) -> Vec<UserRecord> {
        self.state
            .lock()
            .expect("identity store poisoned")
            .users
            .clone()
    }

    /// One identity. Transport must gate this to the Owner or the same user.
    pub fn get_user(&self, user_id: &str) -> Option<UserRecord> {
        self.state
            .lock()
            .expect("identity store poisoned")
            .users
            .iter()
            .find(|user| user.id == user_id)
            .cloned()
    }

    /// One page of the minimal member directory: the active identities a
    /// signed-in caller may name in a device-share picker, never itself, and
    /// never an address or a phone number. Trimmed port of the reference
    /// `member_directory.py:32-69` (`search`) and `:89-94` (`member_view`), with
    /// offset paging in place of the cursor and the ACL tenant spelling added.
    ///
    /// `q` is a trimmed, case-insensitive substring over the *public* display
    /// name, the public username and the identity id — never over the stored
    /// name, which may be an address. `limit` is capped at [`MAX_DIRECTORY_PAGE`]
    /// and `offset` walks a fixed order, so pages never repeat or skip a row. An
    /// unknown or disabled caller is refused before anything is enumerated.
    pub fn list_member_directory(
        &self,
        actor: &str,
        q: Option<&str>,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> std::result::Result<MemberDirectoryPage, IdentityError> {
        let needle = normalize_directory_query(q)?;
        let document = self.state.lock().expect("identity store poisoned");
        let Some(position) = user_position(&document, actor) else {
            return Err(IdentityError::UserNotFound);
        };
        if document.users[position].status != UserStatus::Active {
            return Err(IdentityError::UserDisabled);
        }
        let mut rows: Vec<(String, MemberDirectoryEntry)> = Vec::new();
        for user in &document.users {
            if user.status != UserStatus::Active || user.id == actor {
                continue;
            }
            let username = directory_username(&document.credentials, &user.id);
            let display_name = public_display_name(user, username.as_deref());
            if !directory_matches(&needle, &display_name, user, username.as_deref()) {
                continue;
            }
            let sort_key = display_name.to_lowercase();
            rows.push((
                sort_key,
                MemberDirectoryEntry {
                    tenant_id: directory_tenant(user),
                    user_id: user.id.clone(),
                    display_name,
                    username,
                },
            ));
        }
        // Two stable passes: id first, then the case-folded public name.
        rows.sort_by(|left, right| left.1.user_id.cmp(&right.1.user_id));
        rows.sort_by(|left, right| left.0.cmp(&right.0));
        let matched = rows.len();
        let limit = directory_page_limit(limit);
        let offset = offset.unwrap_or(0);
        let items: Vec<MemberDirectoryEntry> = rows
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|(_, entry)| entry)
            .collect();
        // Only a page that stops short of the end has a next one; an offset past
        // the end is the same `None`, never a wrapped window.
        let consumed = offset.saturating_add(items.len());
        let next_offset = (consumed < matched).then_some(consumed);
        Ok(MemberDirectoryPage { items, next_offset })
    }

    /// Owner-only deletion marker, retained after the live row is removed.
    /// A caller may retry cascade cleanup after a crash without reviving the user.
    pub fn deleted_at_for_user(
        &self,
        user_id: &str,
        actor: &str,
    ) -> std::result::Result<Option<u64>, IdentityError> {
        let document = self.state.lock().expect("identity store poisoned");
        authorize_owner(&document, actor, self.owner_github_required)?;
        Ok(document
            .tombstones
            .iter()
            .find(|tombstone| tombstone.user_id == user_id)
            .map(|tombstone| tombstone.deleted_at))
    }

    /// Credentials of one identity, never including a password hash. Transport
    /// must gate this to the Owner or the same user.
    pub fn list_credentials_for_user(&self, user_id: &str) -> Vec<PublicCredential> {
        self.state
            .lock()
            .expect("identity store poisoned")
            .credentials
            .iter()
            .filter(|credential| credential.user_id == user_id)
            .map(StoredCredential::project)
            .collect()
    }

    /// Re-check for the auth path: a live Session must belong to an `Active`
    /// identity. Unknown and tombstoned ids are the same refusal.
    pub fn is_user_active_for_session(
        &self,
        user_id: &str,
    ) -> std::result::Result<UserRole, IdentityError> {
        let document = self.state.lock().expect("identity store poisoned");
        let user = document
            .users
            .iter()
            .find(|user| user.id == user_id)
            .ok_or(IdentityError::UserNotFound)?;
        if user.status != UserStatus::Active {
            return Err(IdentityError::UserDisabled);
        }
        Ok(user.role)
    }

    /// Checks the one-time owner bootstrap code without consuming it.
    ///
    /// Once the owner is bound the code is gone for good, so a leaked old value
    /// reports [`IdentityError::BootstrapLocked`] rather than working again.
    /// Production claims through [`Self::claim_owner_github`], which verifies the
    /// same digest inline; this read-only form is kept for the claim fixtures.
    #[cfg(test)]
    pub fn verify_bootstrap_code(&self, code: &str) -> std::result::Result<(), IdentityError> {
        let document = self.state.lock().expect("identity store poisoned");
        if document.owner_github_id.is_some() {
            return Err(IdentityError::BootstrapLocked);
        }
        let Some(stored) = document.bootstrap_code_digest else {
            return Err(IdentityError::InvalidBootstrapCode);
        };
        let candidate = digest(BOOTSTRAP_DIGEST_DOMAIN, code);
        if bool::from(stored.ct_eq(&candidate)) {
            Ok(())
        } else {
            Err(IdentityError::InvalidBootstrapCode)
        }
    }

    /// Establishes the single owner by binding a verified GitHub numeric id.
    ///
    /// `github_id` must already be server-verified; this store only validates
    /// its shape, uniqueness and the pinned-id match. When
    /// `owner_github_required` is set (the default) the bootstrap code is
    /// mandatory; a deployment that opts out may claim from a trusted loopback
    /// Host without it, which is documented as a deliberate weakening.
    pub fn claim_owner_github(
        &self,
        github_id: &str,
        login: &str,
        email: Option<&str>,
        avatar_url: Option<&str>,
        bootstrap_code: Option<&str>,
    ) -> std::result::Result<UserRecord, IdentityError> {
        let github_id = normalize_github_id(github_id)
            .map_err(|_| IdentityError::InvalidInput(String::from("GitHub 数字 id 不合法。")))?;
        let login = normalize_github_login(login)
            .map_err(|_| IdentityError::InvalidInput(String::from("GitHub 账号不合法。")))?;
        let email = normalize_optional_email(email)?;
        let avatar_url = normalize_optional_url(avatar_url)?;
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        if next.owner_github_id.is_some() {
            return Err(IdentityError::OwnerAlreadyBound);
        }
        if let Some(pinned) = &self.pinned_owner_github_id
            && pinned != &github_id
        {
            return Err(IdentityError::OwnerMismatch);
        }
        match (next.bootstrap_code_digest, bootstrap_code) {
            (Some(stored), Some(code)) => {
                if !bool::from(stored.ct_eq(&digest(BOOTSTRAP_DIGEST_DOMAIN, code))) {
                    return Err(IdentityError::InvalidBootstrapCode);
                }
            }
            (None, _) if self.owner_github_required => {
                return Err(IdentityError::InvalidBootstrapCode);
            }
            _ if self.owner_github_required => return Err(IdentityError::InvalidBootstrapCode),
            _ => {}
        }
        ensure_capacity_for_new_user(&next)?;
        let now = wall_clock();
        let user = UserRecord {
            id: OWNER_USER_ID.to_owned(),
            role: UserRole::Owner,
            status: UserStatus::Active,
            display_name: login.clone(),
            avatar_url,
            email,
            created_at: now,
            updated_at: now,
            last_login_at: Some(now),
            last_login_ip: None,
        };
        next.users.retain(|existing| existing.id != OWNER_USER_ID);
        next.credentials
            .retain(|credential| credential.user_id != OWNER_USER_ID);
        // A stale reservation on the fixed id would make this claim invalid at
        // the load-time check; the owner id is never a reserved identity.
        next.tombstones
            .retain(|tombstone| tombstone.user_id != OWNER_USER_ID);
        next.users.push(user.clone());
        let anchor = StoredCredential {
            id: mint(&mut next, ID_PREFIX_CREDENTIAL),
            user_id: OWNER_USER_ID.to_owned(),
            kind: CredentialKind::Github,
            subject: github_id.clone(),
            login_or_email: Some(login.clone()),
            email_verified: None,
            linked_at: now,
            password_hash: None,
            secret_version: 0,
        };
        next.credentials.push(anchor);
        next.owner_github_id = Some(github_id.clone());
        next.owner_github_login = Some(login);
        next.bootstrap_code_digest = None;
        push_audit(
            &mut next,
            AuditDraft {
                action: "owner.claimed",
                actor: Some(OWNER_USER_ID),
                user_id: Some(OWNER_USER_ID),
                method: Some("github"),
                ip: None,
                detail: json!({ "githubId": github_id }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(user)
    }

    /// Logs one provider-verified identity in. Never provisions: an unknown
    /// subject is [`IdentityError::InvalidCredentials`], so a public visitor can
    /// not create an account by presenting a provider identity.
    pub fn authenticate_oauth(
        &self,
        provider: CredentialKind,
        subject: &str,
        ip: Option<&str>,
    ) -> std::result::Result<UserRecord, IdentityError> {
        let (kind, subject) = normalize_external(provider, subject)?;
        let ip = normalize_ip(ip);
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let credential = next
            .credentials
            .iter()
            .find(|credential| credential.kind == kind && credential.subject == subject)
            .cloned()
            .ok_or(IdentityError::InvalidCredentials)?;
        let position =
            user_position(&next, &credential.user_id).ok_or(IdentityError::InvalidCredentials)?;
        if next.users[position].status != UserStatus::Active {
            return Err(IdentityError::UserDisabled);
        }
        if next.users[position].role == UserRole::Member && !next.allow_member_login {
            return Err(IdentityError::MemberLoginDisabled);
        }
        let now = wall_clock();
        next.users[position].last_login_at = Some(now);
        next.users[position].last_login_ip = ip.clone();
        // Ordinary sign-in records `last_login_at`/`last_login_ip` without mutating
        // `updated_at`, which tracks identity/status/credential lifecycle changes
        // (checked by device-share grant fencing).
        let user = next.users[position].clone();
        push_audit(
            &mut next,
            AuditDraft {
                action: "auth.login",
                actor: Some(user.id.as_str()),
                user_id: Some(user.id.as_str()),
                method: Some(kind.audit_name()),
                ip: ip.as_deref(),
                detail: json!({ "provider": kind.audit_name() }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(user)
    }

    /// Logs one username-or-email password identity in.
    ///
    /// The PBKDF2 verification runs outside the lock against a snapshot, then
    /// the credential's `secret_version`, subject and owner are re-checked under
    /// the lock before anything is committed, so a concurrent password reset can
    /// never let the old password mint a login. An unknown identifier still pays
    /// one full PBKDF2, and a disabled or closed account reports the same
    /// refusal after verifying, so the answer does not reveal which accounts
    /// exist.
    pub fn authenticate_password(
        &self,
        identifier: &str,
        password: &str,
        ip: Option<&str>,
    ) -> std::result::Result<UserRecord, IdentityError> {
        let normalized = match normalize_identifier(identifier) {
            Ok(normalized) => normalized,
            Err(_) => {
                let _ = verify_password(password, self.dummy_password_hash());
                return Err(IdentityError::InvalidCredentials);
            }
        };
        let ip = normalize_ip(ip);
        let snapshot = {
            let document = self.state.lock().expect("identity store poisoned");
            document
                .credentials
                .iter()
                .find(|credential| {
                    credential.kind == CredentialKind::Password && credential.subject == normalized
                })
                .and_then(|credential| {
                    credential.password_hash.as_ref().map(|hash| {
                        (
                            credential.id.clone(),
                            credential.user_id.clone(),
                            hash.clone(),
                            credential.secret_version,
                        )
                    })
                })
        };
        let Some((credential_id, user_id, encoded_hash, secret_version)) = snapshot else {
            let _ = verify_password(password, self.dummy_password_hash());
            return Err(IdentityError::InvalidCredentials);
        };
        if !verify_password(password, &encoded_hash) {
            return Err(IdentityError::InvalidCredentials);
        }
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let current = next
            .credentials
            .iter()
            .find(|credential| credential.id == credential_id)
            .ok_or(IdentityError::InvalidCredentials)?;
        if current.user_id != user_id
            || current.secret_version != secret_version
            || current.subject != normalized
        {
            return Err(IdentityError::InvalidCredentials);
        }
        let position = user_position(&next, &user_id).ok_or(IdentityError::InvalidCredentials)?;
        if next.users[position].status != UserStatus::Active {
            return Err(IdentityError::UserDisabled);
        }
        if next.users[position].role == UserRole::Member && !next.allow_member_login {
            return Err(IdentityError::MemberLoginDisabled);
        }
        let now = wall_clock();
        next.users[position].last_login_at = Some(now);
        next.users[position].last_login_ip = ip.clone();
        // Ordinary sign-in records `last_login_at`/`last_login_ip` without mutating
        // `updated_at`, which tracks identity/status/credential lifecycle changes
        // (checked by device-share grant fencing).
        let user = next.users[position].clone();
        push_audit(
            &mut next,
            AuditDraft {
                action: "auth.login",
                actor: Some(user.id.as_str()),
                user_id: Some(user.id.as_str()),
                method: Some("password"),
                ip: ip.as_deref(),
                detail: json!({ "provider": "password" }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(user)
    }

    /// Links one provider-verified credential to an existing account.
    ///
    /// The transport must prove the caller *is* `user_id` before calling: this
    /// signature carries no actor, so the store cannot re-check it. Linking never
    /// merges accounts — a subject that is already bound is a hard conflict, and
    /// a matching email is never used to find a target.
    pub fn bind_oauth_credential(
        &self,
        user_id: &str,
        provider: CredentialKind,
        subject: &str,
        login_or_email: Option<&str>,
        email_verified: Option<bool>,
    ) -> std::result::Result<PublicCredential, IdentityError> {
        let (kind, subject) = normalize_external(provider, subject)?;
        let login_or_email =
            match login_or_email {
                Some(value) => Some(normalize_identifier(value).map_err(|_| {
                    IdentityError::InvalidInput(String::from("外部登录标识不合法。"))
                })?),
                None => None,
            };
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let position = user_position(&next, user_id).ok_or(IdentityError::UserNotFound)?;
        if next.users[position].role == UserRole::Owner && kind == CredentialKind::Github {
            let anchor = next
                .owner_github_id
                .clone()
                .ok_or(IdentityError::OwnerMismatch)?;
            if anchor != subject {
                return Err(IdentityError::OwnerMismatch);
            }
        }
        if subject_taken(&next, kind, &subject) {
            return Err(IdentityError::CredentialAlreadyBound);
        }
        let owned = next
            .credentials
            .iter()
            .filter(|credential| credential.user_id == user_id)
            .count();
        if owned >= MAX_CREDENTIALS_PER_USER {
            return Err(IdentityError::InvalidInput(String::from(
                "该账号的凭据数量已达上限。",
            )));
        }
        if next.credentials.len() >= MAX_CREDENTIALS {
            return Err(IdentityError::InvalidInput(String::from(
                "身份存储的凭据数量已达上限。",
            )));
        }
        let now = wall_clock();
        let credential = StoredCredential {
            id: mint(&mut next, ID_PREFIX_CREDENTIAL),
            user_id: user_id.to_owned(),
            kind,
            subject: subject.clone(),
            login_or_email,
            email_verified,
            linked_at: now,
            password_hash: None,
            secret_version: 0,
        };
        let projection = credential.project();
        next.credentials.push(credential);
        next.users[position].updated_at = bump_updated_at(next.users[position].updated_at, now);
        push_audit(
            &mut next,
            AuditDraft {
                action: "credential.linked",
                actor: Some(user_id),
                user_id: Some(user_id),
                method: Some(kind.audit_name()),
                ip: None,
                detail: json!({ "provider": kind.audit_name() }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(projection)
    }

    /// Creates or replaces the one password credential of an account.
    ///
    /// Authorized for the Owner (administrative reset) or the account itself;
    /// every other actor is reported as unknown. The identifier is normalized
    /// here, never treated as a verified address, and never used to merge
    /// accounts. The PBKDF2 hash is produced before the lock is taken.
    pub fn set_password_credential(
        &self,
        user_id: &str,
        identifier: &str,
        password: &str,
        actor: &str,
    ) -> std::result::Result<PublicCredential, IdentityError> {
        let identifier = normalize_identifier(identifier)
            .map_err(|_| IdentityError::InvalidInput(String::from("标识符不合法。")))?;
        validate_password_policy(password)?;
        let hash =
            hash_password(password).map_err(|error| storage_error("密码无法哈希", &error))?;
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        authorize_self_or_owner(&next, actor, user_id, self.owner_github_required)?;
        let position = user_position(&next, user_id).ok_or(IdentityError::UserNotFound)?;
        if subject_taken(&next, CredentialKind::Password, &identifier) {
            let owned = next.credentials.iter().any(|credential| {
                credential.kind == CredentialKind::Password
                    && credential.subject == identifier
                    && credential.user_id == user_id
            });
            if !owned {
                return Err(IdentityError::CredentialAlreadyBound);
            }
        }
        let existing = next.credentials.iter().position(|credential| {
            credential.kind == CredentialKind::Password && credential.user_id == user_id
        });
        let now = wall_clock();
        let projection = match existing {
            Some(index) => {
                if next.credentials[index].subject != identifier {
                    next.credentials[index].email_verified = None;
                    next.users[position].email = None;
                }
                next.credentials[index].subject = identifier;
                next.credentials[index].login_or_email = None;
                next.credentials[index].password_hash = Some(hash);
                next.credentials[index].secret_version =
                    next.credentials[index].secret_version.saturating_add(1);
                next.credentials[index].project()
            }
            None => {
                let owned = next
                    .credentials
                    .iter()
                    .filter(|credential| credential.user_id == user_id)
                    .count();
                if owned >= MAX_CREDENTIALS_PER_USER {
                    return Err(IdentityError::InvalidInput(String::from(
                        "该账号的凭据数量已达上限。",
                    )));
                }
                if next.credentials.len() >= MAX_CREDENTIALS {
                    return Err(IdentityError::InvalidInput(String::from(
                        "身份存储的凭据数量已达上限。",
                    )));
                }
                let credential = StoredCredential {
                    id: mint(&mut next, ID_PREFIX_CREDENTIAL),
                    user_id: user_id.to_owned(),
                    kind: CredentialKind::Password,
                    subject: identifier,
                    login_or_email: None,
                    email_verified: None,
                    linked_at: now,
                    password_hash: Some(hash),
                    secret_version: 1,
                };
                let projection = credential.project();
                next.credentials.push(credential);
                projection
            }
        };
        next.users[position].updated_at = bump_updated_at(next.users[position].updated_at, now);
        let replaced = existing.is_some();
        push_audit(
            &mut next,
            AuditDraft {
                action: "credential.password_set",
                actor: Some(actor),
                user_id: Some(user_id),
                method: Some("password"),
                ip: None,
                detail: json!({ "replaced": replaced }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(projection)
    }

    /// Removes one credential from one account.
    ///
    /// The owner's GitHub anchor and any account's last credential are refused,
    /// so a single call can never lock an identity out. The transport must prove
    /// the caller is `user_id` or the Owner; this signature carries no actor.
    pub fn unbind_credential(
        &self,
        user_id: &str,
        credential_id: &str,
    ) -> std::result::Result<(), IdentityError> {
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let position = next
            .credentials
            .iter()
            .position(|credential| credential.id == credential_id && credential.user_id == user_id)
            .ok_or(IdentityError::UserNotFound)?;
        let user = next
            .users
            .iter()
            .find(|user| user.id == user_id)
            .cloned()
            .ok_or(IdentityError::UserNotFound)?;
        if user.role == UserRole::Owner
            && next.credentials[position].kind == CredentialKind::Github
            && next.owner_github_id.as_deref() == Some(next.credentials[position].subject.as_str())
        {
            return Err(IdentityError::CannotModifyOwner);
        }
        let owned = next
            .credentials
            .iter()
            .filter(|credential| credential.user_id == user_id)
            .count();
        if owned <= 1 {
            return Err(if user.role == UserRole::Owner {
                IdentityError::CannotModifyOwner
            } else {
                IdentityError::InvalidInput(String::from("不能解绑账号的最后一个凭据。"))
            });
        }
        let removed = next.credentials.remove(position);
        if let Some(user) = next.users.iter_mut().find(|user| user.id == user_id) {
            user.updated_at = bump_updated_at(user.updated_at, wall_clock());
        }
        push_audit(
            &mut next,
            AuditDraft {
                action: "credential.unlinked",
                actor: Some(user_id),
                user_id: Some(user_id),
                method: Some(removed.kind.audit_name()),
                ip: None,
                detail: json!({ "provider": removed.kind.audit_name() }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(())
    }

    /// Owner-issued one-time invite. The token is returned once; only its digest
    /// is persisted, and redemption consumes it exactly once.
    pub fn create_invite(
        &self,
        created_by: &str,
        note: String,
        ttl_secs: u64,
        allowed_email: Option<String>,
        allowed_github_login: Option<String>,
    ) -> std::result::Result<CreatedInvite, IdentityError> {
        if note.chars().count() > MAX_NOTE_CHARS || note.chars().any(char::is_control) {
            return Err(IdentityError::InvalidInput(String::from(
                "邀请备注不合法。",
            )));
        }
        if !(MIN_INVITE_TTL_SECS..=MAX_INVITE_TTL_SECS).contains(&ttl_secs) {
            return Err(IdentityError::InvalidInput(String::from(
                "邀请有效期超出允许范围。",
            )));
        }
        let allowed_email = match allowed_email {
            Some(value) => {
                let normalized = normalize_identifier(&value)
                    .map_err(|_| IdentityError::InvalidInput(String::from("限制邮箱不合法。")))?;
                if !normalized.contains('@') {
                    return Err(IdentityError::InvalidInput(String::from(
                        "限制邮箱不合法。",
                    )));
                }
                Some(normalized)
            }
            None => None,
        };
        let allowed_github_login = match allowed_github_login {
            Some(value) => Some(normalize_github_login(&value).map_err(|_| {
                IdentityError::InvalidInput(String::from("限制 GitHub 账号不合法。"))
            })?),
            None => None,
        };
        if allowed_email.is_some() && allowed_github_login.is_some() {
            return Err(IdentityError::InvalidInput(String::from(
                "邀请不能同时限制邮箱与 GitHub 账号。",
            )));
        }
        let token = new_code().map_err(|error| storage_error("邀请令牌无法生成", &error))?;
        let token_digest = digest(INVITE_DIGEST_DOMAIN, &token);
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        authorize_owner(&next, created_by, self.owner_github_required)?;
        let live = next
            .invites
            .iter()
            .filter(|invite| invite.used_at.is_none() && invite.revoked_at.is_none())
            .count();
        if live >= MAX_LIVE_INVITES || next.invites.len() >= MAX_INVITES {
            return Err(IdentityError::InvalidInput(String::from(
                "未使用或历史邀请数量已达上限。",
            )));
        }
        let now = wall_clock();
        let invite = StoredInvite {
            id: mint(&mut next, ID_PREFIX_INVITE),
            digest: token_digest,
            note,
            created_by: created_by.to_owned(),
            created_at: now,
            expires_at: now.saturating_add(ttl_secs.saturating_mul(1000)),
            used_at: None,
            used_by_user_id: None,
            revoked_at: None,
            allowed_email,
            allowed_github_login,
        };
        let projection = invite.project();
        let invite_id = invite.id.clone();
        next.invites.push(invite);
        push_audit(
            &mut next,
            AuditDraft {
                action: "invite.created",
                actor: Some(created_by),
                user_id: None,
                method: None,
                ip: None,
                detail: json!({ "inviteId": invite_id }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(CreatedInvite {
            invite: projection,
            token,
        })
    }

    /// Every invite, oldest first. Transport must gate this to the Owner.
    pub fn list_invites(&self) -> Vec<InviteView> {
        self.state
            .lock()
            .expect("identity store poisoned")
            .invites
            .iter()
            .map(StoredInvite::project)
            .collect()
    }

    /// Owner-only revocation of an outstanding invite. Revoking twice is a no-op.
    pub fn revoke_invite(
        &self,
        invite_id: &str,
        actor: &str,
    ) -> std::result::Result<(), IdentityError> {
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        authorize_owner(&next, actor, self.owner_github_required)?;
        let position = next
            .invites
            .iter()
            .position(|invite| invite.id == invite_id)
            .ok_or(IdentityError::InviteInvalid)?;
        if next.invites[position].used_at.is_some() {
            return Err(IdentityError::InviteInvalid);
        }
        if next.invites[position].revoked_at.is_some() {
            return Ok(());
        }
        next.invites[position].revoked_at = Some(wall_clock());
        push_audit(
            &mut next,
            AuditDraft {
                action: "invite.revoked",
                actor: Some(actor),
                user_id: None,
                method: None,
                ip: None,
                detail: json!({ "inviteId": invite_id }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(())
    }

    /// Reports whether one raw token is still redeemable, without consuming it.
    /// Unknown, used, revoked and expired tokens are one refusal.
    pub fn validate_invite(
        &self,
        raw_token: &str,
    ) -> std::result::Result<InviteView, IdentityError> {
        let token_digest = digest(INVITE_DIGEST_DOMAIN, raw_token);
        let document = self.state.lock().expect("identity store poisoned");
        let position = live_invite_position(&document, &token_digest)?;
        Ok(document.invites[position].project())
    }

    /// Redeems one invite with a username-or-email password credential and
    /// creates the invited member account.
    ///
    /// An invite restricted to an address or a GitHub account is refused here:
    /// a password identifier is self-asserted, so it can never prove the
    /// restriction, and pretending otherwise would let anyone who knows the
    /// token claim a restricted seat. The account's `email` stays empty for the
    /// same reason — the store never records an unverified address as an email.
    pub fn redeem_invite_with_password(
        &self,
        raw_token: &str,
        display_name: &str,
        identifier: &str,
        password: &str,
    ) -> std::result::Result<UserRecord, IdentityError> {
        let display_name = normalize_display_name(display_name)?;
        let identifier = normalize_identifier(identifier)
            .map_err(|_| IdentityError::InvalidInput(String::from("标识符不合法。")))?;
        validate_password_policy(password)?;
        let hash =
            hash_password(password).map_err(|error| storage_error("密码无法哈希", &error))?;
        let token_digest = digest(INVITE_DIGEST_DOMAIN, raw_token);
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let position = live_invite_position(&next, &token_digest)?;
        let invite = next.invites[position].clone();
        if invite.allowed_email.is_some() || invite.allowed_github_login.is_some() {
            return Err(IdentityError::InviteInvalid);
        }
        ensure_capacity_for_new_user(&next)?;
        if subject_taken(&next, CredentialKind::Password, &identifier) {
            return Err(IdentityError::CredentialAlreadyBound);
        }
        let now = wall_clock();
        let user = UserRecord {
            id: mint(&mut next, ID_PREFIX_USER),
            role: UserRole::Member,
            status: UserStatus::Active,
            display_name,
            avatar_url: None,
            email: None,
            created_at: now,
            updated_at: now,
            last_login_at: Some(now),
            last_login_ip: None,
        };
        next.users.push(user.clone());
        let credential = StoredCredential {
            id: mint(&mut next, ID_PREFIX_CREDENTIAL),
            user_id: user.id.clone(),
            kind: CredentialKind::Password,
            subject: identifier,
            login_or_email: None,
            email_verified: None,
            linked_at: now,
            password_hash: Some(hash),
            secret_version: 1,
        };
        next.credentials.push(credential);
        next.invites[position].used_at = Some(now);
        next.invites[position].used_by_user_id = Some(user.id.clone());
        push_audit(
            &mut next,
            AuditDraft {
                action: "invite.redeemed",
                actor: Some(user.id.as_str()),
                user_id: Some(user.id.as_str()),
                method: Some("password"),
                ip: None,
                detail: json!({ "inviteId": invite.id }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(user)
    }

    /// Redeems one invite with a provider-verified credential.
    ///
    /// A GitHub-restricted invite needs the matching GitHub login; an
    /// address-restricted invite needs a Google identity whose address is
    /// verified (`email_verified == Some(true)`) and equal to the restriction.
    /// Nothing else admits the invite.
    #[allow(clippy::too_many_arguments)]
    pub fn redeem_invite_with_oauth(
        &self,
        raw_token: &str,
        provider: CredentialKind,
        subject: &str,
        display_name: &str,
        login_or_email: Option<&str>,
        email_verified: Option<bool>,
        avatar_url: Option<&str>,
    ) -> std::result::Result<UserRecord, IdentityError> {
        let (kind, subject) = normalize_external(provider, subject)?;
        let display_name = normalize_display_name(display_name)?;
        let login_or_email =
            match login_or_email {
                Some(value) => Some(normalize_identifier(value).map_err(|_| {
                    IdentityError::InvalidInput(String::from("外部登录标识不合法。"))
                })?),
                None => None,
            };
        let avatar_url = normalize_optional_url(avatar_url)?;
        let token_digest = digest(INVITE_DIGEST_DOMAIN, raw_token);
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        let position = live_invite_position(&next, &token_digest)?;
        let invite = next.invites[position].clone();
        if !invite_admits(&invite, kind, login_or_email.as_deref(), email_verified) {
            return Err(IdentityError::InviteInvalid);
        }
        ensure_capacity_for_new_user(&next)?;
        if subject_taken(&next, kind, &subject) {
            return Err(IdentityError::CredentialAlreadyBound);
        }
        let now = wall_clock();
        let email = match kind {
            CredentialKind::Google if email_verified == Some(true) => login_or_email.clone(),
            _ => None,
        };
        let user = UserRecord {
            id: mint(&mut next, ID_PREFIX_USER),
            role: UserRole::Member,
            status: UserStatus::Active,
            display_name,
            avatar_url,
            email,
            created_at: now,
            updated_at: now,
            last_login_at: Some(now),
            last_login_ip: None,
        };
        next.users.push(user.clone());
        let credential = StoredCredential {
            id: mint(&mut next, ID_PREFIX_CREDENTIAL),
            user_id: user.id.clone(),
            kind,
            subject,
            login_or_email,
            email_verified,
            linked_at: now,
            password_hash: None,
            secret_version: 0,
        };
        next.credentials.push(credential);
        next.invites[position].used_at = Some(now);
        next.invites[position].used_by_user_id = Some(user.id.clone());
        push_audit(
            &mut next,
            AuditDraft {
                action: "invite.redeemed",
                actor: Some(user.id.as_str()),
                user_id: Some(user.id.as_str()),
                method: Some(kind.audit_name()),
                ip: None,
                detail: json!({ "inviteId": invite.id }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(user)
    }

    /// Owner-only status change. The owner row itself can never be disabled.
    pub fn set_user_status(
        &self,
        user_id: &str,
        status: UserStatus,
        actor: &str,
    ) -> std::result::Result<UserRecord, IdentityError> {
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        authorize_owner(&next, actor, self.owner_github_required)?;
        let position = user_position(&next, user_id).ok_or(IdentityError::UserNotFound)?;
        if next.users[position].role == UserRole::Owner {
            return Err(IdentityError::CannotModifyOwner);
        }
        if next.users[position].status == status {
            return Ok(next.users[position].clone());
        }
        let now = wall_clock();
        next.users[position].status = status;
        next.users[position].updated_at = bump_updated_at(next.users[position].updated_at, now);
        let user = next.users[position].clone();
        push_audit(
            &mut next,
            AuditDraft {
                action: "user.status",
                actor: Some(actor),
                user_id: Some(user_id),
                method: None,
                ip: None,
                detail: json!({ "status": status }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(user)
    }

    /// Owner-only deletion. The account and its credentials disappear, and one
    /// tombstone reserves the user id and every subject it held so a later
    /// account can never inherit them. Repeating a tombstoned deletion is a
    /// no-write success, so callers can retry Node/Session/tenant/grant cleanup.
    /// The caller must drop that identity's Sessions separately.
    pub fn delete_user(
        &self,
        user_id: &str,
        actor: &str,
    ) -> std::result::Result<(), IdentityError> {
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        authorize_owner(&next, actor, self.owner_github_required)?;
        if next
            .tombstones
            .iter()
            .any(|tombstone| tombstone.user_id == user_id)
        {
            return Ok(());
        }
        let position = user_position(&next, user_id).ok_or(IdentityError::UserNotFound)?;
        if next.users[position].role == UserRole::Owner {
            return Err(IdentityError::CannotModifyOwner);
        }
        if next.tombstones.len() >= MAX_TOMBSTONES {
            return Err(IdentityError::InvalidInput(String::from(
                "墓碑数量已达上限。",
            )));
        }
        let removed = next.users.remove(position);
        let reserved: Vec<ReservedSubject> = next
            .credentials
            .iter()
            .filter(|credential| credential.user_id == removed.id)
            .map(|credential| ReservedSubject {
                kind: credential.kind,
                subject: credential.subject.clone(),
            })
            .collect();
        next.credentials
            .retain(|credential| credential.user_id != removed.id);
        next.tombstones.push(StoredTombstone {
            user_id: removed.id.clone(),
            deleted_at: wall_clock(),
            credentials: reserved,
        });
        push_audit(
            &mut next,
            AuditDraft {
                action: "user.deleted",
                actor: Some(actor),
                user_id: Some(removed.id.as_str()),
                method: None,
                ip: None,
                detail: json!({ "reserved": true }),
            },
        );
        self.commit(&mut guard, next)?;
        Ok(())
    }

    /// Appends one audit row supplied by the transport (HTTP method, address,
    /// user agent). `id` is always assigned here; a caller-supplied `ts` of `0`
    /// is replaced by the wall clock. Secret-shaped `detail` keys are dropped
    /// before the row is stored, and a failed write simply leaves the trail
    /// unchanged — the signature has no way to report it.
    pub fn record_audit(&self, event: AuditEvent) {
        let _ = self.record_audit_checked(event);
    }

    pub fn record_audit_checked(&self, event: AuditEvent) -> Result<(), IdentityError> {
        let mut guard = self.state.lock().expect("identity store poisoned");
        let mut next = guard.clone();
        // An empty action would fail document validation and silently drop the
        // row; name it instead so the trail never loses an entry.
        let action = bounded_text(&event.action, 64);
        let normalized = AuditEvent {
            id: mint(&mut next, ID_PREFIX_AUDIT),
            ts: if event.ts > 0 { event.ts } else { wall_clock() },
            user_id: event.user_id.map(|id| bounded_text(&id, 64)),
            actor_user_id: event.actor_user_id.map(|id| bounded_text(&id, 64)),
            action: if action.is_empty() {
                String::from("unknown")
            } else {
                action
            },
            method: event.method.map(|method| bounded_text(&method, 32)),
            ip: normalize_ip(event.ip.as_deref()),
            user_agent: event
                .user_agent
                .map(|agent| bounded_text(&agent, MAX_USER_AGENT_CHARS)),
            detail: sanitize_detail(event.detail),
        };
        push_event(&mut next, normalized);
        self.commit(&mut guard, next)
    }

    /// Newest-first audit rows, optionally filtered to one identity's own rows.
    /// Transport must gate this to the Owner.
    pub fn list_audit_events(&self, user_id: Option<&str>, limit: usize) -> Vec<AuditEvent> {
        let limit = limit.min(MAX_AUDIT_EVENTS);
        let document = self.state.lock().expect("identity store poisoned");
        document
            .audit
            .iter()
            .rev()
            .filter(|event| match user_id {
                None => true,
                Some(id) => {
                    event.user_id.as_deref() == Some(id)
                        || event.actor_user_id.as_deref() == Some(id)
                }
            })
            .take(limit)
            .cloned()
            .collect()
    }

    fn dummy_password_hash(&self) -> &str {
        self.dummy_hash
            .get_or_init(|| hash_password("loom-identity-dummy-password-v1").unwrap_or_default())
            .as_str()
    }

    /// Persist first, publish second: a failed write leaves the live document
    /// exactly as it was.
    fn commit(
        &self,
        guard: &mut MutexGuard<'_, StoredIdentityDocument>,
        next: StoredIdentityDocument,
    ) -> std::result::Result<(), IdentityError> {
        if let Some(path) = &self.path {
            write_document(path, &next)
                .map_err(|error| storage_error("身份存储无法保存", &error))?;
        }
        **guard = next;
        Ok(())
    }
}

/// Explicit owner recovery. Removes the owner binding, the owner row and its
/// credentials, drops any "owner" tombstone so the fixed id is claimable again,
/// and clears the bootstrap digest; the next [`IdentityStore::open`] mints a new
/// one-time code.
///
/// The Host must stop the running store before calling this: it rewrites the
/// document without an in-memory partner. Returns `false` when no store or no
/// owner exists.
pub fn reset_owner_github(data_dir: &Path) -> anyhow::Result<bool> {
    let path = data_dir.join(STORE_FILE);
    let Some(mut document) = read_document(&path)? else {
        return Ok(false);
    };
    let owner_present = document.owner_github_id.is_some()
        || document
            .users
            .iter()
            .any(|user| user.role == UserRole::Owner);
    if !owner_present {
        return Ok(false);
    }
    document.users.retain(|user| user.role != UserRole::Owner);
    document
        .credentials
        .retain(|credential| credential.user_id != OWNER_USER_ID);
    document
        .tombstones
        .retain(|tombstone| tombstone.user_id != OWNER_USER_ID);
    document.owner_github_id = None;
    document.owner_github_login = None;
    document.bootstrap_code_digest = None;
    push_audit(
        &mut document,
        AuditDraft {
            action: "owner.reset",
            actor: None,
            user_id: None,
            method: None,
            ip: None,
            detail: json!({ "reset": true }),
        },
    );
    write_document(&path, &document)?;
    Ok(true)
}

/// One audit row under construction, so every call site names its fields.
struct AuditDraft<'a> {
    action: &'a str,
    actor: Option<&'a str>,
    user_id: Option<&'a str>,
    method: Option<&'a str>,
    ip: Option<&'a str>,
    detail: Value,
}

fn push_audit(document: &mut StoredIdentityDocument, draft: AuditDraft<'_>) {
    let event = AuditEvent {
        id: mint(document, ID_PREFIX_AUDIT),
        ts: wall_clock(),
        user_id: draft.user_id.map(str::to_owned),
        actor_user_id: draft.actor.map(str::to_owned),
        action: bounded_text(draft.action, 64),
        method: draft.method.map(|method| bounded_text(method, 32)),
        ip: normalize_ip(draft.ip),
        user_agent: None,
        detail: sanitize_detail(draft.detail),
    };
    push_event(document, event);
}

fn push_event(document: &mut StoredIdentityDocument, event: AuditEvent) {
    document.audit.push(event);
    if document.audit.len() > MAX_AUDIT_EVENTS {
        let excess = document.audit.len() - MAX_AUDIT_EVENTS;
        document.audit.drain(0..excess);
    }
}

/// Reads one private document with the same admission policy as the credential
/// store: a link or a non-regular object is never treated as an empty store, an
/// oversized file is refused before parsing, and a damaged document fails closed.
fn read_document(path: &Path) -> anyhow::Result<Option<StoredIdentityDocument>> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(anyhow::Error::from(error).context("identity store is unavailable"));
        }
        Ok(metadata) => ensure!(
            metadata.is_file() && !metadata.file_type().is_symlink(),
            "identity store path is invalid"
        ),
    }
    let mut bytes = Vec::new();
    open_private_read_file(path)
        .context("identity store is unavailable")?
        .take(MAX_STORE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .context("identity store is unavailable")?;
    ensure!(
        bytes.len() <= MAX_STORE_BYTES,
        "identity store exceeds the size limit"
    );
    let document: StoredIdentityDocument =
        serde_json::from_slice(&bytes).context("identity store is invalid")?;
    validate_document(&document).context("identity store is invalid")?;
    Ok(Some(document))
}

/// Atomic private publication: `0600` on POSIX, private DACL on Windows, a fresh
/// sibling temporary and a same-directory replace.
fn write_document(path: &Path, document: &StoredIdentityDocument) -> anyhow::Result<()> {
    validate_document(document).context("identity store is invalid")?;
    let bytes = serde_json::to_vec(document).context("identity store is invalid")?;
    ensure!(bytes.len() <= MAX_STORE_BYTES, "identity store is full");
    atomic_write_private_bytes(path, &bytes).context("identity store cannot be saved")
}

/// Every load-time invariant. Anything that a write path could not have produced
/// is a content error, so a hand-edited or truncated document never half-loads.
fn validate_document(document: &StoredIdentityDocument) -> anyhow::Result<()> {
    ensure!(
        document.version == STORE_VERSION,
        "identity store version is unsupported"
    );
    ensure!(document.users.len() <= MAX_USERS, "too many users");
    ensure!(
        document.credentials.len() <= MAX_CREDENTIALS,
        "too many credentials"
    );
    ensure!(document.invites.len() <= MAX_INVITES, "too many invites");
    ensure!(
        document.tombstones.len() <= MAX_TOMBSTONES,
        "too many tombstones"
    );
    ensure!(
        document.audit.len() <= MAX_AUDIT_EVENTS,
        "too many audit events"
    );

    let mut user_ids: HashSet<&str> = HashSet::new();
    for user in &document.users {
        ensure!(valid_cloud_user_id(&user.id), "invalid user id");
        ensure!(user_ids.insert(user.id.as_str()), "duplicate user id");
        ensure!(
            !user.display_name.trim().is_empty()
                && user.display_name.chars().count() <= MAX_DISPLAY_NAME_CHARS,
            "invalid display name"
        );
        ensure!(
            user.created_at > 0 && user.updated_at >= user.created_at,
            "invalid user timestamp"
        );
        if let Some(ip) = &user.last_login_ip {
            ensure!(ip.len() <= MAX_IP_CHARS, "invalid login address");
        }
        if let Some(at) = user.last_login_at {
            ensure!(at > 0, "invalid login timestamp");
        }
        if let Some(url) = &user.avatar_url {
            ensure!(
                url.len() <= MAX_AVATAR_URL_BYTES && url.starts_with("https://"),
                "invalid avatar address"
            );
        }
        if let Some(email) = &user.email {
            ensure!(
                email.contains('@') && normalize_identifier(email).is_ok(),
                "invalid email"
            );
        }
        ensure!(
            user.role != UserRole::Owner || user.id == OWNER_USER_ID,
            "an owner row must use the fixed id"
        );
    }
    let owners = document
        .users
        .iter()
        .filter(|user| user.role == UserRole::Owner)
        .count();
    ensure!(owners <= 1, "more than one owner");
    ensure!(
        document.owner_github_id.is_some() == (owners == 1),
        "owner binding disagrees with the owner row"
    );
    if let Some(id) = &document.owner_github_id {
        ensure!(valid_github_id(id), "invalid owner GitHub id");
    }
    if let Some(login) = &document.owner_github_login {
        ensure!(valid_github_login(login), "invalid owner GitHub login");
    }
    ensure!(
        !(document.bootstrap_code_digest.is_some() && document.owner_github_id.is_some()),
        "a bootstrap code survives the owner claim"
    );

    let mut credential_ids: HashSet<&str> = HashSet::new();
    let mut live_subjects: HashSet<(CredentialKind, &str)> = HashSet::new();
    let mut credentials_per_user: HashMap<&str, usize> =
        HashMap::with_capacity(document.users.len());
    for credential in &document.credentials {
        ensure!(
            valid_prefixed_id(&credential.id, ID_PREFIX_CREDENTIAL),
            "invalid credential id"
        );
        ensure!(
            credential_ids.insert(credential.id.as_str()),
            "duplicate credential id"
        );
        ensure!(
            user_ids.contains(credential.user_id.as_str()),
            "credential bound to an unknown user"
        );
        ensure!(
            valid_subject(credential.kind, &credential.subject),
            "invalid credential subject"
        );
        ensure!(
            live_subjects.insert((credential.kind, credential.subject.as_str())),
            "one subject bound twice"
        );
        ensure!(credential.linked_at > 0, "invalid credential timestamp");
        match credential.kind {
            CredentialKind::Password => {
                let Some(hash) = &credential.password_hash else {
                    bail!("password credential without a hash");
                };
                ensure!(
                    hash.starts_with("$pbkdf2-sha256$i=") && hash.len() <= 256,
                    "invalid password hash"
                );
            }
            CredentialKind::Github | CredentialKind::Google => {
                ensure!(
                    credential.password_hash.is_none(),
                    "external credential with a password hash"
                );
            }
        }
        if let Some(value) = &credential.login_or_email {
            ensure!(
                normalize_identifier(value).is_ok(),
                "invalid credential label"
            );
        }
        *credentials_per_user
            .entry(credential.user_id.as_str())
            .or_default() += 1;
    }
    // All credential shape and uniqueness errors precede this cardinality check.
    for user in &document.users {
        let owned = credentials_per_user
            .get(user.id.as_str())
            .copied()
            .unwrap_or(0);
        ensure!(
            owned <= MAX_CREDENTIALS_PER_USER,
            "too many credentials for one user"
        );
    }

    let mut tombstone_ids: HashSet<&str> = HashSet::new();
    let mut reserved_subjects: HashSet<(CredentialKind, &str)> = HashSet::new();
    for tombstone in &document.tombstones {
        ensure!(
            valid_cloud_user_id(&tombstone.user_id),
            "invalid tombstone id"
        );
        ensure!(
            tombstone_ids.insert(tombstone.user_id.as_str()),
            "duplicate tombstone"
        );
        ensure!(
            !user_ids.contains(tombstone.user_id.as_str()),
            "a tombstone names a live user"
        );
        ensure!(tombstone.deleted_at > 0, "invalid tombstone timestamp");
        for reserved in &tombstone.credentials {
            ensure!(
                valid_subject(reserved.kind, &reserved.subject),
                "invalid reserved subject"
            );
            ensure!(
                reserved_subjects.insert((reserved.kind, reserved.subject.as_str())),
                "one subject reserved twice"
            );
            ensure!(
                !live_subjects.contains(&(reserved.kind, reserved.subject.as_str())),
                "a tombstoned subject is live again"
            );
        }
    }

    let mut invite_ids: HashSet<&str> = HashSet::new();
    let mut invite_digests: HashSet<&[u8]> = HashSet::new();
    for invite in &document.invites {
        ensure!(
            valid_prefixed_id(&invite.id, ID_PREFIX_INVITE),
            "invalid invite id"
        );
        ensure!(invite_ids.insert(invite.id.as_str()), "duplicate invite id");
        ensure!(
            invite_digests.insert(invite.digest.as_slice()),
            "duplicate invite token"
        );
        ensure!(
            invite.created_at > 0 && invite.expires_at > invite.created_at,
            "invalid invite window"
        );
        ensure!(
            invite.note.chars().count() <= MAX_NOTE_CHARS,
            "invalid invite note"
        );
        ensure!(
            !(invite.used_at.is_some() && invite.revoked_at.is_some()),
            "one invite is both used and revoked"
        );
        if let Some(by) = &invite.used_by_user_id {
            ensure!(
                user_ids.contains(by.as_str()) || tombstone_ids.contains(by.as_str()),
                "an invite was redeemed into an unknown account"
            );
        }
        if let Some(email) = &invite.allowed_email {
            ensure!(
                email.contains('@') && normalize_identifier(email).is_ok(),
                "invalid invite email restriction"
            );
        }
        if let Some(login) = &invite.allowed_github_login {
            ensure!(
                valid_github_login(login),
                "invalid invite GitHub restriction"
            );
        }
        ensure!(
            !(invite.allowed_email.is_some() && invite.allowed_github_login.is_some()),
            "one invite carries two restrictions"
        );
    }

    for event in &document.audit {
        ensure!(
            valid_prefixed_id(&event.id, ID_PREFIX_AUDIT),
            "invalid audit id"
        );
        ensure!(event.ts > 0, "invalid audit timestamp");
        ensure!(
            !event.action.trim().is_empty() && event.action.len() <= 64,
            "invalid audit action"
        );
    }
    Ok(())
}

fn authorize_owner(
    document: &StoredIdentityDocument,
    actor: &str,
    owner_github_required: bool,
) -> std::result::Result<(), IdentityError> {
    if let Some(actor_user) = document.users.iter().find(|user| user.id == actor) {
        if actor_user.role != UserRole::Owner || actor_user.status != UserStatus::Active {
            // A member actor is deliberately indistinguishable from an unknown one.
            return Err(IdentityError::UserNotFound);
        }
        return Ok(());
    }
    // Personal deployments allow the Administrator Token Owner to manage
    // invites, login policy and members before claiming a GitHub owner row
    // (matching `auth_me_user` and `admin.rs`). Server mode stays locked.
    if !owner_github_required && actor == OWNER_USER_ID {
        return Ok(());
    }
    Err(IdentityError::UserNotFound)
}

fn authorize_self_or_owner(
    document: &StoredIdentityDocument,
    actor: &str,
    user_id: &str,
    owner_github_required: bool,
) -> std::result::Result<(), IdentityError> {
    if let Some(actor_user) = document.users.iter().find(|user| user.id == actor) {
        if actor_user.status != UserStatus::Active {
            return Err(IdentityError::UserDisabled);
        }
        if actor_user.role == UserRole::Owner || actor == user_id {
            return Ok(());
        }
        return Err(IdentityError::UserNotFound);
    }
    if !owner_github_required && actor == OWNER_USER_ID {
        return Ok(());
    }
    Err(IdentityError::UserNotFound)
}

fn user_position(document: &StoredIdentityDocument, user_id: &str) -> Option<usize> {
    document.users.iter().position(|user| user.id == user_id)
}

fn ensure_capacity_for_new_user(
    document: &StoredIdentityDocument,
) -> std::result::Result<(), IdentityError> {
    if document.users.len() >= MAX_USERS {
        return Err(IdentityError::InvalidInput(String::from(
            "账号数量已达上限。",
        )));
    }
    if document.credentials.len() >= MAX_CREDENTIALS {
        return Err(IdentityError::InvalidInput(String::from(
            "凭据数量已达上限。",
        )));
    }
    Ok(())
}

/// Whether this `(kind, subject)` pair is already bound or permanently reserved.
fn subject_taken(document: &StoredIdentityDocument, kind: CredentialKind, subject: &str) -> bool {
    document
        .credentials
        .iter()
        .any(|credential| credential.kind == kind && credential.subject == subject)
        || document.tombstones.iter().any(|tombstone| {
            tombstone
                .credentials
                .iter()
                .any(|reserved| reserved.kind == kind && reserved.subject == subject)
        })
}

fn live_invite_position(
    document: &StoredIdentityDocument,
    token_digest: &[u8; 32],
) -> std::result::Result<usize, IdentityError> {
    let now = wall_clock();
    for (index, invite) in document.invites.iter().enumerate() {
        // Constant-time digest compare and no early exit on the comparison: a
        // near-miss token costs the same scan as a hit.
        let matched = bool::from(invite.digest.ct_eq(token_digest));
        if matched
            && invite.revoked_at.is_none()
            && invite.used_at.is_none()
            && invite.expires_at > now
        {
            return Ok(index);
        }
    }
    Err(IdentityError::InviteInvalid)
}

/// Whether one invite admits this provider evidence. A self-asserted value never
/// does: `email_verified` must be exactly `true` for an address restriction.
fn invite_admits(
    invite: &StoredInvite,
    kind: CredentialKind,
    login_or_email: Option<&str>,
    email_verified: Option<bool>,
) -> bool {
    if let Some(allowed) = &invite.allowed_github_login {
        return kind == CredentialKind::Github && login_or_email == Some(allowed.as_str());
    }
    if let Some(allowed) = &invite.allowed_email {
        return kind == CredentialKind::Google
            && email_verified == Some(true)
            && login_or_email == Some(allowed.as_str());
    }
    matches!(kind, CredentialKind::Github | CredentialKind::Google)
}

fn normalize_external(
    provider: CredentialKind,
    subject: &str,
) -> std::result::Result<(CredentialKind, String), IdentityError> {
    match provider {
        CredentialKind::Github => normalize_github_id(subject)
            .map(|subject| (CredentialKind::Github, subject))
            .map_err(|_| IdentityError::InvalidInput(String::from("GitHub 数字 id 不合法。"))),
        CredentialKind::Google => normalize_opaque_subject(subject)
            .map(|subject| (CredentialKind::Google, subject))
            .map_err(|_| IdentityError::InvalidInput(String::from("Google sub 不合法。"))),
        CredentialKind::Password => Err(IdentityError::InvalidInput(String::from(
            "外部登录只接受 GitHub 或 Google 凭据。",
        ))),
    }
}

fn normalize_github_id(id: &str) -> anyhow::Result<String> {
    let trimmed = id.trim();
    ensure!(valid_github_id(trimmed), "GitHub numeric id is invalid");
    Ok(trimmed.to_owned())
}

fn valid_github_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 20
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && (value.len() == 1 || !value.starts_with('0'))
}

fn normalize_github_login(login: &str) -> anyhow::Result<String> {
    let trimmed = login.trim().to_ascii_lowercase();
    ensure!(valid_github_login(&trimmed), "GitHub login is invalid");
    Ok(trimmed)
}

fn valid_github_login(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 39
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && !value.starts_with('-')
        && !value.ends_with('-')
        && !value.contains("--")
}

fn normalize_opaque_subject(subject: &str) -> anyhow::Result<String> {
    let trimmed = subject.trim();
    ensure!(valid_opaque_subject(trimmed), "provider subject is invalid");
    Ok(trimmed.to_owned())
}

fn valid_opaque_subject(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn valid_subject(kind: CredentialKind, subject: &str) -> bool {
    match kind {
        CredentialKind::Github => valid_github_id(subject),
        CredentialKind::Google => valid_opaque_subject(subject),
        // Reuse the single normalizer so the persisted form cannot drift from the
        // lookup form.
        CredentialKind::Password => normalize_identifier(subject)
            .map(|normalized| normalized == subject)
            .unwrap_or(false),
    }
}

fn valid_prefixed_id(id: &str, prefix: &str) -> bool {
    id.len() > prefix.len()
        && id.len() <= 64
        && id.starts_with(prefix)
        && id[prefix.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
}

fn normalize_display_name(name: &str) -> std::result::Result<String, IdentityError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_DISPLAY_NAME_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(IdentityError::InvalidInput(String::from(
            "显示名称不合法。",
        )));
    }
    Ok(trimmed.to_owned())
}

/// The one admitted directory query form: trimmed, case-folded and bounded.
/// `None` and an empty value are the empty needle, which matches every row.
fn normalize_directory_query(q: Option<&str>) -> std::result::Result<String, IdentityError> {
    let Some(q) = q else {
        return Ok(String::new());
    };
    let trimmed = q.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.chars().count() > MAX_DIRECTORY_QUERY_CHARS {
        return Err(IdentityError::InvalidInput(String::from("搜索内容过长。")));
    }
    Ok(trimmed.to_lowercase())
}

/// The page size this store actually applies: the default when the caller names
/// none, and a hard ceiling either way, so one query can never return a roster.
fn directory_page_limit(limit: Option<usize>) -> usize {
    limit
        .unwrap_or(DEFAULT_DIRECTORY_PAGE)
        .clamp(1, MAX_DIRECTORY_PAGE)
}

/// The wire spelling of one member tenant, mirroring
/// `crate::nodes::share::wire_tenant`: the Owner is the literal [`OWNER_USER_ID`]
/// (`"owner"`), a member is its own identity id.
fn directory_tenant(user: &UserRecord) -> String {
    match user.role {
        UserRole::Owner => OWNER_USER_ID.to_owned(),
        UserRole::Member => user.id.clone(),
    }
}

/// Whether one identity passes the directory query: a case-insensitive substring
/// of its **public** display name, its public username or its id. The stored
/// display name is never matched, because it may be an address.
fn directory_matches(
    needle: &str,
    display_name: &str,
    user: &UserRecord,
    username: Option<&str>,
) -> bool {
    needle.is_empty()
        || display_name.to_lowercase().contains(needle)
        || user.id.contains(needle)
        || username.is_some_and(|value| value.to_lowercase().contains(needle))
}

/// One account identifier that must stay out of public UI: an address or a
/// mainland mobile number. Port of the reference `is_private_identifier`
/// (`member_identity.py:10-13`).
fn is_private_identifier(value: &str) -> bool {
    let text = value.trim();
    !text.is_empty() && (text.contains('@') || is_mobile_number(text))
}

/// `^(?:\+?86[- ]?)?1[3-9]\d{9}$` from the reference, without a regex crate.
fn is_mobile_number(value: &str) -> bool {
    let body = value
        .strip_prefix("+86")
        .or_else(|| value.strip_prefix("86"))
        .unwrap_or(value);
    let digits = body
        .strip_prefix('-')
        .or_else(|| body.strip_prefix(' '))
        .unwrap_or(body);
    let bytes = digits.as_bytes();
    bytes.len() == 11
        && bytes[0] == b'1'
        && (b'3'..=b'9').contains(&bytes[1])
        && bytes.iter().all(|byte| byte.is_ascii_digit())
}

/// The one name a directory may show, in the reference order
/// (`member_identity.py:16-26`): the stored display name when it is public, else
/// the already filtered username, else the identity id — which is public, stable
/// and never empty, so `display_name` is always a string for the client.
fn public_display_name(user: &UserRecord, username: Option<&str>) -> String {
    let stored = user.display_name.trim();
    if !stored.is_empty() && !is_private_identifier(stored) {
        return stored.to_owned();
    }
    match username {
        Some(username) if !is_private_identifier(username) => username.to_owned(),
        _ => user.id.clone(),
    }
}

/// The one public handle this identity may show: a GitHub login or a password
/// username. An address and a phone number never qualify, and the reference's
/// username masking (`member_identity.py:37-47`) is not needed here because this
/// boundary drops such an identifier instead of showing it.
fn directory_username(credentials: &[StoredCredential], user_id: &str) -> Option<String> {
    let mut github: Option<String> = None;
    let mut password: Option<String> = None;
    for credential in credentials {
        if credential.user_id != user_id {
            continue;
        }
        // A credential that yields no handle (an address, an opaque subject)
        // leaves the slot empty, so a later one of the same kind is still tried.
        match credential.kind {
            CredentialKind::Github if github.is_none() => {
                github = credential
                    .login_or_email
                    .as_deref()
                    .and_then(public_username);
            }
            CredentialKind::Password if password.is_none() => {
                password = public_username(&credential.subject);
            }
            _ => {}
        }
    }
    github.or(password)
}

/// A directory handle is never a private identifier and never unbounded.
fn public_username(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_DIRECTORY_USERNAME_CHARS
        || trimmed.chars().any(char::is_control)
        || is_private_identifier(trimmed)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn normalize_optional_email(
    email: Option<&str>,
) -> std::result::Result<Option<String>, IdentityError> {
    match email {
        None => Ok(None),
        Some(email) => {
            let normalized = normalize_identifier(email)
                .map_err(|_| IdentityError::InvalidInput(String::from("邮箱不合法。")))?;
            if !normalized.contains('@') {
                return Err(IdentityError::InvalidInput(String::from("邮箱不合法。")));
            }
            Ok(Some(normalized))
        }
    }
}

fn normalize_optional_url(url: Option<&str>) -> std::result::Result<Option<String>, IdentityError> {
    match url {
        None => Ok(None),
        Some(url) => {
            let trimmed = url.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() > MAX_AVATAR_URL_BYTES
                || !trimmed.starts_with("https://")
                || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(IdentityError::InvalidInput(String::from(
                    "头像地址不合法。",
                )));
            }
            Ok(Some(trimmed.to_owned()))
        }
    }
}

fn normalize_ip(ip: Option<&str>) -> Option<String> {
    let ip = ip?.trim();
    if ip.is_empty() || ip.len() > MAX_IP_CHARS {
        return None;
    }
    if !ip
        .bytes()
        .all(|byte| byte.is_ascii_hexdigit() || matches!(byte, b'.' | b':' | b'[' | b']' | b'%'))
    {
        return None;
    }
    Some(ip.to_owned())
}

fn validate_password_policy(password: &str) -> std::result::Result<(), IdentityError> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(IdentityError::InvalidInput(format!(
            "密码至少需要 {} 个字符。",
            MIN_PASSWORD_CHARS
        )));
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(IdentityError::InvalidInput(String::from("密码过长。")));
    }
    if password.chars().any(char::is_control) {
        return Err(IdentityError::InvalidInput(String::from(
            "密码不能包含控制字符。",
        )));
    }
    Ok(())
}

fn wall_clock() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Advances a lifecycle `updated_at` by at least one millisecond, so two
/// lifecycle writes inside the same millisecond can never publish the same
/// stamp. Only identity/status/credential lifecycle writes call this; ordinary
/// sign-ins record `last_login_at`/`last_login_ip` and leave `updated_at`
/// untouched.
fn bump_updated_at(previous: u64, now: u64) -> u64 {
    now.max(previous.saturating_add(1))
}

fn new_code() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("system random source unavailable"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn digest(kind: &[u8], value: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(kind);
    hash.update(value.as_bytes());
    hash.finalize().into()
}

fn mint(document: &mut StoredIdentityDocument, prefix: &str) -> String {
    document.next_sequence = document.next_sequence.saturating_add(1);
    format!("{prefix}{:016x}", document.next_sequence)
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn bounded_text(value: &str, limit: usize) -> String {
    truncate_chars(value.trim(), limit)
}

fn storage_error(context: &str, error: &anyhow::Error) -> IdentityError {
    IdentityError::Storage(bounded_text(&format!("{context}: {error:#}"), 512))
}

/// Drops secret-shaped keys and bounds size so no caller can turn the audit trail
/// into a credential dump.
fn sanitize_detail(value: Value) -> Value {
    let sanitized = sanitize_value(value, 0);
    match serde_json::to_vec(&sanitized) {
        Ok(bytes) if bytes.len() <= MAX_DETAIL_BYTES => sanitized,
        _ => Value::Null,
    }
}

fn sanitize_value(value: Value, depth: usize) -> Value {
    if depth > MAX_DETAIL_DEPTH {
        return Value::Null;
    }
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (key, value) in map {
                if out.len() >= MAX_DETAIL_KEYS {
                    break;
                }
                if is_sensitive_detail_key(&key) {
                    continue;
                }
                out.insert(key, sanitize_value(value, depth + 1));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .take(MAX_DETAIL_ITEMS)
                .map(|item| sanitize_value(item, depth + 1))
                .collect(),
        ),
        Value::String(text) => Value::String(truncate_chars(&text, MAX_DETAIL_STRING_CHARS)),
        other => other,
    }
}

fn is_sensitive_detail_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    const NEEDLES: [&str; 8] = [
        "password",
        "passwd",
        "secret",
        "token",
        "authorization",
        "cookie",
        "api_key",
        "apikey",
    ];
    if NEEDLES.iter().any(|needle| key.contains(needle)) {
        return true;
    }
    key == "hash" || key.ends_with("hash") || key.ends_with("digest")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "offline release benchmark; synthetic metadata only"]
    fn s0a2_identity_validate() {
        for users in [32usize, 128, 256] {
            let mut doc = StoredIdentityDocument::empty();
            for i in 0..users {
                let id = format!("u-{i:04x}");
                doc.users.push(UserRecord {
                    id: id.clone(),
                    role: UserRole::Member,
                    status: UserStatus::Active,
                    display_name: format!("Member {i}"),
                    avatar_url: None,
                    email: None,
                    created_at: 1,
                    updated_at: 1,
                    last_login_at: None,
                    last_login_ip: None,
                });
                for j in 0..4 {
                    let index = i * 4 + j;
                    doc.credentials.push(StoredCredential {
                        id: format!("c-{index:04x}"),
                        user_id: id.clone(),
                        kind: CredentialKind::Github,
                        subject: (100_000 + index).to_string(),
                        login_or_email: None,
                        email_verified: None,
                        linked_at: 1,
                        password_hash: None,
                        secret_version: 1,
                    });
                }
            }
            validate_document(&doc).unwrap();
            let mut ns = Vec::with_capacity(31);
            for _ in 0..31 {
                let t = std::time::Instant::now();
                let result = validate_document(std::hint::black_box(&doc));
                ns.push(t.elapsed().as_nanos());
                result.unwrap();
            }
            eprintln!(
                "identity users={users} credentials={} samples_ns={ns:?}",
                doc.credentials.len()
            );
            ns.sort_unstable();
            eprintln!(
                "s0a2_identity_validate users={users} p50_ns={} p95_ns={}",
                ns[15], ns[29]
            );
            // The user limit must not mask a later credential-shape error.
            let first = doc.users[0].id.clone();
            for c in &mut doc.credentials[4..9] {
                c.user_id = first.clone();
            }
            assert_eq!(
                validate_document(&doc).unwrap_err().to_string(),
                "too many credentials for one user"
            );
            doc.credentials[9].subject = doc.credentials[8].subject.clone();
            assert_eq!(
                validate_document(&doc).unwrap_err().to_string(),
                "one subject bound twice"
            );
        }
    }

    fn test_store() -> (IdentityStore, String) {
        let code = new_code().unwrap();
        let mut document = StoredIdentityDocument::empty();
        document.bootstrap_code_digest = Some(digest(BOOTSTRAP_DIGEST_DOMAIN, &code));
        let store = IdentityStore {
            path: None,
            owner_github_required: true,
            pinned_owner_github_id: None,
            pinned_owner_github_login: None,
            dummy_hash: OnceLock::new(),
            state: Mutex::new(document),
            mail: Mutex::new(MailState::default()),
        };
        (store, code)
    }

    fn claimed_store() -> IdentityStore {
        let (store, code) = test_store();
        store
            .claim_owner_github("42", "echo", None, None, Some(&code))
            .unwrap();
        store
    }

    fn guest_member(store: &IdentityStore, identifier: &str) -> UserRecord {
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        store
            .redeem_invite_with_password(
                &invite.token,
                "Guest",
                identifier,
                "correct horse battery",
            )
            .unwrap()
    }

    // New owner: mail proofs did not exist before A1. Pure in-memory state is
    // sufficient for hash-only/single-use/expiry/binding; no DB or network fixture.
    #[test]
    fn mail_proofs_bind_verified_password_email_expire_and_never_serialize_secrets() {
        let store = claimed_store();
        store
            .set_password_credential(
                OWNER_USER_ID,
                "owner@example.test",
                "correct horse battery",
                OWNER_USER_ID,
            )
            .unwrap();
        let now = wall_clock();
        assert!(
            store
                .issue_mail(MailPurpose::Reset, "owner@example.test", None, now)
                .unwrap()
                .is_none()
        );
        let proof = store
            .issue_mail(
                MailPurpose::Verify,
                " OWNER@Example.test ",
                Some(OWNER_USER_ID),
                now,
            )
            .unwrap()
            .unwrap();
        {
            let mail = store.mail.lock().unwrap();
            assert_eq!(
                mail.tokens[0].digest,
                digest(MailPurpose::Verify.domain(), &proof.token)
            );
            assert_ne!(mail.tokens[0].digest.as_slice(), proof.token.as_bytes());
        }
        // The existing v1 document has no mail fields/tokens. Reopening the old
        // format defaults credential verification to None and the mail side empty.
        let encoded = serde_json::to_string(&*store.state.lock().unwrap()).unwrap();
        assert!(!encoded.contains(&proof.token));
        let mut old: Value = serde_json::from_str(&encoded).unwrap();
        for credential in old["credentials"].as_array_mut().unwrap() {
            credential.as_object_mut().unwrap().remove("emailVerified");
        }
        let loaded: StoredIdentityDocument = serde_json::from_value(old).unwrap();
        validate_document(&loaded).unwrap();
        assert!(
            loaded
                .credentials
                .iter()
                .all(|c| c.email_verified.is_none())
        );
        let restarted = IdentityStore::mail_test_store();
        *restarted.state.lock().unwrap() = loaded;
        assert_eq!(
            restarted.verify_email_with_mail(&proof.token, now),
            Err(IdentityError::InvalidLink)
        );
        assert_eq!(
            store.verify_email_with_mail(&proof.token, now + MAIL_TTL_MS),
            Err(IdentityError::InvalidLink)
        );
        store.verify_email_with_mail(&proof.token, now).unwrap();
        assert_eq!(
            store.verify_email_with_mail(&proof.token, now),
            Err(IdentityError::InvalidLink)
        );
        assert!(store.email_verification(OWNER_USER_ID).1);
        // Shared cap: reset was request one, verification request two, reset
        // request three; resend at the same timestamp is denied.
        let reset = store
            .issue_mail(MailPurpose::Reset, "owner@example.test", None, now)
            .unwrap()
            .unwrap();
        assert_eq!(
            store.reset_password_with_mail(
                &reset.token,
                "correct horse battery",
                now + MAIL_TTL_MS,
                |_| panic!("expired token")
            ),
            Err(IdentityError::InvalidLink)
        );
        assert!(
            store
                .reset_password_with_mail(
                    &reset.token,
                    &"a".repeat(MAX_PASSWORD_BYTES + 1),
                    now,
                    |_| panic!("oversized password")
                )
                .is_err()
        );
        assert!(
            store
                .issue_mail(
                    MailPurpose::Verify,
                    "owner@example.test",
                    Some(OWNER_USER_ID),
                    now
                )
                .is_err()
        );
        store
            .reset_password_with_mail(
                &reset.token,
                "新的密码有十二个汉字以上才行",
                now,
                |_| Ok(()),
            )
            .unwrap();
        assert!(
            store
                .authenticate_password("owner@example.test", "correct horse battery", None)
                .is_err()
        );
        assert!(
            store
                .authenticate_password("owner@example.test", "新的密码有十二个汉字以上才行", None)
                .is_ok()
        );
        assert_eq!(
            store.reset_password_with_mail(&reset.token, "correct horse battery", now, |_| panic!(
                "spent token"
            )),
            Err(IdentityError::InvalidLink)
        );
        assert!(store.email_verification(OWNER_USER_ID).1);
        store
            .set_password_credential(
                OWNER_USER_ID,
                "owner@example.test",
                "another password phrase",
                OWNER_USER_ID,
            )
            .unwrap();
        assert!(store.email_verification(OWNER_USER_ID).1);
        let later = now + MAIL_EMAIL_WINDOW_MS;
        let reset = store
            .issue_mail(MailPurpose::Reset, "owner@example.test", None, later)
            .unwrap()
            .unwrap();
        store
            .set_password_credential(
                OWNER_USER_ID,
                "changed@example.test",
                "another password phrase",
                OWNER_USER_ID,
            )
            .unwrap();
        assert!(!store.email_verification(OWNER_USER_ID).1);
        assert_eq!(
            store.reset_password_with_mail(
                &reset.token,
                "correct horse battery",
                later,
                |_| panic!("changed address")
            ),
            Err(IdentityError::InvalidLink)
        );
        // Live capacity is never reclaimed just to admit another account.
        {
            let mut mail = store.mail.lock().unwrap();
            mail.tokens.clear();
            for n in 0..MAX_MAIL_TOKENS {
                mail.tokens.push(MailToken {
                    digest: [0; 32],
                    purpose: MailPurpose::Reset,
                    user_id: format!("other-{n}"),
                    credential_id: "unused".into(),
                    email: "other@example.test".into(),
                    secret_version: 0,
                    expires_at: later + MAIL_TTL_MS,
                });
            }
        }
        assert!(
            store
                .issue_mail(
                    MailPurpose::Verify,
                    "changed@example.test",
                    Some(OWNER_USER_ID),
                    later
                )
                .is_err()
        );
        assert_eq!(store.mail.lock().unwrap().tokens.len(), MAX_MAIL_TOKENS);
    }

    // New owner: exact mail limiter edges/capacity. Synthetic milliseconds make
    // window expiry deterministic; denied email requests cannot bypass IP quota.
    #[test]
    fn mail_windows_count_denials_share_email_quota_and_fail_closed_at_capacity() {
        let store = claimed_store();
        let now = 1_800_000_000_000;
        for n in 0..10 {
            assert!(store.admit_mail_ip("127.0.0.1", now + n));
            let result =
                store.issue_mail(MailPurpose::Reset, "unknown@example.test", None, now + n);
            assert_eq!(result.is_ok(), n < 3);
        }
        assert!(!store.admit_mail_ip("127.0.0.1", now + 10));
        assert!(store.admit_mail_ip("127.0.0.2", now + 10));
        assert!(
            store
                .issue_mail(
                    MailPurpose::Verify,
                    "UNKNOWN@example.test",
                    None,
                    now + MAIL_EMAIL_WINDOW_MS - 1
                )
                .is_err()
        );
        assert!(
            store
                .issue_mail(
                    MailPurpose::Verify,
                    "unknown@example.test",
                    None,
                    now + MAIL_EMAIL_WINDOW_MS
                )
                .is_ok()
        );
        // Every denial is counted: the last ten requests, not just admitted ones.
        assert!(!store.admit_mail_ip("127.0.0.1", now + MAIL_IP_WINDOW_MS - 1));
        assert!(!store.admit_mail_ip("127.0.0.1", now + MAIL_IP_WINDOW_MS));
        assert!(store.admit_mail_ip("127.0.0.1", now + 2 * MAIL_IP_WINDOW_MS));
        // Automatic invitation/account-email sends charge this same peer bucket
        // before queueing. Distinct target emails cannot bypass its ten requests.
        let automatic = claimed_store();
        for n in 0..11 {
            let admitted = automatic.admit_mail_ip("192.0.2.1", now);
            assert_eq!(admitted, n < 10);
            if admitted {
                assert!(
                    automatic
                        .issue_mail(
                            MailPurpose::Verify,
                            &format!("automatic-{n}@example.test"),
                            None,
                            now
                        )
                        .is_ok()
                );
            }
        }
        // A subsequent reset/resend from that peer is also denied.
        assert!(!automatic.admit_mail_ip("192.0.2.1", now));
        let mut buckets: Vec<_> = (0..MAX_MAIL_BUCKETS)
            .map(|n| MailBucket {
                key: digest(b"test", &n.to_string()),
                times: VecDeque::from([now]),
            })
            .collect();
        assert!(!admit_bucket(
            &mut buckets,
            [255; 32],
            now,
            MAIL_IP_WINDOW_MS,
            10,
            true
        ));
        assert_eq!(buckets.len(), MAX_MAIL_BUCKETS);
        let expected_times = VecDeque::from([now]);
        assert!(buckets.iter().all(|b| b.times == expected_times));
        assert!(!admit_bucket(
            &mut buckets,
            [254; 32],
            now,
            MAIL_EMAIL_WINDOW_MS,
            3,
            false
        ));
        assert_eq!(buckets.len(), MAX_MAIL_BUCKETS);
        assert!(admit_bucket(
            &mut buckets,
            [255; 32],
            now + MAIL_IP_WINDOW_MS,
            MAIL_IP_WINDOW_MS,
            10,
            true
        ));
    }

    // New owner: two-store failure ordering cannot be proved by the ordinary
    // password setter. One intentionally invalid private path forces durable
    // save failure without a service, DB, env mutation or platform timing.
    #[test]
    fn mail_reset_revokes_before_save_and_retains_proof_on_either_failure() {
        let mut store = claimed_store();
        store
            .set_password_credential(
                OWNER_USER_ID,
                "owner@example.test",
                "correct horse battery",
                OWNER_USER_ID,
            )
            .unwrap();
        let now = wall_clock();
        let verify = store
            .issue_mail(
                MailPurpose::Verify,
                "owner@example.test",
                Some(OWNER_USER_ID),
                now,
            )
            .unwrap()
            .unwrap();
        store.verify_email_with_mail(&verify.token, now).unwrap();
        let reset = store
            .issue_mail(MailPurpose::Reset, "owner@example.test", None, now)
            .unwrap()
            .unwrap();
        let before = store
            .state
            .lock()
            .unwrap()
            .credentials
            .iter()
            .find(|c| c.kind == CredentialKind::Password)
            .unwrap()
            .secret_version;
        // Deterministic lazy-hash regression: no timing assertion or PBKDF2
        // counter. These are the same hash/revoke closures production supplies.
        let mut unknown = reset.token.clone();
        unknown.replace_range(
            ..1,
            if reset.token.starts_with('0') {
                "1"
            } else {
                "0"
            },
        );
        for (raw, at) in [(unknown, now), (reset.token.clone(), now + MAIL_TTL_MS)] {
            assert_eq!(
                store.consume_mail(
                    &raw,
                    MailPurpose::Reset,
                    at,
                    || panic!("invalid proof must not hash"),
                    |_| panic!("invalid proof must not revoke")
                ),
                Err(IdentityError::InvalidLink)
            );
        }
        {
            let mut state = store.state.lock().unwrap();
            state
                .credentials
                .iter_mut()
                .find(|c| c.kind == CredentialKind::Password)
                .unwrap()
                .secret_version += 1;
        }
        assert_eq!(
            store.consume_mail(
                &reset.token,
                MailPurpose::Reset,
                now,
                || panic!("stale binding must not hash"),
                |_| panic!("stale binding must not revoke")
            ),
            Err(IdentityError::InvalidLink)
        );
        store
            .state
            .lock()
            .unwrap()
            .credentials
            .iter_mut()
            .find(|c| c.kind == CredentialKind::Password)
            .unwrap()
            .secret_version = before;
        let failure = IdentityError::Storage("injected revoke refusal".into());
        assert_eq!(
            store.reset_password_with_mail(
                &reset.token,
                "replacement password phrase",
                now,
                |_| Err(failure.clone())
            ),
            Err(failure)
        );
        assert_eq!(store.mail.lock().unwrap().tokens.len(), 1);
        // Empty path cannot be admitted as a private document on any platform.
        store.path = Some(PathBuf::new());
        let called = std::cell::Cell::new(false);
        assert!(
            store
                .reset_password_with_mail(&reset.token, "replacement password phrase", now, |_| {
                    called.set(true);
                    Ok(())
                })
                .is_err()
        );
        assert!(called.get());
        assert_eq!(store.mail.lock().unwrap().tokens.len(), 1);
        assert_eq!(
            store
                .state
                .lock()
                .unwrap()
                .credentials
                .iter()
                .find(|c| c.kind == CredentialKind::Password)
                .unwrap()
                .secret_version,
            before
        );
        store.path = None;
        store
            .reset_password_with_mail(&reset.token, "replacement password phrase", now, |_| Ok(()))
            .unwrap();
        assert!(store.mail.lock().unwrap().tokens.is_empty());
    }

    #[test]
    fn owner_claim_needs_the_bootstrap_code_and_is_never_overwritten() {
        let (store, code) = test_store();
        assert_eq!(
            store.claim_owner_github("42", "echo", None, None, Some("00")),
            Err(IdentityError::InvalidBootstrapCode)
        );
        let owner = store
            .claim_owner_github("42", "Echo", None, None, Some(&code))
            .unwrap();
        assert_eq!(owner.role, UserRole::Owner);
        assert_eq!(owner.id, OWNER_USER_ID);
        assert_eq!(
            store.claim_owner_github("42", "echo", None, None, Some(&code)),
            Err(IdentityError::OwnerAlreadyBound)
        );
        assert_eq!(
            store.verify_bootstrap_code(&code),
            Err(IdentityError::BootstrapLocked)
        );
        let settings = store.settings();
        assert!(settings.owner_github_bound);
        assert!(!settings.has_bootstrap_code);
        assert!(!settings.public_registration);
        assert_eq!(settings.owner_github_id.as_deref(), Some("42"));
        assert_eq!(settings.owner_github_login.as_deref(), Some("echo"));
    }

    #[test]
    fn member_login_stays_closed_until_the_owner_opens_it() {
        let store = claimed_store();
        let invite = store
            .create_invite(OWNER_USER_ID, String::from("guest"), 3600, None, None)
            .unwrap();
        let member = store
            .redeem_invite_with_password(
                &invite.token,
                "Guest",
                "guest@example.com",
                "correct horse battery",
            )
            .unwrap();
        assert_eq!(member.role, UserRole::Member);
        assert_eq!(
            store.authenticate_password("guest@example.com", "correct horse battery", None),
            Err(IdentityError::MemberLoginDisabled)
        );
        store.update_settings(true, OWNER_USER_ID).unwrap();
        let logged_in = store
            .authenticate_password("  Guest@Example.com ", "correct horse battery", None)
            .unwrap();
        assert_eq!(logged_in.id, member.id);
        // A member can never change policy.
        assert_eq!(
            store.update_settings(false, &member.id),
            Err(IdentityError::UserNotFound)
        );
    }

    #[test]
    fn restricted_invites_refuse_password_redemption_and_tokens_are_single_use() {
        let store = claimed_store();
        let restricted = store
            .create_invite(
                OWNER_USER_ID,
                String::new(),
                3600,
                Some(String::from("guest@example.com")),
                None,
            )
            .unwrap();
        assert_eq!(
            store.redeem_invite_with_password(
                &restricted.token,
                "Guest",
                "guest@example.com",
                "correct horse battery"
            ),
            Err(IdentityError::InviteInvalid)
        );
        let open = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        store
            .redeem_invite_with_password(&open.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        assert_eq!(
            store.redeem_invite_with_password(
                &open.token,
                "Other",
                "other",
                "correct horse battery"
            ),
            Err(IdentityError::InviteInvalid)
        );
        assert_eq!(
            store.validate_invite(&open.token),
            Err(IdentityError::InviteInvalid)
        );
    }

    #[test]
    fn one_identifier_never_merges_two_accounts() {
        let store = claimed_store();
        let first = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        let a = store
            .redeem_invite_with_password(
                &first.token,
                "A",
                "shared@example.com",
                "correct horse battery",
            )
            .unwrap();
        let second = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        assert_eq!(
            store.redeem_invite_with_password(
                &second.token,
                "B",
                "SHARED@example.com",
                "correct horse battery"
            ),
            Err(IdentityError::CredentialAlreadyBound)
        );
        assert_eq!(store.list_credentials_for_user(&a.id).len(), 1);
        assert_eq!(
            store.authenticate_password("shared@example.com", "wrong password!", None),
            Err(IdentityError::InvalidCredentials)
        );
    }

    #[test]
    fn the_owner_anchor_and_the_last_credential_cannot_be_unbound() {
        let store = claimed_store();
        let anchor = store.list_credentials_for_user(OWNER_USER_ID);
        assert_eq!(anchor.len(), 1);
        assert_eq!(
            store.unbind_credential(OWNER_USER_ID, &anchor[0].id),
            Err(IdentityError::CannotModifyOwner)
        );
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        let member = store
            .redeem_invite_with_password(&invite.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        let credentials = store.list_credentials_for_user(&member.id);
        assert_eq!(credentials.len(), 1);
        assert_eq!(
            store.unbind_credential(&member.id, &credentials[0].id),
            Err(IdentityError::InvalidInput(String::from(
                "不能解绑账号的最后一个凭据。"
            )))
        );
    }

    #[test]
    fn deleting_an_account_reserves_its_id_and_its_subjects() {
        let store = claimed_store();
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        let member = store
            .redeem_invite_with_password(&invite.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        store.delete_user(&member.id, OWNER_USER_ID).unwrap();
        assert!(store.get_user(&member.id).is_none());
        assert_eq!(
            store.set_user_status(&member.id, UserStatus::Active, OWNER_USER_ID),
            Err(IdentityError::UserNotFound)
        );
        let next = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        assert_eq!(
            store.redeem_invite_with_password(
                &next.token,
                "Guest",
                "guest",
                "correct horse battery"
            ),
            Err(IdentityError::CredentialAlreadyBound)
        );
        assert_eq!(
            store.delete_user(OWNER_USER_ID, OWNER_USER_ID),
            Err(IdentityError::CannotModifyOwner)
        );
    }

    #[test]
    fn deletion_tombstone_survives_reopen_and_retry_without_another_write() {
        let root =
            std::env::temp_dir().join(format!("loom-identity-delete-{}", uuid::Uuid::new_v4()));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let (store, code) = IdentityStore::open(&root, true, None, None).unwrap();
        store
            .claim_owner_github("42", "echo", None, None, code.as_deref())
            .unwrap();
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        let member = store
            .redeem_invite_with_password(&invite.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        assert_eq!(
            store
                .deleted_at_for_user(&member.id, OWNER_USER_ID)
                .unwrap(),
            None
        );
        store.delete_user(&member.id, OWNER_USER_ID).unwrap();
        let deleted_at = store
            .deleted_at_for_user(&member.id, OWNER_USER_ID)
            .unwrap()
            .unwrap();
        assert!(deleted_at > 0);
        assert_eq!(
            store.is_user_active_for_session(&member.id),
            Err(IdentityError::UserNotFound)
        );
        let bytes = std::fs::read(root.join(STORE_FILE)).unwrap();
        drop(store);
        let (store, _) = IdentityStore::open(&root, true, None, None).unwrap();
        assert_eq!(
            store
                .deleted_at_for_user(&member.id, OWNER_USER_ID)
                .unwrap(),
            Some(deleted_at)
        );
        store.delete_user(&member.id, OWNER_USER_ID).unwrap();
        assert_eq!(std::fs::read(root.join(STORE_FILE)).unwrap(), bytes);
        assert_eq!(store.state.lock().unwrap().tombstones.len(), 1);
        assert!(store.delete_user(&member.id, &member.id).is_err());
        assert!(store.deleted_at_for_user(&member.id, &member.id).is_err());
        assert_eq!(
            store.delete_user("unknown", OWNER_USER_ID),
            Err(IdentityError::UserNotFound)
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_deletion_does_not_publish_a_tombstone() {
        let root = std::env::temp_dir().join(format!(
            "loom-identity-delete-fail-{}",
            uuid::Uuid::new_v4()
        ));
        loom_core::platform::prepare_private_directory(&root).unwrap();
        let (store, code) = IdentityStore::open(&root, true, None, None).unwrap();
        store
            .claim_owner_github("42", "echo", None, None, code.as_deref())
            .unwrap();
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        let member = store
            .redeem_invite_with_password(&invite.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        let path = root.join(STORE_FILE);
        let backup = root.join("saved-identities");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(matches!(
            store.delete_user(&member.id, OWNER_USER_ID),
            Err(IdentityError::Storage(_))
        ));
        assert!(store.get_user(&member.id).is_some());
        assert_eq!(
            store
                .deleted_at_for_user(&member.id, OWNER_USER_ID)
                .unwrap(),
            None
        );
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(backup, path).unwrap();
        store.delete_user(&member.id, OWNER_USER_ID).unwrap();
        assert!(
            store
                .deleted_at_for_user(&member.id, OWNER_USER_ID)
                .unwrap()
                .is_some()
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn audit_detail_drops_secret_shaped_keys() {
        let store = claimed_store();
        store.record_audit(AuditEvent {
            id: String::new(),
            ts: 0,
            user_id: None,
            actor_user_id: Some(OWNER_USER_ID.to_owned()),
            action: String::from("auth.failed"),
            method: Some(String::from("password")),
            ip: Some(String::from("127.0.0.1")),
            user_agent: None,
            detail: json!({
                "password": "hunter2",
                "sessionToken": "abc",
                "passwordHash": "deadbeef",
                "keep": "ok"
            }),
        });
        let events = store.list_audit_events(None, 1);
        assert_eq!(events.len(), 1);
        assert!(!events[0].id.is_empty());
        assert!(events[0].ts > 0);
        let detail = &events[0].detail;
        assert!(detail.get("password").is_none());
        assert!(detail.get("sessionToken").is_none());
        assert!(detail.get("passwordHash").is_none());
        assert_eq!(detail.get("keep").and_then(Value::as_str), Some("ok"));
        assert!(!serde_json::to_string(detail).unwrap().contains("hunter2"));
    }

    #[test]
    fn the_document_round_trips_through_the_loader() {
        let store = claimed_store();
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        store
            .redeem_invite_with_password(&invite.token, "Guest", "guest", "correct horse battery")
            .unwrap();
        let document = store.state.lock().unwrap().clone();
        let bytes = serde_json::to_vec(&document).unwrap();
        let loaded: StoredIdentityDocument = serde_json::from_slice(&bytes).unwrap();
        validate_document(&loaded).unwrap();
        assert_eq!(loaded.users.len(), 2);
        assert_eq!(loaded.credentials.len(), 2);
        assert!(
            !String::from_utf8(bytes)
                .unwrap()
                .contains("correct horse battery")
        );
    }

    // Device-share grants fence on `updated_at`, so two lifecycle writes inside
    // one millisecond must still publish distinct stamps. The helper itself is
    // the whole monotonic rule; no clock mocking and no sleeps.
    #[test]
    fn bump_updated_at_never_publishes_a_stamp_smaller_than_the_previous_one() {
        assert_eq!(bump_updated_at(10, 10), 11);
        assert_eq!(bump_updated_at(10, 9), 11);
        assert_eq!(bump_updated_at(10, 11), 11);
        assert_eq!(bump_updated_at(0, 0), 1);
        assert_eq!(bump_updated_at(u64::MAX, 0), u64::MAX);
    }

    #[test]
    fn a6_f14_3() {
        assert_eq!(bump_updated_at(u64::MAX - 1, 0), u64::MAX);
        assert_eq!(bump_updated_at(10, 9), 11);
        assert_eq!(bump_updated_at(10, 11), 11);
        assert_eq!(bump_updated_at(0, 0), 1);
        assert_eq!(bump_updated_at(u64::MAX, 0), u64::MAX);
    }

    #[test]
    fn a6_f14_0() {
        assert_eq!(bump_updated_at(1, 1), 2);
        assert_eq!(bump_updated_at(10, 9), 11);
        assert_eq!(bump_updated_at(10, 11), 11);
        assert_eq!(bump_updated_at(0, 0), 1);
        assert_eq!(bump_updated_at(u64::MAX, 0), u64::MAX);
    }

    #[test]
    fn a6_f14_2() {
        assert_eq!(bump_updated_at(1, 100), 100);
        assert_eq!(bump_updated_at(10, 9), 11);
        assert_eq!(bump_updated_at(10, 11), 11);
        assert_eq!(bump_updated_at(0, 0), 1);
        assert_eq!(bump_updated_at(u64::MAX, 0), u64::MAX);
    }

    #[test]
    fn a6_f14_1() {
        assert_eq!(bump_updated_at(100, 1), 101);
        assert_eq!(bump_updated_at(10, 9), 11);
        assert_eq!(bump_updated_at(10, 11), 11);
        assert_eq!(bump_updated_at(0, 0), 1);
        assert_eq!(bump_updated_at(u64::MAX, 0), u64::MAX);
    }

    #[test]
    fn lifecycle_writes_advance_updated_at_strictly_without_sleeping() {
        let store = claimed_store();
        let member = guest_member(&store, "guest@example.test");
        let stamp = |store: &IdentityStore| store.get_user(&member.id).unwrap().updated_at;
        let mut before = stamp(&store);
        store
            .set_user_status(&member.id, UserStatus::Disabled, OWNER_USER_ID)
            .unwrap();
        let mut after = stamp(&store);
        assert!(
            after > before,
            "disable must advance updated_at: {before} -> {after}"
        );
        before = after;
        store
            .set_user_status(&member.id, UserStatus::Active, OWNER_USER_ID)
            .unwrap();
        after = stamp(&store);
        assert!(
            after > before,
            "enable must advance updated_at: {before} -> {after}"
        );
        before = after;
        store
            .set_password_credential(
                &member.id,
                "guest@example.test",
                "another password phrase",
                &member.id,
            )
            .unwrap();
        after = stamp(&store);
        assert!(
            after > before,
            "password change must advance updated_at: {before} -> {after}"
        );
        before = after;
        let linked = store
            .bind_oauth_credential(
                &member.id,
                CredentialKind::Google,
                "guest-google-subject",
                Some("guest@example.test"),
                Some(true),
            )
            .unwrap();
        after = stamp(&store);
        assert!(
            after > before,
            "credential link must advance updated_at: {before} -> {after}"
        );
        before = after;
        store.unbind_credential(&member.id, &linked.id).unwrap();
        after = stamp(&store);
        assert!(
            after > before,
            "credential unlink must advance updated_at: {before} -> {after}"
        );
    }

    #[test]
    fn mail_lifecycle_writes_advance_updated_at_strictly_without_sleeping() {
        // Reset: a spent reset link replaces the password hash.
        let store = claimed_store();
        store
            .set_password_credential(
                OWNER_USER_ID,
                "reset@example.test",
                "correct horse battery",
                OWNER_USER_ID,
            )
            .unwrap();
        let now = wall_clock();
        let verify = store
            .issue_mail(
                MailPurpose::Verify,
                "reset@example.test",
                Some(OWNER_USER_ID),
                now,
            )
            .unwrap()
            .unwrap();
        store.verify_email_with_mail(&verify.token, now).unwrap();
        let reset = store
            .issue_mail(MailPurpose::Reset, "reset@example.test", None, now)
            .unwrap()
            .unwrap();
        let before = store.get_user(OWNER_USER_ID).unwrap().updated_at;
        store
            .reset_password_with_mail(&reset.token, "replacement password phrase", now, |_| Ok(()))
            .unwrap();
        let after = store.get_user(OWNER_USER_ID).unwrap().updated_at;
        assert!(
            after > before,
            "password reset must advance updated_at: {before} -> {after}"
        );
        // Verify: confirming an address is a lifecycle write too.
        let store = claimed_store();
        store
            .set_password_credential(
                OWNER_USER_ID,
                "verify@example.test",
                "correct horse battery",
                OWNER_USER_ID,
            )
            .unwrap();
        let now = wall_clock();
        let proof = store
            .issue_mail(
                MailPurpose::Verify,
                "verify@example.test",
                Some(OWNER_USER_ID),
                now,
            )
            .unwrap()
            .unwrap();
        let before = store.get_user(OWNER_USER_ID).unwrap().updated_at;
        store.verify_email_with_mail(&proof.token, now).unwrap();
        let after = store.get_user(OWNER_USER_ID).unwrap().updated_at;
        assert!(
            after > before,
            "email verification must advance updated_at: {before} -> {after}"
        );
        assert!(store.email_verification(OWNER_USER_ID).1);
    }

    // Signing in is not a lifecycle change: it must never move `updated_at`.
    #[test]
    fn oauth_sign_in_does_not_advance_updated_at() {
        let store = claimed_store();
        let before = store.get_user(OWNER_USER_ID).unwrap();
        let logged_in = store
            .authenticate_oauth(CredentialKind::Github, "42", Some("127.0.0.1"))
            .unwrap();
        assert_eq!(logged_in.updated_at, before.updated_at);
        assert!(logged_in.last_login_at.is_some());
        assert_eq!(logged_in.last_login_ip.as_deref(), Some("127.0.0.1"));
        assert_eq!(
            store.get_user(OWNER_USER_ID).unwrap().updated_at,
            before.updated_at
        );
    }

    #[test]
    fn a6_f16_0() {
        let store = claimed_store();
        let before = store.get_user(OWNER_USER_ID).unwrap();
        let logged_in = store
            .authenticate_oauth(CredentialKind::Github, "42", Some("127.0.0.2"))
            .unwrap();
        assert_eq!(logged_in.updated_at, before.updated_at);
        assert!(logged_in.last_login_at.is_some());
        assert_eq!(logged_in.last_login_ip.as_deref(), Some("127.0.0.2"));
        assert_eq!(
            store.get_user(OWNER_USER_ID).unwrap().updated_at,
            before.updated_at
        );
    }

    #[test]
    fn a6_f16_1() {
        let store = claimed_store();
        let before = store.get_user(OWNER_USER_ID).unwrap();
        let logged_in = store
            .authenticate_oauth(CredentialKind::Github, "42", Some("127.0.0.20"))
            .unwrap();
        assert_eq!(logged_in.updated_at, before.updated_at);
        assert!(logged_in.last_login_at.is_some());
        assert_eq!(logged_in.last_login_ip.as_deref(), Some("127.0.0.20"));
        assert_eq!(
            store.get_user(OWNER_USER_ID).unwrap().updated_at,
            before.updated_at
        );
    }

    #[test]
    fn a6_f16_2() {
        let store = claimed_store();
        let before = store.get_user(OWNER_USER_ID).unwrap();
        let logged_in = store
            .authenticate_oauth(CredentialKind::Github, "42", Some("127.0.0.254"))
            .unwrap();
        assert_eq!(logged_in.updated_at, before.updated_at);
        assert!(logged_in.last_login_at.is_some());
        assert_eq!(logged_in.last_login_ip.as_deref(), Some("127.0.0.254"));
        assert_eq!(
            store.get_user(OWNER_USER_ID).unwrap().updated_at,
            before.updated_at
        );
    }

    /// One invited member whose display name the caller chose, so the directory
    /// order and the `q` filter have two rows they can tell apart.
    fn directory_member(store: &IdentityStore, display: &str, identifier: &str) -> UserRecord {
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        store
            .redeem_invite_with_password(
                &invite.token,
                display,
                identifier,
                "correct horse battery",
            )
            .unwrap()
    }

    // The directory is a display projection: active rows only, four fields each,
    // and an address can leave through neither the entry nor its JSON.
    #[test]
    fn the_member_directory_lists_only_active_identities_with_four_display_fields() {
        let store = claimed_store();
        let alice = directory_member(&store, "Alice", "alice");
        let bob = directory_member(&store, "Bob", "bob@example.test");
        // The Owner sees both members and never itself: a self share is refused
        // by the share ACL, so the picker must not offer one.
        let page = store
            .list_member_directory(OWNER_USER_ID, None, None, None)
            .unwrap();
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.next_offset, None, "the last page has no next offset");
        assert_eq!(
            page.items,
            vec![
                MemberDirectoryEntry {
                    tenant_id: alice.id.clone(),
                    user_id: alice.id.clone(),
                    display_name: String::from("Alice"),
                    username: Some(String::from("alice")),
                },
                MemberDirectoryEntry {
                    tenant_id: bob.id.clone(),
                    user_id: bob.id.clone(),
                    display_name: String::from("Bob"),
                    // An address is a login key, never a public handle.
                    username: None,
                },
            ]
        );
        // The wire row is the contract: four keys, the ACL tenant spelling, and
        // a page body of exactly `{ items, nextOffset }`.
        let wire = serde_json::to_value(&page).unwrap();
        assert_eq!(wire["nextOffset"], Value::Null);
        let mut page_keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        page_keys.sort_unstable();
        assert_eq!(page_keys, ["items", "nextOffset"]);
        for member in wire["items"].as_array().unwrap() {
            let object = member.as_object().unwrap();
            let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(keys, ["displayName", "tenantId", "userId", "username"]);
            assert_eq!(object["tenantId"], object["userId"]);
        }
        let encoded = wire.to_string();
        for forbidden in [
            "bob@example.test",
            "email",
            "password",
            "token",
            "disabled",
            "status",
            "role",
            "lastLogin",
        ] {
            assert!(
                !encoded.contains(forbidden),
                "{forbidden} must never reach the directory wire"
            );
        }
        // A disabled identity disappears from the directory while its row, its
        // credentials and the resources it owns stay exactly where they were.
        store
            .set_user_status(&bob.id, UserStatus::Disabled, OWNER_USER_ID)
            .unwrap();
        let after = store
            .list_member_directory(OWNER_USER_ID, None, None, None)
            .unwrap();
        assert_eq!(after.items.len(), 1);
        assert_eq!(after.items[0].user_id, alice.id);
        assert!(store.get_user(&bob.id).is_some(), "disabling keeps the row");
    }

    // Paging is one hard cap plus a stable order: the cap is applied silently,
    // `nextOffset` closes the list, and an offset past the end is an empty page.
    #[test]
    fn the_member_directory_caps_the_page_and_pages_a_stable_order() {
        // The applied page size is the only bound that never reaches the wire, so
        // it is asserted directly: a caller cannot widen a page past the cap and
        // a zero is one row, never "everything".
        assert_eq!(directory_page_limit(None), DEFAULT_DIRECTORY_PAGE);
        assert_eq!(directory_page_limit(Some(0)), 1);
        assert_eq!(directory_page_limit(Some(7)), 7);
        assert_eq!(directory_page_limit(Some(1_000)), MAX_DIRECTORY_PAGE);

        let store = claimed_store();
        directory_member(&store, "Carol", "carol");
        directory_member(&store, "Alice", "alice");
        directory_member(&store, "Bob", "bob");
        let all = store
            .list_member_directory(OWNER_USER_ID, None, Some(1_000), None)
            .unwrap();
        assert_eq!(all.items.len(), 3);
        assert_eq!(all.next_offset, None, "the last page closes the list");
        assert_eq!(
            all.items
                .iter()
                .map(|member| member.display_name.as_str())
                .collect::<Vec<_>>(),
            ["Alice", "Bob", "Carol"],
            "the order is display name, then id"
        );
        // Three one-row pages in that same order; only the last one closes the
        // list, and every earlier one names the exact next offset.
        let first = store
            .list_member_directory(OWNER_USER_ID, None, Some(1), Some(0))
            .unwrap();
        let second = store
            .list_member_directory(OWNER_USER_ID, None, Some(1), Some(1))
            .unwrap();
        let third = store
            .list_member_directory(OWNER_USER_ID, None, Some(1), Some(2))
            .unwrap();
        assert_eq!(first.items[0].display_name, "Alice");
        assert_eq!(second.items[0].display_name, "Bob");
        assert_eq!(third.items[0].display_name, "Carol");
        assert_eq!(first.next_offset, Some(1));
        assert_eq!(second.next_offset, Some(2));
        assert_eq!(third.next_offset, None);
        // An offset past the end is an empty page with no next one.
        let past = store
            .list_member_directory(OWNER_USER_ID, None, Some(50), Some(99))
            .unwrap();
        assert!(past.items.is_empty());
        assert_eq!(past.next_offset, None);
        // A zero page still answers with one row and the offset that follows it.
        let clamped = store
            .list_member_directory(OWNER_USER_ID, None, Some(0), None)
            .unwrap();
        assert_eq!(clamped.items.len(), 1);
        assert_eq!(clamped.next_offset, Some(1));
    }

    // `q` is one trimmed, case-insensitive substring over the display name, the
    // public username and the id, and a dead caller enumerates nothing at all.
    #[test]
    fn the_member_directory_filters_by_q_and_refuses_a_dead_caller() {
        let store = claimed_store();
        let alice = directory_member(&store, "Alice", "alice");
        let bob = directory_member(&store, "Bob", "bob");

        let matched = store
            .list_member_directory(OWNER_USER_ID, Some(" ALI "), None, None)
            .unwrap();
        assert_eq!(
            matched.items.len(),
            1,
            "the needle is trimmed and case-folded"
        );
        assert_eq!(matched.items[0].display_name, "Alice");
        // The public username matches too, and so does the identity id.
        assert_eq!(
            store
                .list_member_directory(OWNER_USER_ID, Some("alice"), None, None)
                .unwrap()
                .items
                .len(),
            1
        );
        assert_eq!(
            store
                .list_member_directory(OWNER_USER_ID, Some(alice.id.as_str()), None, None)
                .unwrap()
                .items
                .len(),
            1
        );
        // No query, an empty one and a blank one are one and the same request.
        for empty in [None, Some(""), Some("   ")] {
            assert_eq!(
                store
                    .list_member_directory(OWNER_USER_ID, empty, None, None)
                    .unwrap()
                    .items
                    .len(),
                2
            );
        }
        let missing = store
            .list_member_directory(OWNER_USER_ID, Some("zoe"), None, None)
            .unwrap();
        assert!(missing.items.is_empty());
        assert_eq!(missing.next_offset, None);
        // Over-long input is refused, never truncated into a wider match.
        let too_long = "x".repeat(MAX_DIRECTORY_QUERY_CHARS + 1);
        assert!(matches!(
            store.list_member_directory(OWNER_USER_ID, Some(too_long.as_str()), None, None),
            Err(IdentityError::InvalidInput(_))
        ));
        // A member is a caller too: it sees the Owner, spelled with the ACL's
        // own tenant literal and with the GitHub login as its one public handle,
        // and never its own row. That literal is the check the whole wave hangs
        // on: the picker hands it back as `granteeTenantId`.
        store
            .set_user_status(&bob.id, UserStatus::Disabled, OWNER_USER_ID)
            .unwrap();
        let seen_by_member = store
            .list_member_directory(&alice.id, None, None, None)
            .unwrap();
        assert_eq!(seen_by_member.items.len(), 1);
        assert_eq!(seen_by_member.items[0].tenant_id, CLOUD_OWNER_ID);
        assert_eq!(seen_by_member.items[0].user_id, OWNER_USER_ID);
        assert_eq!(seen_by_member.items[0].display_name, "echo");
        assert_eq!(seen_by_member.items[0].username.as_deref(), Some("echo"));
        // A disabled caller enumerates nothing; an unknown one is the same
        // refusal every other actor check in this store uses.
        store
            .set_user_status(&alice.id, UserStatus::Disabled, OWNER_USER_ID)
            .unwrap();
        assert_eq!(
            store.list_member_directory(&alice.id, None, None, None),
            Err(IdentityError::UserDisabled)
        );
        assert_eq!(
            store.list_member_directory("u-unknown", None, None, None),
            Err(IdentityError::UserNotFound)
        );
    }

    /// One invited member whose account is a verified Google identity, so a test
    /// can name the display name independently of the address.
    fn google_member(
        store: &IdentityStore,
        display: &str,
        email: &str,
        subject: &str,
    ) -> UserRecord {
        let invite = store
            .create_invite(OWNER_USER_ID, String::new(), 3600, None, None)
            .unwrap();
        store
            .redeem_invite_with_oauth(
                &invite.token,
                CredentialKind::Google,
                subject,
                display,
                Some(email),
                Some(true),
                None,
            )
            .unwrap()
    }

    // A stored display name is user input and may itself be an address (the OAuth
    // path falls back to the provider address when the profile has no name), so
    // the directory projects a public name instead of copying the stored one.
    #[test]
    fn the_member_directory_never_publishes_a_private_identifier() {
        let store = claimed_store();
        let leaked = google_member(
            &store,
            "gina@example.test",
            "gina@example.test",
            "google-sub-1",
        );
        assert_eq!(
            leaked.display_name, "gina@example.test",
            "the store keeps the name it was written"
        );
        let page = store
            .list_member_directory(OWNER_USER_ID, None, None, None)
            .unwrap();
        assert_eq!(page.items.len(), 1);
        // The address is replaced by the stable identity id: public, never empty.
        assert_eq!(page.items[0].display_name, leaked.id);
        assert_eq!(page.items[0].username, None);
        let encoded = serde_json::to_value(&page).unwrap().to_string();
        for private in ["gina@example.test", "example.test", "google-sub-1"] {
            assert!(
                !encoded.contains(private),
                "{private} must never reach the directory wire"
            );
        }
        // Nor is it a search key: the stored name is not matched.
        for needle in ["gina@", "gina", "example.test"] {
            assert!(
                store
                    .list_member_directory(OWNER_USER_ID, Some(needle), None, None)
                    .unwrap()
                    .items
                    .is_empty(),
                "{needle} must not match an address"
            );
        }
        // A normal profile name is still shown, and still found.
        let named = google_member(&store, "Gina", "gina2@example.test", "google-sub-2");
        let page = store
            .list_member_directory(OWNER_USER_ID, Some("gina"), None, None)
            .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].user_id, named.id);
        assert_eq!(page.items[0].display_name, "Gina");
        assert_eq!(page.items[0].username, None);
        assert!(
            store
                .list_member_directory(OWNER_USER_ID, Some("gina2@"), None, None)
                .unwrap()
                .items
                .is_empty()
        );
        // A mainland mobile number is private the same way: a stored mobile is
        // replaced by the password username, and a mobile username is dropped
        // rather than shown (the reference masks it; this boundary never ships it).
        directory_member(&store, "13800138000", "caller");
        let by_username = store
            .list_member_directory(OWNER_USER_ID, Some("caller"), None, None)
            .unwrap();
        assert_eq!(by_username.items.len(), 1);
        assert_eq!(by_username.items[0].display_name, "caller");
        assert_eq!(by_username.items[0].username.as_deref(), Some("caller"));
        assert!(
            store
                .list_member_directory(OWNER_USER_ID, Some("13800138000"), None, None)
                .unwrap()
                .items
                .is_empty(),
            "a stored mobile is not a search key"
        );
        let mobile_handle = directory_member(&store, "Mobile", "13900139000");
        let page = store
            .list_member_directory(OWNER_USER_ID, None, None, None)
            .unwrap();
        let mobile = page
            .items
            .iter()
            .find(|item| item.user_id == mobile_handle.id)
            .expect("the member with a mobile identifier is listed");
        assert_eq!(mobile.display_name, "Mobile");
        assert_eq!(mobile.username, None, "a mobile number is never a handle");
        let encoded = serde_json::to_value(&page).unwrap().to_string();
        assert!(!encoded.contains("13900139000"));
        assert!(!encoded.contains("13800138000"));
    }

    #[test]
    fn unclaimed_owner_token_can_manage_personal_mode_only() {
        let suffix = new_code().unwrap();
        let dir = std::env::temp_dir().join(format!("loom-personal-owner-admin-{suffix}"));
        std::fs::create_dir_all(&dir).unwrap();
        let personal_dir = dir.join("personal");
        let server_dir = dir.join("server");
        std::fs::create_dir_all(&personal_dir).unwrap();
        std::fs::create_dir_all(&server_dir).unwrap();

        let (personal, _) = IdentityStore::open(&personal_dir, false, None, None).unwrap();
        let updated = personal.update_settings(true, OWNER_USER_ID).unwrap();
        assert!(updated.allow_member_login);
        let created = personal
            .create_invite(
                OWNER_USER_ID,
                String::from("teammate"),
                72 * 3600,
                Some(String::from("teammate@example.com")),
                None,
            )
            .unwrap();
        personal
            .revoke_invite(&created.invite.id, OWNER_USER_ID)
            .unwrap();
        assert_eq!(
            personal.update_settings(false, "u-stranger"),
            Err(IdentityError::UserNotFound)
        );

        let (server, _) = IdentityStore::open(&server_dir, true, None, None).unwrap();
        assert_eq!(
            server.update_settings(true, OWNER_USER_ID),
            Err(IdentityError::UserNotFound)
        );
        assert_eq!(
            server
                .create_invite(OWNER_USER_ID, String::from("x"), 3600, None, None)
                .unwrap_err(),
            IdentityError::UserNotFound
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a6_f15_0() {
        let suffix = new_code().unwrap();
        let dir = std::env::temp_dir().join(format!("loom-personal-owner-admin-{suffix}"));
        std::fs::create_dir_all(&dir).unwrap();
        let personal_dir = dir.join("personal");
        let server_dir = dir.join("server");
        std::fs::create_dir_all(&personal_dir).unwrap();
        std::fs::create_dir_all(&server_dir).unwrap();

        let (personal, _) = IdentityStore::open(&personal_dir, false, None, None).unwrap();
        let updated = personal.update_settings(true, OWNER_USER_ID).unwrap();
        assert!(updated.allow_member_login);
        let created = personal
            .create_invite(
                OWNER_USER_ID,
                String::from("A"),
                72 * 3600,
                Some(String::from("teammate@example.com")),
                None,
            )
            .unwrap();
        personal
            .revoke_invite(&created.invite.id, OWNER_USER_ID)
            .unwrap();
        assert_eq!(
            personal.update_settings(false, "u-stranger"),
            Err(IdentityError::UserNotFound)
        );

        let (server, _) = IdentityStore::open(&server_dir, true, None, None).unwrap();
        assert_eq!(
            server.update_settings(true, OWNER_USER_ID),
            Err(IdentityError::UserNotFound)
        );
        assert_eq!(
            server
                .create_invite(OWNER_USER_ID, String::from("x"), 3600, None, None)
                .unwrap_err(),
            IdentityError::UserNotFound
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a6_f15_2() {
        let suffix = new_code().unwrap();
        let dir = std::env::temp_dir().join(format!("loom-personal-owner-admin-{suffix}"));
        std::fs::create_dir_all(&dir).unwrap();
        let personal_dir = dir.join("personal");
        let server_dir = dir.join("server");
        std::fs::create_dir_all(&personal_dir).unwrap();
        std::fs::create_dir_all(&server_dir).unwrap();

        let (personal, _) = IdentityStore::open(&personal_dir, false, None, None).unwrap();
        let updated = personal.update_settings(true, OWNER_USER_ID).unwrap();
        assert!(updated.allow_member_login);
        let created = personal
            .create_invite(
                OWNER_USER_ID,
                String::from("Studio"),
                72 * 3600,
                Some(String::from("teammate@example.com")),
                None,
            )
            .unwrap();
        personal
            .revoke_invite(&created.invite.id, OWNER_USER_ID)
            .unwrap();
        assert_eq!(
            personal.update_settings(false, "u-stranger"),
            Err(IdentityError::UserNotFound)
        );

        let (server, _) = IdentityStore::open(&server_dir, true, None, None).unwrap();
        assert_eq!(
            server.update_settings(true, OWNER_USER_ID),
            Err(IdentityError::UserNotFound)
        );
        assert_eq!(
            server
                .create_invite(OWNER_USER_ID, String::from("x"), 3600, None, None)
                .unwrap_err(),
            IdentityError::UserNotFound
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a6_f15_1() {
        let suffix = new_code().unwrap();
        let dir = std::env::temp_dir().join(format!("loom-personal-owner-admin-{suffix}"));
        std::fs::create_dir_all(&dir).unwrap();
        let personal_dir = dir.join("personal");
        let server_dir = dir.join("server");
        std::fs::create_dir_all(&personal_dir).unwrap();
        std::fs::create_dir_all(&server_dir).unwrap();

        let (personal, _) = IdentityStore::open(&personal_dir, false, None, None).unwrap();
        let updated = personal.update_settings(true, OWNER_USER_ID).unwrap();
        assert!(updated.allow_member_login);
        let created = personal
            .create_invite(
                OWNER_USER_ID,
                String::from("同事"),
                72 * 3600,
                Some(String::from("teammate@example.com")),
                None,
            )
            .unwrap();
        personal
            .revoke_invite(&created.invite.id, OWNER_USER_ID)
            .unwrap();
        assert_eq!(
            personal.update_settings(false, "u-stranger"),
            Err(IdentityError::UserNotFound)
        );

        let (server, _) = IdentityStore::open(&server_dir, true, None, None).unwrap();
        assert_eq!(
            server.update_settings(true, OWNER_USER_ID),
            Err(IdentityError::UserNotFound)
        );
        assert_eq!(
            server
                .create_invite(OWNER_USER_ID, String::from("x"), 3600, None, None)
                .unwrap_err(),
            IdentityError::UserNotFound
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
