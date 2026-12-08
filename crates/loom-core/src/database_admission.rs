use std::{
    io,
    path::{Path, PathBuf},
};

use rusqlite::{Connection, ErrorCode, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::{
    core_data_dir_lock::{CORE_DATA_DIR_LOCK_FILE, CoreDataDirLease, FilesystemObjectIdentity},
    db::{
        AUTHORITY_MAIN_FILE_NAME, DatabaseContractClassification, DatabaseContractMarker,
        classify_database_contract,
    },
};

/// Entries that stop a data directory from being initialized.
///
/// A directory may be initialized in exactly two states:
///
/// 1. It holds nothing but the process lock this build's own lease creates. The
///    lock is not a brand marker and never authorizes anything; it only keeps two
///    writers apart.
/// 2. It holds this build's own standalone-root marker (`server-layout.json` with
///    the LOOM product id, current schema and a private, non-symlinked file) plus
///    at most the entries that layout creates before the authority exists: the
///    `skills` and `logs` directories and the `server-token`/`mcp.json` files.
///
/// Anything else — a foreign database, a note, an unknown directory — is
/// returned so admission refuses. This build never adopts, migrates, rewrites or
/// deletes a directory it did not mark itself.
pub(crate) fn unmarked_directory_entries(data_dir: &Path) -> io::Result<Vec<String>> {
    unmarked_directory_entries_with_runtime_root(data_dir, None)
}

/// Same rule as [`unmarked_directory_entries`], plus one allowance: a runtime
/// root this process already admitted for exactly this data directory.
///
/// The allowance never widens to "any directory with that name". It needs
/// [`crate::camp_attachment_view::verify_admitted_runtime_root`] to prove the
/// root (exact per-platform layout path plus the marker written by
/// `ThreadAttachmentViewStore::admit`), and then only the exact chain between the
/// data directory and that root is skippable — every level of the chain must hold
/// nothing but the next component.
pub(crate) fn unmarked_directory_entries_with_runtime_root(
    data_dir: &Path,
    runtime_root: Option<&Path>,
) -> io::Result<Vec<String>> {
    let metadata = match std::fs::symlink_metadata(data_dir) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(io::Error::other(format!(
            "{} is not a plain directory",
            data_dir.display()
        )));
    }
    // A present-but-invalid marker simply does not mark the directory: it then
    // shows up as an unrecognized entry and admission refuses it deterministically.
    let marked = matches!(
        crate::storage_layout::read_server_layout_marker(data_dir),
        Ok(Some(_))
    );
    let runtime_chain = runtime_root.and_then(|root| runtime_root_chain(data_dir, root));
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(data_dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == CORE_DATA_DIR_LOCK_FILE {
            continue;
        }
        if marked && pre_initialization_entry_is_ours(&entry, &name)? {
            continue;
        }
        if let Some(chain) = runtime_chain.as_deref()
            && runtime_chain_matches(data_dir, chain, &entry, &name)?
        {
            continue;
        }
        entries.push(name);
    }
    entries.sort();
    Ok(entries)
}

/// The components between `data_dir` and a runtime root that this build admitted.
///
/// `None` means "not provable", and then nothing is skipped: a foreign directory
/// that happens to be named `runtime-files` or `instances` stays unrecognized.
fn runtime_root_chain(data_dir: &Path, runtime_root: &Path) -> Option<Vec<String>> {
    crate::camp_attachment_view::verify_admitted_runtime_root(runtime_root, data_dir).ok()?;
    let canonical_data_dir = std::fs::canonicalize(data_dir).ok()?;
    let canonical_root = std::fs::canonicalize(runtime_root).ok()?;
    let relative = canonical_root.strip_prefix(&canonical_data_dir).ok()?;
    let components = relative
        .components()
        .map(|component| match component {
            std::path::Component::Normal(value) => value.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Option<Vec<String>>>()?;
    match components.as_slice() {
        [runtime_files] if runtime_files == "runtime-files" => Some(components),
        [instances, _, runtime_files]
            if instances == "instances" && runtime_files == "runtime-files" =>
        {
            Some(components)
        }
        // A root outside the data directory (macOS Desktop) lives nowhere near
        // the authority, so there is nothing to skip.
        _ => None,
    }
}

/// True only for the exact chain: each level holds nothing but the next
/// component, every level is a plain directory, and no symbolic link is involved.
fn runtime_chain_matches(
    data_dir: &Path,
    chain: &[String],
    entry: &std::fs::DirEntry,
    name: &str,
) -> io::Result<bool> {
    if chain.first().map(String::as_str) != Some(name) {
        return Ok(false);
    }
    if entry.file_type()?.is_symlink() || !entry.file_type()?.is_dir() {
        return Ok(false);
    }
    let mut current = data_dir.to_path_buf();
    for (index, component) in chain.iter().enumerate() {
        current.push(component);
        match chain.get(index + 1) {
            Some(expected) => {
                let mut children = Vec::new();
                for child in std::fs::read_dir(&current)? {
                    let child = child?;
                    children.push(child.file_name().to_string_lossy().into_owned());
                }
                if children.len() != 1 || children.first() != Some(expected) {
                    return Ok(false);
                }
            }
            None => {
                let metadata = std::fs::symlink_metadata(&current)?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}

/// The entries the standalone layout creates before Core owns an authority.
///
/// `DirEntry::file_type` inspects the link itself, so a symlinked `skills` or
/// `server-token` never counts as ours.
fn pre_initialization_entry_is_ours(entry: &std::fs::DirEntry, name: &str) -> io::Result<bool> {
    let file_type = entry.file_type()?;
    if file_type.is_symlink() {
        return Ok(false);
    }
    let ours = match name {
        "skills" | "logs" => file_type.is_dir(),
        "server-token" | "mcp.json" => file_type.is_file(),
        crate::storage_layout::SERVER_LAYOUT_MARKER_FILE => file_type.is_file(),
        _ => false,
    };
    Ok(ours)
}

const MAX_REPORTED_UNMARKED_ENTRIES: usize = 16;

/// The refusal is decided on the full list; only the reported copy is bounded so
/// a directory with many unknown entries can never look acceptable.
fn report_entries(entries: &[String]) -> Vec<String> {
    entries
        .iter()
        .take(MAX_REPORTED_UNMARKED_ENTRIES)
        .cloned()
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthorityArtifactKind {
    Main,
    Wal,
    RollbackJournal,
    Shm,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorityArtifactSummary {
    pub kind: AuthorityArtifactKind,
    pub path: PathBuf,
    pub byte_length: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BusyStage {
    Open,
    ContractQuery,
    Revalidation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthorityBlock {
    /// The target holds entries but no current LOOM authority. This build never
    /// adopts, rewrites or deletes a foreign data directory, so the only safe
    /// answer is a refusal that names what it found.
    NonemptyUnmarkedDirectory {
        target: PathBuf,
        entries: Vec<String>,
    },
    IncompleteAuthorityArtifacts {
        artifacts: Vec<AuthorityArtifactSummary>,
    },
    UnsupportedAuthorityArtifact {
        artifact: AuthorityArtifactSummary,
        reason: String,
    },
    PermissionDenied {
        path: PathBuf,
        operation: String,
    },
    Busy {
        stage: BusyStage,
    },
    WalRecoveryRequired {
        target: PathBuf,
        message: String,
    },
    UnknownDataContract {
        target: PathBuf,
        contract_version: Option<String>,
        projection_schema_version: Option<i64>,
        classifier_version: Option<String>,
    },
    CorruptOrUnreadable {
        target: PathBuf,
        sqlite_code: Option<i32>,
        message: String,
    },
    IdentityChanged {
        target: PathBuf,
        stage: BusyStage,
    },
    DataDirectoryIdentityChanged,
    /// The authority exists but is not the current zero-migration baseline.
    /// This build never upgrades it: the Host must show the machine code
    /// `legacy_upgrade_unsupported` plus the reinstall instruction.
    LegacyUpgradeUnsupported {
        target: PathBuf,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionInfrastructureError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl AdmissionInfrastructureError {
    fn filesystem(operation: &str, path: &Path, error: &io::Error) -> Self {
        Self {
            code: "authority_admission_filesystem_failed".to_string(),
            message: format!("failed to {operation} {}: {error}", path.display()),
            retryable: io_error_is_transient(error),
        }
    }
}

impl std::fmt::Display for AdmissionInfrastructureError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AdmissionInfrastructureError {}

#[derive(Debug)]
pub enum TicketValidationError {
    Blocked(Box<AuthorityBlock>),
    Infrastructure(AdmissionInfrastructureError),
}

impl std::fmt::Display for TicketValidationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Blocked(block) => write!(formatter, "authority ticket was blocked: {block:?}"),
            Self::Infrastructure(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for TicketValidationError {}

#[derive(Debug)]
pub enum AdmissionAssessment<'lease> {
    AdmittedExisting(Box<ExistingAuthorityTicket<'lease>>),
    Initializable(Box<NewAuthorityTicket<'lease>>),
    Blocked(Box<AuthorityBlock>),
}

#[derive(Debug)]
pub struct ExistingAuthorityTicket<'lease> {
    lease: &'lease CoreDataDirLease,
    artifacts: AuthorityArtifactSet,
}

#[derive(Debug)]
pub struct NewAuthorityTicket<'lease> {
    lease: &'lease CoreDataDirLease,
    observed: AuthorityArtifactSet,
}

#[derive(Debug)]
pub(crate) struct ExistingAuthorityOpen<'lease> {
    lease: &'lease CoreDataDirLease,
    pub path: PathBuf,
    artifacts: AuthorityArtifactSet,
}

#[derive(Debug)]
pub(crate) struct NewAuthorityOpen<'lease> {
    lease: &'lease CoreDataDirLease,
    pub path: PathBuf,
}

impl<'lease> ExistingAuthorityTicket<'lease> {
    pub(crate) fn into_open(self) -> Result<ExistingAuthorityOpen<'lease>, TicketValidationError> {
        revalidate_lease(self.lease)?;
        revalidate_authority_artifacts(self.lease, &self.artifacts, BusyStage::Revalidation)?;
        Ok(ExistingAuthorityOpen {
            lease: self.lease,
            path: self.artifacts.main_path(),
            artifacts: self.artifacts,
        })
    }
}

impl ExistingAuthorityOpen<'_> {
    pub(crate) fn revalidate(&self) -> Result<(), TicketValidationError> {
        revalidate_lease(self.lease)?;
        revalidate_authority_artifacts(self.lease, &self.artifacts, BusyStage::Revalidation)
    }
}

impl<'lease> NewAuthorityTicket<'lease> {
    pub(crate) fn data_dir(&self) -> &Path {
        self.lease.data_dir()
    }

    #[cfg(test)]
    pub(crate) fn into_initialization(
        self,
    ) -> Result<NewAuthorityOpen<'lease>, TicketValidationError> {
        self.into_initialization_with_runtime_root(None)
    }

    /// `runtime_root` is the Runtime Camp Files root this process admitted before
    /// the authority existed. It may stand beside a fresh authority only when it
    /// proves itself as this build's admitted root for this data directory; every
    /// other entry still blocks initialization.
    pub(crate) fn into_initialization_with_runtime_root(
        self,
        runtime_root: Option<&Path>,
    ) -> Result<NewAuthorityOpen<'lease>, TicketValidationError> {
        revalidate_lease(self.lease)?;
        let current = observe_authority(self.lease).map_err(observation_to_ticket_error)?;
        if current.main.is_some() || current.wal.is_some() || current.rollback_journal.is_some() {
            return Err(TicketValidationError::Blocked(Box::new(
                AuthorityBlock::IdentityChanged {
                    target: self.lease.data_dir().to_path_buf(),
                    stage: BusyStage::Revalidation,
                },
            )));
        }
        revalidate_optional_shm(&self.observed.shm, &current.shm)?;
        if let Some(shm) = current.shm {
            std::fs::remove_file(&shm.path).map_err(|error| {
                TicketValidationError::Infrastructure(AdmissionInfrastructureError::filesystem(
                    "remove confirmed orphan SHM",
                    &shm.path,
                    &error,
                ))
            })?;
        }
        // Nothing else may appear in the directory: an unmarked target is only
        // initializable while it holds nothing but this process's own lock, the
        // layout marker+tools of this build, or the runtime root this process just
        // admitted.
        let foreign =
            unmarked_directory_entries_with_runtime_root(self.lease.data_dir(), runtime_root)
                .map_err(|error| {
                    TicketValidationError::Infrastructure(AdmissionInfrastructureError::filesystem(
                        "inspect data directory before initialization",
                        self.lease.data_dir(),
                        &error,
                    ))
                })?;
        let final_observation =
            observe_authority(self.lease).map_err(observation_to_ticket_error)?;
        if !foreign.is_empty() || !final_observation.has_no_authority_artifacts() {
            let block = if final_observation.has_no_authority_artifacts() {
                AuthorityBlock::NonemptyUnmarkedDirectory {
                    target: self.lease.data_dir().to_path_buf(),
                    entries: report_entries(&foreign),
                }
            } else {
                AuthorityBlock::IdentityChanged {
                    target: self.lease.data_dir().to_path_buf(),
                    stage: BusyStage::Revalidation,
                }
            };
            return Err(TicketValidationError::Blocked(Box::new(block)));
        }
        Ok(NewAuthorityOpen {
            lease: self.lease,
            path: self.lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME),
        })
    }
}

impl NewAuthorityOpen<'_> {
    pub(crate) fn revalidate_absence(&self) -> Result<(), TicketValidationError> {
        revalidate_lease(self.lease)?;
        let current = observe_authority(self.lease).map_err(observation_to_ticket_error)?;
        if current.has_no_authority_artifacts() {
            Ok(())
        } else {
            Err(TicketValidationError::Blocked(Box::new(
                AuthorityBlock::IdentityChanged {
                    target: self.lease.data_dir().to_path_buf(),
                    stage: BusyStage::Revalidation,
                },
            )))
        }
    }
}

pub struct DatabaseAdmission;

impl DatabaseAdmission {
    pub fn assess<'lease>(
        lease: &'lease CoreDataDirLease,
    ) -> Result<AdmissionAssessment<'lease>, AdmissionInfrastructureError> {
        Self::assess_with_recovery(lease, true)
    }

    fn assess_with_recovery<'lease>(
        lease: &'lease CoreDataDirLease,
        allow_macos_provenance_refresh: bool,
    ) -> Result<AdmissionAssessment<'lease>, AdmissionInfrastructureError> {
        if !lease.revalidate_identity().map_err(|error| {
            AdmissionInfrastructureError::filesystem(
                "revalidate data-directory identity",
                lease.data_dir(),
                &error,
            )
        })? {
            return Ok(AdmissionAssessment::Blocked(Box::new(
                AuthorityBlock::DataDirectoryIdentityChanged,
            )));
        }
        let observed = match observe_authority(lease) {
            Ok(observed) => observed,
            Err(ObservationFailure::Blocked(block)) => {
                return Ok(AdmissionAssessment::Blocked(Box::new(block)));
            }
            Err(ObservationFailure::Infrastructure(error)) => return Err(error),
        };

        if observed.main.is_none() {
            let incomplete = observed.authoritative_sidecars();
            if !incomplete.is_empty() {
                return Ok(AdmissionAssessment::Blocked(Box::new(
                    AuthorityBlock::IncompleteAuthorityArtifacts {
                        artifacts: incomplete,
                    },
                )));
            }
            // No current LOOM authority: the directory must hold nothing but
            // this process's own lock, or this build's own standalone-root marker
            // plus the entries that layout creates before the authority exists.
            // Any other entry — a foreign database, a note, an unknown directory
            // — is never adopted, rewritten or deleted, so initialization is
            // refused instead of guessed.
            let mut entries = unmarked_directory_entries(lease.data_dir()).map_err(|error| {
                AdmissionInfrastructureError::filesystem(
                    "inspect data directory for unmarked entries",
                    lease.data_dir(),
                    &error,
                )
            })?;
            if observed.shm.is_some() {
                let shm_name = format!("{AUTHORITY_MAIN_FILE_NAME}-shm");
                entries.retain(|entry| entry != &shm_name);
            }
            if !entries.is_empty() {
                return Ok(AdmissionAssessment::Blocked(Box::new(
                    AuthorityBlock::NonemptyUnmarkedDirectory {
                        target: lease.data_dir().to_path_buf(),
                        entries: report_entries(&entries),
                    },
                )));
            }
            return Ok(AdmissionAssessment::Initializable(Box::new(
                NewAuthorityTicket { lease, observed },
            )));
        }

        let artifacts = observed;
        let classification = match probe_contract(&artifacts, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            Ok(probe) => probe,
            Err(error) => {
                if error.recovery_kind().is_some() {
                    // Never run SQLite recovery before the data contract is
                    // known: recovery writes (rollback/WAL) would touch an old
                    // store. Refuse untouched and let the user restart the
                    // current writer or reinstall into a new directory.
                    return Ok(AdmissionAssessment::Blocked(Box::new(
                        AuthorityBlock::WalRecoveryRequired {
                            target: artifacts.main_path(),
                            message: "authority requires SQLite journal/WAL recovery before it can be classified; this build never recovers, migrates or rewrites historical data. Reopen with the current writer or move the old data directory aside and reinstall into a new, empty directory.".to_string(),
                        },
                    )));
                }
                return Ok(AdmissionAssessment::Blocked(Box::new(
                    error.into_block(&artifacts),
                )));
            }
        };
        let refreshed = match observe_authority(lease) {
            Ok(refreshed) => refreshed,
            Err(ObservationFailure::Blocked(block)) => {
                return Ok(AdmissionAssessment::Blocked(Box::new(block)));
            }
            Err(ObservationFailure::Infrastructure(error)) => return Err(error),
        };
        if !artifacts.matches_read_probe(&refreshed) {
            if allow_macos_provenance_refresh && artifacts.macos_provenance_only_change(&refreshed)
            {
                // macOS may attach its one-time provenance xattr while SQLite
                // probes an initially untagged database. Discard the stale
                // observation and issue a new ticket after a full re-admission.
                return Self::assess_with_recovery(lease, false);
            }
            return Ok(AdmissionAssessment::Blocked(Box::new(
                AuthorityBlock::IdentityChanged {
                    target: artifacts.main_path(),
                    stage: BusyStage::Revalidation,
                },
            )));
        }

        match classification {
            DatabaseContractClassification::Current(_) => Ok(
                AdmissionAssessment::AdmittedExisting(Box::new(ExistingAuthorityTicket {
                    lease,
                    artifacts: refreshed,
                })),
            ),
            // This build has no upgrade path: any store that is not the current
            // baseline is refused as-is, before any backup, rewrite or pragma.
            DatabaseContractClassification::Unknown(marker) => {
                Ok(AdmissionAssessment::Blocked(Box::new(
                    legacy_upgrade_unsupported_block(artifacts.main_path(), marker.as_ref()),
                )))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ArtifactIdentity {
    object: FilesystemObjectIdentity,
    byte_length: u64,
    state_key: String,
}

impl ArtifactIdentity {
    /// Admission revalidation compares every identity segment except the unix
    /// ctime. The bundled SQLite `fchown`s `-wal`/`-journal` on open and Linux
    /// refreshes their ctime under euid 0, so an untouched database would
    /// otherwise look replaced. Object (dev:inode), byte length and the content
    /// mtime must still match: a replacement, a rename onto the path or a content
    /// write is still refused. Windows state keys carry no ctime, so its
    /// comparison keeps exactly the strictness of `Self: PartialEq`.
    fn unchanged_by_admission(&self, other: &Self) -> bool {
        if self == other {
            return true;
        }
        #[cfg(unix)]
        {
            self.object == other.object
                && self.byte_length == other.byte_length
                && state_key_mtime_matches(&self.state_key, &other.state_key)
        }
        #[cfg(not(unix))]
        {
            false
        }
    }
}

/// Compares only the content mtime segments (`mtime:mtime_nsec`) of two unix
/// artifact state keys and rejects a malformed key. One parser serves both the
/// legacy-rename exemption and admission revalidation.
#[cfg(unix)]
fn state_key_mtime_matches(left: &str, right: &str) -> bool {
    let left = left.split(':').collect::<Vec<_>>();
    let right = right.split(':').collect::<Vec<_>>();
    left.len() == 4 && right.len() == 4 && left[..2] == right[..2]
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorityArtifactIdentityToken {
    object_key: String,
    byte_length: u64,
    state_key: String,
}

impl AuthorityArtifactIdentityToken {
    /// Only old manifest recovery may explain a rename's ctime change. Ordinary
    /// admission applies the same ctime-blind rule to freshly observed
    /// identities (`ArtifactIdentity::unchanged_by_admission`); the token itself
    /// still compares strictly, so a manifest written with a stale token is never
    /// accepted as an exact match. Object, size and content mtime must all match;
    /// a replacement or content write is refused.
    pub(crate) fn matches_legacy_rename(&self, before: &Self) -> bool {
        if self == before {
            return true;
        }
        #[cfg(unix)]
        {
            self.object_key == before.object_key
                && self.byte_length == before.byte_length
                && state_key_mtime_matches(&self.state_key, &before.state_key)
        }
        #[cfg(not(unix))]
        {
            false
        }
    }
}

#[derive(Debug, Clone)]
struct ObservedArtifact {
    kind: AuthorityArtifactKind,
    path: PathBuf,
    identity: ArtifactIdentity,
    #[cfg(target_os = "macos")]
    macos_provenance: Option<MacosProvenanceStamp>,
    #[cfg(target_os = "macos")]
    macos_file_security: (u32, u32, u32),
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy)]
struct MacosProvenanceStamp {
    present: bool,
}

impl ObservedArtifact {
    fn summary(&self) -> AuthorityArtifactSummary {
        AuthorityArtifactSummary {
            kind: self.kind,
            path: self.path.clone(),
            byte_length: self.identity.byte_length,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct AuthorityArtifactSet {
    main: Option<ObservedArtifact>,
    wal: Option<ObservedArtifact>,
    rollback_journal: Option<ObservedArtifact>,
    shm: Option<ObservedArtifact>,
}

impl AuthorityArtifactSet {
    fn has_no_authority_artifacts(&self) -> bool {
        self.main.is_none()
            && self.wal.is_none()
            && self.rollback_journal.is_none()
            && self.shm.is_none()
    }

    /// Admission's own identity fence. A ctime-only difference is not evidence of
    /// a replacement: see `ArtifactIdentity::unchanged_by_admission`. Sidecar
    /// presence must still match exactly.
    fn authority_unchanged(&self, other: &Self) -> bool {
        [
            (&self.main, &other.main),
            (&self.wal, &other.wal),
            (&self.rollback_journal, &other.rollback_journal),
        ]
        .into_iter()
        .all(|(before, after)| match (before, after) {
            (Some(before), Some(after)) => before.identity.unchanged_by_admission(&after.identity),
            _ => before.is_some() == after.is_some(),
        })
    }

    fn matches_read_probe(&self, other: &Self) -> bool {
        if self.authority_unchanged(other) {
            return true;
        }
        // Reading a clean WAL-mode database can materialize an empty WAL and
        // rebuildable SHM. Only this absent -> zero-byte transition is benign:
        // main/journal must be identical, and existing WAL changes still fail.
        // Tickets retain the refreshed WAL identity and are revalidated strictly.
        self.main.is_some()
            && self.main.as_ref().map(|artifact| &artifact.identity)
                == other.main.as_ref().map(|artifact| &artifact.identity)
            && self
                .rollback_journal
                .as_ref()
                .map(|artifact| &artifact.identity)
                == other
                    .rollback_journal
                    .as_ref()
                    .map(|artifact| &artifact.identity)
            && self.wal.is_none()
            && other
                .wal
                .as_ref()
                .is_some_and(|artifact| artifact.identity.byte_length == 0)
    }

    fn main_path(&self) -> PathBuf {
        self.main
            .as_ref()
            .expect("authority ticket always contains a main-file identity")
            .path
            .clone()
    }

    fn authoritative_sidecars(&self) -> Vec<AuthorityArtifactSummary> {
        [self.wal.as_ref(), self.rollback_journal.as_ref()]
            .into_iter()
            .flatten()
            .map(ObservedArtifact::summary)
            .collect()
    }

    #[cfg(target_os = "macos")]
    fn macos_provenance_only_change(&self, other: &Self) -> bool {
        let (Some(before), Some(after)) = (&self.main, &other.main) else {
            return false;
        };
        let same_mtime = |left: &str, right: &str| {
            let left = left.split(':').collect::<Vec<_>>();
            let right = right.split(':').collect::<Vec<_>>();
            left.len() == 4 && right.len() == 4 && left[..2] == right[..2]
        };
        let same_sidecar = |left: &Option<ObservedArtifact>, right: &Option<ObservedArtifact>| {
            left.as_ref().map(|artifact| &artifact.identity)
                == right.as_ref().map(|artifact| &artifact.identity)
        };
        let rebuildable_empty_wal = matches!(
            (&self.wal, &other.wal),
            (None, None)
                | (
                    None,
                    Some(ObservedArtifact {
                        identity: ArtifactIdentity { byte_length: 0, .. },
                        ..
                    })
                )
                | (
                    Some(ObservedArtifact {
                        identity: ArtifactIdentity { byte_length: 0, .. },
                        ..
                    }),
                    None
                )
                | (
                    Some(ObservedArtifact {
                        identity: ArtifactIdentity { byte_length: 0, .. },
                        ..
                    }),
                    Some(ObservedArtifact {
                        identity: ArtifactIdentity { byte_length: 0, .. },
                        ..
                    })
                )
        );
        before.identity.object == after.identity.object
            && before.identity.byte_length == after.identity.byte_length
            && same_mtime(&before.identity.state_key, &after.identity.state_key)
            && before.macos_provenance.is_some_and(|stamp| !stamp.present)
            && after.macos_provenance.is_some_and(|stamp| stamp.present)
            && before.macos_file_security == after.macos_file_security
            && (same_sidecar(&self.wal, &other.wal) || rebuildable_empty_wal)
            && same_sidecar(&self.rollback_journal, &other.rollback_journal)
    }

    #[cfg(not(target_os = "macos"))]
    fn macos_provenance_only_change(&self, _other: &Self) -> bool {
        false
    }
}

enum ObservationFailure {
    Blocked(AuthorityBlock),
    Infrastructure(AdmissionInfrastructureError),
}

fn observation_to_ticket_error(error: ObservationFailure) -> TicketValidationError {
    match error {
        ObservationFailure::Blocked(block) => TicketValidationError::Blocked(Box::new(block)),
        ObservationFailure::Infrastructure(error) => TicketValidationError::Infrastructure(error),
    }
}

fn observe_authority(lease: &CoreDataDirLease) -> Result<AuthorityArtifactSet, ObservationFailure> {
    let main_name = AUTHORITY_MAIN_FILE_NAME;
    Ok(AuthorityArtifactSet {
        main: observe_artifact(
            lease.data_dir().join(main_name),
            AuthorityArtifactKind::Main,
        )?,
        wal: observe_artifact(
            lease.data_dir().join(format!("{main_name}-wal")),
            AuthorityArtifactKind::Wal,
        )?,
        rollback_journal: observe_artifact(
            lease.data_dir().join(format!("{main_name}-journal")),
            AuthorityArtifactKind::RollbackJournal,
        )?,
        shm: observe_artifact(
            lease.data_dir().join(format!("{main_name}-shm")),
            AuthorityArtifactKind::Shm,
        )?,
    })
}

fn observe_artifact(
    path: PathBuf,
    kind: AuthorityArtifactKind,
) -> Result<Option<ObservedArtifact>, ObservationFailure> {
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) if io_error_is_transient(&error) => {
            return Err(ObservationFailure::Infrastructure(
                AdmissionInfrastructureError::filesystem(
                    "inspect authority artifact",
                    &path,
                    &error,
                ),
            ));
        }
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            return Err(ObservationFailure::Blocked(
                AuthorityBlock::PermissionDenied {
                    path,
                    operation: "inspect authority artifact".to_string(),
                },
            ));
        }
        Err(error) => {
            return Err(ObservationFailure::Infrastructure(
                AdmissionInfrastructureError::filesystem(
                    "inspect authority artifact",
                    &path,
                    &error,
                ),
            ));
        }
    };
    let summary = AuthorityArtifactSummary {
        kind,
        path: path.clone(),
        byte_length: metadata.len(),
    };
    if metadata.file_type().is_symlink() {
        return Err(ObservationFailure::Blocked(
            AuthorityBlock::UnsupportedAuthorityArtifact {
                artifact: summary,
                reason: "symbolic links are not admitted for authority artifacts".to_string(),
            },
        ));
    }
    if !metadata.is_file() {
        return Err(ObservationFailure::Blocked(
            AuthorityBlock::UnsupportedAuthorityArtifact {
                artifact: summary,
                reason: "authority artifact is not a regular file".to_string(),
            },
        ));
    }
    let object = FilesystemObjectIdentity::observe(&path).map_err(|error| {
        ObservationFailure::Infrastructure(AdmissionInfrastructureError::filesystem(
            "observe authority artifact identity",
            &path,
            &error,
        ))
    })?;
    #[cfg(target_os = "macos")]
    let macos_provenance = if kind == AuthorityArtifactKind::Main {
        macos_provenance_present(&path)
            .ok()
            .map(|present| MacosProvenanceStamp { present })
    } else {
        None
    };
    Ok(Some(ObservedArtifact {
        kind,
        path,
        identity: ArtifactIdentity {
            object,
            byte_length: metadata.len(),
            state_key: artifact_state_key(&metadata),
        },
        #[cfg(target_os = "macos")]
        macos_provenance,
        #[cfg(target_os = "macos")]
        macos_file_security: {
            use std::os::unix::fs::MetadataExt;
            (metadata.mode(), metadata.uid(), metadata.gid())
        },
    }))
}

#[cfg(target_os = "macos")]
fn macos_provenance_present(path: &Path) -> io::Result<bool> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL"))?;
    // A size-only query never reads or changes the attribute's value.
    let result = unsafe {
        libc::getxattr(
            path.as_ptr(),
            c"com.apple.provenance".as_ptr(),
            std::ptr::null_mut(),
            0,
            0,
            0,
        )
    };
    if result >= 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ENOATTR) {
        Ok(false)
    } else {
        Err(error)
    }
}

#[cfg(unix)]
fn artifact_state_key(metadata: &std::fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;

    format!(
        "{}:{}:{}:{}",
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec()
    )
}

#[cfg(windows)]
fn artifact_state_key(metadata: &std::fs::Metadata) -> String {
    use std::os::windows::fs::MetadataExt;

    format!("{}:{}", metadata.last_write_time(), metadata.file_size())
}

#[cfg(not(any(unix, windows)))]
fn artifact_state_key(metadata: &std::fs::Metadata) -> String {
    metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| format!("{}:{}", duration.as_secs(), duration.subsec_nanos()))
        .unwrap_or_else(|| "modified-time-unavailable".to_string())
}

pub(crate) fn observe_authority_identity_token(
    path: &Path,
) -> io::Result<AuthorityArtifactIdentityToken> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "authority identity target is not a regular file: {}",
                path.display()
            ),
        ));
    }
    Ok(AuthorityArtifactIdentityToken {
        object_key: FilesystemObjectIdentity::observe(path)?
            .platform_key()
            .to_string(),
        byte_length: metadata.len(),
        state_key: artifact_state_key(&metadata),
    })
}

#[derive(Debug, Clone, Copy)]
enum SqliteJournalRecovery {
    Rollback,
    Wal,
}

struct ContractProbeFailure {
    stage: BusyStage,
    error: rusqlite::Error,
    filesystem_error: Option<io::Error>,
}

impl ContractProbeFailure {
    fn recovery_kind(&self) -> Option<SqliteJournalRecovery> {
        match &self.error {
            rusqlite::Error::SqliteFailure(sqlite, _) => match sqlite.extended_code {
                rusqlite::ffi::SQLITE_READONLY_ROLLBACK => Some(SqliteJournalRecovery::Rollback),
                rusqlite::ffi::SQLITE_READONLY_RECOVERY => Some(SqliteJournalRecovery::Wal),
                _ => None,
            },
            _ => None,
        }
    }

    fn into_block(self, artifacts: &AuthorityArtifactSet) -> AuthorityBlock {
        if let Some(error) = self.filesystem_error {
            return if io_error_is_transient(&error) {
                AuthorityBlock::Busy { stage: self.stage }
            } else {
                AuthorityBlock::PermissionDenied {
                    path: artifacts.main_path(),
                    operation: format!("read authority into a private admission probe: {error}"),
                }
            };
        }
        sqlite_block(
            &artifacts.main_path(),
            self.stage,
            artifacts.wal.is_some(),
            self.error,
        )
    }
}

fn probe_contract(
    artifacts: &AuthorityArtifactSet,
    _access: OpenFlags,
) -> Result<DatabaseContractClassification, ContractProbeFailure> {
    let target = artifacts.main_path();
    // SQLite READ_ONLY alone is not zero-write: it can rebuild the source SHM.
    // Inspect a private main+WAL copy, then revalidate the original identities in
    // assess(). Neither legacy refusal nor recovery ever SQLite-opens the source.
    crate::db::inspect_authority_copy(&target, |connection| {
        connection.execute_batch("PRAGMA query_only = ON;")?;
        let transaction = connection.unchecked_transaction()?;
        let classification = classify_database_contract(&transaction)?;
        transaction.commit()?;
        Ok(classification)
    })
    .map_err(|error| {
        let (error, filesystem_error) = match error.downcast::<rusqlite::Error>() {
            Ok(error) => (error, None),
            Err(error) => match error.downcast::<io::Error>() {
                Ok(error) => (rusqlite::Error::InvalidQuery, Some(error)),
                Err(error) => (
                    rusqlite::Error::InvalidQuery,
                    Some(io::Error::other(error.to_string())),
                ),
            },
        };
        ContractProbeFailure {
            stage: BusyStage::ContractQuery,
            error,
            filesystem_error,
        }
    })
}

pub(crate) fn sqlite_error_is_transient(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(sqlite, _)
        if matches!(sqlite.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
            || sqlite.extended_code == rusqlite::ffi::SQLITE_IOERR_BLOCKED)
}

pub(crate) fn io_error_is_transient(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted)
        // Windows sharing / lock violations, not a general access-denied retry.
        || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)))
}

fn sqlite_block(
    target: &Path,
    stage: BusyStage,
    wal_present: bool,
    error: rusqlite::Error,
) -> AuthorityBlock {
    let (code, extended_code) = match &error {
        rusqlite::Error::SqliteFailure(sqlite, _) => {
            (Some(sqlite.code), Some(sqlite.extended_code))
        }
        _ => (None, None),
    };
    if sqlite_error_is_transient(&error) {
        return AuthorityBlock::Busy { stage };
    }
    if matches!(
        code,
        Some(ErrorCode::PermissionDenied | ErrorCode::ReadOnly)
    ) {
        return AuthorityBlock::PermissionDenied {
            path: target.to_path_buf(),
            operation: format!("SQLite authority probe at {stage:?}"),
        };
    }
    if wal_present
        && matches!(
            code,
            Some(ErrorCode::CannotOpen | ErrorCode::SystemIoFailure)
        )
    {
        return AuthorityBlock::WalRecoveryRequired {
            target: target.to_path_buf(),
            message: error.to_string(),
        };
    }
    AuthorityBlock::CorruptOrUnreadable {
        target: target.to_path_buf(),
        sqlite_code: extended_code,
        message: error.to_string(),
    }
}

/// Legacy/old/future/corrupt authority refusal: one machine block for every
/// store this zero-migration build refuses to touch.
fn legacy_upgrade_unsupported_block(
    target: PathBuf,
    marker: Option<&DatabaseContractMarker>,
) -> AuthorityBlock {
    let observed = marker.map_or_else(
        || "without a readable current data-contract marker".to_string(),
        |marker| {
            format!(
                "with data contract {}, projection schema {} and classifier {}",
                marker.contract_version,
                marker.projection_schema_version,
                marker.classifier_version
            )
        },
    );
    AuthorityBlock::LegacyUpgradeUnsupported {
        message: format!(
            "authority database is not a current baseline {observed}; historical data is never migrated, rewritten or backed up. Move the old data directory aside and reinstall into a new, empty directory."
        ),
        target,
    }
}

fn revalidate_lease(lease: &CoreDataDirLease) -> Result<(), TicketValidationError> {
    match lease.revalidate_identity() {
        Ok(true) => Ok(()),
        Ok(false) => Err(TicketValidationError::Blocked(Box::new(
            AuthorityBlock::DataDirectoryIdentityChanged,
        ))),
        Err(error) => Err(TicketValidationError::Infrastructure(
            AdmissionInfrastructureError::filesystem(
                "revalidate data-directory identity",
                lease.data_dir(),
                &error,
            ),
        )),
    }
}

fn revalidate_authority_artifacts(
    lease: &CoreDataDirLease,
    expected: &AuthorityArtifactSet,
    stage: BusyStage,
) -> Result<(), TicketValidationError> {
    let actual = observe_authority(lease).map_err(observation_to_ticket_error)?;
    if expected.authority_unchanged(&actual) {
        Ok(())
    } else {
        Err(TicketValidationError::Blocked(Box::new(
            AuthorityBlock::IdentityChanged {
                target: expected.main_path(),
                stage,
            },
        )))
    }
}

fn revalidate_optional_shm(
    expected: &Option<ObservedArtifact>,
    actual: &Option<ObservedArtifact>,
) -> Result<(), TicketValidationError> {
    if expected.as_ref().map(|artifact| &artifact.identity)
        == actual.as_ref().map(|artifact| &artifact.identity)
    {
        Ok(())
    } else {
        let target = expected
            .as_ref()
            .or(actual.as_ref())
            .map(|artifact| artifact.path.clone())
            .unwrap_or_default();
        Err(TicketValidationError::Blocked(Box::new(
            AuthorityBlock::IdentityChanged {
                target,
                stage: BusyStage::Revalidation,
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_data_dir_lock::CoreDataDirLease;
    use std::{
        process::{Child, Command, Stdio},
        time::Duration,
    };

    #[test]
    fn legacy_rename_explains_only_ctime_not_replacement_or_content_changes() {
        let before = AuthorityArtifactIdentityToken {
            object_key: "device:inode".to_string(),
            byte_length: 4096,
            state_key: "10:123:11:456".to_string(),
        };
        assert!(before.matches_legacy_rename(&before));
        let mut renamed = before.clone();
        renamed.state_key = "10:123:12:789".to_string();
        assert_eq!(renamed.matches_legacy_rename(&before), cfg!(unix));
        assert_ne!(renamed, before, "ordinary admission remains strict");
        for changed in ["object", "length", "mtime", "malformed"] {
            let mut after = renamed.clone();
            match changed {
                "object" => after.object_key.push_str("-replaced"),
                "length" => after.byte_length += 1,
                "mtime" => after.state_key = "10:124:12:789".to_string(),
                "malformed" => after.state_key = "10:123:12".to_string(),
                _ => unreachable!(),
            }
            assert!(!after.matches_legacy_rename(&before), "{changed}");
        }
    }

    #[test]
    fn admission_revalidation_ignores_only_a_ctime_change_on_unix() {
        #[cfg(unix)]
        fn replace_segment(state_key: &str, index: usize, value: &str) -> String {
            let mut segments = state_key
                .split(':')
                .map(|segment| segment.to_string())
                .collect::<Vec<_>>();
            assert_eq!(segments.len(), 4, "unix state keys are mtime then ctime");
            segments[index] = value.to_string();
            segments.join(":")
        }

        let directory = TestDirectory::new("ctime-only-revalidation");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let main = directory.0.join("loom.sqlite");
        let wal = directory.0.join("loom.sqlite-wal");
        std::fs::write(&main, b"authority bytes").unwrap();
        std::fs::write(&wal, b"frames").unwrap();
        let before = observe_authority(&lease).ok().unwrap();
        assert!(
            before.wal.is_some(),
            "the authority sidecar must be observed"
        );

        // The refresh the bundled SQLite causes under euid 0: ctime moves on the
        // authority artifacts while object, byte length and content mtime stay.
        #[cfg(unix)]
        let refreshed = {
            let mut refreshed = before.clone();
            for artifact in [&mut refreshed.main, &mut refreshed.wal] {
                let artifact = artifact.as_mut().unwrap();
                let state_key = replace_segment(&artifact.identity.state_key, 2, "-1");
                artifact.identity.state_key = replace_segment(&state_key, 3, "123456789");
            }
            refreshed
        };
        #[cfg(not(unix))]
        let refreshed = {
            // Windows identities carry no ctime: any state difference is a real one.
            let mut refreshed = before.clone();
            refreshed
                .main
                .as_mut()
                .unwrap()
                .identity
                .state_key
                .push_str(":changed");
            refreshed
        };

        // The observation keeps the ctime in its identity: only the admission
        // comparison below is ctime-blind.
        assert!(
            before.main.as_ref().unwrap().identity != refreshed.main.as_ref().unwrap().identity,
            "the observation itself stays ctime-strict"
        );
        assert_eq!(
            before.authority_unchanged(&refreshed),
            cfg!(unix),
            "only the unix ctime is exempt from admission revalidation"
        );

        let mut replaced = refreshed.clone();
        replaced.main.as_mut().unwrap().identity.object = {
            let other = directory.0.join("other-authority-object.sqlite");
            std::fs::write(&other, b"authority bytes").unwrap();
            FilesystemObjectIdentity::observe(&other).unwrap()
        };
        assert!(!before.authority_unchanged(&replaced), "object replacement");

        let mut resized = refreshed.clone();
        resized.main.as_mut().unwrap().identity.byte_length += 1;
        assert!(!before.authority_unchanged(&resized), "byte length");

        let mut missing_sidecar = before.clone();
        missing_sidecar.wal = None;
        assert!(
            !before.authority_unchanged(&missing_sidecar),
            "sidecar presence"
        );

        #[cfg(unix)]
        {
            let mut rewritten = before.clone();
            let state_key = replace_segment(
                &rewritten.main.as_ref().unwrap().identity.state_key,
                0,
                "-1",
            );
            rewritten.main.as_mut().unwrap().identity.state_key = state_key;
            assert!(!before.authority_unchanged(&rewritten), "content mtime");

            let mut malformed = before.clone();
            malformed.main.as_mut().unwrap().identity.state_key = "1:2:3".to_string();
            assert!(
                !before.authority_unchanged(&malformed),
                "malformed state key"
            );
        }
    }

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(label: &str) -> Self {
            Self(std::env::temp_dir().join(format!(
                "loom-database-admission-{label}-{}",
                uuid::Uuid::new_v4()
            )))
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct CrashWriter(Child);

    impl Drop for CrashWriter {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    // This process seam owns SQLite crash recovery, not authority adoption:
    // dropping a Connection would roll back cleanly and could never expose this regression.
    #[test]
    fn unclassified_crashed_writer_is_refused_without_recovery_writes() {
        for (mode, main_name) in [
            ("DELETE", AUTHORITY_MAIN_FILE_NAME),
            ("WAL", AUTHORITY_MAIN_FILE_NAME),
            ("DELETE", "foreign.sqlite"),
        ] {
            let directory = TestDirectory::new("crashed-writer");
            crate::platform::private_storage::prepare_private_directory(&directory.0).unwrap();
            let database = crate::test_support::fresh_schema_database_fast_at(&directory.0);
            database.connection().execute_batch(
                "CREATE TABLE admission_recovery_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL);",
            ).unwrap();
            for id in 0..8 {
                database.connection().execute(
                    "INSERT INTO admission_recovery_probe VALUES (?1, 'committed-' || hex(zeroblob(4096)))",
                    [id],
                ).unwrap();
            }
            drop(database);
            let path = directory.0.join(main_name);
            if main_name != AUTHORITY_MAIN_FILE_NAME {
                std::fs::rename(directory.0.join(AUTHORITY_MAIN_FILE_NAME), &path).unwrap();
            }
            let marker = directory.0.join("writer-active.test-marker");
            let mut child = CrashWriter(
                Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "database_admission::tests::sqlite_crash_writer_helper",
                        "--nocapture",
                    ])
                    .env("LOOM_SQLITE_CRASH_TEST_DATA_DIR", &directory.0)
                    .env("LOOM_SQLITE_CRASH_TEST_MAIN", main_name)
                    .env("LOOM_SQLITE_CRASH_TEST_JOURNAL_MODE", mode)
                    .stdout(Stdio::null())
                    .stderr(Stdio::inherit())
                    .spawn()
                    .unwrap(),
            );
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while !marker.exists() {
                assert!(
                    child.0.try_wait().unwrap().is_none(),
                    "writer exited before its transaction was interrupted"
                );
                assert!(
                    std::time::Instant::now() < deadline,
                    "writer did not reach its active transaction"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            child.0.kill().unwrap();
            assert!(!child.0.wait().unwrap().success());
            drop(child);
            // The marker is this fixture's own bookkeeping, never authority data.
            std::fs::remove_file(&marker).unwrap();

            if mode == "DELETE" {
                let read_only =
                    Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
                let error = classify_database_contract(&read_only).unwrap_err();
                assert!(matches!(error, rusqlite::Error::SqliteFailure(sqlite, _)
                    if sqlite.extended_code == rusqlite::ffi::SQLITE_READONLY_ROLLBACK));
            }
            use sha2::{Digest, Sha256};
            let before = Sha256::digest(std::fs::read(&path).unwrap());
            let journal = PathBuf::from(format!("{}-journal", path.display()));
            let journal_before = std::fs::read(&journal).ok();
            let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
            assert!(matches!(
                DatabaseAdmission::assess(&lease).unwrap(),
                AdmissionAssessment::Blocked(_)
            ));
            assert_eq!(before, Sha256::digest(std::fs::read(&path).unwrap()));
            assert_eq!(
                journal_before,
                std::fs::read(&journal).ok(),
                "admission must never recover an unclassified store"
            );
            if main_name != AUTHORITY_MAIN_FILE_NAME {
                assert!(
                    !directory.0.join(AUTHORITY_MAIN_FILE_NAME).exists(),
                    "a refused foreign authority must never gain a LOOM authority"
                );
            }
        }
    }

    #[test]
    fn sqlite_crash_writer_helper() {
        let Some(directory) = std::env::var_os("LOOM_SQLITE_CRASH_TEST_DATA_DIR") else {
            return;
        };
        let directory = PathBuf::from(directory);
        // Only the parent exercises Core admission. This child owns a live SQLite
        // write transaction; opening Core here makes its handshake depend on
        // unrelated startup work when the full test suite runs concurrently.
        let main_name = std::env::var("LOOM_SQLITE_CRASH_TEST_MAIN").unwrap();
        let path = directory.join(main_name);
        let database = Connection::open(path).unwrap();
        let mode = std::env::var("LOOM_SQLITE_CRASH_TEST_JOURNAL_MODE").unwrap();
        assert!(matches!(mode.as_str(), "DELETE" | "WAL"));
        database
            .execute_batch(&format!(
            "PRAGMA journal_mode = {mode}; PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 0;
             PRAGMA cache_size = 5; PRAGMA cache_spill = ON;
             BEGIN IMMEDIATE;
             UPDATE admission_recovery_probe SET value = 'uncommitted-' || hex(zeroblob(4096));"
        ))
            .unwrap();
        std::fs::write(directory.join("writer-active.test-marker"), b"active").unwrap();
        loop {
            std::thread::park();
        }
    }

    #[test]
    fn confirmed_absence_is_initializable_without_creating_a_database() {
        let directory = TestDirectory::new("absent");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();

        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Initializable(_)
        ));
        assert!(!directory.0.join(AUTHORITY_MAIN_FILE_NAME).exists());
    }

    #[test]
    fn an_unmarked_directory_with_unrelated_entries_is_never_initializable() {
        for entry in ["notes.txt", "notes", "foreign.sqlite", "config"] {
            let directory = TestDirectory::new("unmarked-entry");
            let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
            if entry.contains('.') {
                std::fs::write(directory.0.join(entry), b"foreign").unwrap();
            } else {
                std::fs::create_dir_all(directory.0.join(entry)).unwrap();
            }

            assert!(
                matches!(
                    DatabaseAdmission::assess(&lease).unwrap(),
                    AdmissionAssessment::Blocked(block)
                        if matches!(*block, AuthorityBlock::NonemptyUnmarkedDirectory { .. })
                ),
                "{entry} must block initialization without a current LOOM authority"
            );
            assert!(!directory.0.join(AUTHORITY_MAIN_FILE_NAME).exists());
            assert!(
                directory.0.join(entry).exists(),
                "refusal never deletes {entry}"
            );
        }
    }

    #[test]
    fn only_this_process_lock_may_precede_a_fresh_authority() {
        let directory = TestDirectory::new("lock-only");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        assert!(directory.0.join(CORE_DATA_DIR_LOCK_FILE).exists());
        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Initializable(_)
        ));
    }

    #[test]
    fn a_symlinked_authority_artifact_is_refused() {
        let directory = TestDirectory::new("symlinked-authority");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let outside = directory.0.join("outside.sqlite");
        std::fs::write(&outside, b"foreign bytes").unwrap();
        #[cfg(unix)]
        let linked = {
            std::os::unix::fs::symlink(&outside, directory.0.join(AUTHORITY_MAIN_FILE_NAME))
                .unwrap();
            true
        };
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(
            &outside,
            directory.0.join(AUTHORITY_MAIN_FILE_NAME),
        )
        .is_ok();
        if !linked {
            // Some Windows hosts cannot create a link without extra privileges.
            return;
        }

        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Blocked(block)
                if matches!(*block, AuthorityBlock::UnsupportedAuthorityArtifact { .. })
        ));
        assert_eq!(std::fs::read(&outside).unwrap(), b"foreign bytes");
    }

    #[test]
    fn orphan_wal_blocks_initialization() {
        let directory = TestDirectory::new("orphan-wal");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        std::fs::write(directory.0.join("loom.sqlite-wal"), b"retained authority").unwrap();

        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Blocked(block)
                if matches!(*block, AuthorityBlock::IncompleteAuthorityArtifacts { .. })
        ));
        assert!(!directory.0.join("loom.sqlite").exists());
    }

    #[test]
    fn orphan_shm_is_a_ticketed_initialization_cleanup() {
        let directory = TestDirectory::new("orphan-shm");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let shm = directory.0.join("loom.sqlite-shm");
        std::fs::write(&shm, b"ephemeral").unwrap();

        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("orphan SHM alone must remain initializable");
        };
        let open = ticket.into_initialization().unwrap();
        assert_eq!(open.path, lease.data_dir().join("loom.sqlite"));
        assert!(!shm.exists());
        assert!(!open.path.exists());
    }

    #[test]
    fn a_foreign_authority_never_causes_a_loom_authority_to_be_created() {
        let directory = TestDirectory::new("foreign-exact-target");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        Connection::open(directory.0.join("foreign.sqlite")).unwrap();

        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Blocked(block)
                if matches!(*block, AuthorityBlock::NonemptyUnmarkedDirectory { .. })
        ));
        assert!(!directory.0.join(AUTHORITY_MAIN_FILE_NAME).exists());
    }

    #[test]
    fn changing_an_orphan_shm_invalidates_the_ticket_instead_of_deleting_it() {
        let directory = TestDirectory::new("shm-race");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let shm = directory.0.join("loom.sqlite-shm");
        std::fs::write(&shm, b"first").unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("orphan SHM alone must remain initializable");
        };
        std::fs::write(&shm, b"changed identity state").unwrap();

        assert!(matches!(
            ticket.into_initialization(),
            Err(TicketValidationError::Blocked(block))
                if matches!(*block, AuthorityBlock::IdentityChanged { .. })
        ));
        assert!(shm.exists());
    }

    #[test]
    fn read_probe_tolerates_only_a_new_empty_wal_not_authority_changes() {
        let directory = TestDirectory::new("read-probe-side-effects");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let main = directory.0.join("loom.sqlite");
        let wal = directory.0.join("loom.sqlite-wal");
        std::fs::write(&main, b"unchanged authority").unwrap();
        let before = observe_authority(&lease).ok().unwrap();
        std::fs::write(&wal, b"").unwrap();
        let empty_wal = observe_authority(&lease).ok().unwrap();
        assert!(before.matches_read_probe(&empty_wal));
        assert!(!before.authority_unchanged(&empty_wal));

        // A post-probe ticket must fence even this newly observed empty WAL.
        let ticket = ExistingAuthorityTicket {
            lease: &lease,
            artifacts: empty_wal.clone(),
        };
        std::fs::write(&wal, b"concurrent frames").unwrap();
        let nonempty_wal = observe_authority(&lease).ok().unwrap();
        assert!(!before.matches_read_probe(&nonempty_wal));
        assert!(!empty_wal.matches_read_probe(&nonempty_wal));
        assert!(matches!(
            ticket.into_open(),
            Err(TicketValidationError::Blocked(block))
                if matches!(*block, AuthorityBlock::IdentityChanged { .. })
        ));

        for kind in [
            AuthorityArtifactKind::Main,
            AuthorityArtifactKind::RollbackJournal,
        ] {
            let mut changed = empty_wal.clone();
            match kind {
                AuthorityArtifactKind::Main => {
                    changed.main.as_mut().unwrap().identity.byte_length += 1;
                }
                AuthorityArtifactKind::RollbackJournal => {
                    changed.rollback_journal = changed.wal.clone();
                }
                _ => unreachable!(),
            }
            assert!(!before.matches_read_probe(&changed), "changed {kind:?}");
        }

        #[cfg(target_os = "macos")]
        {
            use std::{ffi::CString, os::unix::ffi::OsStrExt};

            // Some macOS hosts tag newly created temporary files automatically.
            // Keep the untagged observation explicit so this test still owns the
            // false-to-true provenance transition on both kinds of host.
            let mut untagged_wal = nonempty_wal.clone();
            untagged_wal
                .main
                .as_mut()
                .unwrap()
                .macos_provenance
                .as_mut()
                .unwrap()
                .present = false;
            let path = CString::new(main.as_os_str().as_bytes()).unwrap();
            let value = [1_u8, 2_u8];
            assert_eq!(
                unsafe {
                    libc::setxattr(
                        path.as_ptr(),
                        c"com.apple.provenance".as_ptr(),
                        value.as_ptr().cast(),
                        value.len(),
                        0,
                        0,
                    )
                },
                0
            );
            let tagged = observe_authority(&lease).ok().unwrap();
            assert!(untagged_wal.authority_unchanged(&tagged));
            // Admission tolerates the ctime that attaching the xattr bumps, so the
            // provenance refresh must be selected by the xattr transition itself,
            // not by the identity comparison.
            assert!(untagged_wal.macos_provenance_only_change(&tagged));
            std::fs::write(&main, b"changed authority").unwrap();
            let changed = observe_authority(&lease).ok().unwrap();
            assert!(!untagged_wal.macos_provenance_only_change(&changed));
        }
    }

    #[test]
    fn new_authority_open_refuses_a_canonical_target_that_appears_before_publish() {
        let directory = TestDirectory::new("initialize-publish-race");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("empty data directory must be initializable");
        };
        let open = ticket.into_initialization().unwrap();
        std::fs::write(&open.path, b"concurrent authority").unwrap();

        assert!(matches!(
            open.revalidate_absence(),
            Err(TicketValidationError::Blocked(block))
                if matches!(*block, AuthorityBlock::IdentityChanged { .. })
        ));
        assert_eq!(std::fs::read(&open.path).unwrap(), b"concurrent authority");
    }

    #[test]
    fn confirmed_absence_initializes_and_reopens_a_current_authority() {
        let directory = TestDirectory::new("initialize-current");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("empty data directory must be initializable");
        };
        let initialized = crate::db::Database::initialize_new(*ticket).unwrap();
        crate::test_support::assert_production_database_configuration(&initialized);
        assert_eq!(initialized.path(), lease.data_dir().join("loom.sqlite"));
        assert!(matches!(
            classify_database_contract(initialized.connection()).unwrap(),
            DatabaseContractClassification::Current(_)
        ));
        drop(initialized);

        let ticket = match DatabaseAdmission::assess(&lease).unwrap() {
            AdmissionAssessment::AdmittedExisting(ticket) => ticket,
            other => panic!("new authority must reopen normally, got {other:?}"),
        };
        let reopened = crate::db::Database::open_admitted(*ticket).unwrap();
        crate::test_support::assert_production_database_configuration(&reopened);
        assert_eq!(reopened.path(), lease.data_dir().join("loom.sqlite"));
    }

    #[test]
    fn a_current_foreign_authority_is_refused_without_bytes_or_new_authority() {
        let directory = TestDirectory::new("current-foreign-exact");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("empty data directory must be initializable");
        };
        drop(crate::db::Database::initialize_new(*ticket).unwrap());
        std::fs::rename(
            lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME),
            lease.data_dir().join("foreign.sqlite"),
        )
        .unwrap();

        use sha2::{Digest, Sha256};
        let path = lease.data_dir().join("foreign.sqlite");
        let before = Sha256::digest(std::fs::read(&path).unwrap());
        assert!(matches!(DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Blocked(block) if matches!(*block, AuthorityBlock::NonemptyUnmarkedDirectory { .. })));
        assert_eq!(before, Sha256::digest(std::fs::read(&path).unwrap()));
        assert!(!lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME).exists());
    }

    // Real Desktop/Windows startup order: assess, then Runtime storage is
    // admitted (which creates data_dir/runtime-files), then the first authority
    // is created. Initialization must accept exactly that root.
    //
    // Windows only: `ThreadAttachmentViewStore::admit` accepts an in-data-dir
    // root on Windows only. Linux/macOS reject that overlap and use an external
    // root, which is covered by the all-platform Server-layout regression.
    #[cfg(windows)]
    #[test]
    fn runtime_root_admitted_after_assessment_is_allowed_at_initialization() {
        let directory = TestDirectory::new("runtime-root-first-run");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("empty data directory must be initializable");
        };
        let root = lease.data_dir().join("runtime-files");
        let store = crate::camp_attachment_view::ThreadAttachmentViewStore::admit(
            &root,
            lease.data_dir(),
            &[],
        )
        .unwrap();
        let root_identity = store.root_identity_digest().to_string();
        drop(store);

        let database = crate::db::Database::initialize_new_with_runtime_camp_files_root(
            *ticket,
            &root,
            &root_identity,
        )
        .unwrap();
        crate::test_support::assert_production_database_configuration(&database);
        assert_eq!(
            database.path(),
            lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME)
        );
        drop(database);

        let AdmissionAssessment::AdmittedExisting(ticket) =
            DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("the initialized authority must reopen");
        };
        let reopened = crate::db::Database::open_admitted_with_runtime_camp_files_root(
            *ticket,
            &root,
            &root_identity,
        )
        .unwrap();
        assert_eq!(
            reopened.path(),
            lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME)
        );
    }

    // A directory that merely looks like our runtime root is not our root: the
    // root marker written by the admitted store is the only proof.
    #[test]
    fn a_foreign_directory_named_like_the_runtime_root_is_refused() {
        let directory = TestDirectory::new("foreign-runtime-files");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("empty data directory must be initializable");
        };
        let root = lease.data_dir().join("runtime-files");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("foreign.bin"), b"foreign bytes").unwrap();

        assert!(matches!(
            ticket.into_initialization_with_runtime_root(Some(&root)),
            Err(TicketValidationError::Blocked(block))
                if matches!(*block, AuthorityBlock::NonemptyUnmarkedDirectory { .. })
        ));
        assert_eq!(
            std::fs::read(root.join("foreign.bin")).unwrap(),
            b"foreign bytes"
        );
        assert!(!lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME).exists());
    }

    // A crash between Runtime storage admission and the first authority write
    // leaves a root no ticket can prove. That is refused, and nothing is read,
    // repaired or deleted to make it pass.
    //
    // Windows only, for the same reason as the first-run case above.
    #[cfg(windows)]
    #[test]
    fn a_runtime_root_left_by_a_crash_is_refused_and_never_cleaned() {
        let directory = TestDirectory::new("runtime-root-crash");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        let root = lease.data_dir().join("runtime-files");
        let store = crate::camp_attachment_view::ThreadAttachmentViewStore::admit(
            &root,
            lease.data_dir(),
            &[],
        )
        .unwrap();
        drop(store);
        let marker = root.join(".runtime-camp-files-root.json");
        let marker_before = std::fs::read(&marker).unwrap();
        let entries_before = std::fs::read_dir(&root).unwrap().count();

        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Blocked(block)
                if matches!(*block, AuthorityBlock::NonemptyUnmarkedDirectory { .. })
        ));
        assert_eq!(std::fs::read(&marker).unwrap(), marker_before);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), entries_before);
        assert!(!lease.data_dir().join(AUTHORITY_MAIN_FILE_NAME).exists());
    }

    #[test]
    fn many_unknown_entries_still_refuse_although_the_report_is_bounded() {
        let directory = TestDirectory::new("many-unknown");
        let lease = CoreDataDirLease::acquire(&directory.0).unwrap();
        for index in 0..40 {
            std::fs::write(directory.0.join(format!("unknown-{index:02}.txt")), b"x").unwrap();
        }
        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Blocked(block)
                if matches!(&*block, AuthorityBlock::NonemptyUnmarkedDirectory { entries, .. }
                    if entries.len() == MAX_REPORTED_UNMARKED_ENTRIES)
        ));
    }
}
