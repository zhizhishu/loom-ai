//! Durable local facts established only after a successful PrepareWorktree, or
//! after an authenticated Core explicitly authorized one ordinary (non-Git)
//! directory. Wire cwd strings never register authority. Reconnects preserve
//! these facts; replacement of a directory or remapping of an id is rejected.
use loom_private_storage::{
    atomic_write_private_bytes, create_private_new_file, open_private_read_file,
    open_private_read_write_file, prepare_private_directory,
};
use loom_protocol::{ClientMessage, PreparedWorktree, workspace_rpc::RpcErrorCode};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};

type Result<T> = std::result::Result<T, RpcErrorCode>;
const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_RECORDS: usize = 2048;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Facts {
    root: PathBuf,
    source: PathBuf,
    common_dir: PathBuf,
    root_git_dir: PathBuf,
    source_git_dir: PathBuf,
    root_identity: String,
    source_identity: String,
    common_identity: String,
}
impl Facts {
    fn from_prepared(prepared: &PreparedWorktree) -> Result<Self> {
        let root = canonical_directory(Path::new(&prepared.worktree))?;
        let source = canonical_directory(Path::new(&prepared.source))?;
        let expected_common = canonical_directory(Path::new(&prepared.common_dir))?;
        let (root_git_dir, root_common) = git_binding(&root)?;
        let (source_git_dir, source_common) = git_binding(&source)?;
        if root_common != expected_common || source_common != expected_common {
            return Err(RpcErrorCode::PathRejected);
        }
        Ok(Self {
            root_identity: directory_identity(&root)?,
            source_identity: directory_identity(&source)?,
            common_identity: directory_identity(&expected_common)?,
            root,
            source,
            common_dir: expected_common,
            root_git_dir,
            source_git_dir,
        })
    }
    fn revalidate(&self) -> Result<()> {
        let actual = Self::from_prepared(&PreparedWorktree {
            worktree: self.root.to_string_lossy().into_owned(),
            source: self.source.to_string_lossy().into_owned(),
            common_dir: self.common_dir.to_string_lossy().into_owned(),
            base_sha: String::new(),
            branch: String::new(),
        })?;
        if actual != *self {
            return Err(RpcErrorCode::PolicyMismatch);
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    facts: Facts,
    revision: u64,
}
/// Durable facts of one ordinary (non-Git) directory that an authenticated Core
/// explicitly authorized. There is no repository binding to prove, so the
/// resolved directory and its OS identity are the whole grant: a directory of
/// the same name that replaces it is a different root.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DirectoryFacts {
    root: PathBuf,
    identity: String,
}
impl DirectoryFacts {
    fn from_authorized(root: &Path) -> Result<Self> {
        let root = canonical_directory(root)?;
        // A filesystem or share root would grant an unbounded tree, so an
        // explicit grant must name a directory below one.
        require_nested(&root)?;
        Ok(Self {
            identity: directory_identity(&root)?,
            root,
        })
    }
    fn revalidate(&self) -> Result<()> {
        if Self::from_authorized(&self.root)? != *self {
            return Err(RpcErrorCode::PolicyMismatch);
        }
        Ok(())
    }
    /// Resolve one working directory inside this grant. An empty path is the
    /// root itself, a relative path uses the closed wire grammar, and an
    /// absolute path is accepted only when its canonical form stays inside the
    /// root. A link that resolves out of the grant is refused by that
    /// containment, never followed into the authorized handle.
    fn resolve(&self, cwd: &Path) -> Result<PathBuf> {
        if cwd.as_os_str().is_empty() {
            return Ok(self.root.clone());
        }
        let raw = if cwd.is_absolute() {
            cwd.to_owned()
        } else {
            loom_protocol::workspace_rpc::validate_relative_path(&cwd.to_string_lossy(), true)?;
            self.root.join(cwd)
        };
        let cwd = canonical_directory(&raw)?;
        if !cwd.starts_with(&self.root) {
            return Err(RpcErrorCode::PathRejected);
        }
        Ok(cwd)
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DirectoryRecord {
    facts: DirectoryFacts,
    revision: u64,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Disk {
    version: u32,
    node_id: String,
    records: BTreeMap<String, Record>,
    /// Explicitly authorized ordinary directories, keyed exactly like
    /// `records`. A file written before this registry existed has no such key,
    /// and a node that has only Git workspaces never writes one, so its
    /// document keeps the exact bytes an older node produced.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    directories: BTreeMap<String, DirectoryRecord>,
}
struct Inner {
    root: PathBuf,
    /// Canonical private data directory this node owns. An ordinary grant may
    /// neither contain it nor live inside it.
    data_dir: PathBuf,
    node_id: String,
    _lease: File,
    disk: Mutex<Disk>,
}

/// Cannot be deserialized or constructed from an Open/Run payload.
#[derive(Clone, PartialEq, Eq)]
pub struct TrustedPreparedWorkspace {
    workspace_id: String,
    node_id: String,
    facts: Facts,
    revision: u64,
    cwd: PathBuf,
}
impl std::fmt::Debug for TrustedPreparedWorkspace {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TrustedPreparedWorkspace")
            .field("workspace_id", &self.workspace_id)
            .field("node_id", &self.node_id)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}
impl TrustedPreparedWorkspace {
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }
    pub fn node_id(&self) -> &str {
        &self.node_id
    }
    pub fn root(&self) -> &Path {
        &self.facts.root
    }
    pub fn source(&self) -> &Path {
        &self.facts.source
    }
    pub fn common_dir(&self) -> &Path {
        &self.facts.common_dir
    }
    pub fn working_directory(&self) -> &Path {
        &self.cwd
    }
    /// Local fact revision, independent of Core's authorization policy revision.
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub(crate) fn revalidate(&self) -> Result<()> {
        self.facts.revalidate()
    }
    pub(crate) fn same_binding(&self, other: &Self) -> bool {
        self.workspace_id == other.workspace_id
            && self.node_id == other.node_id
            && self.facts == other.facts
            && self.revision == other.revision
    }
}

/// An ordinary, explicitly authorized directory root. It is deliberately not a
/// [`TrustedPreparedWorkspace`]: there is no source, common dir or Git identity
/// beyond the directory itself, so it cannot be used where a worktree binding is
/// required. It can never be deserialized or built from a request payload.
#[derive(Clone, PartialEq, Eq)]
pub struct TrustedAuthorizedDirectory {
    workspace_id: String,
    node_id: String,
    facts: DirectoryFacts,
    revision: u64,
    cwd: PathBuf,
}
impl std::fmt::Debug for TrustedAuthorizedDirectory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TrustedAuthorizedDirectory")
            .field("workspace_id", &self.workspace_id)
            .field("node_id", &self.node_id)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}
impl TrustedAuthorizedDirectory {
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }
    pub fn node_id(&self) -> &str {
        &self.node_id
    }
    /// The canonical authorized directory. Never the spelling a caller sent.
    pub fn root(&self) -> &Path {
        &self.facts.root
    }
    pub fn working_directory(&self) -> &Path {
        &self.cwd
    }
    /// Local fact revision, independent of Core's authorization policy revision.
    pub fn revision(&self) -> u64 {
        self.revision
    }
    /// Re-prove the grant right before it is used. A local consumer that holds
    /// this handle (the Workspace RPC executor, a terminal owner) calls this
    /// per operation instead of trusting the handle it cached.
    pub fn revalidate(&self) -> Result<()> {
        self.facts.revalidate()
    }
    /// Two handles are the same binding only when the id, node and durable
    /// facts agree; a re-registration of the same id with another root is a
    /// different grant.
    pub fn same_binding(&self, other: &Self) -> bool {
        self.workspace_id == other.workspace_id
            && self.node_id == other.node_id
            && self.facts == other.facts
            && self.revision == other.revision
    }
}

/// The one trusted root a local consumer holds, whichever way it was granted.
/// Both kinds revalidate through the same call, so an ordinary directory root is
/// never weaker than a prepared worktree merely because it has no Git binding.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum TrustedWorkspaceRoot {
    Prepared(TrustedPreparedWorkspace),
    Directory(TrustedAuthorizedDirectory),
}
impl TrustedWorkspaceRoot {
    pub fn workspace_id(&self) -> &str {
        match self {
            Self::Prepared(root) => root.workspace_id(),
            Self::Directory(root) => root.workspace_id(),
        }
    }
    pub fn node_id(&self) -> &str {
        match self {
            Self::Prepared(root) => root.node_id(),
            Self::Directory(root) => root.node_id(),
        }
    }
    pub fn root(&self) -> &Path {
        match self {
            Self::Prepared(root) => root.root(),
            Self::Directory(root) => root.root(),
        }
    }
    pub fn working_directory(&self) -> &Path {
        match self {
            Self::Prepared(root) => root.working_directory(),
            Self::Directory(root) => root.working_directory(),
        }
    }
    /// Local fact revision, independent of Core's authorization policy revision.
    pub fn revision(&self) -> u64 {
        match self {
            Self::Prepared(root) => root.revision(),
            Self::Directory(root) => root.revision(),
        }
    }
    /// Re-prove the grant right before use. Any error is a refusal.
    pub fn revalidate(&self) -> Result<()> {
        match self {
            Self::Prepared(root) => root.revalidate(),
            Self::Directory(root) => root.revalidate(),
        }
    }
    /// Equal ids, nodes and durable facts, and the same kind: a directory grant
    /// and a prepared worktree never compare as one binding.
    pub fn same_binding(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Prepared(a), Self::Prepared(b)) => a.same_binding(b),
            (Self::Directory(a), Self::Directory(b)) => a.same_binding(b),
            _ => false,
        }
    }
}
impl From<TrustedPreparedWorkspace> for TrustedWorkspaceRoot {
    fn from(root: TrustedPreparedWorkspace) -> Self {
        Self::Prepared(root)
    }
}
impl From<TrustedAuthorizedDirectory> for TrustedWorkspaceRoot {
    fn from(root: TrustedAuthorizedDirectory) -> Self {
        Self::Directory(root)
    }
}
#[derive(Clone)]
pub struct WorkspaceAuthority {
    inner: Arc<Inner>,
}
impl WorkspaceAuthority {
    pub fn open(data_dir: &Path, node_id: String) -> Result<Self> {
        valid_id(&node_id)?;
        let root =
            prepare_private_directory(&data_dir.join("workspace-authority")).map_err(storage)?;
        // The caller's `data_dir` may be relative or symlinked; the canonical
        // parent of the private directory is this node's own data directory and
        // needs no second filesystem probe.
        let data_dir = root
            .parent()
            .map(Path::to_path_buf)
            .ok_or(RpcErrorCode::StorageUnavailable)?;
        let path = root.join("owner.lock");
        let lease = (if path.exists() {
            open_private_read_write_file(&path)
        } else {
            create_private_new_file(&path)
        })
        .map_err(storage)?;
        lock(&lease)?;
        let path = root.join("workspaces-v1.json");
        let disk = if path.exists() {
            let mut bytes = Vec::new();
            open_private_read_file(&path)
                .map_err(storage)?
                .take(MAX_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(storage)?;
            if bytes.len() as u64 > MAX_BYTES {
                return Err(RpcErrorCode::StorageUnavailable);
            }
            let disk: Disk = serde_json::from_slice(&bytes).map_err(storage)?;
            if disk.version != 1
                || disk.node_id != node_id
                || disk.records.len() + disk.directories.len() > MAX_RECORDS
            {
                return Err(RpcErrorCode::StorageUnavailable);
            }
            // One id selects exactly one kind of root, so a file that binds the
            // same id twice is corrupt rather than order-dependent.
            for (id, record) in &disk.records {
                valid_id(id).map_err(|_| RpcErrorCode::StorageUnavailable)?;
                if record.revision != 1 || disk.directories.contains_key(id) {
                    return Err(RpcErrorCode::StorageUnavailable);
                }
            }
            for (id, record) in &disk.directories {
                valid_id(id).map_err(|_| RpcErrorCode::StorageUnavailable)?;
                if record.revision != 1 {
                    return Err(RpcErrorCode::StorageUnavailable);
                }
            }
            disk
        } else {
            Disk {
                version: 1,
                node_id: node_id.clone(),
                records: BTreeMap::new(),
                directories: BTreeMap::new(),
            }
        };
        Ok(Self {
            inner: Arc::new(Inner {
                root,
                data_dir,
                node_id,
                _lease: lease,
                disk: Mutex::new(disk),
            }),
        })
    }
    /// Only the authenticated session's successful real PrepareWorktree seam
    /// calls this. A request id equals the durable workspace id.
    pub fn record_prepared(
        &self,
        workspace_id: &str,
        prepared: &PreparedWorktree,
    ) -> Result<TrustedPreparedWorkspace> {
        valid_id(workspace_id)?;
        let facts = Facts::from_prepared(prepared)?;
        let mut disk = self.inner.disk.lock().map_err(storage)?;
        if let Some(record) = disk.records.get(workspace_id) {
            if record.facts != facts {
                return Err(RpcErrorCode::RequestConflict);
            }
            return Ok(self.handle(workspace_id, record, facts.root.clone()));
        }
        // A durable id never changes kind: a workspace already bound to an
        // ordinary directory cannot be re-enrolled as a Git worktree.
        if disk.directories.contains_key(workspace_id) {
            return Err(RpcErrorCode::RequestConflict);
        }
        if disk.records.len() + disk.directories.len() >= MAX_RECORDS {
            return Err(RpcErrorCode::Busy);
        }
        let record = Record { facts, revision: 1 };
        disk.records.insert(workspace_id.to_owned(), record.clone());
        if let Err(error) = self.persist(&disk) {
            disk.records.remove(workspace_id);
            return Err(error);
        }
        Ok(self.handle(workspace_id, &record, record.facts.root.clone()))
    }
    /// Revalidate the previously prepared identity and a contained cwd. This
    /// never creates a record and never treats path existence as enrollment.
    pub fn admit(&self, workspace_id: &str, cwd: &Path) -> Result<TrustedPreparedWorkspace> {
        valid_id(workspace_id)?;
        let disk = self.inner.disk.lock().map_err(storage)?;
        let record = disk
            .records
            .get(workspace_id)
            .ok_or(RpcErrorCode::Unauthorized)?;
        record.facts.revalidate()?;
        let raw = if cwd.as_os_str().is_empty() {
            record.facts.root.clone()
        } else if cwd.is_absolute() {
            cwd.to_owned()
        } else {
            loom_protocol::workspace_rpc::validate_relative_path(&cwd.to_string_lossy(), true)?;
            record.facts.root.join(cwd)
        };
        let cwd = canonical_directory(&raw)?;
        if !cwd.starts_with(&record.facts.root) {
            return Err(RpcErrorCode::PathRejected);
        }
        Ok(self.handle(workspace_id, record, cwd))
    }
    /// Record one ordinary (non-Git) directory that an authenticated Core
    /// explicitly authorized. Nothing is created, nothing is enumerated and no
    /// listing, `cwd` or RPC request may reach this function: a directory that
    /// merely exists, or that was only browsed, is never enrolled.
    pub fn record_directory(
        &self,
        workspace_id: &str,
        root: &Path,
    ) -> Result<TrustedAuthorizedDirectory> {
        valid_id(workspace_id)?;
        // The spelling a caller sent is checked too: `repo/.git/..` or a
        // trailing-dot alias names Git metadata while canonicalizing somewhere
        // innocent, so raw components are refused before any resolution.
        if names_git_metadata(root) {
            return Err(RpcErrorCode::PathRejected);
        }
        let facts = DirectoryFacts::from_authorized(root)?;
        // A grant that contains this node's private data directory, or sits
        // inside it, would expose credentials, the journal or the registry
        // itself; a canonical `.git` component or direct `.git` entry belongs
        // to Git metadata, not an ordinary directory grant.
        if names_git_metadata(&facts.root)
            || overlaps(&facts.root, &self.inner.data_dir)
            || contains_git_metadata_entry(&facts.root)?
        {
            return Err(RpcErrorCode::PathRejected);
        }
        let mut disk = self.inner.disk.lock().map_err(storage)?;
        if let Some(record) = disk.directories.get(workspace_id) {
            if record.facts != facts {
                return Err(RpcErrorCode::RequestConflict);
            }
            return Ok(self.directory_handle(workspace_id, record, facts.root.clone()));
        }
        // A durable id never changes kind, in either direction.
        if disk.records.contains_key(workspace_id) {
            return Err(RpcErrorCode::RequestConflict);
        }
        if disk.records.len() + disk.directories.len() >= MAX_RECORDS {
            return Err(RpcErrorCode::Busy);
        }
        let record = DirectoryRecord { facts, revision: 1 };
        disk.directories
            .insert(workspace_id.to_owned(), record.clone());
        if let Err(error) = self.persist(&disk) {
            disk.directories.remove(workspace_id);
            return Err(error);
        }
        Ok(self.directory_handle(workspace_id, &record, record.facts.root.clone()))
    }
    /// Revalidate an explicit directory grant and one contained working
    /// directory. This is the resolution API a second local consumer (a
    /// terminal, for example) uses to obtain an authorized cwd for an ordinary
    /// root; it never creates a record and never widens a grant.
    pub fn admit_directory(
        &self,
        workspace_id: &str,
        cwd: &Path,
    ) -> Result<TrustedAuthorizedDirectory> {
        valid_id(workspace_id)?;
        let disk = self.inner.disk.lock().map_err(storage)?;
        let record = disk
            .directories
            .get(workspace_id)
            .ok_or(RpcErrorCode::Unauthorized)?;
        record.facts.revalidate()?;
        let cwd = record.facts.resolve(cwd)?;
        Ok(self.directory_handle(workspace_id, record, cwd))
    }
    /// Resolve the authorized root of either kind. A prepared Git worktree is
    /// preferred; only `Unauthorized` (the id has no Git record at all) falls
    /// back to the ordinary-directory registry. A Git record that no longer
    /// holds therefore fails closed instead of silently becoming a directory
    /// grant.
    pub fn admit_root(&self, workspace_id: &str, cwd: &Path) -> Result<TrustedWorkspaceRoot> {
        match self.admit(workspace_id, cwd) {
            Ok(prepared) => Ok(TrustedWorkspaceRoot::from(prepared)),
            Err(RpcErrorCode::Unauthorized) => self
                .admit_directory(workspace_id, cwd)
                .map(TrustedWorkspaceRoot::from),
            Err(code) => Err(code),
        }
    }
    /// The only network entry to [`Self::record_directory`]: one already
    /// authenticated `ServerMessage::AuthorizeWorkspaceDirectory`, answered with
    /// the existing `FsResult` so no new reply frame exists. A refusal keeps
    /// its stable code and never echoes a path.
    pub fn authorize_directory_message(
        &self,
        request_id: &str,
        workspace_id: &str,
        root: &str,
    ) -> ClientMessage {
        // The request id is echoed only for correlation, and a spelling that is
        // not a bounded id is refused before it can select anything.
        let code = if valid_id(request_id).is_err() {
            Some(RpcErrorCode::InvalidRequest)
        } else {
            self.record_directory(workspace_id, Path::new(root)).err()
        };
        match code {
            None => fs_result(request_id, String::new()),
            Some(code) => fs_result(request_id, code.code().to_owned()),
        }
    }
    fn handle(&self, id: &str, record: &Record, cwd: PathBuf) -> TrustedPreparedWorkspace {
        TrustedPreparedWorkspace {
            workspace_id: id.to_owned(),
            node_id: self.inner.node_id.clone(),
            facts: record.facts.clone(),
            revision: record.revision,
            cwd,
        }
    }
    fn directory_handle(
        &self,
        id: &str,
        record: &DirectoryRecord,
        cwd: PathBuf,
    ) -> TrustedAuthorizedDirectory {
        TrustedAuthorizedDirectory {
            workspace_id: id.to_owned(),
            node_id: self.inner.node_id.clone(),
            facts: record.facts.clone(),
            revision: record.revision,
            cwd,
        }
    }
    /// One atomic replacement of the whole registry document, called only with
    /// the disk mutex held. A failed write leaves the previous file in place.
    fn persist(&self, disk: &Disk) -> Result<()> {
        let bytes = serde_json::to_vec(disk).map_err(storage)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(RpcErrorCode::StorageUnavailable);
        }
        atomic_write_private_bytes(&self.inner.root.join("workspaces-v1.json"), &bytes)
            .map_err(storage)?;
        #[cfg(unix)]
        File::open(&self.inner.root)
            .and_then(|f| f.sync_all())
            .map_err(storage)?;
        Ok(())
    }
}
fn storage<T>(_: T) -> RpcErrorCode {
    RpcErrorCode::StorageUnavailable
}
fn valid_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err(RpcErrorCode::InvalidRequest);
    }
    Ok(())
}
fn canonical_directory(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err(RpcErrorCode::PathRejected);
    }
    let path = fs::canonicalize(path).map_err(|_| RpcErrorCode::PathRejected)?;
    if !path.is_dir() {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(path)
}
/// A grant must name a directory below a filesystem or share root: authorizing
/// `/` or `C:\` would hand over an unbounded tree, which no request may do and
/// no explicit authorization here offers.
fn require_nested(path: &Path) -> Result<()> {
    let mut named = 0_usize;
    for component in path.components() {
        match component {
            Component::Normal(_) => named += 1,
            Component::Prefix(_) | Component::RootDir => {}
            Component::CurDir | Component::ParentDir => return Err(RpcErrorCode::PathRejected),
        }
    }
    if named == 0 {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(())
}
fn is_git_metadata_name(name: &std::ffi::OsStr) -> bool {
    let text = name.to_string_lossy();
    let trimmed = text.trim_end_matches(['.', ' ']);
    let base = trimmed.split(':').next().unwrap_or(trimmed);
    base.eq_ignore_ascii_case(".git")
}
/// True when any component names Git metadata. Case, a trailing dot/space (which
/// Windows strips) and an alternate-data-stream suffix are all the same
/// component, so `.GIT`, `.git.` and `.git:stream` are refused with `.git`.
fn names_git_metadata(path: &Path) -> bool {
    path.components().any(|component| {
        let Component::Normal(name) = component else {
            return false;
        };
        is_git_metadata_name(name)
    })
}
/// True when the directory directly holds a Git metadata entry (`.git`, `.GIT`,
/// etc.), which must go through Git worktree enrollment rather than an ordinary
/// directory grant.
fn contains_git_metadata_entry(dir: &Path) -> Result<bool> {
    let entries = fs::read_dir(dir).map_err(|_| RpcErrorCode::PathRejected)?;
    for entry in entries {
        let entry = entry.map_err(|_| RpcErrorCode::PathRejected)?;
        if is_git_metadata_name(&entry.file_name()) {
            return Ok(true);
        }
    }
    Ok(false)
}
/// Containment either way: one path is the other or below it.
fn overlaps(left: &Path, right: &Path) -> bool {
    left.starts_with(right) || right.starts_with(left)
}
/// The existing reply frame: an authority refusal is a bounded code and never a
/// path, an entry or a file byte.
fn fs_result(request_id: &str, code: String) -> ClientMessage {
    ClientMessage::FsResult {
        request_id: request_id.to_owned(),
        code,
        entries: Vec::new(),
        data: String::new(),
        truncated: false,
        worktree: String::new(),
        source: String::new(),
        common_dir: String::new(),
        base_sha: String::new(),
        branch: String::new(),
    }
}
fn short_text(path: &Path) -> Result<String> {
    let file = File::open(path).map_err(|_| RpcErrorCode::PathRejected)?;
    let mut bytes = Vec::new();
    file.take(4097)
        .read_to_end(&mut bytes)
        .map_err(|_| RpcErrorCode::PathRejected)?;
    if bytes.is_empty() || bytes.len() > 4096 {
        return Err(RpcErrorCode::PathRejected);
    }
    let text = String::from_utf8(bytes).map_err(|_| RpcErrorCode::PathRejected)?;
    if text.contains('\0') {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(text.trim().to_owned())
}
/// Verify Git's on-disk worktree binding, including the reverse gitdir pointer.
/// No Git command, repository configuration, shell, or hook is executed.
fn git_binding(root: &Path) -> Result<(PathBuf, PathBuf)> {
    let dot = root.join(".git");
    let meta = fs::symlink_metadata(&dot).map_err(|_| RpcErrorCode::PathRejected)?;
    if meta.file_type().is_symlink() {
        return Err(RpcErrorCode::PathRejected);
    }
    let git_dir = if meta.is_dir() {
        canonical_directory(&dot)?
    } else if meta.is_file() {
        let text = short_text(&dot)?;
        let raw = PathBuf::from(
            text.strip_prefix("gitdir: ")
                .ok_or(RpcErrorCode::PathRejected)?,
        );
        canonical_directory(&if raw.is_absolute() {
            raw
        } else {
            root.join(raw)
        })?
    } else {
        return Err(RpcErrorCode::PathRejected);
    };
    let common = if git_dir.join("commondir").exists() {
        let raw = PathBuf::from(short_text(&git_dir.join("commondir"))?);
        let common = canonical_directory(&if raw.is_absolute() {
            raw
        } else {
            git_dir.join(raw)
        })?;
        let back = PathBuf::from(short_text(&git_dir.join("gitdir"))?);
        let back = fs::canonicalize(if back.is_absolute() {
            back
        } else {
            git_dir.join(back)
        })
        .map_err(|_| RpcErrorCode::PathRejected)?;
        if back != fs::canonicalize(&dot).map_err(|_| RpcErrorCode::PathRejected)? {
            return Err(RpcErrorCode::PathRejected);
        }
        common
    } else {
        git_dir.clone()
    };
    if !git_dir.join("HEAD").is_file()
        || !common.join("objects").is_dir()
        || !common.join("refs").is_dir()
    {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok((git_dir, common))
}
#[cfg(unix)]
fn directory_identity(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(path).map_err(|_| RpcErrorCode::PathRejected)?;
    Ok(format!("unix:{:x}:{:x}", metadata.dev(), metadata.ino()))
}
#[cfg(windows)]
fn directory_identity(path: &Path) -> Result<String> {
    use std::os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
            GetFileInformationByHandle, OPEN_EXISTING,
        },
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(RpcErrorCode::PathRejected);
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle.as_raw_handle(), &mut info) } == 0 {
        return Err(RpcErrorCode::PathRejected);
    }
    Ok(format!(
        "windows:{:08x}:{:08x}{:08x}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}
#[cfg(not(any(windows, unix)))]
fn directory_identity(_: &Path) -> Result<String> {
    Err(RpcErrorCode::UnsupportedPlatform)
}
#[cfg(unix)]
fn lock(file: &File) -> Result<()> {
    use std::os::fd::AsRawFd;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(RpcErrorCode::Busy);
    }
    Ok(())
}
#[cfg(windows)]
fn lock(file: &File) -> Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Storage::FileSystem::{LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, LockFileEx},
        System::IO::OVERLAPPED,
    };
    let mut overlap = OVERLAPPED::default();
    if unsafe {
        LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlap,
        )
    } == 0
    {
        return Err(RpcErrorCode::Busy);
    }
    Ok(())
}
#[cfg(not(any(windows, unix)))]
fn lock(_: &File) -> Result<()> {
    Err(RpcErrorCode::UnsupportedPlatform)
}

#[cfg(test)]
#[path = "workspace_authority_tests.rs"]
mod tests;

#[cfg(test)]
mod directory_tests {
    use super::*;

    fn fixture() -> PathBuf {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../_artifacts/workspace-ordinary-roots")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).unwrap();
        let directory = fs::canonicalize(directory).unwrap();
        #[cfg(windows)]
        let directory = PathBuf::from(
            directory
                .to_string_lossy()
                .strip_prefix(r"\\?\")
                .unwrap_or(&directory.to_string_lossy())
                .to_owned(),
        );
        directory
    }

    fn authority(base: &Path) -> WorkspaceAuthority {
        WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap()
    }

    #[test]
    fn an_explicit_ordinary_root_serves_only_its_own_canonical_subtree() {
        let base = fixture();
        let notes = base.join("notes");
        fs::create_dir_all(notes.join("sub")).unwrap();
        fs::create_dir_all(base.join("notes-sibling")).unwrap();
        let authority = authority(&base);
        let handle = authority.record_directory("ws-plain", &notes).unwrap();
        let canonical = fs::canonicalize(&notes).unwrap();
        assert_eq!(handle.workspace_id(), "ws-plain");
        assert_eq!(handle.node_id(), "node-b");
        assert_eq!(handle.revision(), 1);
        assert_eq!(handle.root(), canonical);
        assert_eq!(handle.working_directory(), canonical);
        assert_eq!(handle.revalidate(), Ok(()));
        // Re-registering the same directory is idempotent, never a new grant.
        assert_eq!(
            authority.record_directory("ws-plain", &notes).unwrap(),
            handle
        );
        assert!(handle.same_binding(&authority.record_directory("ws-plain", &notes).unwrap()));
        // Contained relative and absolute working directories both resolve.
        for cwd in [
            PathBuf::from("sub"),
            notes.join("sub"),
            canonical.join("sub"),
        ] {
            assert_eq!(
                authority
                    .admit_directory("ws-plain", &cwd)
                    .unwrap()
                    .working_directory(),
                fs::canonicalize(notes.join("sub")).unwrap(),
                "contained cwd {cwd:?} must resolve"
            );
        }
        // A component boundary, not a string prefix, bounds the grant.
        for escape in [
            base.join("notes-sibling"),
            base.join("data"),
            base.to_path_buf(),
        ] {
            assert_eq!(
                authority.admit_directory("ws-plain", &escape).err(),
                Some(RpcErrorCode::PathRejected),
                "{escape:?} must not be reachable from the grant"
            );
        }
        assert_eq!(
            authority
                .admit_directory("ws-plain", Path::new("../notes-sibling"))
                .err(),
            Some(RpcErrorCode::PathRejected)
        );
        // An id that was never authorized is not resolved from path existence,
        // and a directory grant is never served by the Git admission path.
        assert_eq!(
            authority
                .admit_directory("notes-sibling", Path::new(""))
                .err(),
            Some(RpcErrorCode::Unauthorized)
        );
        assert_eq!(
            authority.admit("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
    }

    #[test]
    fn unbounded_relative_missing_or_file_grants_are_refused() {
        let base = fixture();
        let notes = base.join("notes");
        fs::create_dir_all(&notes).unwrap();
        let authority = authority(&base);
        let mut filesystem_root = base.clone();
        while let Some(parent) = filesystem_root.parent() {
            filesystem_root = parent.to_path_buf();
        }
        // A filesystem or share root would authorize an unbounded tree.
        assert_eq!(
            authority
                .record_directory("ws-root", &filesystem_root)
                .err(),
            Some(RpcErrorCode::PathRejected),
            "{filesystem_root:?} must not become a grant"
        );
        assert_eq!(
            authority
                .record_directory("ws-rel", Path::new("notes"))
                .err(),
            Some(RpcErrorCode::PathRejected)
        );
        assert_eq!(
            authority.record_directory("ws-dot", Path::new("./")).err(),
            Some(RpcErrorCode::PathRejected)
        );
        assert_eq!(
            authority.record_directory("ws-empty", Path::new("")).err(),
            Some(RpcErrorCode::PathRejected)
        );
        assert_eq!(
            authority
                .record_directory("ws-missing", &base.join("missing"))
                .err(),
            Some(RpcErrorCode::PathRejected)
        );
        let file = base.join("file.txt");
        fs::write(&file, b"not a directory").unwrap();
        assert_eq!(
            authority.record_directory("ws-file", &file).err(),
            Some(RpcErrorCode::PathRejected)
        );
        // The durable id is a bounded id here too, before any filesystem work.
        assert_eq!(
            authority.record_directory("ws/plain", &notes).err(),
            Some(RpcErrorCode::InvalidRequest)
        );
        assert_eq!(
            authority.record_directory("", &notes).err(),
            Some(RpcErrorCode::InvalidRequest)
        );
    }

    #[test]
    fn a_replaced_directory_is_a_different_root() {
        let base = fixture();
        let notes = base.join("notes");
        fs::create_dir_all(&notes).unwrap();
        let authority = authority(&base);
        authority.record_directory("ws-plain", &notes).unwrap();
        // Same name and same path, different directory: the OS identity is the
        // grant, so the replacement is refused instead of silently adopted.
        fs::rename(&notes, base.join("notes-old")).unwrap();
        fs::create_dir(&notes).unwrap();
        assert_eq!(
            authority.admit_directory("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::PolicyMismatch)
        );
        assert_eq!(
            authority.record_directory("ws-plain", &notes).err(),
            Some(RpcErrorCode::RequestConflict)
        );
    }

    #[cfg(unix)]
    #[test]
    fn links_may_not_leave_the_grant_and_an_aliased_grant_is_the_real_directory() {
        use std::os::unix::fs::symlink;
        let base = fixture();
        let notes = base.join("notes");
        fs::create_dir_all(notes.join("inner")).unwrap();
        fs::create_dir_all(base.join("outer")).unwrap();
        fs::write(base.join("outer/secret.txt"), b"outside").unwrap();
        symlink(base.join("outer"), notes.join("leak")).unwrap();
        symlink(notes.join("inner"), notes.join("alias")).unwrap();
        let authority = authority(&base);
        let canonical = fs::canonicalize(&notes).unwrap();
        authority.record_directory("ws-plain", &notes).unwrap();
        for escape in ["leak", "leak/secret.txt"] {
            assert_eq!(
                authority
                    .admit_directory("ws-plain", Path::new(escape))
                    .err(),
                Some(RpcErrorCode::PathRejected),
                "{escape} must not resolve out of the grant"
            );
        }
        assert_eq!(
            authority
                .admit_directory("ws-plain", Path::new("alias"))
                .unwrap()
                .working_directory(),
            fs::canonicalize(notes.join("inner")).unwrap()
        );
        // A link that names the grant is stored as the real directory, so two
        // spellings cannot authorize two bindings onto one directory.
        let aliased = base.join("notes-link");
        symlink(&notes, &aliased).unwrap();
        assert_eq!(
            authority
                .record_directory("ws-linked", &aliased)
                .unwrap()
                .root(),
            canonical
        );
        assert_eq!(
            authority
                .record_directory("ws-linked", &notes)
                .unwrap()
                .root(),
            canonical
        );
    }

    #[test]
    fn browsing_never_enrolls_and_only_the_authenticated_message_does() {
        let base = fixture();
        let browse = base.join("browse");
        fs::create_dir_all(browse.join("child")).unwrap();
        let authority = authority(&base);
        // The existing read-only listing seam needs no grant: Core names the
        // root it wants to inspect, and the answer is entries only.
        let (entries, truncated) = loom_protocol::list_directory(&base, "browse").unwrap();
        assert!(!truncated);
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            vec!["child"]
        );
        // Listing it did not enroll it, and no RPC cwd can.
        assert_eq!(
            authority.admit_directory("browse", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
        assert_eq!(
            authority.record_directory("browse", Path::new("")).err(),
            Some(RpcErrorCode::PathRejected)
        );
        // The authenticated message is the only enrolling entry, and it answers
        // with the existing FsResult: empty code on success, stable code else.
        let accepted = authority.authorize_directory_message(
            "ws-browse",
            "ws-browse",
            browse.to_str().unwrap(),
        );
        assert!(matches!(
            &accepted,
            ClientMessage::FsResult { request_id, code, entries, data, truncated, worktree, .. }
                if request_id == "ws-browse"
                    && code.is_empty()
                    && entries.is_empty()
                    && data.is_empty()
                    && !*truncated
                    && worktree.is_empty()
        ));
        assert_eq!(
            authority
                .admit_directory("ws-browse", Path::new(""))
                .unwrap()
                .root(),
            fs::canonicalize(&browse).unwrap()
        );
        for (request_id, workspace_id, root, expected) in [
            (
                "ws-missing-root",
                "ws-missing-root",
                base.join("missing").to_string_lossy().into_owned(),
                "path_rejected",
            ),
            (
                "ws-relative-root",
                "ws-relative-root",
                "browse".to_owned(),
                "path_rejected",
            ),
            (
                "ws-id",
                "ws/id",
                browse.to_string_lossy().into_owned(),
                "invalid_request",
            ),
            (
                "ws/request",
                "ws-other",
                browse.to_string_lossy().into_owned(),
                "invalid_request",
            ),
        ] {
            let reply = authority.authorize_directory_message(request_id, workspace_id, &root);
            assert!(
                matches!(&reply, ClientMessage::FsResult { code, .. } if code == expected),
                "{expected} expected, got {reply:?}"
            );
        }
        assert_eq!(
            authority.admit_directory("ws-other", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
    }

    #[test]
    fn admit_root_falls_back_only_for_an_absent_git_record() {
        let base = fixture();
        let notes = base.join("notes");
        fs::create_dir_all(notes.join("sub")).unwrap();
        let authority = authority(&base);
        assert_eq!(
            authority.admit_root("ws-none", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
        let handle = authority.record_directory("ws-plain", &notes).unwrap();
        assert_eq!(
            authority.admit_root("ws-plain", Path::new("")).unwrap(),
            TrustedWorkspaceRoot::Directory(handle)
        );
        let root = authority.admit_root("ws-plain", Path::new("sub")).unwrap();
        assert_eq!(root.root(), fs::canonicalize(&notes).unwrap());
        assert_eq!(
            root.working_directory(),
            fs::canonicalize(notes.join("sub")).unwrap()
        );
        assert_eq!(root.workspace_id(), "ws-plain");
        assert_eq!(root.node_id(), "node-b");
        assert_eq!(root.revision(), 1);
        assert_eq!(root.revalidate(), Ok(()));
        assert!(root.same_binding(&authority.admit_root("ws-plain", Path::new("")).unwrap()));
        // A replaced grant is broken, not absent: the Git error must surface
        // instead of a second lookup silently serving the same id.
        fs::rename(&notes, base.join("notes-old")).unwrap();
        fs::create_dir(&notes).unwrap();
        assert_eq!(
            authority.admit_root("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::PolicyMismatch)
        );
    }

    #[test]
    fn ordinary_roots_never_cover_the_private_data_dir_or_git_metadata() {
        let base = fixture();
        let repo = base.join("repo");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(base.join("plain")).unwrap();
        let authority = authority(&base);
        let data = base.join("data");
        // Neither the node's own data directory, nor anything inside it, nor an
        // ancestor that would contain it may become a grant.
        for root in [data.clone(), data.join("workspace-authority"), base.clone()] {
            assert_eq!(
                authority.record_directory("ws-private", &root).err(),
                Some(RpcErrorCode::PathRejected),
                "{root:?} must not be granted"
            );
        }
        assert_eq!(
            authority.record_directory("ws-git", &repo).err(),
            Some(RpcErrorCode::PathRejected)
        );
        assert_eq!(
            authority
                .record_directory("ws-git", &repo.join(".git"))
                .err(),
            Some(RpcErrorCode::PathRejected)
        );
        // A raw spelling that names `.git` on the way through is refused even
        // though its canonical form is an innocent directory.
        assert_eq!(
            authority
                .record_directory("ws-alias", &repo.join(".git/.."))
                .err(),
            Some(RpcErrorCode::PathRejected)
        );
        let upper = base.join("upper");
        fs::create_dir_all(upper.join(".GIT")).unwrap();
        assert_eq!(
            authority.record_directory("ws-upper", &upper).err(),
            Some(RpcErrorCode::PathRejected)
        );
        // An ordinary directory is still a grant, and Git semantics are intact.
        assert!(
            authority
                .record_directory("ws-plain", &base.join("plain"))
                .is_ok()
        );
        assert_eq!(
            authority.admit("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
    }

    #[test]
    fn durable_facts_survive_restart_and_a_legacy_document_still_opens() {
        let base = fixture();
        let notes = base.join("notes");
        fs::create_dir_all(&notes).unwrap();
        let canonical = fs::canonicalize(&notes).unwrap();
        let authority = authority(&base);
        let handle = authority.record_directory("ws-plain", &notes).unwrap();
        drop(authority);
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority
                .admit_directory("ws-plain", Path::new(""))
                .unwrap(),
            handle
        );
        drop(authority);
        let document = base.join("data/workspace-authority/workspaces-v1.json");
        // A registry written before ordinary directories existed has no
        // `directories` key: it must still open, so Git semantics are unchanged.
        atomic_write_private_bytes(
            &document,
            br#"{"version":1,"nodeId":"node-b","records":{}}"#,
        )
        .unwrap();
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority.admit_directory("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
        drop(authority);
        // A record this build cannot honour is corrupt storage, not a grant.
        let corrupt = serde_json::json!({
            "version": 1,
            "nodeId": "node-b",
            "records": {},
            "directories": {
                "ws-plain": { "facts": { "root": notes, "identity": "unix:0:0" }, "revision": 2 }
            }
        });
        atomic_write_private_bytes(&document, &serde_json::to_vec(&corrupt).unwrap()).unwrap();
        assert_eq!(
            WorkspaceAuthority::open(&base.join("data"), "node-b".into()).err(),
            Some(RpcErrorCode::StorageUnavailable)
        );
        assert_eq!(canonical, handle.root());
    }

    #[test]
    fn a6_f20_2() {
        let base = fixture();
        let notes = base.join("记录");
        fs::create_dir_all(&notes).unwrap();
        let canonical = fs::canonicalize(&notes).unwrap();
        let authority = authority(&base);
        let handle = authority.record_directory("ws-plain", &notes).unwrap();
        drop(authority);
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority
                .admit_directory("ws-plain", Path::new(""))
                .unwrap(),
            handle
        );
        drop(authority);
        let document = base.join("data/workspace-authority/workspaces-v1.json");
        // A registry written before ordinary directories existed has no
        // `directories` key: it must still open, so Git semantics are unchanged.
        atomic_write_private_bytes(
            &document,
            br#"{"version":1,"nodeId":"node-b","records":{}}"#,
        )
        .unwrap();
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority.admit_directory("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
        drop(authority);
        // A record this build cannot honour is corrupt storage, not a grant.
        let corrupt = serde_json::json!({
            "version": 1,
            "nodeId": "node-b",
            "records": {},
            "directories": {
                "ws-plain": { "facts": { "root": notes, "identity": "unix:0:0" }, "revision": 2 }
            }
        });
        atomic_write_private_bytes(&document, &serde_json::to_vec(&corrupt).unwrap()).unwrap();
        assert_eq!(
            WorkspaceAuthority::open(&base.join("data"), "node-b".into()).err(),
            Some(RpcErrorCode::StorageUnavailable)
        );
        assert_eq!(canonical, handle.root());
    }

    #[test]
    fn a6_f20_0() {
        let base = fixture();
        let notes = base.join("drafts");
        fs::create_dir_all(&notes).unwrap();
        let canonical = fs::canonicalize(&notes).unwrap();
        let authority = authority(&base);
        let handle = authority.record_directory("ws-plain", &notes).unwrap();
        drop(authority);
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority
                .admit_directory("ws-plain", Path::new(""))
                .unwrap(),
            handle
        );
        drop(authority);
        let document = base.join("data/workspace-authority/workspaces-v1.json");
        // A registry written before ordinary directories existed has no
        // `directories` key: it must still open, so Git semantics are unchanged.
        atomic_write_private_bytes(
            &document,
            br#"{"version":1,"nodeId":"node-b","records":{}}"#,
        )
        .unwrap();
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority.admit_directory("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
        drop(authority);
        // A record this build cannot honour is corrupt storage, not a grant.
        let corrupt = serde_json::json!({
            "version": 1,
            "nodeId": "node-b",
            "records": {},
            "directories": {
                "ws-plain": { "facts": { "root": notes, "identity": "unix:0:0" }, "revision": 2 }
            }
        });
        atomic_write_private_bytes(&document, &serde_json::to_vec(&corrupt).unwrap()).unwrap();
        assert_eq!(
            WorkspaceAuthority::open(&base.join("data"), "node-b".into()).err(),
            Some(RpcErrorCode::StorageUnavailable)
        );
        assert_eq!(canonical, handle.root());
    }

    #[test]
    fn a6_f20_1() {
        let base = fixture();
        let notes = base.join("ProjectA");
        fs::create_dir_all(&notes).unwrap();
        let canonical = fs::canonicalize(&notes).unwrap();
        let authority = authority(&base);
        let handle = authority.record_directory("ws-plain", &notes).unwrap();
        drop(authority);
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority
                .admit_directory("ws-plain", Path::new(""))
                .unwrap(),
            handle
        );
        drop(authority);
        let document = base.join("data/workspace-authority/workspaces-v1.json");
        // A registry written before ordinary directories existed has no
        // `directories` key: it must still open, so Git semantics are unchanged.
        atomic_write_private_bytes(
            &document,
            br#"{"version":1,"nodeId":"node-b","records":{}}"#,
        )
        .unwrap();
        let authority = WorkspaceAuthority::open(&base.join("data"), "node-b".into()).unwrap();
        assert_eq!(
            authority.admit_directory("ws-plain", Path::new("")).err(),
            Some(RpcErrorCode::Unauthorized)
        );
        drop(authority);
        // A record this build cannot honour is corrupt storage, not a grant.
        let corrupt = serde_json::json!({
            "version": 1,
            "nodeId": "node-b",
            "records": {},
            "directories": {
                "ws-plain": { "facts": { "root": notes, "identity": "unix:0:0" }, "revision": 2 }
            }
        });
        atomic_write_private_bytes(&document, &serde_json::to_vec(&corrupt).unwrap()).unwrap();
        assert_eq!(
            WorkspaceAuthority::open(&base.join("data"), "node-b".into()).err(),
            Some(RpcErrorCode::StorageUnavailable)
        );
        assert_eq!(canonical, handle.root());
    }
}
