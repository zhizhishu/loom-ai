//! Isolated-copy zero-migration admission acceptance. Never starts Core or a Runtime.
fn directory_entries(root: &std::path::Path) -> anyhow::Result<Vec<String>> {
    let mut entries = std::fs::read_dir(root)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect::<anyhow::Result<Vec<_>>>()?;
    entries.sort();
    Ok(entries)
}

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
            && root
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.starts_with("loom-joined-upgrade-")),
        "only explicitly named copies under the OS temporary directory are accepted"
    );
    let path = root.join("loom.sqlite");
    let before = Sha256::digest(std::fs::read(&path)?);
    // The lease itself creates the lock entry, so the snapshot is taken after it.
    let lease = CoreDataDirLease::acquire(&root)?;
    let entries_before = directory_entries(&root)?;
    anyhow::ensure!(
        matches!(
            DatabaseAdmission::assess(&lease)?,
            AdmissionAssessment::Blocked(_)
        ),
        "historical stores must be refused, never upgraded"
    );
    anyhow::ensure!(
        before == Sha256::digest(std::fs::read(&path)?),
        "refusal changed the database"
    );
    anyhow::ensure!(
        entries_before == directory_entries(&root)?,
        "refusal created or removed files next to the database"
    );
    println!(
        "{}",
        serde_json::json!({
            "legacyRefused": true, "databaseUnchanged": true,
            "scope": "read-only admission of an isolated historical copy; no migration or startup"
        })
    );
    Ok(())
}
