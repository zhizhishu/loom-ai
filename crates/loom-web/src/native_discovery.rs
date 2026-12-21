//! Authenticated, read-only catalog of the four admitted native client programs
//! and the native Skills / MCP servers / Rules / Hooks they declare.
//!
//! Boundaries this module keeps:
//!
//! * It never writes, mutates, links, deletes or copies a native file, and it
//!   creates no second registry. It is a projection of files that already exist.
//! * It never executes a hook, an MCP command, a Runtime or a version probe.
//!   Hook bodies are described, never run; MCP bodies are never returned.
//! * Only the live Owner may change the discovery home. Catalog / preview /
//!   import never accept paths: their optional workspace is resolved by Core.
//! * No secret value, URL query, userinfo, command argument or environment
//!   value leaves this module.

mod import;
#[path = "native_discovery/parse.rs"]
mod parse_impl;

// Keep the existing parser and scan topology. Fence content reads at the shared
// leaf, including every re-read for previews and consented MCP import.
mod parse {
    pub(crate) use super::parse_impl::*;
    use super::{SOURCE_FENCE, parse_impl};
    use anyhow::{Result, ensure};
    use std::path::Path;

    fn checked(path: &Path, limit: u64, original: fn(&Path) -> Result<Vec<u8>>) -> Result<Vec<u8>> {
        use std::io::Read as _;
        SOURCE_FENCE.with_borrow(|slot| {
            let Some(fence) = slot else {
                return original(path);
            };
            ensure!(fence.permits_file(path), "native_link_refused");
            // The same native no-follow handle walk used by the workspace API:
            // replacing an admitted parent or leaf cannot redirect this read.
            let file =
                loom_core::local_attachment_snapshot::open_resolved_file_without_following(path)?;
            let meta = file.metadata()?;
            ensure!(
                meta.is_file() && meta.len() <= limit,
                "native_file_unreadable"
            );
            let mut bytes = Vec::new();
            file.take(limit + 1).read_to_end(&mut bytes)?;
            ensure!(bytes.len() as u64 <= limit, "native_file_too_large");
            ensure!(
                fence.permits_declarations(path, &bytes),
                "native_declared_root_refused"
            );
            Ok(bytes)
        })
    }
    pub(crate) fn read_bounded(path: &Path) -> Result<Vec<u8>> {
        checked(path, MAX_FILE_BYTES, parse_impl::read_bounded)
    }
    pub(crate) fn read_bounded_native_config(path: &Path) -> Result<Vec<u8>> {
        let limit = if path.file_name() == Some(std::ffi::OsStr::new(".claude.json")) {
            MAX_CLAUDE_CONFIG_BYTES
        } else {
            MAX_FILE_BYTES
        };
        checked(path, limit, parse_impl::read_bounded_native_config)
    }
}
mod scan;
#[cfg(test)]
mod tests;

type Session = Arc<crate::auth::Session>;
use crate::{WebState, error};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Extension, Json,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use loom_core::application::CoreService;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Wire contract for this surface. Bumped only with an incompatible change.
pub(crate) const PROTOCOL_VERSION: u32 = 1;
/// Host override at startup. Without it, inspect only the OS home variables.
pub(crate) const HOME_ENV: &str = "LOOM_NATIVE_DISCOVERY_HOME";
/// Owner switch for the DSH live source mode. Frozen at start-up, default off.
pub(crate) const DSH_SOURCE_MODE_ENV: &str = "LOOM_NATIVE_DSH_SOURCE_MODE";
/// The one DSH value this build understands: `dsh-claude` `sourceMode: live`.
pub(crate) const DSH_CLAUDE_LIVE: &str = "claude-live";
/// Rule and hook preview budget, in characters.
pub(crate) const PREVIEW_CHARS: usize = 8000;
const MAX_THREAD_ID: usize = 80;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_PATH_ENV_ENTRIES: usize = 256;

enum DiscoveryRootState {
    Auto(Option<PathBuf>),
    Custom(PathBuf),
}

impl DiscoveryRootState {
    fn path(&self) -> Option<&Path> {
        match self {
            Self::Auto(path) => path.as_deref(),
            Self::Custom(path) => Some(path),
        }
    }
}

pub(crate) struct NativeDiscovery {
    // None is the legacy explicitly-unconfigured test fixture. A live Host
    // always has a lock, even when automatic discovery found no usable home.
    // An Arc snapshot identifies a selection even if A -> B -> A while scanning.
    root: Option<RwLock<Arc<DiscoveryRootState>>>,
    dsh_claude_live: bool,
}

fn redirects(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn local_absolute(path: &Path) -> bool {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return false;
    }
    // A remote/device prefix must not trigger a network lookup or device open.
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return false;
    }
    true
}

fn admitted_dir(path: &Path) -> bool {
    local_absolute(path)
        && path
            .ancestors()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .all(|ancestor| {
                std::fs::symlink_metadata(ancestor)
                    .is_ok_and(|meta| meta.is_dir() && !redirects(&meta))
            })
}

// The scanner's fixed spellings are relative to these anchors. Check every
// existing component, not merely the final directory: a symlinked .pi/agent
// must not make an outside settings.json look like an admitted native file.
fn no_redirects_below(base: &Path, relative: &Path) -> bool {
    let mut path = base.to_path_buf();
    for part in relative.components() {
        let std::path::Component::Normal(name) = part else {
            return false;
        };
        path.push(name);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if redirects(&meta) => return false,
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return true,
            Err(_) => return false,
        }
    }
    true
}

fn validate_scan_input(input: &scan::ScanInput) -> bool {
    let home = &input.home;
    for base in std::iter::once(home).chain(input.workspace.iter()) {
        if !admitted_dir(base)
            || scan::RUNTIMES.iter().any(|runtime| {
                let path = scan::skill_root(base, runtime);
                !path
                    .strip_prefix(base)
                    .is_ok_and(|rel| no_redirects_below(base, rel))
            })
        {
            return false;
        }
    }
    // .claude.json is the legacy *fixed file* (Claude MCP), not a fifth directory.
    for relative in FIXED_FILES {
        if !no_redirects_below(home, Path::new(relative)) {
            return false;
        }
    }
    true
}

struct SourceFence {
    home: PathBuf,
    skills: Vec<PathBuf>,
}

impl SourceFence {
    fn new(input: &scan::ScanInput) -> Option<Self> {
        let home = input.home.canonicalize().ok()?;
        let mut skills = Vec::new();
        for base in std::iter::once(&input.home).chain(input.workspace.iter()) {
            let base = base.canonicalize().ok()?;
            skills.extend(
                scan::RUNTIMES
                    .iter()
                    .map(|kind| scan::skill_root(&base, kind)),
            );
        }
        Some(Self { home, skills })
    }

    fn permits_file(&self, path: &Path) -> bool {
        let Some(parent) = path.parent() else {
            return false;
        };
        if !admitted_dir(parent)
            || !std::fs::symlink_metadata(path)
                .is_ok_and(|meta| meta.is_file() && !redirects(&meta))
        {
            return false;
        }
        let Ok(path) = path.canonicalize() else {
            return false;
        };
        if self.skills.iter().any(|root| path.starts_with(root)) {
            return path.file_name() == Some(std::ffi::OsStr::new("SKILL.md"));
        }
        // Only named client files, never the rest of the user's home.
        FIXED_FILES.iter().any(|file| path == self.home.join(file))
    }

    fn permits_declarations(&self, path: &Path, bytes: &[u8]) -> bool {
        if !path.ends_with(".pi/agent/settings.json") {
            return true;
        }
        let Ok(value) = parse_impl::parse_json(bytes) else {
            return true;
        };
        let Some(entries) = value.get("skills").and_then(Value::as_array) else {
            return true;
        };
        // Validate the very bytes that will drive declared_roots. Do not check
        // one settings.json then trust a second read made by the scanner.
        entries
            .iter()
            .filter_map(Value::as_str)
            .take(16)
            .all(|entry| {
                let entry = entry.trim();
                let path = match entry
                    .strip_prefix("~/")
                    .or_else(|| entry.strip_prefix("~\\"))
                {
                    Some(tail) => self.home.join(tail),
                    None => PathBuf::from(entry),
                };
                if !local_absolute(&path) {
                    return false;
                }
                // Check the lexical anchor before even probing an absolute path.
                let lexical_home = path_for_comparison(&self.home);
                let lexical_path = path_for_comparison(&path);
                if !scan::RUNTIMES
                    .iter()
                    .any(|kind| lexical_path.starts_with(scan::skill_root(&lexical_home, kind)))
                {
                    return false;
                }
                if !admitted_dir(&path) {
                    return false;
                }
                path.canonicalize().is_ok_and(|dir| {
                    scan::RUNTIMES
                        .iter()
                        .any(|kind| dir.starts_with(scan::skill_root(&self.home, kind)))
                })
            })
    }
}

const FIXED_FILES: &[&str] = &[
    ".claude.json",
    ".claude/settings.json",
    ".claude/CLAUDE.md",
    ".codex/config.toml",
    ".codex/hooks.json",
    ".codex/AGENTS.md",
    ".dsh/settings.yaml",
    ".pi/agent/settings.json",
    ".pi/agent/mcp.json",
    ".pi/agent/AGENTS.md",
];

thread_local! {
    // Scanner, preview and import preparation are synchronous. This fence is
    // scoped to their call stack, never held over await or shared across callers.
    static SOURCE_FENCE: std::cell::RefCell<Option<Arc<SourceFence>>> = const { std::cell::RefCell::new(None) };
}

fn with_fence<T>(fence: Arc<SourceFence>, read: impl FnOnce() -> T) -> T {
    struct Reset(Option<Arc<SourceFence>>);
    impl Drop for Reset {
        fn drop(&mut self) {
            SOURCE_FENCE.set(self.0.take());
        }
    }
    let _reset = Reset(SOURCE_FENCE.replace(Some(fence)));
    read()
}

fn guarded_scan(input: &scan::ScanInput) -> Option<(scan::ScanOutcome, Arc<SourceFence>)> {
    if !validate_scan_input(input) {
        return None;
    }
    let fence = Arc::new(SourceFence::new(input)?);
    let mut outcome = with_fence(fence.clone(), || scan::scan(input));
    // Legacy MCP/hook seeds contain only a file digest and key. Bind the
    // issued handle to the admitted home and source path so equal bytes in a
    // different Owner-selected home cannot satisfy an earlier consent.
    for row in &mut outcome.items {
        row.source_id = source_id(
            &row.kind,
            &row.runtime,
            &parse::identity_digest(&[
                &fence.home.to_string_lossy(),
                &row.source_path,
                &row.source_id,
            ]),
        );
    }
    Some((outcome, fence))
}

fn path_for_comparison(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next()
        && let std::path::Prefix::VerbatimDisk(disk) = prefix.kind()
    {
        let mut out = PathBuf::from(format!("{}:\\", char::from(disk)));
        out.extend(path.components().skip(2));
        return out;
    }
    path.to_owned()
}

fn system_home() -> Option<PathBuf> {
    let vars = if cfg!(windows) {
        ["USERPROFILE", "HOME"]
    } else {
        ["HOME", "USERPROFILE"]
    };
    vars.into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .find(|path| admitted_dir(path))
}

impl NativeDiscovery {
    pub(crate) fn from_env() -> Self {
        let root = match std::env::var_os(HOME_ENV) {
            // An invalid explicit override fails closed. Do not silently scan a different user.
            Some(path) => DiscoveryRootState::Custom(PathBuf::from(path)),
            None => DiscoveryRootState::Auto(system_home()),
        };
        let dsh_claude_live = std::env::var_os(DSH_SOURCE_MODE_ENV).is_some_and(|value| {
            value
                .to_string_lossy()
                .trim()
                .eq_ignore_ascii_case(DSH_CLAUDE_LIVE)
        });
        Self::new(root, dsh_claude_live)
    }

    fn new(root: DiscoveryRootState, dsh_claude_live: bool) -> Self {
        Self {
            root: Some(RwLock::new(Arc::new(root))),
            dsh_claude_live,
        }
    }

    #[cfg(test)]
    fn unconfigured() -> Self {
        Self::new(DiscoveryRootState::Auto(None), false)
    }

    #[cfg(test)]
    pub(crate) fn admitted(root: PathBuf) -> Result<Self> {
        Self::admitted_with_dsh_source(root, false)
    }

    #[cfg(test)]
    pub(crate) fn admitted_with_dsh_source(root: PathBuf, dsh_claude_live: bool) -> Result<Self> {
        let candidate = Self::new(DiscoveryRootState::Custom(root), dsh_claude_live);
        candidate.home().map_err(anyhow::Error::msg)?;
        Ok(candidate)
    }

    pub(crate) fn dsh_claude_live(&self) -> bool {
        self.dsh_claude_live
    }

    fn snapshot(&self) -> std::result::Result<(Arc<DiscoveryRootState>, PathBuf), &'static str> {
        let lock = self.root.as_ref().ok_or("discovery_home_required")?;
        let selection = lock.read().map_err(|_| "discovery_unavailable")?.clone();
        let path = selection
            .path()
            .ok_or("discovery_home_required")?
            .to_path_buf();
        if !admitted_dir(&path) {
            return Err("discovery_home_invalid");
        }
        Ok((selection, path))
    }

    fn still_selected(&self, selection: &Arc<DiscoveryRootState>) -> bool {
        self.root
            .as_ref()
            .and_then(|lock| lock.read().ok())
            .is_some_and(|current| Arc::ptr_eq(&current, selection))
    }

    #[cfg(test)]
    pub(crate) fn home(&self) -> std::result::Result<PathBuf, &'static str> {
        self.snapshot().map(|(_, path)| path)
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SetHomeRequest {
    // Missing and null are not synonyms: only an explicit null requests reset.
    #[serde(deserialize_with = "Option::deserialize")]
    root: Option<String>,
}

pub(crate) async fn set_home(
    State(state): State<WebState>,
    Extension(session): Extension<Session>,
    body: std::result::Result<Json<SetHomeRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if let Some(denial) = crate::owner_route_denial(crate::session_role(&state, &session)) {
        return denial;
    }
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    };
    let (next, mode) = match body.root {
        None => (DiscoveryRootState::Auto(system_home()), "auto"),
        Some(raw)
            if raw.len() <= 4096
                && !raw.chars().any(char::is_control)
                && admitted_dir(Path::new(&raw)) =>
        {
            (DiscoveryRootState::Custom(raw.into()), "custom")
        }
        Some(_) => return error(StatusCode::BAD_REQUEST, "discovery_home_invalid"),
    };
    let reply = json!({"mode": mode, "root": next.path(), "admitted": next.path().is_some()});
    let Some(lock) = &state.native_discovery.root else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "discovery_unavailable");
    };
    let Ok(mut current) = lock.write() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "discovery_unavailable");
    };
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if let Some(denial) = crate::owner_route_denial(crate::session_role(&state, &session)) {
        return denial;
    }
    *current = Arc::new(next);
    Json(reply).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CatalogRequest {
    /// Optional thread. Core resolves its workspace; no path is accepted here.
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PreviewRequest {
    pub source_id: String,
    pub expected_digest: String,
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogResponse {
    pub protocol_version: u32,
    /// Unix epoch milliseconds; this crate carries no date library.
    pub generated_at: u64,
    pub home: HomeView,
    pub programs: Vec<ProgramView>,
    pub items: Vec<CatalogItem>,
    pub errors: Vec<DiscoveryError>,
    pub truncated: TruncationView,
    /// Additive: one diagnostic row per admitted source. Clients that predate
    /// it ignore the field; nothing above is renamed or removed.
    pub sources: Vec<SourceView>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomeView {
    pub root: String,
    pub admitted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProgramView {
    pub kind: String,
    pub label: String,
    pub detected: bool,
    /// `installation-record`, `path-metadata` or `absent`. Evidence kinds stay
    /// distinguishable: a PATH hit is not an installed or started Runtime.
    pub evidence: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogItem {
    pub kind: String,
    pub runtime: String,
    pub name: String,
    /// Bounded SKILL.md `description` frontmatter value, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub source_id: String,
    pub source_path: String,
    /// Explicit `SKILL.md` path for Skill items; `sourcePath` is the root folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skill_path: Option<String>,
    pub digest: String,
    pub source_scope: String,
    /// Kept explicit: every item here is native-only, never a LOOM definition.
    pub compatibility: String,
    /// Set when this runtime consumes another client's file (Pi/DSH live mode).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias_source: Option<String>,
    pub importable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import: Option<ImportView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub masked: Option<MaskedView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook: Option<HookView>,
    /// Internal re-read target for preview; never serialized.
    #[serde(skip)]
    pub(crate) file: PathBuf,
    #[serde(skip)]
    pub(crate) locate: Locate,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportView {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MaskedView {
    pub command: String,
    pub args_count: usize,
    pub env_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HookView {
    pub event: String,
    /// Always false: this surface describes a hook, it never runs one.
    pub executed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscoveryError {
    pub scope: String,
    pub runtime: String,
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl DiscoveryError {
    pub(crate) fn new(scope: &str, runtime: &str, code: &str, detail: Option<String>) -> Self {
        Self {
            scope: scope.to_owned(),
            runtime: runtime.to_owned(),
            code: code.to_owned(),
            detail,
        }
    }
}

/// One diagnostic row per admitted source, so a caller can tell an empty
/// runtime apart from a refused, unreadable, truncated or already-visited one.
///
/// A row carries only metadata this scan already admitted: a display path, a
/// stable status word and a stable reason code. It never carries file content,
/// a secret value, a command line or an environment value.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceView {
    pub runtime: String,
    pub scope: String,
    pub kind: String,
    pub path: String,
    /// `read`, `absent`, `refused`, `unreadable`, `skipped` or `truncated`.
    pub status: String,
    pub items: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias_source: Option<String>,
    /// True for a Pi root taken from `settings.json`, false for its default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

impl SourceView {
    pub(crate) fn new(runtime: &str, scope: &str, kind: &str, path: String, status: &str) -> Self {
        Self {
            runtime: runtime.to_owned(),
            scope: scope.to_owned(),
            kind: kind.to_owned(),
            path,
            status: status.to_owned(),
            items: 0,
            reason_code: None,
            alias_source: None,
            declared: None,
            truncated: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TruncationView {
    pub limit_hit: bool,
    /// Total directory entries visited by the shared budget.
    pub visited: usize,
    pub visited_items: usize,
    pub depth: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewResponse {
    pub protocol_version: u32,
    pub source_id: String,
    pub kind: String,
    pub digest: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<PreviewContent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Withheld>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewContent {
    /// `markdown` or `json`. MCP never produces either.
    pub format: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Withheld {
    pub code: String,
    pub message: String,
}

/// How an item can be located again during preview and import. Kept off the wire.
///
/// The parent key is part of the identity on purpose: a native file may declare
/// the same server name under both `mcpServers` and `mcp_servers`, and an import
/// must never read the alias it did not select.
#[derive(Debug, Clone)]
pub(crate) enum Locate {
    Skill,
    /// A whole-file item (rule, or an MCP server under an exact parent key).
    Config,
    McpServer {
        key: String,
    },
    Hook {
        event: String,
        index: usize,
        /// False when the command body fails the sensitive-field whitelist; the
        /// body is then withheld at preview and the item is not importable.
        body_allowed: bool,
    },
}

/// Stable, non-registry identity for one discovered item. It never uses the
/// `library:` namespace owned by the imported Skill catalog.
pub(crate) fn source_id(kind: &str, runtime: &str, seed: &str) -> String {
    let digest = parse::identity_digest(&["source", kind, runtime, seed]);
    let short: String = digest.chars().take(32).collect();
    format!("native:{runtime}:{kind}:{short}")
}

/// `POST /api/v1/native-discovery` (Bearer-guarded by the crate's middleware).
pub(crate) async fn catalog(
    State(state): State<WebState>,
    Extension(session): Extension<Session>,
    body: std::result::Result<Json<CatalogRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    };
    if let Some(thread_id) = body.thread_id.as_deref()
        && !valid_thread_id(thread_id)
    {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    }
    let (selection, home) = match state.native_discovery.snapshot() {
        Ok(snapshot) => snapshot,
        Err(code) => return error(StatusCode::SERVICE_UNAVAILABLE, code),
    };
    let Ok(_permit) = state.requests.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    // An unresolved workspace fails closed: no guessed path is ever scanned.
    let workspace = match body.thread_id.as_deref() {
        Some(thread_id) => match workspace_path(&state.core, thread_id).await {
            Ok(path) => Some(path),
            Err(_) => return error(StatusCode::CONFLICT, "workspace_unresolved"),
        },
        None => None,
    };
    let (programs, mut errors) = programs(&state.core).await;
    let input = scan::ScanInput {
        home: home.clone(),
        workspace,
        limits: scan::Limits::default(),
        dsh_claude_live: state.native_discovery.dsh_claude_live(),
    };
    let outcome = tokio::time::timeout(
        REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || guarded_scan(&input)),
    )
    .await;
    let (outcome, _) = match outcome {
        Ok(Ok(Some(outcome))) => outcome,
        Ok(Ok(None)) => return error(StatusCode::SERVICE_UNAVAILABLE, "native_home_unverifiable"),
        Ok(Err(_)) => return error(StatusCode::SERVICE_UNAVAILABLE, "discovery_unavailable"),
        Err(_) => return error(StatusCode::GATEWAY_TIMEOUT, "discovery_timeout"),
    };
    // A session revoked while the scan ran must not receive the result.
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if !state.native_discovery.still_selected(&selection) {
        return error(StatusCode::CONFLICT, "discovery_home_changed");
    }
    errors.extend(outcome.errors);
    Json(CatalogResponse {
        protocol_version: PROTOCOL_VERSION,
        generated_at: now_millis(),
        home: HomeView {
            root: home.to_string_lossy().into_owned(),
            admitted: true,
        },
        programs,
        items: outcome.items,
        errors,
        truncated: outcome.truncated,
        sources: outcome.sources,
    })
    .into_response()
}

/// `POST /api/v1/native-discovery/preview` (Bearer-guarded by the same middleware).
///
/// Reading a rule or hook body is an explicit consent to *read*, never a
/// consent to execute: nothing here starts a process, resolves a placeholder
/// or applies a configuration.
pub(crate) async fn preview(
    State(state): State<WebState>,
    Extension(session): Extension<Session>,
    body: std::result::Result<Json<PreviewRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    };
    if !valid_source_id(&body.source_id) || !valid_digest(&body.expected_digest) {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    }
    if let Some(thread_id) = body.thread_id.as_deref()
        && !valid_thread_id(thread_id)
    {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    }
    let (selection, home) = match state.native_discovery.snapshot() {
        Ok(snapshot) => snapshot,
        Err(code) => return error(StatusCode::SERVICE_UNAVAILABLE, code),
    };
    let Ok(_permit) = state.requests.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let workspace = match body.thread_id.as_deref() {
        Some(thread_id) => match workspace_path(&state.core, thread_id).await {
            Ok(path) => Some(path),
            Err(_) => return error(StatusCode::CONFLICT, "workspace_unresolved"),
        },
        None => None,
    };
    let input = scan::ScanInput {
        home,
        workspace,
        limits: scan::Limits::default(),
        dsh_claude_live: state.native_discovery.dsh_claude_live(),
    };
    let outcome = tokio::time::timeout(
        REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || guarded_scan(&input)),
    )
    .await;
    let (outcome, fence) = match outcome {
        Ok(Ok(Some(outcome))) => outcome,
        Ok(Ok(None)) => return error(StatusCode::SERVICE_UNAVAILABLE, "native_home_unverifiable"),
        Ok(Err(_)) => return error(StatusCode::SERVICE_UNAVAILABLE, "discovery_unavailable"),
        Err(_) => return error(StatusCode::GATEWAY_TIMEOUT, "discovery_timeout"),
    };
    // No revoked session sees a preview body.
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if !state.native_discovery.still_selected(&selection) {
        return error(StatusCode::CONFLICT, "discovery_home_changed");
    }
    let Some(item) = outcome
        .items
        .into_iter()
        .find(|item| item.source_id == body.source_id)
    else {
        return error(StatusCode::NOT_FOUND, "source_unknown");
    };
    if item.digest != body.expected_digest {
        return error(StatusCode::CONFLICT, "source_changed");
    }
    match with_fence(fence, || render_preview(&item)) {
        Ok(response) => Json(response).into_response(),
        Err(PreviewFailure::Unreadable) => {
            error(StatusCode::SERVICE_UNAVAILABLE, "source_unreadable")
        }
        Err(PreviewFailure::Changed) => error(StatusCode::CONFLICT, "source_changed"),
    }
}

/// `POST /api/v1/native-discovery/import-mcp`.
///
/// Consent is per item: the request names one `sourceId` and the exact digests
/// the browser already saw. The file is re-read once, re-verified, and only the
/// selected server is normalized. The definition is handed to Core's existing
/// `mcp.servers.create` (created disabled, unassigned) and is never returned,
/// logged or attached to an error. No OAuth or credential store is read: the
/// only bytes read are the already-admitted native MCP config.
pub(crate) async fn import_mcp(
    State(state): State<WebState>,
    Extension(session): Extension<Session>,
    body: std::result::Result<
        Json<import::ImportMcpRequest>,
        axum::extract::rejection::JsonRejection,
    >,
) -> Response {
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    let Ok(Json(body)) = body else {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    };
    if !valid_source_id(&body.source_id)
        || !valid_digest(&body.expected_digest)
        || !valid_config_digest(&body.expected_config_digest)
        || !body.consent
    {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    }
    if let Some(thread_id) = body.thread_id.as_deref()
        && !valid_thread_id(thread_id)
    {
        return error(StatusCode::BAD_REQUEST, "discovery_request_invalid");
    }
    let (selection, home) = match state.native_discovery.snapshot() {
        Ok(snapshot) => snapshot,
        Err(code) => return error(StatusCode::SERVICE_UNAVAILABLE, code),
    };
    let Ok(_permit) = state.requests.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "request_capacity");
    };
    let workspace = match body.thread_id.as_deref() {
        Some(thread_id) => match workspace_path(&state.core, thread_id).await {
            Ok(path) => Some(path),
            Err(_) => return error(StatusCode::CONFLICT, "workspace_unresolved"),
        },
        None => None,
    };
    let input = scan::ScanInput {
        home,
        workspace,
        limits: scan::Limits::default(),
        dsh_claude_live: state.native_discovery.dsh_claude_live(),
    };
    let outcome = tokio::time::timeout(
        REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || guarded_scan(&input)),
    )
    .await;
    let (outcome, fence) = match outcome {
        Ok(Ok(Some(outcome))) => outcome,
        Ok(Ok(None)) => return error(StatusCode::SERVICE_UNAVAILABLE, "native_home_unverifiable"),
        Ok(Err(_)) => return error(StatusCode::SERVICE_UNAVAILABLE, "discovery_unavailable"),
        Err(_) => return error(StatusCode::GATEWAY_TIMEOUT, "discovery_timeout"),
    };
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if !state.native_discovery.still_selected(&selection) {
        return error(StatusCode::CONFLICT, "discovery_home_changed");
    }
    let Some(item) = outcome
        .items
        .into_iter()
        .find(|item| item.source_id == body.source_id)
    else {
        return error(StatusCode::NOT_FOUND, "source_unknown");
    };
    // Everything below this line is reached only after consent, identity and
    // digest all matched; a refusal here performs zero Core work.
    let prepared = match with_fence(fence, || import::prepare(&item, &body)) {
        Ok(prepared) => prepared,
        Err(failure) => return import_failure(failure),
    };
    // Revocation is re-checked immediately before the Core write. Honest limit:
    // the Core call is one atomic mutation and cannot be aborted mid-flight, so a
    // revocation landing inside that window does not undo the write; the response
    // is still withheld by the check after the call.
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if !state.native_discovery.still_selected(&selection) {
        return error(StatusCode::CONFLICT, "discovery_home_changed");
    }
    let reply = match state
        .core
        .request(
            scan::MCP_CREATE_OP,
            json!({
                "expectedConfigDigest": body.expected_config_digest,
                "definitionJson": prepared.definition_json,
            }),
        )
        .await
    {
        Ok(reply) => reply,
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable"),
    };
    if !state.sessions.is_live(&session) {
        return error(StatusCode::UNAUTHORIZED, "session_required");
    }
    if reply.error.is_some() {
        // Core's own text is not relayed: it may quote a definition.
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"status": "rejected", "code": "mcp_create_rejected"})),
        )
            .into_response();
    }
    let result = reply.result.unwrap_or(Value::Null);
    Json(import::project(&result, &prepared.name)).into_response()
}

fn import_failure(failure: import::ImportFailure) -> Response {
    let status = match failure {
        import::ImportFailure::NotConsented => StatusCode::FORBIDDEN,
        import::ImportFailure::NotMcp | import::ImportFailure::UnsupportedField => {
            StatusCode::UNPROCESSABLE_ENTITY
        }
        import::ImportFailure::Changed | import::ImportFailure::AmbiguousAlias => {
            StatusCode::CONFLICT
        }
        import::ImportFailure::Unreadable => StatusCode::SERVICE_UNAVAILABLE,
    };
    (status, Json(json!({"code": failure.code()}))).into_response()
}

enum PreviewFailure {
    Unreadable,
    Changed,
}

fn render_preview(item: &CatalogItem) -> std::result::Result<PreviewResponse, PreviewFailure> {
    let base = |available: bool| PreviewResponse {
        protocol_version: PROTOCOL_VERSION,
        source_id: item.source_id.clone(),
        kind: item.kind.clone(),
        digest: item.digest.clone(),
        available,
        content: None,
        reason: None,
        truncated: false,
    };
    match &item.locate {
        // Skill text and rule text are read here only under explicit preview
        // consent, bounded and digest-verified. An MCP body is never returned:
        // it carries the credential material this surface must not echo.
        Locate::McpServer { .. } => Ok(PreviewResponse {
            reason: Some(Withheld {
                code: "mcp_body_not_returned".to_owned(),
                message: "MCP definitions carry credentials and are never returned.".to_owned(),
            }),
            ..base(false)
        }),
        Locate::Skill | Locate::Config => {
            let bytes = parse::read_bounded(&item.file).map_err(|_| PreviewFailure::Unreadable)?;
            if parse::digest(&bytes) != item.digest {
                return Err(PreviewFailure::Changed);
            }
            let text = String::from_utf8(bytes).map_err(|_| PreviewFailure::Unreadable)?;
            let (text, truncated) = parse::truncate_chars(&text, PREVIEW_CHARS);
            Ok(PreviewResponse {
                content: Some(PreviewContent {
                    format: "markdown".to_owned(),
                    text,
                }),
                truncated,
                ..base(true)
            })
        }
        Locate::Hook {
            event,
            index,
            body_allowed,
        } => {
            let bytes = parse::read_bounded(&item.file).map_err(|_| PreviewFailure::Unreadable)?;
            if parse::digest(&bytes) != item.digest {
                return Err(PreviewFailure::Changed);
            }
            let value =
                parse_by_extension(&item.file, &bytes).map_err(|_| PreviewFailure::Unreadable)?;
            let hook = value
                .get("hooks")
                .and_then(|hooks| hooks.get(event.as_str()))
                .and_then(Value::as_array)
                .and_then(|entries| entries.get(*index))
                .cloned()
                .ok_or(PreviewFailure::Changed)?;
            // Two independent nets: the recorded whitelist verdict and a marker
            // scan of the actual body. Either one withholds the body.
            if !*body_allowed || parse::has_secret_marker(&hook) {
                return Ok(PreviewResponse {
                    reason: Some(Withheld {
                        code: "hook_body_sensitive_fields".to_owned(),
                        message: "This hook definition can carry credential material, so its body stays native-only."
                            .to_owned(),
                    }),
                    ..base(false)
                });
            }
            let text = serde_json::to_string_pretty(&json!({"hooks": {(event.as_str()): [hook]}}))
                .map_err(|_| PreviewFailure::Unreadable)?;
            let (text, truncated) = parse::truncate_chars(&text, PREVIEW_CHARS);
            Ok(PreviewResponse {
                content: Some(PreviewContent {
                    format: "json".to_owned(),
                    text,
                }),
                truncated,
                ..base(true)
            })
        }
    }
}

fn parse_by_extension(path: &Path, bytes: &[u8]) -> Result<Value> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("json") => parse::parse_json(bytes),
        Some("toml") => parse::parse_toml(bytes),
        Some("yaml" | "yml") => parse::parse_yaml(bytes),
        _ => bail!("native_config_format_unsupported"),
    }
}

fn valid_thread_id(thread_id: &str) -> bool {
    !thread_id.is_empty()
        && thread_id.len() <= MAX_THREAD_ID
        && !thread_id
            .chars()
            .any(|character| character.is_control() || character == '\0')
}

fn valid_source_id(source_id: &str) -> bool {
    !source_id.is_empty()
        && source_id.len() <= 160
        && source_id.starts_with("native:")
        && !source_id.starts_with("library:")
        && source_id.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, ':' | '-' | '_' | '.')
        })
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .chars()
            .all(|character| character.is_ascii_hexdigit())
}

/// Core config digests are `sha256:<64 hex>`; a bare 64-hex digest is accepted
/// too so the client can pass through exactly what it read.
fn valid_config_digest(digest: &str) -> bool {
    let bare = digest.strip_prefix("sha256:").unwrap_or(digest);
    valid_digest(bare)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// Core is the only path source. An unresolved workspace is an error, never a
/// fallback to a guessed directory.
async fn workspace_path(core: &CoreService, thread_id: &str) -> Result<PathBuf> {
    let value = core_value(
        core,
        "camps.open",
        json!({"traceId": uuid::Uuid::new_v4().to_string(), "threadId": thread_id}),
    )
    .await
    .context("workspace_unresolved")?;
    let path = value
        .pointer("/thread/projectPath")
        .and_then(Value::as_str)
        .context("workspace_unresolved")?;
    let path = PathBuf::from(path);
    ensure!(admitted_dir(&path), "workspace_unresolved");
    Ok(path)
}

async fn core_value(core: &CoreService, method: &str, params: Value) -> Result<Value> {
    let reply = core
        .request(method, params)
        .await
        .context("core_unavailable")?;
    if reply.error.is_some() {
        bail!("core_error");
    }
    Ok(reply.result.unwrap_or(Value::Null))
}

/// Program presence. A Core installation record is real Host evidence; a PATH
/// hit is only metadata and stays labelled as such. No version probe, no
/// process start, no executable contents.
async fn programs(core: &CoreService) -> (Vec<ProgramView>, Vec<DiscoveryError>) {
    let mut errors = Vec::new();
    let records = match core_value(core, "runtime.installations.list", json!({})).await {
        Ok(value) => value,
        Err(_) => {
            errors.push(DiscoveryError::new(
                "host",
                "runtime",
                "core_unavailable",
                None,
            ));
            Value::Null
        }
    };
    let records = records.as_array().cloned().unwrap_or_default();
    let mut programs = Vec::new();
    for runtime in scan::RUNTIMES {
        let record = records
            .iter()
            .find(|record| {
                record.get("adapterKind").and_then(Value::as_str) == Some(runtime)
                    && record
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(true)
            })
            .or_else(|| {
                records.iter().find(|record| {
                    record.get("adapterKind").and_then(Value::as_str) == Some(runtime)
                })
            });
        if let Some(record) = record {
            programs.push(ProgramView {
                kind: runtime.to_owned(),
                label: label(runtime).to_owned(),
                detected: true,
                evidence: "installation-record".to_owned(),
                installation_id: record.get("id").and_then(Value::as_str).map(str::to_owned),
                executable_path: record
                    .get("executablePath")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                path_state: record
                    .get("pathState")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                enabled: record.get("enabled").and_then(Value::as_bool),
            });
            continue;
        }
        match path_presence(command_name(runtime)) {
            Some(path) => programs.push(ProgramView {
                kind: runtime.to_owned(),
                label: label(runtime).to_owned(),
                detected: true,
                evidence: "path-metadata".to_owned(),
                installation_id: None,
                executable_path: Some(path),
                path_state: None,
                enabled: None,
            }),
            None => programs.push(ProgramView {
                kind: runtime.to_owned(),
                label: label(runtime).to_owned(),
                detected: false,
                evidence: "absent".to_owned(),
                installation_id: None,
                executable_path: None,
                path_state: None,
                enabled: None,
            }),
        }
    }
    (programs, errors)
}

fn label(runtime: &str) -> &'static str {
    match runtime {
        "claude-code-cli" => "Claude Code",
        "codex-cli" => "Codex CLI",
        "deepseek-harness" => "DeepSeek Harness",
        _ => "Pi",
    }
}

fn command_name(runtime: &str) -> &'static str {
    match runtime {
        "claude-code-cli" => "claude",
        "codex-cli" => "codex",
        "deepseek-harness" => "dsh",
        _ => "pi",
    }
}

fn command_suffixes() -> &'static [&'static str] {
    if cfg!(windows) {
        &["", ".exe", ".cmd", ".bat"]
    } else {
        &[""]
    }
}

/// Existence-only PATH scan: bounded entries, metadata only, nothing executed.
fn path_presence(name: &str) -> Option<String> {
    let paths = std::env::var_os("PATH")?;
    let mut seen = 0usize;
    for directory in std::env::split_paths(&paths) {
        seen += 1;
        if seen > MAX_PATH_ENV_ENTRIES {
            break;
        }
        for suffix in command_suffixes() {
            let candidate = directory.join(format!("{name}{suffix}"));
            if std::fs::symlink_metadata(&candidate).is_ok_and(|metadata| metadata.is_file()) {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[cfg(test)]
mod wave13_tests {
    use super::*;

    #[test]
    fn home_requests_distinguish_null_missing_and_invalid_shapes() {
        assert!(
            serde_json::from_value::<SetHomeRequest>(json!({"root": null}))
                .unwrap()
                .root
                .is_none()
        );
        for invalid in [
            json!({}),
            json!({"root": false}),
            json!({"root": null, "extra": 1}),
        ] {
            assert!(serde_json::from_value::<SetHomeRequest>(invalid).is_err());
        }
        assert_eq!(
            NativeDiscovery::unconfigured().home().unwrap_err(),
            "discovery_home_required"
        );
        assert!(!admitted_dir(Path::new("relative/home")));
    }

    #[test]
    fn selected_home_is_revalidated_and_old_selection_expires_even_after_switching_back() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let selected = NativeDiscovery::admitted(root.clone()).unwrap();
        let (old, _) = selected.snapshot().unwrap();
        assert!(selected.still_selected(&old));
        *selected.root.as_ref().unwrap().write().unwrap() =
            Arc::new(DiscoveryRootState::Custom(root.clone()));
        assert!(!selected.still_selected(&old));
        std::fs::remove_dir(&root).unwrap();
        assert_eq!(selected.home().unwrap_err(), "discovery_home_invalid");
    }

    #[test]
    fn owner_scan_does_not_read_arbitrary_pi_skill_directories_or_prefix_siblings() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let via = root.join(".pi/agent");
        let outside = root.join(".claude/skills-unrelated/demo");
        std::fs::create_dir_all(&via).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("SKILL.md"), "not admitted").unwrap();
        std::fs::write(
            via.join("settings.json"),
            r#"{"skills":["~/.claude/skills-unrelated"]}"#,
        )
        .unwrap();
        let input = scan::ScanInput {
            home: root.clone(),
            workspace: None,
            limits: scan::Limits::default(),
            dsh_claude_live: false,
        };
        let (catalog, fence) = guarded_scan(&input).unwrap();
        assert!(
            catalog
                .items
                .iter()
                .all(|row| !row.file.starts_with(&outside))
        );
        assert!(with_fence(fence, || parse::read_bounded(&outside.join("SKILL.md"))).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn identical_mcp_sources_in_two_homes_issue_distinct_ids() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let id = |name: &str| {
            let home = base.join(name);
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(
                home.join(".claude.json"),
                r#"{"mcpServers":{"demo":{"command":"example"}}}"#,
            )
            .unwrap();
            let input = scan::ScanInput {
                home,
                workspace: None,
                limits: scan::Limits::default(),
                dsh_claude_live: false,
            };
            guarded_scan(&input)
                .unwrap()
                .0
                .items
                .into_iter()
                .find(|row| row.kind == "mcp")
                .unwrap()
                .source_id
        };
        assert_ne!(id("a"), id("b"));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn linked_ancestors_never_admit_an_outside_home_or_client_root() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let actual = root.join("actual");
        let home = root.join("home");
        std::fs::create_dir_all(actual.join("child")).unwrap();
        std::fs::create_dir(&home).unwrap();
        std::os::unix::fs::symlink(&actual, home.join(".pi")).unwrap();
        assert!(!admitted_dir(&home.join(".pi/child")));
        let input = scan::ScanInput {
            home,
            workspace: None,
            limits: scan::Limits::default(),
            dsh_claude_live: false,
        };
        assert!(guarded_scan(&input).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}
