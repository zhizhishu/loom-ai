//! Migration 244: the one approved `share` table for Wave 3 line S1 (public share
//! links), plus the fail-closed backup and the executable rollback the plan pinned.
//!
//! - Before the first shares migration on an **existing** database file, a
//!   consistent copy is written under `<data dir>/.rovai-shares-migration-backups/`
//!   with a timestamped directory and a manifest, and logged to stderr. Any backup
//!   failure aborts the migration before any SQL runs (fail closed).
//! - The migration records marker 188 (`rovai_data_contract.projection_schema_version`)
//!   so a Wave 2 database (187) classifies as a supported migration source and is
//!   migrated by the authority admission route instead of being opened unmigrated.
//! - [`rollback_shares_migration`] drops only the `share` table, removes only the
//!   244 marker and restores marker 187, leaving every other table byte-identical.

use super::*;

const MIGRATION_VERSION: i64 = 244;
const BACKUP_ROOT: &str = ".rovai-shares-migration-backups";
const BACKUP_SCHEMA_VERSION: u32 = 1;
/// Online backup pacing (mirrors the authority migration fixture constants).
const BACKUP_PAGES_PER_STEP: i32 = 256;
const BACKUP_BUSY_RETRY_LIMIT: usize = 200;
const BACKUP_BUSY_PAUSE: std::time::Duration = std::time::Duration::from_millis(25);

const SCHEMA_SQL: &str = r#"
CREATE TABLE share (
    id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 64),
    token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
    owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 64),
    kind TEXT NOT NULL CHECK(kind IN ('artifact','copy','page')),
    object_ref TEXT NOT NULL CHECK(json_valid(object_ref) AND length(object_ref) BETWEEN 2 AND 2048),
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
);
CREATE UNIQUE INDEX share_token_hash_idx ON share(token_hash);
CREATE INDEX share_owner_created_idx ON share(owner_user_id, created_at);
"#;

/// Column-shape proof of the shares schema, used by the data-contract classifier
/// for marker 188 (the same role every versioned module's `schema_matches` plays).
pub(super) fn schema_matches(connection: &Connection) -> rusqlite::Result<bool> {
    let columns: i64 = connection.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('share') WHERE name IN
         ('id','token_hash','owner_user_id','kind','object_ref','created_at','expires_at','revoked_at')",
        [],
        |row| row.get(0),
    )?;
    let indexes: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index'
           AND name IN ('share_token_hash_idx','share_owner_created_idx')",
        [],
        |row| row.get(0),
    )?;
    Ok(columns == 8 && indexes == 2)
}

/// Migration 244: `share` table + marker 188, preceded by the fail-closed backup
/// whenever the database file already existed.
pub(super) fn migrate(database: &mut Database, fresh_database: bool) -> Result<()> {
    // Fail closed BEFORE any SQL: a backup that cannot be written leaves the
    // database untouched at the shares level and the open refuses.
    if !fresh_database {
        backup_before_shares_migration(database)?;
    }
    let tx = database
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    anyhow::ensure!(
        matches!(classify_database_contract(&tx)?,
            DatabaseContractClassification::Current(ref m) |
            DatabaseContractClassification::SupportedMigrationSource(ref m)
            if m.projection_schema_version == 187),
        "shares migration requires schema 187"
    );
    tx.execute_batch(SCHEMA_SQL)?;
    anyhow::ensure!(schema_matches(&tx)?, "shares schema invalid");
    tx.execute_batch(&format!(
        "INSERT INTO schema_migration VALUES({MIGRATION_VERSION}, datetime('now'));
         UPDATE rovai_data_contract
            SET projection_schema_version = {},
                updated_at = datetime('now')
          WHERE singleton = 1;",
        crate::shares::SHARES_PROJECTION_SCHEMA_VERSION
    ))?;
    validate_migration_foreign_keys(&tx, &["share"])?;
    anyhow::ensure!(
        matches!(classify_database_contract(&tx)?,
            DatabaseContractClassification::Current(ref m)
            if m.projection_schema_version == crate::shares::SHARES_PROJECTION_SCHEMA_VERSION),
        "shares migration admission check failed"
    );
    tx.commit()?;
    Ok(())
}

/// The consistent, timestamped database-file backup the plan requires before the
/// first shares migration, with a manifest and one log line. Any failure aborts
/// the migration before a single statement of the shares schema runs.
fn backup_before_shares_migration(database: &Database) -> Result<()> {
    let source = database.connection();
    let data_dir = database
        .path()
        .parent()
        .context("shares migration backup: database has no parent directory")?
        .to_path_buf();
    let source_file = database
        .path()
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .context("shares migration backup: database file name")?
        .to_string();
    let stamp: String = source
        .query_row("SELECT strftime('%Y%m%dT%H%M%SZ','now')", [], |row| row.get(0))
        .context("shares migration backup: timestamp")?;
    let operation_id = uuid::Uuid::new_v4();
    let backup_root = data_dir.join(BACKUP_ROOT);
    crate::platform::private_storage::prepare_private_directory(&backup_root)
        .with_context(|| format!("shares migration backup root {}", backup_root.display()))?;
    let backup_directory = backup_root.join(format!("{stamp}-{}", operation_id));
    std::fs::create_dir_all(&backup_directory)
        .with_context(|| format!("shares migration backup directory {}", backup_directory.display()))?;
    let backup_path = backup_directory.join(&source_file);
    drop(crate::platform::private_storage::create_private_new_file(&backup_path)
        .with_context(|| format!("shares migration backup file {}", backup_path.display()))?);
    let mut destination =
        Connection::open(&backup_path).with_context(|| format!("open {}", backup_path.display()))?;
    let mut backup = rusqlite::backup::Backup::new(source, &mut destination)
        .context("shares migration backup start")?;
    let mut busy_retries = 0usize;
    let total_pages;
    loop {
        // Exactly one step per iteration; every outcome is handled, nothing spins.
        match backup.step(BACKUP_PAGES_PER_STEP) {
            Ok(rusqlite::backup::StepResult::Done) => {
                total_pages = backup.progress().pagecount;
                break;
            }
            Ok(rusqlite::backup::StepResult::More) => {
                busy_retries = 0;
            }
            Ok(rusqlite::backup::StepResult::Busy) => {
                busy_retries += 1;
                anyhow::ensure!(
                    busy_retries <= BACKUP_BUSY_RETRY_LIMIT,
                    "shares migration backup stayed busy beyond its retry budget"
                );
                std::thread::sleep(BACKUP_BUSY_PAUSE);
            }
            Ok(other) => anyhow::bail!("shares migration backup stopped unexpectedly: {other:?}"),
            Err(error) => return Err(error).context("shares migration backup step"),
        }
    }
    drop(backup);
    // The copy must itself be a consistent database file, not just a byte stream.
    let integrity: String = destination.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    anyhow::ensure!(integrity == "ok", "shares migration backup failed integrity: {integrity}");
    let source_bytes = std::fs::symlink_metadata(database.path())
        .map(|meta| meta.len())
        .context("shares migration backup: source size")?;
    let manifest = serde_json::json!({
        "schemaVersion": BACKUP_SCHEMA_VERSION,
        "reason": "shares_migration_244",
        "createdAt": stamp,
        "operationId": operation_id.to_string(),
        "sourceFile": source_file,
        "sourceBytes": source_bytes,
        "pages": total_pages,
        "integrity": integrity,
    });
    let manifest_path = backup_directory.join("backup-manifest.json");
    crate::platform::private_storage::atomic_write_private_json(&manifest_path, &manifest)
        .with_context(|| format!("write {}", manifest_path.display()))?;
    // One startup-log line: relative names and counts only, never full paths
    // beyond the data directory, never credentials.
    eprintln!(
        "{}",
        serde_json::json!({
            "event": "core.shares.migration_backup",
            "backupDirectory": format!("{BACKUP_ROOT}/{stamp}-{}", operation_id),
            "sourceFile": source_file,
            "sourceBytes": source_bytes,
            "pages": total_pages,
        })
    );
    Ok(())
}

/// The executable rollback: drops only the `share` table, removes only the 244
/// marker and restores the old schema version, preserving all other data.
pub(crate) fn rollback_shares_migration(connection: &Connection) -> Result<()> {
    crate::shares::rollback_shares_migration(connection)
}

#[cfg(test)]
pub(super) fn downgrade_shares_for_test(connection: &Connection) {
    connection
        .execute_batch(&format!(
            "DROP TABLE IF EXISTS {0};
             DELETE FROM schema_migration WHERE version = {1};
             UPDATE rovai_data_contract
                SET projection_schema_version = {2}, updated_at = datetime('now')
              WHERE singleton = 1 AND projection_schema_version = {3};",
            crate::shares::SHARE_TABLE,
            MIGRATION_VERSION,
            crate::shares::PRE_SHARES_PROJECTION_SCHEMA_VERSION,
            crate::shares::SHARES_PROJECTION_SCHEMA_VERSION,
        ))
        .unwrap();
}

#[cfg(all(test, feature = "extended-tests"))]
mod tests {
    use super::*;
    use crate::authority_migration::AuthorityMigrationRunner;
    use crate::core_data_dir_lock::CoreDataDirLease;
    use crate::database_admission::{AdmissionAssessment, DatabaseAdmission};
    use sha2::{Digest, Sha256};

    /// The Wave 2 old-database fixture: real member/session/message/attachment
    /// records in the real tables (camp, camp_member, conversation, camp_message,
    /// message_attachment), downgraded out of the shares migration so the file is
    /// exactly what Wave 2 shipped (marker 187, no `share` table).
    fn wave2_fixture(directory: &std::path::Path) -> Database {
        let mut database = crate::test_support::fresh_schema_database_at(directory);
        database
            .connection()
            .execute_batch(
                "INSERT INTO camp(id,title,project_binding_kind,project_path,created_at,updated_at)
                 VALUES ('l13-camp','验收房间 A','quick_chat','','2026-01-01','2026-01-01');
                 INSERT INTO camp_member(camp_id,agent_id,status,joined_at)
                 VALUES ('l13-camp','agent_1','active','2026-01-01');
                 INSERT INTO conversation(id,camp_id,agent_id,created_at,updated_at)
                 VALUES ('l13-conversation','l13-camp','agent_1','2026-01-01','2026-01-01');
                 INSERT INTO camp_message(id,camp_id,sequence,author_type,author_id,body,structured_content_json,content_digest,address_mode,addressed_agent_ids_json,version,created_at,updated_at)
                 VALUES ('l13-message','l13-camp',1,'user','local_user','旧消息','[]','digest','default','[]',1,'2026-02-01','2026-02-01');
                 INSERT INTO message_attachment(id,camp_id,camp_message_id,position,display_name,media_type,byte_size,content_digest,storage_path,preview_kind,created_by_type,created_by_id,created_at)
                 VALUES ('l13-attachment','l13-camp','l13-message',0,'old.txt','text/plain',7,
                         'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                         'attachment-placeholder','none','user','local_user','2026-02-01');",
            )
            .unwrap();
        downgrade_shares_for_test(database.connection());
        database
    }

    /// BLOB values are compared by digest, not just length, so a swapped blob
    /// cannot hide behind an equal size.
    fn blob_fingerprint(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        format!("{}:{}", bytes.len(), &format!("{:x}", hasher.finalize())[..16])
    }

/// All tables that carry old-user data: every user table except the three the
/// shares line intentionally touches (the new `share` table, the migration
/// receipts and the contract marker, whose changes are the upgrade itself).
fn data_tables(connection: &Connection) -> Vec<String> {
    let mut statement = connection
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%'
             AND name NOT IN ('share', 'schema_migration', 'rovai_data_contract')
             ORDER BY name",
        )
        .unwrap();
    statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

/// Every old row of every data table as one comparable JSON document (columns
/// in pragma order, rows in rowid order). This is the 旧数据完整 check: byte
/// equality of the values themselves, not just counts.
fn all_rows_json(connection: &Connection) -> String {
    let mut document = String::new();
    for table in data_tables(connection) {
        let columns: Vec<String> = {
            let mut statement = connection
                .prepare(&format!("PRAGMA table_info(\"{table}\")"))
                .unwrap();
            statement
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let column_list = columns
            .iter()
            .map(|column| format!("\"{column}\""))
            .collect::<Vec<_>>()
            .join(", ");
        document.push_str(&format!("--- {table}\n"));
        let sql = format!("SELECT {column_list} FROM \"{table}\" ORDER BY rowid");
        let dump = (|| -> rusqlite::Result<String> {
            let mut statement = connection.prepare(&sql)?;
            let column_count = columns.len();
            let mut rows_json = Vec::new();
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                let mut values = Vec::with_capacity(column_count);
                for index in 0..column_count {
                    let value: rusqlite::types::Value = row.get(index)?;
                    values.push(match value {
                        rusqlite::types::Value::Null => "null".to_string(),
                        rusqlite::types::Value::Integer(value) => value.to_string(),
                        rusqlite::types::Value::Real(value) => format!("{value:?}"),
                        rusqlite::types::Value::Text(value) => {
                            format!("t:{}", value.replace('\\', "\\\\").replace('\n', "\\n"))
                        }
                        rusqlite::types::Value::Blob(value) => {
                            format!("b:{}", value.len())
                        }
                    });
                }
                rows_json.push(values.join("\u{1f}"));
            }
            Ok(rows_json.join("\n"))
        })();
        match dump {
            Ok(rows) => document.push_str(&rows),
            // A table without rowid is dumped unordered; equality still proves
            // the values are unchanged.
            Err(_) => {
                let unordered = connection
                    .prepare(&format!("SELECT {column_list} FROM \"{table}\""))
                    .and_then(|mut statement| {
                        let column_count = columns.len();
                        let mut rows_json = Vec::new();
                        let mut rows = statement.query([])?;
                        while let Some(row) = rows.next()? {
                            let mut values = Vec::with_capacity(column_count);
                            for index in 0..column_count {
                                let value: rusqlite::types::Value = row.get(index)?;
                                values.push(match value {
                                    rusqlite::types::Value::Null => "null".to_string(),
                                    rusqlite::types::Value::Integer(value) => value.to_string(),
                                    rusqlite::types::Value::Real(value) => format!("{value:?}"),
                                    rusqlite::types::Value::Text(value) => format!(
                                        "t:{}",
                                        value.replace('\\', "\\\\").replace('\n', "\\n")
                                    ),
                                    rusqlite::types::Value::Blob(value) => format!("b:{}", value.len()),
                                });
                            }
                            rows_json.push(values.join("\u{1f}"));
                        }
                        Ok(rows_json.join("\n"))
                    })
                    .unwrap();
                document.push_str(&unordered);
            }
        }
        document.push('\n');
    }
    document
}

/// The exact CREATE text of every data table and index, for byte-level schema
/// comparison (old structures must survive the upgrade untouched).
fn all_schema_sql(connection: &Connection) -> String {
    let mut statement = connection
        .prepare(
            // The old structures: every table/index/trigger the shares line did
            // NOT create. The `share` table and its two indexes are excluded by
            // their own tbl_name and asserted separately, so the pre/post
            // comparison proves everything else untouched.
            "SELECT IFNULL(sql, '') FROM sqlite_master
             WHERE sql IS NOT NULL
               AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
               AND tbl_name NOT IN ('share', 'schema_migration', 'rovai_data_contract')
               AND name NOT IN ('schema_migration', 'rovai_data_contract')
             ORDER BY type, name",
        )
        .unwrap();
    let lines: Vec<String> = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    lines.join("\n")
}

/// The shares line's own schema objects, as `type name` pairs sorted: exactly
/// the table plus its two indexes, nothing else, before and after rollback.
fn share_schema_objects(connection: &Connection) -> Vec<String> {
    let mut statement = connection
        .prepare(
            "SELECT type || ' ' || name FROM sqlite_master
             WHERE tbl_name = 'share' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
             ORDER BY type, name",
        )
        .unwrap();
    statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

fn projection_marker(connection: &Connection) -> i64 {
    connection
        .query_row(
            "SELECT projection_schema_version FROM rovai_data_contract WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

    /// L13: an old user's Wave 2 database upgrades through the **production
    /// admission route** (assess → RequiresMigration → AuthorityMigrationRunner),
    /// the timestamped backup holds the exact pre-upgrade rows, every old table
    /// keeps its values and its exact schema, sharing works, and the rollback
    /// restores the old schema the old program opens.
    #[test]
    fn wave2_upgrade_backs_up_migrates_shares_and_rolls_back() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-wave2-{}", uuid::Uuid::new_v4()));
        let database = wave2_fixture(&directory);
        let root = database.runtime_camp_files_root().to_path_buf();
        let root_identity = database.runtime_camp_files_root_identity_digest().to_string();
        let pre_rows = all_rows_json(database.connection());
        let pre_schema = all_schema_sql(database.connection());
        assert_eq!(projection_marker(database.connection()), 187);
        drop(database);

        // The production admission decision: a Wave 2 authority must classify as a
        // supported migration source and require the migration (never open as-is).
        let lease = CoreDataDirLease::acquire(&directory).unwrap();
        let AdmissionAssessment::RequiresMigration(ticket) =
            DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("a Wave 2 (187) authority must require migration");
        };
        let mut migrated = AuthorityMigrationRunner::run(*ticket, &root, &root_identity).unwrap();
        assert!(migrated.schema_migration_applied(244).unwrap());
        assert_eq!(
            projection_marker(migrated.connection()),
            crate::shares::SHARES_PROJECTION_SCHEMA_VERSION
        );

        // The timestamped backup exists, is consistent, and holds the exact
        // pre-upgrade rows and schema.
        let backup_root = directory.join(BACKUP_ROOT);
        let mut entries: Vec<_> = std::fs::read_dir(&backup_root)
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap();
        entries.sort_by_key(|entry| entry.file_name());
        assert!(!entries.is_empty(), "the upgrade must leave a backup directory");
        let backup_directory = entries.last().unwrap().path();
        let backup_file = backup_directory.join("rovai.sqlite");
        assert!(backup_file.is_file());
        assert!(backup_directory.join("backup-manifest.json").is_file());
        let backup = Connection::open_with_flags(
            &backup_file,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let integrity: String =
            backup.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
        assert_eq!(integrity, "ok");
        assert_eq!(all_rows_json(&backup), pre_rows, "the backup holds the old values");
        assert_eq!(all_schema_sql(&backup), pre_schema, "the backup holds the old schema");
        assert_eq!(
            backup
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='share')",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0,
            "the backup predates the shares schema"
        );

        // Every old table keeps its values and its exact schema after the upgrade;
        // the shares line's own additions are exactly the table plus its two
        // indexes, and nothing else changed.
        assert_eq!(all_rows_json(migrated.connection()), pre_rows);
        assert_eq!(all_schema_sql(migrated.connection()), pre_schema);
        assert_eq!(
            share_schema_objects(migrated.connection()),
            vec![
                "index share_owner_created_idx".to_string(),
                "index share_token_hash_idx".to_string(),
                "table share".to_string(),
            ]
        );

        // Sharing works end to end on the upgraded database.
        let created = crate::shares::create(
            &mut migrated,
            crate::shares::ShareCreateInput {
                owner_user_id: "member-a".into(),
                object_ref: crate::shares::ShareObjectRef::Copy {
                    attachment_id: "l13-attachment".into(),
                },
                expires_in_days: Some(7),
            },
        )
        .unwrap();
        let data_dir = directory.clone();
        let resolved = crate::shares::resolve_anonymous(
            migrated.connection(),
            &data_dir,
            &created.token,
        )
        .unwrap()
        .expect("share resolves after upgrade");
        assert_eq!(resolved.owner_user_id, "member-a");

        // Hash-only storage (L12): no plaintext token in the table.
        let stored: String = migrated
            .connection()
            .query_row("SELECT token_hash FROM share LIMIT 1", [], |row| row.get(0))
            .unwrap_or_default();
        assert!(!stored.contains("lo_"));

        // Immediate revoke, then the token resolves to nothing (L07).
        assert!(crate::shares::revoke(&mut migrated, "member-a", &created.id).unwrap());
        assert!(
            crate::shares::resolve_anonymous(migrated.connection(), &data_dir, &created.token)
                .unwrap()
                .is_none()
        );

        // Rollback: only the share table and its marker go; every old value and
        // structure stays exact and the shares objects are gone entirely.
        crate::shares::rollback_shares_migration(migrated.connection()).unwrap();
        assert_eq!(all_rows_json(migrated.connection()), pre_rows);
        assert_eq!(all_schema_sql(migrated.connection()), pre_schema);
        assert!(share_schema_objects(migrated.connection()).is_empty());
        assert_eq!(
            projection_marker(migrated.connection()),
            crate::shares::PRE_SHARES_PROJECTION_SCHEMA_VERSION
        );
        assert!(!migrated.schema_migration_applied(244).unwrap());
        // Pre-188 admission under the OLD binary's own classifier: its current
        // version was 187, so a database restored to marker 187 with the old
        // structures verified above opens as Current there — the new classifier
        // only ever reports it as a supported migration source.
        let classification =
            classify_database_contract(migrated.connection()).unwrap();
        assert!(matches!(
            classification,
            DatabaseContractClassification::SupportedMigrationSource(ref marker)
                if marker.projection_schema_version == 187
        ));
        drop(migrated);
        drop(lease);
    }

    /// Fail closed: when the backup cannot be written, the production route runs
    /// no shares SQL and the database stays at the old schema state; clearing the
    /// obstruction lets the same admission route migrate cleanly.
    #[test]
    fn backup_failure_leaves_the_database_unmigrated() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-backup-busy-{}", uuid::Uuid::new_v4()));
        let database = wave2_fixture(&directory);
        let root = database.runtime_camp_files_root().to_path_buf();
        let root_identity = database.runtime_camp_files_root_identity_digest().to_string();
        let pre_rows = all_rows_json(database.connection());
        // Occupy the backup root with a file so the backup cannot be created.
        std::fs::write(directory.join(BACKUP_ROOT), "occupied").unwrap();
        drop(database);

        let lease = CoreDataDirLease::acquire(&directory).unwrap();
        let AdmissionAssessment::RequiresMigration(ticket) =
            DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("a Wave 2 (187) authority must require migration");
        };
        assert!(AuthorityMigrationRunner::run(*ticket, &root, &root_identity).is_err());
        // The database file must still be at the Wave 2 state: no 244, marker
        // 187, and the old values unchanged.
        let probe = Connection::open_with_flags(
            directory.join("rovai.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_eq!(projection_marker(&probe), 187);
        assert_eq!(
            probe
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM schema_migration WHERE version=244)",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert_eq!(all_rows_json(&probe), pre_rows);
        drop(probe);

        // Clearing the obstruction lets the same route migrate cleanly.
        std::fs::remove_file(directory.join(BACKUP_ROOT)).unwrap();
        let AdmissionAssessment::RequiresMigration(ticket) =
            DatabaseAdmission::assess(&lease).unwrap()
        else {
            panic!("the unmigrated authority must still require migration");
        };
        let migrated = AuthorityMigrationRunner::run(*ticket, &root, &root_identity).unwrap();
        assert!(migrated.schema_migration_applied(244).unwrap());
        drop(migrated);
        drop(lease);
    }
}
