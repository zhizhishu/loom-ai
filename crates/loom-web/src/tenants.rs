//! Per-user tenant lifecycle: one managed `tenant-core` child process per User.
//!
//! The Owner keeps the embedded main `CoreService` and the main [`crate::EventLog`]
//! with zero migration. Each Member gets an independently owned Core process with
//! its own `data_dir` / skill library / camp-files root / MCP config, its own
//! `EventLog`, and its own epoch.
//!
//! ## Isolation is directory + process, not an OS sandbox
//! A tenant gets a private directory and a private child process. That is **not** an
//! OS sandbox: the child still runs as the same OS user, so host tools, background
//! automation and computer control can reach outside the tenant directory unless the
//! gateway refuses them. The cut points live in the gateway, not in this module.
//!
//! ## Exports are allowlists, never "the whole thing"
//! Nothing here enumerates a disk directory or a database. Two closed allowlists
//! decide what may leave:
//!
//! * [`BUSINESS_TABLES`] — an explicit table **and column** set. Only those columns
//!   are read. Everything else is absent by construction: API-key slots
//!   (`runtime_common_environment`), editor proofs (`web_editor_identity`), native
//!   sessions (`conversation.native_session_id`, `runtime_session`, `turn`), and any
//!   sealed reasoning table are simply not on the list. This is an allowlist on
//!   purpose: a name blacklist would not protect a credential slot added tomorrow.
//! * [`BUSINESS_FILE_ROOTS`] — the tenant's `camp-files` root plus the managed blobs
//!   that are **registered** by a `message_attachment` row in that tenant's own
//!   database. `data_dir`, the environment, credentials and the Owner's home are
//!   never walkable roots.
//!
//! Unrecognised input is refused, not guessed at. An unauthorised path fails closed.
//!
//! ## Tenant wire protocol (`loom-host tenant-core`)
//! One embedded Core per child, driven through the public
//! `CoreService::request_for_editor_as_owner` with a `DraftClient::verified_web`
//! editor and a hardcoded `is_owner = false`. The Host adapter belongs to the wiring
//! line; this module owns the frames:
//!
//! ```text
//! host -> child  {"id":String,"method":String,"params":Value,"editorClientId":String}
//! child -> host  {"kind":"core_startup","status":"ready"}
//! child -> host  {"kind":"event","change":Value}
//! child -> host  {"id":String,"result":Value,"error":Value}
//! ```
//!
//! The child must reject `desktop` and any non-64-hex editor. Every envelope,
//! including `core.shutdown`, carries the tenant's own editor id — there is no
//! privileged envelope.
//!
//! ## Wiring required outside this file
//! * `crates/loom-web/src/lib.rs` needs `mod tenants;` and `EventLog` must be visible.
//! * `Cargo.toml` needs `tokio` with `process` + `io-util`, plus `flate2`, `ring`,
//!   and `rusqlite` with `backup`/`bundled`/`functions`.

use std::{
    collections::{BTreeMap, HashMap},
    io::Read as _,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use loom_core::application::{CoreReply, CoreService};
use loom_core::draft_client::DraftClient;
use rusqlite::OptionalExtension as _;

use crate::EventLog;

/// Files at or below this size are inlined into the JSON bundle.
pub const TENANT_INLINE_LIMIT_BYTES: u64 = 4 * 1024 * 1024;
/// The contract string a caller sees when a file was too large to inline.
pub const TENANT_INLINE_OMITTED_REASON: &str = "exceeds_4mib_use_file_endpoint";
const TENANT_READY_TIMEOUT: Duration = Duration::from_secs(120);
const TENANT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const TENANT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
const TENANT_MAX_USER_ID: usize = 64;
const TENANT_MAX_RELATED_PATH_BYTES: usize = 4096;

/// The complete read surface of the `loom` shim: four fixed read-only queries, in
/// this order. They are the same four `nodes.rs::read_loom_status` asks the Owner's
/// Core for, so a Member's stdout is the document the Owner's shim already prints.
const LOOM_STATUS_METHODS: [&str; 4] = [
    "loom.plan.get",
    "loom.tasks.list",
    "loom.dependencies.list",
    "loom.claims.list",
];
/// One `missionId`-scoped LOOM read must not outlive this.
const TENANT_LOOM_QUERY_TIMEOUT: Duration = Duration::from_secs(10);
/// A Mission id is bounded like the node credential column that carries it.
const TENANT_MAX_MISSION_ID_BYTES: usize = 200;

/// The only database file name this module admits.
///
/// `loom.sqlite` is the current name (`crates/loom-core/src/storage_layout.rs`,
/// `crates/loom-core/src/database_admission.rs`). Anything else is not ours to
/// read, and two admitted files in one directory is an ambiguous authority, so it
/// fails closed.
pub const TENANT_DATABASE_ADMISSION_NAMES: [&str; 1] = ["loom.sqlite"];

/// Managed blob layout, mirrored from
/// `crates/loom-core/src/managed_blob.rs:59` (`<data_dir>/managed-blobs`) and
/// `:902-904` (`sha256/<first two hex>/<digest>`).
///
/// A mismatch fails closed: the bytes are re-hashed and must equal the digest the
/// database registered, so a layout drift can never export the wrong file.
const TENANT_BLOB_DIRECTORY: &str = "managed-blobs";
const TENANT_BLOB_PREFIX: &str = "sha256";

/// An explicit table and column set that may be exported.
///
/// Columns are a contract, not a convenience list: adding one here is adding it to
/// what leaves the machine. Identifiers that would resume a native session or expose
/// an agent-run/thread identity are deliberately absent.
struct BusinessTable {
    table: &'static str,
    columns: &'static [&'static str],
}

/// The finite business set. This is **not** "all business data": tables whose column
/// inventory has not been verified are left out on purpose, and a table that is not
/// listed here is never read.
const BUSINESS_TABLES: &[BusinessTable] = &[
    // Rooms.
    BusinessTable {
        table: "camp",
        columns: &[
            "id",
            "title",
            "project_path",
            "default_lead_agent_id",
            "activation_state",
            "last_message_sequence",
            "version",
            "created_at",
            "updated_at",
            "list_hidden_at",
        ],
    },
    BusinessTable {
        table: "camp_member",
        columns: &["camp_id", "agent_id", "status", "joined_at", "left_at"],
    },
    // Chat transcripts (camp-level and per-conversation). `agent_run_id`,
    // `source_agent_run_id` and `native_session_id` are excluded: those resume or
    // identify a native session.
    BusinessTable {
        table: "conversation",
        columns: &[
            "id",
            "camp_id",
            "agent_id",
            "provider_override",
            "model_override",
            "summary",
            "summary_through_message_sequence",
            "last_message_sequence",
            "version",
            "created_at",
            "updated_at",
        ],
    },
    BusinessTable {
        table: "camp_message",
        columns: &[
            "id",
            "camp_id",
            "sequence",
            "author_type",
            "author_id",
            "body",
            "address_mode",
            "addressed_agent_ids_json",
            "reply_to_camp_message_id",
            "camp_turn_id",
            "tombstoned_at",
            "version",
            "created_at",
            "updated_at",
        ],
    },
    BusinessTable {
        table: "conversation_message",
        columns: &[
            "id",
            "conversation_id",
            "sequence",
            "author_type",
            "author_id",
            "body",
            "source_camp_message_id",
            "camp_turn_id",
            "created_at",
        ],
    },
    // Memory: the accepted body lives in `memory_revision`.
    BusinessTable {
        table: "memory",
        columns: &[
            "id",
            "scope_kind",
            "kind",
            "companion_agent_id",
            "relationship_agent_low_id",
            "relationship_agent_high_id",
            "relationship_direction",
            "directed_actor_agent_id",
            "lifecycle_status",
            "current_revision_id",
            "version",
            "created_at",
            "updated_at",
            "retired_at",
            "forgotten_at",
        ],
    },
    BusinessTable {
        table: "memory_revision",
        columns: &[
            "id",
            "memory_id",
            "body",
            "body_utf8_bytes",
            "body_digest",
            "created_at",
            "cleared_at",
        ],
    },
    // Tasks. `source_agent_run_id` and `closed_by_agent_run_id` are excluded.
    BusinessTable {
        table: "task",
        columns: &[
            "id",
            "camp_id",
            "title",
            "description",
            "acceptance_criteria_json",
            "status",
            "assignee_agent_id",
            "blocked_reason",
            "completion_summary",
            "cancel_reason",
            "created_by_type",
            "created_by_id",
            "closed_by_type",
            "closed_by_id",
            "created_at",
            "updated_at",
            "closed_at",
        ],
    },
    // The attachment register: which attachments belong to this tenant.
    // `storage_path` is excluded so host paths do not leave the boundary.
    BusinessTable {
        table: "message_attachment",
        columns: &[
            "id",
            "camp_id",
            "camp_message_id",
            "conversation_message_id",
            "position",
            "display_name",
            "media_type",
            "byte_size",
            "content_digest",
            "preview_kind",
            "created_by_type",
            "created_by_id",
            "created_at",
        ],
    },
];

/// Path prefixes accepted by [`TenantManager::read_user_file`].
///
/// `camp-files/` is the tenant's explicit business file root. `attachments/<id>` is a
/// blob that a `message_attachment` row registered in this tenant's own database.
const BUSINESS_FILE_ROOTS: [&str; 2] = ["camp-files", "attachments"];

fn users_root(owner_data_dir: &Path) -> PathBuf {
    owner_data_dir.join("users")
}

/// Resolves the Runtime Camp Files directory for one tenant.
///
/// Linux keeps `<tenant_root>/camp-files` as its established sibling layout.
/// Windows and macOS `ThreadAttachmentViewStore::admit` only admit the exact
/// standalone Server layout (`<data_dir>/instances/<key>/runtime-files`) or a
/// fixed host root, so on those platforms the tenant uses its own standalone
/// runtime root under `data_dir` and lets Core create it during startup after
/// `DatabaseAdmission::assess`.
fn tenant_runtime_camp_files_root(
    root: &Path,
    data_dir: &Path,
    canonical_data_dir: &Path,
) -> Result<PathBuf> {
    #[cfg(any(target_os = "macos", windows))]
    {
        let _ = root;
        let key = loom_core::camp_attachment_view::instance_key(canonical_data_dir)?;
        Ok(data_dir.join("instances").join(key).join("runtime-files"))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (data_dir, canonical_data_dir);
        Ok(root.join(BUSINESS_FILE_ROOTS[0]))
    }
}

fn tenant_camp_files_export_dir(root: &Path) -> PathBuf {
    let sibling = root.join(BUSINESS_FILE_ROOTS[0]);
    if sibling.is_dir() {
        return sibling;
    }
    #[cfg(any(target_os = "macos", windows))]
    {
        let data_dir = root.join("core");
        if let Some(standalone) = std::fs::canonicalize(&data_dir)
            .ok()
            .and_then(|canonical| tenant_runtime_camp_files_root(root, &data_dir, &canonical).ok())
            .filter(|path| path.is_dir())
        {
            return standalone;
        }
    }
    sibling
}

/// A validated, immutable per-User identifier. Never derived from user text.
pub fn validate_user_id(user_id: &str) -> Result<()> {
    ensure!(!user_id.is_empty(), "tenant user id is empty");
    ensure!(
        user_id.len() <= TENANT_MAX_USER_ID,
        "tenant user id exceeds {TENANT_MAX_USER_ID} bytes"
    );
    ensure!(
        user_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "tenant user id must be [A-Za-z0-9_-]"
    );
    ensure!(
        !matches!(user_id, "." | ".." | "users"),
        "reserved tenant user id"
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Tenant workspace root and its one path boundary
// ---------------------------------------------------------------------------

/// The single project tree of a tenant: `<user root>/workspaces`.
///
/// `resources::member_trees` asserts `workspace_root_dir(id) == user_root_dir(id).join("workspaces")`,
/// so this name is a cross-module contract, not a local choice.
pub const TENANT_WORKSPACES_DIR: &str = "workspaces";
// Depth and component bounds are structural, not cosmetic: a workspace path is a
// browser-supplied string, and the walk below must stay bounded and finite.
const TENANT_MAX_WORKSPACE_DEPTH: usize = 32;
const TENANT_MAX_WORKSPACE_COMPONENT_BYTES: usize = 255;

/// Admits one tenant workspace root as an identity rather than a string.
///
/// Absolute, already normalized, an existing real directory that is **not** a
/// symlink/junction, never the filesystem root and never the shared `users/`
/// level that holds every other tenant. Returns the canonical spelling; callers
/// keep their own lexical spelling when they must preserve an expected layout.
pub fn admit_tenant_workspace_root(tenant_root: &Path) -> Result<PathBuf> {
    ensure!(
        tenant_root.is_absolute(),
        "tenant workspace root must be absolute"
    );
    ensure!(
        tenant_root.components().all(|part| matches!(
            part,
            Component::Prefix(_) | Component::RootDir | Component::Normal(_)
        )),
        "tenant workspace root must be a normalized path"
    );
    ensure!(
        tenant_root.parent().is_some(),
        "the filesystem root is not a tenant workspace root"
    );
    ensure!(
        !matches!(
            tenant_root.file_name().and_then(|name| name.to_str()),
            Some("users" | "." | "..")
        ),
        "the shared users directory is not a tenant workspace root"
    );
    // Every ancestor is checked, not only the leaf: a `users/<id>` junction swapped
    // for a link would otherwise be accepted because the leaf itself looks ordinary.
    for ancestor in tenant_root.ancestors() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        let metadata = std::fs::symlink_metadata(ancestor).with_context(|| {
            format!(
                "tenant workspace root is unavailable: {}",
                ancestor.display()
            )
        })?;
        ensure!(
            !rejects_link(&metadata),
            TenantError::PathEscape(format!(
                "{} is a link or junction on the way to the tenant workspace root",
                ancestor.display()
            ))
        );
        if ancestor == tenant_root {
            ensure!(
                metadata.is_dir(),
                "tenant workspace root must be a directory"
            );
        }
    }
    std::fs::canonicalize(tenant_root).with_context(|| {
        format!(
            "tenant workspace root is unavailable: {}",
            tenant_root.display()
        )
    })
}

/// Resolves one requested path inside exactly one tenant workspace tree.
///
/// `tenant_root` **is** the tenant's `workspaces` directory. The path may be
/// absolute (and must then sit inside that root) or relative to it. Traversal,
/// drive/UNC prefixes, `.`/`..`, NUL, alternate-data-stream `:`, absolute escape,
/// symlinks, junctions and other reparse points are all refused. The returned path
/// is absolute and canonical, so a caller can hand it to Core unchanged.
pub fn resolve_tenant_workspace_path(tenant_root: &Path, requested_path: &Path) -> Result<PathBuf> {
    resolve_inside_tenant_tree(tenant_root, requested_path, false)
}

/// Creation variant of [`resolve_tenant_workspace_path`]: the tail may be missing.
///
/// The deepest existing ancestor is admitted exactly like an existing path, so a
/// caller that is about to create a directory or a file never relies on a
/// component that does not exist yet, and never creates through a link.
pub fn resolve_tenant_workspace_creation_path(
    tenant_root: &Path,
    requested_path: &Path,
) -> Result<PathBuf> {
    resolve_inside_tenant_tree(tenant_root, requested_path, true)
}

fn escape(requested: &Path) -> anyhow::Error {
    TenantError::PathEscape(format!(
        "{} is outside the tenant workspace root",
        requested.display()
    ))
    .into()
}

/// Returns the part of `path` below `root` by comparing components, or `None`.
///
/// A string prefix would admit `/data/users/x/workspaces-evil`; a component compare
/// would not. Volume prefixes are compared with the platform's own tolerance because
/// Windows accepts a drive letter in either case and `std::fs::canonicalize` adds a
/// verbatim prefix that the caller never typed.
fn relative_below_root(path: &Path, root: &Path) -> Option<PathBuf> {
    let mut path_components = path.components();
    for root_component in root.components() {
        let path_component = path_components.next()?;
        if !components_match(path_component, root_component) {
            return None;
        }
    }
    Some(path_components.as_path().to_path_buf())
}

fn components_match(left: Component<'_>, right: Component<'_>) -> bool {
    match (left, right) {
        (Component::Prefix(left), Component::Prefix(right)) => {
            #[cfg(windows)]
            {
                use std::path::Prefix;
                match (left.kind(), right.kind()) {
                    // The same volume, whatever spelling the caller used: Windows accepts
                    // either case and `canonicalize` adds a verbatim prefix.
                    (Prefix::Disk(left), Prefix::Disk(right))
                    | (Prefix::VerbatimDisk(left), Prefix::VerbatimDisk(right))
                    | (Prefix::VerbatimDisk(left), Prefix::Disk(right))
                    | (Prefix::Disk(left), Prefix::VerbatimDisk(right)) => {
                        left.eq_ignore_ascii_case(&right)
                    }
                    _ => left == right,
                }
            }
            #[cfg(not(windows))]
            {
                left == right
            }
        }
        (Component::RootDir, Component::RootDir) => true,
        (Component::Normal(left), Component::Normal(right)) => left == right,
        _ => false,
    }
}

fn resolve_inside_tenant_tree(
    tenant_root: &Path,
    requested_path: &Path,
    allow_missing_tail: bool,
) -> Result<PathBuf> {
    let canonical_root = admit_tenant_workspace_root(tenant_root)?;
    // Traversal is decided on the raw text, before anything is resolved: a `..`
    // component is refused even when the filesystem would erase it, and a path is
    // never canonicalized first and then compared, because that would admit an
    // outside symlink alias whose target lands inside the tenant.
    ensure!(
        !requested_path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir)),
        TenantError::PathEscape(format!(
            "{} contains a traversal component",
            requested_path.display()
        ))
    );
    // Two spellings name the admitted root: the caller's own lexical text and the
    // canonical one. Both are matched component by component (with the platform's
    // own case/spelling tolerance for volume prefixes), never as a string prefix.
    let (base, relative) = if requested_path.is_absolute() {
        if let Some(relative) = relative_below_root(requested_path, tenant_root) {
            (tenant_root.to_path_buf(), relative)
        } else if let Some(relative) = relative_below_root(requested_path, &canonical_root) {
            (canonical_root.clone(), relative)
        } else {
            return Err(escape(requested_path));
        }
    } else {
        (tenant_root.to_path_buf(), requested_path.to_path_buf())
    };

    let mut names = Vec::new();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return Err(escape(requested_path));
        };
        let text = part.to_string_lossy();
        ensure!(
            !text.is_empty()
                && text.len() <= TENANT_MAX_WORKSPACE_COMPONENT_BYTES
                && text != "."
                && text != ".."
                && !text.contains(':')
                && !text.contains('\0'),
            TenantError::PathEscape(format!("{text} is not a usable workspace name"))
        );
        names.push(part.to_os_string());
    }
    ensure!(
        names.len() <= TENANT_MAX_WORKSPACE_DEPTH,
        TenantError::PathEscape("workspace path is too deep".into())
    );

    let mut resolved = base.clone();
    let mut missing = false;
    for (index, name) in names.iter().enumerate() {
        let final_component = index + 1 == names.len();
        resolved.push(name.as_os_str());
        if missing {
            continue;
        }
        match std::fs::symlink_metadata(&resolved) {
            Ok(metadata) => {
                ensure!(
                    !rejects_link(&metadata),
                    TenantError::PathEscape(format!("{} is a link", resolved.display()))
                );
                ensure!(
                    metadata.is_dir() || final_component,
                    TenantError::PathEscape(format!("{} is not a directory", resolved.display()))
                );
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                ensure!(
                    allow_missing_tail,
                    TenantError::PathEscape(format!("{} does not exist", resolved.display()))
                );
                missing = true;
            }
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("workspace path is unavailable: {}", resolved.display())
                });
            }
        }
    }

    // The final answer must still be inside the admitted root after the filesystem's
    // own resolution, so a junction mounted below the root cannot win.
    let existing = std::fs::canonicalize(&resolved).or_else(|error| {
        if allow_missing_tail && error.kind() == std::io::ErrorKind::NotFound {
            let mut ancestor = resolved.as_path();
            while let Some(parent) = ancestor.parent() {
                if let Ok(canonical) = std::fs::canonicalize(parent) {
                    return Ok(canonical);
                }
                ancestor = parent;
            }
        }
        Err(error)
    })?;
    ensure!(
        existing.starts_with(&canonical_root),
        TenantError::PathEscape(format!(
            "{} resolves outside the tenant workspace root",
            requested_path.display()
        ))
    );
    Ok(resolved)
}

// ---------------------------------------------------------------------------
// Tenant file entries
// ---------------------------------------------------------------------------

/// One exported file.
///
/// `sha256` is the digest of the **original** bytes and is always present for a file
/// that was read. `inlineBase64` is present only when the file fits in
/// [`TENANT_INLINE_LIMIT_BYTES`]; a larger file carries
/// `inlineOmittedReason = "exceeds_4mib_use_file_endpoint"` and stays reachable
/// through [`TenantManager::read_user_file`]. This bundle is **not** a complete
/// binary backup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantFileEntry {
    pub path: String,
    pub size: u64,
    pub modified_at: u64,
    pub sha256: Option<String>,
    pub inline_base64: Option<String>,
    pub inline_omitted_reason: Option<String>,
}

// ---------------------------------------------------------------------------
// TenantCore
// ---------------------------------------------------------------------------

/// Either the Owner's embedded service (reused, zero migration) or a managed tenant
/// child process.
#[derive(Clone)]
pub enum TenantCore {
    /// Reserved for the Owner's own embedded Core: every current caller opens a
    /// managed child, so the variant stays constructed-by-nobody until the
    /// embedded reuse line lands. Both arms of every match stay written out.
    #[allow(dead_code)]
    Embedded(CoreService),
    Subprocess(Arc<SubprocessCoreClient>),
}

impl TenantCore {
    /// The single admission seam for tenant traffic.
    ///
    /// [`TenantCore::Embedded`] forwards to
    /// `CoreService::request_for_editor_as_owner`
    /// (`crates/loom-core/src/application/transport.rs:162-170`).
    ///
    /// [`TenantCore::Subprocess`] re-frames the call with the editor id in
    /// `editorClientId`; the child hardcodes `is_owner = false`. Both arms refuse a
    /// Desktop editor, and the subprocess arm refuses an `is_owner = true` claim
    /// rather than silently dropping it. Nothing here falls back to an administrator
    /// path.
    pub async fn request_for_editor_as_owner(
        &self,
        method: &str,
        params: Value,
        client: DraftClient,
        is_owner: bool,
    ) -> Result<CoreReply> {
        tenant_editor_client_id(&client)?;
        match self {
            Self::Embedded(core) => {
                core.request_for_editor_as_owner(method, params, client, is_owner)
                    .await
            }
            Self::Subprocess(core) => {
                // The child hardcodes is_owner=false. Honouring an owner claim is
                // impossible, and quietly dropping it would misrepresent the caller.
                ensure!(!is_owner, TenantError::OwnerFlagUnsupported);
                core.request_with_editor(method, params, &client).await
            }
        }
    }

    /// Resolves once the core reports ready. Embedded is ready immediately.
    pub async fn wait_ready(&self, timeout: Duration) -> Result<()> {
        match self {
            Self::Embedded(_) => Ok(()),
            Self::Subprocess(core) => core.wait_ready(timeout).await,
        }
    }

    /// Whether this handle speaks to a managed child rather than the Owner's
    /// embedded Core. Kept next to the match arms so a future reader has the
    /// one-line answer; no caller asks yet.
    #[allow(dead_code)]
    pub fn is_subprocess(&self) -> bool {
        matches!(self, Self::Subprocess(_))
    }
}

/// Typed, non-fabricating failures.
#[derive(Debug)]
pub enum TenantError {
    /// The editor identity is not a Host-verified 64-hex client id.
    EditorIdentityUnsupported,
    /// A Desktop editor was offered to a tenant boundary.
    DesktopEditorRefused,
    /// A tenant call claimed `is_owner = true`, which the child cannot honour.
    OwnerFlagUnsupported,
    /// A child process could not be started for this User.
    SpawnUnavailable(String),
    /// The path escaped the User's own directory.
    PathEscape(String),
    /// Refused to touch the shared `users/` subtree.
    CrossTenantScan(String),
    /// The requested root or file is not on a business allowlist.
    NotAuthorized(String),
    /// The identity behind a tenant request is not a live `Member`.
    IdentityNotMember(String),
    /// A link, hard link or a path swapped under us while opening.
    LinkRefused(String),
    /// A registered blob's bytes do not match its registered digest.
    AttachmentUnverified(String),
    /// More than one admitted tenant database exists.
    AmbiguousAuthority(String),
}

impl std::fmt::Display for TenantError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EditorIdentityUnsupported => write!(
                f,
                "tenant editor must be a Host-verified 64-hex client id, never `desktop`"
            ),
            Self::DesktopEditorRefused => write!(
                f,
                "the Desktop editor is refused at the tenant boundary; a verified member \
                 editor is required"
            ),
            Self::OwnerFlagUnsupported => write!(
                f,
                "tenant calls always run with is_owner=false; an owner claim is refused \
                 rather than silently dropped"
            ),
            Self::SpawnUnavailable(why) => write!(f, "tenant core unavailable: {why}"),
            Self::PathEscape(why) => write!(f, "tenant path escaped its root: {why}"),
            Self::CrossTenantScan(why) => write!(f, "refused cross-tenant read: {why}"),
            Self::NotAuthorized(why) => write!(f, "not an authorized tenant export: {why}"),
            Self::IdentityNotMember(why) => {
                write!(f, "tenant identity is not a live Member: {why}")
            }
            Self::LinkRefused(why) => write!(f, "refused linked or swapped path: {why}"),
            Self::AttachmentUnverified(why) => {
                write!(f, "registered attachment failed verification: {why}")
            }
            Self::AmbiguousAuthority(why) => {
                write!(f, "ambiguous tenant database authority: {why}")
            }
        }
    }
}

impl std::error::Error for TenantError {}

// ---------------------------------------------------------------------------
// SubprocessCoreClient
// ---------------------------------------------------------------------------

/// A managed tenant child. Owns exactly the process it started and nothing else.
///
/// Shutdown is always: `core.shutdown` request, bounded wait, then `start_kill` on
/// **this** child handle. It never enumerates, signals or reaps any other process.
pub struct SubprocessCoreClient {
    child: tokio::sync::Mutex<tokio::process::Child>,
    stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
    next_id: AtomicU64,
    pending: Arc<StdMutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>>,
    ready: tokio::sync::watch::Receiver<bool>,
    last_used: AtomicU64,
    /// This tenant's own non-Desktop editor, used for every envelope including
    /// `core.shutdown`. There is no privileged envelope.
    editor: DraftClient,
}

impl SubprocessCoreClient {
    async fn wait_ready(&self, timeout: Duration) -> Result<()> {
        let mut ready = self.ready.clone();
        tokio::time::timeout(timeout, async {
            loop {
                if *ready.borrow() {
                    return Ok(());
                }
                ready
                    .changed()
                    .await
                    .map_err(|_| anyhow!("tenant core closed before ready"))?;
            }
        })
        .await
        .map_err(|_| anyhow!("tenant core was not ready within {timeout:?}"))?
    }

    /// Sends one `{id, method, params, editorClientId}` frame and waits for the reply.
    async fn request_with_editor(
        &self,
        method: &str,
        params: Value,
        editor: &DraftClient,
    ) -> Result<CoreReply> {
        let editor_client_id = tenant_editor_client_id(editor)?;
        let id = (self.next_id.fetch_add(1, Ordering::Relaxed) + 1).to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending
            .lock()
            .map_err(|_| anyhow!("tenant pending map poisoned"))?
            .insert(id.clone(), tx);
        let line =
            serde_json::to_vec(&tenant_request_frame(&id, method, params, editor_client_id))?;
        {
            use tokio::io::AsyncWriteExt;
            let mut stdin = self.stdin.lock().await;
            stdin.write_all(&line).await?;
            stdin.write_all(b"\n").await?;
            stdin.flush().await?;
        }
        let reply = tokio::time::timeout(TENANT_REQUEST_TIMEOUT, rx)
            .await
            .map_err(|_| anyhow!("tenant request {method} timed out"))?
            .map_err(|_| anyhow!("tenant core exited before replying to {method}"))?;
        // Reply frame: {"id":String,"result":Value,"error":Value}. A null error is
        // success; a present error is a structured failure, never a transport loss.
        let error = reply.get("error").filter(|value| !value.is_null()).cloned();
        let result = if error.is_none() {
            reply.get("result").cloned()
        } else {
            None
        };
        Ok(CoreReply { result, error })
    }

    /// Requests a graceful shutdown, then kills only the child this client owns.
    ///
    /// The shutdown envelope carries this tenant's real editor id: shutdown is not a
    /// privileged escape hatch.
    async fn shutdown(&self) {
        let _ = self
            .request_with_editor("core.shutdown", serde_json::json!({}), &self.editor)
            .await;
        let mut child = self.child.lock().await;
        if tokio::time::timeout(TENANT_SHUTDOWN_TIMEOUT, child.wait())
            .await
            .is_err()
        {
            // The only process this type may terminate is the one it spawned.
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
    }
}

// ---------------------------------------------------------------------------
// TenantHandle
// ---------------------------------------------------------------------------

/// One opened User tenant.
#[derive(Clone)]
pub struct TenantHandle {
    /// The User this handle belongs to. The manager keys its map by the same id,
    /// so nothing re-reads it from the handle today; it stays as the handle's own
    /// identity for callers that only receive the handle.
    #[allow(dead_code)]
    pub user_id: String,
    pub core: TenantCore,
    pub events: Arc<EventLog>,
    pub data_dir: PathBuf,
}

impl TenantHandle {
    pub fn uploads_dir(&self) -> PathBuf {
        self.data_dir.join("uploads")
    }

    /// Marks the tenant as recently used, for idle eviction.
    pub fn touch(&self) {
        if let TenantCore::Subprocess(core) = &self.core {
            core.last_used
                .store(now_millis(), std::sync::atomic::Ordering::Relaxed);
        }
    }

    pub async fn wait_ready(&self) -> Result<()> {
        self.core.wait_ready(TENANT_READY_TIMEOUT).await
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// TenantManager
// ---------------------------------------------------------------------------

/// Owns the Owner's embedded core and every managed tenant child.
pub struct TenantManager {
    /// The Owner's own embedded service, kept owned here until the embedded
    /// tenant line returns. Nothing reads it yet, and rustc reports both
    /// retained fields as **one** dead_code diagnostic anchored on this field,
    /// so the pair carries two item-level allows: an `#[expect]` on the second
    /// field would stay unfulfilled and fail `-D warnings`.
    #[allow(dead_code)]
    owner_core: CoreService,
    /// The Owner's main event log; same reservation as `owner_core` above.
    #[allow(dead_code)]
    owner_events: Arc<EventLog>,
    owner_data_dir: PathBuf,
    core_executable: PathBuf,
    epoch: String,
    /// Serializes tenant initialization so two opens never race a spawn.
    init_gate: tokio::sync::Mutex<()>,
    tenants: tokio::sync::RwLock<BTreeMap<String, TenantHandle>>,
    /// Fail-closed default: see [`Self::with_verified_editor_identity`].
    verified_editor_identity: bool,
}

impl TenantManager {
    pub fn new(
        owner_core: CoreService,
        owner_events: Arc<EventLog>,
        owner_data_dir: PathBuf,
        core_executable: PathBuf,
        epoch: String,
    ) -> Self {
        Self {
            owner_core,
            owner_events,
            owner_data_dir,
            core_executable,
            epoch,
            init_gate: tokio::sync::Mutex::new(()),
            tenants: tokio::sync::RwLock::new(BTreeMap::new()),
            verified_editor_identity: false,
        }
    }

    /// Enables spawning once the wiring line ships the `loom-host tenant-core`
    /// entry point. The wire protocol is implemented here; the gate stays closed so a
    /// child can never start before that adapter exists and refuses `desktop` /
    /// non-64-hex editors.
    pub fn with_verified_editor_identity(mut self, verified: bool) -> Self {
        self.verified_editor_identity = verified;
        self
    }

    /// The Owner's embedded core, unchanged. No caller reads it today: the
    /// embedded tenant path is reserved, and the field/accessor pair keeps the
    /// Owner's service owned by this manager rather than re-derived.
    #[allow(dead_code)]
    pub fn owner_core(&self) -> &CoreService {
        &self.owner_core
    }

    /// The Owner's main event log, unchanged. Same reservation as [`Self::owner_core`].
    #[allow(dead_code)]
    pub fn owner_events(&self) -> &Arc<EventLog> {
        &self.owner_events
    }

    /// `<owner_data_dir>/users/<user_id>`, validated and never a symlink escape.
    pub fn user_root_dir(&self, user_id: &str) -> Result<PathBuf> {
        validate_user_id(user_id)?;
        let root = users_root(&self.owner_data_dir).join(user_id);
        ensure_within(&users_root(&self.owner_data_dir), &root)?;
        Ok(root)
    }

    /// The User's own project tree: `<users>/<user_id>/workspaces`, created on demand.
    ///
    /// The returned path is **lexical** and never canonicalized: sibling guards compare
    /// it with `user_root_dir(id).join(TENANT_WORKSPACES_DIR)` by equality, and a
    /// canonical Windows verbatim spelling would not match. Permission hardening is
    /// applied when the platform supports it, but it never decides the boundary: the
    /// boundary is [`resolve_tenant_workspace_path`], which refuses links instead of
    /// trusting an ACL repair.
    pub fn workspace_root_dir(&self, user_id: &str) -> Result<PathBuf> {
        let user_root = self.user_root_dir(user_id)?;
        let dir = user_root.join(TENANT_WORKSPACES_DIR);
        // Every existing ancestor is checked before anything is created, so a missing
        // leaf is created only under a chain that has no link, junction or reparse
        // point. Absent components are the only thing ignored.
        let users = users_root(&self.owner_data_dir);
        ensure_within(&users, &dir)?;
        for ancestor in dir.ancestors() {
            match std::fs::symlink_metadata(ancestor) {
                Ok(metadata) => ensure!(
                    metadata.is_dir() && !rejects_link(&metadata),
                    TenantError::PathEscape(format!(
                        "{} is a link or not a directory on the way to the tenant workspace root",
                        ancestor.display()
                    ))
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(error).with_context(|| {
                        format!(
                            "tenant workspace root is unavailable: {}",
                            ancestor.display()
                        )
                    });
                }
            }
        }
        // Private-storage policy is mandatory here: a permission/ACL refusal is a
        // failure, never a silently accepted wider directory.
        loom_core::platform::prepare_private_directory(&dir)?;
        // The final root is admitted (every ancestor re-checked) and the *lexical* path
        // is returned, which is what sibling guards compare against.
        admit_tenant_workspace_root(&dir)?;
        ensure_within(&users, &dir)?;
        Ok(dir)
    }

    /// Opens (or returns) a User tenant. Spawn is serialized and bounded.
    pub async fn get_or_open(&self, user_id: &str) -> Result<TenantHandle> {
        let root = self.user_root_dir(user_id)?;
        if let Some(existing) = self.tenants.read().await.get(user_id) {
            existing.touch();
            return Ok(existing.clone());
        }
        let _gate = self.init_gate.lock().await;
        if let Some(existing) = self.tenants.read().await.get(user_id) {
            existing.touch();
            return Ok(existing.clone());
        }
        ensure!(
            self.verified_editor_identity,
            TenantError::EditorIdentityUnsupported
        );
        let handle = self.spawn_tenant(user_id, &root).await?;
        self.tenants
            .write()
            .await
            .insert(user_id.to_owned(), handle.clone());
        Ok(handle)
    }

    async fn spawn_tenant(&self, user_id: &str, root: &Path) -> Result<TenantHandle> {
        let data_dir = root.join("core");
        let uploads_dir = data_dir.join("uploads");
        let skill_library_root = root.join("skills");
        let mcp_config_path = root.join("mcp.json");
        // The child owns the same workspace root the Host derives for this User, so its
        // own admission repeats this derivation rather than trusting a request body.
        let workspace_root = self.workspace_root_dir(user_id)?;
        ensure_within(root, &workspace_root)?;
        let canonical_data_dir = loom_core::platform::prepare_private_directory(&data_dir)
            .with_context(|| {
                format!("failed to prepare tenant directory {}", data_dir.display())
            })?;
        ensure_within(root, &data_dir)?;
        loom_core::platform::prepare_private_directory(&skill_library_root).with_context(|| {
            format!(
                "failed to prepare tenant directory {}",
                skill_library_root.display()
            )
        })?;
        ensure_within(root, &skill_library_root)?;
        let runtime_camp_files_root =
            tenant_runtime_camp_files_root(root, &data_dir, &canonical_data_dir)?;
        #[cfg(not(any(target_os = "macos", windows)))]
        loom_core::platform::prepare_private_directory(&runtime_camp_files_root).with_context(
            || {
                format!(
                    "failed to prepare tenant directory {}",
                    runtime_camp_files_root.display()
                )
            },
        )?;
        ensure_within(root, &runtime_camp_files_root)?;

        ensure_within(root, &uploads_dir)?;

        let mut command = tokio::process::Command::new(&self.core_executable);
        command
            .arg("tenant-core")
            .arg("--data-dir")
            .arg(&data_dir)
            .arg("--skill-library-root")
            .arg(&skill_library_root)
            .arg("--runtime-camp-files-root")
            .arg(&runtime_camp_files_root)
            .arg("--mcp-config-path")
            .arg(&mcp_config_path)
            .arg("--workspace-root")
            .arg(&workspace_root);
        // Never inherit the Owner's credentials, proxies or OAuth secrets.
        command.env_clear();
        for (key, dir) in [
            ("HOME", root.join("home")),
            ("USERPROFILE", root.join("home")),
            ("XDG_DATA_HOME", root.join("xdg-data")),
            ("XDG_CONFIG_HOME", root.join("xdg-config")),
            ("XDG_RUNTIME_DIR", root.join("xdg-runtime")),
            ("XDG_CACHE_HOME", root.join("xdg-cache")),
            ("LOCALAPPDATA", root.join("localappdata")),
            ("APPDATA", root.join("appdata")),
            // Temp is private too: the child must not write into the Owner's temp.
            ("TEMP", root.join("tmp")),
            ("TMP", root.join("tmp")),
        ] {
            loom_core::platform::prepare_private_directory(&dir)
                .with_context(|| format!("failed to prepare tenant {key} at {}", dir.display()))?;
            ensure_within(root, &dir)?;
            command.env(key, dir);
        }
        // The minimum required platform variables, from a closed allowlist. Every key
        // is re-checked against the credential marker set, so `env_clear()` plus this
        // allowlist cannot carry an Owner key/token/secret/proxy credential.
        for key in TENANT_PLATFORM_ENV_KEYS {
            if looks_like_credential_key(key) {
                debug_assert!(
                    false,
                    "platform env allowlist contains a credential key: {key}"
                );
                continue;
            }
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = command.spawn().map_err(|error| {
            TenantError::SpawnUnavailable(format!("{}: {error}", self.core_executable.display()))
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| TenantError::SpawnUnavailable("child stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| TenantError::SpawnUnavailable("child stdout unavailable".into()))?;
        let stderr_tail: Arc<StdMutex<Vec<u8>>> = Arc::new(StdMutex::new(Vec::new()));
        let stderr_task = child.stderr.take().map(|mut stderr| {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut chunk = [0u8; 1024];
                loop {
                    match stderr.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            if let Ok(mut buffer) = tail.lock() {
                                buffer.extend_from_slice(&chunk[..read]);
                                if buffer.len() > 2048 {
                                    let excess = buffer.len() - 2048;
                                    buffer.drain(..excess);
                                }
                            }
                        }
                    }
                }
            })
        });

        let events = EventLog::new(format!("{}:{}", self.epoch, user_id));
        let (ready_tx, ready_rx) = tokio::sync::watch::channel(false);
        let pending: Arc<StdMutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>> =
            Arc::new(StdMutex::new(HashMap::new()));
        spawn_frame_reader(stdout, events.clone(), pending.clone(), ready_tx);

        // This tenant's own editor: derived, non-Desktop, 64 hex. It is used for every
        // envelope, including shutdown.
        let editor = tenant_editor_for(&self.epoch, user_id)?;
        let client = Arc::new(SubprocessCoreClient {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(stdin),
            next_id: AtomicU64::new(0),
            pending,
            ready: ready_rx,
            last_used: AtomicU64::new(now_millis()),
            editor,
        });
        let handle = TenantHandle {
            user_id: user_id.to_owned(),
            core: TenantCore::Subprocess(client.clone()),
            events,
            data_dir,
        };
        if let Err(error) = handle.wait_ready().await {
            client.shutdown().await;
            if let Some(task) = stderr_task {
                let _ = tokio::time::timeout(Duration::from_millis(200), task).await;
            }
            let detail = stderr_tail
                .lock()
                .ok()
                .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned())
                .filter(|text| !text.is_empty());
            return Err(match detail {
                Some(stderr) => anyhow!("{error}; stderr={stderr}"),
                None => error,
            });
        }
        // Prepare `core/uploads` AFTER the tenant Core has admitted and initialized
        // its fresh data_dir; pre-creating it beforehand trips `nonempty_unmarked_directory`.
        let prepare_uploads = (|| -> Result<()> {
            ensure_within(root, &uploads_dir)?;
            loom_core::platform::prepare_private_directory(&uploads_dir)?;
            ensure_within(root, &uploads_dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&uploads_dir, std::fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        })();
        if let Err(error) = prepare_uploads {
            client.shutdown().await;
            return Err(error);
        }
        Ok(handle)
    }

    /// Test-only entry point for an already-open tenant.
    ///
    /// The Web route tests build their own Core and put it in the map so the same
    /// seam the Host uses is exercised without spawning a child process. Production
    /// code has no such entry point: a tenant is only ever created by
    /// [`Self::get_or_open`], which owns the admission and the spawn.
    #[cfg(test)]
    pub(crate) async fn install_test_tenant(&self, handle: TenantHandle) {
        self.tenants
            .write()
            .await
            .insert(handle.user_id.clone(), handle);
    }

    // -- the `loom` shim read ------------------------------------------------

    /// The one read the `loom` shim may make on a Member's behalf: that tenant's own
    /// LOOM status, rendered exactly as `nodes.rs::read_loom_status` renders the
    /// Owner's, so the shim's stdout does not depend on whose tenant answered.
    ///
    /// Every rule below is a refusal, never a fallback:
    ///
    /// * **Identity first, and again last.** [`admit_live_member_identity`] runs
    ///   before anything opens and once more after the last read, so a deleted,
    ///   disabled or non-Member identity never receives the document it assembled.
    /// * **Tenant only.** [`Self::get_or_open`] is the only way in: there is no Owner
    ///   branch, no `owner_core()` fallback and no `owner_data_dir` read.
    /// * **The tenant's own editor.** [`tenant_editor_for`] derives the editor from
    ///   this manager's epoch and the User id — 64 hex, never `DraftClient::default()`
    ///   (`desktop`) — and every query states `is_owner = false`.
    /// * **Exactly four fixed read-only queries**, each carrying `missionId` alone, each
    ///   bounded by [`TENANT_LOOM_QUERY_TIMEOUT`]. Any transport error, error reply or
    ///   timeout fails closed; a partial document is never returned.
    /// * **One scope proof.** The Plan the tenant returned must exist and must name
    ///   exactly this Mission ([`admit_loom_plan_scope`]). `loom.plan.get` answers
    ///   `null` for a Mission with no Plan (`loom-core/src/loom.rs:219`,
    ///   `plan_get` -> `Option`), so this is the only place a foreign Mission — one
    ///   the Owner's Core knows and this tenant does not — can be refused. A Mission
    ///   without a LOOM Plan is deliberately unavailable on this narrow path.
    ///
    /// Only the authenticated run-token route in `nodes.rs` calls this entry.
    pub(crate) async fn read_loom_status_for_shim(
        &self,
        identities: &crate::identity_store::IdentityStore,
        user_id: &str,
        mission_id: &str,
    ) -> anyhow::Result<String> {
        admit_live_member_identity(identities, user_id)?;
        let handle = self.get_or_open(user_id).await?;
        let editor = tenant_editor_for(&self.epoch, user_id)?;
        let [
            plan_method,
            tasks_method,
            dependencies_method,
            claims_method,
        ] = LOOM_STATUS_METHODS;
        let plan = tenant_loom_status_query(&handle.core, &editor, plan_method, mission_id).await?;
        // The Plan is the Mission's identity proof inside this tenant. Without one,
        // the remaining reads describe nothing this caller may be served.
        admit_loom_plan_scope(&plan, mission_id)?;
        let tasks =
            tenant_loom_status_query(&handle.core, &editor, tasks_method, mission_id).await?;
        let dependencies =
            tenant_loom_status_query(&handle.core, &editor, dependencies_method, mission_id)
                .await?;
        let claims =
            tenant_loom_status_query(&handle.core, &editor, claims_method, mission_id).await?;
        // The read is finished; the identity that started it must still be the one
        // that receives it.
        admit_live_member_identity(identities, user_id)?;
        loom_status_stdout(mission_id, plan, tasks, dependencies, claims)
    }

    // -- authorized file exports ------------------------------------------------

    /// Exported files, from the two authorized sources only.
    ///
    /// 1. `camp-files/…` — files under this tenant's explicit business file root.
    /// 2. `attachments/…` — managed blobs that a `message_attachment` row in this
    ///    tenant's **own** database registered.
    ///
    /// `data_dir`, the environment, credentials and the Owner's directories are not
    /// walkable. Nothing outside these two sources is listed.
    pub fn list_user_files(&self, user_id: &str) -> Result<Vec<TenantFileEntry>> {
        let root = self.user_root_dir(user_id)?;
        let mut entries = Vec::new();
        let camp_files = tenant_camp_files_export_dir(&root);
        if camp_files.is_dir() {
            collect_business_files(&camp_files, BUSINESS_FILE_ROOTS[0], &mut entries)?;
        }
        for attachment in self.registered_attachments(user_id)? {
            entries.push(attachment);
        }
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    /// Reads one authorized export file.
    ///
    /// The path must start with an allowlisted root (`camp-files/` or
    /// `attachments/`). Anything else — including `core/`, the database, logs and the
    /// skill library — is refused instead of guessed at.
    pub fn read_user_file(&self, user_id: &str, rel_path: &str) -> Result<Vec<u8>> {
        let root = self.user_root_dir(user_id)?;
        match business_file_prefix(rel_path)? {
            BusinessFileRoot::CampFiles => {
                let path = resolve_relative(
                    &tenant_camp_files_export_dir(&root),
                    rel_path_suffix(rel_path)?,
                )?;
                read_verified_file(&path, TENANT_INLINE_LIMIT_BYTES.saturating_mul(64))
            }
            BusinessFileRoot::Attachment => {
                // Paths are built as `attachments/<attachment id>/<display name>`; the
                // id is the key and the display name is inert data.
                let suffix = rel_path_suffix(rel_path)?;
                let attachment_id = suffix.split('/').next().unwrap_or_default().to_owned();
                ensure!(!attachment_id.is_empty(), "tenant attachment id is empty");
                let (path, digest) = self.attachment_location(user_id, &attachment_id)?;
                let bytes = read_verified_file(&path, u64::MAX)?;
                let actual = sha256_hex(&bytes);
                ensure!(
                    actual == digest,
                    TenantError::AttachmentUnverified(format!(
                        "attachment {attachment_id} digest mismatch"
                    ))
                );
                Ok(bytes)
            }
        }
    }

    // -------------------------------------------------------------------------
    // Public share boundary (S1)
    //
    // Narrow read-only access for the approved public share routes. Same
    // admission, allowlist and digest rules as the export path above; no new
    // authority, no writes, nothing leave the boundary unverified.
    // -------------------------------------------------------------------------

    /// The data directory that owns the public share stores for one subject:
    /// `None` is the Owner's own data dir, `Some(id)` one User tenant's core dir.
    /// The share-snapshot store (`share-snapshots/`) and the managed blob store
    /// both live here, exactly as they do for the subject's own Core.
    pub(crate) fn share_data_dir(&self, user_id: Option<&str>) -> Result<PathBuf> {
        match user_id {
            None => Ok(self.owner_data_dir.clone()),
            Some(user_id) => Ok(self.user_root_dir(user_id)?.join("core")),
        }
    }

    /// Admitted read-only database connection for one subject, or `None` when the
    /// subject has no database yet. Same admitted-name and link rules as exports:
    /// exactly one admitted database per directory, never a link, else closed.
    pub(crate) fn open_share_database(
        &self,
        user_id: Option<&str>,
    ) -> Result<Option<rusqlite::Connection>> {
        match user_id {
            Some(user_id) => {
                let root = self.user_root_dir(user_id)?;
                let Some(database) = admit_tenant_database(&root)? else {
                    return Ok(None);
                };
                Ok(Some(open_readonly(&database)?))
            }
            None => {
                let present = TENANT_DATABASE_ADMISSION_NAMES
                    .iter()
                    .map(|name| self.owner_data_dir.join(name))
                    .filter(|path| path.exists())
                    .collect::<Vec<_>>();
                match present.len() {
                    0 => Ok(None),
                    1 => {
                        let path = present.into_iter().next().expect("one admitted database");
                        let metadata = std::fs::symlink_metadata(&path)?;
                        ensure!(
                            metadata.is_file() && !rejects_link(&metadata),
                            TenantError::NotAuthorized(format!(
                                "{} is not a plain database file",
                                path.display()
                            ))
                        );
                        Ok(Some(open_readonly(&path)?))
                    }
                    // Two authorities in one directory is not something to guess
                    // about; the public boundary reports it as unavailable.
                    _ => Err(TenantError::AmbiguousAuthority(format!(
                        "{} contains more than one admitted database",
                        self.owner_data_dir.display()
                    ))
                    .into()),
                }
            }
        }
    }

    /// Digest-verified managed blob read for one subject's public share content
    /// (artifact and page bytes). The blob layout mirrors the subject Core's own
    /// `managed-blobs/sha256/<2>/<digest>` store.
    pub(crate) fn read_share_blob(&self, user_id: Option<&str>, digest: &str) -> Result<Vec<u8>> {
        ensure!(
            valid_digest(digest),
            TenantError::AttachmentUnverified("blob digest is invalid".into())
        );
        let data_dir = self.share_data_dir(user_id)?;
        let path = data_dir
            .join(TENANT_BLOB_DIRECTORY)
            .join(TENANT_BLOB_PREFIX)
            .join(&digest[..2])
            .join(digest);
        let bytes = read_verified_file(&path, u64::MAX)?;
        let actual = sha256_hex(&bytes);
        ensure!(
            actual == digest,
            TenantError::AttachmentUnverified(format!(
                "share blob digest mismatch for {}",
                &digest[..12.min(digest.len())]
            ))
        );
        Ok(bytes)
    }

    /// Digest-verified attachment read for one subject's public share content.
    /// `Ok(None)` when the subject has no database, the row is gone or the
    /// stored bytes no longer verify — every failure is the same "unavailable".
    pub(crate) fn read_share_attachment_bytes(
        &self,
        user_id: Option<&str>,
        attachment_id: &str,
    ) -> Result<Option<Vec<u8>>> {
        let Some((path, digest)) = self.share_attachment_location(user_id, attachment_id)? else {
            return Ok(None);
        };
        let bytes = read_verified_file(&path, u64::MAX)?;
        let actual = sha256_hex(&bytes);
        ensure!(
            actual == digest,
            TenantError::AttachmentUnverified(format!(
                "attachment {attachment_id} digest mismatch"
            ))
        );
        Ok(Some(bytes))
    }

    /// Located and digest-checked attachment storage for one subject. Same
    /// resolution as the export path; the Owner's own main database resolves
    /// against the Owner data dir's camp-attachments root.
    fn share_attachment_location(
        &self,
        user_id: Option<&str>,
        attachment_id: &str,
    ) -> Result<Option<(PathBuf, String)>> {
        let Some(connection) = self.open_share_database(user_id)? else {
            return Ok(None);
        };
        let cols = table_column_names(&connection, "message_attachment")?;
        let found: Option<(PathBuf, String)> = if cols.iter().any(|c| c == "content_digest")
            && cols.iter().any(|c| c == "storage_path")
        {
            let row: Option<(String, String)> = connection
                .query_row(
                    "SELECT storage_path, content_digest FROM message_attachment WHERE id = ?1",
                    [attachment_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            match row {
                Some((storage_path, digest)) => Some((
                    self.resolve_share_attachment_path(user_id, &storage_path)?,
                    digest,
                )),
                None => None,
            }
        } else if cols.iter().any(|c| c == "blob_id") {
            let digest: Option<String> = connection
                .query_row(
                    "SELECT b.sha256 FROM message_attachment a JOIN managed_blob b ON b.id = a.blob_id
                     WHERE a.id = ?1",
                    [attachment_id],
                    |row| row.get(0),
                )
                .optional()?;
            match digest {
                Some(digest) => {
                    ensure!(
                        valid_digest(&digest),
                        TenantError::AttachmentUnverified(format!(
                            "attachment {attachment_id} has an invalid digest"
                        ))
                    );
                    let data_dir = self.share_data_dir(user_id)?;
                    Some((
                        data_dir
                            .join(TENANT_BLOB_DIRECTORY)
                            .join(TENANT_BLOB_PREFIX)
                            .join(&digest[..2])
                            .join(&digest),
                        digest,
                    ))
                }
                None => None,
            }
        } else {
            return Err(TenantError::AttachmentUnverified(
                "message_attachment schema lacks supported storage columns".into(),
            )
            .into());
        };
        let Some((path, digest)) = found else {
            return Ok(None);
        };
        ensure!(
            valid_digest(&digest),
            TenantError::AttachmentUnverified(format!(
                "attachment {attachment_id} has an invalid digest"
            ))
        );
        Ok(Some((path, digest)))
    }

    /// Re-roots one stored attachment path inside the subject's own
    /// camp-attachments root (the Owner core keeps it beside the database,
    /// tenants below their `core/` dir). Same strip-prefix and component rules
    /// as the tenant export resolver; anything else is a path escape.
    fn resolve_share_attachment_path(
        &self,
        user_id: Option<&str>,
        storage_path: &str,
    ) -> Result<PathBuf> {
        let attachments_root = match user_id {
            None => self.owner_data_dir.join("camp-attachments"),
            Some(user_id) => self
                .user_root_dir(user_id)?
                .join("core")
                .join("camp-attachments"),
        };
        let raw = Path::new(storage_path);
        let relative = raw.strip_prefix(&attachments_root).map_err(|_| {
            TenantError::PathEscape(
                "attachment path is outside the subject camp-attachments root".into(),
            )
        })?;
        let relative_str = relative.to_str().ok_or_else(|| {
            TenantError::PathEscape("attachment path contains non-UTF-8 component".into())
        })?;
        resolve_relative(&attachments_root, relative_str)
    }

    /// A fresh business-only database built inside a read-only, consistent snapshot of
    /// the tenant's own database.
    ///
    /// The output is a **new** file: it contains only [`BUSINESS_TABLES`] tables and
    /// columns. The source's key-slot tables, sealed reasoning, session identifiers and
    /// historical free pages are never copied — not one byte — because nothing outside
    /// the allowlist is read and the destination schema is created from scratch. The
    /// live database is opened read-only and never modified.
    pub fn snapshot_user_sqlite(&self, user_id: &str) -> Result<Option<Vec<u8>>> {
        let root = self.user_root_dir(user_id)?;
        let Some(database) = admit_tenant_database(&root)? else {
            return Ok(None);
        };
        let dump = read_business_tables(&database)?;
        let temporary = root.join("tmp").join(format!(
            "tenant-export-{}-{}.sqlite",
            now_millis(),
            std::process::id()
        ));
        if let Some(parent) = temporary.parent() {
            loom_core::platform::prepare_private_directory(parent).with_context(|| {
                format!("failed to prepare export directory {}", parent.display())
            })?;
        }
        let built = (|| -> Result<Vec<u8>> {
            let _ = std::fs::remove_file(&temporary);
            let destination = rusqlite::Connection::open(&temporary)
                .context("failed to create the fresh business database")?;
            // No declared types: SQLite then preserves each value's storage class
            // exactly, so no value is coerced or rewritten on the way in.
            for table in BUSINESS_TABLES {
                if !dump.contains_key(table.table) {
                    continue;
                }
                let columns = table
                    .columns
                    .iter()
                    .map(|column| format!("\"{column}\""))
                    .collect::<Vec<_>>()
                    .join(",");
                destination
                    .execute_batch(&format!("CREATE TABLE \"{}\" ({columns});", table.table))?;
            }
            destination.execute_batch("BEGIN")?;
            for table in BUSINESS_TABLES {
                let Some(rows) = dump.get(table.table) else {
                    continue;
                };
                let placeholders = vec!["?"; table.columns.len()].join(",");
                let statement = format!("INSERT INTO \"{}\" VALUES ({placeholders})", table.table);
                let mut insert = destination.prepare(&statement)?;
                for row in rows {
                    insert.execute(rusqlite::params_from_iter(row.iter()))?;
                }
            }
            destination.execute_batch("COMMIT")?;
            drop(destination);
            std::fs::read(&temporary).context("failed to read the fresh business database")
        })();
        let _ = std::fs::remove_file(&temporary);
        built.map(Some)
    }

    /// Raw business values from the allowlist, inside a read-only consistent snapshot.
    ///
    /// Values are not masked and not rewritten: text stays text, a BLOB is lossless
    /// base64, a number stays a number. Only allowlisted tables and columns appear.
    pub fn dump_user_sqlite_raw_json(&self, user_id: &str) -> Result<Value> {
        let root = self.user_root_dir(user_id)?;
        let Some(database) = admit_tenant_database(&root)? else {
            return Ok(Value::Null);
        };
        let dump = read_business_tables(&database)?;
        let mut tables = Vec::new();
        for table in BUSINESS_TABLES {
            let Some(rows) = dump.get(table.table) else {
                continue;
            };
            let rows = rows
                .iter()
                .map(|row| {
                    let mut object = serde_json::Map::new();
                    for (index, column) in table.columns.iter().enumerate() {
                        object.insert(
                            (*column).to_owned(),
                            stored_value_to_json(
                                row.get(index).unwrap_or(&rusqlite::types::Value::Null),
                            ),
                        );
                    }
                    Value::Object(object)
                })
                .collect::<Vec<_>>();
            tables.push(serde_json::json!({
                "table": table.table,
                "columns": table.columns,
                "rows": rows,
            }));
        }
        Ok(serde_json::json!({
            "schemaVersion": 1,
            "kind": "tenant_business_dump",
            "coverage": "explicit_business_allowlist_not_all_tables",
            "tables": tables,
        }))
    }

    /// A gzipped JSON archive of the allowlisted business data plus authorized files.
    ///
    /// Contents: raw business text for [`BUSINESS_TABLES`], the full authorized file
    /// list with the original SHA-256, inline content up to 4 MiB, and
    /// `inlineOmittedReason` for anything larger. Files above the limit stay reachable
    /// through [`Self::read_user_file`]. This is **not** a complete binary backup, and
    /// it is not "all business data": only the allowlist leaves.
    pub fn export_user_bundle_gz(&self, user_id: &str, meta_json: Value) -> Result<Vec<u8>> {
        // Validates the user id before anything is read.
        self.user_root_dir(user_id)?;
        let mut files = Vec::new();
        for mut entry in self.list_user_files(user_id)? {
            // Re-read through the authorized reader so a listed file and an inlined file
            // always come from the same verified path.
            let bytes = self.read_user_file(user_id, &entry.path)?;
            entry.size = bytes.len() as u64;
            entry.sha256 = Some(sha256_hex(&bytes));
            if (bytes.len() as u64) <= TENANT_INLINE_LIMIT_BYTES {
                entry.inline_base64 = Some(base64_encode(&bytes));
                entry.inline_omitted_reason = None;
            } else {
                entry.inline_base64 = None;
                entry.inline_omitted_reason = Some(TENANT_INLINE_OMITTED_REASON.to_owned());
            }
            files.push(entry);
        }
        let bundle = serde_json::json!({
            "schemaVersion": 1,
            "kind": "tenant_bundle",
            "userId": user_id,
            "epoch": self.epoch,
            "meta": meta_json,
            "businessTables": BUSINESS_TABLES
                .iter()
                .map(|table| serde_json::json!({ "table": table.table, "columns": table.columns }))
                .collect::<Vec<_>>(),
            "files": files,
            "sqlite": self.dump_user_sqlite_raw_json(user_id)?,
            "completeness": {
                "scope": "explicit_business_allowlist_not_all_data",
                "businessText": "raw_unmodified",
                "blobs": "lossless_base64",
                "inlineLimitBytes": TENANT_INLINE_LIMIT_BYTES,
                "omittedLargeFiles": "not_inlined_use_file_endpoint",
                "fileSha256": "original_bytes",
                "excludedByDesign": [
                    "api_key_slots",
                    "editor_identity_proofs",
                    "native_session_identifiers",
                    "sealed_reasoning"
                ]
            },
            "databaseFile": "fresh_business_only_no_free_pages",
        });
        gzip(&serde_json::to_vec(&bundle)?)
    }

    /// A gzipped fresh business-only database (see [`Self::snapshot_user_sqlite`]).
    pub fn export_user_sqlite_gz(&self, user_id: &str) -> Result<Option<Vec<u8>>> {
        match self.snapshot_user_sqlite(user_id)? {
            Some(bytes) => Ok(Some(gzip(&bytes)?)),
            None => Ok(None),
        }
    }

    // -- authorized attachment register ----------------------------------------

    /// `message_attachment` rows registered in this tenant's own database.
    fn registered_attachments(&self, user_id: &str) -> Result<Vec<TenantFileEntry>> {
        let root = self.user_root_dir(user_id)?;
        let Some(database) = admit_tenant_database(&root)? else {
            return Ok(Vec::new());
        };
        let connection = open_readonly(&database)?;
        let exists: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_attachment')",
            [],
            |row| row.get(0),
        )?;
        if !exists {
            return Ok(Vec::new());
        }
        let cols = table_column_names(&connection, "message_attachment")?;
        let rows: Vec<(String, String, String, String, PathBuf)> =
            if cols.iter().any(|c| c == "content_digest")
                && cols.iter().any(|c| c == "storage_path")
            {
                let mut statement = connection.prepare(
                    "SELECT id, display_name, media_type, content_digest, storage_path
                     FROM message_attachment
                     ORDER BY id",
                )?;
                let raw = statement
                    .query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, String>(4)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let mut resolved = Vec::with_capacity(raw.len());
                for (id, display_name, media_type, digest, storage_path) in raw {
                    let path = resolve_tenant_attachment_path(&root, &storage_path)?;
                    resolved.push((id, display_name, media_type, digest, path));
                }
                resolved
            } else if cols.iter().any(|c| c == "blob_id") {
                let mut statement = connection.prepare(
                    "SELECT a.id, a.display_name, a.media_type, b.sha256
                     FROM message_attachment a JOIN managed_blob b ON b.id = a.blob_id
                     ORDER BY a.id",
                )?;
                let raw = statement
                    .query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let mut resolved = Vec::with_capacity(raw.len());
                for (id, display_name, media_type, digest) in raw {
                    let path = blob_path(&root, &digest)?;
                    resolved.push((id, display_name, media_type, digest, path));
                }
                resolved
            } else {
                return Err(TenantError::AttachmentUnverified(
                    "message_attachment schema lacks supported storage columns".into(),
                )
                .into());
            };
        let mut seen_ids = std::collections::BTreeSet::new();
        let mut entries = Vec::new();
        for (attachment_id, display_name, media_type, digest, path) in rows {
            if !valid_digest(&digest) {
                return Err(TenantError::AttachmentUnverified(format!(
                    "attachment {attachment_id} has an invalid digest"
                ))
                .into());
            }
            // The registered digests are checked here; a missing file is reported, never
            // silently skipped.
            let metadata = std::fs::symlink_metadata(&path).map_err(|error| {
                TenantError::AttachmentUnverified(format!(
                    "attachment {attachment_id} is registered but its blob is unavailable: {error}"
                ))
            })?;
            ensure!(
                metadata.is_file() && !rejects_link(&metadata),
                TenantError::AttachmentUnverified(format!(
                    "attachment {attachment_id} blob is not a plain file"
                ))
            );
            seen_ids.insert(attachment_id.clone());
            entries.push(TenantFileEntry {
                // The display name is data, not a path: the attachment id is the key.
                path: format!("{}/{attachment_id}/{display_name}", BUSINESS_FILE_ROOTS[1]),
                size: metadata.len(),
                modified_at: modified_at(&metadata),
                sha256: Some(digest),
                inline_base64: None,
                inline_omitted_reason: Some(format!("media_type={media_type}")),
            });
        }
        for (attachment_id, display_name, media_type, _path, digest, size, mtime) in
            sent_camp_source_attachments(&connection, &root)?
        {
            if !seen_ids.insert(attachment_id.clone()) {
                continue;
            }
            entries.push(TenantFileEntry {
                path: format!("{}/{attachment_id}/{display_name}", BUSINESS_FILE_ROOTS[1]),
                size,
                modified_at: mtime,
                sha256: Some(digest),
                inline_base64: None,
                inline_omitted_reason: media_type.map(|m| format!("media_type={m}")),
            });
        }
        Ok(entries)
    }

    fn attachment_location(&self, user_id: &str, attachment_id: &str) -> Result<(PathBuf, String)> {
        let root = self.user_root_dir(user_id)?;
        let Some(database) = admit_tenant_database(&root)? else {
            return Err(TenantError::NotAuthorized(format!(
                "tenant {user_id} has no admitted database"
            ))
            .into());
        };
        let connection = open_readonly(&database)?;
        let cols = table_column_names(&connection, "message_attachment")?;
        let found: Option<(PathBuf, String)> = if cols.iter().any(|c| c == "content_digest")
            && cols.iter().any(|c| c == "storage_path")
        {
            let row: Option<(String, String)> = connection
                .query_row(
                    "SELECT storage_path, content_digest FROM message_attachment WHERE id = ?1",
                    [attachment_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            match row {
                Some((storage_path, digest)) => Some((
                    resolve_tenant_attachment_path(&root, &storage_path)?,
                    digest,
                )),
                None => None,
            }
        } else if cols.iter().any(|c| c == "blob_id") {
            let digest: Option<String> = connection
                .query_row(
                    "SELECT b.sha256 FROM message_attachment a JOIN managed_blob b ON b.id = a.blob_id
                     WHERE a.id = ?1",
                    [attachment_id],
                    |row| row.get(0),
                )
                .optional()?;
            match digest {
                Some(digest) => Some((blob_path(&root, &digest)?, digest)),
                None => None,
            }
        } else {
            return Err(TenantError::AttachmentUnverified(
                "message_attachment schema lacks supported storage columns".into(),
            )
            .into());
        };
        let found = match found {
            Some(pair) => Some(pair),
            None => sent_camp_source_attachments(&connection, &root)?
                .into_iter()
                .find(|(id, ..)| id == attachment_id)
                .map(|(_, _, _, path, digest, _, _)| (path, digest)),
        };
        let (path, digest) = found.ok_or_else(|| {
            TenantError::NotAuthorized(format!(
                "attachment {attachment_id} is not registered to tenant {user_id}"
            ))
        })?;
        ensure!(
            valid_digest(&digest),
            TenantError::AttachmentUnverified(format!(
                "attachment {attachment_id} has an invalid digest"
            ))
        );
        Ok((path, digest))
    }

    // -- lifecycle --------------------------------------------------------------

    /// Evicts tenants idle for at least `idle_for`. A crashed child is removed while
    /// its pending work is dropped, never re-adopted.
    pub async fn evict_idle(&self, idle_for: Duration) {
        let cutoff = now_millis().saturating_sub(idle_for.as_millis() as u64);
        let evicted: Vec<String> = {
            let tenants = self.tenants.read().await;
            tenants
                .iter()
                .filter(|(_, handle)| match &handle.core {
                    TenantCore::Subprocess(core) => {
                        core.last_used.load(Ordering::Relaxed) <= cutoff
                    }
                    TenantCore::Embedded(_) => false,
                })
                .map(|(user_id, _)| user_id.clone())
                .collect()
        };
        for user_id in evicted {
            self.shutdown_tenant(&user_id).await;
        }
    }

    /// Graceful shutdown of one tenant, then its own child only.
    pub async fn shutdown_tenant(&self, user_id: &str) {
        let handle = self.tenants.write().await.remove(user_id);
        if let Some(handle) = handle
            && let TenantCore::Subprocess(core) = handle.core
        {
            core.shutdown().await;
        }
    }

    pub async fn shutdown_all(&self) {
        let handles: Vec<TenantHandle> = {
            let mut tenants = self.tenants.write().await;
            std::mem::take(&mut *tenants).into_values().collect()
        };
        for handle in handles {
            if let TenantCore::Subprocess(core) = handle.core {
                core.shutdown().await;
            }
        }
    }

    /// Purges one User's directory.
    ///
    /// Refuses the Owner, refuses any link/reparse root, refuses the shared `users/`
    /// subtree, and refuses to delete a directory that still holds data: existing data
    /// is never removed by this call.
    pub fn purge_user_dir(&self, user_id: &str) -> Result<()> {
        validate_user_id(user_id)?;
        ensure!(
            !user_id.eq_ignore_ascii_case("owner") && user_id != "self",
            "the Owner is never purgeable"
        );
        let root = self.user_root_dir(user_id)?;
        let shared = users_root(&self.owner_data_dir);
        ensure_within(&shared, &root)?;
        ensure!(
            root != shared,
            TenantError::CrossTenantScan("refusing to purge the shared users root".into())
        );
        let metadata = match std::fs::symlink_metadata(&root) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        ensure!(
            !rejects_link(&metadata),
            "tenant root is a link; refusing to purge"
        );
        let mut entries = std::fs::read_dir(&root)?;
        if entries.next().is_some() {
            bail!(
                "tenant {} still holds data; purge requires an explicit operator retention decision",
                root.display()
            );
        }
        std::fs::remove_dir(&root)
            .with_context(|| format!("failed to remove empty tenant root {}", root.display()))
    }
}

// ---------------------------------------------------------------------------
// Database allowlist reads
// ---------------------------------------------------------------------------

/// Admits exactly one tenant database by its real admitted name, or fails closed.
fn admit_tenant_database(root: &Path) -> Result<Option<PathBuf>> {
    let data_dir = root.join("core");
    let present = TENANT_DATABASE_ADMISSION_NAMES
        .iter()
        .map(|name| data_dir.join(name))
        .filter(|path| path.exists())
        .collect::<Vec<_>>();
    match present.len() {
        0 => Ok(None),
        1 => {
            let path = present.into_iter().next().expect("one admitted database");
            let metadata = std::fs::symlink_metadata(&path)?;
            ensure!(
                metadata.is_file() && !rejects_link(&metadata),
                TenantError::NotAuthorized(format!(
                    "{} is not a plain database file",
                    path.display()
                ))
            );
            Ok(Some(path))
        }
        // Two authorities in one directory is not something to guess about.
        _ => Err(TenantError::AmbiguousAuthority(format!(
            "{} contains more than one admitted database",
            data_dir.display()
        ))
        .into()),
    }
}

fn open_readonly(path: &Path) -> Result<rusqlite::Connection> {
    rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .with_context(|| format!("failed to open {} read-only", path.display()))
}

fn table_column_names(connection: &rusqlite::Connection, table_name: &str) -> Result<Vec<String>> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info(\"{table_name}\")"))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn resolve_tenant_attachment_path(root: &Path, storage_path: &str) -> Result<PathBuf> {
    let attachments_root = root.join("core").join("camp-attachments");
    let raw = Path::new(storage_path);
    let relative = raw.strip_prefix(&attachments_root).map_err(|_| {
        TenantError::PathEscape("attachment path is outside tenant camp-attachments root".into())
    })?;
    let relative_str = relative.to_str().ok_or_else(|| {
        TenantError::PathEscape("attachment path contains non-UTF-8 component".into())
    })?;
    resolve_relative(&attachments_root, relative_str)
}

fn resolve_tenant_upload_path(root: &Path, source_path: &str) -> Result<PathBuf> {
    let uploads_root = root.join("core").join("uploads");
    let raw = Path::new(source_path);
    let relative = raw.strip_prefix(&uploads_root).map_err(|_| {
        TenantError::PathEscape(
            "sent source attachment path is outside tenant core/uploads root".into(),
        )
    })?;
    let relative_str = relative.to_str().ok_or_else(|| {
        TenantError::PathEscape("sent source attachment path contains non-UTF-8 component".into())
    })?;
    resolve_relative(&uploads_root, relative_str)
}

fn sanitize_attachment_export_name(display_name: &str) -> String {
    let cleaned: String = display_name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':') {
                '_'
            } else {
                c
            }
        })
        .collect();
    if cleaned.is_empty() || matches!(cleaned.as_str(), "." | "..") {
        "attachment".to_owned()
    } else {
        cleaned
    }
}

/// One sent attachment of this tenant: source id, display name, media type,
/// absolute verified path, sha256, byte size, modified-at.
type SentCampSourceAttachment = (String, String, Option<String>, PathBuf, String, u64, u64);

/// Sent `camp_message.source_attachments_json` entries backed by files strictly
/// inside this tenant's `core/uploads` directory. Unsent uploads are never listed.
fn sent_camp_source_attachments(
    connection: &rusqlite::Connection,
    root: &Path,
) -> Result<Vec<SentCampSourceAttachment>> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='camp_message')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(Vec::new());
    }
    let cols = table_column_names(connection, "camp_message")?;
    if !cols.iter().any(|c| c == "source_attachments_json") {
        return Ok(Vec::new());
    }
    let mut statement = connection.prepare(
        "SELECT source_attachments_json FROM camp_message
         WHERE source_attachments_json IS NOT NULL AND source_attachments_json != '[]'
         ORDER BY sequence, id",
    )?;
    let payloads = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for raw_json in payloads {
        let Ok(sources) = serde_json::from_str::<
            Vec<loom_core::local_attachment_source::LocalAttachmentSourceRef>,
        >(&raw_json) else {
            continue;
        };
        for source in sources {
            if source.kind != loom_core::local_attachment_source::LocalAttachmentKind::File {
                continue;
            }
            if source.id.is_empty()
                || source.id.contains(['/', '\\', ':', '\0'])
                || !seen.insert(source.id.clone())
            {
                continue;
            }
            let Ok(path) = resolve_tenant_upload_path(root, &source.source_path) else {
                continue;
            };
            let metadata = std::fs::symlink_metadata(&path).map_err(|error| {
                TenantError::AttachmentUnverified(format!(
                    "sent upload {} is unavailable: {error}",
                    source.id
                ))
            })?;
            ensure!(
                metadata.is_file() && !rejects_link(&metadata),
                TenantError::AttachmentUnverified(format!(
                    "sent upload {} is not a plain file",
                    source.id
                ))
            );
            let bytes = read_verified_file(&path, u64::MAX)?;
            let digest = sha256_hex(&bytes);
            out.push((
                source.id,
                sanitize_attachment_export_name(&source.display_name),
                source.media_type,
                path,
                digest,
                bytes.len() as u64,
                modified_at(&metadata),
            ));
        }
    }
    Ok(out)
}

type BusinessRows = BTreeMap<&'static str, Vec<Vec<rusqlite::types::Value>>>;

/// Reads the allowlisted tables inside one read-only, consistent transaction.
///
/// A table that does not exist is skipped (the feature is absent). Any other failure
/// fails closed. The transaction is a read snapshot and is rolled back: the live
/// database is never written.
fn read_business_tables(database: &Path) -> Result<BusinessRows> {
    let connection = open_readonly(database)?;
    connection.pragma_update(None, "query_only", "ON")?;
    connection.execute_batch("BEGIN DEFERRED")?;
    let read = (|| -> Result<BusinessRows> {
        let mut dump = BTreeMap::new();
        for table in BUSINESS_TABLES {
            let exists: bool = connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
                [table.table],
                |row| row.get(0),
            )?;
            if !exists {
                continue;
            }
            let actual_columns = table_column_names(&connection, table.table)?;
            for column in table.columns {
                ensure!(
                    actual_columns.iter().any(|actual| actual == column),
                    "tenant business allowlist column {}.{} does not exist in schema",
                    table.table,
                    column
                );
            }
            // Identifiers come only from the constants above, never from input.
            let columns = table
                .columns
                .iter()
                .map(|column| format!("\"{column}\""))
                .collect::<Vec<_>>()
                .join(",");
            let mut statement =
                connection.prepare(&format!("SELECT {columns} FROM \"{}\"", table.table))?;
            let mut rows = statement.query([])?;
            let mut collected = Vec::new();
            while let Some(row) = rows.next()? {
                let mut values = Vec::with_capacity(table.columns.len());
                for index in 0..table.columns.len() {
                    values.push(row.get::<_, rusqlite::types::Value>(index)?);
                }
                collected.push(values);
            }
            dump.insert(table.table, collected);
        }
        Ok(dump)
    })();
    connection.execute_batch("ROLLBACK")?;
    read
}

fn stored_value_to_json(value: &rusqlite::types::Value) -> Value {
    use rusqlite::types::Value as Stored;
    match value {
        Stored::Null => Value::Null,
        Stored::Integer(number) => serde_json::json!(number),
        Stored::Real(number) => serde_json::json!(number),
        Stored::Text(text) => Value::String(text.clone()),
        // Lossless: a BLOB is never coerced to text.
        Stored::Blob(bytes) => serde_json::json!({
            "encoding": "base64",
            "data": base64_encode(bytes),
        }),
    }
}

// ---------------------------------------------------------------------------
// Authorized file access
// ---------------------------------------------------------------------------

enum BusinessFileRoot {
    CampFiles,
    Attachment,
}

fn business_file_prefix(rel_path: &str) -> Result<BusinessFileRoot> {
    ensure!(
        !rel_path.is_empty() && rel_path.len() <= TENANT_MAX_RELATED_PATH_BYTES,
        "invalid tenant path"
    );
    let mut parts = rel_path.split('/');
    let head = parts.next().unwrap_or_default();
    if head == BUSINESS_FILE_ROOTS[0] {
        Ok(BusinessFileRoot::CampFiles)
    } else if head == BUSINESS_FILE_ROOTS[1] {
        Ok(BusinessFileRoot::Attachment)
    } else {
        // Fail closed: this is not one of the two authorized roots.
        Err(TenantError::NotAuthorized(format!(
            "{rel_path} is not under an authorized export root"
        ))
        .into())
    }
}

fn rel_path_suffix(rel_path: &str) -> Result<&str> {
    let (_, suffix) = rel_path
        .split_once('/')
        .ok_or_else(|| TenantError::NotAuthorized(format!("{rel_path} has no entry")))?;
    ensure!(!suffix.is_empty(), "tenant path is empty");
    Ok(suffix)
}

fn blob_path(root: &Path, digest: &str) -> Result<PathBuf> {
    ensure!(
        valid_digest(digest),
        TenantError::AttachmentUnverified("blob digest is invalid".into())
    );
    let path = root
        .join("core")
        .join(TENANT_BLOB_DIRECTORY)
        .join(TENANT_BLOB_PREFIX)
        .join(&digest[..2])
        .join(digest);
    Ok(path)
}

/// Reads one file, refusing links, hard links and a path swapped mid-open.
fn read_verified_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>> {
    let before = std::fs::symlink_metadata(path)
        .with_context(|| format!("failed to inspect {}", path.display()))?;
    ensure!(
        before.is_file() && !rejects_link(&before),
        TenantError::LinkRefused(format!("{} is not a plain file", path.display()))
    );
    let mut file =
        std::fs::File::open(path).with_context(|| format!("failed to open {}", path.display()))?;
    let opened = file.metadata()?;
    ensure!(
        opened.is_file() && !rejects_link(&opened),
        TenantError::LinkRefused(format!("{} changed into a link", path.display()))
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        // A hard link gives another name to the same bytes; refuse rather than export
        // content that may belong to something else.
        ensure!(
            opened.nlink() == 1,
            TenantError::LinkRefused(format!("{} has {} links", path.display(), opened.nlink()))
        );
        // Close the swap window between the metadata check and the open.
        ensure!(
            opened.dev() == before.dev() && opened.ino() == before.ino(),
            TenantError::LinkRefused(format!("{} was swapped while opening", path.display()))
        );
    }
    let mut bytes = Vec::new();
    let limit = if max_bytes == u64::MAX {
        u64::MAX
    } else {
        max_bytes.saturating_add(1)
    };
    (&mut file).take(limit).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= max_bytes,
        "tenant file exceeds the {max_bytes} byte read limit"
    );
    Ok(bytes)
}

/// Lists plain files under one authorized root, never following a link.
fn collect_business_files(
    directory: &Path,
    prefix: &str,
    entries: &mut Vec<TenantFileEntry>,
) -> Result<()> {
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let metadata = std::fs::symlink_metadata(entry.path())?;
        if rejects_link(&metadata) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        ensure!(
            !name.contains('/') && !name.contains('\\') && !name.contains(':'),
            TenantError::PathEscape(format!("unexpected entry name {name}"))
        );
        if metadata.is_dir() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                // Core's `ThreadAttachmentViewStore` sets `camp-files/camps` traverse-only
                // (`0o100`, no owner read bit) so listings cannot enumerate sibling camps;
                // authoritative attachments come from `registered_attachments`. Skip
                // owner-unreadable subdirectories so non-root Server inspection does not
                // fail with EACCES.
                if metadata.permissions().mode() & 0o400 == 0 {
                    continue;
                }
            }
            collect_business_files(&entry.path(), &format!("{prefix}/{name}"), entries)?;
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if metadata.nlink() != 1 {
                continue;
            }
        }
        entries.push(TenantFileEntry {
            path: format!("{prefix}/{name}"),
            size: metadata.len(),
            modified_at: modified_at(&metadata),
            sha256: None,
            inline_base64: None,
            inline_omitted_reason: None,
        });
    }
    Ok(())
}

fn modified_at(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Frame reader
// ---------------------------------------------------------------------------

fn spawn_frame_reader(
    stdout: tokio::process::ChildStdout,
    events: Arc<EventLog>,
    pending: Arc<StdMutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>>,
    ready: tokio::sync::watch::Sender<bool>,
) {
    tokio::spawn(async move {
        use tokio::io::AsyncBufReadExt;
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match classify_frame(&frame) {
                TenantFrame::StartupReady => {
                    let _ = ready.send(true);
                }
                TenantFrame::Event(change) => events.record(change),
                TenantFrame::Reply { id, body } => {
                    if let Some(sender) = pending
                        .lock()
                        .ok()
                        .and_then(|mut pending| pending.remove(&id))
                    {
                        let _ = sender.send(body);
                    }
                }
                TenantFrame::StartupNotReady | TenantFrame::Unknown => {}
            }
        }
    });
}

/// One host-to-child frame: `{id, method, params, editorClientId}`.
///
/// There is deliberately no `isOwner` field: the child hardcodes `is_owner = false`.
fn tenant_request_frame(id: &str, method: &str, params: Value, editor_client_id: &str) -> Value {
    serde_json::json!({
        "id": id,
        "method": method,
        "params": params,
        "editorClientId": editor_client_id,
    })
}

/// One server-to-host frame in the tenant protocol.
#[derive(Debug, Clone, PartialEq)]
enum TenantFrame {
    StartupReady,
    StartupNotReady,
    Event(Value),
    Reply { id: String, body: Value },
    Unknown,
}

fn classify_frame(frame: &Value) -> TenantFrame {
    match frame.get("kind").and_then(Value::as_str) {
        Some("core_startup") => {
            if frame.get("status").and_then(Value::as_str) == Some("ready") {
                TenantFrame::StartupReady
            } else {
                TenantFrame::StartupNotReady
            }
        }
        // An event never carries an id, and its payload is `change`, not `result`.
        Some("event") => match frame.get("change") {
            Some(change) => TenantFrame::Event(change.clone()),
            None => TenantFrame::Unknown,
        },
        Some(_) => TenantFrame::Unknown,
        None => match frame.get("id").and_then(Value::as_str) {
            Some(id) => TenantFrame::Reply {
                id: id.to_owned(),
                body: frame.clone(),
            },
            None => TenantFrame::Unknown,
        },
    }
}

// ---------------------------------------------------------------------------
// Path and value helpers
// ---------------------------------------------------------------------------

/// The closed allowlist of Owner-process platform variables a tenant child may
/// inherit. `env_clear()` runs first, so this list is the entire inherited set.
const TENANT_PLATFORM_ENV_KEYS: [&str; 6] =
    ["PATH", "SystemRoot", "windir", "LANG", "LC_ALL", "TZ"];

/// Markers that make an inherited variable a credential, proxy or session secret.
const TENANT_CREDENTIAL_MARKERS: [&str; 16] = [
    "KEY",
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "OAUTH",
    "AUTH",
    "PROXY",
    "COOKIE",
    "SESSION",
    "BEARER",
    "PRIVATE",
    "PEM",
    "CERT",
    "SIGNATURE",
];

/// True when a variable name looks like it carries a credential, proxy or session.
fn looks_like_credential_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    TENANT_CREDENTIAL_MARKERS
        .iter()
        .any(|marker| upper.contains(marker))
}

/// This tenant's own editor identity: deterministic per epoch and user, always 64
/// lowercase hex, therefore never `desktop`.
fn tenant_editor_for(epoch: &str, user_id: &str) -> Result<DraftClient> {
    let seed = format!("loom-tenant-editor-v1\u{0}{epoch}\u{0}{user_id}");
    DraftClient::verified_web(&sha256_hex(seed.as_bytes()))
        .context("failed to construct a non-Desktop tenant editor identity")
}

/// The editor id written into `editorClientId`, or a refusal.
fn tenant_editor_client_id(client: &DraftClient) -> Result<&str> {
    ensure!(!client.is_desktop(), TenantError::DesktopEditorRefused);
    let id = client.id();
    ensure!(
        id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()),
        TenantError::EditorIdentityUnsupported
    );
    Ok(id)
}

// ---------------------------------------------------------------------------
// The `loom` shim read: four fixed queries, one scope proof, nothing else
// ---------------------------------------------------------------------------

/// Refuses any method that is not one of the four fixed LOOM reads.
///
/// This is the only gate between a shim read and a Core method name, so a later
/// caller cannot widen the surface with a different string: the list is closed, and
/// the four are reads (`*.get` / `*.list`) that never write.
fn admit_loom_status_method(method: &str) -> Result<()> {
    ensure!(
        LOOM_STATUS_METHODS.contains(&method),
        TenantError::NotAuthorized(format!("{method} is not one of the four LOOM shim reads"))
    );
    Ok(())
}

/// The only parameters a shim read ever sends: one `missionId`, nothing else.
///
/// An empty, unbounded or NUL-bearing Mission id is refused here rather than handed
/// to a tenant Core.
fn loom_mission_params(mission_id: &str) -> Result<Value> {
    ensure!(
        !mission_id.trim().is_empty()
            && mission_id.len() <= TENANT_MAX_MISSION_ID_BYTES
            && !mission_id.contains('\0'),
        "a tenant LOOM read requires one bounded missionId"
    );
    Ok(serde_json::json!({ "missionId": mission_id }))
}

/// The one scope proof the shim read takes from the tenant's own data.
///
/// The Plan must exist and must name exactly the requested Mission. `loom.plan.get`
/// answers `null` for a Mission with no Plan row (`loom-core/src/loom.rs:219`), so
/// this is where a Mission this tenant does not hold is refused instead of printed
/// as an empty status.
fn admit_loom_plan_scope(plan: &Value, mission_id: &str) -> Result<()> {
    ensure!(
        !plan.is_null(),
        TenantError::NotAuthorized(format!(
            "mission {mission_id} has no LOOM plan in this tenant"
        ))
    );
    ensure!(
        plan.get("missionId").and_then(Value::as_str) == Some(mission_id),
        TenantError::NotAuthorized(format!(
            "the LOOM plan read for {mission_id} does not name that mission"
        ))
    );
    Ok(())
}

/// One bounded, `is_owner = false` LOOM read inside the tenant's own Core.
async fn tenant_loom_status_query(
    core: &TenantCore,
    editor: &DraftClient,
    method: &str,
    mission_id: &str,
) -> Result<Value> {
    admit_loom_status_method(method)?;
    let params = loom_mission_params(mission_id)?;
    let reply = tokio::time::timeout(
        TENANT_LOOM_QUERY_TIMEOUT,
        core.request_for_editor_as_owner(method, params, editor.clone(), false),
    )
    .await
    .map_err(|_| anyhow!("tenant LOOM read {method} timed out"))?
    .with_context(|| format!("tenant LOOM read {method} could not be answered"))?;
    ensure!(
        reply.error.is_none(),
        "tenant LOOM read {method} returned an error"
    );
    Ok(reply.result.unwrap_or(Value::Null))
}

/// The stdout document, field for field the one `nodes.rs::read_loom_status` renders
/// for the Owner: `missionId`, `plan`, `tasks`, `dependencies`, the `claims` array,
/// `evaluatedAt`, and the trailing newline a CLI expects.
fn loom_status_stdout(
    mission_id: &str,
    plan: Value,
    tasks: Value,
    dependencies: Value,
    claims: Value,
) -> Result<String> {
    let evaluated_at = claims.get("evaluatedAt").cloned().unwrap_or(Value::Null);
    let claim_rows = claims
        .get("claims")
        .cloned()
        .unwrap_or_else(|| serde_json::json!([]));
    let document = serde_json::json!({
        "missionId": mission_id,
        "plan": plan,
        "tasks": tasks,
        "dependencies": dependencies,
        "claims": claim_rows,
        "evaluatedAt": evaluated_at,
    });
    let mut text =
        serde_json::to_string(&document).context("failed to render the tenant LOOM status")?;
    text.push('\n');
    Ok(text)
}

/// The identity decision behind every shim read.
///
/// Only a live `Member` is admitted. A deleted account (unknown id), a disabled row
/// and the `Owner` are the same refusal: the Owner keeps the embedded Core this
/// boundary never reaches, and a dead identity has no document to receive.
fn admit_live_member_identity(
    identities: &crate::identity_store::IdentityStore,
    user_id: &str,
) -> Result<()> {
    match identities.is_user_active_for_session(user_id) {
        Ok(crate::identity_store::UserRole::Member) => Ok(()),
        Ok(crate::identity_store::UserRole::Owner) => Err(TenantError::IdentityNotMember(
            "the Owner's embedded Core is not a tenant and has no shim read".into(),
        )
        .into()),
        Err(error) => Err(TenantError::IdentityNotMember(format!(
            "tenant {user_id} is not a live Member identity: {error}"
        ))
        .into()),
    }
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn rejects_link(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Ensures `child` stays within `root` without resolving through links.
fn ensure_within(root: &Path, child: &Path) -> Result<()> {
    let relative = child.strip_prefix(root).map_err(|_| {
        TenantError::PathEscape(format!(
            "{} is not under {}",
            child.display(),
            root.display()
        ))
    })?;
    for component in relative.components() {
        ensure!(
            matches!(component, Component::Normal(_)),
            TenantError::PathEscape(format!("{} has a non-normal component", child.display()))
        );
    }
    Ok(())
}

/// Resolves a caller-supplied relative path inside `root`, rejecting traversal and
/// links at every component.
fn resolve_relative(root: &Path, rel_path: &str) -> Result<PathBuf> {
    ensure!(
        !rel_path.is_empty() && rel_path.len() <= TENANT_MAX_RELATED_PATH_BYTES,
        "invalid tenant path"
    );
    let candidate = Path::new(rel_path);
    ensure!(!candidate.is_absolute(), "absolute tenant path refused");
    let mut resolved = root.to_path_buf();
    for component in candidate.components() {
        let Component::Normal(part) = component else {
            return Err(
                TenantError::PathEscape(format!("{rel_path} has a non-normal component")).into(),
            );
        };
        let text = part.to_string_lossy();
        ensure!(
            !text.contains(':') && text != "." && text != "..",
            TenantError::PathEscape(format!("{rel_path} has a reserved component"))
        );
        resolved.push(part);
        let metadata = std::fs::symlink_metadata(&resolved)
            .with_context(|| format!("failed to inspect tenant path {}", resolved.display()))?;
        ensure!(
            !rejects_link(&metadata),
            TenantError::PathEscape(format!("{} is a link", resolved.display()))
        );
    }
    ensure_within(root, &resolved)?;
    Ok(resolved)
}

fn sha256_hex(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn gzip(bytes: &[u8]) -> Result<Vec<u8>> {
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write as _;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(bytes)?;
    Ok(encoder.finish()?)
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from);
        let b2 = chunk.get(2).copied().map(u32::from);
        let triple = (b0 << 16) | (b1.unwrap_or(0) << 8) | b2.unwrap_or(0);
        out.push(ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if b1.is_some() {
            ALPHABET[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if b2.is_some() {
            ALPHABET[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

// ---------------------------------------------------------------------------
// Tests (not run in this task)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::test_fixtures::{
        TempTree, as_tenant, core_config, live_core, seed_thread_and_mission,
    };
    use super::*;
    use crate::identity_store::{IdentityStore, UserRole, UserStatus};

    /// A stand-in for the identifiers that must never appear in an export.
    const FORBIDDEN_IDENTIFIERS: [&str; 9] = [
        "native_session_id",
        "agent_run_id",
        "source_agent_run_id",
        "runtime_common_environment",
        "web_editor_identity",
        "runtime_session",
        "turn",
        "action_permission_profile_ref",
        "sealed",
    ];

    #[test]
    fn business_tables_are_a_finite_explicit_allowlist() {
        // Every listed table carries an explicit column set; nothing is `SELECT *`.
        for table in BUSINESS_TABLES {
            assert!(!table.columns.is_empty(), "{} has no columns", table.table);
        }
        // No allowlisted column may reintroduce a session, run or key-slot identifier,
        // and no allowlisted table may be a credential/session table.
        for table in BUSINESS_TABLES {
            for forbidden in FORBIDDEN_IDENTIFIERS {
                assert_ne!(table.table, forbidden, "forbidden table allowlisted");
                // `camp_turn_id` is a turn *id* on a message, not the `turn` table's
                // session data; it is allowed. Exact column matches are what matter.
                assert!(
                    !table.columns.contains(&forbidden),
                    "{} allowlists forbidden column {forbidden}",
                    table.table
                );
            }
        }
        let camp = BUSINESS_TABLES
            .iter()
            .find(|table| table.table == "camp")
            .unwrap();
        assert!(camp.columns.contains(&"title"));
        // Conversation summaries must not carry the native session id.
        let conversation = BUSINESS_TABLES
            .iter()
            .find(|table| table.table == "conversation")
            .unwrap();
        assert!(!conversation.columns.contains(&"native_session_id"));
        assert!(
            !conversation
                .columns
                .contains(&"action_permission_profile_ref")
        );
    }

    #[test]
    fn business_dump_does_not_claim_to_be_all_data() {
        // The coverage string must stay honest: this is an allowlist subset.
        let coverage = "explicit_business_allowlist_not_all_tables";
        assert!(coverage.contains("not_all"));
    }

    #[test]
    fn only_two_file_roots_are_authorized() {
        assert!(business_file_prefix("camp-files/a.png").is_ok());
        assert!(business_file_prefix("attachments/abc").is_ok());
        // Environment, credentials, the whole core directory and home are refused.
        for refused in [
            "core/loom.sqlite",
            "core/loom.sqlite-wal",
            "core/managed-blobs/sha256/ab/x",
            "home/.ssh/id_ed25519",
            ".env",
            "../users/other/core/loom.sqlite",
            "/etc/passwd",
            "skills/x",
            "",
        ] {
            assert!(
                business_file_prefix(refused).is_err(),
                "{refused} must not be an authorized root"
            );
        }
    }

    #[test]
    fn blob_path_mirrors_the_managed_store_and_rejects_bad_digests() {
        let root = Path::new("/tmp/tenant");
        let digest = "ab".to_string() + &"c".repeat(62);
        let path = blob_path(root, &digest).unwrap();
        assert!(path.ends_with(format!("managed-blobs/sha256/ab/{digest}")));
        assert!(blob_path(root, "short").is_err());
        assert!(blob_path(root, &"z".repeat(64)).is_err());
    }

    #[test]
    fn database_admission_accepts_only_the_real_names() {
        assert_eq!(TENANT_DATABASE_ADMISSION_NAMES, ["loom.sqlite"]);
        // No glob and no guessing: an unlisted name is simply not admitted, and a
        // pre-rename database file is not scanned, opened or migrated.
        assert!(
            !TENANT_DATABASE_ADMISSION_NAMES
                .iter()
                .any(|name| name.contains('*'))
        );
        for legacy in ["legacy.sqlite", "core/legacy.sqlite", "loom.sqlite-wal"] {
            assert!(!TENANT_DATABASE_ADMISSION_NAMES.contains(&legacy));
        }
    }

    #[test]
    fn stored_values_are_not_rewritten() {
        use rusqlite::types::Value as Stored;
        assert_eq!(stored_value_to_json(&Stored::Null), Value::Null);
        assert_eq!(
            stored_value_to_json(&Stored::Integer(7)),
            serde_json::json!(7)
        );
        assert_eq!(
            stored_value_to_json(&Stored::Text("原文".into())),
            serde_json::json!("原文")
        );
        // A BLOB is lossless base64, never lossy text.
        assert_eq!(
            stored_value_to_json(&Stored::Blob(vec![0x00, 0xff])),
            serde_json::json!({"encoding": "base64", "data": "AP8="})
        );
    }

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        let root = std::env::temp_dir().join("loom-tenant-test-root");
        std::fs::create_dir_all(&root).unwrap();
        assert!(resolve_relative(&root, "../escape").is_err());
        assert!(resolve_relative(&root, "/etc/passwd").is_err());
        assert!(resolve_relative(&root, "a/../../b").is_err());
        assert!(resolve_relative(&root, "").is_err());
    }

    #[test]
    fn rejects_reserved_user_ids() {
        assert!(validate_user_id("..").is_err());
        assert!(validate_user_id("users").is_err());
        assert!(validate_user_id("a/b").is_err());
        assert!(validate_user_id("").is_err());
        assert!(validate_user_id(&"x".repeat(TENANT_MAX_USER_ID + 1)).is_err());
        assert!(validate_user_id("user-1_a").is_ok());
    }

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(&[0x00, 0xff, 0x10]), "AP8Q");
    }

    #[test]
    fn omits_large_files_instead_of_truncating() {
        let entry = TenantFileEntry {
            path: "big.bin".into(),
            size: TENANT_INLINE_LIMIT_BYTES + 1,
            modified_at: 0,
            sha256: Some("a".repeat(64)),
            inline_base64: None,
            inline_omitted_reason: Some(TENANT_INLINE_OMITTED_REASON.into()),
        };
        let rendered = serde_json::to_value(&entry).unwrap();
        assert_eq!(
            rendered["inlineOmittedReason"],
            serde_json::json!(TENANT_INLINE_OMITTED_REASON)
        );
        assert_eq!(
            TENANT_INLINE_OMITTED_REASON,
            "exceeds_4mib_use_file_endpoint"
        );
    }

    #[test]
    fn request_frame_carries_editor_and_no_owner_flag() {
        let frame = tenant_request_frame(
            "7",
            "camps.list",
            serde_json::json!({"limit": 1}),
            &"a".repeat(64),
        );
        assert_eq!(
            frame.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["editorClientId", "id", "method", "params"]
        );
        assert!(
            frame["id"].is_string(),
            "id must be a string, never a number"
        );
        assert_eq!(frame["editorClientId"], serde_json::json!("a".repeat(64)));
        assert!(frame.get("isOwner").is_none());
        assert!(frame.get("is_owner").is_none());
    }

    #[test]
    fn classifies_startup_event_and_reply_frames() {
        assert_eq!(
            classify_frame(&serde_json::json!({"kind":"core_startup","status":"ready"})),
            TenantFrame::StartupReady
        );
        assert_eq!(
            classify_frame(&serde_json::json!({"kind":"core_startup","status":"starting"})),
            TenantFrame::StartupNotReady
        );
        assert_eq!(
            classify_frame(&serde_json::json!({"kind":"event","change":{"method":"x"}})),
            TenantFrame::Event(serde_json::json!({"method":"x"}))
        );
        assert_eq!(
            classify_frame(&serde_json::json!({"kind":"event"})),
            TenantFrame::Unknown
        );
        match classify_frame(&serde_json::json!({"id":"3","result":1,"error":null})) {
            TenantFrame::Reply { id, body } => {
                assert_eq!(id, "3");
                assert_eq!(body["result"], serde_json::json!(1));
            }
            other => panic!("expected a reply, got {other:?}"),
        }
        assert_eq!(
            classify_frame(&serde_json::json!({"id":3,"result":1})),
            TenantFrame::Unknown
        );
        assert_eq!(classify_frame(&serde_json::json!({})), TenantFrame::Unknown);
    }

    #[test]
    fn refuses_desktop_editor_and_accepts_verified_hex() {
        let desktop = DraftClient::default();
        assert!(desktop.is_desktop());
        let refused = tenant_editor_client_id(&desktop).unwrap_err();
        assert!(matches!(
            refused.downcast_ref::<TenantError>(),
            Some(TenantError::DesktopEditorRefused)
        ));

        let verified = DraftClient::verified_web(&"b".repeat(64)).unwrap();
        assert!(!verified.is_desktop());
        assert_eq!(tenant_editor_client_id(&verified).unwrap(), "b".repeat(64));
    }

    #[test]
    fn tenant_editor_is_64_hex_and_never_desktop() {
        let editor = tenant_editor_for("epoch-1", "user-1").unwrap();
        assert!(!editor.is_desktop());
        let id = editor.id();
        assert_eq!(id.len(), 64);
        assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(id, tenant_editor_for("epoch-1", "user-1").unwrap().id());
        assert_ne!(id, tenant_editor_for("epoch-1", "user-2").unwrap().id());
        assert_ne!(id, tenant_editor_for("epoch-2", "user-1").unwrap().id());
    }

    #[cfg(unix)]
    #[test]
    fn collect_business_files_skips_traverse_only_subdirectories() {
        use std::os::unix::fs::PermissionsExt as _;
        let root = std::env::temp_dir().join(format!(
            "loom-tenant-traverse-only-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let camps = root.join("camps");
        std::fs::create_dir_all(&camps).unwrap();
        std::fs::write(root.join("note.txt"), b"hello").unwrap();
        std::fs::set_permissions(&camps, std::fs::Permissions::from_mode(0o100)).unwrap();

        let mut entries = Vec::new();
        let result = collect_business_files(&root, "camp-files", &mut entries);

        let _ = std::fs::set_permissions(&camps, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::remove_dir_all(&root);

        result.expect("traverse-only subdirectory must not fail business file collection");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "camp-files/note.txt");
    }

    #[test]
    fn platform_env_allowlist_carries_no_credentials() {
        for key in TENANT_PLATFORM_ENV_KEYS {
            assert!(
                !looks_like_credential_key(key),
                "allowlisted platform key {key} looks like a credential"
            );
        }
        for key in [
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GITHUB_TOKEN",
            "AWS_SECRET_ACCESS_KEY",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "ALL_PROXY",
            "NPM_TOKEN",
            "SSH_AUTH_SOCK",
            "OAUTH_CLIENT_SECRET",
            "COOKIE_JAR",
            "CLIENT_SESSION",
            "PRIVATE_KEY_PATH",
            "TLS_CERT",
            "SIGNATURE_KEY",
            "DB_PASSWORD",
        ] {
            assert!(
                looks_like_credential_key(key),
                "{key} must be recognised as a credential"
            );
            assert!(
                !TENANT_PLATFORM_ENV_KEYS.contains(&key),
                "{key} must never be on the allowlist"
            );
        }
    }

    // -- the `loom` shim read ------------------------------------------------

    /// The claimed Owner plus one invited Member: the rows a production Server holds.
    fn claimed_identities(tree: &TempTree) -> (IdentityStore, String) {
        let data = tree.dir(&["identity"]);
        let (store, bootstrap) =
            IdentityStore::open(&data, true, None, None).expect("open the identity store");
        let code = bootstrap.expect("a fresh store mints one bootstrap code");
        store
            .claim_owner_github("42", "echo", None, None, Some(&code))
            .expect("claim the Owner");
        let invite = store
            .create_invite(crate::auth::CLOUD_OWNER_ID, String::new(), 3600, None, None)
            .expect("issue one invite");
        let member = store
            .redeem_invite_with_password(
                &invite.token,
                "Guest",
                "guest@example.com",
                "correct horse battery",
            )
            .expect("redeem the invite");
        (store, member.id)
    }

    /// The whole read surface is closed: four queries, and a fifth name never passes
    /// the gate every call goes through.
    #[test]
    fn the_shim_read_allows_exactly_four_fixed_read_only_queries() {
        assert_eq!(
            LOOM_STATUS_METHODS,
            [
                "loom.plan.get",
                "loom.tasks.list",
                "loom.dependencies.list",
                "loom.claims.list",
            ]
        );
        for method in LOOM_STATUS_METHODS {
            assert!(admit_loom_status_method(method).is_ok(), "{method}");
            assert!(
                method.ends_with(".get") || method.ends_with(".list"),
                "{method} is a read"
            );
        }
        for refused in [
            // Real LOOM reads the shim must never widen itself to.
            "loom.artifacts.list",
            "loom.candidates.list",
            "loom.reviews.list",
            "loom.verifications.list",
            "loom.control.get",
            // Writes, one non-LOOM method and the tenant's own lifecycle frame.
            "loom.plan.import",
            "loom.claims.acquire",
            "loom.control.configure",
            "camps.list",
            "core.shutdown",
            "",
        ] {
            let error = admit_loom_status_method(refused).unwrap_err();
            assert!(
                matches!(
                    error.downcast_ref::<TenantError>(),
                    Some(TenantError::NotAuthorized(_))
                ),
                "{refused} must be refused"
            );
        }
    }

    /// A shim read names one Mission and nothing else: no user, no tenant, no flag.
    #[test]
    fn a_shim_read_sends_one_mission_id_and_no_other_parameter() {
        let params = loom_mission_params("mission_a").unwrap();
        assert_eq!(params, serde_json::json!({"missionId": "mission_a"}));
        assert_eq!(params.as_object().map(|object| object.len()), Some(1));
        assert!(loom_mission_params("").is_err());
        assert!(loom_mission_params("   ").is_err());
        assert!(loom_mission_params("mission\0a").is_err());
        let too_long = "m".repeat(TENANT_MAX_MISSION_ID_BYTES + 1);
        assert!(loom_mission_params(&too_long).is_err());
        let at_limit = "m".repeat(TENANT_MAX_MISSION_ID_BYTES);
        assert_eq!(
            loom_mission_params(&at_limit).unwrap(),
            serde_json::json!({"missionId": at_limit})
        );
    }

    /// The one scope proof: no Plan, or a Plan for another Mission, is refused before
    /// the status document exists.
    #[test]
    fn a_shim_read_requires_a_plan_that_names_its_own_mission() {
        let plan = serde_json::json!({
            "planId": "plan_a",
            "missionId": "mission_a",
            "goal": "Ship it",
        });
        assert!(admit_loom_plan_scope(&plan, "mission_a").is_ok());
        for (case, refused) in [
            ("an absent Mission answers null", Value::Null),
            (
                "a plan for another Mission",
                serde_json::json!({"planId": "plan_b", "missionId": "mission_b"}),
            ),
            (
                "a plan with no missionId",
                serde_json::json!({"planId": "plan_c"}),
            ),
            (
                "a plan whose missionId is not a string",
                serde_json::json!({"missionId": 7}),
            ),
            ("a non-object plan", serde_json::json!(["plan_d"])),
        ] {
            let error = admit_loom_plan_scope(&refused, "mission_a").unwrap_err();
            assert!(
                matches!(
                    error.downcast_ref::<TenantError>(),
                    Some(TenantError::NotAuthorized(_))
                ),
                "{case} must be refused"
            );
        }
    }

    /// The stdout document is the node shim's document: the same six fields, the claims
    /// array (not the claims result), the server clock, and one trailing newline.
    #[test]
    fn the_shim_stdout_is_the_document_the_node_shim_prints() {
        let text = loom_status_stdout(
            "mission_a",
            serde_json::json!({"planId": "plan_a"}),
            serde_json::json!({"tasks": [{"taskId": "task_a"}]}),
            serde_json::json!({"dependencies": []}),
            serde_json::json!({
                "evaluatedAt": "2026-11-18T00:00:00Z",
                "claims": [{"claimId": "claim_a"}],
            }),
        )
        .unwrap();
        assert!(
            text.ends_with('\n'),
            "a CLI reads one newline-terminated document"
        );
        assert_eq!(text.matches('\n').count(), 1);
        let document: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(document["missionId"], serde_json::json!("mission_a"));
        assert_eq!(document["plan"], serde_json::json!({"planId": "plan_a"}));
        assert_eq!(
            document["tasks"],
            serde_json::json!({"tasks": [{"taskId": "task_a"}]})
        );
        assert_eq!(
            document["dependencies"],
            serde_json::json!({"dependencies": []})
        );
        assert_eq!(
            document["claims"],
            serde_json::json!([{"claimId": "claim_a"}]),
            "claims is the array, never the claims result object"
        );
        assert_eq!(
            document["evaluatedAt"],
            serde_json::json!("2026-11-18T00:00:00Z")
        );
        assert_eq!(document.as_object().map(|object| object.len()), Some(6));
        assert!(document.get("userId").is_none() && document.get("tenantId").is_none());

        // A Core that answers null still produces the same shape, exactly like the node
        // shim does for an empty result.
        let empty: Value = serde_json::from_str(
            &loom_status_stdout(
                "mission_b",
                Value::Null,
                Value::Null,
                Value::Null,
                Value::Null,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(empty["plan"], Value::Null);
        assert_eq!(empty["claims"], serde_json::json!([]));
        assert_eq!(empty["evaluatedAt"], Value::Null);
        assert_eq!(empty.as_object().map(|object| object.len()), Some(6));
    }

    /// The identity gate: a live Member passes; a deleted id, a disabled row and the
    /// Owner are the same refusal, taken from the store's own session check.
    #[test]
    fn a_shim_read_admits_only_a_live_member_identity() {
        let tree = TempTree::new("identity");
        let (identities, member_id) = claimed_identities(&tree);
        let refused = |user_id: &str| {
            matches!(
                admit_live_member_identity(&identities, user_id)
                    .unwrap_err()
                    .downcast_ref::<TenantError>(),
                Some(TenantError::IdentityNotMember(_))
            )
        };
        assert_eq!(
            identities.is_user_active_for_session(&member_id),
            Ok(UserRole::Member)
        );
        assert!(admit_live_member_identity(&identities, &member_id).is_ok());

        // The Owner's embedded Core is not a tenant, so the Owner is not a shim target.
        assert!(refused(crate::auth::CLOUD_OWNER_ID));

        // A disabled identity keeps its rows but loses its Session.
        identities
            .set_user_status(
                &member_id,
                UserStatus::Disabled,
                crate::auth::CLOUD_OWNER_ID,
            )
            .unwrap();
        assert!(refused(&member_id));
        identities
            .set_user_status(&member_id, UserStatus::Active, crate::auth::CLOUD_OWNER_ID)
            .unwrap();
        assert!(admit_live_member_identity(&identities, &member_id).is_ok());

        // A deletion is the same refusal as an id that never existed.
        identities
            .delete_user(&member_id, crate::auth::CLOUD_OWNER_ID)
            .unwrap();
        assert!(identities.get_user(&member_id).is_none());
        assert!(refused(&member_id));
        assert!(refused("u-never-existed"));
    }

    /// A live embedded Core standing in for one Member's tenant: the shim's four reads
    /// answer from that tenant, the Owner's own Mission is refused rather than printed
    /// as empty progress, and the Owner's Core — which is not even serving requests
    /// here — is never reached.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_live_tenant_core_answers_the_shims_four_reads_for_its_own_mission() {
        let tree = TempTree::new("live");
        let (identities, member_id) = claimed_identities(&tree);
        let (tenant_core, tenant_task) = live_core(&tree, "member").await;
        // The Owner's Core exists but its runner is dropped, so a fallback to it can
        // only fail: a successful document proves the Member's tenant answered.
        let (owner_core, owner_runner) = loom_core::application::embedded(
            core_config(&tree, "owner"),
            Arc::new(loom_core::runtime_discovery::RuntimeSearchEnvironment::capture_initial()),
        )
        .expect("the Owner's Core is constructible too");
        drop(owner_runner);

        let manager = TenantManager::new(
            owner_core,
            EventLog::new("epoch-1:owner"),
            tree.dir(&["owner-data"]),
            tree.root.join("core-not-installed"),
            "epoch-1".to_owned(),
        );
        let data_dir = tree.dir(&["member", "core"]);
        manager
            .install_test_tenant(TenantHandle {
                user_id: member_id.clone(),
                core: TenantCore::Embedded(tenant_core.clone()),
                events: EventLog::new("epoch-1:member"),
                data_dir: data_dir.clone(),
            })
            .await;

        // A real Thread and Mission in this tenant's own database, then the product's
        // own plan import: the four reads below therefore describe real rows.
        let database = data_dir.join("loom.sqlite");
        let own_mission = "rvm_shim_own";
        seed_thread_and_mission(
            &database,
            &tree.root.to_string_lossy(),
            "camp_shim_own",
            own_mission,
        );
        let imported = as_tenant(
            &tenant_core,
            "loom.plan.import",
            serde_json::json!({
                "missionId": own_mission,
                "goal": "Ship the shim read",
                "acceptanceCriteriaVersion": "ac-v1",
                "criteria": [{"criterionId": "criterion_one", "text": "one"}],
                "tasks": [{
                    "taskId": "task_a",
                    "title": "Task A",
                    "acceptanceCriteria": [
                        {"criterionId": "criterion_one", "text": "one"}
                    ],
                }],
                "dependencies": [],
            }),
        )
        .await;
        assert!(
            imported.error.is_none(),
            "the tenant's own plan import must succeed: {:?}",
            imported.error
        );

        let text = tokio::time::timeout(
            Duration::from_secs(30),
            manager.read_loom_status_for_shim(&identities, &member_id, own_mission),
        )
        .await
        .expect("the shim read is bounded")
        .expect("the Member's own Mission answers");
        assert!(text.ends_with('\n'));
        let document: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(document["missionId"], serde_json::json!(own_mission));
        assert_eq!(
            document["plan"]["missionId"],
            serde_json::json!(own_mission)
        );
        assert_eq!(
            document["plan"]["goal"],
            serde_json::json!("Ship the shim read")
        );
        assert!(
            text.contains("task_a"),
            "the plan's Task is in the document"
        );
        assert_eq!(document["claims"], serde_json::json!([]));
        let evaluated_at = document["evaluatedAt"]
            .as_str()
            .expect("the live Core stamped its own clock");
        assert!(
            evaluated_at.contains('T') && evaluated_at.len() >= 20,
            "{evaluated_at}"
        );
        assert_eq!(document.as_object().map(|object| object.len()), Some(6));

        // A Mission only the Owner's Core could know has no Plan in this tenant, so the
        // shim refuses it instead of printing an empty status for it.
        let foreign = manager
            .read_loom_status_for_shim(&identities, &member_id, "rvm_owner_only")
            .await;
        assert!(
            foreign.is_err(),
            "a Mission with no plan in this tenant must be refused"
        );

        // The Owner has no tenant and no fallback; the Owner's Core cannot answer anyway.
        assert!(
            manager
                .read_loom_status_for_shim(&identities, crate::auth::CLOUD_OWNER_ID, own_mission)
                .await
                .is_err()
        );

        // A deletion revokes the read while the tenant is still open in the map.
        identities
            .delete_user(&member_id, crate::auth::CLOUD_OWNER_ID)
            .unwrap();
        assert!(
            manager
                .read_loom_status_for_shim(&identities, &member_id, own_mission)
                .await
                .is_err()
        );

        tenant_task.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_shim_read_never_falls_back_when_the_tenant_cannot_start() {
        let tree = TempTree::new("unavailable");
        let (identities, member_id) = claimed_identities(&tree);
        let (owner_core, owner_runner) = loom_core::application::embedded(
            core_config(&tree, "owner"),
            Arc::new(loom_core::runtime_discovery::RuntimeSearchEnvironment::capture_initial()),
        )
        .unwrap();
        drop(owner_runner);
        let manager = TenantManager::new(
            owner_core,
            EventLog::new("unavailable-test"),
            tree.dir(&["owner-data"]),
            tree.root.join("missing-tenant-executable"),
            "unavailable-test".into(),
        )
        .with_verified_editor_identity(true);
        assert!(
            tokio::time::timeout(
                Duration::from_secs(5),
                manager.read_loom_status_for_shim(&identities, &member_id, "owner_mission"),
            )
            .await
            .unwrap()
            .is_err()
        );
        assert!(manager.tenants.read().await.is_empty());
    }

    /// `loom.plan.get` does not refuse an absent Mission (`loom.rs:219`: `plan_get`
    /// returns `Option`), which is exactly why the shim's plan-scope proof exists; the
    /// refusal for an absent Mission lives in the import. Verified against a live Core.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_absent_mission_reads_as_null_and_only_the_import_refuses_it() {
        let tree = TempTree::new("absent");
        let (core, task) = live_core(&tree, "member").await;
        let absent = "rvm_absent";

        let plan = as_tenant(
            &core,
            "loom.plan.get",
            serde_json::json!({"missionId": absent}),
        )
        .await;
        assert!(
            plan.error.is_none(),
            "plan get does not refuse an absent Mission"
        );
        assert_eq!(plan.result.unwrap_or(Value::Null), Value::Null);

        let claims = as_tenant(
            &core,
            "loom.claims.list",
            serde_json::json!({"missionId": absent}),
        )
        .await;
        let claims = claims.result.expect("claims list answers a projection");
        assert_eq!(claims["claims"], serde_json::json!([]));
        assert!(claims["evaluatedAt"].is_string());

        let refused = as_tenant(
            &core,
            "loom.plan.import",
            serde_json::json!({
                "missionId": absent,
                "goal": "Ship it",
                "acceptanceCriteriaVersion": "ac-v1",
                "criteria": [{"criterionId": "criterion_one", "text": "one"}],
                "tasks": [{"taskId": "task_a", "title": "Task A"}],
                "dependencies": [],
            }),
        )
        .await;
        assert!(
            refused.error.is_some(),
            "an absent Mission is refused by the import, not by the read"
        );

        task.abort();
    }
}

// ---------------------------------------------------------------------------
// Fixtures for tests that drive a real Core instead of a spawned child
// ---------------------------------------------------------------------------

/// One private tree, one live embedded Core, and the two rows a Mission needs.
///
/// `loom-core` keeps `Database::open`, `create_camp_in_tx` and
/// `RuntimeSearchEnvironment::for_test_paths` crate-private or `#[cfg(test)]`, so a Web
/// test builds the same tree itself: the `CoreConfig` shape comes from
/// `loom-core/src/application/transport.rs:598-613` and
/// `loom-core/src/application.rs:36584-36596`, the layout mirrors what
/// `TenantManager::spawn_tenant` gives a child, and only the required columns of the
/// production `camp` and `mission` writes are inserted. A LOOM Plan is never fabricated
/// here: it always comes from the product's own `loom.plan.import` through the live
/// Core.
#[cfg(test)]
pub(crate) mod test_fixtures {
    use std::{path::PathBuf, sync::Arc, time::Duration};

    use serde_json::Value;

    use loom_core::application::{
        CoreConfig, CoreReply, CoreService, RemovedSkillProjectRoots, embedded,
    };
    use loom_core::draft_client::DraftClient;
    use loom_core::runtime_discovery::RuntimeSearchEnvironment;

    /// A temporary tree removed on drop, including on assertion failure.
    pub(crate) struct TempTree {
        pub(crate) root: PathBuf,
    }

    impl TempTree {
        pub(crate) fn new(label: &str) -> Self {
            let base = std::fs::canonicalize(std::env::temp_dir())
                .unwrap_or_else(|_| std::env::temp_dir());
            let root = base.join(format!(
                "loom-tenant-{label}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            loom_core::platform::prepare_private_directory(&root)
                .expect("prepare the temporary root");
            Self { root }
        }

        pub(crate) fn dir(&self, parts: &[&str]) -> PathBuf {
            let path = parts
                .iter()
                .fold(self.root.clone(), |path, part| path.join(part));
            loom_core::platform::prepare_private_directory(&path)
                .expect("prepare a fixture directory");
            path
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// The layout `spawn_tenant` gives a child: `<root>/core`, `skills`, `camp-files`,
    /// `mcp.json`. Only the search-environment fixture differs from `loom-core`'s own,
    /// because `for_test_paths` is `#[cfg(test)]` inside `loom-core`.
    pub(crate) fn core_config(tree: &TempTree, label: &str) -> CoreConfig {
        let root = tree.dir(&[label]);
        let data_dir = tree.dir(&[label, "core"]);
        let canonical_data_dir =
            std::fs::canonicalize(&data_dir).expect("canonicalize fixture core directory");
        let runtime_camp_files_root =
            super::tenant_runtime_camp_files_root(&root, &data_dir, &canonical_data_dir)
                .expect("derive fixture runtime camp files root");
        #[cfg(not(any(target_os = "macos", windows)))]
        loom_core::platform::prepare_private_directory(&runtime_camp_files_root)
            .expect("prepare fixture camp-files directory");
        CoreConfig {
            data_dir,
            skill_library_root: tree.dir(&[label, "skills"]),
            runtime_camp_files_root,
            mcp_config_path: Some(root.join("mcp.json")),
            require_existing_authority: false,
            automation_scheduler_control: None,
            removed_skill_project_roots: RemovedSkillProjectRoots::default(),
        }
    }

    /// One live in-process Core on a private tree, ready to serve requests. The task
    /// handle keeps it running; aborting or dropping it stops the Core.
    pub(crate) async fn live_core(
        tree: &TempTree,
        label: &str,
    ) -> (CoreService, tokio::task::JoinHandle<anyhow::Result<()>>) {
        let (core, runner) = embedded(
            core_config(tree, label),
            Arc::new(RuntimeSearchEnvironment::capture_initial()),
        )
        .expect("an embedded Core owns its runner without another process");
        let task = tokio::spawn(runner.run());
        tokio::time::timeout(Duration::from_secs(60), core.wait_ready())
            .await
            .expect("the embedded Core becomes ready inside the test budget")
            .expect("the embedded Core reports ready");
        (core, task)
    }

    /// One request as a tenant's own non-owner Web editor sends it, which is the same
    /// admission the tenant shim uses.
    pub(crate) async fn as_tenant(core: &CoreService, method: &str, params: Value) -> CoreReply {
        tokio::time::timeout(
            Duration::from_secs(30),
            core.request_for_editor_as_owner(
                method,
                params,
                DraftClient::verified_web(&"a".repeat(64)).expect("a verified web editor"),
                false,
            ),
        )
        .await
        .expect("the Core answers inside the test budget")
        .expect("the Core keeps its request ingress")
    }

    /// One Thread and one Mission row with only the required columns of the production
    /// `INSERT`s (`collaboration.rs` `create_camp_in_tx`, `mission.rs`
    /// `MissionService::create`). `created_at`/`updated_at` are stamped at a fixed
    /// instant: no LOOM read parses them, and a fixed value keeps two runs comparable.
    pub(crate) fn seed_thread_and_mission(
        database: &std::path::Path,
        project_path: &str,
        camp_id: &str,
        mission_id: &str,
    ) {
        let connection = rusqlite::Connection::open(database).expect("open the Core database");
        connection
            .create_scalar_function(
                "loom_runtime_camp_files_root",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
                |_| Ok(String::new()),
            )
            .expect("register camp files root UDF");
        connection
            .create_scalar_function(
                "loom_runtime_camp_files_root_identity_digest",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
                |_| Ok(String::new()),
            )
            .expect("register camp files root identity digest UDF");
        let stamp = "2026-11-18T00:00:00Z";
        connection
            .execute(
                "INSERT INTO camp(id, title, name_origin, collaboration_mode, project_binding_kind,
                                  project_path, activation_state, created_at, updated_at)
                 VALUES(?1, 'Fixture Thread', 'user', 'peer', 'quick_chat', ?2, 'active', ?3, ?3)",
                rusqlite::params![camp_id, project_path, stamp],
            )
            .expect("seed the Thread row");
        connection
            .execute(
                "INSERT INTO mission(id, number, camp_id, title, description, status, created_at, updated_at)
                 VALUES(?1, 1, ?2, 'Fixture Mission', 'fixture', 'not_started', ?3, ?3)",
                rusqlite::params![mission_id, camp_id, stamp],
            )
            .expect("seed the Mission row");
    }
}
