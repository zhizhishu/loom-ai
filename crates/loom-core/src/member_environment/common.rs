//! Runtime-scoped shared variables. Reuses the private credential codec and validation.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    pub expected_revision: i64,
    pub json: String,
}

pub struct Prepared {
    kind: AdapterKind,
    expected_revision: i64,
    ciphertext: Vec<u8>,
    pub changed: bool,
}

fn revision(c: &Connection, kind: AdapterKind) -> Result<i64> {
    revision_for(c, kind.as_str())
}
fn read(c: &Connection, kind: AdapterKind, revision: i64) -> Result<Environment> {
    read_for(c, kind.as_str(), revision)
}
pub fn current(c: &Connection, kind: AdapterKind) -> Result<Environment> {
    read(c, kind, revision(c, kind)?)
}

// ---------------------------------------------------------------------------
// Owner-agnostic slot access
// ---------------------------------------------------------------------------
//
// The same encrypted table also holds configuration that belongs to no Adapter:
// the Host's own Push secrets live under the internal owner string
// [`SCALAR_OWNER`], which is deliberately not a valid `AdapterKind`. Nothing here
// is injected into a CLI launch environment — `current` for a real Adapter only
// ever reads that Adapter's own slot.

/// Owner string of the Host's own encrypted Push secrets. Not an `AdapterKind`.
pub const SCALAR_OWNER: &str = "push";

fn revision_for(c: &Connection, owner: &str) -> Result<i64> {
    Ok(c.query_row(
        "SELECT COALESCE(MAX(revision),0) FROM runtime_common_environment WHERE runtime_kind=?1",
        [owner],
        |r| r.get(0),
    )?)
}

fn read_for(c: &Connection, owner: &str, revision: i64) -> Result<Environment> {
    if revision == 0 {
        return Ok(Environment::new());
    }
    let bytes: Vec<u8> = c.query_row("SELECT ciphertext FROM runtime_common_environment WHERE runtime_kind=?1 AND revision=?2",
        params![owner,revision], |r| r.get(0)).context("Common environment revision is unavailable")?;
    decrypt(c, &format!("common:{owner}:{revision}"), &bytes)
}

/// The stored values of one owner slot, empty when nothing was ever saved.
pub(crate) fn slot_current(c: &Connection, owner: &str) -> Result<Environment> {
    let revision = revision_for(c, owner)?;
    read_for(c, owner, revision)
}

/// Replaces one owner slot with `values`, appending a new revision only when the
/// content changed. Every value is sealed with the same codec a member's own
/// environment uses, so no plaintext reaches the table.
pub(crate) fn slot_replace(c: &Connection, owner: &str, values: &Environment) -> Result<bool> {
    let revision = revision_for(c, owner)?;
    if revision > 0 && &read_for(c, owner, revision)? == values {
        return Ok(false);
    }
    ensure!(
        revision < i64::MAX,
        "Common environment revision is invalid"
    );
    let ciphertext = encrypt(c, &format!("common:{owner}:{}", revision + 1), values)?;
    c.execute(
        "INSERT INTO runtime_common_environment(runtime_kind,revision,ciphertext) VALUES(?1,?2,?3)",
        params![owner, revision + 1, ciphertext],
    )?;
    Ok(true)
}

/// Physically deletes one owner slot: every revision row of `owner` is removed,
/// so a cleared secret is no longer in the table and no ciphertext of it is left
/// to decrypt. Only an owner slot is addressed — an `AdapterKind` keeps its own
/// append-only revision history and is never erased through this path. Removing
/// the rows is idempotent; the returned flag says whether anything was deleted.
pub(crate) fn slot_clear(c: &Connection, owner: &str) -> Result<bool> {
    Ok(c.execute(
        "DELETE FROM runtime_common_environment WHERE runtime_kind=?1",
        [owner],
    )? > 0)
}

pub fn get(c: &Connection, kind: AdapterKind) -> Result<Value> {
    let revision = revision(c, kind)?;
    Ok(json!({"revision":revision, "environment":read(c, kind, revision)?}))
}

pub fn resolve(c: &Connection, kind: AdapterKind, edit: &Edit) -> Result<Environment> {
    ensure!(
        edit.expected_revision >= 0 && edit.expected_revision < i64::MAX,
        "Invalid common environment revision"
    );
    ensure!(
        revision(c, kind)? == edit.expected_revision,
        "Common environment changed; reload the saved configuration"
    );
    parse(&edit.json, cfg!(windows))
}
pub fn prepare(c: &Connection, kind: AdapterKind, edit: Edit) -> Result<Prepared> {
    let values = resolve(c, kind, &edit)?;
    Ok(Prepared {
        kind,
        expected_revision: edit.expected_revision,
        changed: values != read(c, kind, edit.expected_revision)?,
        ciphertext: encrypt(
            c,
            &format!("common:{}:{}", kind.as_str(), edit.expected_revision + 1),
            &values,
        )?,
    })
}
impl Prepared {
    /// Caller owns the transaction with startup preferences and cache invalidation.
    pub fn commit(&self, c: &Connection) -> Result<()> {
        ensure!(
            revision(c, self.kind)? == self.expected_revision,
            "Common environment changed; reload the saved configuration"
        );
        if self.changed {
            c.execute("INSERT INTO runtime_common_environment(runtime_kind,revision,ciphertext) VALUES(?1,?2,?3)",
                params![self.kind.as_str(),self.expected_revision+1,self.ciphertext])?;
        }
        Ok(())
    }
}

pub fn entries(values: Environment) -> Vec<RuntimeEnvironmentVariable> {
    values
        .into_iter()
        .map(|(name, value)| RuntimeEnvironmentVariable { name, value })
        .collect()
}
