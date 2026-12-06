//! Compatibility surface for the retired in-place authority upgrade.
//!
//! This build has no migration path: a database that is not the current zero-migration
//! baseline (projection 189, ledger 245) is refused by admission before any write. The
//! public phase/progress/runner API is kept so existing Host startup code keeps a single
//! stable shape; every runner entry point fails closed without touching the authority.

use std::{path::Path, time::Duration};

use serde::Serialize;

use crate::{
    db::{Database, DatabaseMigrationError},
    database_admission::MigrationAuthorityTicket,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthorityMigrationPhase {
    RecoveringInterruptedSwitch,
    OpeningAuthority,
    Reconciling,
    Migrating { version: u32 },
    ReopeningAuthority,
    Reassessing,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorityMigrationProgress {
    pub phase: AuthorityMigrationPhase,
    pub copied_pages: Option<i32>,
    pub total_pages: Option<i32>,
}

pub struct AuthorityMigrationRunner;

impl AuthorityMigrationRunner {
    /// Retained compatibility entry point. Historical authorities are never
    /// migrated, snapshotted or rewritten; the caller gets a fail-closed error.
    pub fn run(
        _ticket: MigrationAuthorityTicket<'_>,
        _runtime_camp_files_root: &Path,
        _runtime_camp_files_root_identity_digest: &str,
    ) -> Result<Database, DatabaseMigrationError> {
        Err(unsupported())
    }

    /// Retained compatibility entry point; publishes no phase and performs no
    /// filesystem, backup or SQLite write of any kind.
    pub fn run_with_progress(
        _ticket: MigrationAuthorityTicket<'_>,
        _runtime_camp_files_root: &Path,
        _runtime_camp_files_root_identity_digest: &str,
        _progress: impl FnMut(AuthorityMigrationProgress),
    ) -> Result<Database, DatabaseMigrationError> {
        Err(unsupported())
    }
}

fn unsupported() -> DatabaseMigrationError {
    DatabaseMigrationError::operation(
        "authority_database_version_unsupported",
        "historical authority data is never migrated, rewritten or backed up; move the old data directory aside and reinstall into a new, empty directory",
        false,
    )
}

/// Local diagnostic timing only: never include paths, SQL or credential rows.
pub fn trace_startup_stage(stage: &str, elapsed: Duration, source_contract: Option<&str>) {
    eprintln!(
        "[startup] {}",
        serde_json::json!({
            "stage": stage, "elapsedMs": elapsed.as_millis(),
            "sourceContract": source_contract, "targetContract": crate::db::CURRENT_DATA_CONTRACT_VERSION,
        })
    );
}
