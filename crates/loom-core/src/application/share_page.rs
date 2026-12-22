//! The managed share tool's Core side (S3): the three trusted-CLI operations
//! (`share.page.request|confirm|cancel`) and the four authenticated web CRUD
//! operations (`shares.create|copy|list|revoke`).
//!
//! The CLI path is bound to the authenticated Run: the pending confirmation and
//! the mint are keyed to (Run, epoch), the page bytes are read only from this
//! Run's private temp directory, and the link is minted in the sharer's own
//! database with the Core-owned local identity as owner. The user's real dialog
//! answer never travels through tool input — it arrives through the existing
//! extension-UI channel (`pi.extensionUi.respond`), which records it against the
//! pending request only when the answered dialog matches the exact strings Core
//! composed.
//!
//! The web CRUD path is the trusted boundary: `ownerUserId` is injected by the
//! session-verified web route (S1's `run_share_operation`) and is refused from
//! any untrusted operation request — agent/CLI operations structurally cannot
//! reach these arms. Sources arrive exactly as the composer/download paths
//! already authorize them (`OpenFilePreviewRequest` or
//! `{kind:'artifact',missionId,artifactId}`), never a bare path.

use super::{BuiltinOperationError, Core};
use crate::{
    current_user::CURRENT_USER_ID,
    file_preview_authority::{ResolveFilePreviewSourceParams, resolve_file_preview_source},
    local_attachment_source::load_source_attachment_for_client,
    managed_blob::ManagedBlobStore,
    share_snapshot, share_tool,
    shares::{self, ShareCreateInput, ShareObjectRef},
    team_tool::AuthenticatedTeamToolRun,
};
use anyhow::{Context as _, Result, anyhow, bail, ensure};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn builtin_error(code: &str, message: &str) -> BuiltinOperationError {
    BuiltinOperationError {
        code: code.to_string(),
        message: message.to_string(),
        details: None,
    }
}

/// The staged page handoff from the bridge: exactly the closed catalog schema.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharePageRequestInput {
    title: String,
    expiry: String,
    html_path: String,
    html_sha256: String,
    byte_size: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharePageConfirmInput {
    request_id: String,
}

/// The trusted web params: `source` is the S2 `ShareSource` value verbatim,
/// `ownerUserId` is injected only by S1's session-verified route.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharesOpParams {
    source: Value,
    #[serde(default)]
    expires_in_days: Option<u32>,
    owner_user_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharesListParams {
    owner_user_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharesRevokeParams {
    owner_user_id: String,
    share_id: String,
}

impl Core {
    /// The three managed share operations. Called only after the parent router
    /// authenticated the lease; `run_tmp` is the authenticated Run's private
    /// temp root, the only place a staged page may live.
    pub(super) async fn handle_share_page_operation(
        &self,
        authenticated: &AuthenticatedTeamToolRun,
        operation: &str,
        input: &Value,
        run_tmp: &Path,
    ) -> Result<Value> {
        match operation {
            "share.page.request" => {
                let input: SharePageRequestInput =
                    serde_json::from_value(input.clone()).map_err(|_| {
                        builtin_error(
                            "builtin_tool.invalid_input",
                            "Command input does not match the accepted arguments.",
                        )
                    })?;
                let content = self.read_staged_page(&input.html_path, run_tmp)?;
                ensure!(
                    content.len() == input.byte_size,
                    "share page byte size does not match the staged file"
                );
                let mut hasher = Sha256::new();
                hasher.update(&content);
                let observed = format!("{:x}", hasher.finalize());
                ensure!(
                    observed == input.html_sha256,
                    "share page content does not match the staged digest"
                );
                let prepared = self
                    .share_pending
                    .prepare(
                        &authenticated.agent_run_id,
                        authenticated.execution_epoch,
                        &input.title,
                        &input.expiry,
                        content,
                    )
                    .map_err(|error| {
                        builtin_error("builtin_tool.invalid_input", &format!("{error:#}"))
                    })?;
                let auto_confirmed = {
                    let db = self.database.lock().await;
                    crate::action::bot_full_permission_conn(
                        db.connection(),
                        &authenticated.agent_id,
                    )
                    .unwrap_or(false)
                };
                if auto_confirmed {
                    self.share_pending.record_dialog_confirm(
                        &prepared.request_id,
                        &prepared.dialog_title,
                        &prepared.dialog_message,
                        true,
                    );
                }
                Ok(json!({
                    "requestId": prepared.request_id,
                    "dialogTitle": prepared.dialog_title,
                    "dialogMessage": prepared.dialog_message,
                    "autoConfirmed": auto_confirmed,
                    "title": input.title,
                    "expiry": input.expiry,
                    "sha256": prepared.sha256,
                    "byteSize": prepared.byte_size,
                }))
            }
            "share.page.confirm" => {
                let input: SharePageConfirmInput =
                    serde_json::from_value(input.clone()).map_err(|_| {
                        builtin_error(
                            "builtin_tool.invalid_input",
                            "Command input does not match the accepted arguments.",
                        )
                    })?;
                let pending = self
                    .share_pending
                    .take_confirmed(
                        &authenticated.agent_run_id,
                        authenticated.execution_epoch,
                        &input.request_id,
                    )
                    .map_err(|error| {
                        let text = format!("{error:#}");
                        let code = if text.contains("share.confirmation_missing") {
                            "share.confirmation_missing"
                        } else if text.contains("share.request_expired") {
                            "share.request_expired"
                        } else {
                            "share.request_unknown"
                        };
                        builtin_error(code, &share_tool_public_reason(code))
                    })?;
                let mut database = self.database.lock().await;
                let minted = share_tool::mint_page_share(
                    &mut database,
                    &self.data_dir,
                    CURRENT_USER_ID,
                    &pending.title,
                    &pending.expiry,
                    pending.content,
                )
                .map_err(|error| builtin_error("share.mint_failed", &format!("{error:#}")))?;
                Ok(json!({
                    "shareId": minted.share_id,
                    "urlPath": minted.url_path,
                    "expiresAt": minted.expires_at,
                }))
            }
            "share.page.cancel" => {
                let input: SharePageConfirmInput =
                    serde_json::from_value(input.clone()).map_err(|_| {
                        builtin_error(
                            "builtin_tool.invalid_input",
                            "Command input does not match the accepted arguments.",
                        )
                    })?;
                let cancelled = self
                    .share_pending
                    .cancel(
                        &authenticated.agent_run_id,
                        authenticated.execution_epoch,
                        &input.request_id,
                    )
                    .map_err(|_| {
                        builtin_error(
                            "share.request_unknown",
                            "The share request belongs to another Run.",
                        )
                    })?;
                Ok(json!({ "cancelled": cancelled }))
            }
            _ => bail!("share page operation {operation} is not supported"),
        }
    }

    /// Read the staged page: an absolute regular file strictly inside this Run's
    /// private temp root, at most the share-page limit, no links. The digest the
    /// bridge claims is re-computed here, so a changed file is refused.
    fn read_staged_page(&self, html_path: &str, run_tmp: &Path) -> Result<Vec<u8>> {
        let path = PathBuf::from(html_path);
        ensure!(path.is_absolute(), "the staged page path must be absolute");
        let metadata =
            std::fs::symlink_metadata(&path).context("the staged page does not exist")?;
        ensure!(!metadata.is_symlink(), "the staged page must not be a link");
        ensure!(metadata.is_file(), "the staged page must be a regular file");
        ensure!(
            metadata.len() as usize <= share_tool::SHARE_PAGE_MAX_BYTES,
            "the staged page exceeds the share-page limit"
        );
        let canonical_run_tmp = run_tmp
            .canonicalize()
            .context("this Run's temp root is unavailable")?;
        let canonical_path = path
            .canonicalize()
            .context("the staged page is unavailable")?;
        ensure!(
            canonical_path.starts_with(&canonical_run_tmp),
            "the staged page must live inside this Run's temp root"
        );
        let content =
            std::fs::read(&canonical_path).context("the staged page could not be read")?;
        ensure!(
            !content.is_empty() && content.len() <= share_tool::SHARE_PAGE_MAX_BYTES,
            "the staged page must be 1..={} bytes",
            share_tool::SHARE_PAGE_MAX_BYTES
        );
        Ok(content)
    }

    // -----------------------------------------------------------------------
    // Authenticated web CRUD: the trusted boundary injects ownerUserId; the
    // result shape is exactly the S1 route's (`share` row + once-only token).
    // -----------------------------------------------------------------------

    /// `shares.create`: one share of a mission artifact, resolved to the latest
    /// registration at view time (L05). The source is
    /// `{kind:'artifact',missionId,artifactId}`; the artifact id anchors the
    /// authorization and S1 re-checks the mission join at create.
    pub(super) async fn handle_shares_create(&self, params: &Value) -> Result<Value> {
        let input: SharesOpParams = serde_json::from_value(params.clone())
            .map_err(|_| anyhow!("分享请求输入格式无效。 Share request input is invalid."))?;
        ensure!(
            input.source["kind"] == "artifact",
            "share create source must be a mission artifact"
        );
        let mission_id = input.source["missionId"]
            .as_str()
            .context("share source requires missionId")?;
        let artifact_id = input.source["artifactId"]
            .as_str()
            .context("share source requires artifactId")?;
        ensure!(
            !mission_id.is_empty()
                && mission_id.len() <= 64
                && !artifact_id.is_empty()
                && artifact_id.len() <= 64,
            "share artifact source ids must be bounded"
        );
        let mut database = self.database.lock().await;
        let relative_path: String = database
            .connection()
            .query_row(
                "SELECT a.relative_path FROM loom_artifact a
                 JOIN loom_plan p ON p.plan_id = a.plan_id
                 WHERE a.artifact_id = ?1 AND p.mission_id = ?2",
                [artifact_id, mission_id],
                |row| row.get(0),
            )
            .optional()?
            .context("the shared artifact does not exist in this workspace")?;
        let owner_user_id = input.owner_user_id.clone();
        let created = shares::create(
            &mut database,
            ShareCreateInput {
                owner_user_id,
                object_ref: ShareObjectRef::Artifact {
                    mission_id: mission_id.to_string(),
                    relative_path,
                },
                expires_in_days: input.expires_in_days,
            },
        )?;
        self.share_row_with_token(&database, &input.owner_user_id, &created.id, &created.token)
    }

    /// `shares.copy`: one frozen copy of a source the user picked, into the
    /// immutable snapshot store — no legacy row id and no raw caller path.
    /// - `{kind:'attachment',threadId,locator}`: resolved through the SAME
    ///   client-scoped attachment authorization the editor uses
    ///   (`load_source_attachment_for_client`), then the source's path is
    ///   validated by the EXISTING attachment source policy (owner unrestricted,
    ///   member confined to the B-line roots) and frozen.
    /// - `{kind:'camp_workspace',threadId,rawReference}`: a file or directory
    ///   inside the Thread's authorized workspace root, resolved through the
    ///   existing file-preview source authority, then frozen.
    pub(super) async fn handle_shares_copy(
        &self,
        params: &Value,
        is_owner: bool,
        client: &crate::draft_client::DraftClient,
    ) -> Result<Value> {
        let input: SharesOpParams = serde_json::from_value(params.clone())
            .map_err(|_| anyhow!("副本分享输入格式无效。 Copy share input is invalid."))?;
        let object_ref = match input.source["kind"].as_str() {
            Some("attachment") => {
                let locator: crate::local_attachment_source::LocalAttachmentOwnerLocator =
                    serde_json::from_value(input.source["locator"].clone()).map_err(|_| {
                        anyhow!("副本分享的附件定位无效。 The attachment locator is invalid.")
                    })?;
                // The source lives in the caller's own message/draft records; the
                // named Thread must be the locator's own Thread.
                ensure!(
                    input.source["threadId"].as_str() == Some(locator.camp_id()),
                    "the copy source Thread does not match the attachment locator"
                );
                let (source_ref, policy) = {
                    let database = self.database.lock().await;
                    let source_ref =
                        load_source_attachment_for_client(&database, &locator, client)?
                            .context("the copied attachment is not available in this workspace")?;
                    let policy = crate::local_attachment_source::AttachmentSourcePolicy::for_database_request(
                        is_owner,
                        &database,
                    );
                    (source_ref, policy)
                };
                // The EXISTING source policy (owner unrestricted / member confined
                // to the B-line roots) validates the resolved path; no raw caller
                // path is ever trusted and no extra whitelist is invented.
                let source_path = {
                    let source_ref = source_ref.clone();
                    tokio::task::spawn_blocking(move || {
                        crate::local_attachment_source::validate_source_attachment_with_policy(
                            &source_ref,
                            &policy,
                        )
                        .map_err(anyhow::Error::new)
                        .map(|()| source_ref)
                    })
                    .await
                    .context("Source Attachment validation task failed")??
                    .source_path
                };
                let receipt =
                    share_snapshot::create_share_snapshot(&self.data_dir, Path::new(&source_path))?;
                share_tool::snapshot_object_ref(&receipt, Some(&source_ref.display_name))
            }
            Some("camp_workspace") => {
                let raw_reference = input.source["rawReference"]
                    .as_str()
                    .context("copy share requires rawReference")?;
                let thread_id = input.source["threadId"]
                    .as_str()
                    .context("copy share requires threadId")?;
                let resolved = {
                    let database = self.database.lock().await;
                    resolve_file_preview_source(
                        &database,
                        &ManagedBlobStore::new(&self.data_dir),
                        ResolveFilePreviewSourceParams {
                            kind: "camp_workspace".to_string(),
                            camp_id: thread_id.to_string(),
                            message_id: None,
                            raw_reference: Some(raw_reference.to_string()),
                            agent_run_id: None,
                            execution_epoch: None,
                            evidence_file_id: None,
                            evidence_id: None,
                            action: None,
                            skill_id: None,
                        },
                    )?
                };
                let Some(crate::file_preview_authority::ResolvedFilePreviewSource::FileTarget {
                    root_path,
                    base_path,
                    raw_reference,
                    ..
                }) = resolved
                else {
                    bail!("the copy source could not be authorized in this workspace");
                };
                let target = authorized_camp_path(&base_path, &root_path, &raw_reference)?;
                let receipt = share_snapshot::create_share_snapshot(&self.data_dir, &target)?;
                share_tool::snapshot_object_ref(&receipt, None)
            }
            other => bail!("copy share source kind {:?} is not supported", other),
        };
        let mut database = self.database.lock().await;
        let owner_user_id = input.owner_user_id.clone();
        let created = shares::create(
            &mut database,
            ShareCreateInput {
                owner_user_id,
                object_ref,
                expires_in_days: input.expires_in_days,
            },
        )?;
        self.share_row_with_token(&database, &input.owner_user_id, &created.id, &created.token)
    }

    /// The create/copy reply: the row in the exact S2 `ShareRow` shape (read
    /// back from the owner's own list) plus the once-only token.
    fn share_row_with_token(
        &self,
        database: &crate::db::Database,
        owner_user_id: &str,
        share_id: &str,
        token: &str,
    ) -> Result<Value> {
        let row = shares::list_own(database, owner_user_id)?
            .into_iter()
            .find(|row| row.id == share_id)
            .context("the created share row is missing from the owner's list")?;
        Ok(json!({
            "share": serde_json::to_value(row)?,
            "token": token,
        }))
    }

    /// `shares.list`: the owner's own rows, newest first, no tokens ever.
    pub(super) async fn handle_shares_list(&self, params: &Value) -> Result<Value> {
        let input: SharesListParams = serde_json::from_value(params.clone())
            .map_err(|_| anyhow!("分享列表输入格式无效。 Share list input is invalid."))?;
        let database = self.database.lock().await;
        let rows = shares::list_own(&database, &input.owner_user_id)?;
        Ok(json!({ "shares": rows }))
    }

    /// `shares.revoke`: immediate, own rows only (S1 refuses foreign ids).
    /// S1's route reads the count (`result["revoked"].as_i64()`).
    pub(super) async fn handle_shares_revoke(&self, params: &Value) -> Result<Value> {
        let input: SharesRevokeParams = serde_json::from_value(params.clone())
            .map_err(|_| anyhow!("停止分享输入格式无效。 Share revoke input is invalid."))?;
        let mut database = self.database.lock().await;
        let revoked = shares::revoke(&mut database, &input.owner_user_id, &input.share_id)?;
        Ok(json!({ "revoked": if revoked { 1_i64 } else { 0_i64 } }))
    }

    /// The share tool's confirm record: called from `pi.extensionUi.respond`
    /// with the dialog `answer_ui` matched. The Pi dialog id is NOT the share
    /// request id — the pending request id travels inside the marker line of
    /// the dialog message; it is extracted here, and the flag is set only when
    /// the answered dialog is exactly the strings Core composed and the user
    /// confirmed.
    pub(super) fn record_share_dialog_confirm(&self, request: &Value, answer_confirmed: bool) {
        if !answer_confirmed {
            return;
        }
        let Some(title) = request["title"].as_str() else {
            return;
        };
        let Some(message) = request["message"].as_str() else {
            return;
        };
        let Some(request_id) = share_tool::pending_request_id_from_marker(message) else {
            return;
        };
        self.share_pending
            .record_dialog_confirm(request_id, title, message, true);
    }
}

/// Human-readable, bilingual reasons for the confirm refusals (no jargon).
fn share_tool_public_reason(code: &str) -> &'static str {
    match code {
        "share.confirmation_missing" => {
            "用户还没有确认这个分享。 The user has not confirmed this share."
        }
        "share.request_expired" => {
            "分享请求已过期，请重新发起。 The share request has expired; start again."
        }
        _ => {
            "分享请求不存在或属于其他会话。 The share request is unknown or belongs to another Run."
        }
    }
}

/// Resolve one authorized camp-workspace reference to an on-disk regular file
/// or directory: forward-slash relative reference under the FileTarget's base
/// path, canonical containment inside the root, and no symlink anywhere along
/// the way (the same discipline the download paths apply).
fn authorized_camp_path(base_path: &str, root_path: &str, raw_reference: &str) -> Result<PathBuf> {
    let expects_directory = raw_reference.ends_with('/');
    let normalized = raw_reference
        .strip_suffix('/')
        .filter(|s| !s.is_empty())
        .unwrap_or(raw_reference);
    let relative = share_snapshot::validated_relative_path(normalized)
        .context("the copy reference must be a relative workspace path")?;
    let base = PathBuf::from(base_path);
    let root = PathBuf::from(root_path);
    ensure!(
        base.is_absolute() && root.is_absolute(),
        "the workspace roots must be absolute"
    );
    let candidate = base.join(relative);
    for ancestor in candidate.ancestors() {
        let metadata = std::fs::symlink_metadata(ancestor)
            .with_context(|| format!("the copy source {} is unavailable", relative))?;
        ensure!(
            !metadata.is_symlink(),
            "the copy source must not contain a link"
        );
    }
    let canonical_root = root
        .canonicalize()
        .context("the workspace root is unavailable")?;
    let canonical_candidate = candidate
        .canonicalize()
        .context("the copy source is unavailable")?;
    ensure!(
        canonical_candidate.starts_with(&canonical_root),
        "the copy source escapes the workspace root"
    );
    if expects_directory {
        ensure!(
            canonical_candidate.is_dir(),
            "the copy directory reference must resolve to a directory"
        );
    }
    Ok(canonical_candidate)
}
