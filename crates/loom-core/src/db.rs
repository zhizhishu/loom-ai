#[path = "db_loom.rs"]
mod loom;
#[cfg(all(test, feature = "slow-tests"))]
#[path = "db_notification_model.rs"]
pub(crate) mod notification_model;

/// The watchdog recovery ledger is the durable budget, backoff and hold state of one Task
/// Attempt. Its owner stays `db::loom`, but the sweep that has
/// to read and spend it lives in `loom::control`, so the ledger API is re-exported instead of
/// being reachable only from inside this module.
pub(crate) use self::loom::{
    LoomRecoveryReceipt, WatchdogObservation, next_watchdog_tries, record_watchdog_observation,
    recovery_budget, recovery_exhausted, recovery_receipt,
};

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};

#[cfg(any(test, feature = "slow-tests"))]
use std::fs;

use anyhow::{Context, Result};
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[cfg(all(test, feature = "extended-tests"))]
use crate::agent_identity::format_agent_id;
use crate::database_admission::{
    AuthorityBlock, ExistingAuthorityTicket, NewAuthorityTicket, TicketValidationError,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct V2RecoverySummary {
    pub runs_waiting_for_recovery: i64,
    pub accepted_input_recovery_blockers_created: i64,
    pub actions_returned_to_prepared: i64,
    pub actions_marked_unknown: i64,
    pub intercepted_actions_failed_closed: i64,
    pub action_approvals_cancelled: i64,
    pub deliveries_returned_to_pending: i64,
    pub authorization_deliveries_failed_closed: i64,
    pub input_deliveries_marked_unknown: i64,
}

pub struct Database {
    pub(crate) execution_wake: crate::execution_wake::ExecutionWake,
    pub(crate) message_changes: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    pub(crate) execution_text: crate::execution_text::ExecutionTextBuffer,
    connection: Connection,
    path: PathBuf,
    runtime_camp_files_root: PathBuf,
    runtime_camp_files_root_identity_digest: String,
}

pub(crate) const CURRENT_DATA_CONTRACT_VERSION: &str = "v1.72";
pub(crate) const CURRENT_PROJECTION_SCHEMA_VERSION: i64 = 189;

/// The single baseline receipt written by a fresh authority. A current
/// authority ledger contains exactly this row and nothing else.
pub(crate) const BASELINE_LEDGER_VERSION: i64 = 245;

/// The single authority file name this build creates or admits. A directory
/// that holds any other authority database is never opened: the file name is the
/// brand marker admission proves before a single read.
pub(crate) const AUTHORITY_MAIN_FILE_NAME: &str = "loom.sqlite";

/// Local diagnostic timing only: never include paths, SQL or credential rows.
pub(crate) fn trace_startup_stage(stage: &str, elapsed: Duration, source_contract: Option<&str>) {
    eprintln!(
        "[startup] {}",
        serde_json::json!({
            "stage": stage, "elapsedMs": elapsed.as_millis(),
            "sourceContract": source_contract, "targetContract": CURRENT_DATA_CONTRACT_VERSION,
        })
    );
}

/// Fresh authority SQL owned by the baseline schema and seeds. A fresh database
/// executes these two scripts once and never replays a historical migration.
const BASELINE_SCHEMA_SQL: &str = include_str!("baseline_schema.sql");
const BASELINE_SEEDS_SQL: &str = include_str!("baseline_seeds.sql");

/// Stable baseline objects every current authority must contain. The full
/// current shape is owned by `baseline_schema.sql`; admission only proves these
/// anchors, exact schema objects, contract marker and single baseline receipt.
const BASELINE_REQUIRED_TABLES: &[&str] = &[
    "loom_data_contract",
    "schema_migration",
    "canonical_runtime_activity",
    "agent_profile",
    "camp",
    "camp_message",
    "agent_run",
    "event_log",
    "context_manifest",
    "notification_episode",
];

/// Immutable slug reserved for the single built-in Pi lead member.
///
/// User-created profiles always store their Agent ID in `slug`, so this
/// constant never collides with a custom profile.
pub(crate) const BUILTIN_PI_PRIMARY_SLUG: &str = "loom-builtin-pi-primary";

#[derive(Debug)]
pub struct DatabaseOpenError {
    code: &'static str,
    message: String,
    authority_block: Option<Box<AuthorityBlock>>,
}

impl DatabaseOpenError {
    pub fn retryable(&self) -> bool {
        matches!(self.authority_block(), Some(AuthorityBlock::Busy { .. }))
            || matches!(
                self.code,
                "authority_sqlite_transient" | "authority_io_transient"
            )
    }
    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn authority_block(&self) -> Option<&AuthorityBlock> {
        self.authority_block.as_deref()
    }

    fn operation(
        code: &'static str,
        operation: &str,
        path: &Path,
        error: impl std::fmt::Display,
    ) -> Self {
        Self {
            code,
            message: format!("failed to {operation} {}: {error}", path.display()),
            authority_block: None,
        }
    }

    fn contract_changed(path: &Path) -> Self {
        Self {
            code: "authority_contract_changed",
            message: format!(
                "authority data contract changed before opening {}",
                path.display()
            ),
            authority_block: Some(Box::new(AuthorityBlock::IdentityChanged {
                target: path.to_path_buf(),
                stage: crate::database_admission::BusyStage::Revalidation,
            })),
        }
    }

    /// Old, future, versionless, legacy and corrupt authorities are refused as
    /// they are found: this build never migrates, rewrites or backs up history.
    fn unsupported_database_version(path: &Path, marker: Option<&DatabaseContractMarker>) -> Self {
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
        Self {
            code: "authority_database_version_unsupported",
            message: format!(
                "authority database {} is not a current baseline {observed}; historical data is never migrated or rewritten. Move the old data directory aside and reinstall into a new, empty directory.",
                path.display()
            ),
            authority_block: Some(Box::new(AuthorityBlock::LegacyUpgradeUnsupported {
                target: path.to_path_buf(),
                message: format!(
                    "authority database {} is not a current baseline {observed}; historical data is never migrated or rewritten. Move the old data directory aside and reinstall into a new, empty directory.",
                    path.display()
                ),
            })),
        }
    }
}

impl From<TicketValidationError> for DatabaseOpenError {
    fn from(error: TicketValidationError) -> Self {
        match error {
            TicketValidationError::Blocked(block) => Self {
                code: "authority_ticket_blocked",
                message: format!("authority ticket was blocked: {block:?}"),
                authority_block: Some(block),
            },
            TicketValidationError::Infrastructure(error) => Self {
                code: if error.retryable {
                    "authority_io_transient"
                } else {
                    "authority_ticket_infrastructure_failed"
                },
                message: error.message,
                authority_block: None,
            },
        }
    }
}

impl std::fmt::Display for DatabaseOpenError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for DatabaseOpenError {}

#[derive(Debug)]
pub struct DatabaseInitializeError(DatabaseOpenError);

impl DatabaseInitializeError {
    pub fn code(&self) -> &'static str {
        self.0.code()
    }

    pub fn authority_block(&self) -> Option<&AuthorityBlock> {
        self.0.authority_block()
    }
}

impl From<DatabaseOpenError> for DatabaseInitializeError {
    fn from(error: DatabaseOpenError) -> Self {
        Self(error)
    }
}

impl From<TicketValidationError> for DatabaseInitializeError {
    fn from(error: TicketValidationError) -> Self {
        Self(DatabaseOpenError::from(error))
    }
}

impl std::fmt::Display for DatabaseInitializeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(formatter)
    }
}

impl std::error::Error for DatabaseInitializeError {}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TestDatabaseOpenMode {
    FastIsolated,
    ProductionLike,
}
const V147_CLASSIFIER_VERSION: &str = "activity-v4";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DatabaseContractMarker {
    pub contract_version: String,
    pub projection_schema_version: i64,
    pub classifier_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DatabaseContractClassification {
    Current(DatabaseContractMarker),
    Unknown(Option<DatabaseContractMarker>),
}

fn table_exists(connection: &Connection, table: &str) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
}

fn baseline_ledger_matches(connection: &Connection) -> rusqlite::Result<bool> {
    let (rows, version): (i64, i64) = connection.query_row(
        "SELECT COUNT(*), COALESCE(MAX(version), 0) FROM schema_migration",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(rows == 1 && version == BASELINE_LEDGER_VERSION)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BaselineSchemaObject {
    object_type: String,
    name: String,
    normalized_sql: String,
}

fn normalize_schema_sql(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn schema_objects(connection: &Connection) -> rusqlite::Result<Vec<BaselineSchemaObject>> {
    let mut statement = connection.prepare(
        "SELECT type, name, COALESCE(sql, '') FROM sqlite_master          WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(BaselineSchemaObject {
            object_type: row.get(0)?,
            name: row.get(1)?,
            normalized_sql: normalize_schema_sql(&row.get::<_, String>(2)?),
        })
    })?;
    rows.collect()
}

/// Parsed `sqlite_master` of `baseline_schema.sql` executed once in memory.
/// Seeds are never executed: they own data, not schema.
fn baseline_schema_objects() -> rusqlite::Result<&'static Vec<BaselineSchemaObject>> {
    static BASELINE_OBJECTS: std::sync::OnceLock<
        std::result::Result<Vec<BaselineSchemaObject>, String>,
    > = std::sync::OnceLock::new();
    let cached = BASELINE_OBJECTS.get_or_init(|| {
        let connection = Connection::open_in_memory().map_err(|error| error.to_string())?;
        crate::monitoring::register_monitoring_sql_functions(&connection)
            .and_then(|()| crate::execution_evidence::register_preview_function(&connection))
            .map_err(|error| error.to_string())?;
        register_runtime_camp_files_functions(
            &connection,
            Path::new("/baseline-runtime-files"),
            "baseline-schema",
        )
        .map_err(|error| error.to_string())?;
        connection
            .execute_batch(BASELINE_SCHEMA_SQL)
            .map_err(|error| format!("baseline schema is not executable: {error}"))?;
        schema_objects(&connection).map_err(|error| error.to_string())
    });
    cached.as_ref().map_err(|message| {
        rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
            std::io::ErrorKind::Other,
            message.clone(),
        )))
    })
}

/// Exact schema identity: every table, index, trigger and view (names and
/// normalized SQL) must equal the included baseline DDL. A missing column is a
/// different table SQL, a missing index/trigger/view is a missing object.
fn baseline_schema_matches(connection: &Connection) -> rusqlite::Result<bool> {
    for table in BASELINE_REQUIRED_TABLES {
        if !table_exists(connection, table)? {
            return Ok(false);
        }
    }
    Ok(schema_objects(connection)? == *baseline_schema_objects()?)
}

/// Classifies an authority without writing. `Current` (exactly projection 189
/// with the single baseline receipt) is the only pass: every historical store
/// (`<= 188`), future store (`> 189`), versionless store, foreign-brand store and
/// corrupt store is `Unknown` and is refused by admission before a single
/// application write, backup or WAL pragma.
pub(crate) fn classify_database_contract(
    connection: &Connection,
) -> rusqlite::Result<DatabaseContractClassification> {
    if !table_exists(connection, "loom_data_contract")?
        || !table_exists(connection, "schema_migration")?
    {
        return Ok(DatabaseContractClassification::Unknown(None));
    }
    let marker = connection
        .query_row(
            r#"
            SELECT contract_version, projection_schema_version, classifier_version
            FROM loom_data_contract
            WHERE singleton = 1
            "#,
            [],
            |row| {
                Ok(DatabaseContractMarker {
                    contract_version: row.get(0)?,
                    projection_schema_version: row.get(1)?,
                    classifier_version: row.get(2)?,
                })
            },
        )
        .optional()?;
    let Some(marker) = marker else {
        return Ok(DatabaseContractClassification::Unknown(None));
    };
    if marker.contract_version != CURRENT_DATA_CONTRACT_VERSION
        || marker.projection_schema_version != CURRENT_PROJECTION_SCHEMA_VERSION
        || marker.classifier_version != V147_CLASSIFIER_VERSION
        || !baseline_ledger_matches(connection)?
        || !baseline_schema_matches(connection)?
    {
        return Ok(DatabaseContractClassification::Unknown(Some(marker)));
    }
    Ok(DatabaseContractClassification::Current(marker))
}

fn table_columns(connection: &Connection, table: &str) -> Result<Vec<String>> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    Ok(statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

fn register_runtime_camp_files_functions(
    connection: &Connection,
    root: &Path,
    root_identity_digest: &str,
) -> Result<()> {
    let root = root
        .to_str()
        .context("Runtime Camp Files Root is not valid UTF-8")?
        .to_string();
    let identity = root_identity_digest.to_string();
    connection.create_scalar_function(
        "loom_runtime_camp_files_root",
        0,
        rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        move |_| Ok(root.clone()),
    )?;
    connection.create_scalar_function(
        "loom_runtime_camp_files_root_identity_digest",
        0,
        rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        move |_| Ok(identity.clone()),
    )?;
    Ok(())
}

/// Inspect a private disposable byte-copy, never SQLite-open the source. Even a
/// READ_ONLY SQLite connection may write a WAL shared-memory file. Copying the
/// main file and WAL with ordinary read handles keeps every rejected source
/// untouched; the caller's identity fence rejects a concurrently changed source.
/// The private copy is never published, backed up into the data directory or used
/// as authority. SQLite recovery, if needed, can affect only this temporary copy.
pub(crate) fn inspect_authority_copy<T>(
    path: &Path,
    inspect: impl FnOnce(&Connection) -> Result<T>,
) -> Result<T> {
    let temporary = std::env::temp_dir().join(format!("loom-admission-probe-{}", Uuid::new_v4()));
    crate::platform::private_storage::prepare_private_directory(&temporary)?;
    let result = (|| -> Result<T> {
        let target = temporary.join("probe.sqlite");
        for suffix in ["", "-wal", "-journal"] {
            let source = PathBuf::from(format!("{}{suffix}", path.display()));
            match std::fs::symlink_metadata(&source) {
                Ok(metadata) => anyhow::ensure!(
                    metadata.is_file() && !metadata.file_type().is_symlink(),
                    "authority probe source is not a plain file: {}",
                    source.display()
                ),
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound && !suffix.is_empty() =>
                {
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
            let mut input = match std::fs::File::open(&source) {
                Ok(file) => file,
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound && !suffix.is_empty() =>
                {
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            let destination = PathBuf::from(format!("{}{suffix}", target.display()));
            let mut output =
                crate::platform::private_storage::create_private_new_file(&destination)?;
            std::io::copy(&mut input, &mut output)?;
        }
        // WAL indexes are rebuilt only in this private copy; never copy the
        // source SHM, which may contain stale locks from a crashed process.
        let connection = Connection::open_with_flags(
            &target,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        connection.busy_timeout(Duration::from_millis(250))?;
        let value = inspect(&connection)?;
        drop(connection);
        Ok(value)
    })();
    let cleanup = std::fs::remove_dir_all(&temporary);
    match result {
        Err(error) => Err(error),
        Ok(value) => {
            cleanup.context("remove private authority probe")?;
            Ok(value)
        }
    }
}

fn open_read_only_authority_connection(
    path: &Path,
) -> std::result::Result<Connection, DatabaseOpenError> {
    inspect_authority_copy(path, |connection| {
        // Return an in-memory snapshot, not a read handle on the source. A
        // current store with a hot journal is recovered only in the disposable
        // copy during classification; after the identity fence its actual RW
        // open may perform ordinary SQLite recovery (never schema migration).
        let mut snapshot = Connection::open_in_memory()?;
        {
            let backup = rusqlite::backup::Backup::new(connection, &mut snapshot)?;
            backup.run_to_completion(128, Duration::ZERO, None)?;
        }
        snapshot.execute_batch("PRAGMA query_only = ON;")?;
        Ok(snapshot)
    })
    .map_err(|error| {
        DatabaseOpenError::operation(
            "authority_probe_failed",
            "inspect authority without modifying",
            path,
            error,
        )
    })
}

fn open_existing_authority_connection(
    path: &Path,
) -> std::result::Result<Connection, DatabaseOpenError> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|error| {
        database_sqlite_open_error(
            "authority_open_failed",
            "open admitted authority database",
            path,
            crate::database_admission::BusyStage::Open,
            error,
        )
    })?;
    connection
        .busy_timeout(Duration::from_millis(250))
        .map_err(|error| {
            database_sqlite_open_error(
                "authority_busy_timeout_failed",
                "configure authority busy timeout for",
                path,
                crate::database_admission::BusyStage::Open,
                error,
            )
        })?;
    Ok(connection)
}

fn database_sqlite_open_error(
    code: &'static str,
    operation: &str,
    path: &Path,
    stage: crate::database_admission::BusyStage,
    error: rusqlite::Error,
) -> DatabaseOpenError {
    let sqlite_code = match &error {
        rusqlite::Error::SqliteFailure(sqlite, _) => Some(sqlite.code),
        _ => None,
    };
    if matches!(
        sqlite_code,
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    ) {
        return DatabaseOpenError {
            code: "authority_sqlite_busy",
            message: format!(
                "authority database is busy while attempting to {operation} {}",
                path.display()
            ),
            authority_block: Some(Box::new(AuthorityBlock::Busy { stage })),
        };
    }
    if crate::database_admission::sqlite_error_is_transient(&error) {
        return DatabaseOpenError::operation("authority_sqlite_transient", operation, path, error);
    }
    DatabaseOpenError::operation(code, operation, path, error)
}

fn configure_runtime_connection(
    connection: &Connection,
    path: &Path,
) -> std::result::Result<(), DatabaseOpenError> {
    let map_error = |error| {
        database_sqlite_open_error(
            "authority_runtime_configuration_failed",
            "configure runtime SQLite connection for",
            path,
            crate::database_admission::BusyStage::Open,
            error,
        )
    };
    let mode: String = connection
        .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
        .map_err(map_error)?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(DatabaseOpenError {
            code: "authority_runtime_journal_mode_unavailable",
            message: format!(
                "authority database {} could not enable WAL (retained {mode})",
                path.display()
            ),
            authority_block: None,
        });
    }
    connection
        .execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;",
        )
        .map_err(map_error)
}

fn finalize_staged_authority(
    connection: &Connection,
    path: &Path,
) -> std::result::Result<(), DatabaseOpenError> {
    connection
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|error| {
            database_sqlite_open_error(
                "authority_staging_checkpoint_failed",
                "checkpoint staged authority database",
                path,
                crate::database_admission::BusyStage::Revalidation,
                error,
            )
        })?;
    let journal_mode: String = connection
        .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
        .map_err(|error| {
            database_sqlite_open_error(
                "authority_staging_journal_mode_failed",
                "finalize staged authority journal mode for",
                path,
                crate::database_admission::BusyStage::Revalidation,
                error,
            )
        })?;
    if !journal_mode.eq_ignore_ascii_case("delete") {
        return Err(DatabaseOpenError {
            code: "authority_staging_journal_mode_unexpected",
            message: format!(
                "staged authority database {} retained unexpected journal mode {journal_mode}",
                path.display()
            ),
            authority_block: None,
        });
    }
    Ok(())
}

fn remove_generated_sqlite_sidecars(path: &Path) {
    let name = path.as_os_str().to_string_lossy();
    for suffix in ["-wal", "-shm", "-journal"] {
        let _ = std::fs::remove_file(format!("{name}{suffix}"));
    }
}

impl Database {
    /// Offline acceptance only: no admission, migrations, recovery, seeds or workers.
    /// The SQLite connection itself is read-only, including all nested Read Side calls.
    #[cfg(feature = "slow-tests")]
    pub fn open_read_only_measurement(path: &Path) -> Result<Self> {
        anyhow::ensure!(
            path.is_absolute() && path.is_file(),
            "measurement requires an existing absolute database path"
        );
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        crate::monitoring::register_monitoring_sql_functions(&connection)
            .and_then(|()| crate::execution_evidence::register_preview_function(&connection))?;
        let runtime_camp_files_root = path
            .parent()
            .context("database parent")?
            .join("runtime-files");
        register_runtime_camp_files_functions(
            &connection,
            &runtime_camp_files_root,
            "offline-read-only",
        )?;
        connection.execute_batch("PRAGMA query_only = ON")?;
        Ok(Self {
            execution_text: Default::default(),
            execution_wake: Default::default(),
            message_changes: None,
            connection,
            path: path.into(),
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest: "offline-read-only".into(),
        })
    }

    pub fn open_admitted(
        ticket: ExistingAuthorityTicket<'_>,
    ) -> std::result::Result<Self, DatabaseOpenError> {
        let open = ticket.into_open()?;
        let data_dir = open.path.parent().ok_or_else(|| DatabaseOpenError {
            code: "authority_target_parent_missing",
            message: format!("authority target has no parent: {}", open.path.display()),
            authority_block: None,
        })?;
        let runtime_camp_files_root = data_dir.join("runtime-files");
        let root_identity = crate::camp_attachment_view::runtime_root_identity_digest_for_database(
            &runtime_camp_files_root,
        )
        .map_err(|error| {
            DatabaseOpenError::operation(
                "runtime_root_identity_failed",
                "resolve runtime Camp files root identity for",
                &runtime_camp_files_root,
                error,
            )
        })?;
        Self::open_admitted_parts(open, &runtime_camp_files_root, &root_identity)
    }

    pub fn open_admitted_with_runtime_camp_files_root(
        ticket: ExistingAuthorityTicket<'_>,
        runtime_camp_files_root: &Path,
        runtime_camp_files_root_identity_digest: &str,
    ) -> std::result::Result<Self, DatabaseOpenError> {
        let open = ticket.into_open()?;
        Self::open_admitted_parts(
            open,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
        )
    }

    fn open_admitted_parts(
        open: crate::database_admission::ExistingAuthorityOpen<'_>,
        runtime_camp_files_root: &Path,
        runtime_camp_files_root_identity_digest: &str,
    ) -> std::result::Result<Self, DatabaseOpenError> {
        let path = open.path.clone();
        // Strong read-only validation first: an authority that is not exactly
        // current 189 is refused before any SQL function, WAL pragma, recovery
        // or application write can touch it.
        {
            let probe = open_read_only_authority_connection(&path)?;
            match classify_database_contract(&probe).map_err(|error| {
                database_sqlite_open_error(
                    "authority_contract_revalidation_failed",
                    "revalidate authority data contract for",
                    &path,
                    crate::database_admission::BusyStage::Revalidation,
                    error,
                )
            })? {
                DatabaseContractClassification::Current(_) => {}
                DatabaseContractClassification::Unknown(marker) => {
                    return Err(DatabaseOpenError::unsupported_database_version(
                        &path,
                        marker.as_ref(),
                    ));
                }
            }
        }
        open.revalidate()?;
        let connection = open_existing_authority_connection(&path)?;
        crate::monitoring::register_monitoring_sql_functions(&connection)
            .and_then(|()| crate::execution_evidence::register_preview_function(&connection))
            .map_err(|error| {
                DatabaseOpenError::operation(
                    "authority_sql_function_registration_failed",
                    "register monitoring SQL functions for",
                    &path,
                    error,
                )
            })?;
        register_runtime_camp_files_functions(
            &connection,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
        )
        .map_err(|error| {
            DatabaseOpenError::operation(
                "authority_runtime_root_registration_failed",
                "register runtime Camp files functions for",
                &path,
                error,
            )
        })?;
        // A current authority is opened exactly as validated: no migration,
        // no recovery and no rewrite, only the runtime connection settings.
        configure_runtime_connection(&connection, &path)?;
        let database = Self {
            execution_text: Default::default(),
            execution_wake: Default::default(),
            message_changes: None,
            connection,
            path,
            runtime_camp_files_root: runtime_camp_files_root.to_path_buf(),
            runtime_camp_files_root_identity_digest: runtime_camp_files_root_identity_digest
                .to_string(),
        };
        // Opening an existing authority is strictly read-only for members.
        Ok(database)
    }

    pub fn initialize_new(
        ticket: NewAuthorityTicket<'_>,
    ) -> std::result::Result<Self, DatabaseInitializeError> {
        let data_dir = ticket.data_dir().to_path_buf();
        let runtime_camp_files_root = data_dir.join("runtime-files");
        let root_identity = crate::camp_attachment_view::runtime_root_identity_digest_for_database(
            &runtime_camp_files_root,
        )
        .map_err(|error| {
            DatabaseInitializeError(DatabaseOpenError::operation(
                "runtime_root_identity_failed",
                "resolve runtime Camp files root identity for",
                &runtime_camp_files_root,
                error,
            ))
        })?;
        let open = ticket.into_initialization_with_runtime_root(Some(&runtime_camp_files_root))?;
        Self::initialize_new_parts(open, &runtime_camp_files_root, &root_identity)
    }

    pub fn initialize_new_with_runtime_camp_files_root(
        ticket: NewAuthorityTicket<'_>,
        runtime_camp_files_root: &Path,
        runtime_camp_files_root_identity_digest: &str,
    ) -> std::result::Result<Self, DatabaseInitializeError> {
        let open = ticket.into_initialization_with_runtime_root(Some(runtime_camp_files_root))?;
        Self::initialize_new_parts(
            open,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
        )
    }

    fn initialize_new_parts(
        open: crate::database_admission::NewAuthorityOpen<'_>,
        runtime_camp_files_root: &Path,
        runtime_camp_files_root_identity_digest: &str,
    ) -> std::result::Result<Self, DatabaseInitializeError> {
        let target = open.path.clone();
        let parent = target.parent().ok_or_else(|| {
            DatabaseInitializeError(DatabaseOpenError {
                code: "authority_target_parent_missing",
                message: format!("authority target has no parent: {}", target.display()),
                authority_block: None,
            })
        })?;
        let temporary = parent.join(format!(
            ".loom-authority-initialize-{}.sqlite",
            Uuid::new_v4()
        ));
        let result = (|| -> std::result::Result<(), DatabaseInitializeError> {
            drop(
                crate::platform::private_storage::create_private_new_file(&temporary).map_err(
                    |error| {
                        DatabaseInitializeError(DatabaseOpenError::operation(
                            "authority_initialize_staging_create_failed",
                            "create authority initialization staging file",
                            &temporary,
                            error,
                        ))
                    },
                )?,
            );
            let connection = Connection::open_with_flags(
                &temporary,
                OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )
            .map_err(|error| {
                DatabaseInitializeError(database_sqlite_open_error(
                    "authority_initialize_staging_open_failed",
                    "open authority initialization staging file",
                    &temporary,
                    crate::database_admission::BusyStage::Open,
                    error,
                ))
            })?;
            crate::monitoring::register_monitoring_sql_functions(&connection)
                .and_then(|()| crate::execution_evidence::register_preview_function(&connection))
                .map_err(|error| {
                    DatabaseInitializeError(DatabaseOpenError::operation(
                        "authority_sql_function_registration_failed",
                        "register monitoring SQL functions for",
                        &temporary,
                        error,
                    ))
                })?;
            register_runtime_camp_files_functions(
                &connection,
                runtime_camp_files_root,
                runtime_camp_files_root_identity_digest,
            )
            .map_err(|error| {
                DatabaseInitializeError(DatabaseOpenError::operation(
                    "authority_runtime_root_registration_failed",
                    "register runtime Camp files functions for",
                    &temporary,
                    error,
                ))
            })?;
            let mut staged = Self {
                execution_text: Default::default(),
                execution_wake: Default::default(),
                message_changes: None,
                connection,
                path: temporary.clone(),
                runtime_camp_files_root: runtime_camp_files_root.to_path_buf(),
                runtime_camp_files_root_identity_digest: runtime_camp_files_root_identity_digest
                    .to_string(),
            };
            staged.initialize_baseline_schema().map_err(|error| {
                DatabaseInitializeError(DatabaseOpenError::operation(
                    "authority_initialize_schema_failed",
                    "initialize authority baseline schema in",
                    &temporary,
                    error,
                ))
            })?;
            staged.allocate_builtin_lead_member().map_err(|error| {
                DatabaseInitializeError(DatabaseOpenError::operation(
                    "authority_initialize_lead_member_failed",
                    "allocate built-in lead member in",
                    &temporary,
                    error,
                ))
            })?;
            finalize_staged_authority(&staged.connection, &temporary)
                .map_err(DatabaseInitializeError)?;
            drop(staged);
            remove_generated_sqlite_sidecars(&temporary);
            open.revalidate_absence()
                .map_err(DatabaseInitializeError::from)?;
            crate::platform::private_storage::publish_private_new_temporary_file(
                &temporary, &target,
            )
            .map_err(|error| {
                DatabaseInitializeError(DatabaseOpenError::operation(
                    "authority_initialize_publish_failed",
                    "publish initialized authority database to",
                    &target,
                    error,
                ))
            })?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = std::fs::remove_file(&temporary);
            remove_generated_sqlite_sidecars(&temporary);
            return Err(error);
        }

        let connection =
            open_existing_authority_connection(&target).map_err(DatabaseInitializeError)?;
        configure_runtime_connection(&connection, &target).map_err(DatabaseInitializeError)?;
        crate::monitoring::register_monitoring_sql_functions(&connection)
            .and_then(|()| crate::execution_evidence::register_preview_function(&connection))
            .map_err(|error| {
                DatabaseInitializeError(DatabaseOpenError::operation(
                    "authority_sql_function_registration_failed",
                    "register monitoring SQL functions for",
                    &target,
                    error,
                ))
            })?;
        register_runtime_camp_files_functions(
            &connection,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
        )
        .map_err(|error| {
            DatabaseInitializeError(DatabaseOpenError::operation(
                "authority_runtime_root_registration_failed",
                "register runtime Camp files functions for",
                &target,
                error,
            ))
        })?;
        Ok(Self {
            execution_text: Default::default(),
            execution_wake: Default::default(),
            message_changes: None,
            connection,
            path: target,
            runtime_camp_files_root: runtime_camp_files_root.to_path_buf(),
            runtime_camp_files_root_identity_digest: runtime_camp_files_root_identity_digest
                .to_string(),
        })
    }

    #[cfg(any(test, feature = "slow-tests"))]
    pub fn open(data_dir: &Path) -> Result<Self> {
        let runtime_camp_files_root = data_dir.join("runtime-files");
        let root_identity = crate::camp_attachment_view::runtime_root_identity_digest_for_database(
            &runtime_camp_files_root,
        )?;
        Self::open_with_runtime_camp_files_root_and_enforcement(
            data_dir,
            &runtime_camp_files_root,
            &root_identity,
            !cfg!(test),
        )
    }

    #[cfg(all(test, feature = "extended-tests"))]
    fn open_with_data_contract_enforcement(
        data_dir: &Path,
        enforce_data_contract: bool,
    ) -> Result<Self> {
        let runtime_camp_files_root = data_dir.join("runtime-files");
        let root_identity = crate::camp_attachment_view::runtime_root_identity_digest_for_database(
            &runtime_camp_files_root,
        )?;
        Self::open_with_runtime_camp_files_root_and_enforcement(
            data_dir,
            &runtime_camp_files_root,
            &root_identity,
            enforce_data_contract,
        )
    }

    #[cfg(any(test, feature = "slow-tests"))]
    pub fn open_with_runtime_camp_files_root(
        data_dir: &Path,
        runtime_camp_files_root: &Path,
        runtime_camp_files_root_identity_digest: &str,
    ) -> Result<Self> {
        Self::open_with_runtime_camp_files_root_and_enforcement(
            data_dir,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
            !cfg!(test),
        )
    }

    #[cfg(any(test, feature = "slow-tests"))]
    fn open_with_runtime_camp_files_root_and_enforcement(
        data_dir: &Path,
        runtime_camp_files_root: &Path,
        runtime_camp_files_root_identity_digest: &str,
        _enforce_data_contract: bool,
    ) -> Result<Self> {
        // Fixture entry point with the production rules: a missing authority is
        // created from the baseline, an existing one must already be current.
        // Historical stores are refused before any RW open, WAL or FK pragma.
        // A directory that is not empty except for the process lock is never
        // adopted: it may belong to another product or a foreign authority.
        // The directory is created through private storage so Windows gets its
        // protected DACL here too instead of an inherited one.
        crate::platform::private_storage::prepare_private_directory(data_dir)
            .with_context(|| format!("failed to create data dir {}", data_dir.display()))?;
        let path = data_dir.join(AUTHORITY_MAIN_FILE_NAME);
        if !path.exists() {
            let foreign = crate::database_admission::unmarked_directory_entries(data_dir).map_err(
                |error| {
                    anyhow::anyhow!(
                        "failed to inspect data directory {}: {error}",
                        data_dir.display()
                    )
                },
            )?;
            if let Some(entry) = foreign.first() {
                anyhow::bail!(
                    "data_directory_not_empty_without_current_authority: {} already contains {entry}; LOOM never adopts, migrates or deletes a foreign data directory. Use a new, empty directory.",
                    data_dir.display()
                );
            }
        }
        if path.exists() {
            let probe = open_read_only_authority_connection(&path)?;
            if !matches!(
                classify_database_contract(&probe)?,
                DatabaseContractClassification::Current(_)
            ) {
                anyhow::bail!(
                    "authority database {} is not current 189; historical data is never migrated. Move the old data directory aside and reinstall into a new, empty directory.",
                    path.display()
                );
            }
        }
        let mut database = Self {
            execution_text: Default::default(),
            execution_wake: Default::default(),
            message_changes: None,
            connection: Connection::open(&path)
                .with_context(|| format!("failed to open SQLite at {}", path.display()))?,
            path,
            runtime_camp_files_root: runtime_camp_files_root.to_path_buf(),
            runtime_camp_files_root_identity_digest: runtime_camp_files_root_identity_digest
                .to_string(),
        };
        crate::monitoring::register_monitoring_sql_functions(&database.connection).and_then(
            |()| crate::execution_evidence::register_preview_function(&database.connection),
        )?;
        register_runtime_camp_files_functions(
            &database.connection,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
        )?;
        if Self::schema_migration_table_missing(&database.connection)? {
            database.initialize_baseline_schema()?;
        } else {
            configure_runtime_connection(&database.connection, &database.path)
                .map_err(anyhow::Error::from)?;
        }
        Ok(database)
    }

    #[cfg(any(test, feature = "slow-tests"))]
    fn schema_migration_table_missing(connection: &Connection) -> rusqlite::Result<bool> {
        Ok(!table_exists(connection, "schema_migration")?)
    }

    #[cfg(test)]
    pub(crate) fn open_verified_test_clone(
        data_dir: &Path,
        mode: TestDatabaseOpenMode,
    ) -> Result<Self> {
        let path = data_dir.join("loom.sqlite");
        if !path.is_file() {
            anyhow::bail!(
                "verified test clone requires an existing SQLite database at {}",
                path.display()
            );
        }
        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .with_context(|| format!("failed to open verified SQLite clone at {}", path.display()))?;
        crate::monitoring::register_monitoring_sql_functions(&connection)
            .and_then(|()| crate::execution_evidence::register_preview_function(&connection))?;
        let runtime_camp_files_root = data_dir.join("runtime-files");
        let runtime_camp_files_root_identity_digest =
            crate::camp_attachment_view::runtime_root_identity_digest_for_database(
                &runtime_camp_files_root,
            )?;
        register_runtime_camp_files_functions(
            &connection,
            &runtime_camp_files_root,
            &runtime_camp_files_root_identity_digest,
        )?;
        if !matches!(
            classify_database_contract(&connection)?,
            DatabaseContractClassification::Current(_)
        ) {
            anyhow::bail!(
                "verified test clone is not at the current data contract: {}",
                path.display()
            );
        }
        match mode {
            TestDatabaseOpenMode::FastIsolated => connection.execute_batch(
                r#"
                PRAGMA journal_mode = MEMORY;
                PRAGMA synchronous = OFF;
                PRAGMA temp_store = MEMORY;
                PRAGMA foreign_keys = ON;
                "#,
            )?,
            TestDatabaseOpenMode::ProductionLike => connection.execute_batch(
                r#"
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA foreign_keys = ON;
                "#,
            )?,
        }
        Ok(Self {
            execution_text: Default::default(),
            execution_wake: Default::default(),
            message_changes: None,
            connection,
            path,
            runtime_camp_files_root,
            runtime_camp_files_root_identity_digest,
        })
    }

    /// Fresh authority only: execute the single baseline schema and its seeds in
    /// one immediate transaction, then require exactly the baseline receipt.
    /// No historical migration is ever replayed on any path.
    fn initialize_baseline_schema(&mut self) -> Result<()> {
        configure_runtime_connection(&self.connection, &self.path).map_err(anyhow::Error::from)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(BASELINE_SCHEMA_SQL)?;
        transaction.execute_batch(BASELINE_SEEDS_SQL)?;
        // The local execution-node identity cannot live in static SQL: it needs
        // the target OS/ARCH. The retired migration 225 inserted this row; the
        // zero-migration baseline keeps exactly one local node on the fresh path
        // (execution_node_one_local). It reads the seeded mission_execution_host.
        transaction.execute(
            r#"
            INSERT INTO execution_node(
                node_id, display_name, role, os, arch, token_digest,
                paired_at, revoked_at, last_heartbeat
            ) VALUES(
                (SELECT id FROM mission_execution_host WHERE singleton=1),
                '本机', 'local', ?1, ?2, NULL, ?3, NULL, ?3
            )
            "#,
            params![
                std::env::consts::OS,
                std::env::consts::ARCH,
                chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            ],
        )?;
        transaction.execute(
            "INSERT OR IGNORE INTO schema_migration(version, applied_at) VALUES (?1, datetime('now'))",
            [BASELINE_LEDGER_VERSION],
        )?;
        transaction.commit()?;
        anyhow::ensure!(
            baseline_ledger_matches(&self.connection)?,
            "baseline schema and seeds must leave exactly migration receipt {BASELINE_LEDGER_VERSION}"
        );
        anyhow::ensure!(
            matches!(
                classify_database_contract(&self.connection)?,
                DatabaseContractClassification::Current(_)
            ),
            "baseline schema and seeds must satisfy the current data contract"
        );
        Ok(())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn runtime_camp_files_root(&self) -> &Path {
        &self.runtime_camp_files_root
    }

    pub fn runtime_camp_files_root_identity_digest(&self) -> &str {
        &self.runtime_camp_files_root_identity_digest
    }

    pub(crate) fn connection(&self) -> &Connection {
        &self.connection
    }

    pub(crate) fn connection_mut(&mut self) -> &mut Connection {
        &mut self.connection
    }

    pub fn prepare_v2_recovery(&mut self) -> Result<V2RecoverySummary> {
        let now = chrono::Utc::now().to_rfc3339();
        let transaction = self.connection.transaction()?;
        // The live network scheduler is intentionally process-local. If Core
        // restarts, hand its durable waiting marker back to the existing
        // startup recovery path instead of recreating or persisting backoff.
        transaction.execute(
            r#"
            UPDATE agent_run
            SET wait_reason = 'runtime_recovery',
                last_error_code = 'core_restarted_during_network_recovery',
                version = version + 1, updated_at = ?1
            WHERE status = 'waiting'
              AND wait_reason = 'network_recovery'
              AND runtime_recovery_required = 1
            "#,
            [&now],
        )?;
        let actions_returned_to_prepared = transaction.execute(
            r#"
            UPDATE action_execution
            SET status = 'prepared', active_attempt_id = NULL,
                active_attempt_number = NULL,
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                last_error_code = 'core_restarted_before_dispatch',
                version = version + 1, updated_at = ?1
            WHERE status = 'executing'
              AND dispatch_may_have_started_at IS NULL
            "#,
            [&now],
        )? as i64;
        transaction.execute(
            r#"
            UPDATE action_attempt
            SET outcome = 'not_dispatched', ended_at = ?1
            WHERE outcome IS NULL
              AND action_id IN (
                  SELECT id FROM action_execution
                  WHERE status = 'prepared'
                    AND last_error_code = 'core_restarted_before_dispatch'
              )
            "#,
            [&now],
        )?;
        // Pending intercepted approvals are durable across a Core restart. Recovery must
        // not fail-close the request or its authorization delivery; runtime reconciliation
        // decides whether the owning Run is still live, and terminal settlement closes them.
        let intercepted_actions_failed_closed = 0;
        let action_approvals_cancelled = 0;
        let actions_marked_unknown = transaction.execute(
            r#"
            UPDATE action_execution
            SET status = 'unknown', unknown_disposition = 'active',
                effect_disposition = 'unknown',
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                resolution_source = 'reconciler',
                last_error_code = 'core_restarted_after_dispatch_marker',
                next_reconcile_at = ?1,
                version = version + 1, updated_at = ?1
            WHERE status = 'executing'
              AND dispatch_may_have_started_at IS NOT NULL
            "#,
            [&now],
        )? as i64;
        transaction.execute(
            r#"
            UPDATE action_attempt
            SET outcome = 'unknown', ended_at = COALESCE(ended_at, ?1)
            WHERE outcome IS NULL
              AND action_id IN (
                  SELECT id FROM action_execution
                  WHERE status = 'unknown'
                    AND last_error_code = 'core_restarted_after_dispatch_marker'
              )
            "#,
            [&now],
        )?;
        transaction.execute(
            r#"
            UPDATE agent_run
            SET status = 'waiting', wait_reason = 'unknown_action_outcome',
                runtime_recovery_required = 1,
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                last_error_code = 'core_restarted_with_unknown_action',
                version = version + 1, updated_at = ?1
            WHERE status IN ('running', 'waiting')
              AND EXISTS (
                  SELECT 1 FROM action_execution
                  WHERE action_execution.agent_run_id = agent_run.id
                    AND action_execution.status = 'unknown'
                    AND action_execution.unknown_disposition = 'active'
              )
            "#,
            [&now],
        )?;
        let recovered_inputs = {
            let mut statement = transaction.prepare(
            r#"
            UPDATE runtime_input_delivery
            SET status = 'delivery_unknown',
                last_error = 'core_restarted_after_input_prepared',
                updated_at = ?1
            WHERE status = 'prepared'
            RETURNING (SELECT source_delivery_id FROM context_manifest WHERE id=runtime_input_delivery.context_manifest_id)
            "#,
            )?;
            statement
                .query_map([&now], |row| row.get::<_, Option<String>>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        let input_deliveries_marked_unknown = recovered_inputs.len() as i64;
        for source in recovered_inputs.into_iter().flatten() {
            crate::execution_input::changed(&transaction, &source)?;
        }
        transaction.execute(
            r#"
            UPDATE agent_run
            SET status = 'waiting', wait_reason = 'delivery_unknown',
                runtime_recovery_required = 1,
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                last_error_code = 'input_delivery_outcome_unknown',
                version = version + 1, updated_at = ?1
            WHERE status IN ('running', 'waiting')
              AND EXISTS (
                  SELECT 1 FROM runtime_input_delivery
                  WHERE runtime_input_delivery.agent_run_id = agent_run.id
                    AND runtime_input_delivery.status = 'delivery_unknown'
              )
            "#,
            [&now],
        )?;
        let runs_waiting_for_recovery = transaction.execute(
            r#"
            UPDATE agent_run
            SET status = 'waiting',
                wait_reason = CASE
                    WHEN status = 'running' THEN 'runtime_recovery'
                    ELSE wait_reason
                END,
                runtime_recovery_required = 1,
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                last_error_code = CASE
                    WHEN status = 'running' THEN 'core_restarted'
                    ELSE last_error_code
                END,
                version = version + 1, updated_at = ?1
            WHERE status IN ('running', 'waiting')
              AND NOT (
                  status = 'waiting'
                  AND wait_reason IN ('recovery_blocked', 'network_recovery_blocked')
              )
              AND (
                  runtime_recovery_required = 0
                  OR status = 'running'
                  OR execution_lease_owner IS NOT NULL
              )
              AND NOT EXISTS (
                  SELECT 1 FROM action_execution
                  WHERE action_execution.agent_run_id = agent_run.id
                    AND action_execution.status = 'unknown'
                    AND action_execution.unknown_disposition = 'active'
              )
            "#,
            [&now],
        )? as i64;
        let deliveries_returned_to_pending = transaction.execute(
            r#"
            UPDATE runtime_delivery_checkpoint
            SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
                available_at = ?1, last_error = 'core_restarted_during_delivery',
                version = version + 1, updated_at = ?1
            WHERE status = 'delivering'
              AND delivery_kind IN ('authorization_resolution', 'action_result', 'cancellation')
            "#,
            [&now],
        )? as i64;
        let authorization_deliveries_failed_closed = 0;
        transaction.execute(
            r#"
            UPDATE agent_run
            SET wait_reason = 'runtime_recovery',
                version = version + 1, updated_at = ?1
            WHERE status = 'waiting'
              AND runtime_recovery_required = 1
              AND wait_reason IN ('approval', 'action_execution', 'runtime_delivery')
              AND NOT EXISTS (
                  SELECT 1 FROM approval
                  JOIN action_execution ON action_execution.id = approval.action_id
                  WHERE action_execution.agent_run_id = agent_run.id
                    AND approval.status = 'pending'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM action_execution
                  WHERE action_execution.agent_run_id = agent_run.id
                    AND (
                        action_execution.status IN ('prepared', 'executing')
                        OR (action_execution.status = 'unknown'
                            AND action_execution.unknown_disposition = 'active')
                    )
              )
              AND NOT EXISTS (
                  SELECT 1 FROM runtime_delivery_checkpoint
                  WHERE runtime_delivery_checkpoint.agent_run_id = agent_run.id
                    AND runtime_delivery_checkpoint.status IN ('pending', 'delivering', 'failed')
              )
            "#,
            [&now],
        )?;
        let lost_batches = {
            let mut query = transaction.prepare(
                "SELECT id FROM agent_run WHERE invocation_kind = 'batch'
                 AND status IN ('running', 'waiting') AND cancel_requested_at IS NULL
                 AND EXISTS (SELECT 1 FROM runtime_input_delivery AS input
                     WHERE input.agent_run_id = agent_run.id
                     AND (input.status IN ('accepted', 'delivery_unknown')
                         OR (input.status = 'prepared' AND input.dispatch_started_at IS NOT NULL)))",
            )?;
            query
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for run_id in &lost_batches {
            crate::runtime::settle_lost_agent_run_in_tx(
                &transaction,
                run_id,
                &crate::command::ActorRef::System {
                    component_id: "runtime-recovery-coordinator".into(),
                },
                &now,
            )?;
        }
        let accepted_input_recovery_blockers_created = transaction.execute(
            r#"
            UPDATE agent_run
            SET status = 'failed',
                wait_reason = NULL,
                wait_deadline_at = NULL,
                runtime_recovery_required = 0,
                execution_lease_owner = NULL,
                execution_lease_expires_at = NULL,
                last_error_code = 'accepted_input_outcome_unknown',
                manual_retry_allowed = 0,
                cancel_requested_at = COALESCE(cancel_requested_at, ?1),
                cancel_reason_code = COALESCE(
                    cancel_reason_code,
                    'accepted_input_outcome_unknown'
                ),
                ended_at = COALESCE(ended_at, ?1),
                version = version + 1,
                updated_at = ?1
            WHERE status = 'waiting'
              AND wait_reason = 'runtime_recovery'
              AND runtime_recovery_required = 1
              AND cancel_requested_at IS NULL
              AND EXISTS (
                  SELECT 1 FROM runtime_input_delivery
                  WHERE runtime_input_delivery.agent_run_id = agent_run.id
                    AND runtime_input_delivery.status = 'accepted'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM approval
                  JOIN action_execution ON action_execution.id = approval.action_id
                  WHERE action_execution.agent_run_id = agent_run.id
                    AND approval.status = 'pending'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM action_execution
                  WHERE action_execution.agent_run_id = agent_run.id
                    AND (
                        action_execution.status IN ('prepared', 'executing')
                        OR (
                            action_execution.status = 'unknown'
                            AND action_execution.unknown_disposition = 'active'
                        )
                    )
              )
              AND NOT EXISTS (
                  SELECT 1 FROM runtime_delivery_checkpoint
                  WHERE runtime_delivery_checkpoint.agent_run_id = agent_run.id
                    AND runtime_delivery_checkpoint.status IN ('pending', 'delivering', 'failed')
              )
              AND NOT EXISTS (
                  SELECT 1 FROM runtime_input_delivery
                  WHERE runtime_input_delivery.agent_run_id = agent_run.id
                    AND runtime_input_delivery.status IN ('prepared', 'delivery_unknown')
              )
            "#,
            [&now],
        )? as i64;
        transaction.execute(
            r#"
            UPDATE camp_message_delivery
            SET status = 'failed', failure_code = 'accepted_input_outcome_unknown',
                ended_at = ?1, version = version + 1, updated_at = ?1
            WHERE status = 'claimed'
              AND claimed_agent_run_id IN (
                  SELECT id FROM agent_run
                  WHERE status = 'failed'
                    AND last_error_code = 'accepted_input_outcome_unknown'
                    AND cancel_requested_at = ?1
              )
            "#,
            [&now],
        )?;
        // Recovery settles unknown input and cleanup independently. Retain the
        // current native target; losing a process does not invalidate its history.
        let summary = V2RecoverySummary {
            runs_waiting_for_recovery,
            accepted_input_recovery_blockers_created: accepted_input_recovery_blockers_created
                + lost_batches.len() as i64,
            actions_returned_to_prepared,
            actions_marked_unknown,
            intercepted_actions_failed_closed,
            action_approvals_cancelled,
            deliveries_returned_to_pending,
            authorization_deliveries_failed_closed,
            input_deliveries_marked_unknown,
        };
        if summary.runs_waiting_for_recovery != 0
            || summary.accepted_input_recovery_blockers_created != 0
            || summary.actions_returned_to_prepared != 0
            || summary.actions_marked_unknown != 0
            || summary.intercepted_actions_failed_closed != 0
            || summary.action_approvals_cancelled != 0
            || summary.deliveries_returned_to_pending != 0
            || summary.authorization_deliveries_failed_closed != 0
            || summary.input_deliveries_marked_unknown != 0
        {
            transaction.execute(
                r#"
                INSERT INTO event_log(
                    event_id, event_type, payload_json,
                    actor_type, actor_id, created_at
                ) VALUES (?1, 'runtime.v2_recovery_prepared', ?2,
                          'system', 'runtime-recovery-coordinator', ?3)
                "#,
                params![
                    Uuid::new_v4().to_string(),
                    serde_json::to_string(&summary)?,
                    now,
                ],
            )?;
        }
        transaction.commit()?;
        Ok(summary)
    }

    pub fn agent_id_aliases(&self) -> Result<BTreeMap<String, String>> {
        let mut statement = self.connection.prepare(
            "SELECT legacy_agent_id, current_agent_id FROM agent_id_alias ORDER BY legacy_agent_id",
        )?;
        Ok(statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?)
    }

    pub fn record_runtime_search_environment_generation(
        &mut self,
        generation: u64,
        captured_at: &str,
    ) -> Result<()> {
        let generation =
            i64::try_from(generation).context("Runtime Search Environment generation overflow")?;
        self.connection.execute(
            r#"
            INSERT INTO runtime_search_environment_state(
                singleton, generation, captured_at
            ) VALUES (1, ?1, ?2)
            ON CONFLICT(singleton) DO UPDATE SET
                generation = excluded.generation,
                captured_at = excluded.captured_at
            "#,
            params![generation, captured_at],
        )?;
        Ok(())
    }

    /// Allocate one additional independent built-in lead member (Pi 主助手) on a
    /// staged authority database. Fresh authority only ever allocates this single
    /// Pi lead member — no other built-in agents exist and none are rewritten,
    /// no Runtime binding is created, and the caller receives the newly
    /// allocated Agent ID directly so no display-name lookup is required.
    ///
    /// The profile stores the immutable [`BUILTIN_PI_PRIMARY_SLUG`] constant and
    /// leaves `handle` NULL, mirroring user-created profiles. Callers gate on a
    /// fresh decision, so the reserved slug is written exactly once.
    pub(crate) fn allocate_builtin_lead_member(&mut self) -> Result<String> {
        let now = chrono::Utc::now().to_rfc3339();
        let transaction = self.connection.transaction()?;
        let agent_id = crate::agent_identity::allocate_agent_id(&transaction)?;
        let member_order: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(member_order), -1) + 1 FROM agent_profile",
            [],
            |row| row.get(0),
        )?;
        transaction.execute(
            r#"
            INSERT INTO agent_profile (
                uuid, id, slug, handle, display_name, avatar_ref,
                team_role, professional_responsibilities, personality_traits_json,
                working_principles, growth_topic, default_capabilities_json,
                accent, runtime_enabled, profile_status, member_order,
                created_at, updated_at
            ) VALUES (
                ?1, ?2, ?5, NULL, 'Pi 主助手', NULL,
                '内置主助手',
                '负责把用户目标拆解为可执行的成员任务，跟踪执行结果并如实回报，不代替用户接受成果。',
                '[]',
                '先确认目标与边界，再派工；只报告已核实的结果。',
                '持续改进派工与验收流程。',
                '["task.create","task.update","agent_run.create","agent_run.retry","agent_run.cancel","member.call"]',
                '#5A6B7C', 0, 'present', ?3,
                ?4, ?4
            )
            "#,
            params![
                Uuid::new_v4().to_string(),
                agent_id,
                member_order,
                now,
                BUILTIN_PI_PRIMARY_SLUG
            ],
        )?;
        transaction.commit()?;
        Ok(agent_id)
    }
}

#[cfg(all(test, feature = "extended-tests"))]
mod tests {
    use super::*;

    #[test]
    fn current_schema_uses_delivery_first_multi_input_agent_runs() {
        let directory =
            std::env::temp_dir().join(format!("loom-v160-delivery-schema-{}", Uuid::new_v4()));
        let database = crate::test_support::fresh_schema_database_fast_at(&directory);
        assert!(baseline_schema_matches(database.connection()).unwrap());
        let marker = database
            .connection()
            .query_row(
                "SELECT contract_version, projection_schema_version FROM loom_data_contract WHERE singleton = 1",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .unwrap();
        assert_eq!(
            marker,
            (
                CURRENT_DATA_CONTRACT_VERSION.to_string(),
                CURRENT_PROJECTION_SCHEMA_VERSION
            )
        );
        let batch_contract: (i64, i64) = database
            .connection()
            .query_row(
                r#"
                SELECT
                    (SELECT [notnull] FROM pragma_table_info('agent_run')
                        WHERE name = 'camp_turn_id'),
                    (SELECT COUNT(*) FROM pragma_table_info('agent_run_input'))
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            batch_contract.0, 0,
            "CampTurn must be optional for new Runs"
        );
        assert!(
            batch_contract.1 >= 6,
            "ordered RunInput relation is missing"
        );
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    fn assert_schema_objects(
        connection: &Connection,
        object_type: &str,
        names: &[&str],
        should_exist: bool,
    ) {
        for name in names {
            let exists: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = ?1 AND name = ?2)",
                    params![object_type, name],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(exists, should_exist, "unexpected {object_type} {name}");
        }
    }

    fn assert_table_columns(
        connection: &Connection,
        table: &str,
        required: &[&str],
        forbidden: &[&str],
    ) {
        let columns = table_columns(connection, table).unwrap();
        for column in required {
            assert!(
                columns.iter().any(|candidate| candidate == column),
                "missing {table}.{column}"
            );
        }
        for column in forbidden {
            assert!(
                !columns.iter().any(|candidate| candidate == column),
                "legacy column remains: {table}.{column}"
            );
        }
    }

    fn assert_migrations_applied(connection: &Connection, versions: &[i64]) {
        for version in versions {
            let applied: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM schema_migration WHERE version = ?1)",
                    [version],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(applied, "migration {version} marker is missing");
        }
    }
    #[test]
    fn initialize_new_seeds_only_the_pi_lead_member() {
        let directory = std::env::temp_dir().join(format!("loom-pi-only-init-{}", Uuid::new_v4()));
        // The production directory lease owns initialization and reopening.
        let lease = crate::core_data_dir_lock::CoreDataDirLease::acquire(&directory).unwrap();
        let crate::database_admission::AdmissionAssessment::Initializable(ticket) =
            crate::database_admission::DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("fresh fixture directory must be initializable");
        };
        let database = Database::initialize_new(*ticket).unwrap();
        let member_count: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM agent_profile", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            member_count, 1,
            "a new authority must seed exactly one member"
        );
        let member = |database: &Database| -> (String, String, String) {
            database
                .connection()
                .query_row(
                    "SELECT id, slug, display_name FROM agent_profile",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap()
        };
        assert_eq!(
            member(&database),
            (
                "agent_5".to_string(),
                BUILTIN_PI_PRIMARY_SLUG.to_string(),
                "Pi 主助手".to_string(),
            ),
            "a new authority must seed only the Pi lead member"
        );
        let member_state = |database: &Database| -> (i64, i64, String) {
            database
                .connection()
                .query_row(
                    "SELECT member_order, runtime_enabled, profile_status FROM agent_profile",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap()
        };
        assert_eq!(
            member_state(&database),
            (0, 0, "present".to_string()),
            "the Pi lead member keeps the ordinary seeded state"
        );
        let next_ordinal: i64 = database
            .connection()
            .query_row(
                "SELECT next_value FROM agent_id_sequence WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(next_ordinal, 6, "the Pi lead member consumes ordinal 5");
        let camp_members: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM camp_member", [], |row| row.get(0))
            .unwrap();
        assert_eq!(camp_members, 0, "a new authority has no Camp membership");
        drop(database);

        let crate::database_admission::AdmissionAssessment::AdmittedExisting(ticket) =
            crate::database_admission::DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("the initialized authority must reopen as an existing authority");
        };
        let reopened = Database::open_admitted(*ticket).unwrap();
        let reopened_members: Vec<String> = {
            let connection = reopened.connection();
            let mut statement = connection
                .prepare("SELECT id FROM agent_profile ORDER BY member_order, id")
                .unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(
            reopened_members,
            vec!["agent_5".to_string()],
            "reopening must neither add nor repair built-in members"
        );
        drop(reopened);
        drop(lease);
        std::fs::remove_dir_all(directory).expect("temporary database should be removable");
    }

    // Historical sources have no mission_description table. Seed their literal
    // description directly rather than running the current Mission writer on
    // a schema that has not yet been admitted for current application use.

    #[test]
    fn builtin_lead_member_allocation_keeps_the_seeded_four_and_appends_one_member() {
        let directory =
            std::env::temp_dir().join(format!("loom-lead-member-test-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        let before: Vec<(String, i64)> = {
            let connection = database.connection();
            let mut statement = connection
                .prepare("SELECT id, member_order FROM agent_profile ORDER BY member_order, id")
                .unwrap();
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(
            before,
            vec![
                ("agent_1".to_string(), 0),
                ("agent_2".to_string(), 1),
                ("agent_3".to_string(), 2),
                ("agent_4".to_string(), 3),
            ]
        );
        let next_ordinal_before: i64 = database
            .connection()
            .query_row(
                "SELECT next_value FROM agent_id_sequence WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();

        let agent_id = database.allocate_builtin_lead_member().unwrap();

        assert_eq!(agent_id, format_agent_id(next_ordinal_before).unwrap());
        assert!(!before.iter().any(|(id, _)| *id == agent_id));
        let member: (String, String, i64, Option<String>, i64, String) = database
            .connection()
            .query_row(
                r#"
                SELECT display_name, team_role, member_order, handle, runtime_enabled,
                       profile_status
                FROM agent_profile WHERE id = ?1
                "#,
                [&agent_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            member,
            (
                "Pi 主助手".to_string(),
                "内置主助手".to_string(),
                4,
                None,
                0,
                "present".to_string(),
            )
        );
        let runtime_bindings: i64 = database
            .connection()
            .query_row(
                r#"
                SELECT COUNT(*) FROM agent_profile
                WHERE id = ?1 AND (selected_runtime_adapter_kind IS NOT NULL
                    OR default_runtime_installation_id IS NOT NULL
                    OR default_model_selection_json IS NOT NULL
                    OR default_permission_config_json IS NOT NULL)
                "#,
                [&agent_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(runtime_bindings, 0);
        let profile_count: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM agent_profile", [], |row| row.get(0))
            .unwrap();
        assert_eq!(profile_count, 5);
        let next_ordinal_after: i64 = database
            .connection()
            .query_row(
                "SELECT next_value FROM agent_id_sequence WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(next_ordinal_after, next_ordinal_before + 1);

        drop(database);
        std::fs::remove_dir_all(directory).expect("temporary database should be removable");
    }

    #[test]
    fn builtin_lead_member_slug_does_not_collide_with_an_existing_custom_profile() {
        let directory =
            std::env::temp_dir().join(format!("loom-lead-member-slug-test-{}", Uuid::new_v4()));
        let mut database = crate::test_support::fresh_schema_database_fast_at(&directory);
        // Mirrors the user-create path (agent_profile::create_profile), which
        // stores the allocated Agent ID as the immutable slug.
        let custom_id = {
            let transaction = database.connection_mut().transaction().unwrap();
            let custom_id = crate::agent_identity::allocate_agent_id(&transaction).unwrap();
            transaction
                .execute(
                    r#"
                    INSERT INTO agent_profile(
                        uuid, id, slug, handle, display_name, avatar_ref,
                        team_role, professional_responsibilities, personality_traits_json,
                        working_principles, growth_topic,
                        default_capabilities_json, accent,
                        runtime_enabled, visual_state_json, profile_status, member_order, version,
                        created_at, updated_at, archived_at
                    ) VALUES (
                        ?1, ?2, ?2, NULL, '自定义成员', NULL,
                        '工程师', '负责自定义实现。', '[]',
                        '', '',
                        '[]', '',
                        0, '{}', 'present', 4, 1,
                        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL
                    )
                    "#,
                    params![Uuid::new_v4().to_string(), custom_id],
                )
                .unwrap();
            transaction.commit().unwrap();
            custom_id
        };

        let lead_id = database.allocate_builtin_lead_member().unwrap();

        assert_ne!(lead_id, custom_id);
        let lead: (String, Option<String>) = database
            .connection()
            .query_row(
                "SELECT slug, handle FROM agent_profile WHERE id = ?1",
                [&lead_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(lead, (BUILTIN_PI_PRIMARY_SLUG.to_string(), None));
        let custom: (String, Option<String>) = database
            .connection()
            .query_row(
                "SELECT slug, handle FROM agent_profile WHERE id = ?1",
                [&custom_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(custom, (custom_id.clone(), None));
        let distinct_slugs: i64 = database
            .connection()
            .query_row(
                "SELECT COUNT(DISTINCT slug) FROM agent_profile",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let profile_count: i64 = database
            .connection()
            .query_row("SELECT COUNT(*) FROM agent_profile", [], |row| row.get(0))
            .unwrap();
        assert_eq!(distinct_slugs, profile_count);

        drop(database);
        std::fs::remove_dir_all(directory).expect("temporary database should be removable");
    }

    #[test]
    fn current_schema_contains_required_contract_objects() {
        let directory =
            std::env::temp_dir().join(format!("loom-current-schema-test-{}", Uuid::new_v4()));
        let database = crate::test_support::fresh_schema_database_fast_at(&directory);
        let connection = database.connection();

        assert_schema_objects(
            connection,
            "table",
            &[
                "runtime_common_environment",
                "member_environment_inheritance",
                "web_pasted_text_attachment",
                "team",
                "creation_preferences",
                "thread_team_bootstrap",
                "loom_plan",
                "loom_task",
                "loom_dependency",
                "loom_claim",
                "loom_candidate",
                "execution_node",
                "execution_node_cli",
                "node_dispatch",
                "node_dispatch_output",
                "node_run_credential",
                "member_capability_item",
                "member_capability_choice",
                "member_capability_tool_claim",
            ],
            true,
        );

        assert_migrations_applied(connection, &[BASELINE_LEDGER_VERSION]);
        for table in [
            "adapter_installation",
            "agent_profile",
            "skill_group_assignment",
            "skill_projection_observation",
        ] {
            let schema: String = connection
                .query_row(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(
                schema.contains(if table.starts_with("skill_") {
                    "'cursor'"
                } else {
                    "'cursor-agent'"
                }),
                "{table} does not admit the Cursor catalog identity"
            );
            assert!(
                schema.contains(if table.starts_with("skill_") {
                    "'kimi'"
                } else {
                    "'kimi-code-cli'"
                }),
                "{table} does not admit the Kimi catalog identity"
            );
        }
        assert_schema_objects(
            connection,
            "table",
            &[
                "message_delivery",
                "message_delivery_attempt",
                "message_delivery_retry",
                "context_manifest",
                "runtime_input_delivery",
                "runtime_usage_collection_state",
                "runtime_usage_run_summary",
                "runtime_usage_hourly",
                "runtime_cost_reconciliation_bucket",
                "runtime_usage_checkpoint",
                "skill_projection_run_registration",
                "camp_attachment_view",
                "camp_attachment_view_entry",
                "camp_attachment_view_operation",
                "camp_attachment_view_operation_entry",
                "camp_attachment_publication_resolution",
                "automation",
                "automation_run",
                "automation_notification_delivery",
                "mission",
                "mission_activity",
                "mission_start",
                "mission_pr",
                "mission_execution_host",
                "mission_workspace",
                "task_preference",
            ],
            true,
        );
        let legacy_objects = [
            "camp_summary",
            "camp_summary_frontier",
            "context_compaction_attempt",
            "context_compaction_waiter",
            "context_summary_config",
            "camp_summary_fts",
            "message_delivery_context_manifest",
            "monitoring_collection_state",
            "monitoring_run_enrollment",
            "runtime_usage_raw_observation",
        ];
        assert_schema_objects(connection, "table", &legacy_objects, false);
        assert_schema_objects(connection, "view", &legacy_objects, false);
        assert_schema_objects(
            connection,
            "index",
            &[
                "message_delivery_gather_capture_source_idx",
                "message_delivery_projection_gate_idx",
                "camp_attachment_publication_revision_unique",
                "camp_attachment_publication_writer_intent_idx",
                "message_attachment_runtime_projection_idx",
                "automation_due_idx",
                "automation_run_occurrence_unique",
                "automation_run_active_idx",
                "automation_run_history_idx",
                "automation_notification_claim_idx",
                "camp_turn_automation_run_unique",
                "camp_navigation_window_idx",
                "agent_run_navigation_active_idx",
                "agent_run_navigation_legacy_active_idx",
            ],
            true,
        );

        assert_table_columns(
            connection,
            "conversation",
            &["last_accepted_public_boundary_sequence"],
            &["native_read_through_camp_message_sequence"],
        );
        assert_table_columns(
            connection,
            "context_manifest",
            &[
                "previous_accepted_public_boundary_sequence",
                "context_delivery_profile_version",
                "context_delivery_profile_json",
                "context_delivery_profile_digest",
                "originating_public_user_message_ref_json",
                "recent_message_refs_json",
                "omitted_message_count",
                "omitted_message_sequence_start",
                "omitted_message_sequence_end",
                "shared_message_evidence_json",
                "shared_message_evidence_digest",
                "run_fact_payload_json",
                "run_fact_refs_json",
                "run_fact_digest",
            ],
            &["camp_summary_ids_json", "coverage_baseline_sequence"],
        );
        assert_table_columns(
            connection,
            "camp_message",
            &[
                "structured_content_json",
                "effective_recipient_ids_json",
                "recipient_set_digest",
                "recipient_presentation_json",
                "source_operation_id",
            ],
            &[],
        );
        assert_table_columns(
            connection,
            "camp",
            &["activation_state"],
            &["status", "archived_at"],
        );
        assert_table_columns(
            connection,
            "agent_run",
            &[
                "runtime_observed_model_id",
                "claim_previous_public_boundary_sequence",
                "claim_has_additional_public_messages",
            ],
            &[],
        );
        assert_table_columns(connection, "task", &[], &["version"]);
        assert_table_columns(connection, "agent_run", &[], &["task_version_at_admission"]);
        assert_table_columns(
            connection,
            "agent_run_input",
            &["context_manifest_version", "default_recipient_display_name"],
            &[],
        );
        assert_table_columns(connection, "camp_turn", &["automation_run_id"], &[]);
        assert_table_columns(
            connection,
            "skill_projection_observation",
            &["operation_id", "entry_identity"],
            &[],
        );
        assert_table_columns(
            connection,
            "skill_projection_run_registration",
            &[
                "agent_run_id",
                "execution_epoch",
                "execution_root",
                "root_identity",
                "registered_at",
            ],
            &[],
        );
        assert_table_columns(
            connection,
            "camp_attachment_view",
            &[
                "catalog_revision",
                "semantic_catalog_digest",
                "semantic_revision",
                "resolved_revision",
                "resolution_digest",
            ],
            &[],
        );
        assert_table_columns(
            connection,
            "camp_attachment_view_operation",
            &[
                "source_kind",
                "camp_message_id",
                "semantic_revision",
                "resolution_state",
                "resolution_ledger_digest",
                "terminal_failure_code",
            ],
            &[],
        );
        assert_table_columns(
            connection,
            "message_attachment",
            &[
                "runtime_projection_state",
                "publication_operation_id",
                "publication_semantic_revision",
            ],
            &[],
        );
        assert_table_columns(
            connection,
            "message_delivery",
            &["pre_dispatch_gate", "projection_operation_id"],
            &["task_version_at_admission"],
        );
        assert_table_columns(
            connection,
            "camp_attachment_view_entry",
            &["published_catalog_revision"],
            &[],
        );
        assert_schema_objects(
            connection,
            "index",
            &[
                "skill_projection_operation_unique",
                "skill_projection_run_registration_root_idx",
            ],
            true,
        );
        assert_schema_objects(
            connection,
            "trigger",
            &[
                "context_manifest_v40_only_insert",
                "context_manifest_version_immutable",
                "agent_run_input_v40_only_insert",
                "agent_run_input_context_projection_immutable",
                "runtime_input_delivery_attachment_auth_insert",
                "camp_attachment_view_camp_insert",
                "automation_run_snapshot_immutable",
                "automation_run_terminal_immutable",
                "camp_turn_automation_run_insert_valid",
                "camp_turn_automation_run_immutable",
                "automation_run_dispatch_link_valid",
                "camp_navigation_event_insert",
                "camp_navigation_event_sequence",
            ],
            true,
        );
        assert_schema_objects(
            connection,
            "trigger",
            &[
                "context_manifest_v20_only_insert",
                "context_manifest_v21_only_insert",
                "context_manifest_v29_only_insert",
                "agent_run_input_v29_only_insert",
                "context_manifest_v32_only_insert",
                "agent_run_input_v32_only_insert",
            ],
            false,
        );

        let manifest_schema: String = connection
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'context_manifest'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(manifest_schema.contains("formatter_version = 20"));
        assert!(manifest_schema.contains("message_projection_audience TEXT NOT NULL"));
        assert!(baseline_schema_matches(connection).unwrap());
        const MESSAGE_QUOTE_OWNER_TABLES: [&str; 8] = [
            "camp_composer_draft",
            "pending_camp_input",
            "pending_input_edit_session",
            "camp_message",
            "single_chat_composer_draft",
            "single_chat_pending_input",
            "single_chat_pending_input_edit_session",
            "conversation_message",
        ];
        for table in MESSAGE_QUOTE_OWNER_TABLES {
            let default: String = connection
                .query_row(
                    "SELECT dflt_value FROM pragma_table_info(?1) WHERE name='quotes_json'",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(default, "'[]'", "{table}");
        }
        assert!(manifest_schema.contains(
            "CHECK(context_delivery_profile_version IN (4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16))"
        ));
        assert!(manifest_schema.contains("collaboration_state_included INTEGER NOT NULL"));
        let delivery_schema: String = connection
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_input_delivery'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(delivery_schema.contains("CHECK(bootstrap_redelivery_envelope_version = 2)"));
        assert!(delivery_schema.contains("CHECK(bootstrap_redelivery_formatter_version = 2)"));

        let contract: (String, i64) = connection
            .query_row(
                "SELECT contract_version, projection_schema_version FROM loom_data_contract WHERE singleton = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            contract,
            (
                CURRENT_DATA_CONTRACT_VERSION.to_string(),
                CURRENT_PROJECTION_SCHEMA_VERSION
            )
        );
        let foreign_key_violations: i64 = connection
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(foreign_key_violations, 0);

        let structured_content_error = connection
            .execute(
                "INSERT INTO camp_message(id, structured_content_json) VALUES ('null-content', NULL)",
                [],
            )
            .expect_err("CampMessage without Structured Content must be rejected");
        assert!(
            structured_content_error
                .to_string()
                .contains("CampMessage Structured Content is required")
        );
        let runtime_error = connection
            .execute(
                "UPDATE agent_profile SET selected_runtime_adapter_kind = 'codex-cli' WHERE id = 'agent_1'",
                [],
            )
            .expect_err("partial Member Runtime Configuration must be rejected");
        assert!(
            runtime_error
                .to_string()
                .contains("Member Runtime Configuration must be complete or absent")
        );

        connection
            .execute(
                r#"
                INSERT INTO camp(
                    id, title, project_binding_kind, project_path, created_at, updated_at
                ) VALUES (
                    'current-default-active', 'Existing creation', 'quick_chat', '/quick-chat',
                    '2026-08-09T00:00:00Z', '2026-08-09T00:00:00Z'
                )
                "#,
                [],
            )
            .unwrap();
        let activation_state: String = connection
            .query_row(
                "SELECT activation_state FROM camp WHERE id = 'current-default-active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(activation_state, "active");
        assert!(
            connection
                .execute(
                    "UPDATE camp SET activation_state = 'unknown' WHERE id = 'current-default-active'",
                    [],
                )
                .is_err()
        );

        drop(database);
        std::fs::remove_dir_all(directory).expect("temporary database should be removable");
    }
}

#[cfg(test)]
mod baseline_contract_tests {
    use super::*;

    fn baseline_connection() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(BASELINE_SCHEMA_SQL).unwrap();
        connection.execute_batch(BASELINE_SEEDS_SQL).unwrap();
        connection
            .execute(
                r#"
                INSERT INTO execution_node(
                    node_id, display_name, role, os, arch, token_digest,
                    paired_at, revoked_at, last_heartbeat
                ) VALUES(
                    (SELECT id FROM mission_execution_host WHERE singleton=1),
                    '本机', 'local', ?1, ?2, NULL, ?3, NULL, ?3
                )
                "#,
                rusqlite::params![
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ],
            )
            .unwrap();
        connection
    }

    fn object_count(connection: &Connection, object_type: &str) -> i64 {
        connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = ?1 AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
                [object_type],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn baseline_schema_has_exact_object_counts() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(BASELINE_SCHEMA_SQL).unwrap();
        assert_eq!(object_count(&connection, "table"), 223);
        assert_eq!(object_count(&connection, "index"), 234);
        assert_eq!(object_count(&connection, "trigger"), 131);
        assert_eq!(object_count(&connection, "view"), 3);
    }

    #[test]
    fn baseline_seeds_leave_one_receipt_and_current_contract() {
        let connection = baseline_connection();
        let (rows, version): (i64, i64) = connection
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(version), 0) FROM schema_migration",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((rows, version), (1, BASELINE_LEDGER_VERSION));
        let marker: (String, i64, String) = connection
            .query_row(
                "SELECT contract_version, projection_schema_version, classifier_version
                 FROM loom_data_contract WHERE singleton = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            marker,
            ("v1.72".to_string(), 189, "activity-v4".to_string())
        );
        let hosts: i64 = connection
            .query_row("SELECT COUNT(*) FROM mission_execution_host", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(hosts, 1);
        let local_nodes: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM execution_node WHERE role = 'local' AND os = ?1 AND arch = ?2",
                rusqlite::params![std::env::consts::OS, std::env::consts::ARCH],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(local_nodes, 1);
        let sequence: i64 = connection
            .query_row(
                "SELECT next_value FROM agent_id_sequence WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(sequence, 5);
        assert!(matches!(
            classify_database_contract(&connection).unwrap(),
            DatabaseContractClassification::Current(_)
        ));
        assert!(baseline_schema_matches(&connection).unwrap());
    }

    #[test]
    fn reopen_preserves_every_schema_object_and_writes_nothing() {
        let connection = baseline_connection();
        let before = schema_objects(&connection).unwrap();
        let changes = connection.total_changes();
        let current = classify_database_contract(&connection).unwrap();
        assert!(matches!(
            current,
            DatabaseContractClassification::Current(_)
        ));
        assert!(baseline_schema_matches(&connection).unwrap());
        assert_eq!(connection.total_changes(), changes);
        assert_eq!(schema_objects(&connection).unwrap(), before);
    }

    #[test]
    fn old_187_188_versionless_and_future_are_refused_without_writes() {
        for projection in [187_i64, 188] {
            let connection = baseline_connection();
            connection
                .execute(
                    "UPDATE loom_data_contract SET projection_schema_version = ?1 WHERE singleton = 1",
                    [projection],
                )
                .unwrap();
            let changes = connection.total_changes();
            match classify_database_contract(&connection).unwrap() {
                DatabaseContractClassification::Unknown(Some(marker)) => {
                    assert_eq!(marker.projection_schema_version, projection)
                }
                other => panic!("old projection {projection} was not refused: {other:?}"),
            }
            assert_eq!(connection.total_changes(), changes);
        }
        let future = baseline_connection();
        future
            .execute(
                "UPDATE loom_data_contract SET projection_schema_version = 190 WHERE singleton = 1",
                [],
            )
            .unwrap();
        assert!(matches!(
            classify_database_contract(&future).unwrap(),
            DatabaseContractClassification::Unknown(Some(_))
        ));
        let versionless = baseline_connection();
        versionless
            .execute("DELETE FROM loom_data_contract", [])
            .unwrap();
        assert_eq!(
            classify_database_contract(&versionless).unwrap(),
            DatabaseContractClassification::Unknown(None)
        );
        let no_ledger = baseline_connection();
        no_ledger
            .execute("DELETE FROM schema_migration", [])
            .unwrap();
        assert!(matches!(
            classify_database_contract(&no_ledger).unwrap(),
            DatabaseContractClassification::Unknown(Some(_))
        ));
    }

    #[test]
    fn corrupt_or_drifted_schema_is_refused() {
        let missing_trigger = baseline_connection();
        missing_trigger
            .execute_batch("DROP TRIGGER agent_profile_fast_revision_insert;")
            .unwrap();
        assert!(matches!(
            classify_database_contract(&missing_trigger).unwrap(),
            DatabaseContractClassification::Unknown(Some(_))
        ));
        assert!(!baseline_schema_matches(&missing_trigger).unwrap());
        let missing_table = baseline_connection();
        missing_table
            .execute_batch("DROP TABLE notification_episode;")
            .unwrap();
        assert!(matches!(
            classify_database_contract(&missing_table).unwrap(),
            DatabaseContractClassification::Unknown(Some(_))
        ));
    }

    fn baseline_file(dir: &std::path::Path, projection: i64) -> std::path::PathBuf {
        // Same Windows rule as `scratch_dir`: a fixture directory that the lease
        // later admits must already satisfy the private-storage DACL contract.
        crate::platform::private_storage::prepare_private_directory(dir).unwrap();
        let path = dir.join("loom.sqlite");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(BASELINE_SCHEMA_SQL).unwrap();
        connection.execute_batch(BASELINE_SEEDS_SQL).unwrap();
        connection
            .execute(
                r#"
                INSERT INTO execution_node(
                    node_id, display_name, role, os, arch, token_digest,
                    paired_at, revoked_at, last_heartbeat
                ) VALUES(
                    (SELECT id FROM mission_execution_host WHERE singleton=1),
                    '本机', 'local', ?1, ?2, NULL, ?3, NULL, ?3
                )
                "#,
                rusqlite::params![
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE loom_data_contract SET projection_schema_version = ?1 WHERE singleton = 1",
                [projection],
            )
            .unwrap();
        path
    }

    fn sha256_of(path: &std::path::Path) -> String {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(std::fs::read(path).unwrap()))
    }

    fn dir_entries(dir: &std::path::Path) -> Vec<String> {
        let mut entries = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        entries.sort();
        entries
    }

    fn scratch_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("loom-baseline-{name}-{}", uuid::Uuid::new_v4()));
        // Windows creates the leaf with a protected DACL and later admission
        // verifies it; `create_dir_all` would produce an inherited-ACL directory
        // that the private-storage contract rejects.
        crate::platform::private_storage::prepare_private_directory(&dir).unwrap();
        dir
    }

    #[test]
    fn initialized_baseline_reopens_and_preserves_business_data_and_seeds() {
        use crate::{
            core_data_dir_lock::CoreDataDirLease,
            database_admission::{AdmissionAssessment, DatabaseAdmission},
        };
        let dir = scratch_dir("restart");
        let lease = CoreDataDirLease::acquire(&dir).unwrap();
        let AdmissionAssessment::Initializable(ticket) = DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("new directory must be initializable");
        };
        let mut database = Database::initialize_new(*ticket).unwrap();
        crate::compaction::reconcile_detector_policies(
            &mut database,
            &crate::compaction::DesiredCompactionDetectorPolicies::from_process_environment(),
        )
        .unwrap();
        database.connection().execute_batch(
            "INSERT INTO camp(id,title,project_binding_kind,project_path,created_at,updated_at)
             VALUES('baseline-restart-camp','keep this title','quick_chat','','2026-12-06T00:00:00Z','2026-12-06T00:00:00Z');",
        ).unwrap();
        assert_eq!(
            database
                .connection()
                .query_row(
                    "SELECT COUNT(*) FROM agent_profile WHERE slug='loom-builtin-pi-primary'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            1
        );
        assert_eq!(
            database
                .connection()
                .query_row(
                    "SELECT COUNT(*) FROM compaction_detector_policy",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            11
        );
        drop(database);
        let AdmissionAssessment::AdmittedExisting(ticket) =
            DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("current baseline must reopen without migration");
        };
        let reopened = Database::open_admitted(*ticket).unwrap();
        assert_eq!(
            reopened
                .connection()
                .query_row(
                    "SELECT title FROM camp WHERE id='baseline-restart-camp'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
            "keep this title"
        );
        assert_eq!(
            reopened
                .connection()
                .query_row(
                    "SELECT next_value FROM agent_id_sequence WHERE singleton=1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            6
        );
        assert!(baseline_ledger_matches(reopened.connection()).unwrap());
        assert_eq!(reopened.connection().query_row(
            "SELECT COUNT(*) FROM member_toolbox_skill WHERE agent_id=(SELECT id FROM agent_profile WHERE slug='loom-builtin-pi-primary')",
            [], |row| row.get::<_, i64>(0),
        ).unwrap(), 1);
        drop(reopened);
        drop(lease);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refusal_keeps_file_bytes_and_creates_no_backup() {
        for projection in [187_i64, 188, 190] {
            let dir = scratch_dir("refusal");
            let path = baseline_file(&dir, projection);
            let before = sha256_of(&path);
            let entries = dir_entries(&dir);
            let refused = Database::open(&dir);
            assert!(refused.is_err(), "projection {projection} must be refused");
            assert_eq!(
                sha256_of(&path),
                before,
                "projection {projection} bytes changed"
            );
            assert_eq!(
                dir_entries(&dir),
                entries,
                "refusal created or removed files"
            );
            assert!(
                !dir_entries(&dir).iter().any(|entry| {
                    entry.ends_with("-wal")
                        || entry.ends_with("-shm")
                        || entry.ends_with("-journal")
                }),
                "refusal left journal or backup artifacts"
            );
            std::fs::remove_dir_all(dir).ok();
        }
    }

    #[test]
    fn legacy_wal_refusal_preserves_main_wal_and_shared_memory_bytes() {
        let dir = scratch_dir("wal-refusal");
        let path = baseline_file(&dir, 188);
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
            UPDATE loom_data_contract SET updated_at='old-wal-fixture' WHERE singleton=1;",
            )
            .unwrap();
        let paths = [
            path.clone(),
            PathBuf::from(format!("{}-wal", path.display())),
            PathBuf::from(format!("{}-shm", path.display())),
        ];
        let before = paths
            .iter()
            .map(|path| std::fs::read(path).unwrap())
            .collect::<Vec<_>>();
        let lease = crate::core_data_dir_lock::CoreDataDirLease::acquire(&dir).unwrap();
        // The lease creates the lock entry; snapshot after it so only refusal
        // side effects are compared.
        let entries = dir_entries(&dir);
        assert!(matches!(
            crate::database_admission::DatabaseAdmission::assess(&lease).unwrap(),
            crate::database_admission::AdmissionAssessment::Blocked(_)
        ));
        assert!(Database::open(&dir).is_err());
        assert_eq!(
            paths
                .iter()
                .map(|path| std::fs::read(path).unwrap())
                .collect::<Vec<_>>(),
            before
        );
        assert_eq!(
            dir_entries(&dir),
            entries,
            "refusal created or removed files"
        );
        drop(lease);
        drop(writer);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn foreign_authority_is_refused_without_creating_the_loom_authority() {
        let dir = scratch_dir("foreign");
        let path = dir.join("foreign.sqlite");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(BASELINE_SCHEMA_SQL).unwrap();
        connection.execute_batch(BASELINE_SEEDS_SQL).unwrap();
        drop(connection);
        let before = sha256_of(&path);
        let entries = dir_entries(&dir);
        let refused = Database::open(&dir);
        assert!(
            refused.is_err(),
            "a foreign authority must be refused even when its schema matches the baseline"
        );
        assert_eq!(sha256_of(&path), before, "foreign authority bytes changed");
        assert_eq!(
            dir_entries(&dir),
            entries,
            "refusal created or removed files"
        );
        assert!(
            !dir.join(AUTHORITY_MAIN_FILE_NAME).exists(),
            "refusal created the LOOM authority next to foreign data"
        );
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn unmarked_directory_with_unrelated_content_is_refused() {
        let dir = scratch_dir("unmarked-dir");
        crate::platform::private_storage::prepare_private_directory(&dir.join("notes")).unwrap();
        std::fs::write(dir.join("notes.txt"), b"foreign notes").unwrap();
        let entries = dir_entries(&dir);
        let refused = Database::open(&dir);
        assert!(
            refused.is_err(),
            "an unmarked non-empty directory is never adopted"
        );
        assert_eq!(
            dir_entries(&dir),
            entries,
            "refusal created or removed files"
        );
        assert!(!dir.join(AUTHORITY_MAIN_FILE_NAME).exists());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn corrupt_authority_is_refused_untouched() {
        let dir = scratch_dir("corrupt");
        let path = dir.join("loom.sqlite");
        std::fs::write(&path, b"not a sqlite database").unwrap();
        let before = sha256_of(&path);
        let refused = Database::open(&dir);
        assert!(refused.is_err(), "corrupt authority must be refused");
        assert_eq!(sha256_of(&path), before, "corrupt refusal changed bytes");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn baseline_schema_comparison_detects_column_drift() {
        let connection = baseline_connection();
        assert!(baseline_schema_matches(&connection).unwrap());
        connection
            .execute_batch("ALTER TABLE agent_profile ADD COLUMN unexpected_drift TEXT;")
            .unwrap();
        assert!(!baseline_schema_matches(&connection).unwrap());
    }
}
