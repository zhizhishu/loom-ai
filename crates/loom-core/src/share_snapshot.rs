//! Share snapshots: one immutable copy of a file or directory, stored under its
//! content digest with a SHA-256 manifest. Public share pages serve these fixed
//! bytes; later changes to the source never affect what a visitor sees.
//!
//! The freeze engine is the existing attachment snapshot engine
//! (`copy_and_inspect`): it opens sources without following symlinks, refuses
//! hard-linked files, re-inspects after copying, and computes one tree digest.
//! This module adds only the share-snapshot layout, the manifest, and the
//! read/verify helpers. It owns no authorization: callers (the web routes and
//! the Pi share tool) are responsible for who may create or read a snapshot.
//!
//! Layout under `<data_dir>/`:
//! ```text
//! share-snapshots/<snapshot_id>/payload         file bytes (kind=file) or the directory tree
//! share-snapshots/<snapshot_id>/manifest.json   schemaVersion, snapshotId, kind, rootName,
//!                                               byteSize, fileCount, entries[{path, sha256, byteSize}]
//! share-snapshots/.staging/<uuid>/{payload,manifest.json}   staged, renamed into place whole
//! ```
//!
//! `snapshot_id` is the tree digest (64 lowercase hex). Creation is
//! content-addressed and idempotent: when a snapshot with the same id already
//! exists, the STORED bytes and manifest are the authority — the caller gets the
//! stored manifest digest, never the freshly staged one (identical content
//! shared under different display names produces different manifests, and only
//! the stored one matches what public pages serve).

use std::{
    fs::{self, File},
    io::{BufReader, Read},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::local_attachment_snapshot::{
    copy_and_inspect, open_source_without_following, set_read_only, validate_runtime_safe_leaf,
};

pub const SHARE_SNAPSHOT_SCHEMA_VERSION: u32 = 1;
pub const SHARE_SNAPSHOTS_DIR: &str = "share-snapshots";
const STAGING_DIR: &str = ".staging";
const PAYLOAD_NAME: &str = "payload";
const MANIFEST_NAME: &str = "manifest.json";
/// One manifest covers at most the snapshot engine's directory file limit.
const MAX_MANIFEST_BYTES: usize = 8 * 1024 * 1024;

/// A regular file inside one snapshot: its display-relative path, size and SHA-256.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotEntry {
    pub relative_path: String,
    pub sha256: String,
    pub byte_size: u64,
    /// Verified on-disk path of the entry's file (inside this snapshot's payload).
    pub path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotManifest {
    pub schema_version: u32,
    pub snapshot_id: String,
    pub kind: String,
    pub root_name: String,
    pub byte_size: u64,
    pub file_count: u64,
    pub entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub path: String,
    pub sha256: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareSnapshotReceipt {
    pub snapshot_id: String,
    pub kind: &'static str,
    pub byte_size: u64,
    pub file_count: u64,
    pub manifest_sha256: String,
}

/// Create one immutable snapshot of `source` (regular file or directory).
///
/// Everything is staged first — payload and manifest together — and moved into
/// place with one rename, so a first-time snapshot never points at a half-built
/// directory and no intermediate state is ever visible under `share-snapshots/`.
pub fn create_share_snapshot(data_dir: &Path, source: &Path) -> Result<ShareSnapshotReceipt> {
    let root = data_dir.join(SHARE_SNAPSHOTS_DIR);
    let staging_root = root.join(STAGING_DIR);
    fs::create_dir_all(&staging_root)
        .with_context(|| format!("failed to create {}", staging_root.display()))?;
    let staging = staging_root.join(uuid::Uuid::new_v4().to_string());
    // The per-snapshot staging directory must exist before the engine copies: the
    // file path engine writes its temp next to the destination and never mkdirs.
    fs::create_dir_all(&staging)
        .with_context(|| format!("failed to create staging directory {}", staging.display()))?;
    let staging_payload = staging.join(PAYLOAD_NAME);
    // The engine names the copy after its destination, so the manifest's display
    // root name is taken from the source leaf, under the same name rules the
    // attachment path already applies.
    let root_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| name.to_string())
        .context("share snapshot source has no UTF-8 safe leaf")?;
    validate_runtime_safe_leaf(&root_name)
        .context("share snapshot source leaf is not a safe display name")?;

    let staged = (|| -> Result<ShareSnapshotReceipt> {
        // The engine refuses symlinks, hard links and mid-copy changes; its
        // receipt carries the tree digest this module uses as the snapshot id.
        let snapshot = copy_and_inspect(source, &staging_payload)?;
        let snapshot_id = snapshot
            .content_digest
            .strip_prefix("sha256:")
            .context("snapshot digest is not a sha256 string")?
            .to_ascii_lowercase();
        ensure!(
            snapshot_id.len() == 64 && snapshot_id.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "snapshot digest is not 64 hex characters"
        );
        let kind = if snapshot.kind == "file" {
            "file"
        } else {
            "directory"
        };
        let manifest_sha256 = write_staging_manifest(
            &staging,
            &snapshot_id,
            kind,
            &root_name,
            snapshot.byte_size,
            snapshot.file_count,
            &staging_payload,
        )?;
        Ok(ShareSnapshotReceipt {
            snapshot_id,
            kind: if kind == "file" { "file" } else { "directory" },
            byte_size: snapshot.byte_size,
            file_count: snapshot.file_count,
            manifest_sha256,
        })
    })();

    let receipt = match staged {
        Ok(receipt) => {
            let final_dir = root.join(&receipt.snapshot_id);
            if final_dir.join(PAYLOAD_NAME).exists() {
                // Reuse: the STORED manifest is the authority. Identical content
                // staged under a different display name has a different manifest,
                // and only the stored one describes the fixed public bytes.
                let stored_manifest =
                    fs::read(final_dir.join(MANIFEST_NAME)).with_context(|| {
                        format!(
                            "existing share snapshot {} manifest is unreadable",
                            receipt.snapshot_id
                        )
                    })?;
                ensure!(
                    verify_share_snapshot(data_dir, &receipt.snapshot_id)?,
                    "existing share snapshot {} is corrupt",
                    receipt.snapshot_id
                );
                let manifest = parse_manifest(&stored_manifest)?;
                ensure!(
                    manifest.snapshot_id == receipt.snapshot_id,
                    "existing share snapshot {} manifest names another snapshot",
                    receipt.snapshot_id
                );
                ShareSnapshotReceipt {
                    manifest_sha256: sha256_hex(&stored_manifest),
                    ..receipt
                }
            } else {
                fs::rename(&staging, &final_dir).with_context(|| {
                    format!(
                        "failed to move staged snapshot into {}",
                        final_dir.display()
                    )
                })?;
                set_read_only(&final_dir.join(MANIFEST_NAME))?;
                receipt
            }
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
    };
    // On the rename path the staging directory no longer exists; removal is only
    // a cleanup for the reuse path and never a success condition.
    let _ = fs::remove_dir_all(&staging);
    Ok(receipt)
}

/// Validate a snapshot id (64 lowercase hex) and return the payload path:
/// the file itself for a `file` snapshot, the tree root for a `directory`.
pub fn snapshot_payload_root(data_dir: &Path, snapshot_id: &str) -> Result<PathBuf> {
    ensure_valid_snapshot_id(snapshot_id)?;
    let payload = data_dir
        .join(SHARE_SNAPSHOTS_DIR)
        .join(snapshot_id)
        .join(PAYLOAD_NAME);
    ensure!(
        payload.exists(),
        "share snapshot {} does not exist",
        snapshot_id
    );
    Ok(payload)
}

/// Read the stored manifest of one snapshot and only return it when its bytes
/// hash to `trusted_manifest_sha256` — the digest the share record (S1) stored
/// when the share was created. A manifest swapped on disk after the fact is
/// refused, so public serving always sees the bytes the share minted.
pub fn read_share_snapshot_manifest(
    data_dir: &Path,
    snapshot_id: &str,
    trusted_manifest_sha256: &str,
) -> Result<SnapshotManifest> {
    ensure_valid_snapshot_id(snapshot_id)?;
    ensure_valid_snapshot_id(trusted_manifest_sha256)?;
    let manifest_bytes = fs::read(
        data_dir
            .join(SHARE_SNAPSHOTS_DIR)
            .join(snapshot_id)
            .join(MANIFEST_NAME),
    )
    .with_context(|| format!("share snapshot {} manifest is unreadable", snapshot_id))?;
    ensure!(
        manifest_bytes.len() <= MAX_MANIFEST_BYTES,
        "share snapshot manifest exceeds the size limit"
    );
    ensure!(
        sha256_hex(&manifest_bytes) == trusted_manifest_sha256,
        "share snapshot {} manifest does not match the trusted digest",
        snapshot_id
    );
    parse_manifest(&manifest_bytes)
}

/// Open one entry of a snapshot by its manifest path — the manifest on disk is
/// the shape authority (the serving route digest-verifies it first through
/// [`read_share_snapshot_manifest`]). Works for `file` snapshots (the payload IS
/// the file) and `directory` snapshots alike; the entry's size and digest are
/// verified against the manifest before the file is returned, so a mismatching
/// payload never serves.
pub fn open_snapshot_entry(
    data_dir: &Path,
    snapshot_id: &str,
    relative: &str,
) -> Result<SnapshotEntry> {
    ensure_valid_snapshot_id(snapshot_id)?;
    ensure_valid_relative_path(relative)?;
    let snapshot_dir = data_dir.join(SHARE_SNAPSHOTS_DIR).join(snapshot_id);
    let manifest = parse_manifest(
        &fs::read(snapshot_dir.join(MANIFEST_NAME))
            .with_context(|| format!("share snapshot {} manifest is unreadable", snapshot_id))?,
    )?;
    ensure!(
        manifest.snapshot_id == snapshot_id,
        "share snapshot {} manifest names another snapshot",
        snapshot_id
    );
    let entry = manifest
        .entries
        .iter()
        .find(|entry| entry.path == relative)
        .with_context(|| format!("share snapshot {} has no entry {relative}", snapshot_id))?;
    let path = manifest_entry_disk_path(&snapshot_dir, manifest.kind.as_str(), &entry.path)?;
    let metadata = fs::symlink_metadata(&path)
        .with_context(|| format!("share snapshot entry {} does not exist", relative))?;
    ensure!(
        !metadata.is_symlink(),
        "share snapshot entry must not be a symlink"
    );
    ensure!(
        metadata.is_file(),
        "share snapshot entry is not a regular file"
    );
    // Canonical containment: even a payload-internal link must not escape.
    let canonical_root = snapshot_dir.join(PAYLOAD_NAME).canonicalize()?;
    let canonical_entry = path.canonicalize()?;
    ensure!(
        canonical_entry.starts_with(&canonical_root),
        "share snapshot entry escapes the snapshot payload"
    );
    let (byte_size, sha256) = hash_regular_file(&path)?;
    ensure!(
        byte_size == entry.byte_size && sha256 == entry.sha256,
        "share snapshot entry {} does not match the manifest",
        relative
    );
    Ok(SnapshotEntry {
        relative_path: relative.to_string(),
        sha256,
        byte_size,
        path,
    })
}

/// Re-verify a stored snapshot against its manifest: every entry must still be
/// a regular file with the recorded size and SHA-256. Returns `false` when the
/// payload no longer matches (tampered, truncated or replaced).
pub fn verify_share_snapshot(data_dir: &Path, snapshot_id: &str) -> Result<bool> {
    ensure_valid_snapshot_id(snapshot_id)?;
    let snapshot_dir = data_dir.join(SHARE_SNAPSHOTS_DIR).join(snapshot_id);
    let manifest_bytes = match fs::read(snapshot_dir.join(MANIFEST_NAME)) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(false),
    };
    ensure!(
        manifest_bytes.len() <= MAX_MANIFEST_BYTES,
        "share snapshot manifest exceeds the size limit"
    );
    let manifest = match parse_manifest(&manifest_bytes) {
        Ok(manifest) => manifest,
        Err(_) => return Ok(false),
    };
    if manifest.schema_version != SHARE_SNAPSHOT_SCHEMA_VERSION
        || manifest.snapshot_id != snapshot_id
    {
        return Ok(false);
    }
    for entry in &manifest.entries {
        let Ok(path) = manifest_entry_disk_path(&snapshot_dir, manifest.kind.as_str(), &entry.path)
        else {
            return Ok(false);
        };
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            return Ok(false);
        };
        if metadata.is_symlink() || !metadata.is_file() || metadata.len() != entry.byte_size {
            return Ok(false);
        }
        let Ok((byte_size, sha256)) = hash_regular_file(&path) else {
            return Ok(false);
        };
        if byte_size != entry.byte_size || sha256 != entry.sha256 {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The manifest's display-relative path mapped to disk. `file` snapshots store
/// their single file as the payload itself; `directory` snapshots store it under
/// `payload/<path>`.
fn manifest_entry_disk_path(snapshot_dir: &Path, kind: &str, relative: &str) -> Result<PathBuf> {
    ensure_valid_relative_path(relative)?;
    if kind == "file" {
        return Ok(snapshot_dir.join(PAYLOAD_NAME));
    }
    Ok(snapshot_dir.join(PAYLOAD_NAME).join(relative))
}

/// Write the manifest NEXT TO the staged payload (never into the final
/// directory, which does not exist yet) and return its bytes' SHA-256.
fn write_staging_manifest(
    staging: &Path,
    snapshot_id: &str,
    kind: &str,
    root_name: &str,
    byte_size: u64,
    file_count: u64,
    payload: &Path,
) -> Result<String> {
    let entries = if kind == "file" {
        let (entry_byte_size, entry_sha256) = hash_regular_file(payload)?;
        vec![ManifestEntry {
            path: root_name.to_string(),
            sha256: entry_sha256,
            byte_size: entry_byte_size,
        }]
    } else {
        let mut entries = Vec::new();
        collect_directory_entries(payload, "", &mut entries)?;
        entries.sort_by(|left, right| left.path.cmp(&right.path));
        entries
    };
    let manifest = SnapshotManifest {
        schema_version: SHARE_SNAPSHOT_SCHEMA_VERSION,
        snapshot_id: snapshot_id.to_string(),
        kind: kind.to_string(),
        root_name: root_name.to_string(),
        byte_size,
        file_count,
        entries,
    };
    let bytes = serde_json::to_vec_pretty(&manifest)?;
    fs::write(staging.join(MANIFEST_NAME), &bytes)
        .with_context(|| format!("failed to write staged manifest in {}", staging.display()))?;
    Ok(sha256_hex(&bytes))
}

/// Walk the copied tree (no symlink can exist — the engine refuses them) and
/// record every regular file's size and SHA-256. Depth is bounded by the
/// engine's copy itself.
fn collect_directory_entries(
    directory: &Path,
    prefix: &str,
    entries: &mut Vec<ManifestEntry>,
) -> Result<()> {
    let mut children: Vec<(String, PathBuf, bool)> = Vec::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_directory = entry.metadata()?.is_dir();
        children.push((name, entry.path(), is_directory));
    }
    children.sort_by(|left, right| left.0.cmp(&right.0));
    for (name, path, is_directory) in children {
        let relative = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        if is_directory {
            collect_directory_entries(&path, &relative, entries)?;
        } else {
            let metadata = fs::symlink_metadata(&path)?;
            ensure!(
                !metadata.is_symlink(),
                "share snapshot payload must not contain symlinks"
            );
            ensure!(
                metadata.is_file(),
                "share snapshot payload must contain only regular files"
            );
            let (byte_size, sha256) = hash_regular_file(&path)?;
            entries.push(ManifestEntry {
                path: relative,
                sha256,
                byte_size,
            });
        }
    }
    Ok(())
}

fn parse_manifest(bytes: &[u8]) -> Result<SnapshotManifest> {
    ensure!(
        bytes.len() <= MAX_MANIFEST_BYTES,
        "share snapshot manifest exceeds the size limit"
    );
    serde_json::from_slice(bytes).context("share snapshot manifest is unreadable")
}

fn hash_regular_file(path: &Path) -> Result<(u64, String)> {
    let file: File = open_source_without_following(path)
        .with_context(|| format!("failed to open {}", path.display()))?;
    let metadata = file.metadata()?;
    ensure!(
        !metadata.is_dir(),
        "cannot hash a directory as a regular file"
    );
    let mut hasher = Sha256::new();
    let mut reader = BufReader::new(file);
    let mut buffer = [0_u8; 64 * 1024];
    let mut byte_size = 0_u64;
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        byte_size = byte_size
            .checked_add(read as u64)
            .context("share snapshot file size overflow")?;
        hasher.update(&buffer[..read]);
    }
    Ok((byte_size, format!("{:x}", hasher.finalize())))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn ensure_valid_snapshot_id(snapshot_id: &str) -> Result<()> {
    ensure!(
        snapshot_id.len() == 64 && snapshot_id.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "share snapshot id must be 64 hex characters"
    );
    Ok(())
}

/// A display-relative path: forward slashes only, no empty/`..`/`.` components,
/// no absolute form, no control bytes, and every segment passes the same leaf
/// rules the attachment path applies (reserved devices, trailing dot/space).
pub(crate) fn validated_relative_path(relative: &str) -> Result<&str> {
    ensure!(
        !relative.is_empty(),
        "share snapshot path must not be empty"
    );
    ensure!(relative.len() <= 1024, "share snapshot path is too long");
    ensure!(
        relative.bytes().all(|byte| byte >= 0x20 && byte != 0x7f),
        "share snapshot path must not contain control bytes"
    );
    ensure!(
        !relative.contains('\\'),
        "share snapshot path must use forward slashes"
    );
    ensure!(
        !relative.starts_with('/') && !relative.contains(':'),
        "share snapshot path must be relative"
    );
    for segment in relative.split('/') {
        validate_runtime_safe_leaf(segment)
            .context("share snapshot path segment is not a safe name")?;
    }
    Ok(relative)
}

fn ensure_valid_relative_path(relative: &str) -> Result<()> {
    validated_relative_path(relative).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_root(label: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("share-snapshot-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn read_manifest(root: &Path, snapshot_id: &str) -> SnapshotManifest {
        serde_json::from_slice(
            &fs::read(
                root.join(SHARE_SNAPSHOTS_DIR)
                    .join(snapshot_id)
                    .join(MANIFEST_NAME),
            )
            .unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn file_snapshot_is_content_addressed_with_manifest() {
        let root = temp_root("file");
        let source = root.join("src").join("report.html");
        write_file(&source, b"<html><body>hi</body></html>");
        let receipt = create_share_snapshot(&root, &source).unwrap();
        assert_eq!(receipt.kind, "file");
        assert_eq!(receipt.file_count, 1);
        let payload = snapshot_payload_root(&root, &receipt.snapshot_id).unwrap();
        assert!(payload.is_file());
        assert!(verify_share_snapshot(&root, &receipt.snapshot_id).unwrap());
        // The stored manifest hashes to the receipt digest.
        let stored = fs::read(
            root.join(SHARE_SNAPSHOTS_DIR)
                .join(&receipt.snapshot_id)
                .join(MANIFEST_NAME),
        )
        .unwrap();
        assert_eq!(sha256_hex(&stored), receipt.manifest_sha256);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn directory_snapshot_records_every_file_and_detects_tampering() {
        let root = temp_root("dir");
        let source = root.join("src-dir");
        write_file(&source.join("nested").join("a.txt"), b"alpha");
        write_file(&source.join("b.txt"), b"beta");
        let receipt = create_share_snapshot(&root, &source).unwrap();
        assert_eq!(receipt.kind, "directory");
        assert_eq!(receipt.file_count, 2);
        let manifest = read_manifest(&root, &receipt.snapshot_id);
        assert_eq!(manifest.entries.len(), 2);
        assert!(
            manifest
                .entries
                .iter()
                .any(|entry| entry.path == "nested/a.txt")
        );
        // Tampering is detected. The payload is stored read-only, so an external
        // writer must clear that first; verification catches the changed bytes.
        let payload = snapshot_payload_root(&root, &receipt.snapshot_id).unwrap();
        let tampered = payload.join("b.txt");
        let mut perms = fs::metadata(&tampered).unwrap().permissions();
        assert!(
            perms.readonly(),
            "snapshot payload must be stored read-only"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            perms.set_mode(0o600);
        }
        #[cfg(not(unix))]
        perms.set_readonly(false);
        fs::set_permissions(&tampered, perms).unwrap();
        fs::write(&tampered, b"BETA!").unwrap();
        assert!(!verify_share_snapshot(&root, &receipt.snapshot_id).unwrap());
        // Release the read-only payload entries before removing the tree.
        crate::local_attachment_snapshot::make_owned_tree_removable(&root).unwrap();
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn reuse_returns_the_stored_manifest_digest() {
        let root = temp_root("reuse");
        // Same bytes, different display names: identical snapshot id. The reuse
        // path must report the STORED manifest digest, not the freshly staged
        // one — the staged manifest under the new name is never written anywhere.
        let first_source = root.join("weekly-report.html");
        write_file(&first_source, b"same bytes");
        let first = create_share_snapshot(&root, &first_source).unwrap();
        let stored = fs::read(
            root.join(SHARE_SNAPSHOTS_DIR)
                .join(&first.snapshot_id)
                .join(MANIFEST_NAME),
        )
        .unwrap();
        let second_source = root.join("other-name.html");
        write_file(&second_source, b"same bytes");
        let second = create_share_snapshot(&root, &second_source).unwrap();
        assert_eq!(second.snapshot_id, first.snapshot_id);
        assert_eq!(second.manifest_sha256, sha256_hex(&stored));
        assert_eq!(
            second.manifest_sha256, first.manifest_sha256,
            "reuse reports the stored manifest, which is the first creation's"
        );
        // The trusted-digest reader refuses a mismatching expectation.
        assert!(
            read_share_snapshot_manifest(&root, &first.snapshot_id, &first.manifest_sha256).is_ok()
        );
        assert!(read_share_snapshot_manifest(&root, &first.snapshot_id, &"0".repeat(64)).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn snapshot_id_shape_is_enforced() {
        let root = temp_root("shape");
        assert!(snapshot_payload_root(&root, "nothex").is_err());
        assert!(open_snapshot_entry(&root, "nothex", "a.txt").is_err());
        assert!(verify_share_snapshot(&root, "nothex").is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn entry_paths_refuse_traversal_and_absolute_forms() {
        let root = temp_root("entry");
        let source = root.join("dir-src");
        write_file(&source.join("a.txt"), b"data");
        let receipt = create_share_snapshot(&root, &source).unwrap();
        for bad in [
            "../escape.txt",
            "a/../b.txt",
            "ok/.",
            "con.txt",
            "trailing.",
            "trailing ",
            "",
            "with\\backslash.txt",
            "C:colon.txt",
        ] {
            assert!(
                open_snapshot_entry(&root, &receipt.snapshot_id, bad).is_err(),
                "path {bad:?} must be refused"
            );
        }
        let entry = open_snapshot_entry(&root, &receipt.snapshot_id, "a.txt").unwrap();
        assert_eq!(entry.sha256.len(), 64);
        assert_eq!(entry.byte_size, 4);
        crate::camp_attachment::remove_managed_attachment_tree(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_sources_are_refused_by_the_engine() {
        let root = temp_root("symlink");
        let real = root.join("real-dir");
        write_file(&real.join("a.txt"), b"data");
        let link = root.join("link-dir");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(create_share_snapshot(&root, &link).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn manifest_root_name_follows_the_source_leaf() {
        let root = temp_root("rootname");
        let source = root.join("weekly-report.html");
        write_file(&source, b"<html></html>");
        let receipt = create_share_snapshot(&root, &source).unwrap();
        let manifest = read_manifest(&root, &receipt.snapshot_id);
        assert_eq!(manifest.root_name, "weekly-report.html");
        assert_eq!(manifest.entries[0].path, "weekly-report.html");
        // A file-kind snapshot serves its single entry through the same reader:
        // no is_dir gate, digest verified against the manifest.
        let entry = open_snapshot_entry(&root, &receipt.snapshot_id, "weekly-report.html").unwrap();
        assert_eq!(entry.byte_size, manifest.entries[0].byte_size);
        assert_eq!(entry.sha256, manifest.entries[0].sha256);
        assert!(open_snapshot_entry(&root, &receipt.snapshot_id, "missing.html").is_err());
        fs::remove_dir_all(&root).unwrap();
    }
}
