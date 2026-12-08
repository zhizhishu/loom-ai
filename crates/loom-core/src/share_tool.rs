//! Pi share-page service: the pending user confirmation for one generated page,
//! bound to the Run that asked for it, plus the single seam where a confirmed
//! page becomes a share through S1's store (`crate::shares`).
//!
//! Flow (one tool call = three CLI operations through the trusted bound CLI):
//! 1. `share.page.request` — Core reads the page bytes, hashes them and stores a
//!    pending request bound to (run, epoch). Core composes the exact dialog title
//!    and message, ending with the `loom-share-confirm:<requestId>` marker line.
//! 2. The Pi bridge shows that message verbatim through `ctx.ui.confirm`; the
//!    user's real answer arrives through the existing extension-UI channel
//!    (`pi.extensionUi.respond`), which calls [`PendingShares::record_dialog_confirm`].
//! 3. `share.page.confirm` — Core refuses unless the pending request is still
//!    live, still bound to this Run, and carries the human confirmation. Only
//!    then are the bytes frozen into the immutable snapshot store
//!    (`crate::share_snapshot`) and the link minted through `crate::shares`.
//!
//! The model never supplies the decision: there is no `confirmed` parameter, no
//! owner identity and no token in any input schema. Ownership is derived from the
//! authenticated Run; the mint happens in the sharer's own database.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, bail, ensure};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{db::Database, share_snapshot};

/// Must mirror `SHARE_CONFIRM_MARKER_PREFIX` in `pi/managed-share-tool.ts`.
pub const SHARE_CONFIRM_MARKER_PREFIX: &str = "loom-share-confirm:";

/// Extract the PENDING REQUEST id embedded in a dialog message's marker line.
/// The Pi dialog id is a different identifier — the share tool's pending
/// request is addressed only through this marker.
pub fn pending_request_id_from_marker(message: &str) -> Option<&str> {
    let line = message
        .lines()
        .find(|line| line.starts_with(SHARE_CONFIRM_MARKER_PREFIX))?;
    let request_id = line.trim_start_matches(SHARE_CONFIRM_MARKER_PREFIX).trim();
    let mut parts = request_id.split('-');
    if parts.clone().count() != 5
        || !parts.all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        return None;
    }
    Some(request_id)
}
/// The closed expiry choices, exactly the bridge's enum strings.
pub const SHARE_EXPIRY_STRINGS: [&str; 4] = ["1d", "7d", "30d", "never"];
pub const SHARE_PAGE_MAX_BYTES: usize = 2 * 1024 * 1024;
pub const SHARE_PAGE_TITLE_MAX_CHARS: usize = 200;
/// How long a pending request waits for the user's dialog answer. The dialog
/// itself times out at the same bound; the Run can always be stopped.
const PENDING_TTL: Duration = Duration::from_secs(10 * 60);

/// Map the bridge's closed expiry strings onto S1's `expires_in_days`.
pub fn parse_share_expiry(value: &str) -> Result<Option<u32>> {
    match value {
        "1d" => Ok(Some(1)),
        "7d" => Ok(Some(7)),
        "30d" => Ok(Some(30)),
        "never" => Ok(None),
        other => bail!("share expiry must be one of {SHARE_EXPIRY_STRINGS:?}, got {other:?}"),
    }
}

fn expiry_label(expiry: &str) -> &'static str {
    match expiry {
        "1d" => "1 天 · 1 day",
        "7d" => "7 天 · 7 days",
        "30d" => "30 天 · 30 days",
        _ => "永不过期 · never expires",
    }
}

fn human_bytes(byte_size: usize) -> String {
    if byte_size >= 1024 * 1024 {
        format!("{:.1} MB", byte_size as f64 / (1024.0 * 1024.0))
    } else if byte_size >= 1024 {
        format!("{:.1} KB", byte_size as f64 / 1024.0)
    } else {
        format!("{byte_size} B")
    }
}

/// One pending page share, awaiting the user's real dialog answer.
#[derive(Debug, Clone)]
pub struct PendingPageShare {
    pub request_id: String,
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub title: String,
    pub expiry: String,
    pub sha256: String,
    pub byte_size: usize,
    pub content: Vec<u8>,
    pub created_at: Instant,
    pub human_confirmed: bool,
}

/// What `share.page.request` returns: the Core-composed dialog strings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedSharePage {
    pub request_id: String,
    pub dialog_title: String,
    pub dialog_message: String,
    pub sha256: String,
    pub byte_size: usize,
}

/// The minted link. `url_path` is the public path `/s/<token>`; the token itself
/// is never stored anywhere in plaintext (S1 stores only its hash).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MintedPageShare {
    pub share_id: String,
    pub url_path: String,
    pub expires_at: Option<String>,
}

/// The Run-scoped pending store. One Run holds at most one pending request: a
/// new request supersedes the old one, so a retried call cannot accumulate
/// unconfirmed state.
#[derive(Default)]
pub struct PendingShares {
    pending: Mutex<HashMap<String, PendingPageShare>>,
}

impl PendingShares {
    /// Validate and store one pending request for this Run. Fails closed on a
    /// bad title, an unknown expiry or an out-of-bounds payload.
    pub fn prepare(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
        title: &str,
        expiry: &str,
        content: Vec<u8>,
    ) -> Result<PreparedSharePage> {
        ensure!(
            !agent_run_id.trim().is_empty(),
            "share request has no Run identity"
        );
        let title = title.trim();
        ensure!(
            !title.is_empty() && title.chars().count() <= SHARE_PAGE_TITLE_MAX_CHARS,
            "share page title must be 1..={SHARE_PAGE_TITLE_MAX_CHARS} characters"
        );
        parse_share_expiry(expiry)?;
        ensure!(
            !content.is_empty() && content.len() <= SHARE_PAGE_MAX_BYTES,
            "share page must be 1..={SHARE_PAGE_MAX_BYTES} bytes"
        );
        let mut hasher = Sha256::new();
        hasher.update(&content);
        let sha256 = format!("{:x}", hasher.finalize());
        let request_id = uuid::Uuid::new_v4().to_string();
        let (dialog_title, dialog_message) =
            compose_dialog(title, expiry, &sha256, content.len(), &request_id);
        let byte_size = content.len();
        let mut pending = self.pending.lock().expect("share pending lock");
        pending.retain(|_, entry| entry.created_at.elapsed() < PENDING_TTL);
        pending.retain(|_, entry| entry.agent_run_id != agent_run_id);
        pending.insert(
            request_id.clone(),
            PendingPageShare {
                request_id: request_id.clone(),
                agent_run_id: agent_run_id.to_string(),
                execution_epoch,
                title: title.to_string(),
                expiry: expiry.to_string(),
                sha256: sha256.clone(),
                byte_size,
                content,
                created_at: Instant::now(),
                human_confirmed: false,
            },
        );
        Ok(PreparedSharePage {
            request_id,
            dialog_title,
            dialog_message,
            sha256,
            byte_size,
        })
    }

    /// Record that a human answered the dialog bearing this request's identity.
    /// Only the application's `pi.extensionUi.respond` handler calls this —
    /// after `answer_ui` matched the dialog and confirmed the answer shape.
    /// The answered dialog must be EXACTLY the strings Core composed for this
    /// pending request (title and message, not just the marker line): a dialog
    /// that merely embeds the marker but shows different content is refused and
    /// never sets the flag. Unknown or expired ids are a no-op: dialogs may be
    /// answered after their request expired, and that must not resurrect anything.
    pub fn record_dialog_confirm(
        &self,
        request_id: &str,
        dialog_title: &str,
        dialog_message: &str,
        confirmed: bool,
    ) {
        if !confirmed {
            return;
        }
        if let Ok(mut pending) = self.pending.lock() {
            if let Some(entry) = pending.get_mut(request_id) {
                if entry.created_at.elapsed() >= PENDING_TTL {
                    return;
                }
                let (expected_title, expected_message) = compose_dialog(
                    &entry.title,
                    &entry.expiry,
                    &entry.sha256,
                    entry.byte_size,
                    &entry.request_id,
                );
                if dialog_title == expected_title && dialog_message == expected_message {
                    entry.human_confirmed = true;
                }
            }
        }
    }

    /// Consume the pending request for a confirm: it must be live, bound to this
    /// exact Run and epoch, and carry the human confirmation.
    pub fn take_confirmed(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
        request_id: &str,
    ) -> Result<PendingPageShare> {
        let mut pending = self.pending.lock().expect("share pending lock");
        let entry = pending
            .get(request_id)
            .filter(|entry| entry.created_at.elapsed() < PENDING_TTL)
            .context("share request expired or is unknown")
            .map_err(|_| anyhow::anyhow!("share.request_expired"))?;
        ensure!(
            entry.agent_run_id == agent_run_id && entry.execution_epoch == execution_epoch,
            "share request is bound to another Run"
        );
        ensure!(entry.human_confirmed, "share.confirmation_missing");
        Ok(pending.remove(request_id).expect("entry just checked"))
    }

    /// Discard one pending request on the user's decline. Returns whether an
    /// entry was removed; a TTL-expired request was already gone.
    pub fn cancel(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
        request_id: &str,
    ) -> Result<bool> {
        let mut pending = self.pending.lock().expect("share pending lock");
        let Some(entry) = pending.get(request_id) else {
            return Ok(false);
        };
        ensure!(
            entry.agent_run_id == agent_run_id && entry.execution_epoch == execution_epoch,
            "share request is bound to another Run"
        );
        Ok(pending.remove(request_id).is_some())
    }
}

/// The exact dialog the user answers — bilingual (界面文案中英双语齐全), plain
/// words, no transport jargon. The Pi bridge shows these strings verbatim; the
/// marker line ties the answer to THIS request, and the confirm path additionally
/// compares the whole answered dialog against these exact strings.
fn compose_dialog(
    title: &str,
    expiry: &str,
    sha256: &str,
    byte_size: usize,
    request_id: &str,
) -> (String, String) {
    (
        "分享网页 · Share a web page".to_string(),
        format!(
            "助手想把一个网页分享为公开链接，需要你确认。 The assistant wants to share one web page as a public link.\n\
             确认后任何人可打开此链接，你可在“我的分享”里随时停止。 Confirming creates a link anyone can open; stop it anytime under My Shares.\n\
             标题 Title：{title}\n\
             内容 Content：单文件网页 single-file page，{human_size}，校验值 fingerprint {hash}…\n\
             有效期 Valid for：{expiry_label}\n\
             {SHARE_CONFIRM_MARKER_PREFIX}{request_id}",
            human_size = human_bytes(byte_size),
            hash = &sha256[..12],
            expiry_label = expiry_label(expiry),
        ),
    )
}

/// THE S1 CONVERGENCE POINT (lead, 2026-12-03): the page reference names this
/// module's `share-snapshots/<digest>` store — S1's converged `ShareObjectRef::Page`.
/// This is the only place S3 names the page reference shape.
fn page_object_ref(
    receipt: &share_snapshot::ShareSnapshotReceipt,
    media_type: &str,
    title: &str,
) -> crate::shares::ShareObjectRef {
    crate::shares::ShareObjectRef::Page {
        snapshot_id: receipt.snapshot_id.clone(),
        manifest_sha256: receipt.manifest_sha256.clone(),
        media_type: media_type.to_string(),
        title: title.to_string(),
    }
}

/// The one mint call: freeze the confirmed page bytes into the snapshot store
/// and create the share through S1. Called only from the `share.page.confirm`
/// dispatcher arm with the authenticated Run's owner; never from web params.
pub fn mint_page_share(
    database: &mut Database,
    data_dir: &std::path::Path,
    owner_user_id: &str,
    title: &str,
    expiry: &str,
    content: Vec<u8>,
) -> Result<MintedPageShare> {
    // The page file is staged inside the snapshot store's own staging directory:
    // the engine re-hashes and locks the bytes, and this staged handoff is
    // removed once the snapshot exists.
    let staging = data_dir
        .join(share_snapshot::SHARE_SNAPSHOTS_DIR)
        .join(".staging");
    std::fs::create_dir_all(&staging).context("share page staging directory is unavailable")?;
    let page_path = staging.join(format!("share-page-{}.html", uuid::Uuid::new_v4()));
    std::fs::write(&page_path, &content).context("share page bytes could not be staged")?;
    let receipt = match share_snapshot::create_share_snapshot(data_dir, &page_path) {
        Ok(receipt) => receipt,
        Err(error) => {
            let _ = std::fs::remove_file(&page_path);
            return Err(error.context("share page could not be frozen"));
        }
    };
    let _ = std::fs::remove_file(&page_path);
    let created = crate::shares::create(
        database,
        crate::shares::ShareCreateInput {
            owner_user_id: owner_user_id.to_string(),
            object_ref: page_object_ref(&receipt, "text/html", title),
            expires_in_days: parse_share_expiry(expiry)?,
        },
    )
    .context("share link could not be created")?;
    Ok(MintedPageShare {
        share_id: created.id,
        url_path: format!("/s/{}", created.token),
        expires_at: created.expires_at,
    })
}

/// THE S1 CONVERGENCE POINT (frozen copies): the same store for a directory or
/// file copy share, as created by the `shares.copy` dispatcher arm. `title`
/// keeps the picked display name stable even when the manifest shows its own.
pub fn snapshot_object_ref(
    receipt: &share_snapshot::ShareSnapshotReceipt,
    title: Option<&str>,
) -> crate::shares::ShareObjectRef {
    crate::shares::ShareObjectRef::SnapshotDir {
        snapshot_id: receipt.snapshot_id.clone(),
        manifest_sha256: receipt.manifest_sha256.clone(),
        title: title.map(|title| title.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(entry: &PendingShares, run: &str, epoch: i64) -> PreparedSharePage {
        entry
            .prepare(
                run,
                epoch,
                "本周总结",
                "7d",
                b"<html><body>x</body></html>".to_vec(),
            )
            .unwrap()
    }

    #[test]
    fn prepare_composes_dialog_with_marker_and_supersedes_per_run() {
        let pending = PendingShares::default();
        let first = request(&pending, "run-1", 3);
        assert_eq!(first.dialog_title, "分享网页 · Share a web page");
        assert!(first.dialog_message.contains("标题 Title：本周总结"));
        assert!(
            first
                .dialog_message
                .contains("有效期 Valid for：7 天 · 7 days")
        );
        assert!(
            first.dialog_message.contains(&format!(
                "{SHARE_CONFIRM_MARKER_PREFIX}{}",
                first.request_id
            )),
            "the dialog names this exact request"
        );
        // A second request from the same Run supersedes the first.
        let second = request(&pending, "run-1", 3);
        assert!(
            pending
                .take_confirmed("run-1", 3, &first.request_id)
                .is_err()
        );
        assert!(
            pending
                .take_confirmed("run-1", 3, &second.request_id)
                .is_err()
        );
        // Until a human confirmed with the EXACT composed strings.
        pending.record_dialog_confirm(
            &second.request_id,
            &second.dialog_title,
            &second.dialog_message,
            true,
        );
        let taken = pending
            .take_confirmed("run-1", 3, &second.request_id)
            .unwrap();
        assert_eq!(taken.sha256, second.sha256);
        // Consumed: a second confirm is refused.
        assert!(
            pending
                .take_confirmed("run-1", 3, &second.request_id)
                .is_err()
        );
    }

    #[test]
    fn confirm_is_run_and_epoch_bound() {
        let pending = PendingShares::default();
        let prepared = request(&pending, "run-1", 3);
        pending.record_dialog_confirm(
            &prepared.request_id,
            &prepared.dialog_title,
            &prepared.dialog_message,
            true,
        );
        assert!(
            pending
                .take_confirmed("run-2", 3, &prepared.request_id)
                .is_err()
        );
        assert!(
            pending
                .take_confirmed("run-1", 4, &prepared.request_id)
                .is_err()
        );
        assert!(
            pending
                .take_confirmed("run-1", 3, &prepared.request_id)
                .is_ok()
        );
    }

    #[test]
    fn only_the_exact_composed_dialog_confirms() {
        let pending = PendingShares::default();
        let prepared = request(&pending, "run-1", 3);
        // A different dialog that merely embeds the marker never flips the flag.
        let forged = format!(
            "其他内容 other content\n{SHARE_CONFIRM_MARKER_PREFIX}{}",
            prepared.request_id
        );
        pending.record_dialog_confirm(
            &prepared.request_id,
            "分享网页 · Share a web page",
            &forged,
            true,
        );
        let error = pending
            .take_confirmed("run-1", 3, &prepared.request_id)
            .unwrap_err();
        assert!(format!("{error:#}").contains("share.confirmation_missing"));
        // The marker alone, without the exact strings, is not enough.
        pending.record_dialog_confirm(
            &prepared.request_id,
            &prepared.dialog_title,
            &prepared.dialog_message,
            false,
        );
        assert!(
            pending
                .take_confirmed("run-1", 3, &prepared.request_id)
                .is_err()
        );
        // The exact strings do.
        pending.record_dialog_confirm(
            &prepared.request_id,
            &prepared.dialog_title,
            &prepared.dialog_message,
            true,
        );
        assert!(
            pending
                .take_confirmed("run-1", 3, &prepared.request_id)
                .is_ok()
        );
    }

    #[test]
    fn decline_records_only_for_known_ids_and_cancel_respects_binding() {
        let pending = PendingShares::default();
        pending.record_dialog_confirm("unknown-id", "t", "m", true);
        let prepared = request(&pending, "run-1", 3);
        // Without the human answer, confirm is refused with the specific code.
        let error = pending
            .take_confirmed("run-1", 3, &prepared.request_id)
            .unwrap_err();
        assert!(format!("{error:#}").contains("share.confirmation_missing"));
        // An answer after the request is gone is a harmless no-op.
        pending.record_dialog_confirm(
            &prepared.request_id,
            &prepared.dialog_title,
            &prepared.dialog_message,
            true,
        );
        assert!(pending.cancel("run-1", 3, &prepared.request_id).unwrap());
        pending.record_dialog_confirm(
            &prepared.request_id,
            &prepared.dialog_title,
            &prepared.dialog_message,
            true,
        );
        assert!(!pending.cancel("run-1", 3, &prepared.request_id).unwrap());
        // Another Run cannot cancel someone else's request.
        let prepared = request(&pending, "run-1", 3);
        assert!(pending.cancel("run-2", 3, &prepared.request_id).is_err());
    }

    #[test]
    fn prepare_fails_closed_on_bad_inputs() {
        let pending = PendingShares::default();
        assert!(
            pending
                .prepare("run-1", 1, "", "7d", b"<html/>".to_vec())
                .is_err()
        );
        assert!(
            pending
                .prepare("run-1", 1, &"长".repeat(201), "7d", b"<html/>".to_vec())
                .is_err()
        );
        assert!(
            pending
                .prepare("run-1", 1, "标题", "forever", b"<html/>".to_vec())
                .is_err()
        );
        assert!(
            pending
                .prepare("run-1", 1, "标题", "7d", Vec::new())
                .is_err()
        );
        assert!(
            pending
                .prepare(
                    "run-1",
                    1,
                    "标题",
                    "7d",
                    vec![0u8; SHARE_PAGE_MAX_BYTES + 1]
                )
                .is_err()
        );
        assert!(
            pending
                .prepare("", 1, "标题", "7d", b"<html/>".to_vec())
                .is_err()
        );
        // Boundaries accepted.
        assert!(
            pending
                .prepare(
                    "run-1",
                    1,
                    "标题",
                    "never",
                    vec![0x20; SHARE_PAGE_MAX_BYTES]
                )
                .is_ok()
        );
    }

    #[test]
    fn expiry_maps_to_s1_days() {
        assert_eq!(parse_share_expiry("1d").unwrap(), Some(1));
        assert_eq!(parse_share_expiry("7d").unwrap(), Some(7));
        assert_eq!(parse_share_expiry("30d").unwrap(), Some(30));
        assert_eq!(parse_share_expiry("never").unwrap(), None);
        assert!(parse_share_expiry("365d").is_err());
    }

    #[test]
    fn marker_extracts_the_pending_request_id_not_the_dialog_id() {
        let pending = PendingShares::default();
        let prepared = request(&pending, "run-1", 3);
        let extracted = pending_request_id_from_marker(&prepared.dialog_message).unwrap();
        assert_eq!(extracted, prepared.request_id);
        assert_ne!(extracted, "pi-dialog-id");
        assert!(pending_request_id_from_marker("没有标记 no marker").is_none());
        assert!(
            pending_request_id_from_marker(&format!("{SHARE_CONFIRM_MARKER_PREFIX}not-a-uuid"))
                .is_none()
        );
        // A forged dialog embedding someone else's marker does not become a
        // confirmation: the flag only sets on the exact composed strings.
        pending.record_dialog_confirm("other-id", "t", &prepared.dialog_message, true);
        assert!(
            pending
                .take_confirmed("run-1", 3, &prepared.request_id)
                .is_err()
        );
    }
}
