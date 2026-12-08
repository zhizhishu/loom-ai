//! Public share links (Wave 3 line S1 storage): one `share` row per link, random
//! tokens stored as SHA-256 only, expiry, immediate revoke, and an anonymous
//! resolver that re-reads the shared object from the sharer's own database at
//! view time.
//!
//! Upstream: mikka-current `lib/artifacts/store.ts:257-296` (random token, hash-only
//! storage, revoke, issuer re-check before serving) and `:44-97` (identity re-check on
//! submit), MIT, recorded for the lead's THIRD_PARTY_NOTICES entry. LOOM differences:
//! expiry (1/7/30/never), object references live in `object_ref` JSON because LOOM's
//! shareable objects span several tables, and rows always live in the sharer's own
//! Core database, which is what structurally enforces "share only your own space".
//!
//! This module stores and resolves facts; it never opens a filesystem path itself —
//! object references carry identifiers and digests only, and readers (the Web layer,
//! `share_snapshot` for snapshot payloads) resolve them through their own checked
//! roots. `kind='copy'` directory snapshots and `kind='page'` generated pages both
//! live in the S3 snapshot store (`share_snapshot.rs`); the share row is the durable
//! reference that keeps them meaningful.

use std::path::Path;

use anyhow::{Context as _, Result, anyhow, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::Database;

/// URL-safe share token prefix. The full token is `<PREFIX><32 lowercase hex>`; only
/// `sha256(token)` is ever stored, so a link can be shown exactly once (mikka
/// artifact-share.tsx:37-59: "Tokens are stored hashed, so a link shows only right
/// after it is made").
pub const SHARE_TOKEN_PREFIX: &str = "lo_";

/// The one table this feature owns (approved 2026-12-03: exactly one new table).
pub const SHARE_TABLE: &str = "share";

/// Shares are built directly into the current zero-migration baseline.
pub const SHARES_PROJECTION_SCHEMA_VERSION: i64 = crate::db::CURRENT_PROJECTION_SCHEMA_VERSION;
/// Historical fixture marker only; this version is never admitted or restored.
pub const PRE_SHARES_PROJECTION_SCHEMA_VERSION: i64 = 187;

/// The only accepted expiry choices: 1 / 7 / 30 days, or never (`None`).
pub const SHARE_EXPIRY_DAYS: [u32; 3] = [1, 7, 30];

const OBJECT_REF_MAX_BYTES: usize = 2048;
const OWNER_ID_MAX_CHARS: usize = 64;

/// What a share points at. Serialized (snake_case) into `share.object_ref`.
/// No variant ever carries a filesystem path: identifiers and digests only —
/// readers resolve them through the checked roots of the store that owns them
/// (managed blobs, camp attachments, the S3 snapshot store).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShareObjectRef {
    /// A mission artifact, resolved to its **latest** registration for the logical
    /// path at view time (L05: a refresh shows the newest version). Created from the
    /// S2 source `{kind:'artifact', missionId, artifactId}` by the Core op arm, which
    /// anchors authorization on the artifact id and stores the logical path.
    Artifact {
        mission_id: String,
        relative_path: String,
    },
    /// One immutable chat attachment row (`message_attachment`) — the frozen copy of
    /// a single file. Attachments are content-addressed and never rewritten.
    Copy { attachment_id: String },
    /// A frozen directory copy in the share_snapshot store (S3, L06):
    /// `<data_dir>/share-snapshots/<snapshot_id>/payload` + `manifest.json`. The
    /// manifest digest is the trust anchor: a manifest swapped on disk after the
    /// fact is refused, so public serving sees exactly the bytes the share minted.
    /// `title` names the frozen root when the creator wants a stable display name;
    /// otherwise the manifest's `rootName` is shown.
    SnapshotDir {
        snapshot_id: String,
        manifest_sha256: String,
        title: Option<String>,
    },
    /// S3's generated single page stored as a fixed-bytes snapshot in the same
    /// store (a `file` snapshot whose payload is the page). The share row is the
    /// durable reference; no blob-GC involvement.
    Page {
        snapshot_id: String,
        manifest_sha256: String,
        media_type: String,
        title: String,
    },
}

impl ShareObjectRef {
    /// The `share.kind` column value this reference stores as. A frozen directory
    /// snapshot is a copy share (L06); a generated page is a page share.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Artifact { .. } => "artifact",
            Self::Copy { .. } | Self::SnapshotDir { .. } => "copy",
            Self::Page { .. } => "page",
        }
    }
}

/// How the Web layer reads a resolved share's bytes. Core verifies only the row
/// facts and the snapshot store's presence check; every byte read is digest-checked
/// by the reader before serving.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShareContent {
    /// Managed blob bytes under `<data dir>/managed-blobs/sha256/<2>/<sha256>`.
    Blob { sha256: String },
    /// A tenant attachment file, resolved through the checked camp-attachments
    /// root; `storage_path` is still untrusted until the Web layer re-roots it.
    /// `attachment_id` names the row the Web reader re-locates through its own
    /// checked store.
    AttachmentFile {
        attachment_id: String,
        storage_path: String,
        sha256: String,
    },
    /// Fixed bytes in the share_snapshot store; the Web layer reads the manifest
    /// through `share_snapshot::read_share_snapshot_manifest` (digest-verified)
    /// and serves entries through `open_snapshot_entry` (re-hashed on open).
    Snapshot {
        snapshot_id: String,
        manifest_sha256: String,
    },
}

/// One anonymously resolvable share, already narrowed to a live row (not revoked,
/// not expired) with its object still present in the sharer's own database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedObject {
    pub share_id: String,
    pub owner_user_id: String,
    pub kind: &'static str,
    pub title: Option<String>,
    pub media_type: Option<String>,
    pub byte_size: Option<i64>,
    pub expires_at: Option<String>,
    pub content: ShareContent,
}

/// A share row as the owner's own list shows it — exactly the S2 `ShareRow`:
/// no token (hash-only storage, re-copying means a new link), and all
/// timestamps in the public ISO form (`YYYY-MM-DDTHH:MM:SSZ`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareListEntry {
    pub id: String,
    pub kind: &'static str,
    pub title: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub revoked_at: Option<String>,
    /// Copy shares frozen in the snapshot store: the manifest digest the L06
    /// receipt对拍 compares against. Absent for artifact and page rows.
    pub snapshot_digest: Option<String>,
    /// Copy shares: the frozen file count from the verified manifest.
    pub file_count: Option<u64>,
}

/// Input for [`create`]. The caller's own Core runs it, so object ownership is
/// structural; the object reference must already have been derived from an
/// authorized source by the Core op arm (never from raw client paths).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareCreateInput {
    pub owner_user_id: String,
    pub object_ref: ShareObjectRef,
    /// `Some(1|7|30)` or `None` (never). Anything else is refused.
    pub expires_in_days: Option<u32>,
}

/// The creation reply. `token` is shown exactly once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareCreated {
    pub id: String,
    pub token: String,
    pub expires_at: Option<String>,
}

/// The public ISO form of a stored SQLite datetime (`YYYY-MM-DD HH:MM:SS` →
/// `YYYY-MM-DDTHH:MM:SSZ`). S2 parses exactly one shape; already-ISO values pass
/// through unchanged.
pub fn iso_datetime(value: &str) -> String {
    if value.contains('T') {
        return value.to_string();
    }
    let replaced = value.replacen(' ', "T", 1);
    if replaced.ends_with('Z') {
        replaced
    } else {
        format!("{replaced}Z")
    }
}

/// True when `token` is exactly `<lo_><32 lowercase hex>`.
pub fn valid_share_token(token: &str) -> bool {
    let hex = token.strip_prefix(SHARE_TOKEN_PREFIX).unwrap_or_default();
    hex.len() == 32
        && hex
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `sha256(token)` as lowercase hex — the only form ever stored.
pub fn share_token_hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A fresh share token: 16 random bytes from the system source as lowercase hex.
fn new_share_token() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| anyhow!("system random source unavailable"))?;
    Ok(format!(
        "{SHARE_TOKEN_PREFIX}{}",
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ))
}

fn validate_expiry(expires_in_days: Option<u32>) -> Result<Option<u32>> {
    match expires_in_days {
        None => Ok(None),
        Some(days) if SHARE_EXPIRY_DAYS.contains(&days) => Ok(Some(days)),
        Some(days) => Err(anyhow!(
            "share expiry must be one of {SHARE_EXPIRY_DAYS:?} days or never, got {days}"
        )),
    }
}

fn hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn validate_object_ref(object_ref: &ShareObjectRef) -> Result<()> {
    match object_ref {
        ShareObjectRef::Artifact {
            mission_id,
            relative_path,
        } => {
            ensure!(
                !mission_id.trim().is_empty() && mission_id.len() <= OWNER_ID_MAX_CHARS,
                "share artifact reference requires a bounded mission id"
            );
            ensure!(
                !relative_path.is_empty() && relative_path.len() <= 1024,
                "share artifact reference requires a bounded relative path"
            );
        }
        ShareObjectRef::Copy { attachment_id } => {
            ensure!(
                !attachment_id.trim().is_empty() && attachment_id.len() <= OWNER_ID_MAX_CHARS,
                "share copy reference requires a bounded attachment id"
            );
        }
        ShareObjectRef::SnapshotDir {
            snapshot_id,
            manifest_sha256,
            title,
        } => {
            ensure!(hex64(snapshot_id), "snapshot id must be 64 hex characters");
            ensure!(
                hex64(manifest_sha256),
                "snapshot manifest digest must be sha256 hex"
            );
            ensure!(
                title
                    .as_ref()
                    .is_none_or(|title| !title.trim().is_empty() && title.len() <= 200),
                "snapshot title must be absent or bounded"
            );
        }
        ShareObjectRef::Page {
            snapshot_id,
            manifest_sha256,
            media_type,
            title,
        } => {
            ensure!(hex64(snapshot_id), "snapshot id must be 64 hex characters");
            ensure!(
                hex64(manifest_sha256),
                "snapshot manifest digest must be sha256 hex"
            );
            ensure!(
                !media_type.trim().is_empty() && media_type.len() <= 128,
                "share page requires a bounded media type"
            );
            ensure!(
                !title.trim().is_empty() && title.len() <= 200,
                "share page requires a bounded title"
            );
        }
    }
    Ok(())
}

/// The object must exist in the caller's own database (and, for snapshot-backed
/// shares, in the sharer's snapshot store) before a row is written; a missing
/// object fails closed here instead of producing a dead link.
fn object_exists(
    connection: &Connection,
    data_dir: &Path,
    object_ref: &ShareObjectRef,
) -> Result<bool> {
    let present = match object_ref {
        // The mission must exist *now*: the join refuses an artifact whose plan
        // no longer points at a live mission (no stale back door).
        ShareObjectRef::Artifact {
            mission_id,
            relative_path,
        } => connection
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM loom_artifact a
                    JOIN loom_plan p ON p.plan_id = a.plan_id
                    JOIN mission m ON m.id = p.mission_id
                    WHERE p.mission_id = ?1 AND a.relative_path = ?2)",
                params![mission_id, relative_path],
                |row| row.get::<_, i64>(0),
            )
            .with_context(|| "share artifact reference lookup failed")?,
        ShareObjectRef::Copy { attachment_id } => connection
            .query_row(
                // Per-object re-check beyond bare existence: the attachment's
                // own camp must still exist, so a copy whose space was deleted
                // (or a forged row without its parent) never shares.
                "SELECT EXISTS(
                    SELECT 1 FROM message_attachment a
                    JOIN camp c ON c.id = a.camp_id
                    WHERE a.id = ?1)",
                params![attachment_id],
                |row| row.get::<_, i64>(0),
            )
            .with_context(|| "share copy reference lookup failed")?,
        ShareObjectRef::SnapshotDir { snapshot_id, .. }
        | ShareObjectRef::Page { snapshot_id, .. } => {
            // The snapshot store answers presence; verification of the manifest
            // and payload happens at every view through share_snapshot.
            match crate::share_snapshot::snapshot_payload_root(data_dir, snapshot_id) {
                Ok(_) => 1,
                Err(_) => 0,
            }
        }
    };
    Ok(present != 0)
}

/// Creates one share row in the caller's own Core database and returns the token
/// exactly once. Fails closed on a bad expiry, a malformed reference or a missing
/// object.
pub fn create(database: &mut Database, input: ShareCreateInput) -> Result<ShareCreated> {
    let expires_in_days = validate_expiry(input.expires_in_days)?;
    ensure!(
        !input.owner_user_id.trim().is_empty() && input.owner_user_id.len() <= OWNER_ID_MAX_CHARS,
        "share owner user id is missing or too long"
    );
    validate_object_ref(&input.object_ref)?;
    let object_ref_json = serde_json::to_string(&input.object_ref)
        .context("share object reference did not serialize")?;
    ensure!(
        object_ref_json.len() <= OBJECT_REF_MAX_BYTES,
        "share object reference exceeds the stored bound"
    );
    let token = new_share_token()?;
    let token_hash = share_token_hash(&token);
    let data_dir = database
        .path()
        .parent()
        .context("share create: database has no parent directory")?
        .to_path_buf();
    let connection = database.connection_mut();
    let exists = object_exists(connection, &data_dir, &input.object_ref)?;
    ensure!(exists, "share object is not present in this space");
    // The expiry expression is a validated whitelist (`validate_expiry`), never
    // caller text: None / +1 / +7 / +30 days from the shared UTC now.
    let expires_at_expr = match expires_in_days {
        None => "NULL".to_string(),
        Some(days) => format!("datetime('now','+{days} day')"),
    };
    let id = uuid::Uuid::new_v4().to_string();
    let inserted = connection.execute(
        &format!(
            "INSERT INTO {SHARE_TABLE}
             (id, token_hash, owner_user_id, kind, object_ref, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'), {expires_at_expr})"
        ),
        params![
            id,
            token_hash,
            input.owner_user_id,
            input.object_ref.kind(),
            object_ref_json
        ],
    )?;
    ensure!(inserted == 1, "share row was not inserted");
    let expires_at: Option<String> = connection
        .query_row(
            &format!("SELECT expires_at FROM {SHARE_TABLE} WHERE id = ?1"),
            params![id],
            |row| row.get(0),
        )
        .context("share row disappeared after insert")?;
    Ok(ShareCreated {
        id,
        token,
        expires_at,
    })
}

/// Revokes every future view of one own share, immediately. `Ok(false)` is the same
/// refusal for unknown ids, other owners' ids and already-revoked shares.
pub fn revoke(database: &mut Database, owner_user_id: &str, share_id: &str) -> Result<bool> {
    ensure!(
        !share_id.trim().is_empty() && share_id.len() <= OWNER_ID_MAX_CHARS,
        "share id is missing or too long"
    );
    let connection = database.connection_mut();
    let changed = connection.execute(
        &format!(
            "UPDATE {SHARE_TABLE} SET revoked_at = datetime('now')
             WHERE id = ?1 AND owner_user_id = ?2 AND revoked_at IS NULL"
        ),
        params![share_id, owner_user_id],
    )?;
    Ok(changed > 0)
}

/// The owner's own share rows, newest first, shaped exactly like the S2 `ShareRow`.
/// Revoked rows are listed too (the boundary renders their `revokedAt`).
pub fn list_own(database: &Database, owner_user_id: &str) -> Result<Vec<ShareListEntry>> {
    let connection = database.connection();
    let data_dir = database
        .path()
        .parent()
        .context("share list: database has no parent directory")?
        .to_path_buf();
    let mut statement = connection.prepare(&format!(
        "SELECT id, kind, object_ref, created_at, expires_at, revoked_at
         FROM {SHARE_TABLE} WHERE owner_user_id = ?1
         ORDER BY created_at DESC, id DESC"
    ))?;
    let rows = statement
        .query_map(params![owner_user_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, rusqlite::Error>>()?;
    Ok(rows
        .into_iter()
        .map(
            |(id, kind, object_ref, created_at, expires_at, revoked_at)| {
                let parsed: Option<ShareObjectRef> = serde_json::from_str(&object_ref).ok();
                let title = row_title(connection, parsed.as_ref()).unwrap_or_default();
                let (snapshot_digest, file_count) = match &parsed {
                    Some(ShareObjectRef::SnapshotDir {
                        snapshot_id,
                        manifest_sha256,
                        ..
                    }) => {
                        match crate::share_snapshot::read_share_snapshot_manifest(
                            &data_dir,
                            snapshot_id,
                            manifest_sha256,
                        ) {
                            Ok(manifest) => {
                                (Some(manifest_sha256.clone()), Some(manifest.file_count))
                            }
                            Err(_) => (None, None),
                        }
                    }
                    _ => (None, None),
                };
                ShareListEntry {
                    id,
                    kind: share_kind_name(&kind),
                    title,
                    created_at: iso_datetime(&created_at),
                    expires_at: expires_at.as_deref().map(iso_datetime),
                    revoked_at: revoked_at.as_deref().map(iso_datetime),
                    snapshot_digest,
                    file_count,
                }
            },
        )
        .collect())
}

/// One row's list view by id — the creation reply's `share` (the token itself
/// stays in `ShareCreated`, shown once).
pub fn list_entry(
    database: &Database,
    owner_user_id: &str,
    share_id: &str,
) -> Result<Option<ShareListEntry>> {
    Ok(list_own(database, owner_user_id)?
        .into_iter()
        .find(|entry| entry.id == share_id))
}

/// A stored kind string back to its static name. The table CHECK restricts kinds
/// to the three public values, so the fallback is unreachable defense, not a lie.
fn share_kind_name(kind: &str) -> &'static str {
    match kind {
        "artifact" => "artifact",
        "copy" => "copy",
        "page" => "page",
        _ => "unknown",
    }
}

/// Title for list rows, from the object tables only. A row whose object
/// disappeared still lists (history), just with an empty title.
fn row_title(connection: &Connection, object_ref: Option<&ShareObjectRef>) -> Option<String> {
    let object_ref = object_ref?;
    match object_ref {
        ShareObjectRef::Artifact { relative_path, .. } => Some(
            relative_path
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(relative_path)
                .to_owned(),
        ),
        ShareObjectRef::Copy { attachment_id } => connection
            .query_row(
                "SELECT display_name FROM message_attachment WHERE id = ?1",
                params![attachment_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten(),
        ShareObjectRef::SnapshotDir { title, .. } => title.clone(),
        ShareObjectRef::Page { title, .. } => Some(title.clone()),
    }
}

/// Resolves a share token against one read-only database connection plus that
/// database's own data directory: the row must be live (not revoked, not expired)
/// and its object must still exist in the same space. This is the mikka
/// `sharedArtifactAccess` re-check (store.ts:287-289) at row level; the Web layer
/// additionally re-checks the issuer's live identity before serving.
pub fn resolve_anonymous(
    connection: &Connection,
    data_dir: &Path,
    token: &str,
) -> Result<Option<SharedObject>> {
    if !valid_share_token(token) {
        return Ok(None);
    }
    let token_hash = share_token_hash(token);
    let row = connection
        .query_row(
            &format!(
                "SELECT id, owner_user_id, kind, object_ref, expires_at FROM {SHARE_TABLE}
                 WHERE token_hash = ?1 AND revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > datetime('now'))"
            ),
            params![token_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((share_id, owner_user_id, kind, object_ref_json, expires_at)) = row else {
        return Ok(None);
    };
    let Ok(object_ref) = serde_json::from_str::<ShareObjectRef>(&object_ref_json) else {
        // A stored reference that no longer parses never resolves.
        return Ok(None);
    };
    if !object_present(connection, data_dir, &object_ref)? {
        return Ok(None);
    }
    let Some((title, media_type, byte_size, content)) = resolve_object(connection, &object_ref)?
    else {
        return Ok(None);
    };
    Ok(Some(SharedObject {
        share_id,
        owner_user_id,
        kind: share_kind_name(&kind),
        title,
        media_type,
        byte_size,
        expires_at: expires_at.as_deref().map(iso_datetime),
        content,
    }))
}

/// Presence re-check at view time, mirroring `object_exists` at create time.
fn object_present(
    connection: &Connection,
    data_dir: &Path,
    object_ref: &ShareObjectRef,
) -> Result<bool> {
    object_exists(connection, data_dir, object_ref)
}

/// Row-level object resolution. `None` means the object is gone or its storage
/// facts are unverifiable — an anonymous visitor gets the same "unavailable".
#[allow(clippy::type_complexity)]
fn resolve_object(
    connection: &Connection,
    object_ref: &ShareObjectRef,
) -> Result<Option<(Option<String>, Option<String>, Option<i64>, ShareContent)>> {
    Ok(Some(match object_ref {
        ShareObjectRef::Artifact {
            mission_id,
            relative_path,
        } => {
            // The latest registration wins (L05); every registration of a logical
            // path is immutable, so ordering by created time is stable.
            let found = connection
                .query_row(
                    "SELECT a.content_type, a.size_bytes, sn.sha256
                     FROM loom_artifact a
                     JOIN loom_plan p ON p.plan_id = a.plan_id
                     JOIN mission m ON m.id = p.mission_id
                     JOIN loom_artifact_snapshot sn ON sn.artifact_id = a.artifact_id
                     WHERE p.mission_id = ?1 AND a.relative_path = ?2
                     ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1",
                    params![mission_id, relative_path],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()?;
            let Some((content_type, size, sha256)) = found else {
                return Ok(None);
            };
            let title = relative_path
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(relative_path);
            (
                Some(title.to_owned()),
                content_type,
                Some(size),
                ShareContent::Blob { sha256 },
            )
        }
        ShareObjectRef::Copy { attachment_id } => {
            let found = connection
                .query_row(
                    "SELECT a.display_name, a.media_type, a.byte_size, a.content_digest,
                            a.storage_path
                     FROM message_attachment a
                     JOIN camp c ON c.id = a.camp_id
                     WHERE a.id = ?1",
                    params![attachment_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, String>(4)?,
                        ))
                    },
                )
                .optional()?;
            let Some((display_name, media_type, size, digest, storage_path)) = found else {
                return Ok(None);
            };
            (
                Some(display_name),
                Some(media_type),
                Some(size),
                ShareContent::AttachmentFile {
                    attachment_id: attachment_id.clone(),
                    storage_path,
                    sha256: digest,
                },
            )
        }
        ShareObjectRef::SnapshotDir {
            snapshot_id,
            manifest_sha256,
            title,
        } => (
            title.clone(),
            None,
            None,
            ShareContent::Snapshot {
                snapshot_id: snapshot_id.clone(),
                manifest_sha256: manifest_sha256.clone(),
            },
        ),
        ShareObjectRef::Page {
            snapshot_id,
            manifest_sha256,
            media_type,
            title,
        } => (
            Some(title.clone()),
            Some(media_type.clone()),
            None,
            ShareContent::Snapshot {
                snapshot_id: snapshot_id.clone(),
                manifest_sha256: manifest_sha256.clone(),
            },
        ),
    }))
}

/// Compatibility entry point: the baseline has no downgrade path and this call
/// never writes to the connection. Shares are an integral part of a fresh store.
pub fn rollback_shares_migration(_connection: &Connection) -> Result<()> {
    anyhow::bail!(
        "authority_legacy_upgrade_unsupported: database migration and rollback are unsupported; use a fresh data directory to reinstall"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::fresh_schema_database_fast_at;

    fn fixture_camp_with_attachment(database: &mut Database) -> String {
        database
            .connection()
            .execute_batch(
                "INSERT INTO camp(id,title,project_binding_kind,project_path,created_at,updated_at)
                 VALUES ('share-camp','验收房间','quick_chat','','2026-01-01','2026-01-01');
                 INSERT INTO camp_message(id,camp_id,sequence,author_type,author_id,body,structured_content_json,content_digest,address_mode,addressed_agent_ids_json,version,created_at,updated_at)
                 VALUES ('share-message','share-camp',1,'user','local_user','hello','[]','digest','default','[]',1,'2026-02-01','2026-02-01');
                 INSERT INTO message_attachment(id,camp_id,camp_message_id,position,display_name,media_type,byte_size,content_digest,storage_path,preview_kind,created_by_type,created_by_id,created_at)
                 VALUES ('share-attachment','share-camp','share-message',0,'report.html','text/html',12,
                         'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                         'attachment-placeholder','none','user','local_user','2026-02-01');",
            )
            .unwrap();
        "share-attachment".to_string()
    }

    #[test]
    fn token_shape_and_hash_are_stable_and_prefixed() {
        let token = new_share_token().unwrap();
        assert!(valid_share_token(&token));
        assert!(token.starts_with(SHARE_TOKEN_PREFIX));
        assert_eq!(token.len(), SHARE_TOKEN_PREFIX.len() + 32);
        assert_eq!(share_token_hash(&token), share_token_hash(&token));
        assert!(!valid_share_token("lo_short"));
        assert!(!valid_share_token("nope_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
    }

    #[test]
    fn create_resolve_revoke_roundtrip_stores_hash_only() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-roundtrip-{}", uuid::Uuid::new_v4()));
        let mut database = fresh_schema_database_fast_at(&directory);
        let attachment = fixture_camp_with_attachment(&mut database);
        let created = create(
            &mut database,
            ShareCreateInput {
                owner_user_id: "member-a".into(),
                object_ref: ShareObjectRef::Copy {
                    attachment_id: attachment.clone(),
                },
                expires_in_days: Some(7),
            },
        )
        .unwrap();
        assert!(valid_share_token(&created.token));
        assert!(created.expires_at.is_some());
        // Hash-only storage: the plaintext token never lands in the database (L12).
        let raw: String = database
            .connection()
            .query_row("SELECT group_concat(token_hash) FROM share", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(!raw.contains(&created.token));
        assert_eq!(raw.len(), 64);
        // Anonymous resolve sees the object and the owner, nothing else.
        let data_dir = database.path().parent().unwrap().to_path_buf();
        let resolved = resolve_anonymous(database.connection(), &data_dir, &created.token)
            .unwrap()
            .expect("live share resolves");
        assert_eq!(resolved.share_id, created.id);
        assert_eq!(resolved.kind, "copy");
        assert_eq!(resolved.title.as_deref(), Some("report.html"));
        assert_eq!(resolved.media_type.as_deref(), Some("text/html"));
        // The owner's own list shows the entry with the ISO expiry, never the token.
        let list = list_own(&database, "member-a").unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, created.id);
        assert_eq!(
            list[0].expires_at.as_deref(),
            created.expires_at.as_deref().map(iso_datetime).as_deref()
        );
        assert_eq!(list[0].revoked_at, None);
        // Immediate revoke (L07).
        assert!(revoke(&mut database, "member-a", &created.id).unwrap());
        assert!(
            resolve_anonymous(database.connection(), &data_dir, &created.token)
                .unwrap()
                .is_none()
        );
        // Revoking twice is the same refusal; another owner's revoke too.
        assert!(!revoke(&mut database, "member-a", &created.id).unwrap());
        assert!(!revoke(&mut database, "member-b", &created.id).unwrap());
        // The list keeps history with the revoked stamp.
        let list = list_own(&database, "member-a").unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].revoked_at.is_some());
    }

    #[test]
    fn create_refuses_bad_expiry_and_foreign_objects() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-refusal-{}", uuid::Uuid::new_v4()));
        let mut database = fresh_schema_database_fast_at(&directory);
        let attachment = fixture_camp_with_attachment(&mut database);
        let input = |days, attachment: &str| ShareCreateInput {
            owner_user_id: "member-a".into(),
            object_ref: ShareObjectRef::Copy {
                attachment_id: attachment.to_string(),
            },
            expires_in_days: days,
        };
        // Only 1 / 7 / 30 / never are valid (L02 dropdown contract).
        assert!(create(&mut database, input(Some(2), &attachment)).is_err());
        assert!(create(&mut database, input(Some(0), &attachment)).is_err());
        assert!(create(&mut database, input(Some(31), &attachment)).is_err());
        assert!(create(&mut database, input(None, &attachment)).is_ok());
        // An object that does not exist in this database is refused (L11): the
        // share API is scoped to the caller's own space structurally.
        assert!(create(&mut database, input(Some(1), "someone-elses-attachment")).is_err());
    }

    #[test]
    fn expired_or_revoked_tokens_resolve_to_nothing() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-expiry-{}", uuid::Uuid::new_v4()));
        let mut database = fresh_schema_database_fast_at(&directory);
        let attachment = fixture_camp_with_attachment(&mut database);
        let created = create(
            &mut database,
            ShareCreateInput {
                owner_user_id: "member-a".into(),
                object_ref: ShareObjectRef::Copy {
                    attachment_id: attachment,
                },
                expires_in_days: Some(1),
            },
        )
        .unwrap();
        // L08: a share whose expiry has passed is the same "unavailable" as revoked.
        database
            .connection()
            .execute(
                "UPDATE share SET expires_at = datetime('now','-1 minute') WHERE id = ?1",
                params![created.id],
            )
            .unwrap();
        let data_dir = database.path().parent().unwrap().to_path_buf();
        assert!(
            resolve_anonymous(database.connection(), &data_dir, &created.token)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn malformed_tokens_and_references_fail_closed() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-shape-{}", uuid::Uuid::new_v4()));
        let mut database = fresh_schema_database_fast_at(&directory);
        fixture_camp_with_attachment(&mut database);
        let data_dir = database.path().parent().unwrap().to_path_buf();
        // Shape checks before any database work.
        assert!(
            resolve_anonymous(database.connection(), &data_dir, "")
                .unwrap()
                .is_none()
        );
        assert!(
            resolve_anonymous(database.connection(), &data_dir, "lo_bad")
                .unwrap()
                .is_none()
        );
        // Snapshot references must be 64-hex digests, never paths.
        for snapshot_id in ["", "../escape", "zz", &"a".repeat(63)] {
            let input = ShareCreateInput {
                owner_user_id: "member-a".into(),
                object_ref: ShareObjectRef::SnapshotDir {
                    snapshot_id: snapshot_id.to_string(),
                    manifest_sha256: "a".repeat(64),
                    title: None,
                },
                expires_in_days: Some(1),
            };
            assert!(
                create(&mut database, input).is_err(),
                "snapshot id {snapshot_id:?} must be refused"
            );
        }
        // A snapshot that does not exist in this space is refused at create.
        let missing = ShareCreateInput {
            owner_user_id: "member-a".into(),
            object_ref: ShareObjectRef::Page {
                snapshot_id: "a".repeat(64),
                manifest_sha256: "a".repeat(64),
                media_type: "text/html".into(),
                title: "page".into(),
            },
            expires_in_days: None,
        };
        assert!(create(&mut database, missing).is_err());
    }

    #[test]
    fn artifact_shares_resolve_to_the_latest_registration() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-artifact-{}", uuid::Uuid::new_v4()));
        let mut database = fresh_schema_database_fast_at(&directory);
        database
            .connection()
            .execute_batch(
                "INSERT INTO camp(id,title,project_binding_kind,project_path,created_at,updated_at)
                 VALUES ('mission-camp','项目','quick_chat','','2026-01-01','2026-01-01');
                 INSERT INTO mission(id,number,camp_id,title,description,status,created_at,updated_at)
                 VALUES ('share-mission',1,'mission-camp','总结','描述','in_progress','2026-01-01','2026-01-01');
                 INSERT INTO loom_plan(plan_id,mission_id,goal,acceptance_criteria_json,created_at,revision)
                 VALUES ('share-plan','share-mission','goal','[]','2026-01-01',1);",
            )
            .unwrap();
        // Two immutable registrations of the same logical path; the second is latest.
        for (artifact, digest, day) in [
            ("artifact-old", "11", "2026-02-01"),
            ("artifact-new", "22", "2026-02-02"),
        ] {
            let sha256 = digest.repeat(32);
            database
                .connection()
                .execute_batch(&format!(
                    "INSERT INTO managed_blob(id,sha256,byte_size,media_type,storage_relative_path,state,sensitivity,created_at,updated_at)
                     VALUES ('blob-{artifact}','{sha256}',9,'text/html','sha256/{sha256}','present','normal','{day}','{day}');
                     INSERT INTO loom_artifact(artifact_id,plan_id,relative_path,sha256,size_bytes,content_type,creator_id,created_at,origin_key)
                     VALUES ('{artifact}','share-plan','weekly/summary.html','{sha256}',9,'text/html','local_user','{day}','local');
                     INSERT INTO loom_artifact_snapshot(artifact_id,blob_id,sha256,size_bytes,created_at)
                     VALUES ('{artifact}','blob-{artifact}','{sha256}',9,'{day}');"
                ))
                .unwrap();
        }
        let created = create(
            &mut database,
            ShareCreateInput {
                owner_user_id: "member-a".into(),
                object_ref: ShareObjectRef::Artifact {
                    mission_id: "share-mission".into(),
                    relative_path: "weekly/summary.html".into(),
                },
                expires_in_days: None,
            },
        )
        .unwrap();
        let data_dir = database.path().parent().unwrap().to_path_buf();
        let resolved = resolve_anonymous(database.connection(), &data_dir, &created.token)
            .unwrap()
            .expect("artifact share resolves");
        assert_eq!(resolved.kind, "artifact");
        assert_eq!(resolved.title.as_deref(), Some("summary.html"));
        match resolved.content {
            ShareContent::Blob { sha256 } => {
                assert_eq!(
                    sha256,
                    "2".repeat(64),
                    "the latest registration must win (L05)"
                );
            }
            other => panic!("expected blob content, got {other:?}"),
        }
        // Never-expiring shares stay live (L09) and the row round-trips.
        assert_eq!(resolved.expires_at, None);
        assert!(revoke(&mut database, "member-a", &created.id).unwrap());
        assert!(
            resolve_anonymous(database.connection(), &data_dir, &created.token)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn baseline_rollback_refuses_without_changing_schema_or_data() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-no-rollback-{}", uuid::Uuid::new_v4()));
        let database = fresh_schema_database_fast_at(&directory);
        let schema = |connection: &Connection| -> Vec<(String, Option<String>)> {
            connection
                .prepare("SELECT name,sql FROM sqlite_master ORDER BY type,name")
                .unwrap()
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        };
        let before = schema(database.connection());
        assert!(
            rollback_shares_migration(database.connection())
                .unwrap_err()
                .to_string()
                .contains("authority_legacy_upgrade_unsupported")
        );
        assert_eq!(schema(database.connection()), before);
        assert_eq!(
            database
                .connection()
                .query_row(
                    "SELECT projection_schema_version FROM loom_data_contract WHERE singleton=1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            SHARES_PROJECTION_SCHEMA_VERSION
        );
        drop(database);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn snapshot_backed_shares_refuse_a_missing_store() {
        let directory =
            std::env::temp_dir().join(format!("loom-shares-snapshot-{}", uuid::Uuid::new_v4()));
        let mut database = fresh_schema_database_fast_at(&directory);
        fixture_camp_with_attachment(&mut database);
        let data_dir = database.path().parent().unwrap().to_path_buf();
        // A snapshot id that is not in this space cannot be shared (fail closed).
        let input = ShareCreateInput {
            owner_user_id: "member-a".into(),
            object_ref: ShareObjectRef::SnapshotDir {
                snapshot_id: "a".repeat(64),
                manifest_sha256: "a".repeat(64),
                title: Some("周报".into()),
            },
            expires_in_days: Some(1),
        };
        assert!(create(&mut database, input).is_err());
        // With the store present, the snapshot share round-trips through the
        // share_snapshot layout (`<data_dir>/share-snapshots/<id>/payload`).
        let payload = data_dir
            .join("share-snapshots")
            .join("a".repeat(64))
            .join("payload");
        std::fs::create_dir_all(&payload).unwrap();
        std::fs::write(payload.join("report.html"), "<p>share</p>").unwrap();
        let created = create(
            &mut database,
            ShareCreateInput {
                owner_user_id: "member-a".into(),
                object_ref: ShareObjectRef::SnapshotDir {
                    snapshot_id: "a".repeat(64),
                    manifest_sha256: "a".repeat(64),
                    title: Some("周报".into()),
                },
                expires_in_days: Some(1),
            },
        )
        .unwrap();
        let resolved = resolve_anonymous(database.connection(), &data_dir, &created.token)
            .unwrap()
            .expect("snapshot share resolves");
        assert_eq!(resolved.kind, "copy");
        assert_eq!(resolved.title.as_deref(), Some("周报"));
        match resolved.content {
            ShareContent::Snapshot { snapshot_id, .. } => {
                assert_eq!(snapshot_id, "a".repeat(64));
            }
            other => panic!("expected snapshot content, got {other:?}"),
        }
    }
}
