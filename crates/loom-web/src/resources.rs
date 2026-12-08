//! Browser read capabilities reuse Core's exact-source authorization. Paths and
//! handles never authorize another source or another editing client.
//!
//! A member Session reads through its own tenant child and its own trees: the
//! Owner path below is unchanged (same Core, same sources, same rules), while a
//! member path must stay inside `<users>/<id>` — its uploads, camp attachments,
//! business files, registered blobs or the tenant's workspace tree. A member is
//! never served by a Host node or the remote-preview cache, and a tenant that
//! cannot be opened is a refusal, never a fallback to the Owner's Core.
use super::*;
mod content;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use content::Selection;
use loom_core::draft_client::DraftClient;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Mutex};

/// A cancelled HTTP future cannot release capacity while its filesystem work
/// still runs on Tokio's blocking pool.
pub(super) async fn blocking<T: Send + 'static>(
    capacity: impl Send + 'static,
    operation: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(move || {
        let _capacity = capacity;
        operation()
    })
    .await?
}

#[derive(Default)]
pub struct Handles(Mutex<HashMap<String, Handle>>);
impl Handles {
    pub fn release_camp(&self, camp_id: &str) {
        // Handles keep authorization and analysis, never an open descriptor.
        // Existing bounded reads close their own descriptors; revoked resource
        // tokens cannot start another read while deletion settles.
        self.0
            .lock()
            .expect("file registry poisoned")
            .retain(|_, handle| handle.source["threadId"] != camp_id);
    }
}
#[derive(Clone)]
struct Handle {
    client: String,
    /// `Some(user id)` for a handle a member tenant opened. The registry is
    /// process-wide, so the client id alone never names another tenant's handle.
    tenant: Option<String>,
    session: Arc<Session>,
    preview_token: String,
    source: Value,
    path: PathBuf,
    anchor_path: PathBuf,
    root: PathBuf,
    allow_children: bool,
    restore: Option<Value>,
    project_root: Option<PathBuf>,
    name: String,
    token: String,
    version: Value,
    analysis: Option<Arc<content::Analysis>>,
    /// Bytes copied from the owner node. Reauthorization checks this cache
    /// instead of the camp directory on A.
    cached: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileRequest {
    action: String,
    request: Value,
}

fn failure(code: &str) -> Value {
    json!({"ok":false,"error":{"code":code,"message":match code {
        "file_too_large" | "decode_failed" => "此文件暂不支持在线预览，可下载到本机查看。",
        "outside_authorized_root" => "此引用超出当前预览来源的文件范围。",
        "source_not_authorized" => "当前来源已失效或未获授权。",
        "node_offline" => "这台机器不在线",
        "file_not_found" | "attachment_missing" => "源文件已不可用，可能已被系统清理。",
        "file_unreadable" | "attachment_unreadable" => "服务器暂时无法读取此文件，请检查文件权限后重试。",
        "not_regular_file" | "attachment_kind_changed" => "此来源当前不是可下载的普通文件。",
        _ => "文件已变化或暂不可读，请重新打开。"
    },"retryable":true}})
}

async fn core_value(
    scope: &SourceScope,
    state: &WebState,
    client: &DraftClient,
    method: &str,
    params: Value,
) -> Result<Value> {
    // The scope decides the Core: the Host's own Core as owner, or the Session's
    // tenant child with the hard `is_owner = false`. There is no Owner fallback.
    let reply = scope.request(state, client, method, params).await?;
    if let Some(error) = reply.error {
        anyhow::bail!(match error["code"].as_str() {
            Some("attachment_missing") => "file_not_found",
            Some("attachment_unreadable") => "file_unreadable",
            Some("attachment_kind_changed") => "not_regular_file",
            _ => "source_not_authorized",
        });
    }
    reply
        .result
        .filter(|value| !value.is_null())
        .context("source_not_authorized")
}

struct ResolvedSource {
    path: PathBuf,
    root: PathBuf,
    name: String,
    allow_children: bool,
}

/// A path capability resolved from an authorized source, never a client path.
pub(super) struct DownloadTarget {
    pub path: PathBuf,
    pub name: String,
    pub tenant_root_guard: Option<PathBuf>,
}

/// The tenant's one project tree. `TenantManager::workspace_root_dir` must return
/// exactly `<user root>/workspaces`: [`member_trees`] refuses any other layout, so a
/// drift between this guard and the tenant manager fails closed instead of widening
/// or silently shrinking what a member may read.
const TENANT_WORKSPACES_DIR: &str = "workspaces";

/// Check the lexical boundary BEFORE inspecting links. Never canonicalize a
/// member path: that would erase evidence of a symlink in the authorized path.
/// `root` is the tenant's own `<users>/<id>` directory. `downloads::open` re-checks
/// with this same root and function, so this subtree list is the one boundary for
/// previews, binary reads and downloads alike.
pub(super) fn check_tenant_path(root: &std::path::Path, path: &std::path::Path) -> Result<()> {
    ensure!(
        root.is_absolute() && path.is_absolute(),
        "source_not_authorized"
    );
    // Validate the supplied root's ancestors before accepting its canonical
    // Windows spelling (which adds a verbatim drive prefix). Never canonicalize
    // the requested file: doing so would erase link/traversal evidence.
    for ancestor in root.ancestors() {
        let metadata = std::fs::symlink_metadata(ancestor).context("source_not_authorized")?;
        ensure!(!metadata.file_type().is_symlink(), "source_not_authorized");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "source_not_authorized"
            );
        }
    }
    let canonical_root = std::fs::canonicalize(root).context("source_not_authorized")?;
    let relative = path
        .strip_prefix(root)
        .or_else(|_| path.strip_prefix(&canonical_root))
        .context("source_not_authorized")?;
    ensure!(
        relative
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_))),
        "source_not_authorized"
    );
    ensure!(
        [
            "core/uploads",
            "core/camp-attachments",
            "camp-files",
            "attachments",
            TENANT_WORKSPACES_DIR,
        ]
        .iter()
        .any(|allowed| relative.starts_with(allowed)),
        "source_not_authorized"
    );
    for ancestor in path.ancestors() {
        let metadata = std::fs::symlink_metadata(ancestor).context("source_not_authorized")?;
        ensure!(!metadata.file_type().is_symlink(), "source_not_authorized");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "source_not_authorized"
            );
        }
    }
    Ok(())
}

// -- member source authority ----------------------------------------------------

/// One member's own trees and the tenant child that authorizes its sources.
struct MemberScope {
    tenant: tenants::TenantHandle,
    /// `<users>/<id>`: every member path is checked against this root.
    root: PathBuf,
    /// `<users>/<id>/workspaces`: the only project tree a member may preview.
    workspace_root: PathBuf,
}

/// Which Core and which trees a file request belongs to. Resolved once per request
/// from the proved Session; a request body never selects it.
enum SourceScope {
    Owner,
    Member(MemberScope),
}

impl SourceScope {
    async fn resolve(state: &WebState, session: &Session) -> Result<Self> {
        // The trusted routing key is the Session's own identity. `None` is the
        // Owner; a tenant id is never accepted from a request body.
        let Some(user_id) = session_tenant_key(session) else {
            return Ok(Self::Owner);
        };
        // Opening the tenant is the member's only Core path; failing to open is a
        // refusal, never the Owner's Core.
        let tenant = state.tenants.get_or_open(user_id).await?;
        let (root, workspace_root) = member_trees(state, user_id)?;
        Ok(Self::Member(MemberScope {
            tenant,
            root,
            workspace_root,
        }))
    }
    fn member(&self) -> Option<&MemberScope> {
        match self {
            Self::Owner => None,
            Self::Member(member) => Some(member),
        }
    }
    fn is_owner(&self) -> bool {
        matches!(self, Self::Owner)
    }
    /// The single Core seam. The Owner keeps the Host Core as owner; a member is
    /// served by its own tenant child, where `is_owner = false` is hardcoded.
    async fn request(
        &self,
        state: &WebState,
        client: &DraftClient,
        method: &str,
        params: Value,
    ) -> Result<loom_core::application::CoreReply> {
        match self {
            Self::Owner => {
                state
                    .core
                    .request_for_editor_as_owner(method, params, client.clone(), true)
                    .await
            }
            Self::Member(member) => {
                member
                    .tenant
                    .core
                    .request_for_editor_as_owner(method, params, client.clone(), false)
                    .await
            }
        }
    }
}

/// `<users>/<id>` and the workspace tree the tenant manager designates. They must
/// agree with [`TENANT_WORKSPACES_DIR`], because the immutable download guard
/// re-checks a member path from the tenant root alone.
fn member_trees(state: &WebState, user_id: &str) -> Result<(PathBuf, PathBuf)> {
    let root = state.tenants.user_root_dir(user_id)?;
    let workspace_root = state.tenants.workspace_root_dir(user_id)?;
    ensure!(
        root.is_absolute() && workspace_root == root.join(TENANT_WORKSPACES_DIR),
        "source_not_authorized"
    );
    Ok((root, workspace_root))
}

/// The editor identity and the tenant that opened a handle. Liveness is a separate
/// fence: a stored handle outlives the Session that created it.
fn handle_bound(handle: &Handle, client: &str, owner: bool, user_id: &str) -> bool {
    handle.client == client
        && match (owner, handle.tenant.as_deref()) {
            (true, None) => true,
            (false, Some(tenant)) => tenant == user_id,
            _ => false,
        }
}

fn admits(sessions: &Sessions, scope: &SourceScope, client: &DraftClient, handle: &Handle) -> bool {
    let (owner, user_id) = match scope {
        SourceScope::Owner => (true, ""),
        SourceScope::Member(member) => (false, member.tenant.user_id.as_str()),
    };
    handle_bound(handle, client.id(), owner, user_id)
        && (owner || sessions.is_live(&handle.session))
}

/// Core's own source kinds a member may resolve. Attachments keep their exact
/// locator branch; runtime evidence and activity files stay Owner capabilities
/// because they describe Host runs, not tenant files.
fn member_source_kind_allowed(kind: Option<&str>) -> bool {
    matches!(kind, Some("camp_workspace" | "message_reference"))
}

/// One-time percent decode: the same transformation the Owner's URL join applies,
/// examined here BEFORE any join can collapse a dot segment. An invalid escape stays
/// literal, exactly as the Owner's URL round-trip leaves it.
fn decode_reference_bytes(text: &str) -> Result<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escape = (bytes[index] == b'%')
            .then(|| bytes.get(index + 1..index + 3))
            .flatten()
            // Two hex digits exact: a sign or any other byte stays literal, as the
            // Owner's URL round-trip leaves an invalid escape.
            .filter(|hex| hex.iter().all(u8::is_ascii_hexdigit))
            .and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok());
        match escape {
            Some(value) => {
                out.push(value);
                index += 3;
            }
            None => {
                out.push(bytes[index]);
                index += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| anyhow::anyhow!("source_not_authorized"))
}

/// The member form of one concrete reference: the Owner's text rules, then a
/// one-time decode, then component admission. Absolute paths, drive/URL/UNC syntax,
/// `.`/`..`, separators that a decode could manufacture and control characters
/// never reach a join, a resolver or the filesystem, so a member reference can
/// neither probe a host path nor hide an escape attempt behind normalization.
fn member_reference(raw: &str) -> Result<PathBuf> {
    let decoded = decode_reference_bytes(reference_path_text(raw)?)?;
    ensure!(
        !decoded
            .chars()
            .any(|c| c.is_control() || matches!(c, '\\' | ':')),
        "source_not_authorized"
    );
    let mut path = PathBuf::new();
    for part in std::path::Path::new(&decoded).components() {
        match part {
            std::path::Component::Normal(name) => path.push(name),
            std::path::Component::CurDir => {}
            _ => anyhow::bail!("source_not_authorized"),
        }
    }
    Ok(path)
}

/// Bind one Core-authorized project path to this member's workspace tree and return
/// `(path, root)`.
///
/// The tenant child authorized the source; this fence decides the bytes. The
/// Owner-only "exact external file, parent becomes the boundary" rule is never
/// applied: a member path that leaves the tenant's own trees is refused. Nothing is
/// canonicalized here — the canonical form would erase the evidence of the raw
/// reference, and `open_resolved_file_without_following` already walks the admitted
/// components without following a link.
fn member_project_path(
    member: &MemberScope,
    root_path: &str,
    base_path: &str,
    raw_reference: &str,
) -> Result<(PathBuf, PathBuf)> {
    // Core names the root from the tenant's own database; it must be a workspace
    // entry of this tenant and never a host directory.
    let root = tenants::resolve_tenant_workspace_path(
        &member.workspace_root,
        std::path::Path::new(root_path),
    )?;
    let relative = member_reference(raw_reference)?;
    let candidate = std::path::Path::new(base_path).join(&relative);
    // Containment is decided by the tenant's own workspace resolver, on the lexical
    // candidate and before any filesystem call: a `..` or a link is refused as
    // evidence instead of being collapsed into an innocent path.
    let path = tenants::resolve_tenant_workspace_path(&root, &candidate)?;
    ensure!(path.starts_with(&root), "outside_authorized_root");
    // Independent fence on the whole tenant root, including the ancestor-link walk.
    check_tenant_path(&member.root, &path)?;
    Ok((path, root))
}

/// One member child of an already-authorized handle. The reference is admitted as
/// text and the joined path must stay inside the parent's own boundary and inside the
/// tenant, without canonicalizing either side.
fn member_child_path(member: &MemberScope, parent: &Handle, raw: &str) -> Result<PathBuf> {
    let relative = member_reference(raw)?;
    let candidate = parent
        .path
        .parent()
        .context("source_not_authorized")?
        .join(&relative);
    ensure!(
        candidate.starts_with(&parent.root),
        "outside_authorized_root"
    );
    check_tenant_path(&member.root, &candidate)?;
    Ok(candidate)
}

/// The member fence around one handle read: the tenant boundary, the live Session
/// and the exact path the handle authorized. Called before and after a read so a
/// revoked Session or a moved path never yields bytes.
fn member_read_fence(state: &WebState, scope: &SourceScope, handle: &Handle) -> Result<()> {
    let Some(member) = scope.member() else {
        return Ok(());
    };
    ensure!(
        handle.tenant.as_deref() == Some(member.tenant.user_id.as_str())
            && state.sessions.is_live(&handle.session),
        "session_required"
    );
    check_tenant_path(&member.root, &handle.path)
}

/// Rebuild the scope a stored handle must be used under. The preview-asset route
/// carries no Session, so the handle's own Session decides the tenant and the
/// binding is re-proved instead of trusted.
async fn handle_scope(state: &WebState, handle: &Handle) -> Result<SourceScope> {
    let scope = SourceScope::resolve(state, &handle.session).await?;
    match (scope.member(), handle.tenant.as_deref()) {
        (None, None) => {}
        (Some(member), Some(user_id)) => ensure!(
            member.tenant.user_id == user_id && state.sessions.is_live(&handle.session),
            "source_not_authorized"
        ),
        _ => anyhow::bail!("source_not_authorized"),
    }
    Ok(scope)
}

async fn member_attachment_source(
    state: &WebState,
    session: &Session,
    source: &Value,
) -> Result<DownloadTarget> {
    ensure!(
        source["kind"] == "attachment" && source["threadId"] == source["locator"]["threadId"],
        "source_not_authorized"
    );
    // The typed locator is a closed schema: paths and workspace references have
    // no representation here. Core still authorizes its exact owner/editor.
    let _: loom_core::local_attachment_source::LocalAttachmentOwnerLocator =
        serde_json::from_value(source["locator"].clone()).context("source_not_authorized")?;
    let context = uploads::resolve_upload_context(state, session).await?;
    let root = context
        .tenant_root
        .as_ref()
        .context("source_not_authorized")?;
    let reply = context
        .request(
            "host.attachment.resolve",
            source["locator"].clone(),
            DraftClient::verified_web(&session.client_id)?,
        )
        .await?;
    ensure!(reply.error.is_none(), "source_not_authorized");
    let target = reply
        .result
        .filter(|value| !value.is_null())
        .context("source_not_authorized")?;
    ensure!(target["kind"] == "file", "not_regular_file");
    let path = PathBuf::from(target["path"].as_str().context("source_not_authorized")?);
    check_tenant_path(root, &path)?;
    Ok(DownloadTarget {
        path,
        name: target["displayName"]
            .as_str()
            .context("source_not_authorized")?
            .to_owned(),
        tenant_root_guard: Some(root.clone()),
    })
}

pub(super) async fn download_source(
    state: &WebState,
    session: &Arc<Session>,
    mut source: Value,
) -> Result<DownloadTarget> {
    normalize_thread_scope(&mut source)?;
    if let Some(locator) = source.get_mut("locator") {
        normalize_thread_scope(locator)?;
    }
    if !session.is_cloud_owner() {
        // Attachments keep their exact locator path, including Core's own receipt.
        if source["kind"] == "attachment" {
            return member_attachment_source(state, session, &source).await;
        }
        let scope = SourceScope::resolve(state, session)
            .await
            .context("tenant_unavailable")?;
        let member = scope.member().context("source_not_authorized")?;
        let client = DraftClient::verified_web(&session.client_id)?;
        let (path, name) = if source["kind"] == "child_of_handle" {
            let parent = state
                .files
                .0
                .lock()
                .expect("file registry poisoned")
                .get(
                    source["parentHandleId"]
                        .as_str()
                        .context("source_not_authorized")?,
                )
                .filter(|handle| {
                    admits(&state.sessions, &scope, &client, handle) && handle.allow_children
                })
                .cloned()
                .context("source_not_authorized")?;
            reauthorize(&scope, state, &client, &parent).await?;
            let path = member_child_path(
                member,
                &parent,
                source["rawReference"]
                    .as_str()
                    .context("source_not_authorized")?,
            )?;
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .context("source_not_authorized")?
                .to_owned();
            (path, name)
        } else {
            let resolved = resolve(&scope, state, &client, &source).await?;
            (resolved.path, resolved.name)
        };
        // The immutable download guard re-checks this same tenant root around the
        // open, so the ticket can never serve another tenant's bytes.
        return Ok(DownloadTarget {
            path,
            name,
            tenant_root_guard: Some(member.root.clone()),
        });
    }
    let client = DraftClient::verified_web(&session.client_id)?;
    if source["kind"] == "child_of_handle" {
        let parent = state
            .files
            .0
            .lock()
            .expect("file registry poisoned")
            .get(
                source["parentHandleId"]
                    .as_str()
                    .context("source_not_authorized")?,
            )
            .filter(|handle| handle.client == client.id() && handle.allow_children)
            .cloned()
            .context("source_not_authorized")?;
        reauthorize(&SourceScope::Owner, state, &client, &parent).await?;
        let candidate = reference_path(
            source["rawReference"]
                .as_str()
                .context("source_not_authorized")?,
            parent.path.parent().context("source_not_authorized")?,
        )?;
        let path = tokio::fs::canonicalize(candidate)
            .await
            .context("file_not_found")?;
        ensure!(path.starts_with(&parent.root), "source_not_authorized");
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .context("source_not_authorized")?
            .to_owned();
        return Ok(DownloadTarget {
            path,
            name,
            tenant_root_guard: None,
        });
    }
    let resolved = resolve(&SourceScope::Owner, state, &client, &source).await?;
    Ok(DownloadTarget {
        path: resolved.path,
        name: resolved.name,
        tenant_root_guard: None,
    })
}

pub(super) async fn download_preview(
    state: &WebState,
    session: &Arc<Session>,
    id: &str,
) -> Result<DownloadTarget> {
    let scope = SourceScope::resolve(state, session)
        .await
        .context("tenant_unavailable")?;
    let client = DraftClient::verified_web(&session.client_id)?;
    let handle = state
        .files
        .0
        .lock()
        .expect("file registry poisoned")
        .get(id)
        // Handles belong to the proved editor identity and, for a member, to the
        // tenant that opened them. Reauthentication grants a new Session, never
        // revives its tickets.
        .filter(|handle| admits(&state.sessions, &scope, &client, handle))
        .cloned()
        .context("source_not_authorized")?;
    reauthorize(&scope, state, &client, &handle).await?;
    let guard = match scope.member() {
        Some(member) => {
            member_read_fence(state, &scope, &handle)?;
            Some(member.root.clone())
        }
        None => None,
    };
    Ok(DownloadTarget {
        path: handle.path,
        name: handle.name,
        tenant_root_guard: guard,
    })
}

fn is_core_file_source_kind(kind: Option<&str>) -> bool {
    matches!(
        kind,
        Some("camp_workspace" | "message_reference" | "run_evidence" | "run_activity_file")
    )
}

// Resolve the path portion only. The production TS reference parser remains the
// presentation owner for line/heading targets; Core validates the original source.
fn reference_path_text(raw: &str) -> Result<&str> {
    ensure!(
        raw.len() <= 16_384 && !raw.contains(['\0', '\r', '\n']),
        "source_not_authorized"
    );
    let mut raw = raw.trim();
    for (left, right) in [
        ('`', '`'),
        ('"', '"'),
        ('\'', '\''),
        ('(', ')'),
        ('[', ']'),
        ('{', '}'),
        ('<', '>'),
    ] {
        if let Some(inner) = raw.strip_prefix(left).and_then(|s| s.strip_suffix(right)) {
            raw = inner;
            break;
        }
    }
    let path = raw.split(['#', '?']).next().unwrap_or_default();
    let path = if raw.contains('#') {
        path
    } else {
        let positive =
            |v: &str| !v.is_empty() && !v.starts_with('0') && v.bytes().all(|b| b.is_ascii_digit());
        if let Some((prefix, suffix)) = path.rsplit_once(':') {
            if positive(suffix) {
                if let Some((file, line)) = prefix.rsplit_once(':') {
                    if positive(line) { file } else { prefix }
                } else {
                    prefix
                }
            } else if suffix
                .split_once('-')
                .is_some_and(|(a, b)| positive(a) && positive(b))
            {
                prefix
            } else {
                path
            }
        } else {
            path
        }
    };
    ensure!(!path.is_empty(), "source_not_authorized");
    Ok(path)
}

fn reference_path(raw: &str, base: &std::path::Path) -> Result<PathBuf> {
    let path = reference_path_text(raw)?;
    // URL joining treats a Windows drive letter as a scheme. Normalize only
    // absolute local-drive references, preserving the existing one-time URL decoding.
    #[cfg(windows)]
    let windows_absolute = {
        let bytes = path.as_bytes();
        (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
        .then(|| format!("file:///{}", path.replace('\\', "/")))
    };
    #[cfg(windows)]
    let path = windows_absolute.as_deref().unwrap_or(path);
    let url = if path.to_ascii_lowercase().starts_with("file://") {
        url::Url::parse(path)?
    } else {
        let base = url::Url::from_directory_path(base)
            .map_err(|_| anyhow::anyhow!("source_not_authorized"))?;
        base.join(path)?
    };
    ensure!(
        url.scheme() == "file" && url.host_str().is_none_or(|host| host == "localhost"),
        "source_not_authorized"
    );
    url.to_file_path()
        .map_err(|_| anyhow::anyhow!("source_not_authorized"))
}

async fn resolve(
    scope: &SourceScope,
    state: &WebState,
    client: &DraftClient,
    source: &Value,
) -> Result<ResolvedSource> {
    if source["kind"] == "attachment" {
        ensure!(
            source["threadId"] == source["locator"]["threadId"],
            "source_not_authorized"
        );
        let target = core_value(
            scope,
            state,
            client,
            "host.attachment.resolve",
            source["locator"].clone(),
        )
        .await?;
        ensure!(target["kind"] == "file", "not_regular_file");
        let declared = target["path"].as_str().context("source_not_authorized")?;
        if let Some(member) = scope.member() {
            // The declared attachment path is judged before anything can normalize or
            // collapse it; a member attachment is never canonicalized.
            check_tenant_path(&member.root, std::path::Path::new(declared))?;
            let path = PathBuf::from(declared);
            return Ok(ResolvedSource {
                root: path.parent().context("source_not_authorized")?.to_owned(),
                path,
                name: target["displayName"]
                    .as_str()
                    .context("source_not_authorized")?
                    .to_owned(),
                allow_children: true,
            });
        }
        let path = PathBuf::from(declared);
        let path = tokio::fs::canonicalize(path)
            .await
            .context("file_not_found")?;
        return Ok(ResolvedSource {
            root: path.parent().context("source_not_authorized")?.to_owned(),
            path,
            name: target["displayName"]
                .as_str()
                .context("source_not_authorized")?
                .to_owned(),
            allow_children: true,
        });
    }
    ensure!(
        is_core_file_source_kind(source["kind"].as_str()),
        "source_not_authorized"
    );
    if let Some(member) = scope.member() {
        ensure!(
            member_source_kind_allowed(source["kind"].as_str()),
            "source_not_authorized"
        );
        let target = core_value(
            scope,
            state,
            client,
            "filePreview.resolveSource",
            source.clone(),
        )
        .await?;
        ensure!(target["kind"] == "file_target", "source_not_authorized");
        let (path, root) = member_project_path(
            member,
            target["rootPath"]
                .as_str()
                .context("source_not_authorized")?,
            target["basePath"]
                .as_str()
                .context("source_not_authorized")?,
            target["rawReference"]
                .as_str()
                .context("source_not_authorized")?,
        )?;
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .context("source_not_authorized")?
            .to_owned();
        return Ok(ResolvedSource {
            path,
            root,
            name,
            allow_children: target["allowChildren"] == true,
        });
    }
    let target = core_value(
        scope,
        state,
        client,
        "filePreview.resolveSource",
        source.clone(),
    )
    .await?;
    ensure!(target["kind"] == "file_target", "source_not_authorized");
    let mut root = tokio::fs::canonicalize(
        target["rootPath"]
            .as_str()
            .context("source_not_authorized")?,
    )
    .await?;
    let raw = target["rawReference"]
        .as_str()
        .context("source_not_authorized")?;
    let candidate = reference_path(
        raw,
        std::path::Path::new(
            target["basePath"]
                .as_str()
                .context("source_not_authorized")?,
        ),
    )?;
    let path = tokio::fs::canonicalize(candidate)
        .await
        .context("file_not_found")?;
    if !path.starts_with(&root) {
        // Like Desktop, an exact Core-authorized external file uses its parent
        // only as an ephemeral child/watch boundary, never a persistent grant.
        ensure!(
            tokio::fs::metadata(&path).await?.is_file(),
            "outside_authorized_root"
        );
        root = path.parent().context("source_not_authorized")?.to_owned();
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .context("source_not_authorized")?
        .to_owned();
    Ok(ResolvedSource {
        path,
        root,
        name,
        allow_children: target["allowChildren"] == true,
    })
}

// Mission identity is opaque application data, never a filesystem component.
// Hashing preserves a stable cache namespace without accepting path syntax from
// an authenticated workspace record (including foreign Windows drive paths).
fn remote_preview_cache_root(directory: &std::path::Path, mission_id: &str) -> PathBuf {
    directory
        .join("workspace-preview")
        .join(format!("{:x}", Sha256::digest(mission_id.as_bytes())))
}

fn check_handle_capacity<'a>(clients: impl Iterator<Item = &'a str>, client: &str) -> Result<()> {
    let (total, owned) = clients.fold((0usize, 0usize), |(total, owned), owner| {
        (total + 1, owned + usize::from(owner == client))
    });
    ensure!(total < 128 && owned < 32, "too_many_open_files");
    Ok(())
}

async fn cached_remote_workspace(
    state: &WebState,
    client: &DraftClient,
    session: &Arc<Session>,
    request: &Value,
    _permit: &Arc<tokio::sync::OwnedSemaphorePermit>,
) -> Result<Option<Handle>> {
    let Some(thread_id) = request["threadId"].as_str() else {
        return Ok(None);
    };
    let raw = request["rawReference"].as_str().unwrap_or(".");
    let relative = reference_path_text(raw)?;
    if relative.is_empty() || relative == "." {
        return Ok(None);
    }
    let Some(record) = state
        .nodes
        .store
        .workspace_by_camp(thread_id)
        .context("node_offline")?
    else {
        return Ok(None);
    };
    if record.owner_role != "remote" {
        return Ok(None);
    }
    if state
        .nodes
        .assert_node_owned_by_tenant(
            crate::nodes::tenant_scope(session),
            &record.execution_host_id,
        )
        .await
        .is_err()
    {
        return Ok(None);
    }
    let relative =
        crate::nodes::workspace_query_relative("remote", &record.worktree_path, relative)
            .map_err(|_| anyhow::anyhow!("outside_authorized_root"))?;
    let request_id = new_token()?;
    let reply = state
        .nodes
        .call_fs(
            &record.execution_host_id,
            &request_id,
            loom_protocol::ServerMessage::ReadFile {
                request_id: request_id.clone(),
                root: record.worktree_path.clone(),
                relative: relative.clone(),
            },
        )
        .await
        .map_err(|code| anyhow::anyhow!(code))?;
    let loom_protocol::ClientMessage::FsResult { code, data, .. } = reply else {
        anyhow::bail!("node_offline");
    };
    if code == "node_offline" {
        anyhow::bail!("node_offline");
    }
    if code == "path_rejected" {
        anyhow::bail!("outside_authorized_root");
    }
    if !code.is_empty() {
        anyhow::bail!("file_not_found");
    }
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| anyhow::anyhow!("file_unreadable"))?;
    let directory = state
        .nodes
        .store
        .sqlite_directory()
        .context("node_offline")?;
    let cache_root = remote_preview_cache_root(&directory, &record.mission_id);
    let cache_path = cache_root.join(&relative);
    ensure!(
        cache_path.starts_with(&cache_root),
        "outside_authorized_root"
    );
    if let Some(parent) = cache_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .context("file_unreadable")?;
    }
    tokio::fs::write(&cache_path, &bytes)
        .await
        .context("file_unreadable")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&cache_path, std::fs::Permissions::from_mode(0o600));
    }
    let path = tokio::fs::canonicalize(&cache_path)
        .await
        .context("file_not_found")?;
    let root = tokio::fs::canonicalize(&cache_root)
        .await
        .context("file_not_found")?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .context("source_not_authorized")?
        .to_owned();
    Ok(Some(Handle {
        client: client.id().to_owned(),
        // The remote-preview cache is an Owner capability only.
        tenant: None,
        session: session.clone(),
        preview_token: new_token()?,
        source: request.clone(),
        path: path.clone(),
        anchor_path: path,
        root: root.clone(),
        allow_children: false,
        restore: Some(request.clone()),
        project_root: Some(root),
        name,
        token: new_token()?,
        version: Value::Null,
        analysis: None,
        cached: true,
    }))
}

async fn reauthorize(
    scope: &SourceScope,
    state: &WebState,
    client: &DraftClient,
    handle: &Handle,
) -> Result<()> {
    if let Some(member) = scope.member() {
        // A member handle is only usable by the tenant that opened it, and only
        // while its own Session is still live. Reauthentication never revives it.
        ensure!(
            handle.tenant.as_deref() == Some(member.tenant.user_id.as_str())
                && state.sessions.is_live(&handle.session),
            "source_not_authorized"
        );
    }
    if handle.cached {
        // Only the Owner remote-workspace cache creates these; no member request can
        // reach a cached copy of a node's file.
        ensure!(scope.is_owner(), "source_not_authorized");
        let path = tokio::fs::canonicalize(&handle.path)
            .await
            .context("file_not_found")?;
        ensure!(
            path == handle.path && path.starts_with(&handle.root),
            "outside_authorized_root"
        );
        return Ok(());
    }
    let source = resolve(scope, state, client, &handle.source).await?;
    ensure!(
        source.path == handle.anchor_path && source.root == handle.root,
        "source_not_authorized"
    );
    if scope.is_owner() {
        let path = tokio::fs::canonicalize(&handle.path)
            .await
            .context("file_not_found")?;
        ensure!(
            path == handle.path && path.starts_with(&source.root),
            "outside_authorized_root"
        );
        return Ok(());
    }
    // A member path is never canonicalized: Core re-resolved the exact source above,
    // the path must stay inside that source's root, and the tenant fence (which walks
    // every ancestor for a link) plus the no-follow open carry the remaining proof.
    ensure!(
        handle.path.starts_with(&source.root),
        "outside_authorized_root"
    );
    member_read_fence(state, scope, handle)?;
    Ok(())
}

async fn content(
    path: &std::path::Path,
    permit: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
) -> Result<(Vec<u8>, Value, String)> {
    let value = content::read(path, Selection::All, permit).await?;
    Ok((value.bytes, value.version, value.generation))
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn preview_key(handle: &Handle) -> String {
    let mut key = Sha256::new();
    key.update(b"loom-web-preview-v1\0");
    key.update(handle.client.as_bytes());
    key.update(handle.path.as_os_str().as_encoded_bytes());
    format!("web:{:x}", key.finalize())
}

fn page_range(text: &str, offset: u64, maximum: u64) -> Result<(usize, usize)> {
    let offset: usize = offset
        .try_into()
        .map_err(|_| anyhow::anyhow!("read_failed"))?;
    ensure!(
        offset <= text.len() && text.is_char_boundary(offset),
        "read_failed"
    );
    let mut end = offset
        .saturating_add(maximum.min(256 * 1024) as usize)
        .min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    // A page must make progress even when its requested size splits one scalar.
    if end == offset && offset < text.len() {
        end += text[offset..].chars().next().expect("nonempty").len_utf8();
    }
    Ok((offset, end))
}

async fn metadata(
    handle: &Handle,
    handle_id: &str,
    permit: &Arc<tokio::sync::OwnedSemaphorePermit>,
) -> Result<(Value, Arc<content::Analysis>)> {
    let content = content::read(&handle.path, Selection::Metadata, Some(permit.clone())).await?;
    let (version, generation) = (content.version, content.generation);
    let extension = std::path::Path::new(&handle.name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_lowercase();
    let (kind, mime) = if let Some(mime) = image_mime(&content.prefix) {
        ("image", mime)
    } else {
        ensure!(!content.has_nul && content.text, "decode_failed");
        // HTML bytes travel only through authenticated, generation-bound reads.
        // The browser renders them in an opaque sandbox; standalone SVG stays text.
        (
            if matches!(extension.as_str(), "html" | "htm") {
                "html"
            } else if content.size > 2 * 1024 * 1024 {
                "paged_text"
            } else if matches!(extension.as_str(), "md" | "markdown") {
                "markdown"
            } else {
                "text"
            },
            if matches!(extension.as_str(), "html" | "htm") {
                "text/html"
            } else {
                "text/plain"
            },
        )
    };
    let preview_key = preview_key(handle);
    let (display_path, presentation) = if let Some(relative) = handle
        .project_root
        .as_ref()
        .and_then(|root| handle.path.strip_prefix(root).ok())
    {
        (
            relative.to_string_lossy().replace('\\', "/"),
            "project_relative",
        )
    } else {
        (handle.path.to_string_lossy().into_owned(), "external")
    };
    let mut result = json!({"handleId":handle_id,"reopenToken":handle.token,"previewKey":preview_key,
        "displayPath":format!("服务器：{display_path}"),"absolutePath":handle.path,"pathPresentation":presentation,"fileName":handle.name,"size":content.size,"mime":mime,"extension":extension,"kind":kind,
        "hasExternalUpdate":false,"contentVersion":version,"contentGeneration":generation,"capabilities":["read","download"]});
    if let Some(restore) = &handle.restore {
        result["restoreRequest"] = restore.clone();
    }
    if handle.allow_children {
        result["capabilities"]
            .as_array_mut()
            .expect("capabilities")
            .push(json!("read_child"));
    }
    Ok((result, content.analysis.expect("metadata analysis")))
}

pub async fn files(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(body): Json<FileRequest>,
) -> Json<Value> {
    let client = DraftClient::verified_web(&session.client_id).expect("Host editor identity");
    let Ok(_permit) = state.uploads.clone().try_acquire_owned() else {
        return Json(failure("read_failed"));
    };
    let result = file_operation(&state, &client, &session, body, Arc::new(_permit)).await;
    Json(result.unwrap_or_else(|error| {
        failure(match error.to_string().as_str() {
            "file_too_large" => "file_too_large",
            "decode_failed" => "decode_failed",
            "file_unreadable" => "attachment_unreadable",
            "not_regular_file" => "not_regular_file",
            "outside_authorized_root" => "outside_authorized_root",
            "file_not_found" => "file_not_found",
            "source_not_authorized" => "source_not_authorized",
            "node_offline" => "node_offline",
            "tenant_unavailable" => "tenant_unavailable",
            _ => "read_failed",
        })
    }))
}

fn normalize_thread_scope(value: &mut Value) -> Result<()> {
    if let Some(object) = value.as_object_mut() {
        if let Some(id) = object.remove("campId") {
            ensure!(!object.contains_key("threadId"), "source_not_authorized");
            object.insert("threadId".to_string(), id);
        }
    }
    Ok(())
}

/// File actions a member Session may perform. Owner actions that name Host
/// locations stay Owner-only; previews and composer attachment changes operate
/// on the member's own Core and upload spool, never the Host's.
const MEMBER_FILE_ACTIONS: [&str; 13] = [
    "open",
    "restore",
    "reload",
    "reopen",
    "release",
    "updates",
    "readPage",
    "resolveLine",
    "readText",
    "readHtml",
    // These existing internal RPCs are editor-scoped on the tenant's own Core.
    "removePastedText",
    "discardPastedText",
    "restoreComposerAttachments",
];

async fn file_operation(
    state: &WebState,
    client: &DraftClient,
    session: &Arc<Session>,
    body: FileRequest,
    permit: Arc<tokio::sync::OwnedSemaphorePermit>,
) -> Result<Value> {
    let scope = SourceScope::resolve(state, session).await?;
    if scope.member().is_some() {
        ensure!(
            MEMBER_FILE_ACTIONS.contains(&body.action.as_str()),
            "source_not_authorized"
        );
    }
    let mut request = body.request;
    normalize_thread_scope(&mut request)?;
    if request["kind"] == "attachment" {
        if let Some(locator) = request.get_mut("locator") {
            normalize_thread_scope(locator)?;
        }
    }
    if body.action == "attachmentLocation" {
        return core_value(&scope, state, client, "camp.attachments.location", request).await;
    }
    if matches!(
        body.action.as_str(),
        "removePastedText" | "discardPastedText"
    ) {
        let method = if body.action == "removePastedText" {
            "host.upload.removePastedText"
        } else {
            "host.upload.discardPastedText"
        };
        return core_value(&scope, state, client, method, request).await;
    }
    if body.action == "restoreComposerAttachments" {
        return core_value(&scope, state, client, "host.upload.restore", request).await;
    }
    if body.action == "updates" {
        let handles: Vec<_> = state
            .files
            .0
            .lock()
            .expect("file registry poisoned")
            .iter()
            .filter(|(_, handle)| admits(&state.sessions, &scope, client, handle))
            .map(|(id, handle)| (id.clone(), handle.clone()))
            .collect();
        let mut updates: HashMap<String, Vec<String>> = HashMap::new();
        for (_, handle) in handles {
            let changed = match tokio::fs::metadata(&handle.path).await {
                Ok(meta) => {
                    meta.len() != handle.version["size"].as_u64().unwrap_or_default()
                        || meta
                            .modified()
                            .ok()
                            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|time| time.as_millis())
                            != handle.version["mtimeMs"].as_u64().map(u128::from)
                }
                Err(_) => true,
            };
            if changed {
                let key = preview_key(&handle);
                if let Some(camp_id) = handle.source["threadId"].as_str() {
                    updates.entry(camp_id.to_owned()).or_default().push(key);
                }
            }
        }
        return Ok(
            json!({"ok":true,"value":updates.into_iter().map(|(camp_id,preview_keys)|json!({"threadId":camp_id,"previewKeys":preview_keys})).collect::<Vec<_>>()}),
        );
    }
    if matches!(body.action.as_str(), "open" | "restore")
        && request["kind"] == "camp_workspace"
        && let Some(mut handle) =
            cached_remote_workspace(state, client, session, &request, &permit).await?
    {
        let id = new_token()?;
        let (file, analysis) = metadata(&handle, &id, &permit).await?;
        handle.analysis = Some(analysis);
        handle.version = file["contentVersion"].clone();
        let mut handles = state.files.0.lock().expect("file registry poisoned");
        check_handle_capacity(
            handles.values().map(|handle| handle.client.as_str()),
            client.id(),
        )?;
        handles.insert(id, handle);
        return Ok(json!({"ok":true,"value":{"kind":"file_preview","file":file}}));
    }
    if matches!(body.action.as_str(), "open" | "restore") {
        if request["kind"] == "run_evidence" && request["action"] == "review" {
            // Runtime evidence describes Host runs; it stays an Owner capability.
            ensure!(scope.is_owner(), "source_not_authorized");
            let value =
                core_value(&scope, state, client, "filePreview.resolveSource", request).await?;
            ensure!(value["kind"] == "evidence_review", "source_not_authorized");
            return Ok(json!({"ok":true,"value":value}));
        }
        let id = new_token()?;
        let mut handle = if request["kind"] == "child_of_handle" {
            let parent = state
                .files
                .0
                .lock()
                .expect("file registry poisoned")
                .get(
                    request["parentHandleId"]
                        .as_str()
                        .context("source_not_authorized")?,
                )
                .filter(|h| {
                    admits(&state.sessions, &scope, client, h)
                        && request
                            .get("threadId")
                            .is_none_or(|camp| *camp == h.source["threadId"])
                        && h.allow_children
                })
                .cloned()
                .context("source_not_authorized")?;
            reauthorize(&scope, state, client, &parent).await?;
            let path = if let Some(member) = scope.member() {
                member_child_path(
                    member,
                    &parent,
                    request["rawReference"]
                        .as_str()
                        .context("source_not_authorized")?,
                )?
            } else {
                let candidate = reference_path(
                    request["rawReference"]
                        .as_str()
                        .context("source_not_authorized")?,
                    parent.path.parent().context("source_not_authorized")?,
                )?;
                let path = tokio::fs::canonicalize(candidate)
                    .await
                    .context("file_not_found")?;
                ensure!(path.starts_with(&parent.root), "outside_authorized_root");
                path
            };
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .context("source_not_authorized")?
                .to_owned();
            // Match Desktop: only project children get a durable independent
            // restore request. External children retain their exact parent source.
            let workspace = json!({"kind":"camp_workspace","threadId":parent.source["threadId"],"rawReference":"."});
            let restore = if let Ok(root) = resolve(&scope, state, client, &workspace).await {
                path.strip_prefix(&root.root).ok().and_then(|relative| relative.to_str()).map(|relative|
                    json!({"kind":"camp_workspace","threadId":parent.source["threadId"],"rawReference":relative}))
            } else {
                None
            };
            Handle {
                path,
                name,
                restore,
                preview_token: new_token()?,
                session: session.clone(),
                token: new_token()?,
                version: Value::Null,
                analysis: None,
                ..parent
            }
        } else {
            let resolved = resolve(&scope, state, client, &request).await?;
            let workspace =
                json!({"kind":"camp_workspace","threadId":request["threadId"],"rawReference":"."});
            let project_root = if request["kind"] == "attachment" {
                None
            } else {
                resolve(&scope, state, client, &workspace)
                    .await
                    .ok()
                    .map(|source| source.root)
            };
            Handle {
                project_root,
                client: client.id().to_owned(),
                tenant: scope.member().map(|member| member.tenant.user_id.clone()),
                source: request.clone(),
                restore: Some(request),
                anchor_path: resolved.path.clone(),
                path: resolved.path,
                root: resolved.root,
                allow_children: resolved.allow_children,
                name: resolved.name,
                preview_token: new_token()?,
                session: session.clone(),
                token: new_token()?,
                version: Value::Null,
                analysis: None,
                cached: false,
            }
        };
        let (file, analysis) = metadata(&handle, &id, &permit).await?;
        handle.analysis = Some(analysis);
        handle.version = file["contentVersion"].clone();
        let mut handles = state.files.0.lock().expect("file registry poisoned");
        check_handle_capacity(
            handles.values().map(|handle| handle.client.as_str()),
            client.id(),
        )?;
        handles.insert(id, handle);
        return Ok(json!({"ok":true,"value":{"kind":"file_preview","file":file}}));
    }
    let (id, handle) = {
        let handles = state.files.0.lock().expect("file registry poisoned");
        if body.action == "reopen" {
            handles
                .iter()
                .find(|(_, handle)| {
                    admits(&state.sessions, &scope, client, handle)
                        && Some(handle.token.as_str()) == request["reopenToken"].as_str()
                        && handle.source["threadId"] == request["threadId"]
                })
                .map(|(id, handle)| (id.clone(), handle.clone()))
        } else {
            request["handleId"].as_str().and_then(|id| {
                handles
                    .get(id)
                    .filter(|handle| admits(&state.sessions, &scope, client, handle))
                    .map(|handle| (id.to_owned(), handle.clone()))
            })
        }
        .context("source_not_authorized")?
    };
    if body.action == "release" {
        state
            .files
            .0
            .lock()
            .expect("file registry poisoned")
            .remove(&id);
        return Ok(json!({"released":true}));
    }
    reauthorize(&scope, state, client, &handle).await?;
    if matches!(body.action.as_str(), "reload" | "reopen") {
        ensure!(
            Some(handle.token.as_str()) == request["reopenToken"].as_str(),
            "source_not_authorized"
        );
        let (value, analysis) = metadata(&handle, &id, &permit).await?;
        if let Some(current) = state
            .files
            .0
            .lock()
            .expect("file registry poisoned")
            .get_mut(&id)
        {
            current.version = value["contentVersion"].clone();
            current.analysis = Some(analysis);
        }
        return Ok(
            json!({"ok":true,"value":if body.action=="reopen" { json!({"kind":"file_preview","file":value}) } else { value }}),
        );
    }
    let selection = match body.action.as_str() {
        "readPage" => Selection::Page {
            offset: request["offset"].as_u64().context("read_failed")?,
            maximum: request
                .get("maxBytes")
                .map(|v| v.as_u64().context("read_failed"))
                .transpose()?
                .unwrap_or(256 * 1024)
                .clamp(1, 256 * 1024),
        },
        "resolveLine" => Selection::Line {
            requested: request["line"]
                .as_u64()
                .filter(|line| *line > 0)
                .context("read_failed")?,
        },
        "readHtml" | "readText" => Selection::All,
        _ => anyhow::bail!("source_not_authorized"),
    };
    // The member fence runs before the descriptor is opened and again after the
    // bytes are read: a revoked Session or a moved path never yields content.
    member_read_fence(state, &scope, &handle)?;
    let known = handle.analysis.filter(|analysis| {
        Some(analysis.generation.as_str()) == request["expectedGeneration"].as_str()
    });
    let content = content::read_known(&handle.path, selection, known, Some(permit)).await?;
    if let Some(member) = scope.member() {
        ensure!(state.sessions.is_live(&handle.session), "session_required");
        check_tenant_path(&member.root, &handle.path)?;
    }
    let (bytes, version, generation) = (content.bytes, content.version, content.generation);
    ensure!(
        Some(generation.as_str()) == request["expectedGeneration"].as_str(),
        "read_failed"
    );
    match body.action.as_str() {
        "readPage" => {
            let Selection::Page { offset, maximum } = selection else {
                unreachable!()
            };
            ensure!(content.text, "decode_failed");
            ensure!(offset <= content.size as u64, "read_failed");
            // The window includes up to three extra bytes to finish its last
            // scalar; a non-boundary start is always rejected.
            let text = match std::str::from_utf8(&bytes) {
                Ok(text) => text,
                Err(error) if error.error_len().is_none() => {
                    std::str::from_utf8(&bytes[..error.valid_up_to()])?
                }
                Err(_) => anyhow::bail!("read_failed"),
            };
            let (_, local_end) = page_range(text, 0, maximum)?;
            let end = offset as usize + local_end;
            Ok(
                json!({"ok":true,"value":{"text":&text[..local_end],"startOffset":offset,"endOffset":end,"startLine":content.line,
                "hasPrevious":offset>0,"hasNext":end<content.size,"contentGeneration":generation,"contentVersion":version}}),
            )
        }
        "resolveLine" => {
            ensure!(content.text, "decode_failed");
            Ok(
                json!({"ok":true,"value":{"offset":content.line_offset,"line":content.line,"contentGeneration":generation}}),
            )
        }
        "readHtml" | "readText" => {
            let html = std::path::Path::new(&handle.name)
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm")
                });
            if body.action == "readHtml" {
                ensure!(html, "source_not_authorized");
            } else {
                ensure!(
                    bytes.len() <= if html { 4 } else { 2 } * 1024 * 1024,
                    "file_too_large"
                );
            }
            let text = std::str::from_utf8(&bytes).context("decode_failed")?;
            Ok(
                json!({"ok":true,"value":{"text":text,"contentGeneration":generation,"contentVersion":version,
                    "resourceBasePath": if body.action == "readHtml" && handle.allow_children {
                        let relative = handle.path.strip_prefix(&handle.root)?.parent().context("source_not_authorized")?;
                        let mut base = url::Url::parse("http://preview.invalid/")?;
                        { let mut segments = base.path_segments_mut().map_err(|_| anyhow::anyhow!("source_not_authorized"))?;
                          segments.push("preview-assets").push(&handle.preview_token);
                          for part in relative.components() { segments.push(part.as_os_str().to_str().context("source_not_authorized")?); }
                          segments.push(""); }
                        Some(base.path().to_owned())
                    } else { None }
                }}),
            )
        }
        _ => anyhow::bail!("source_not_authorized"),
    }
}

// Binary resources keep the same editor/source/generation fences as JSON reads.
// Only the representation changes; blobs still contain the complete bounded file.
pub async fn binary(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(body): Json<FileRequest>,
) -> Response {
    let Ok(_permit) = state.uploads.clone().try_acquire_owned() else {
        return Json(failure("read_failed")).into_response();
    };
    let permit = Arc::new(_permit);
    let result = async {
        ensure!(
            matches!(
                body.action.as_str(),
                "readBinary" | "readChildImage" | "download"
            ),
            "source_not_authorized"
        );
        let scope = SourceScope::resolve(&state, &session)
            .await
            .context("tenant_unavailable")?;
        let client = DraftClient::verified_web(&session.client_id).expect("Host editor identity");
        let mut request = body.request;
        normalize_thread_scope(&mut request)?;
        if request["kind"] == "attachment" {
            if let Some(locator) = request.get_mut("locator") {
                normalize_thread_scope(locator)?;
            }
        }
        let handle = state
            .files
            .0
            .lock()
            .expect("file registry poisoned")
            .get(
                request["handleId"]
                    .as_str()
                    .context("source_not_authorized")?,
            )
            .filter(|handle| admits(&state.sessions, &scope, &client, handle))
            .cloned()
            .context("source_not_authorized")?;
        reauthorize(&scope, &state, &client, &handle).await?;
        member_read_fence(&state, &scope, &handle)?;
        let parent = content::read(
            &handle.path,
            if body.action == "readChildImage" {
                Selection::Digest
            } else {
                Selection::All
            },
            Some(permit.clone()),
        )
        .await?;
        let (mut bytes, mut version, mut generation) =
            (parent.bytes, parent.version, parent.generation);
        ensure!(
            Some(generation.as_str()) == request["expectedGeneration"].as_str(),
            "read_failed"
        );
        if body.action == "readChildImage" {
            ensure!(handle.allow_children, "source_not_authorized");
            let path = if let Some(member) = scope.member() {
                member_child_path(
                    member,
                    &handle,
                    request["rawReference"]
                        .as_str()
                        .context("source_not_authorized")?,
                )?
            } else {
                let candidate = reference_path(
                    request["rawReference"]
                        .as_str()
                        .context("source_not_authorized")?,
                    handle.path.parent().context("source_not_authorized")?,
                )?;
                let path = tokio::fs::canonicalize(candidate)
                    .await
                    .context("file_not_found")?;
                ensure!(path.starts_with(&handle.root), "outside_authorized_root");
                path
            };
            (bytes, version, generation) = content(&path, Some(permit.clone())).await?;
        }
        // The post-read fence: a revoked Session or a path moved out of the tenant
        // never produces a body.
        member_read_fence(&state, &scope, &handle)?;
        let mime = if body.action == "download" {
            "application/octet-stream"
        } else {
            image_mime(&bytes).context("decode_failed")?
        };
        let mut response = ([(header::CONTENT_TYPE, mime)], bytes).into_response();
        response
            .headers_mut()
            .insert("x-loom-content-generation", generation.parse()?);
        response
            .headers_mut()
            .insert("x-loom-content-version", version.to_string().parse()?);
        if body.action == "download" {
            response.headers_mut().insert(
                header::CONTENT_DISPOSITION,
                disposition(&handle.name).parse()?,
            );
        }
        Ok::<_, anyhow::Error>(response)
    }
    .await;
    result.unwrap_or_else(|error| {
        Json(failure(match error.to_string().as_str() {
            "file_too_large" => "file_too_large",
            "decode_failed" => "decode_failed",
            "file_unreadable" => "attachment_unreadable",
            "not_regular_file" => "not_regular_file",
            "outside_authorized_root" => "outside_authorized_root",
            "file_not_found" => "file_not_found",
            "source_not_authorized" => "source_not_authorized",
            "node_offline" => "node_offline",
            "tenant_unavailable" => "tenant_unavailable",
            _ => "read_failed",
        }))
        .into_response()
    })
}

pub(super) fn disposition(name: &str) -> String {
    let encoded: String = name
        .as_bytes()
        .iter()
        .map(|byte| format!("%{byte:02X}"))
        .collect();
    format!("attachment; filename*=UTF-8''{encoded}")
}

pub async fn attachment(
    State(state): State<WebState>,
    Extension(session): Extension<Arc<Session>>,
    Json(mut locator): Json<Value>,
) -> Response {
    let result = async {
        normalize_thread_scope(&mut locator)?;
        let source = json!({"kind":"attachment","threadId":locator["threadId"],"locator":locator});
        let target = download_source(&state, &session, source).await?;
        let (bytes, _, _) = if let Some(root) = &target.tenant_root_guard {
            check_tenant_path(root, &target.path)?;
            let (file, _) = downloads::open(&target.path, Some(root), ()).await?;
            // Retain the preview read limit for the legacy byte endpoint.
            let bytes = blocking((), move || {
                use std::io::Read;
                let mut bytes = Vec::new();
                const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;
                file.take((MAX_ATTACHMENT_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)?;
                ensure!(bytes.len() <= MAX_ATTACHMENT_BYTES, "file_too_large");
                Ok(bytes)
            })
            .await?;
            (bytes, Value::Null, String::new())
        } else {
            content(&target.path, None).await?
        };
        if target.tenant_root_guard.is_some() {
            ensure!(state.sessions.is_live(&session), "session_required");
        }
        let name = target.name;
        // Encode every UTF-8 byte: no source name can inject a response header or
        // silently lose its original extension in a browser download.
        let disposition = disposition(&name);
        Ok::<_, anyhow::Error>(
            (
                [
                    (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
                    (header::CONTENT_DISPOSITION, disposition),
                ],
                bytes,
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|_| error(StatusCode::NOT_FOUND, "attachment_unavailable"))
}

// A sandbox document receives only this handle-scoped resource capability. It
// cannot use the editing Session or turn a path into a new file capability.
pub async fn preview_asset(
    State(state): State<WebState>,
    Path((token, relative)): Path<(String, String)>,
) -> Response {
    let result = async {
        let handle = state
            .files
            .0
            .lock()
            .expect("file registry poisoned")
            .values()
            .find(|handle| handle.preview_token == token && handle.allow_children)
            .cloned()
            .context("source_not_authorized")?;
        ensure!(
            state.sessions.is_live(&handle.session),
            "source_not_authorized"
        );
        let client = DraftClient::verified_web(&handle.client)?;
        // A member asset is rebuilt from the handle's own Session: the same tenant,
        // the same live Session, and the same tenant boundary as the preview that
        // opened it. There is no Session in this route to re-derive from.
        let scope = handle_scope(&state, &handle).await?;
        reauthorize(&scope, &state, &client, &handle).await?;
        member_read_fence(&state, &scope, &handle)?;
        // Axum decodes the route once. Do not give encoded separators, dot
        // segments, absolute paths or Windows syntax another interpretation.
        ensure!(
            relative.len() <= 8192
                && !relative.is_empty()
                && relative.split('/').all(|part| !part.is_empty()
                    && part != "."
                    && part != ".."
                    && !part
                        .chars()
                        .any(|c| c == '\\' || c == ':' || c.is_control())),
            "outside_authorized_root"
        );
        let candidate = handle.root.join(&relative);
        if let Some(member) = scope.member() {
            // Judged on the joined candidate, before canonicalization could absorb a
            // link: the sandbox document addresses a child of the authorized root, and
            // the child is checked against the whole tenant boundary too.
            check_tenant_path(&member.root, &candidate)?;
        }
        let path = tokio::fs::canonicalize(&candidate)
            .await
            .context("file_not_found")?;
        ensure!(path.starts_with(&handle.root), "outside_authorized_root");
        let mime = match path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "html" | "htm" => "text/html; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "json" | "map" => "application/json",
            "txt" => "text/plain; charset=utf-8",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "avif" => "image/avif",
            "ico" => "image/x-icon",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "ttf" => "font/ttf",
            "otf" => "font/otf",
            "wasm" => "application/wasm",
            "mp4" => "video/mp4",
            "webm" => "video/webm",
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "ogg" => "audio/ogg",
            _ => anyhow::bail!("source_not_authorized"),
        };
        let permit = state.uploads.clone().try_acquire_owned()?;
        let (bytes, _, _) = content(&path, Some(Arc::new(permit))).await?;
        ensure!(
            tokio::fs::canonicalize(&candidate).await? == path,
            "outside_authorized_root"
        );
        ensure!(
            state.sessions.is_live(&handle.session),
            "source_not_authorized"
        );
        ensure!(
            state
                .files
                .0
                .lock()
                .expect("file registry poisoned")
                .values()
                .any(|current| current.preview_token == token),
            "source_not_authorized"
        );
        Ok::<_, anyhow::Error>(([(header::CONTENT_TYPE, mime)], bytes).into_response())
    }
    .await;
    result.unwrap_or_else(|_| error(StatusCode::NOT_FOUND, "preview_resource_unavailable"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn member_paths_reject_foreign_tenants_host_files_and_dot_segments() {
        let base = std::env::temp_dir().join(format!("tenant-boundary-{}", uuid::Uuid::new_v4()));
        let a = base.join("a");
        let b = base.join("b");
        for root in [&a, &b] {
            std::fs::create_dir_all(root.join("core/uploads/attempt")).unwrap();
            std::fs::write(root.join("core/uploads/attempt/source"), b"private").unwrap();
        }
        let own = a.join("core/uploads/attempt/source");
        assert!(check_tenant_path(&a, &own).is_ok());
        assert!(check_tenant_path(&b, &own).is_err());
        assert!(check_tenant_path(&a, &b.join("core/uploads/attempt/source")).is_err());
        assert!(check_tenant_path(&a, &a.join("core/uploads/../secret")).is_err());
        std::fs::write(a.join("core/secret"), b"secret").unwrap();
        assert!(check_tenant_path(&a, &a.join("core/secret")).is_err());
        #[cfg(unix)]
        {
            let link = a.join("core/uploads/link");
            std::os::unix::fs::symlink(b.join("core/uploads/attempt"), &link).unwrap();
            assert!(check_tenant_path(&a, &link.join("source")).is_err());
            std::fs::remove_file(link).unwrap();
        }
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn member_workspace_tree_is_the_only_project_subtree() {
        let base = std::env::temp_dir().join(format!("tenant-workspaces-{}", uuid::Uuid::new_v4()));
        let a = base.join("a");
        let b = base.join("b");
        for root in [&a, &b] {
            std::fs::create_dir_all(root.join("workspaces/project/docs")).unwrap();
            std::fs::create_dir_all(root.join("core")).unwrap();
            std::fs::write(root.join("workspaces/project/docs/a.md"), b"own").unwrap();
            std::fs::write(root.join("core/loom.sqlite"), b"db").unwrap();
        }
        let own = a.join("workspaces/project/docs/a.md");
        // The tenant's own workspace entry is a member path; nothing else is.
        assert!(check_tenant_path(&a, &own).is_ok());
        assert!(check_tenant_path(&b, &own).is_err());
        assert!(check_tenant_path(&a, &a.join("workspaces/project/../project/docs/a.md")).is_err());
        assert!(check_tenant_path(&a, &a.join("core/loom.sqlite")).is_err());
        #[cfg(unix)]
        {
            let link = a.join("workspaces/link");
            std::os::unix::fs::symlink(b.join("workspaces/project"), &link).unwrap();
            assert!(check_tenant_path(&a, &link.join("docs/a.md")).is_err());
            std::fs::remove_file(link).unwrap();
        }
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn member_file_kinds_exclude_runtime_evidence_and_skills() {
        for kind in ["camp_workspace", "message_reference"] {
            assert!(member_source_kind_allowed(Some(kind)), "{kind}");
        }
        for kind in [
            "run_evidence",
            "run_activity_file",
            "skill_reference",
            "child_of_handle",
            "",
        ] {
            assert!(!member_source_kind_allowed(Some(kind)), "{kind}");
        }
        assert!(!member_source_kind_allowed(None));
    }

    #[test]
    fn member_references_are_admitted_before_any_join_can_normalize_them() {
        assert_eq!(
            member_reference("docs/a.md").unwrap(),
            PathBuf::from("docs/a.md")
        );
        // The one-time decode the Owner's URL join applies, judged as components.
        assert_eq!(
            member_reference("a%20b.md").unwrap(),
            PathBuf::from("a b.md")
        );
        assert_eq!(
            member_reference("100%.md").unwrap(),
            PathBuf::from("100%.md")
        );
        assert_eq!(
            member_reference("docs/a.md#L3").unwrap(),
            PathBuf::from("docs/a.md")
        );
        assert_eq!(
            member_reference("docs/a.md:3:2").unwrap(),
            PathBuf::from("docs/a.md")
        );
        assert!(member_reference(".").unwrap().as_os_str().is_empty());
        // Every escape shape is refused as text, before a canonicalize could absorb it.
        for raw in [
            "../secret.md",
            "a/../../secret.md",
            "%2e%2e/secret.md",
            "a%2f..%2fsecret.md",
            "/etc/passwd",
            "file:///etc/passwd",
            r"C:\Windows\win.ini",
            r"\\server\share\a.md",
            r"..\secret.md",
            "https://example.com/a.md",
            "a\0b",
            "a\nb",
        ] {
            assert!(member_reference(raw).is_err(), "{raw:?}");
        }
    }

    #[test]
    fn member_handles_are_bound_to_one_tenant_one_editor_and_a_live_session() {
        let administrator = new_token().unwrap();
        let roster = crate::auth::CloudUsers::parse(&format!(
            "member-a={},member-b={}",
            new_token().unwrap(),
            new_token().unwrap()
        ));
        let sessions = Sessions::new_with_cloud_users(&administrator, roster).unwrap();
        let grant = sessions.authorize_cloud_login(&administrator).ok().unwrap();
        let a = sessions.find_cloud_user("member-a").unwrap();
        let b = sessions.find_cloud_user("member-b").unwrap();
        // One browser editor identity, re-issued to a second member.
        let editor = new_token().unwrap();
        let (_, session_a) = sessions
            .issue_cloud(grant.generation, editor.clone(), &a)
            .ok()
            .unwrap();
        let anchor = PathBuf::from("tenant-a/workspaces/project/docs/a.md");
        let handle = Handle {
            client: editor.clone(),
            tenant: Some("member-a".to_owned()),
            session: session_a.clone(),
            preview_token: new_token().unwrap(),
            source: Value::Null,
            path: anchor.clone(),
            anchor_path: anchor,
            root: PathBuf::from("tenant-a/workspaces/project"),
            allow_children: true,
            restore: None,
            project_root: None,
            name: "a.md".to_owned(),
            token: new_token().unwrap(),
            version: Value::Null,
            analysis: None,
            cached: false,
        };
        let owner_handle = Handle {
            tenant: None,
            ..handle.clone()
        };
        assert!(handle_bound(&handle, &editor, false, "member-a"));
        // The same editor id in another member never inherits the handle, and an
        // Owner Session never uses a member handle (or a member an Owner one).
        assert!(!handle_bound(&handle, &editor, false, "member-b"));
        assert!(!handle_bound(&handle, &editor, true, ""));
        assert!(!handle_bound(&owner_handle, &editor, false, "member-a"));
        assert!(handle_bound(&owner_handle, &editor, true, ""));
        assert!(!handle_bound(&handle, "another-editor", false, "member-a"));
        // Liveness is the second fence: re-issuing the same editor id to another
        // identity ends the first Session, so the handle stops answering.
        assert!(sessions.is_live(&session_a));
        let (_, _session_b) = sessions
            .issue_cloud(grant.generation, editor.clone(), &b)
            .ok()
            .unwrap();
        assert!(!sessions.is_live(&session_a));
    }

    #[test]
    fn remote_preview_identity_cannot_select_a_filesystem_root() {
        let directory = std::env::temp_dir().join("loom-owned-data");
        let namespace = directory.join("workspace-preview");
        let mut seen = std::collections::HashSet::new();
        for mission_id in [
            "rvm_example",
            "../../outside",
            "/tmp/outside",
            r"C:\outside",
            r"..\..\outside",
            r"\\server\share",
            "a:b",
            "",
            "mission\0id",
        ] {
            let root = remote_preview_cache_root(&directory, mission_id);
            assert_eq!(root.parent(), Some(namespace.as_path()));
            let segment = root.file_name().unwrap().to_str().unwrap();
            assert_eq!(segment.len(), 64);
            assert!(segment.bytes().all(|byte| byte.is_ascii_hexdigit()));
            assert_eq!(root, remote_preview_cache_root(&directory, mission_id));
            assert!(seen.insert(root));
        }
    }

    #[test]
    fn cached_and_local_previews_share_per_client_and_global_capacity() {
        let mut clients = vec!["alice"; 31];
        clients.extend(vec!["bob"; 96]);
        assert!(check_handle_capacity(clients.iter().copied(), "alice").is_ok());
        clients.push("alice");
        assert!(check_handle_capacity(clients.iter().copied(), "charlie").is_err());
        clients.pop();
        clients[31] = "alice";
        assert!(check_handle_capacity(clients.iter().copied(), "alice").is_err());
        assert!(check_handle_capacity(clients.iter().copied(), "charlie").is_ok());
        clients.remove(0);
        assert!(check_handle_capacity(clients.iter().copied(), "alice").is_ok());
        assert!(check_handle_capacity(std::iter::empty(), "alice").is_ok());
    }

    #[test]
    fn remote_preview_uses_executor_relative_paths_without_truncating_drive_or_stream_names() {
        for root in [r"C:\Users\fixture\worktree", "/srv/fixture/worktree"] {
            for reference in [
                "docs/a.md",
                "docs/a.md#L3",
                "docs/a.md:3:2",
                "`docs/a.md:3-5`",
            ] {
                let path = reference_path_text(reference).unwrap();
                assert_eq!(
                    crate::nodes::workspace_query_relative("remote", root, path),
                    Ok("docs/a.md".to_owned())
                );
            }
            for reference in [
                r"C:\secret.md",
                "C:secret.md",
                "file:stream",
                "../secret.md:3",
                r"..\secret.md#L3",
                "/etc/passwd",
                r"\\server\share\a.md",
            ] {
                let path = reference_path_text(reference).unwrap();
                assert!(
                    crate::nodes::workspace_query_relative("remote", root, path).is_err(),
                    "{reference:?} must not gain authorization by losing its prefix"
                );
            }
        }
        assert!(reference_path_text("a\0b").is_err());
        assert!(reference_path_text("a\nb").is_err());
    }

    #[test]
    fn core_file_sources_include_exact_run_activity_files() {
        for kind in [
            "camp_workspace",
            "message_reference",
            "run_evidence",
            "run_activity_file",
        ] {
            assert!(is_core_file_source_kind(Some(kind)));
        }
        assert!(!is_core_file_source_kind(Some("authorized_root")));
        assert!(!is_core_file_source_kind(None));
    }

    // Owns UTF-8/byte offsets at the new HTTP paging seam. The Desktop reader
    // cannot exercise this Rust boundary; no database or real file is needed.
    #[test]
    fn page_boundaries_preserve_scalars_and_progress() {
        let base = std::env::temp_dir().join("workspace");
        for reference in ["./a%20b.md#L3", "./a%20b.md:3:2", "`./a%20b.md:3-5`"] {
            assert_eq!(
                reference_path(reference, &base).unwrap(),
                base.join("a b.md")
            );
        }
        let uri = url::Url::from_file_path(base.join("a b.md")).unwrap();
        assert_eq!(
            reference_path(uri.as_str(), &base).unwrap(),
            base.join("a b.md")
        );
        #[cfg(windows)]
        {
            for reference in [
                r"C:\external\a%20b.md:3:2",
                "C:/external/a%20b.md#L3",
                "file:///C:/external/a%20b.md",
            ] {
                assert_eq!(
                    reference_path(reference, &base).unwrap(),
                    PathBuf::from(r"C:\external\a b.md")
                );
            }
            assert_eq!(
                reference_path(r"C:\external\a%2520b.md", &base).unwrap(),
                PathBuf::from(r"C:\external\a%20b.md")
            );
            assert!(reference_path(r"\\remote\share\a.md", &base).is_err());
            assert!(reference_path("C:relative.md", &base).is_err());
        }
        assert!(reference_path("https://example.com/a.md", &base).is_err());
        assert!(reference_path("file://example.com/a.md", &base).is_err());
        let text = "a你好\n🌸z";
        assert_eq!(page_range(text, 0, 3).unwrap(), (0, 1));
        assert_eq!(page_range(text, 1, 1).unwrap(), (1, 4));
        assert_eq!(page_range(text, 7, 3).unwrap(), (7, 8));
        assert_eq!(page_range(text, 8, 1).unwrap(), (8, 12));
        assert_eq!(page_range(text, 13, 1).unwrap(), (13, 13));
        assert!(page_range(text, 2, 5).is_err());
        assert!(page_range(text, u64::MAX, 1).is_err());
    }
}
