//! Locations only: both entrypoints keep using the same stores and authority
//! admission. The standalone layout never falls back to Desktop's Home roots.
use crate::platform::private_storage::{
    create_private_new_file, open_private_append_file, open_private_read_file,
    prepare_private_directory,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

/// The only marker file that may stand in for a current LOOM authority in the
/// standalone Server layout. Its content carries the product identity, so a
/// directory produced by another product (or a different layout) never gets a
/// green light from the file name alone.
pub(crate) const SERVER_LAYOUT_MARKER_FILE: &str = "server-layout.json";
pub(crate) const SERVER_LAYOUT_MAX_BYTES: u64 = 4096;
const SERVER_LAYOUT_SCHEMA_VERSION: u32 = 2;
const SERVER_LAYOUT_KIND: &str = "standalone-root";
const SERVER_LAYOUT_PRODUCT: &str = "loom-server";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LayoutMarker {
    schema_version: u32,
    layout: String,
    product: String,
}

impl LayoutMarker {
    fn standalone_root() -> Self {
        Self {
            schema_version: SERVER_LAYOUT_SCHEMA_VERSION,
            layout: SERVER_LAYOUT_KIND.to_string(),
            product: SERVER_LAYOUT_PRODUCT.to_string(),
        }
    }

    fn is_current(&self) -> bool {
        self.schema_version == SERVER_LAYOUT_SCHEMA_VERSION
            && self.layout == SERVER_LAYOUT_KIND
            && self.product == SERVER_LAYOUT_PRODUCT
    }
}

/// Reads the standalone-root marker of this build.
///
/// `Ok(None)` means the directory carries no marker. Any other state is
/// returned as an error: a symlink, a non-regular file, an oversized file, a
/// group/other-readable marker or an unknown schema/product is never treated as
/// a LOOM data directory.
pub(crate) fn read_server_layout_marker(data_dir: &Path) -> Result<Option<LayoutMarker>> {
    let marker_path = data_dir.join(SERVER_LAYOUT_MARKER_FILE);
    let metadata = match std::fs::symlink_metadata(&marker_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "failed to inspect server layout marker {}",
                    marker_path.display()
                )
            });
        }
    };
    ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "Server layout marker is not a regular file; existing data was not opened"
    );
    ensure!(
        metadata.len() <= SERVER_LAYOUT_MAX_BYTES,
        "Server layout marker is too large"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            metadata.permissions().mode() & 0o077 == 0,
            "Server layout marker is readable by other users; existing data was not opened"
        );
    }
    let mut bytes = Vec::new();
    open_private_read_file(&marker_path)?
        .take(SERVER_LAYOUT_MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= SERVER_LAYOUT_MAX_BYTES,
        "Server layout marker is too large"
    );
    let marker: LayoutMarker = serde_json::from_slice(&bytes)
        .context("Server layout marker is invalid; existing data was not opened")?;
    ensure!(
        marker.is_current(),
        "Server data layout is not supported by this version"
    );
    Ok(Some(marker))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerPaths {
    pub data_dir: PathBuf,
    pub database: PathBuf,
    pub mcp_config_path: PathBuf,
    pub skill_library_root: PathBuf,
    pub runtime_camp_files_root: PathBuf,
    pub logs: PathBuf,
}

impl ServerPaths {
    pub fn prepare(data_dir: &Path) -> Result<Self> {
        let expected_paths = Self::from_data_dir(data_dir)?;
        crate::camp_attachment_view::reject_existing_symlink_components(data_dir)?;
        if let Ok(metadata) = std::fs::symlink_metadata(data_dir) {
            ensure!(
                metadata.is_dir() && !metadata.file_type().is_symlink(),
                "--data-dir must name a directory, not a file or symbolic link"
            );
        }
        // Before a current LOOM authority exists, only this build's own marker,
        // its pre-init entries, or a runtime root already admitted by this build
        // for this data directory may be present. Once `loom.sqlite` exists the
        // authority itself is the marker and database admission owns the checks.
        if !data_dir
            .join(crate::db::AUTHORITY_MAIN_FILE_NAME)
            .try_exists()?
        {
            let entries = crate::database_admission::unmarked_directory_entries_with_runtime_root(
                data_dir,
                Some(&expected_paths.runtime_camp_files_root),
            )
            .with_context(|| format!("failed to inspect data directory {}", data_dir.display()))?;
            ensure!(
                entries.is_empty(),
                "server_data_directory_not_empty: {}, which has no current LOOM server-layout marker, already contains {} entry/entries starting with {}. LOOM never adopts, migrates or deletes a foreign data directory; use a new, empty directory.",
                data_dir.display(),
                entries.len(),
                entries.first().map(String::as_str).unwrap_or_default()
            );
        }
        let root = prepare_private_directory(data_dir)?;
        let paths = Self::from_data_dir(&root)?;
        let marker_path = root.join(SERVER_LAYOUT_MARKER_FILE);
        if read_server_layout_marker(&root)?.is_none() {
            ensure!(
                !paths.database.try_exists()?,
                "server_legacy_layout: existing LOOM data has no standalone-root marker. Keep using its original loom-host run command and paths; this entrypoint does not move Desktop or legacy preview data. Back up the complete instance before reinstalling into a new data directory."
            );
            let mut marker = create_private_new_file(&marker_path)?;
            marker.write_all(&serde_json::to_vec(&LayoutMarker::standalone_root())?)?;
            marker.sync_all()?;
        }
        // Runtime storage is admitted by Core after the data lease and database
        // assessment. Do not pre-create its marker or weaken those checks here.
        for directory in [&paths.skill_library_root, &paths.logs] {
            crate::camp_attachment_view::reject_existing_symlink_components(directory)?;
            prepare_private_directory(directory)?;
        }
        Ok(paths)
    }

    pub fn management_token(&self, generate: impl FnOnce() -> Result<String>) -> Result<String> {
        let path = self.data_dir.join("server-token");
        if !path.try_exists()? {
            let token = generate()?;
            ensure!(
                token.len() == 64 && token.bytes().all(|value| value.is_ascii_hexdigit()),
                "Invalid generated management token"
            );
            let mut file = create_private_new_file(&path)?;
            file.write_all(token.as_bytes())?;
            file.sync_all()?;
        }
        let mut token = String::new();
        open_private_read_file(&path)?
            .take(65)
            .read_to_string(&mut token)?;
        ensure!(
            token.len() == 64 && token.bytes().all(|value| value.is_ascii_hexdigit()),
            "Stored Server token is invalid; it has not been replaced"
        );
        Ok(token)
    }

    pub fn open_log(&self) -> Result<File> {
        open_private_append_file(&self.logs.join("server.log"))
    }

    /// The Host passes the admitted canonical data directory. No directory is
    /// created here, so callers can inspect paths before opening any store.
    pub fn from_data_dir(data_dir: &Path) -> Result<Self> {
        ensure!(
            data_dir.is_absolute()
                && !data_dir
                    .components()
                    .any(|part| matches!(part, Component::CurDir | Component::ParentDir)),
            "Server data directory must be a normalized absolute directory"
        );
        Ok(Self {
            data_dir: data_dir.to_owned(),
            database: data_dir.join("loom.sqlite"),
            mcp_config_path: data_dir.join("mcp.json"),
            skill_library_root: data_dir.join("skills"),
            runtime_camp_files_root: server_runtime_root(data_dir)?,
            logs: data_dir.join("logs"),
        })
    }
}

pub fn server_runtime_root(canonical_data_dir: &Path) -> Result<PathBuf> {
    Ok(canonical_data_dir
        .join("instances")
        .join(crate::camp_attachment_view::instance_key(
            canonical_data_dir,
        )?)
        .join("runtime-files"))
}

/// The existing platform layout owns the instance identity. Output files are
/// ordinary siblings of legacy runtime storage, never an import destination.
pub fn camp_attachment_output_root(runtime_files_root: &Path, camp_id: &str) -> Result<PathBuf> {
    crate::camp_id::ThreadId::parse(camp_id)?;
    Ok(runtime_files_root
        .parent()
        .context("Runtime storage has no instance directory")?
        .join("attachments")
        .join(camp_id))
}

pub fn resolve_attachment_output_root(
    connection: &rusqlite::Connection,
    camp_id: &str,
) -> Result<String> {
    let runtime_root: String =
        connection.query_row("SELECT loom_runtime_camp_files_root()", [], |row| {
            row.get(0)
        })?;
    Ok(
        camp_attachment_output_root(Path::new(&runtime_root), camp_id)?
            .to_string_lossy()
            .into_owned(),
    )
}

#[derive(Debug, Clone)]
pub struct ThreadOutputDirectory {
    pub camp_id: String,
    pub output_root: PathBuf,
}

impl ThreadOutputDirectory {
    pub fn prepare(database: &crate::db::Database, camp_id: &str) -> Result<Self> {
        ensure!(
            database.connection().query_row(
                "SELECT EXISTS(SELECT 1 FROM camp WHERE id = ?1)",
                [camp_id],
                |row| row.get::<_, bool>(0),
            )?,
            "Camp no longer exists"
        );
        let output_root = camp_attachment_output_root(database.runtime_camp_files_root(), camp_id)?;
        crate::camp_attachment_view::reject_existing_symlink_components(&output_root)?;
        std::fs::create_dir_all(&output_root)?;
        Ok(Self {
            camp_id: camp_id.to_string(),
            output_root,
        })
    }
}

/// Only the Camp's computed output directory is owned. Source refs are never traversed.
pub fn remove_camp_attachment_output(runtime_files_root: &Path, camp_id: &str) -> Result<()> {
    let root = camp_attachment_output_root(runtime_files_root, camp_id)?;
    crate::camp_attachment_view::reject_existing_symlink_components(
        root.parent().context("Output root has no parent")?,
    )?;
    match std::fs::symlink_metadata(&root) {
        // remove_dir_all unlinks root symlinks without following them on both
        // Unix and Windows (where directory symlinks need directory removal).
        Ok(metadata) if metadata.is_dir() || metadata.file_type().is_symlink() => {
            std::fs::remove_dir_all(root)?
        }
        Ok(_) => std::fs::remove_file(root)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Owns location derivation, including changing the root as one unit. Process
    // admission/restart is covered by the Host lifecycle integration owner.
    #[test]
    fn server_owned_paths_follow_one_root_without_home_fallback() {
        for name in ["first-server", "second-server"] {
            let root = std::env::temp_dir().join(name);
            let paths = ServerPaths::from_data_dir(&root).unwrap();
            assert_eq!(paths.database, root.join("loom.sqlite"));
            assert_eq!(paths.mcp_config_path, root.join("mcp.json"));
            assert_eq!(paths.skill_library_root, root.join("skills"));
            assert_eq!(paths.logs, root.join("logs"));
            assert_eq!(
                paths.runtime_camp_files_root,
                root.join("instances")
                    .join(crate::camp_attachment_view::instance_key(&root).unwrap())
                    .join("runtime-files")
            );
        }
        assert!(ServerPaths::from_data_dir(Path::new("relative")).is_err());
        assert!(ServerPaths::from_data_dir(&std::env::temp_dir().join("../escape")).is_err());
    }

    // The older root-admission fixture is Unix-only. This owner preserves its
    // standalone cases and also exercises Windows native private-directory ACLs.
    #[test]
    fn standalone_runtime_root_preserves_native_admission_and_owner() {
        use crate::camp_attachment_view::ThreadAttachmentViewStore;
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-server-layout-{}", uuid::Uuid::new_v4()));
        let paths = ServerPaths::prepare(&requested).unwrap();
        let root = &paths.runtime_camp_files_root;
        let server = ThreadAttachmentViewStore::admit(
            root,
            &paths.data_dir,
            std::slice::from_ref(&paths.skill_library_root),
        )
        .unwrap();
        assert_eq!(server.root(), root);
        assert!(
            ThreadAttachmentViewStore::admit(root, &paths.data_dir, &[]).is_err(),
            "the standalone root still has one owner"
        );
        assert!(
            ThreadAttachmentViewStore::admit(
                &paths.data_dir.join("instances/wrong/runtime-files"),
                &paths.data_dir,
                &[],
            )
            .is_err()
        );
        drop(server);
        assert!(
            ThreadAttachmentViewStore::admit(
                root,
                &paths.data_dir,
                &[paths.data_dir.join("instances")],
            )
            .is_err(),
            "standalone layout does not waive managed-root overlap checks"
        );
        let token = paths.management_token(|| Ok("1".repeat(64))).unwrap();
        let reopened = ServerPaths::prepare(&requested).unwrap();
        assert_eq!(reopened.runtime_camp_files_root, *root);
        assert_eq!(
            reopened
                .management_token(|| panic!("do not replace a stored token"))
                .unwrap(),
            token
        );
        let mut first_log = paths.open_log().unwrap();
        let mut second_log = paths.open_log().unwrap();
        first_log.write_all(b"first\n").unwrap();
        second_log.write_all(b"second\n").unwrap();
        first_log.write_all(b"third\n").unwrap();
        first_log.sync_data().unwrap();
        drop((first_log, second_log));
        assert_eq!(
            std::fs::read(paths.logs.join("server.log")).unwrap(),
            b"first\nsecond\nthird\n"
        );
        let server = ThreadAttachmentViewStore::admit(root, &paths.data_dir, &[]).unwrap();
        drop(server);
        std::fs::remove_dir_all(requested).unwrap();
    }

    // A fresh Server first run: `prepare` writes the layout marker plus its two
    // directories, the Host stores the management token, and only then does Core
    // take the lease. Admission must still see an initializable directory.
    #[test]
    fn fresh_server_first_run_is_prepared_then_initializable() {
        use crate::core_data_dir_lock::CoreDataDirLease;
        use crate::database_admission::{AdmissionAssessment, DatabaseAdmission};

        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-first-run-{}", uuid::Uuid::new_v4()));
        let paths = ServerPaths::prepare(&requested).unwrap();
        assert!(paths.data_dir.join(SERVER_LAYOUT_MARKER_FILE).is_file());
        assert!(paths.skill_library_root.is_dir());
        assert!(paths.logs.is_dir());
        let token = paths.management_token(|| Ok("a".repeat(64))).unwrap();
        assert!(token.bytes().all(|byte| byte.is_ascii_hexdigit()));

        let lease = CoreDataDirLease::acquire(&paths.data_dir).unwrap();
        assert!(
            matches!(
                DatabaseAdmission::assess(&lease).unwrap(),
                AdmissionAssessment::Initializable(_)
            ),
            "this build's own marker plus its pre-init entries must stay initializable"
        );
        drop(lease);
        std::fs::remove_dir_all(requested).unwrap();
    }

    // A crash between `prepare` and Core's first write must not turn the same
    // directory into a refusal on the next launch.
    #[test]
    fn restart_after_prepare_but_before_initialize_stays_initializable() {
        use crate::core_data_dir_lock::CoreDataDirLease;
        use crate::database_admission::{AdmissionAssessment, DatabaseAdmission};

        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-first-run-restart-{}", uuid::Uuid::new_v4()));
        drop(ServerPaths::prepare(&requested).unwrap());
        // Second `prepare` is the real restart path and must be idempotent.
        let paths = ServerPaths::prepare(&requested).unwrap();
        let lease = CoreDataDirLease::acquire(&paths.data_dir).unwrap();
        assert!(matches!(
            DatabaseAdmission::assess(&lease).unwrap(),
            AdmissionAssessment::Initializable(_)
        ));
        drop(lease);
        std::fs::remove_dir_all(requested).unwrap();
    }

    #[test]
    fn unmarked_directory_with_foreign_entries_is_refused_before_any_write() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-foreign-dir-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&requested).unwrap();
        std::fs::write(requested.join("notes.txt"), b"foreign").unwrap();
        let entries_before = std::fs::read_dir(&requested).unwrap().count();

        let error = ServerPaths::prepare(&requested).unwrap_err();
        assert!(format!("{error:#}").contains("server_data_directory_not_empty"));
        assert_eq!(
            std::fs::read_dir(&requested).unwrap().count(),
            entries_before
        );
        assert!(!requested.join(SERVER_LAYOUT_MARKER_FILE).exists());
        std::fs::remove_dir_all(requested).unwrap();
    }

    // A marker written by another product, an older schema or with a tampered
    // product id never marks the directory.
    #[test]
    fn foreign_or_outdated_layout_marker_is_refused() {
        for marker in [
            r#"{"schema_version":1,"layout":"standalone-root","product":"loom-server"}"#,
            r#"{"schema_version":2,"layout":"standalone-root","product":"other-product"}"#,
            r#"{"schema_version":2,"layout":"desktop","product":"loom-server"}"#,
            r#"{"schema_version":2,"layout":"standalone-root"}"#,
            r#"{"schema_version":2,"layout":"standalone-root","product":"loom-server","extra":1}"#,
        ] {
            let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
            let requested = parent.join(format!("loom-marker-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&requested).unwrap();
            std::fs::write(requested.join(SERVER_LAYOUT_MARKER_FILE), marker).unwrap();
            assert!(
                read_server_layout_marker(&requested).is_err(),
                "marker must be refused: {marker}"
            );
            let error = ServerPaths::prepare(&requested).unwrap_err();
            assert!(
                format!("{error:#}").contains("server_data_directory_not_empty"),
                "a non-current marker must not authorize the directory: {marker}"
            );
            std::fs::remove_dir_all(requested).unwrap();
        }
    }

    #[test]
    fn symlinked_layout_marker_is_refused() {
        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-marker-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&requested).unwrap();
        let outside = parent.join(format!("loom-marker-outside-{}", uuid::Uuid::new_v4()));
        std::fs::write(
            &outside,
            serde_json::to_vec(&LayoutMarker::standalone_root()).unwrap(),
        )
        .unwrap();
        #[cfg(unix)]
        let linked =
            std::os::unix::fs::symlink(&outside, requested.join(SERVER_LAYOUT_MARKER_FILE)).is_ok();
        #[cfg(windows)]
        let linked =
            std::os::windows::fs::symlink_file(&outside, requested.join(SERVER_LAYOUT_MARKER_FILE))
                .is_ok();
        if !linked {
            std::fs::remove_dir_all(&requested).ok();
            std::fs::remove_file(&outside).ok();
            return;
        }
        assert!(read_server_layout_marker(&requested).is_err());
        assert!(ServerPaths::prepare(&requested).is_err());
        std::fs::remove_dir_all(&requested).ok();
        std::fs::remove_file(&outside).ok();
    }

    // Real Server startup order: prepare (marker + skills + logs) -> lease ->
    // assess -> Runtime storage is admitted (creating
    // instances/<instance_key>/runtime-files) -> the first authority is created
    // with exactly that root -> reopen.
    #[test]
    fn server_first_run_admits_runtime_root_then_initializes_and_reopens() {
        use crate::core_data_dir_lock::CoreDataDirLease;
        use crate::database_admission::{AdmissionAssessment, DatabaseAdmission};

        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-server-first-run-{}", uuid::Uuid::new_v4()));
        let paths = ServerPaths::prepare(&requested).unwrap();
        let lease = CoreDataDirLease::acquire(&paths.data_dir).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("a prepared Server directory must be initializable");
        };
        let root = paths.runtime_camp_files_root.clone();
        let store = crate::camp_attachment_view::ThreadAttachmentViewStore::admit(
            &root,
            &paths.data_dir,
            std::slice::from_ref(&paths.skill_library_root),
        )
        .unwrap();
        let identity = store.root_identity_digest().to_string();
        drop(store);

        let database = crate::db::Database::initialize_new_with_runtime_camp_files_root(
            *ticket, &root, &identity,
        )
        .unwrap();
        assert_eq!(database.path(), paths.data_dir.join("loom.sqlite"));
        drop(database);

        let AdmissionAssessment::AdmittedExisting(ticket) =
            DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("the initialized Server authority must reopen");
        };
        let reopened = crate::db::Database::open_admitted_with_runtime_camp_files_root(
            *ticket, &root, &identity,
        )
        .unwrap();
        assert_eq!(reopened.path(), paths.data_dir.join("loom.sqlite"));
        drop(reopened);
        drop(lease);
        std::fs::remove_dir_all(requested).ok();
    }

    // Only the exact instance chain may stand beside a fresh Server authority.
    #[test]
    fn server_runtime_root_chain_with_an_extra_instance_sibling_is_refused() {
        use crate::core_data_dir_lock::CoreDataDirLease;
        use crate::database_admission::{
            AdmissionAssessment, AuthorityBlock, DatabaseAdmission, TicketValidationError,
        };

        let parent = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let requested = parent.join(format!("loom-server-sibling-{}", uuid::Uuid::new_v4()));
        let paths = ServerPaths::prepare(&requested).unwrap();
        let lease = CoreDataDirLease::acquire(&paths.data_dir).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("a prepared Server directory must be initializable");
        };
        let root = paths.runtime_camp_files_root.clone();
        let store = crate::camp_attachment_view::ThreadAttachmentViewStore::admit(
            &root,
            &paths.data_dir,
            std::slice::from_ref(&paths.skill_library_root),
        )
        .unwrap();
        drop(store);
        let sibling = paths.data_dir.join("instances").join("other-instance");
        std::fs::create_dir_all(&sibling).unwrap();

        assert!(matches!(
            ticket.into_initialization_with_runtime_root(Some(&root)),
            Err(TicketValidationError::Blocked(block))
                if matches!(*block, AuthorityBlock::NonemptyUnmarkedDirectory { .. })
        ));
        assert!(
            sibling.is_dir(),
            "a refusal never deletes an unknown sibling"
        );
        assert!(!paths.data_dir.join("loom.sqlite").exists());
        drop(lease);
        std::fs::remove_dir_all(requested).ok();
    }
}
