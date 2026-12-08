//! Workspace discovery and the tenant workspace boundary.
//!
//! Two callers share this module and they are deliberately different:
//!
//! * The **Owner** browses the Host machine. That path is unchanged: an omitted
//!   path starts at the account home, drives are listed, and Core's existing
//!   inspect/validate/create remain the business authority. Browsing is bounded
//!   discovery, not a directory grant.
//! * A **Member** browses exactly one tree, its own
//!   `<users>/<id>/workspaces`. The tree is derived from the Session, never from
//!   the body; absolute paths, `..`, drive/UNC prefixes, symlinks, junctions and
//!   reparse points are refused by [`tenants::resolve_tenant_workspace_path`].
//!   Its `inspect` answer is computed here without spawning a process, because
//!   Core's `workspaces.inspect` runs `git rev-parse` against a repository the
//!   member controls — and a `.git` config can name helpers, filters and
//!   fsmonitor hooks. Nothing in a member-controlled repository is allowed to
//!   become native execution.
//!
//! Every path-bearing Core call that a member can reach is normalized by
//! [`validate_member_workspace_params`], and the Host repeats that validation in
//! its own `tenant-core` process before Core sees the request.

use crate::{WebState, error};
use anyhow::{Context, Result, ensure};
use axum::{
    Extension, Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{Read as _, Write as _},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use crate::auth::Session;
use crate::tenants;

const WORKSPACE_BROWSE_TIMEOUT: Duration = Duration::from_secs(15);
/// One page of directory children: the same bounds the Owner picker always used.
const WORKSPACE_PAGE_DIRECTORIES: usize = 256;
const WORKSPACE_PAGE_SCAN: usize = 4096;
const WORKSPACE_MAX_OFFSET: usize = 1_000_000;
/// A member file read or write is one bounded payload, never a stream.
const MEMBER_FILE_LIMIT_BYTES: u64 = 1024 * 1024;
/// Base64 of [`MEMBER_FILE_LIMIT_BYTES`] stays under the route's 2 MiB JSON limit.
const MEMBER_BASE64_LIMIT_BYTES: usize = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Owner and member browsing
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Browse {
    path: Option<PathBuf>,
    #[serde(default)]
    offset: usize,
}

/// Authenticated browsing. The trusted Session decides which tree is reachable;
/// no body field can select a tenant, a root or a Core.
pub async fn browse(
    State(state): State<WebState>,
    session: Option<Extension<Arc<Session>>>,
    Json(body): Json<Browse>,
) -> Response {
    let Ok(_permit) = state.requests.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    if body.offset > WORKSPACE_MAX_OFFSET {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    let Some(session) = session.map(|Extension(session)| session) else {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    };
    let Some(user_id) = crate::session_tenant_key(&session) else {
        return browse_owner(body).await;
    };
    let Ok(root) = state.tenants.workspace_root_dir(user_id) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable");
    };
    browse_member(root, body).await
}

async fn browse_owner(body: Browse) -> Response {
    let path = body.path.unwrap_or_else(|| {
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
    });
    if !path.is_absolute() {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    let result = tokio::time::timeout(WORKSPACE_BROWSE_TIMEOUT, async {
        let path = tokio::fs::canonicalize(path).await?;
        let (directories, next_offset) = read_directories(&path, body.offset, true, |_| true).await?;
        let mut roots = Vec::new();
        #[cfg(windows)]
        for drive in b'A'..=b'Z' {
            let root = format!("{}:\\", char::from(drive));
            if tokio::fs::metadata(&root).await.is_ok_and(|meta| meta.is_dir()) { roots.push(root); }
        }
        #[cfg(not(windows))]
        roots.push("/".to_owned());
        Ok::<_, std::io::Error>(json!({"projectPath":path, "name":path.file_name().unwrap_or(path.as_os_str()).to_string_lossy(), "parentPath":path.parent(), "roots":roots, "directories":directories, "nextOffset":next_offset}))
    }).await;
    match result {
        Ok(Ok(listing)) => Json(listing).into_response(),
        Ok(Err(_)) => error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
        Err(_) => error(StatusCode::GATEWAY_TIMEOUT, "workspace_unavailable"),
    }
}

async fn browse_member(root: PathBuf, body: Browse) -> Response {
    let requested = body.path.clone().unwrap_or_else(|| root.clone());
    // Resolve before touching the disk, and only inside this tenant's tree.
    let Ok(target) = tenants::resolve_tenant_workspace_path(&root, &requested) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    let Ok(canonical_root) = tenants::admit_tenant_workspace_root(&root) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable");
    };
    let result = tokio::time::timeout(WORKSPACE_BROWSE_TIMEOUT, async {
        if !tokio::fs::metadata(&target).await?.is_dir() {
            return Err(std::io::Error::other("workspace is not a directory"));
        }
        // A member sees only real directories, listed through a held no-follow handle on
        // the admitted directory: a link or junction below the root is never offered as
        // a way out of it.
        let anchor = WorkspaceAnchor::open(&root, &target)
            .map_err(|_| std::io::Error::other("workspace anchor is unavailable"))?;
        let (directories, next_offset) =
            tokio::task::spawn_blocking(move || read_anchored_directories(&anchor, body.offset))
                .await
                .map_err(std::io::Error::other)??;
        let parent = if target == canonical_root {
            Value::Null
        } else {
            match target.parent() {
                Some(parent) if parent.starts_with(&canonical_root) => json!(parent),
                _ => Value::Null,
            }
        };
        Ok::<_, std::io::Error>(json!({
            "projectPath": target,
            "name": target.file_name().unwrap_or(target.as_os_str()).to_string_lossy(),
            "parentPath": parent,
            // A member's roots are its own tree. Host drives are never listed.
            "roots": [canonical_root],
            "directories": directories,
            "nextOffset": next_offset,
        }))
    })
    .await;
    match result {
        Ok(Ok(listing)) => Json(listing).into_response(),
        Ok(Err(_)) => error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
        Err(_) => error(StatusCode::GATEWAY_TIMEOUT, "workspace_unavailable"),
    }
}

/// One bounded page of child directories read through a held directory handle. Every
/// entry is inspected through the anchored address, so an entry swapped in after the
/// listing still cannot leave the tenant tree.
pub(crate) fn read_anchored_directories(
    anchor: &WorkspaceAnchor,
    offset: usize,
) -> std::io::Result<(Vec<Value>, Option<usize>)> {
    let entries = std::fs::read_dir(&anchor.address)?;
    let mut index = 0;
    let mut directories = Vec::new();
    let mut next_offset = None;
    for entry in entries {
        let entry = entry?;
        index += 1;
        if index <= offset {
            continue;
        }
        let name = entry.file_name();
        if std::fs::symlink_metadata(anchor.io_child(&name))
            .is_ok_and(|metadata| metadata.is_dir() && !rejects_link(&metadata))
        {
            directories.push(json!({
                "name": name.to_string_lossy(),
                "projectPath": anchor.logical_child(&name),
            }));
        }
        if directories.len() == WORKSPACE_PAGE_DIRECTORIES || index - offset == WORKSPACE_PAGE_SCAN
        {
            next_offset = Some(index);
            break;
        }
    }
    Ok((directories, next_offset))
}

/// One bounded page of child directories. `admit` is the only difference between
/// the Owner listing and a member listing.
async fn read_directories(
    path: &Path,
    offset: usize,
    follow_links: bool,
    admit: impl Fn(&std::fs::Metadata) -> bool,
) -> std::io::Result<(Vec<Value>, Option<usize>)> {
    let mut entries = tokio::fs::read_dir(path).await?;
    let mut index = 0;
    let mut directories = Vec::new();
    let mut next_offset = None;
    while let Some(entry) = entries.next_entry().await? {
        index += 1;
        if index <= offset {
            continue;
        }
        let metadata = if follow_links {
            tokio::fs::metadata(entry.path()).await
        } else {
            tokio::fs::symlink_metadata(entry.path()).await
        };
        if let Ok(metadata) = metadata
            && metadata.is_dir()
            && admit(&metadata)
        {
            directories.push(
                json!({"name":entry.file_name().to_string_lossy(), "projectPath":entry.path()}),
            );
        }
        if directories.len() == WORKSPACE_PAGE_DIRECTORIES || index - offset == WORKSPACE_PAGE_SCAN
        {
            next_offset = Some(index);
            break;
        }
    }
    Ok((directories, next_offset))
}

// ---------------------------------------------------------------------------
// The member boundary applied to Core parameters
// ---------------------------------------------------------------------------

/// Rewrites every workspace path a member's Core call carries into a canonical
/// path inside `root` (that member's own `workspaces` directory), and refuses any
/// path that leaves it.
///
/// This runs twice on purpose: once in the gateway before `/request` dispatches,
/// and once inside the Host's own `tenant-core` process before Core sees the
/// frame. The method set is closed — a method not named here carries no workspace
/// path, and the admission gate upstream already decided whether it may run at
/// all. A named method with a malformed shape is refused, never guessed at.
pub fn validate_member_workspace_params(
    root: &Path,
    method: &str,
    params: &mut Value,
) -> Result<()> {
    match method {
        "workspaces.inspect" | "workspaces.validate" => {
            let path = single_workspace_path(params)?;
            let resolved = existing_workspace_directory(root, Path::new(&path))?;
            set_workspace_path(params, &resolved)
        }
        // `threads.create`/`camps.create` bind a Camp to a real directory. An absent
        // or null `workspace` is Quick Chat, where Core substitutes its own
        // `data_dir/quick-chat` child and the caller's text is discarded.
        "threads.create" | "camps.create" => {
            let workspace = {
                let object = params
                    .as_object()
                    .context("member create params must be an object")?;
                match object.get("workspace") {
                    None | Some(Value::Null) => return Ok(()),
                    Some(Value::Object(workspace)) => workspace.clone(),
                    Some(_) => anyhow::bail!("workspace must be an object or null"),
                }
            };
            let project = workspace
                .get("projectPath")
                .and_then(Value::as_str)
                .context("workspace.projectPath is required")?;
            let resolved = existing_workspace_directory(root, Path::new(project))?;
            let resolved = workspace_path_text(&resolved)?;
            params["workspace"]["projectPath"] = json!(resolved);
            Ok(())
        }
        // `missions.create` carries the same directory binding one level deeper.
        // Core refuses a `directory` binding whose path it had to change, so the
        // rewritten value must already be canonical.
        "missions.create" => {
            let (kind, project) = {
                let object = params
                    .as_object()
                    .context("missions.create params must be an object")?;
                let Some(command) = object.get("command").and_then(Value::as_object) else {
                    return Ok(());
                };
                let kind = command
                    .get("projectBindingKind")
                    .and_then(Value::as_str)
                    .unwrap_or("quick_chat")
                    .to_owned();
                (
                    kind,
                    command
                        .get("projectPath")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                )
            };
            match kind.as_str() {
                // Quick Chat: Core replaces the caller path with its own data-dir child.
                "quick_chat" => Ok(()),
                "directory" => {
                    let project = project.context("directory binding requires projectPath")?;
                    let resolved = existing_workspace_directory(root, Path::new(&project))?;
                    let resolved = workspace_path_text(&resolved)?;
                    params["command"]["projectPath"] = json!(resolved);
                    Ok(())
                }
                _ => anyhow::bail!("projectBindingKind is not a supported binding"),
            }
        }
        _ => Ok(()),
    }
}

fn single_workspace_path(params: &Value) -> Result<String> {
    let object = params
        .as_object()
        .context("member workspace params must be an object")?;
    ensure!(
        object.len() == 1,
        "member workspace params carry exactly one field"
    );
    object
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .context("path is required")
}

fn set_workspace_path(params: &mut Value, resolved: &Path) -> Result<()> {
    let text = workspace_path_text(resolved)?;
    params["path"] = json!(text);
    Ok(())
}

fn workspace_path_text(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .context("workspace path is not valid Unicode")
}

/// A workspace a Core operation may bind to: inside `root`, canonical, an existing
/// directory, and never Git metadata itself (Core refuses that too).
fn existing_workspace_directory(root: &Path, requested: &Path) -> Result<PathBuf> {
    let resolved = resolve_workspace_path(root, requested)?;
    let metadata = std::fs::symlink_metadata(&resolved)
        .with_context(|| format!("workspace is unavailable: {}", resolved.display()))?;
    ensure!(metadata.is_dir(), "workspace is not a directory");
    ensure!(
        resolved.file_name().and_then(|name| name.to_str()) != Some(".git"),
        "Git metadata is not a workspace"
    );
    // Core compares a Web binding to its own canonical spelling, including
    // Windows' verbatim volume prefix. Validation above preserved link evidence.
    let canonical = std::fs::canonicalize(&resolved).context("workspace is unavailable")?;
    ensure!(
        canonical.starts_with(tenants::admit_tenant_workspace_root(root)?),
        "outside tenant workspace"
    );
    tenants::resolve_tenant_workspace_path(root, &canonical)?;
    Ok(canonical)
}

fn resolve_workspace_path(root: &Path, requested: &Path) -> Result<PathBuf> {
    tenants::resolve_tenant_workspace_path(root, requested)
}

/// One opened member file: this descriptor-based walk (Loom Core's shared, already
/// native `openat`/handle-traversal helper) never follows a link at any component,
/// so a path replaced after the checks cannot redirect the read.
fn open_member_file(path: &Path) -> Result<std::fs::File> {
    loom_core::local_attachment_snapshot::open_resolved_file_without_following(path)
}

// ---------------------------------------------------------------------------
// Member-only workspace content handlers
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspacePath {
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkspace {
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteWorkspaceFile {
    path: PathBuf,
    content_base64: String,
    #[serde(default)]
    mode: Option<WriteMode>,
}

/// `create` (default) never replaces an existing file; `replace` publishes a new
/// file over an existing one. There is no append and no in-place overwrite.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WriteMode {
    Create,
    Replace,
}

/// Resolves the calling member's own workspace root, or refuses the request.
/// The Owner keeps its existing surfaces: these handlers never widen the Owner's
/// filesystem authority, so an Owner Session is refused explicitly rather than
/// being served by a member rule.
fn member_workspace(
    state: &WebState,
    session: Option<Extension<Arc<Session>>>,
) -> std::result::Result<PathBuf, (StatusCode, &'static str)> {
    let session = session
        .map(|Extension(session)| session)
        .ok_or((StatusCode::UNAUTHORIZED, "session_required"))?;
    let Some(user_id) = crate::session_tenant_key(&session) else {
        return Err((StatusCode::FORBIDDEN, "owner_unchanged"));
    };
    state
        .tenants
        .workspace_root_dir(user_id)
        .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "tenant_unavailable"))
}

// ---------------------------------------------------------------------------
// Anchored directory handles: the parent-swap fix
// ---------------------------------------------------------------------------

/// A held, no-follow handle chain from the tenant root down to one directory.
///
/// Creating, replacing, listing and reading through an anchor are bound to the
/// directory that was actually admitted, not to a path that is looked up again:
///
/// * Linux: every ancestor is opened `O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC` and children
///   are addressed through `/proc/self/fd/<fd>/<leaf>`, so a component swapped after
///   admission cannot redirect the operation.
/// * Windows: every ancestor is opened with `FILE_FLAG_OPEN_REPARSE_POINT` and a share
///   mode that excludes delete/rename, so the directory cannot be replaced while it is
///   anchored; the pinned path is then safe to use.
/// * Any other target refuses mutation instead of pretending.
///
/// This is a boundary against *path* replacement. It is not an OS sandbox: a process
/// already running as this OS user can still write wherever that user can.
pub(crate) struct WorkspaceAnchor {
    /// Kept alive for the whole operation; dropping them releases the anchors.
    #[allow(dead_code)]
    handles: Vec<std::fs::File>,
    /// The admitted directory as the caller named it (used in responses).
    logical: PathBuf,
    /// The same directory addressed for I/O (`/proc/self/fd/<fd>` on Linux).
    address: PathBuf,
}

impl WorkspaceAnchor {
    /// Walks from the filesystem/volume root down to `directory`, opening one child at
    /// a time through the *held* parent:
    ///
    /// * Linux: after each open the current address becomes `/proc/self/fd/<fd>`, so the
    ///   next child is resolved by the kernel relative to that held descriptor, not by a
    ///   fresh lookup of a full path. A parent swapped for a link after an earlier check
    ///   cannot redirect the next open, and `O_NOFOLLOW` refuses a link at the child.
    /// * Windows: the volume root is opened first, then each child by its pinned path
    ///   while the parent handle is held with a share mode that excludes delete/rename,
    ///   so no ancestor can be replaced between two opens.
    ///
    /// `directory` must already be an absolute, normalized path; the caller admits the
    /// tenant root first, and this walk refuses any link/junction/reparse it meets.
    pub(crate) fn open(root: &Path, directory: &Path) -> Result<Self> {
        // The tenant root is admitted here too, so a swapped `users/<id>` junction is
        // refused before a single handle is taken.
        let canonical_root = tenants::admit_tenant_workspace_root(root)?;
        anyhow::ensure!(
            directory.is_absolute(),
            "workspace directory is not absolute"
        );
        let mut current: PathBuf = PathBuf::new();
        let mut names = Vec::new();
        for component in directory.components() {
            match component {
                std::path::Component::Prefix(_prefix) => {
                    #[cfg(windows)]
                    current.push(_prefix.as_os_str());
                    #[cfg(not(windows))]
                    anyhow::bail!("workspace path has an unexpected volume prefix");
                }
                std::path::Component::RootDir => {
                    current.push(component.as_os_str());
                }
                std::path::Component::Normal(name) => names.push(name.to_os_string()),
                std::path::Component::CurDir | std::path::Component::ParentDir => {
                    anyhow::bail!("workspace directory is not normalized")
                }
            }
        }
        anyhow::ensure!(
            current.is_absolute() && !names.is_empty(),
            "workspace directory has no path below the volume root"
        );
        let mut handles = Vec::with_capacity(names.len() + 1);
        // The volume/filesystem root itself is opened by name: it is the one node that
        // cannot be swapped, and it is the start of the chain.
        handles.push(open_directory_handle(&current)?);
        for name in &names {
            let next = current.join(name);
            handles.push(open_directory_handle(&next)?);
            #[cfg(target_os = "linux")]
            {
                use std::os::fd::AsRawFd as _;
                let handle = handles
                    .last()
                    .context("workspace anchor has no directory handle")?;
                current = PathBuf::from(format!("/proc/self/fd/{}", handle.as_raw_fd()));
            }
            #[cfg(not(target_os = "linux"))]
            {
                current = next;
            }
        }
        // Containment is re-proved on the directory that was actually anchored.
        anyhow::ensure!(
            directory.starts_with(root) || directory.starts_with(&canonical_root),
            "workspace directory is outside the tenant root"
        );
        Ok(Self {
            handles,
            logical: directory.to_path_buf(),
            address: current,
        })
    }

    fn logical_child(&self, name: &std::ffi::OsStr) -> PathBuf {
        self.logical.join(name)
    }

    fn io_child(&self, name: &std::ffi::OsStr) -> PathBuf {
        self.address.join(name)
    }
}

/// Mutations shared by the HTTP handlers and the isolation regression tests.
pub(crate) fn create_anchored_directory(
    anchor: &WorkspaceAnchor,
    leaf: &std::ffi::OsStr,
) -> std::io::Result<()> {
    validate_leaf(leaf)?;
    std::fs::create_dir(anchor.io_child(leaf))?;
    match std::fs::symlink_metadata(anchor.io_child(leaf)) {
        Ok(metadata) if metadata.is_dir() && !rejects_link(&metadata) => Ok(()),
        _ => Err(std::io::Error::other("workspace create was redirected")),
    }
}

pub(crate) fn write_anchored_file(
    anchor: &WorkspaceAnchor,
    leaf: &std::ffi::OsStr,
    bytes: &[u8],
    create: bool,
) -> std::io::Result<()> {
    validate_leaf(leaf)?;
    let temporary =
        std::ffi::OsString::from(format!(".loom-write-{}.tmp", uuid::Uuid::new_v4().simple()));
    let write_to = anchor.io_child(if create { leaf } else { &temporary });
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(&write_to)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        if !create {
            std::fs::rename(&write_to, anchor.io_child(leaf))?;
        }
        Ok(())
    })();
    if result.is_err() {
        // Only our temporary/new entry inside the held parent; never a logical path.
        let _ = std::fs::remove_file(&write_to);
    }
    result
}

fn validate_leaf(leaf: &std::ffi::OsStr) -> std::io::Result<()> {
    let mut parts = Path::new(leaf).components();
    if matches!(parts.next(), Some(std::path::Component::Normal(_))) && parts.next().is_none() {
        Ok(())
    } else {
        Err(std::io::Error::other(
            "workspace entry must be one path component",
        ))
    }
}

/// Opens one directory without following a link and without allowing replacement.
#[cfg(windows)]
fn open_directory_handle(path: &Path) -> Result<std::fs::File> {
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_WRITE: u32 = 0x2;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .with_context(|| format!("workspace directory is unavailable: {}", path.display()))?;
    let metadata = file.metadata()?;
    anyhow::ensure!(
        metadata.is_dir() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "workspace directory is a link, junction or not a directory"
    );
    Ok(file)
}

/// Opens one directory without following a link, addressed by descriptor.
#[cfg(target_os = "linux")]
fn open_directory_handle(path: &Path) -> Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    const O_DIRECTORY: i32 = 0o200_000;
    const O_NOFOLLOW: i32 = 0o400_000;
    const O_CLOEXEC: i32 = 0o2_000_000;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        .open(path)
        .with_context(|| format!("workspace directory is unavailable: {}", path.display()))?;
    anyhow::ensure!(
        file.metadata()?.is_dir(),
        "workspace path is not a directory"
    );
    Ok(file)
}

/// Other targets have no anchored implementation here, so mutation fails closed.
#[cfg(not(any(windows, target_os = "linux")))]
fn open_directory_handle(_path: &Path) -> Result<std::fs::File> {
    anyhow::bail!("anchored workspace mutation is unsupported on this platform")
}

/// `POST /workspaces/inspect`: the spawn-free member projection.
pub async fn inspect(
    State(state): State<WebState>,
    session: Option<Extension<Arc<Session>>>,
    Json(body): Json<WorkspacePath>,
) -> Response {
    let Ok(_permit) = state.requests.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let root = match member_workspace(&state, session) {
        Ok(root) => root,
        Err((status, code)) => return error(status, code),
    };
    let requested = body.path;
    if requested.as_os_str().is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    match member_workspace_inspection(&root, &requested) {
        Ok(value) => Json(value).into_response(),
        Err(_) => error(StatusCode::BAD_REQUEST, "invalid_workspace_path"),
    }
}

/// `POST /workspaces/create`: exactly one directory, whose parent already exists.
pub async fn create_directory(
    State(state): State<WebState>,
    session: Option<Extension<Arc<Session>>>,
    Json(body): Json<CreateWorkspace>,
) -> Response {
    let Ok(permit) = state.requests.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let root = match member_workspace(&state, session) {
        Ok(root) => root,
        Err((status, code)) => return error(status, code),
    };
    if body.path.as_os_str().is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    // The leaf may be missing; every existing ancestor is admitted by the same
    // resolver the read/write paths use.
    let Ok(target) = tenants::resolve_tenant_workspace_creation_path(&root, &body.path) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    match tokio::fs::symlink_metadata(&target).await {
        Ok(_) => return error(StatusCode::CONFLICT, "workspace_exists"),
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
    }
    let Some(parent) = target.parent() else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    if !tokio::fs::symlink_metadata(parent)
        .await
        .is_ok_and(|metadata| metadata.is_dir() && !rejects_link(&metadata))
    {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    let Ok(name) = workspace_path_text(&target) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    let Ok(anchor) = WorkspaceAnchor::open(&root, parent) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "workspace_unavailable");
    };
    let Some(leaf) = target.file_name().map(std::ffi::OsStr::to_os_string) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    // The anchor is moved INTO the blocking task: the directory handles live exactly as
    // long as the operation, so neither cancellation nor a dropped future can leave a
    // background create running against a released descriptor. Every follow-up check and
    // every cleanup addresses the anchored directory, never the caller's path.
    let created = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        create_anchored_directory(&anchor, &leaf)
    })
    .await;
    match created {
        Ok(Ok(())) => Json(json!({"projectPath": name, "name": target.file_name().unwrap_or(target.as_os_str()).to_string_lossy()})).into_response(),
        Ok(Err(failure)) if failure.kind() == std::io::ErrorKind::AlreadyExists => {
            error(StatusCode::CONFLICT, "workspace_exists")
        }
        _ => error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
    }
}

/// `POST /workspaces/read`: one bounded whole file, never a truncated one.
pub async fn read_file(
    State(state): State<WebState>,
    session: Option<Extension<Arc<Session>>>,
    Json(body): Json<WorkspacePath>,
) -> Response {
    let Ok(_permit) = state.requests.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let root = match member_workspace(&state, session) {
        Ok(root) => root,
        Err((status, code)) => return error(status, code),
    };
    let Ok(target) = tenants::resolve_tenant_workspace_path(&root, &body.path) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    let Ok(metadata) = tokio::fs::symlink_metadata(&target).await else {
        return error(StatusCode::BAD_REQUEST, "workspace_unavailable");
    };
    if !metadata.is_file() || rejects_link(&metadata) {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    if metadata.len() > MEMBER_FILE_LIMIT_BYTES {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "workspace_file_too_large");
    }
    // The descriptor walk re-checks every component without following a link, so the
    // bytes come from the file the boundary admitted, not from a swapped-in link.
    let file = match open_member_file(&target) {
        Ok(file) => file,
        Err(_) => return error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
    };
    let mut bytes = Vec::new();
    if file
        .take(MEMBER_FILE_LIMIT_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return error(StatusCode::BAD_REQUEST, "workspace_unavailable");
    }
    if bytes.len() as u64 > MEMBER_FILE_LIMIT_BYTES {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "workspace_file_too_large");
    }
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use sha2::{Digest as _, Sha256};
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let Some(name) = target.file_name() else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    Json(json!({
        "projectPath": target.to_string_lossy(),
        "name": name.to_string_lossy(),
        "byteSize": bytes.len(),
        "sha256": digest,
        "dataBase64": STANDARD.encode(&bytes),
    }))
    .into_response()
}

/// `POST /workspaces/write`: one bounded file, `create` by default.
pub async fn write_file(
    State(state): State<WebState>,
    session: Option<Extension<Arc<Session>>>,
    Json(body): Json<WriteWorkspaceFile>,
) -> Response {
    let Ok(permit) = state.requests.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let root = match member_workspace(&state, session) {
        Ok(root) => root,
        Err((status, code)) => return error(status, code),
    };
    if body.content_base64.len() > MEMBER_BASE64_LIMIT_BYTES {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "workspace_file_too_large");
    }
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let Ok(bytes) = STANDARD.decode(body.content_base64.as_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_content");
    };
    if bytes.len() as u64 > MEMBER_FILE_LIMIT_BYTES {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "workspace_file_too_large");
    }
    let mode = body.mode.unwrap_or(WriteMode::Create);
    let (target, created) = match mode {
        WriteMode::Create => {
            // The leaf must not exist yet, and nothing is ever created through a link.
            let Ok(target) = tenants::resolve_tenant_workspace_creation_path(&root, &body.path)
            else {
                return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
            };
            match tokio::fs::symlink_metadata(&target).await {
                Ok(_) => return error(StatusCode::CONFLICT, "workspace_exists"),
                Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
            }
            (target, true)
        }
        WriteMode::Replace => {
            let Ok(target) = tenants::resolve_tenant_workspace_path(&root, &body.path) else {
                return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
            };
            let Ok(metadata) = tokio::fs::symlink_metadata(&target).await else {
                return error(StatusCode::NOT_FOUND, "workspace_not_found");
            };
            if !metadata.is_file() || rejects_link(&metadata) {
                return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
            }
            (target, false)
        }
    };
    let Some(name) = target.file_name() else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    if name.to_string_lossy() == ".git" {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    let Some(directory) = target.parent() else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    // Re-admit the directory, then pin its full ancestor chain for the mutation.
    if !tokio::fs::symlink_metadata(directory)
        .await
        .is_ok_and(|metadata| metadata.is_dir() && !rejects_link(&metadata))
    {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    }
    // The write is bound to a held, no-follow handle on this directory: a component
    // swapped after admission cannot redirect the create, the temporary file or the
    // publishing rename.
    let Ok(anchor) = WorkspaceAnchor::open(&root, directory) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "workspace_unavailable");
    };
    let Some(leaf) = target.file_name().map(std::ffi::OsStr::to_os_string) else {
        return error(StatusCode::BAD_REQUEST, "invalid_workspace_path");
    };
    // The anchor is owned by the blocking task, so the handles outlive the operation even
    // if this future is dropped: the mutation can never continue against a reused
    // descriptor. Cleanup removes only anchored children, never an untrusted path.
    use sha2::{Digest as _, Sha256};
    let byte_size = bytes.len();
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let written = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        write_anchored_file(&anchor, &leaf, &bytes, created)
    })
    .await;
    match written {
        Ok(Ok(())) => {}
        Ok(Err(failure)) if failure.kind() == std::io::ErrorKind::AlreadyExists => {
            return error(StatusCode::CONFLICT, "workspace_exists");
        }
        _ => return error(StatusCode::BAD_REQUEST, "workspace_unavailable"),
    }
    Json(json!({
        "projectPath": target.to_string_lossy(),
        "name": name.to_string_lossy(),
        "byteSize": byte_size,
        "sha256": digest,
        "created": created,
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// Spawn-free git observation for a member workspace
// ---------------------------------------------------------------------------

/// The member's `workspaces.inspect` projection, byte-compatible with Core's
/// `WorkspaceInspection` (`crates/loom-core/src/git.rs:40-46`) but computed without
/// running a process.
///
/// Core's own inspect shells out to `git rev-parse` inside a directory the member
/// controls; Git reads that repository's config, which can name filters, fsmonitor
/// hooks and include paths. A member repository is therefore never handed to Git
/// here. Only bounded metadata inside the member's own tree is read, and anything
/// unexpected degrades to `not_git`/`git_invalid` instead of guessing.
pub fn member_workspace_inspection(root: &Path, requested: &Path) -> Result<Value> {
    let canonical_root = tenants::admit_tenant_workspace_root(root)?;
    let project = tenants::resolve_tenant_workspace_path(root, requested)?;
    let metadata = std::fs::symlink_metadata(&project)?;
    ensure!(metadata.is_dir(), "workspace is not a directory");
    ensure!(!rejects_link(&metadata), "workspace is a link");
    ensure!(
        project.file_name().and_then(|name| name.to_str()) != Some(".git"),
        "Git metadata is not a workspace"
    );
    ensure!(
        project.parent().is_some(),
        "the filesystem root cannot be used as a workspace"
    );
    ensure!(
        std::fs::read_dir(&project).is_ok(),
        "workspace directory is not readable"
    );
    let name = project
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("工作目录")
        .to_owned();
    let project_path = project
        .to_str()
        .context("workspace path is not valid Unicode")?
        .to_owned();
    let observation = observe_git_without_process(&project, &canonical_root);
    Ok(json!({
        "name": name,
        "projectPath": project_path,
        "gitObservation": observation,
    }))
}

#[derive(Default)]
struct GitFacts {
    repository_root: Option<String>,
    git_common_dir: Option<String>,
    object_format: Option<String>,
    head_commit: Option<String>,
    branch: Option<String>,
}

fn git_observation(state: &str, diagnostic: Option<&str>, facts: GitFacts) -> Value {
    let mut value = json!({
        "state": state,
        "repositoryRoot": facts.repository_root,
        "gitCommonDir": facts.git_common_dir,
        "objectFormat": facts.object_format,
        "headCommit": facts.head_commit,
        "branch": facts.branch,
        // Working-tree state is not scanned, exactly like Core's observation.
        "dirty": Value::Null,
        "observedAt": rfc3339_utc_now(),
    });
    if let Some(diagnostic) = diagnostic {
        value["diagnostic"] = json!(diagnostic);
    }
    value
}

/// The member's Git projection is deliberately *not* a Git implementation.
///
/// Core's own `workspaces.inspect` spawns `git rev-parse`, and Git reads the config
/// of a repository the member controls (filters, fsmonitor, include paths). This
/// Host never hands a member repository to Git and does not re-implement it either:
/// it reports the repository as `git_invalid` with an explicit diagnostic, or
/// `not_git` when there is no `.git` at all inside the member's tree. The JSON shape
/// matches Core's `GitObservation` so the client projection stays uniform; no Git
/// capability is claimed for member workspaces in this wave.
fn observe_git_without_process(project: &Path, canonical_root: &Path) -> Value {
    let marker = project
        .ancestors()
        .take_while(|ancestor| ancestor.starts_with(canonical_root))
        .map(|ancestor| ancestor.join(".git"))
        .find(|candidate| std::fs::symlink_metadata(candidate).is_ok());
    match marker {
        None => git_observation("not_git", None, GitFacts::default()),
        Some(_) => git_observation(
            "git_invalid",
            Some("member Git inspection is not claimed in this wave; no Git process was run"),
            GitFacts::default(),
        ),
    }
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

/// RFC 3339 in UTC. `loom-web` carries no date crate, and the value only has to be
/// the same shape Core emits (`chrono`'s `to_rfc3339`), so the civil date is
/// derived arithmetically instead of adding a dependency.
fn rfc3339_utc_now() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = now.as_secs();
    let days = (seconds / 86_400) as i64;
    let remaining = seconds % 86_400;
    let (year, month, day) = civil_date(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:09}+00:00",
        remaining / 3600,
        (remaining % 3600) / 60,
        remaining % 60,
        now.subsec_nanos(),
    )
}

fn civil_date(days_since_epoch: i64) -> (i64, u32, u32) {
    let shifted = days_since_epoch + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    };
    (year + i64::from(month <= 2), month as u32, day as u32)
}

#[cfg(test)]
mod tests {
    use super::civil_date;

    #[test]
    fn civil_dates_round_trip_known_epochs() {
        assert_eq!(civil_date(0), (1970, 1, 1));
        assert_eq!(civil_date(365), (1971, 1, 1));
        assert_eq!(civil_date(730), (1972, 1, 1));
    }
}
