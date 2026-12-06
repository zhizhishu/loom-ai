//! Isolated-copy zero-migration admission acceptance. Never starts Core or a Runtime.
fn main() -> anyhow::Result<()> {
    use loom_core::{
        core_data_dir_lock::CoreDataDirLease,
        database_admission::{AdmissionAssessment, DatabaseAdmission},
    };
    use sha2::{Digest, Sha256};
    use std::path::Path;

    let args: Vec<_> = std::env::args().collect();
    anyhow::ensure!(
        args.len() == 4 && args[1] == "--isolated-copy",
        "usage: verify_deployed_upgrade --isolated-copy TEMP_FIXTURE CAMP_ID"
    );
    let root = Path::new(&args[2]).canonicalize()?;
    let temporary = std::env::temp_dir().canonicalize()?;
    anyhow::ensure!(
        root.starts_with(&temporary)
            && root.file_name().and_then(|v| v.to_str())
                .is_some_and(|v| v.starts_with("rovai-joined-upgrade-")),
        "only explicitly named copies under the OS temporary directory are accepted"
    );
    let path = root.join("rovai.sqlite");
    let before = Sha256::digest(std::fs::read(&path)?);
    let lease = CoreDataDirLease::acquire(&root)?;
    anyhow::ensure!(
        matches!(DatabaseAdmission::assess(&lease)?, AdmissionAssessment::Blocked(_)),
        "historical stores must be refused, never upgraded"
    );
    anyhow::ensure!(before == Sha256::digest(std::fs::read(&path)?), "refusal changed the database");
    anyhow::ensure!(!root.join(".rovai-authority-migration-backups").exists(), "refusal created an upgrade backup");
    println!("{}", serde_json::json!({
        "legacyRefused": true, "databaseUnchanged": true,
        "scope": "read-only admission of an isolated historical copy; no migration or startup"
    }));
    Ok(())
}
