//! Execution text has one durable position per message, not one row per transport frame.
//! The Database owner serializes ingress, reads and terminal settlement. Only accepted bytes
//! live here; terminal flush is therefore allowed after cancellation without admitting late input.
//!
//! Private reasoning additionally has a *live* display channel: every accepted `thinking`
//! delta is masked incrementally (Mikka tail window + the existing `CredentialRedactor`) and
//! queued for the ingress caller to emit, so an open item is readable before it seals. That
//! fragment is transport state only. The durable body keeps the stricter order: aggregate the
//! raw body, redact the whole block exactly once, then cut to the display budget.
use crate::{
    db::Database,
    execution_evidence::{
        AgentRunExecutionEvidence, RecordedExecutionEvidence, allocate_change_sequence,
    },
    managed_blob::{GC_OWNER_EXECUTION_LIFECYCLE, ManagedBlobStore, attach_gc_candidate},
    read_model::AgentRunExecutionEvidenceView,
    runtime_custom_api::CredentialRedactor,
};
use anyhow::{Context, Result};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    time::{Duration, Instant},
};
use uuid::Uuid;

const MEMORY_BYTES: usize = 64 * 1024;
const MAX_OPEN_BLOCKS: usize = 128;
/// Cap on simultaneously open private items. Overflow is fail closed: the extra item is
/// dropped whole (never a partial body, never a row) and no existing item is disturbed.
const MAX_OPEN_THOUGHTS: usize = 128;
/// Display budget: the sealed body is redacted first and only then cut to this size, so a
/// secret that straddles the cut is still scrubbed before any truncation happens.
const THOUGHT_BLOCK_TEXT_LIMIT_BYTES: usize = 16 * 1024;
/// In-memory safety ceiling, deliberately larger than the display budget. A block that
/// exceeds it is dropped whole (fail closed) and stays closed until its boundary event:
/// a pre-redaction cut can never become a durable row.
const THOUGHT_BLOCK_MEMORY_LIMIT_BYTES: usize = 64 * 1024;
/// Upper bound on the per-item suppression map. Overflow never reopens anything: the whole
/// Run stays suppressed until its boundary (see `suppressed_runs`).
const MAX_SUPPRESSED_THOUGHTS: usize = 256;
/// Codex reports summary and raw reasoning under the *same* native item id, while the chat
/// keys a folded item by `agentRunId + executionEpoch + itemId`; the summary stream is
/// therefore given its own identity suffix so the two can never merge into one block.
const SUMMARY_IDENTITY_SUFFIX: &str = ":summary";
/// How many local identity candidates one anonymous item may probe before it is dropped.
const THOUGHT_IDENTITY_SEARCH_LIMIT: u64 = 256;
/// Reserved durable names already known to the evidence whitelist, the public surface
/// filter and the Renderer discard set. Only the sealed, redacted block uses them.
pub(crate) const THOUGHT_BLOCK_EVENT: &str = "agent.thought.block";
pub(crate) const REASONING_SUMMARY_BLOCK_EVENT: &str = "agent.reasoning.summary.block";
/// Marks the `source_event_key` of a block this Core sealed *after* redaction. The chat
/// projection admits only rows carrying it, so a legacy same-named block from an older
/// build (no prefix, possibly unredacted) is never shown. It is a value of an existing
/// column, not a new column: no schema change, no migration.
pub(crate) const THOUGHT_BLOCK_SOURCE_PREFIX: &str = "chat-masked-thought:v1:";
const RETRY_INITIAL_DELAY: Duration = Duration::from_millis(500);
const RETRY_MAX_DELAY: Duration = Duration::from_secs(30);

/// Metadata-only announcement of one durable private block. It never carries the body:
/// the opened Thread re-reads the folded `agent.thought.block` rows on this signal.
#[derive(Debug, Clone)]
pub(crate) struct ThoughtBlockInvalidation {
    pub(crate) agent_run_id: String,
    pub(crate) execution_epoch: i64,
    pub(crate) event_type: String,
    pub(crate) evidence_id: String,
    pub(crate) revision: Option<i64>,
    pub(crate) change_sequence: Option<i64>,
}

impl ThoughtBlockInvalidation {
    /// The single constructor of this announcement's wire shape: identity plus revision,
    /// never a body, a payload or a canonical projection. Every emit site uses it.
    pub(crate) fn params(&self) -> Value {
        json!({
            "agentRunId": self.agent_run_id,
            "executionEpoch": self.execution_epoch,
            "evidenceId": self.evidence_id,
            "revision": self.revision,
            "changeSequence": self.change_sequence,
        })
    }

    fn from_evidence(evidence: &AgentRunExecutionEvidence) -> Self {
        Self {
            agent_run_id: evidence.agent_run_id.clone(),
            execution_epoch: evidence.execution_epoch,
            event_type: evidence.event_type.clone(),
            evidence_id: evidence.id.clone(),
            revision: evidence.revision,
            change_sequence: evidence.change_sequence,
        }
    }
}

/// Queue caps for the live private-reasoning preview. A preview is already-masked display
/// state, never a body, so an unwired consumer may not grow this process without limit.
const MAX_PENDING_THOUGHT_PREVIEWS: usize = 512;
const MAX_PENDING_THOUGHT_PREVIEW_BYTES: usize = 256 * 1024;
/// The marker the sealed private block already writes (`CredentialRedactor::text`), reused
/// here so a live fragment and the durable row it becomes read identically.
const THOUGHT_PREVIEW_MARKER: &str = "[redacted]";
/// The transient method a preview travels on: the *existing* transport name of the private
/// reasoning stream (`pi` `thinking_delta`, codex reasoning delta). No new method name, no
/// new bus, and never the durable block name: `text` is already-masked display state.
pub(crate) const THOUGHT_PREVIEW_EVENT: &str = "agent.thought.delta";
/// Recorded in `params().masking` so a reader can prove which masking produced the text.
const THOUGHT_PREVIEW_MASKING: &str = "credential-redactor+tail-window/v1";

/// One already-masked fragment of a *live* private reasoning item.
///
/// It is display/transport state only: it never becomes a row, a log line, a trace entry or a
/// canonical projection, and the folded block the chat eventually reads is still produced by
/// the whole-block single-pass redaction in `seal_thought`.
#[derive(Debug, Clone)]
pub(crate) struct ThoughtPreviewFragment {
    pub(crate) agent_run_id: String,
    pub(crate) execution_epoch: i64,
    pub(crate) item_id: String,
    /// The block event this item will seal as (`agent.thought.block` / the summary block). It
    /// identifies the folded item a consumer must merge the fragment into; it is never the
    /// method the fragment itself travels on.
    pub(crate) block_event_type: &'static str,
    /// Already masked, display-bounded bytes. Never the accepted body.
    pub(crate) text: String,
    /// Masked bytes already released for this item before `text`.
    pub(crate) offset: usize,
    /// No further preview bytes will follow for this item: its display budget is spent, or the
    /// bounded queue refused the item (the last fragment of it already queued is retro-marked
    /// here, so a consumer still learns the stream ended).
    pub(crate) truncated: bool,
}

impl ThoughtPreviewFragment {
    /// The transient method this fragment travels on (see `THOUGHT_PREVIEW_EVENT`).
    pub(crate) fn method(&self) -> &'static str {
        THOUGHT_PREVIEW_EVENT
    }
    /// Wire shape: identity plus masked display text. `masked`/`masking` state where the
    /// text came from, so no consumer can mistake it for a raw delta.
    pub(crate) fn params(&self) -> Value {
        json!({
            "agentRunId": self.agent_run_id,
            "executionEpoch": self.execution_epoch,
            "itemId": self.item_id,
            "blockEventType": self.block_event_type,
            "text": self.text,
            "offset": self.offset,
            "truncated": self.truncated,
            "masked": true,
            "masking": THOUGHT_PREVIEW_MASKING,
        })
    }
}

#[derive(Default)]
pub(crate) struct ExecutionTextBuffer {
    blocks: BTreeMap<String, TextBlock>,
    thoughts: BTreeMap<String, ThoughtBlock>,
    /// Live private-reasoning fragments waiting for the ingress caller to hand them to the
    /// output stream. Bounded by `MAX_PENDING_THOUGHT_PREVIEW_*`, never persisted.
    thought_previews: Vec<ThoughtPreviewFragment>,
    /// Masked bytes currently queued, so the byte cap stays O(1).
    thought_preview_bytes: usize,
    /// One open anonymous private item per `(run, epoch)`; never an upstream field.
    anonymous_thought: BTreeMap<String, String>,
    /// Block key -> `(run, epoch)`: an over-budget item stays closed until its boundary.
    suppressed_thoughts: BTreeMap<String, (String, i64)>,
    /// Run -> epoch: the per-item map overflowed, so every private item of this Run stays
    /// closed until its boundary instead of reopening an earlier suppression.
    suppressed_runs: BTreeMap<String, i64>,
    retry: Option<FlushRetry>,
    #[cfg(test)]
    fail_next_settled_finishes: usize,
    #[cfg(test)]
    fail_next_thought_seals: usize,
}

struct FlushRetry {
    failures: u32,
    retry_not_before: Instant,
}

pub(crate) struct ExecutionTextMaintenanceOutcome {
    pub(crate) attempted: bool,
    /// Public narration finalization only. A private block never travels with its body.
    pub(crate) finalized: Vec<AgentRunExecutionEvidence>,
    pub(crate) thought_invalidations: Vec<ThoughtBlockInvalidation>,
    pub(crate) error: Option<anyhow::Error>,
}

struct FlushAttempt {
    finalized: Vec<AgentRunExecutionEvidence>,
    thought_invalidations: Vec<ThoughtBlockInvalidation>,
    /// A private block could not be sealed yet and must be retried; it is never an error,
    /// because a private block may not fail narration finalization or the Run.
    deferred: bool,
    error: Option<anyhow::Error>,
}

struct TextBlock {
    id: String,
    run: String,
    epoch: i64,
    native_id: Option<String>,
    kind: String,
    sequence: i64,
    revision: i64,
    change_sequence: i64,
    started_at: String,
    body: Body,
    utf16_len: usize,
}

/// Private reasoning text is aggregated in this process only. Its body never reaches a
/// log, a temp file or a durable row before it is sealed exactly once through the
/// credential redactor; only a *missing* redactor drops the whole item.
struct ThoughtBlock {
    run: String,
    epoch: i64,
    item_id: String,
    event: &'static str,
    redactor: CredentialRedactor,
    /// The whole accepted body; truncation only happens after redaction at seal time.
    text: String,
    /// Incremental Mikka tail-window masker for the live chat preview. Its input is the *raw*
    /// accepted delta, so `max_form_len` and `raw_holdback` still see the original forms; a
    /// pre-masked prefix would destroy the match this window depends on.
    preview: StreamSecretMasker,
    /// Masked bytes already released for this item (the display budget is spent here).
    preview_released: usize,
    /// Contiguous already-masked prefix released so far (bounded by `THOUGHT_BLOCK_TEXT_LIMIT_BYTES`).
    /// Never holds raw or unmasked tail bytes; safe to expose on authorized Thread snapshots while live.
    preview_accumulated: String,
    /// RFC3339 timestamp of the last released masked fragment.
    preview_updated_at: String,
    /// Set once this item stops previewing: display budget spent, queue refused it, or the
    /// item was dropped. A closed item never reopens.
    preview_closed: bool,
}

impl ThoughtBlock {
    fn new(
        run: &str,
        epoch: i64,
        item_id: &str,
        event: &'static str,
        redactor: &CredentialRedactor,
    ) -> Self {
        Self {
            run: run.to_owned(),
            epoch,
            item_id: item_id.to_owned(),
            event,
            redactor: redactor.clone(),
            text: String::new(),
            preview: StreamSecretMasker::with_tail_window_and_replacement(
                redactor.clone(),
                STREAM_TAIL_WINDOW,
                THOUGHT_PREVIEW_MARKER,
            ),
            preview_released: 0,
            preview_accumulated: String::new(),
            preview_updated_at: String::new(),
            preview_closed: false,
        }
    }

    /// One already-accepted transport delta becomes at most one masked, display-bounded
    /// fragment. `None` means nothing new may leave the process for this item.
    ///
    /// Safety is the masker's, not this function's: it holds back everything it cannot prove
    /// safe (raw token window, known-form suffixes) and drops the continuation of an
    /// over-window token until a delimiter. This function only spends the display budget and
    /// refuses to cut inside the replacement marker.
    fn preview_fragment(&mut self, delta: &str) -> Option<ThoughtPreviewFragment> {
        if self.preview_closed {
            return None;
        }
        let remaining = THOUGHT_BLOCK_TEXT_LIMIT_BYTES.saturating_sub(self.preview_released);
        if remaining == 0 {
            self.preview_closed = true;
            return None;
        }
        let released = self.preview.push(delta);
        if released.is_empty() {
            return None;
        }
        let (text, clipped) = preview_prefix(&released, remaining, THOUGHT_PREVIEW_MARKER);
        if text.is_empty() {
            // Nothing but a partial marker fits: close honestly instead of showing half a
            // replacement (or nothing while pretending the item still streams).
            self.preview_closed = true;
            return None;
        }
        let offset = self.preview_released;
        self.preview_released += text.len();
        self.preview_accumulated.push_str(text);
        self.preview_updated_at = chrono::Utc::now().to_rfc3339();
        // A clipped fragment drops its own tail, so the item must stop here: the released
        // prefix stays contiguous and no later fragment may skip over the gap.
        let closed = clipped || self.preview_released >= THOUGHT_BLOCK_TEXT_LIMIT_BYTES;
        self.preview_closed = closed;
        Some(ThoughtPreviewFragment {
            agent_run_id: self.run.clone(),
            execution_epoch: self.epoch,
            item_id: self.item_id.clone(),
            block_event_type: self.event,
            text: text.to_owned(),
            offset,
            truncated: closed,
        })
    }
}

/// Display cut for an already-masked preview: always on a char boundary and never inside the
/// replacement marker, so a fragment can not end with half of `[redacted]` (which would also
/// hide that a credential was replaced right at the boundary). The sealed block keeps its
/// existing redact-then-cut order and is untouched by this helper.
fn preview_prefix<'a>(text: &'a str, limit: usize, marker: &str) -> (&'a str, bool) {
    if text.len() <= limit {
        return (text, false);
    }
    let mut end = floor_char_boundary(text, limit);
    for length in (1..marker.len()).rev() {
        if end >= length && text[..end].ends_with(&marker[..length]) {
            end -= length;
            break;
        }
    }
    (&text[..end], true)
}

/// Streamed masking tail window, matching Mikka's credential holdback cap.
const STREAM_TAIL_WINDOW: usize = 4096;
/// Marker the narration path already uses for one masked credential.
const STREAM_MASK_MARKER: &str = "[REDACTED]";

/// Bounded streaming masker for one streamed part.
///
/// Ported from Mikka's MIT-licensed `lib/secrets/mask.ts` + `lib/secrets/stream-mask.ts`
/// (commit a7d2d4c8932a09993ccf1daa88065df73b000746). Copyright (c) Mikka contributors,
/// MIT license. A credential-shaped token that grows past the tail window is replaced once
/// and its continuation is dropped until a delimiter, so no post-window suffix is released.
pub struct StreamSecretMasker {
    redactor: CredentialRedactor,
    pending: String,
    tail_window: usize,
    /// What one matched credential is replaced with. Streamed narration keeps the canonical
    /// `[REDACTED]`; the private thinking preview passes the legacy `[redacted]` marker so a
    /// live fragment reads exactly like the sealed block row it becomes.
    replacement: &'static str,
    continuation: bool,
    finished: bool,
}

impl std::fmt::Debug for StreamSecretMasker {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("StreamSecretMasker")
            .field("pending", &self.pending.len())
            .field("tailWindow", &self.tail_window)
            .field("replacement", &self.replacement)
            .field("continuation", &self.continuation)
            .finish()
    }
}

impl StreamSecretMasker {
    pub fn new(redactor: CredentialRedactor) -> Self {
        Self::with_tail_window(redactor, STREAM_TAIL_WINDOW)
    }
    pub fn with_tail_window(redactor: CredentialRedactor, tail_window: usize) -> Self {
        Self::with_tail_window_and_replacement(redactor, tail_window, STREAM_MASK_MARKER)
    }
    /// The effective window never shrinks below the longest known form, so every raw,
    /// URL-encoded or Base64 form can be held whole at any split.
    pub fn with_tail_window_and_replacement(
        redactor: CredentialRedactor,
        tail_window: usize,
        replacement: &'static str,
    ) -> Self {
        let known = redactor.max_form_len().saturating_sub(1);
        Self {
            redactor,
            pending: String::new(),
            tail_window: tail_window.max(known).max(64),
            replacement,
            continuation: false,
            finished: false,
        }
    }
    pub fn push(&mut self, delta: &str) -> String {
        if self.finished {
            self.finished = false;
        }
        self.pending.push_str(delta);
        self.drain_continuation();
        if self.continuation {
            return String::new();
        }
        let hold = self.redactor.raw_holdback(&self.pending);
        if hold > self.tail_window {
            let scan = self.redactor.mask_scan(&self.pending, self.replacement);
            if scan.open {
                self.pending.clear();
                self.continuation = true;
                return scan.text;
            }
        }
        let split = floor_char_boundary(
            &self.pending,
            self.pending.len() - hold.min(self.pending.len()),
        );
        let tail = self.pending.split_off(split);
        let scan = self.redactor.mask_scan(&self.pending, self.replacement);
        let open = scan.open;
        let mut release = scan.text;
        let keep = if open {
            0
        } else {
            self.redactor.masked_holdback(&release)
        };
        let split = floor_char_boundary(&release, release.len().saturating_sub(keep));
        let held = release.split_off(split);
        self.continuation = open;
        let mut pending = held;
        pending.push_str(&tail);
        self.pending = pending;
        release
    }
    pub fn finish(&mut self) -> String {
        if self.finished {
            return String::new();
        }
        self.finished = true;
        self.drain_continuation();
        let scan = self.redactor.mask_scan(&self.pending, self.replacement);
        self.pending.clear();
        self.continuation = false;
        scan.text
    }
    fn drain_continuation(&mut self) {
        if !self.continuation {
            return;
        }
        let end = self
            .pending
            .bytes()
            .position(|byte| !is_stream_continuation_byte(byte))
            .unwrap_or(self.pending.len());
        self.pending.drain(..end);
        if !self.pending.is_empty() {
            self.continuation = false;
        }
    }
}

fn is_stream_continuation_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b'~' | b'+' | b'/' | b'=')
}

fn floor_char_boundary(text: &str, mut index: usize) -> usize {
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

#[derive(Default)]
struct Body {
    memory: String,
    spool: Option<(File, PathBuf)>,
    bytes: usize,
}

impl Body {
    fn append(&mut self, root: &std::path::Path, text: &str) -> Result<()> {
        if self.spool.is_none() && self.bytes + text.len() > MEMORY_BYTES {
            let directory = root.join("managed-blobs/tmp");
            std::fs::create_dir_all(&directory)?;
            let path = directory.join(format!("execution-text-{}", Uuid::new_v4()));
            let mut options = OpenOptions::new();
            options.create_new(true).read(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&path)?;
            if let Err(error) = file.write_all(self.memory.as_bytes()) {
                drop(file);
                let _ = std::fs::remove_file(path);
                return Err(error.into());
            }
            self.memory.clear();
            self.memory.shrink_to_fit();
            self.spool = Some((file, path));
        }
        if let Some((file, _)) = &mut self.spool {
            file.seek(SeekFrom::End(0))?;
            if let Err(error) = file.write_all(text.as_bytes()) {
                // Do not let a partially written UTF-8 frame corrupt all previously accepted text.
                file.set_len(self.bytes as u64)?;
                return Err(error.into());
            }
        } else {
            self.memory.push_str(text);
        }
        self.bytes += text.len();
        Ok(())
    }
    fn text(&self) -> Result<String> {
        if let Some((file, _)) = &self.spool {
            let mut reader = file.try_clone()?;
            reader.seek(SeekFrom::Start(0))?;
            let mut text = String::with_capacity(self.bytes);
            reader.read_to_string(&mut text)?;
            Ok(text)
        } else {
            Ok(self.memory.clone())
        }
    }
}

impl Drop for Body {
    fn drop(&mut self) {
        if let Some((file, path)) = self.spool.take() {
            drop(file);
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(crate) fn is_text_delta(event: &str) -> bool {
    event == "agent.text.delta"
}
fn event_kind(event: &str) -> &str {
    debug_assert!(event.starts_with("agent.text"));
    "narration"
}
fn block_event(kind: &str) -> &'static str {
    debug_assert_eq!(kind, "narration");
    "agent.text.block"
}
fn native_identity<'a>(payload: &'a Value, kind: &str) -> Option<&'a str> {
    ["itemId", "messageId"]
        .into_iter()
        .chain((kind != "narration").then_some("toolCallId"))
        .find_map(|field| {
            payload
                .get(field)
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
        })
}
fn key(run: &str, epoch: i64, kind: &str, native: Option<&str>) -> String {
    serde_json::to_string(&(run, epoch, kind, native)).expect("string tuple")
}
fn source_key(epoch: i64, kind: &str, native: &str) -> String {
    format!("text-block:{}", key("", epoch, kind, Some(native)))
}

fn admitted(database: &Database, run: &str, epoch: i64) -> Result<bool> {
    Ok(database.connection().query_row("SELECT EXISTS(SELECT 1 FROM agent_run WHERE id=?1 AND execution_epoch=?2 AND status IN ('running','waiting') AND cancel_requested_at IS NULL)", params![run, epoch], |r| r.get(0))?)
}

/// The only two events whose body this module accumulates, and therefore the only two that
/// the ingress may hand over **raw**: a per-transport-frame redaction would gut a credential
/// that straddles two frames (the `sk-` form needs 12 trailing token bytes to match at all),
/// and neither the whole-block redaction at seal time nor the live tail window could repair
/// it. Everything else must keep arriving already redacted, because its text can reach a
/// preview, a log or a row without passing through `accumulate_thought`.
pub(crate) fn is_thought_delta(event: &str) -> bool {
    matches!(
        event,
        "agent.thought.delta" | "agent.reasoning.summary.delta"
    )
}
/// The events that carry (or close) a private body and therefore obey the root fence.
fn is_thought_payload_event(event: &str) -> bool {
    is_thought_delta(event)
        || matches!(
            event,
            "agent.thought.completed" | THOUGHT_BLOCK_EVENT | REASONING_SUMMARY_BLOCK_EVENT
        )
}
fn thought_block_event(event: &str) -> &'static str {
    if event == "agent.reasoning.summary.delta" {
        REASONING_SUMMARY_BLOCK_EVENT
    } else {
        THOUGHT_BLOCK_EVENT
    }
}
/// A native completion packet exists per item for Pi, Claude and Codex; ACP/DSH only
/// carry `messageId`, so an unidentifiable transport frame gets a local block ordinal.
fn thought_item_id(payload: &Value) -> Option<&str> {
    let direct = ["itemId", "messageId", "toolCallId"]
        .into_iter()
        .find_map(|field| {
            payload
                .get(field)
                .and_then(Value::as_str)
                .or_else(|| {
                    payload
                        .pointer(&format!("/content/{field}"))
                        .and_then(Value::as_str)
                })
                .filter(|id| !id.trim().is_empty())
        });
    // An `activity.completed` reasoning boundary identifies its item under `/item/id`.
    direct.or_else(|| {
        payload
            .pointer("/item/id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
    })
}
#[allow(clippy::needless_lifetimes)]
fn thought_text<'a>(payload: &'a Value) -> &'a str {
    payload
        .get("delta")
        .and_then(Value::as_str)
        .or_else(|| payload.pointer("/content/text").and_then(Value::as_str))
        .or_else(|| payload.get("text").and_then(Value::as_str))
        .unwrap_or("")
}
/// Identity a folded item is stored and announced under. A summary stream shares the
/// native item id with the raw reasoning stream, so only the summary gets the suffix.
fn thought_identity(event: &str, native: &str) -> String {
    if event == "agent.reasoning.summary.delta" {
        format!("{native}{SUMMARY_IDENTITY_SUFFIX}")
    } else {
        native.to_owned()
    }
}

/// Every identity a native completion packet may have opened for this item.
fn thought_item_identities(item_id: &str) -> [String; 2] {
    [
        item_id.to_owned(),
        format!("{item_id}{SUMMARY_IDENTITY_SUFFIX}"),
    ]
}

/// Only root output is the chat's folded item; a sub-agent's reasoning is dropped whole.
/// Mirrors `runtime_thinking::root` and the Pi/Codex producers that already fence it.
fn thought_is_root(payload: &Value) -> bool {
    payload.get("runtimeRootOutput") != Some(&Value::Bool(false))
        && [payload, &payload["item"], &payload["data"]]
            .into_iter()
            .all(crate::runtime::is_root_output)
}

fn thought_slot(run: &str, epoch: i64) -> String {
    key(run, epoch, "thought", None)
}
/// Durable identity of one sealed block. The `chat-masked-thought:v1:` prefix is also the
/// read-side admission proof (`read_model::load_sealed_thought_blocks`), so every writer
/// and every dedupe probe must go through this single constructor.
fn thought_source_key(epoch: i64, item_id: &str) -> String {
    format!(
        "{}{}",
        THOUGHT_BLOCK_SOURCE_PREFIX,
        key("", epoch, "thought", Some(item_id))
    )
}
fn truncated_prefix(text: &str, limit: usize) -> &str {
    if text.len() <= limit {
        return text;
    }
    let mut end = limit;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

impl TextBlock {
    fn payload(&self, text: String, status: &str) -> Value {
        json!({"blockId":self.id,"itemId":self.id,"nativeItemId":self.native_id,
            "text":text,"status":status,"textLength":self.utf16_len,"blockStartedAt":self.started_at,
            "contentLimitExceeded":false})
    }
    fn event(&self, payload: Value, phase: &str) -> AgentRunExecutionEvidence {
        AgentRunExecutionEvidence {
            id: self.id.clone(),
            agent_run_id: self.run.clone(),
            execution_epoch: self.epoch,
            sequence: self.sequence,
            operation_id: None,
            revision: Some(self.revision),
            change_sequence: Some(self.change_sequence),
            event_type: block_event(&self.kind).into(),
            kind: self.kind.clone(),
            phase: phase.into(),
            content_byte_count: payload.to_string().len() as i64,
            payload,
            content_blob_id: None,
            is_truncated: false,
            output_truncated: None,
            occurred_at: self.started_at.clone(),
            canonical: None,
        }
    }
}

/// A transport frame with no native identity gets a local block ordinal. The candidate
/// starts at the number of already durable blocks of this Run and is also checked against
/// the durable `source_event_key`, so a Core restart or an interleaved named item can
/// never alias an existing identity. `None` means no free identity: the item is dropped.
fn anonymous_thought_id(
    database: &Database,
    buffer: &mut ExecutionTextBuffer,
    run: &str,
    epoch: i64,
) -> Result<Option<String>> {
    let slot = thought_slot(run, epoch);
    if let Some(item_id) = buffer.anonymous_thought.get(&slot) {
        return Ok(Some(item_id.clone()));
    }
    let sealed: i64 = database.connection().query_row(
        "SELECT COUNT(*) FROM agent_run_execution_evidence WHERE agent_run_id=?1 AND event_type IN (?2,?3)",
        params![run, THOUGHT_BLOCK_EVENT, REASONING_SUMMARY_BLOCK_EVENT],
        |row| row.get(0),
    )?;
    let first = u64::try_from(sealed).unwrap_or(0);
    for ordinal in first..first.saturating_add(THOUGHT_IDENTITY_SEARCH_LIMIT) {
        let item_id = format!("acp-thought-{}", ordinal);
        if !sealed_thought_exists(database, run, epoch, &item_id)? {
            buffer
                .anonymous_thought
                .insert(slot.clone(), item_id.clone());
            return Ok(Some(item_id));
        }
    }
    Ok(None)
}

/// The item identity is released so the next anonymous transport frame starts a new block.
fn release_anonymous(buffer: &mut ExecutionTextBuffer, run: &str, epoch: i64, item_id: &str) {
    let slot = thought_slot(run, epoch);
    if buffer
        .anonymous_thought
        .get(&slot)
        .is_some_and(|open| open.as_str() == item_id)
    {
        buffer.anonymous_thought.remove(&slot);
    }
}

/// An over-budget item is dropped whole and stays closed: no pre-redaction cut may ever
/// reach a row, a log or an invalidation.
fn suppress_thought(
    buffer: &mut ExecutionTextBuffer,
    k: &str,
    run: &str,
    epoch: i64,
    item_id: &str,
) {
    buffer.thoughts.remove(k);
    release_anonymous(buffer, run, epoch, item_id);
    if buffer.suppressed_thoughts.len() >= MAX_SUPPRESSED_THOUGHTS {
        // Never clear: clearing would let an already suppressed item write a row before its
        // boundary. Close the whole Run instead; the boundary reopens it.
        buffer.suppressed_runs.insert(run.to_owned(), epoch);
        return;
    }
    buffer
        .suppressed_thoughts
        .insert(k.to_owned(), (run.to_owned(), epoch));
}

/// Queues one already-masked fragment for the ingress caller.
///
/// The queue is bounded and fail closed: when it cannot take one more safe fragment, that
/// item stops previewing. The prefix already produced stays a contiguous, correctly masked
/// prefix of what the block will seal as, which is far better than dropping a fragment out of
/// the middle and leaving a hole (or, worse, a gap filled with raw bytes).
fn push_thought_preview(buffer: &mut ExecutionTextBuffer, fragment: ThoughtPreviewFragment) {
    let over_cap = buffer.thought_previews.len() >= MAX_PENDING_THOUGHT_PREVIEWS
        || buffer
            .thought_preview_bytes
            .saturating_add(fragment.text.len())
            > MAX_PENDING_THOUGHT_PREVIEW_BYTES;
    if over_cap {
        close_thought_preview(
            buffer,
            &fragment.agent_run_id,
            fragment.execution_epoch,
            &fragment.item_id,
        );
        // `preview_released` already advanced and the item is closed, so this stream ended in
        // silence unless a consumer finds out. A fragment of this item that is still queued
        // carries the news; when nothing of it was ever queued the fail-closed answer is to
        // emit nothing at all (no shell fragment, no invented truncation marker).
        if let Some(last) = buffer.thought_previews.iter_mut().rev().find(|queued| {
            queued.agent_run_id == fragment.agent_run_id
                && queued.execution_epoch == fragment.execution_epoch
                && queued.item_id == fragment.item_id
        }) {
            last.truncated = true;
        }
        return;
    }
    buffer.thought_preview_bytes += fragment.text.len();
    buffer.thought_previews.push(fragment);
}

/// Stops an item from previewing again. The item's own pending fragments stay queued: they are
/// masked display bytes that were already promised, and dropping them would make the rendered
/// prefix skip forward over bytes the reader never saw.
fn close_thought_preview(buffer: &mut ExecutionTextBuffer, run: &str, epoch: i64, item_id: &str) {
    if let Some(block) = buffer
        .thoughts
        .get_mut(&key(run, epoch, "thought", Some(item_id)))
    {
        block.preview_closed = true;
    }
}

/// Hands the safe, already-masked fragments of one Run/epoch to its ingress caller.
///
/// This is the only reader: the queue is ingress state inside the Database owner, not a bus,
/// and a fragment never becomes a row, a log line or a trace entry. A fragment of another
/// epoch of the same Run is dropped, because a Run has exactly one live epoch and those bytes
/// are stale display state that must never be re-bound to a newer reader.
pub(crate) fn drain_thought_previews(
    database: &mut Database,
    agent_run_id: &str,
    execution_epoch: i64,
    out: &mut Vec<ThoughtPreviewFragment>,
) {
    let buffer = &mut database.execution_text;
    if buffer.thought_previews.is_empty() {
        return;
    }
    let mut kept = Vec::with_capacity(buffer.thought_previews.len());
    let mut kept_bytes = 0usize;
    for fragment in std::mem::take(&mut buffer.thought_previews) {
        if fragment.agent_run_id != agent_run_id {
            kept_bytes += fragment.text.len();
            kept.push(fragment);
        } else if fragment.execution_epoch == execution_epoch {
            out.push(fragment);
        }
    }
    buffer.thought_previews = kept;
    buffer.thought_preview_bytes = kept_bytes;
}

/// Returns already-masked, display-bounded live thinking text for open thoughts belonging to
/// the caller's authorized `(agent_run_id, execution_epoch)` pairs.
///
/// Only text already released through `StreamSecretMasker` (never raw or held-back tail bytes)
/// is exposed, matching the UI `LiveThinkingUpdate` shape so both Web/SSE re-reads and desktop
/// snapshots display live masked reasoning before a block seals.
pub(crate) fn snapshot_live_thought_previews(
    database: &Database,
    runs: &[(String, i64)],
) -> Vec<Value> {
    if runs.is_empty() || database.execution_text.thoughts.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for block in database.execution_text.thoughts.values() {
        if block.preview_accumulated.trim().is_empty() {
            continue;
        }
        if !runs
            .iter()
            .any(|(run, epoch)| run == &block.run && *epoch == block.epoch)
        {
            continue;
        }
        out.push(json!({
            "agentRunId": block.run,
            "executionEpoch": block.epoch,
            "itemId": block.item_id,
            "blockEventType": block.event,
            "text": block.preview_accumulated,
            "updatedAt": block.preview_updated_at,
            "masked": true,
            "masking": THOUGHT_PREVIEW_MASKING,
        }));
    }
    out
}

/// Settlement is the memory-release boundary for live previews.
///
/// A queued fragment is only readable while its Run can still stream, so once that Run
/// settles, is cancelled or moves to a newer epoch nothing can consume those bytes any more
/// and they are dropped here instead of sitting in the buffer until process exit. A live Run
/// keeps its queue untouched, so the ingress call that is about to hand its fragments over
/// never loses them (settlement runs under the same Database lock as ingress, so the two can
/// not interleave).
///
/// Every lookup happens **before** the queue is touched: a failed query returns `Err` with the
/// fragments and `thought_preview_bytes` exactly as they were, which is what makes the caller's
/// retry (the next settlement request) meaningful. Mutating first would drop fragments that the
/// counter still accounts for.
fn clear_settled_thought_previews(
    database: &Database,
    buffer: &mut ExecutionTextBuffer,
) -> Result<()> {
    if buffer.thought_previews.is_empty() {
        return Ok(());
    }
    // Distinct (Run, epoch) pairs are few; ask once per pair and only keep the live ones.
    let mut live: Vec<(String, i64)> = Vec::new();
    for fragment in &buffer.thought_previews {
        if live
            .iter()
            .any(|(run, epoch)| run == &fragment.agent_run_id && *epoch == fragment.execution_epoch)
        {
            continue;
        }
        if admitted(database, &fragment.agent_run_id, fragment.execution_epoch)? {
            live.push((fragment.agent_run_id.clone(), fragment.execution_epoch));
        }
    }
    buffer.thought_previews.retain(|fragment| {
        live.iter()
            .any(|(run, epoch)| run == &fragment.agent_run_id && *epoch == fragment.execution_epoch)
    });
    buffer.thought_preview_bytes = buffer
        .thought_previews
        .iter()
        .map(|fragment| fragment.text.len())
        .sum();
    Ok(())
}

fn sealed_thought_exists(
    database: &Database,
    run: &str,
    epoch: i64,
    item_id: &str,
) -> Result<bool> {
    Ok(database.connection().query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_run_execution_evidence WHERE agent_run_id=?1 AND source_event_key=?2)",
        params![run, thought_source_key(epoch, item_id)],
        |row| row.get(0),
    )?)
}

/// Only a *missing* redactor fails closed: an initialized redactor with no saved value
/// (official OAuth / subscription login) is a legitimate no-op scrubber and keeps working.
fn accumulate_thought(
    database: &mut Database,
    buffer: &mut ExecutionTextBuffer,
    run: &str,
    epoch: i64,
    event: &str,
    payload: &Value,
    redactor: Option<&CredentialRedactor>,
) -> Result<()> {
    let text = thought_text(payload);
    if text.is_empty() {
        return Ok(());
    }
    let Some(redactor) = redactor else {
        return Ok(());
    };
    let item_id = match thought_item_id(payload) {
        Some(native) => thought_identity(event, native),
        None => match anonymous_thought_id(database, buffer, run, epoch)? {
            Some(item_id) => item_id,
            None => return Ok(()),
        },
    };
    let k = key(run, epoch, "thought", Some(item_id.as_str()));
    if buffer.suppressed_thoughts.contains_key(&k)
        || buffer.suppressed_runs.get(run) == Some(&epoch)
    {
        return Ok(());
    }
    if !buffer.thoughts.contains_key(&k) {
        if buffer.thoughts.len() >= MAX_OPEN_THOUGHTS {
            return Ok(());
        }
        if sealed_thought_exists(database, run, epoch, &item_id)? {
            return Ok(());
        }
        buffer.thoughts.insert(
            k.clone(),
            ThoughtBlock::new(run, epoch, &item_id, thought_block_event(event), redactor),
        );
    }
    let mut preview = None;
    let over_budget = {
        let entry = buffer.thoughts.get_mut(&k).expect("created thought block");
        let over = entry.text.len().saturating_add(text.len()) > THOUGHT_BLOCK_MEMORY_LIMIT_BYTES;
        if !over {
            entry.text.push_str(text);
            // The preview is derived from the same *raw* delta the body just accepted, so it
            // can never show bytes this item refused, and the masker keeps the forms it has
            // not proven safe instead of a pre-masked prefix.
            preview = entry.preview_fragment(text);
        }
        over
    };
    if over_budget {
        suppress_thought(buffer, &k, run, epoch, &item_id);
    } else if let Some(fragment) = preview {
        push_thought_preview(buffer, fragment);
    }
    Ok(())
}

/// Exactly one durable row for one sealed block; `text` is already redacted and budgeted.
/// `kind='reasoning_summary'` and `phase='completed'` are written here literally because
/// the chat projection additionally admits only that pair: an in-flight or differently
/// classified private row never reaches the chat.
fn insert_thought_block(
    database: &mut Database,
    run: &str,
    epoch: i64,
    item_id: &str,
    event: &'static str,
    text: &str,
    truncated: bool,
) -> Result<RecordedExecutionEvidence> {
    let payload = json!({"itemId": item_id, "text": text});
    let encoded = serde_json::to_string(&payload)?;
    let byte_count = i64::try_from(encoded.len()).unwrap_or(i64::MAX);
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let sequence: i64 = transaction.query_row(
        "SELECT COALESCE(MAX(sequence),0)+1 FROM agent_run_execution_evidence WHERE agent_run_id=?1",
        [run],
        |row| row.get(0),
    )?;
    let change_sequence = allocate_change_sequence(&transaction, run)?;
    let id = Uuid::new_v4().to_string();
    let occurred_at = chrono::Utc::now().to_rfc3339();
    transaction.execute(
        "INSERT INTO agent_run_execution_evidence(id,agent_run_id,execution_epoch,sequence,event_type,kind,phase,source_event_key,payload_preview_json,content_blob_id,content_byte_count,is_truncated,occurred_at,revision,change_sequence,updated_at) VALUES(?1,?2,?3,?4,?5,'reasoning_summary','completed',?6,?7,NULL,?8,?9,?10,1,?11,?10)",
        params![
            id,
            run,
            epoch,
            sequence,
            event,
            thought_source_key(epoch, item_id),
            encoded,
            byte_count,
            truncated,
            occurred_at,
            change_sequence
        ],
    )?;
    transaction.commit()?;
    Ok(RecordedExecutionEvidence {
        evidence: AgentRunExecutionEvidence {
            id,
            agent_run_id: run.to_owned(),
            execution_epoch: epoch,
            sequence,
            operation_id: None,
            revision: Some(1),
            change_sequence: Some(change_sequence),
            event_type: event.to_owned(),
            kind: "reasoning_summary".into(),
            phase: "completed".into(),
            payload,
            content_blob_id: None,
            content_byte_count: byte_count,
            is_truncated: truncated,
            output_truncated: None,
            occurred_at,
            canonical: None,
        },
        inserted: true,
        file_facts_changed: false,
    })
}

/// The only boundary that turns private bytes into durable text. Order is mandatory:
/// the *whole* aggregated body is redacted once, and only the redacted result is cut to
/// the display budget, so a secret straddling the cut is still scrubbed.
/// A failed INSERT keeps the block pending, exactly like the narration `finish` retry
/// path: the next boundary retries it and the unique `source_event_key` rules out a
/// second row.
fn seal_thought(
    database: &mut Database,
    buffer: &mut ExecutionTextBuffer,
    k: &str,
) -> Result<Option<RecordedExecutionEvidence>> {
    let Some(entry) = buffer.thoughts.get(k) else {
        return Ok(None);
    };
    let run = entry.run.clone();
    let epoch = entry.epoch;
    let item_id = entry.item_id.clone();
    let event = entry.event;
    let blank = entry.text.trim().is_empty();
    let redacted = if blank {
        String::new()
    } else {
        entry.redactor.text(&entry.text)
    };
    if blank {
        // The Renderer renders nothing for a blank block, so no shell row is written.
        buffer.thoughts.remove(k);
        release_anonymous(buffer, &run, epoch, &item_id);
        return Ok(None);
    }
    let truncated = redacted.len() > THOUGHT_BLOCK_TEXT_LIMIT_BYTES;
    let text = truncated_prefix(&redacted, THOUGHT_BLOCK_TEXT_LIMIT_BYTES);
    #[cfg(test)]
    if buffer.fail_next_thought_seals > 0 {
        buffer.fail_next_thought_seals -= 1;
        anyhow::bail!("injected private block finalization failure");
    }
    match insert_thought_block(database, &run, epoch, &item_id, event, text, truncated) {
        Ok(recorded) => {
            buffer.thoughts.remove(k);
            release_anonymous(buffer, &run, epoch, &item_id);
            Ok(Some(recorded))
        }
        Err(error) if is_duplicate_thought_identity(&error) => {
            // Another writer already sealed this exact item. Our copy is redundant: drop it
            // instead of retrying forever, and never announce a second row.
            buffer.thoughts.remove(k);
            release_anonymous(buffer, &run, epoch, &item_id);
            Ok(None)
        }
        // Any other failure keeps the block pending for the next boundary (narration retry
        // semantics); the unique source key rules out a duplicate row on the retry.
        Err(error) => Err(error),
    }
}

/// The unique `(agent_run_id, source_event_key)` index is the authoritative "already
/// sealed" statement, so a conflicting insert is not an error worth retrying.
fn is_duplicate_thought_identity(error: &anyhow::Error) -> bool {
    error
        .chain()
        .filter_map(|cause| cause.downcast_ref::<rusqlite::Error>())
        .any(|error| match error {
            rusqlite::Error::SqliteFailure(failure, message) => {
                failure.code == rusqlite::ErrorCode::ConstraintViolation
                    && message
                        .as_deref()
                        .is_some_and(|message| message.contains("source_event_key"))
            }
            _ => false,
        })
}

// Returned once per sealed block and matched immediately by the caller.
/// What one seal attempt produced. A failure never escapes to the caller: a private block
/// must not be able to fail a public event, a settlement or the Runtime ingress, and the
/// report may only ever name the context, never any accepted text.
#[allow(clippy::large_enum_variant)]
enum ThoughtSeal {
    Sealed(RecordedExecutionEvidence),
    Deferred,
    Empty,
}

fn seal_thought_deferred(
    database: &mut Database,
    buffer: &mut ExecutionTextBuffer,
    k: &str,
    context: &str,
) -> ThoughtSeal {
    match seal_thought(database, buffer, k) {
        Ok(Some(recorded)) => ThoughtSeal::Sealed(recorded),
        Ok(None) => ThoughtSeal::Empty,
        Err(error) => {
            eprintln!("private thought block seal deferred during {context}: {error:#}");
            ThoughtSeal::Deferred
        }
    }
}

/// A public event, a settlement or shutdown seals what is pending; later deltas of the
/// same item cannot reopen it because the durable `source_event_key` already exists.
/// Every sealed block is announced by metadata only, never by its body. A failure here is
/// confined to the private block (`ThoughtSeal::Deferred`) and never fails the public event.
fn seal_pending_thoughts(
    database: &mut Database,
    buffer: &mut ExecutionTextBuffer,
    run: &str,
    epoch: i64,
    context: &str,
    invalidations: &mut Vec<ThoughtBlockInvalidation>,
) -> bool {
    let keys: Vec<_> = buffer
        .thoughts
        .iter()
        .filter(|(_, entry)| entry.run == run && entry.epoch == epoch)
        .map(|(key, _)| key.clone())
        .collect();
    let mut deferred = false;
    for key in keys {
        match seal_thought_deferred(database, buffer, &key, context) {
            ThoughtSeal::Sealed(recorded) => {
                invalidations.push(ThoughtBlockInvalidation::from_evidence(&recorded.evidence))
            }
            ThoughtSeal::Deferred => deferred = true,
            ThoughtSeal::Empty => {}
        }
    }
    // The boundary reopens identity for every suppressed item it closed.
    buffer
        .suppressed_thoughts
        .retain(|_, (run0, epoch0)| !(run0.as_str() == run && *epoch0 == epoch));
    if buffer.suppressed_runs.get(run) == Some(&epoch) {
        buffer.suppressed_runs.remove(run);
    }
    deferred
}

// Some(None) means a handled, non-public native boundary; None means ordinary tool Evidence.
pub(crate) fn observe(
    database: &mut Database,
    store: &ManagedBlobStore,
    run: &str,
    epoch: i64,
    event: &str,
    payload: &Value,
    redactor: Option<&CredentialRedactor>,
    thought_invalidations: &mut Vec<ThoughtBlockInvalidation>,
) -> Result<Option<Option<RecordedExecutionEvidence>>> {
    let native_type = payload.pointer("/item/type").and_then(Value::as_str);
    let private_reasoning = matches!(
        event,
        "agent.thought.delta"
            | "agent.thought.block"
            | "agent.thought.started"
            | "agent.thought.completed"
            | "agent.thinking.title"
            | "agent.reasoning.summary.delta"
            | "agent.reasoning.summary.block"
    ) || native_type == Some("reasoning");
    let native_text = native_type == Some("agentMessage");
    let native_user_message = native_type == Some("userMessage");
    let completion =
        event == "agent.text.completed" || (event == "activity.completed" && native_text);
    let boundary = event == "agent.text.boundary";
    if !admitted(database, run, epoch)? {
        return Ok(
            if is_text_delta(event)
                || private_reasoning
                || native_text
                || native_user_message
                || completion
                || boundary
            {
                Some(None)
            } else {
                None
            },
        );
    }
    let mut buffer = std::mem::take(&mut database.execution_text);
    let result = (|| {
        if private_reasoning {
            let keys: Vec<_> = buffer
                .blocks
                .iter()
                .filter(|(_, block)| {
                    block.run == run && block.epoch == epoch && block.native_id.is_none()
                })
                .map(|(key, _)| key.clone())
                .collect();
            for key in keys {
                finish(database, store, &mut buffer, &key, None, "completed")?;
            }
            // Only root output is the chat's folded item: a sub-agent's reasoning never
            // becomes a durable block (no accumulation, no row, no shell).
            if is_thought_payload_event(event) && !thought_is_root(payload) {
                return Ok(Some(None));
            }
            if is_thought_delta(event) {
                accumulate_thought(database, &mut buffer, run, epoch, event, payload, redactor)?;
                return Ok(Some(None));
            }
            let item = thought_item_id(payload);
            let native_completion = matches!(
                event,
                "agent.thought.completed" | "agent.thought.block" | "agent.reasoning.summary.block"
            ) || (event == "activity.completed"
                && native_type == Some("reasoning"));
            if let (true, Some(item_id)) = (native_completion, item) {
                // The durable block row replaces the private completion packet, and only a
                // metadata-only invalidation is announced: the body never leaves the row.
                // The packet names the native id, so both derived identities are closed.
                for identity in thought_item_identities(item_id) {
                    let k = key(run, epoch, "thought", Some(identity.as_str()));
                    match seal_thought_deferred(database, &mut buffer, &k, event) {
                        ThoughtSeal::Sealed(recorded) => thought_invalidations
                            .push(ThoughtBlockInvalidation::from_evidence(&recorded.evidence)),
                        ThoughtSeal::Deferred | ThoughtSeal::Empty => {}
                    }
                    // This item's boundary reopens its identity even when it was blank.
                    buffer.suppressed_thoughts.remove(&k);
                }
                return Ok(Some(None));
            }
            return Ok(Some(None));
        }
        // Any non-private event is a public boundary: pending private text is sealed before
        // this event is handled, so its one durable row keeps transport order and is
        // announced by metadata only. A seal failure stays inside the private block and
        // never fails this public event.
        let _ = seal_pending_thoughts(
            database,
            &mut buffer,
            run,
            epoch,
            event,
            thought_invalidations,
        );
        if is_text_delta(event) {
            let kind = event_kind(event);
            let native = native_identity(payload, kind);
            // Anonymous protocol output is segmented at changes of text kind and semantic boundaries.
            let close: Vec<_> = buffer
                .blocks
                .iter()
                .filter(|(_, b)| {
                    b.run == run
                        && b.epoch == epoch
                        && b.native_id.is_none()
                        && (native.is_some() || b.kind != kind)
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in close {
                finish(database, store, &mut buffer, &k, None, "completed")?;
            }
            let text = payload
                .get("delta")
                .and_then(Value::as_str)
                .or_else(|| payload.get("text").and_then(Value::as_str))
                .or_else(|| payload.pointer("/content/text").and_then(Value::as_str))
                .unwrap_or("");
            if text.is_empty() {
                return Ok(Some(None));
            }
            let k = key(run, epoch, kind, native);
            if !buffer.blocks.contains_key(&k) {
                anyhow::ensure!(
                    buffer.blocks.len() < MAX_OPEN_BLOCKS,
                    "Too many unfinished Execution text items (limit 128)"
                );
                if let Some(native) = native {
                    let exists: bool = database.connection().query_row("SELECT EXISTS(SELECT 1 FROM agent_run_execution_evidence WHERE agent_run_id=?1 AND execution_epoch=?2 AND source_event_key=?3)", params![run,epoch,source_key(epoch,kind,native)], |r|r.get(0))?;
                    if exists {
                        return Ok(Some(None));
                    }
                }
                let block = start(database, run, epoch, kind, native)?;
                buffer.blocks.insert(k.clone(), block);
            }
            let block = buffer.blocks.get_mut(&k).expect("created block");
            let offset = block.utf16_len;
            block.body.append(
                database.path().parent().context("database directory")?,
                text,
            )?;
            block.utf16_len += text.encode_utf16().count();
            let mut live = block.event(
                json!({"itemId":block.id,"blockId":block.id,"delta":text,
                "textOffset":offset,"blockStartedAt":block.started_at}),
                "updated",
            );
            live.id = format!("{}:delta:{offset}", block.id);
            live.event_type = event.into();
            // A delta is a transient transport fragment, not a durable row revision. Keeping the
            // durable block version here would make Renderer replacement semantics drop text.
            live.revision = None;
            live.change_sequence = None;
            return Ok(Some(Some(RecordedExecutionEvidence {
                evidence: live,
                inserted: false,
                file_facts_changed: false,
            })));
        }
        if completion {
            let kind = "narration";
            let native = payload
                .pointer("/item/id")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .or_else(|| native_identity(payload, kind));
            let k = key(run, epoch, kind, native);
            let complete_text = payload
                .pointer("/item/text")
                .or_else(|| payload.get("text"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| {
                    payload
                        .pointer("/item/summary")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|v| {
                                    v.as_str().or_else(|| v.get("text").and_then(Value::as_str))
                                })
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                })
                .filter(|text| !text.is_empty());
            if !buffer.blocks.contains_key(&k) {
                anyhow::ensure!(
                    buffer.blocks.len() < MAX_OPEN_BLOCKS,
                    "Too many unfinished Execution text items (limit 128)"
                );
                if complete_text.as_ref().is_none_or(|s| s.is_empty()) {
                    return Ok(Some(None));
                }
                if let Some(native) = native {
                    let exists: bool = database.connection().query_row("SELECT EXISTS(SELECT 1 FROM agent_run_execution_evidence WHERE agent_run_id=?1 AND execution_epoch=?2 AND source_event_key=?3)", params![run,epoch,source_key(epoch,kind,native)], |r|r.get(0))?;
                    if exists {
                        return Ok(Some(None));
                    }
                }
                buffer
                    .blocks
                    .insert(k.clone(), start(database, run, epoch, kind, native)?);
            }
            let status = match payload
                .pointer("/item/status")
                .or_else(|| payload.get("status"))
                .and_then(Value::as_str)
            {
                Some("failed" | "interrupted" | "cancelled" | "aborted" | "error") => "interrupted",
                _ => "completed",
            };
            return Ok(Some(finish(
                database,
                store,
                &mut buffer,
                &k,
                complete_text.as_deref(),
                status,
            )?));
        }
        if event == "activity.started" && native_text {
            return Ok(Some(None));
        }
        if boundary
            || matches!(
                event,
                "runtime.action"
                    | "activity.started"
                    | "activity.completed"
                    | "runtime.plan"
                    | "runtime.compaction.display"
            )
        {
            let keys: Vec<_> = buffer
                .blocks
                .iter()
                .filter(|(_, b)| b.run == run && b.epoch == epoch && b.native_id.is_none())
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys {
                finish(database, store, &mut buffer, &k, None, "completed")?;
            }
        }
        Ok(
            if boundary
                || (native_user_message
                    && matches!(event, "activity.started" | "activity.completed"))
            {
                Some(None)
            } else {
                None
            },
        )
    })();
    database.execution_text = buffer;
    result
}

fn start(
    database: &mut Database,
    run: &str,
    epoch: i64,
    kind: &str,
    native: Option<&str>,
) -> Result<TextBlock> {
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let sequence = transaction.query_row("SELECT COALESCE(MAX(sequence),0)+1 FROM agent_run_execution_evidence WHERE agent_run_id=?1",[run],|r|r.get(0))?;
    let change_sequence = allocate_change_sequence(&transaction, run)?;
    let block = TextBlock {
        id: Uuid::new_v4().to_string(),
        run: run.into(),
        epoch,
        native_id: native.map(str::to_owned),
        kind: kind.into(),
        sequence,
        revision: 1,
        change_sequence,
        started_at: chrono::Utc::now().to_rfc3339(),
        body: Body::default(),
        utf16_len: 0,
    };
    let payload = block.payload(String::new(), "streaming").to_string();
    transaction.execute("INSERT INTO agent_run_execution_evidence(id,agent_run_id,execution_epoch,sequence,event_type,kind,phase,source_event_key,payload_preview_json,content_blob_id,content_byte_count,is_truncated,occurred_at,revision,change_sequence,updated_at) VALUES(?1,?2,?3,?4,?5,?6,'updated',?7,?8,NULL,?9,0,?10,1,?11,?10)",
        params![block.id,run,epoch,sequence,block_event(kind),kind,native.map(|n|source_key(epoch,kind,n)),payload,payload.len() as i64,block.started_at,change_sequence])?;
    transaction.commit()?;
    Ok(block)
}

fn finish(
    database: &mut Database,
    store: &ManagedBlobStore,
    buffer: &mut ExecutionTextBuffer,
    k: &str,
    authoritative: Option<&str>,
    status: &str,
) -> Result<Option<RecordedExecutionEvidence>> {
    let Some(block) = buffer.blocks.get(k) else {
        return Ok(None);
    };
    let text = match authoritative {
        Some(text) => text.to_owned(),
        None => block.body.text()?,
    };
    let incomplete = false;
    let mut payload = block.payload(text.to_owned(), status);
    payload["contentLimitExceeded"] = json!(incomplete);
    payload["textLength"] = json!(text.encode_utf16().count());
    let encoded = serde_json::to_vec(&payload)?;
    let blob = if encoded.len() > 16 * 1024 {
        Some(
            store
                .put_bytes_candidate(
                    database,
                    &encoded,
                    "application/json",
                    "sensitive",
                    GC_OWNER_EXECUTION_LIFECYCLE,
                )?
                .id,
        )
    } else {
        None
    };
    let mut preview = payload.clone();
    if blob.is_some() {
        preview["text"] = json!(text.chars().take(4000).collect::<String>());
    }
    let phase = if status == "completed" {
        "completed"
    } else {
        "failed"
    };
    let transaction = database
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let change_sequence = allocate_change_sequence(&transaction, &block.run)?;
    let revision = block.revision.saturating_add(1);
    let updated_at = chrono::Utc::now().to_rfc3339();
    let updated = transaction.execute("UPDATE agent_run_execution_evidence SET phase=?2,payload_preview_json=?3,content_blob_id=?4,content_byte_count=?5,is_truncated=?6,revision=?7,change_sequence=?8,updated_at=?9 WHERE id=?1",
        params![block.id,phase,preview.to_string(),blob,encoded.len() as i64,blob.is_some(),revision,change_sequence,updated_at])?;
    anyhow::ensure!(
        updated == 1,
        "Execution text block disappeared before finalization"
    );
    if let Some(blob_id) = blob.as_deref() {
        attach_gc_candidate(&transaction, blob_id)?;
    }
    transaction.commit()?;
    let mut evidence = block.event(payload, phase);
    evidence.content_blob_id = blob;
    evidence.revision = Some(revision);
    evidence.change_sequence = Some(change_sequence);
    // Live terminal output is complete; persisted previews remain lazy Blob-backed.
    evidence.content_byte_count = encoded.len() as i64;
    buffer.blocks.remove(k);
    Ok(Some(RecordedExecutionEvidence {
        evidence,
        inserted: false,
        file_facts_changed: false,
    }))
}

fn retry_delay(failures: u32) -> Duration {
    let multiplier = 1_u32 << failures.saturating_sub(1).min(6);
    RETRY_INITIAL_DELAY
        .saturating_mul(multiplier)
        .min(RETRY_MAX_DELAY)
}

fn schedule_retry(buffer: &mut ExecutionTextBuffer) {
    let failures = buffer
        .retry
        .as_ref()
        .map_or(1, |retry| retry.failures.saturating_add(1));
    buffer.retry = Some(FlushRetry {
        failures,
        retry_not_before: Instant::now() + retry_delay(failures),
    });
}

fn attempt_flush_settled(
    database: &mut Database,
    buffer: &mut ExecutionTextBuffer,
    deadline: Option<Instant>,
) -> FlushAttempt {
    let mut finalized = Vec::new();
    let mut thought_invalidations = Vec::new();
    let mut deferred = false;
    let result = (|| -> Result<()> {
        // Display state must never gate public narration finalization or a thought seal, so a
        // failed release is only logged here (same contract as the empty settlement path); the
        // queue and its counter stay consistent and the next settlement request retries it.
        if let Err(error) = clear_settled_thought_previews(database, buffer) {
            eprintln!("settled thought preview release deferred: {error:#}");
        }
        let store = ManagedBlobStore::new(database.path().parent().context("database directory")?);
        let mut close = Vec::new();
        for (k, b) in &buffer.blocks {
            anyhow::ensure!(
                deadline.is_none_or(|deadline| Instant::now() < deadline),
                "Execution text shutdown persistence exceeded its deadline"
            );
            let state = database
                .connection()
                .query_row(
                    "SELECT status,execution_epoch,cancel_requested_at FROM agent_run WHERE id=?1",
                    [&b.run],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    },
                )
                .optional()?;
            match state {
                Some((state, epoch, cancel)) if epoch == b.epoch => {
                    if cancel.is_some()
                        || matches!(state.as_str(), "succeeded" | "failed" | "cancelled")
                    {
                        close.push((
                            k.clone(),
                            if state == "succeeded" && cancel.is_none() {
                                "completed"
                            } else {
                                "interrupted"
                            },
                        ));
                    }
                }
                _ => close.push((k.clone(), "interrupted")),
            }
        }
        for (k, status) in close {
            anyhow::ensure!(
                deadline.is_none_or(|deadline| Instant::now() < deadline),
                "Execution text shutdown persistence exceeded its deadline"
            );
            #[cfg(test)]
            if buffer.fail_next_settled_finishes > 0 {
                buffer.fail_next_settled_finishes -= 1;
                anyhow::bail!("injected Execution text finalization failure");
            }
            if let Some(recorded) = finish(database, &store, buffer, &k, None, status)? {
                finalized.push(recorded.into_evidence());
            }
        }
        // A private block never bypasses the epoch/cancel fence: a stale epoch, a
        // vanished Run or a cancelled Run only clears memory (no row, no invalidation).
        // A settled Run without cancellation seals once and is announced by metadata only;
        // its record never joins `finalized`, which carries bodies.
        let mut thought_seal = Vec::new();
        let mut thought_drop = Vec::new();
        for (k, entry) in &buffer.thoughts {
            anyhow::ensure!(
                deadline.is_none_or(|deadline| Instant::now() < deadline),
                "Execution text shutdown persistence exceeded its deadline"
            );
            let state = database
                .connection()
                .query_row(
                    "SELECT status,execution_epoch,cancel_requested_at FROM agent_run WHERE id=?1",
                    [&entry.run],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    },
                )
                .optional()?;
            match state {
                Some((state, epoch, cancel)) if epoch == entry.epoch && cancel.is_none() => {
                    if matches!(state.as_str(), "succeeded" | "failed" | "cancelled") {
                        thought_seal.push((k.clone(), entry.run.clone(), entry.epoch));
                    }
                }
                _ => thought_drop.push((
                    k.clone(),
                    entry.run.clone(),
                    entry.epoch,
                    entry.item_id.clone(),
                )),
            }
        }
        // The boundary also clears suppression bookkeeping for the Runs it closed.
        let mut settled: Vec<(String, i64)> = thought_seal
            .iter()
            .map(|(_, run, epoch)| (run.clone(), *epoch))
            .collect();
        settled.extend(
            thought_drop
                .iter()
                .map(|(_, run, epoch, _)| (run.clone(), *epoch)),
        );
        buffer.suppressed_thoughts.retain(|_, (run, epoch)| {
            let run = run.as_str();
            let epoch = *epoch;
            !settled
                .iter()
                .any(|(r, e)| r.as_str() == run && *e == epoch)
        });
        buffer
            .suppressed_runs
            .retain(|run, epoch| !settled.iter().any(|(r, e)| r.as_str() == run && e == epoch));
        for (k, run, epoch, item_id) in thought_drop {
            buffer.thoughts.remove(&k);
            release_anonymous(buffer, &run, epoch, &item_id);
        }
        for (k, _, _) in thought_seal {
            anyhow::ensure!(
                deadline.is_none_or(|deadline| Instant::now() < deadline),
                "Execution text shutdown persistence exceeded its deadline"
            );
            // A seal failure must not fail narration finalization or the settled Run: the
            // block stays pending and the maintenance loop retries it with backoff.
            match seal_thought_deferred(database, buffer, &k, "settlement") {
                ThoughtSeal::Sealed(recorded) => {
                    thought_invalidations
                        .push(ThoughtBlockInvalidation::from_evidence(&recorded.evidence));
                }
                ThoughtSeal::Deferred => deferred = true,
                ThoughtSeal::Empty => {}
            }
        }
        Ok(())
    })();
    FlushAttempt {
        finalized,
        thought_invalidations,
        deferred,
        error: result.err(),
    }
}

pub(crate) fn request_settlement(database: &mut Database) {
    // Commands only enqueue maintenance. The worker owns all finalization I/O
    // and retry timing, including the first attempt after a successful commit.
    let buffer = &mut database.execution_text;
    if (buffer.blocks.is_empty()
        && buffer.thoughts.is_empty()
        && buffer.thought_previews.is_empty())
        || buffer.retry.is_some()
    {
        return;
    }
    buffer.retry = Some(FlushRetry {
        failures: 0,
        retry_not_before: Instant::now(),
    });
    database.execution_wake.text.notify_one();
}

pub(crate) fn retry_deadline(database: &Database) -> Option<Instant> {
    database
        .execution_text
        .retry
        .as_ref()
        .map(|retry| retry.retry_not_before)
}

pub(crate) fn maintain_settled(database: &mut Database) -> ExecutionTextMaintenanceOutcome {
    maintain_settled_until(database, None)
}

// The shutdown supervisor calls this once after writers stop. A retry backoff
// must not skip the last chance to persist bytes that only live in this process.
pub(crate) fn settle_before_shutdown(
    database: &mut Database,
    deadline: Instant,
) -> ExecutionTextMaintenanceOutcome {
    maintain_settled_until(database, Some(deadline))
}

fn maintain_settled_until(
    database: &mut Database,
    deadline: Option<Instant>,
) -> ExecutionTextMaintenanceOutcome {
    let due = database
        .execution_text
        .retry
        .as_ref()
        .is_some_and(|retry| retry.retry_not_before <= Instant::now());
    if !due && deadline.is_none() {
        return ExecutionTextMaintenanceOutcome {
            attempted: false,
            finalized: Vec::new(),
            thought_invalidations: Vec::new(),
            error: None,
        };
    }

    let mut buffer = std::mem::take(&mut database.execution_text);
    if buffer.blocks.is_empty() && buffer.thoughts.is_empty() {
        // Settlement also releases private display state: nothing is pending to flush, but a
        // queue nobody drained must not outlive the Runs that produced it. A failed release is
        // only logged: display state is never worth failing a settlement, and the next
        // settlement request retries it because this wake guard also counts queued previews.
        if let Err(error) = clear_settled_thought_previews(database, &mut buffer) {
            eprintln!("settled thought preview release deferred: {error:#}");
        }
        buffer.retry = None;
        database.execution_text = buffer;
        return ExecutionTextMaintenanceOutcome {
            attempted: false,
            finalized: Vec::new(),
            thought_invalidations: Vec::new(),
            error: None,
        };
    }
    let attempt = attempt_flush_settled(database, &mut buffer, deadline);
    if attempt.error.is_some() || attempt.deferred {
        // A deferred private seal is retried with the same backoff as a narration failure.
        schedule_retry(&mut buffer);
    } else {
        buffer.retry = None;
    }
    database.execution_text = buffer;
    ExecutionTextMaintenanceOutcome {
        attempted: true,
        finalized: attempt.finalized,
        thought_invalidations: attempt.thought_invalidations,
        error: attempt.error,
    }
}

pub(crate) fn overlay(
    database: &Database,
    evidence: &mut [AgentRunExecutionEvidenceView],
) -> Result<()> {
    if database.execution_text.blocks.is_empty() {
        return Ok(());
    }
    for view in evidence {
        if let Some(block) = database
            .execution_text
            .blocks
            .values()
            .find(|b| b.id == view.id)
        {
            view.payload = block.payload(block.body.text()?, "streaming");
            view.content_byte_count = view.payload.to_string().len() as i64;
        }
    }
    Ok(())
}

pub(crate) fn live_payload(database: &Database, id: &str) -> Result<Option<Value>> {
    database
        .execution_text
        .blocks
        .values()
        .find(|b| b.id == id)
        .map(|b| Ok(b.payload(b.body.text()?, "streaming")))
        .transpose()
}

#[cfg(test)]
mod thought_tests {
    use super::*;
    use crate::{
        collaboration::{
            CollaborationService, CreateThreadCommand, ExecutionRequest, TestThreadMessageAddress,
            TestThreadMessageCommand,
        },
        command::{ActorRef, CommandEnvelope},
        execution_evidence::ExecutionEvidenceService,
        read_model::{CAMP_OPEN_SCHEMA_VERSION, ReadModelService},
        runtime::{AgentRunWorkspace, ClaimAgentRunCommand, ExecutionRuntimeService},
    };

    const SECRET: &str = "sk-live-THOUGHT-7f3a91";

    fn redactor() -> CredentialRedactor {
        CredentialRedactor::from_values(vec![SECRET.to_string()])
    }

    /// What one ingress call produced: public Evidence, metadata-only announcements and the
    /// masked live fragments the same call queued.
    #[derive(Debug)]
    struct Written {
        evidence: Option<AgentRunExecutionEvidence>,
        invalidations: Vec<ThoughtBlockInvalidation>,
        previews: Vec<ThoughtPreviewFragment>,
    }

    /// An admitted Run in a real Thread: `camps.snapshot` and `threads.open` both need it.
    fn admitted_run() -> (Database, PathBuf, String, String, i64) {
        let (mut database, directory) = crate::test_support::seeded_runtime_database_fast();
        let workspace = directory.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let collaboration = CollaborationService::default();
        let camp = collaboration
            .create_camp(
                &mut database,
                &CommandEnvelope {
                    command_id: Uuid::new_v4().to_string(),
                    actor: ActorRef::User {
                        user_id: "test-user".to_string(),
                    },
                    camp_id: None,
                    expected_versions: Vec::new(),
                    execution_epoch: None,
                    payload: CreateThreadCommand::for_test(workspace.display().to_string()),
                },
            )
            .unwrap();
        let camp_id = camp.result.payload["threadId"]
            .as_str()
            .unwrap()
            .to_string();
        let sent = collaboration
            .send_test_camp_message(
                &mut database,
                &CommandEnvelope {
                    command_id: Uuid::new_v4().to_string(),
                    actor: ActorRef::User {
                        user_id: "test-user".to_string(),
                    },
                    camp_id: Some(camp_id.clone()),
                    expected_versions: Vec::new(),
                    execution_epoch: None,
                    payload: TestThreadMessageCommand {
                        camp_id: camp_id.clone(),
                        draft_revision: None,
                        body: "Verify private thought aggregation".to_string(),
                        prepared_attachment_ids: Vec::new(),
                        address: TestThreadMessageAddress::Explicit {
                            agent_ids: vec!["agent_1".to_string()],
                        },
                        reply_to_camp_message_id: None,
                        execution: Some(ExecutionRequest {
                            task_id: None,
                            purpose: "Verify thought aggregation".to_string(),
                            completion_role: "required".to_string(),
                            budget: None,
                        }),
                    },
                },
            )
            .unwrap();
        let run = sent.result.payload["agentRunIds"][0]
            .as_str()
            .unwrap()
            .to_string();
        let runtime = ExecutionRuntimeService::default();
        let candidate = runtime
            .list_dispatchable_agent_runs(&database, 10)
            .unwrap()
            .into_iter()
            .find(|candidate| candidate.agent_run_id == run)
            .unwrap();
        let claim = runtime
            .claim_agent_run(
                &mut database,
                &CommandEnvelope {
                    command_id: Uuid::new_v4().to_string(),
                    actor: ActorRef::System {
                        component_id: "agent-run-scheduler".to_string(),
                    },
                    camp_id: Some(camp_id.clone()),
                    expected_versions: Vec::new(),
                    execution_epoch: None,
                    payload: ClaimAgentRunCommand {
                        agent_run_id: run.clone(),
                        expected_version: candidate.version,
                        lease_owner: "test-scheduler".to_string(),
                        lease_seconds: 60,
                        workspace: Some(AgentRunWorkspace::runtime_managed_path(
                            workspace.display().to_string(),
                        )),
                        starting_git_observation: None,
                    },
                },
            )
            .unwrap();
        let epoch = claim.result.payload["executionEpoch"].as_i64().unwrap();
        (database, directory, camp_id, run, epoch)
    }

    fn try_write(
        database: &mut Database,
        store: &ManagedBlobStore,
        run: &str,
        epoch: i64,
        event: &str,
        payload: Value,
        redactor: Option<&CredentialRedactor>,
    ) -> Result<Written> {
        let recorded = ExecutionEvidenceService.record_runtime_event_with_ingress_redactor(
            database, store, run, epoch, event, &payload, None, redactor,
        )?;
        let mut previews = Vec::new();
        drain_thought_previews(database, run, epoch, &mut previews);
        Ok(Written {
            evidence: recorded
                .evidence
                .map(RecordedExecutionEvidence::into_evidence),
            invalidations: recorded.thought_invalidations,
            previews,
        })
    }

    fn write(
        database: &mut Database,
        store: &ManagedBlobStore,
        run: &str,
        epoch: i64,
        event: &str,
        payload: Value,
        redactor: Option<&CredentialRedactor>,
    ) -> Written {
        try_write(database, store, run, epoch, event, payload, redactor).unwrap()
    }

    /// A transport trace frames are never durable, so only rows and announcements matter.
    fn rows(database: &Database, run: &str) -> Vec<(String, String, bool)> {
        let mut statement = database
            .connection()
            .prepare(
                "SELECT event_type, payload_preview_json, is_truncated FROM agent_run_execution_evidence WHERE agent_run_id=?1 ORDER BY sequence",
            )
            .unwrap();
        statement
            .query_map([run], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    }

    fn block_rows(database: &Database, run: &str) -> Vec<(String, String, bool)> {
        rows(database, run)
            .into_iter()
            .filter(|(event, _, _)| {
                event == THOUGHT_BLOCK_EVENT || event == REASONING_SUMMARY_BLOCK_EVENT
            })
            .collect()
    }

    fn block_payloads(database: &Database, run: &str) -> Vec<Value> {
        block_rows(database, run)
            .into_iter()
            .map(|(_, payload, _)| serde_json::from_str(&payload).unwrap())
            .collect()
    }

    fn assert_metadata_only(invalidation: &ThoughtBlockInvalidation, body_marker: &str) {
        let params = invalidation.params();
        let serialized = serde_json::to_string(&params).unwrap();
        assert!(
            !serialized.contains(body_marker),
            "invalidation carried a body"
        );
        assert!(!serialized.contains("payload"));
        assert!(!serialized.contains("canonical"));
        assert!(serialized.contains(&invalidation.evidence_id));
    }

    // The user-visible contract: a secret split across transport deltas is still redacted,
    // because redaction happens once on the aggregated block, not per fragment.
    #[test]
    fn split_secret_across_deltas_becomes_one_redacted_block() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let (head, tail) = SECRET.split_at(8);
        for piece in [head, tail] {
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId":"claude-thinking:m:0","delta":piece}),
                Some(&redactor),
            );
            assert!(written.evidence.is_none());
            assert!(written.invalidations.is_empty());
        }
        // Transport fragments never become durable rows on their own.
        assert!(rows(&database, &run).is_empty());
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"claude-thinking:m:0","contentIndex":1}),
            Some(&redactor),
        );
        assert!(
            sealed.evidence.is_none(),
            "a private block never emits its body"
        );
        assert_eq!(sealed.invalidations.len(), 1);
        assert_eq!(sealed.invalidations[0].event_type, THOUGHT_BLOCK_EVENT);
        assert_metadata_only(&sealed.invalidations[0], &head);
        let stored = block_rows(&database, &run);
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].0, THOUGHT_BLOCK_EVENT);
        assert!(!stored[0].2);
        let payload = block_payloads(&database, &run).remove(0);
        assert_eq!(payload["itemId"], "claude-thinking:m:0");
        assert_eq!(payload["text"], "[redacted]");
        assert!(!stored[0].1.contains(head), "no delta half may be durable");
        assert!(!stored[0].1.contains(tail), "no delta half may be durable");
        assert!(!stored[0].1.contains(SECRET));
        // A late delta after the seal cannot reopen the same item.
        let late = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"claude-thinking:m:0","delta":SECRET}),
            Some(&redactor),
        );
        assert!(late.evidence.is_none() && late.invalidations.is_empty());
        let late_done = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"claude-thinking:m:0"}),
            Some(&redactor),
        );
        assert!(late_done.invalidations.is_empty());
        assert_eq!(block_rows(&database, &run).len(), 1);
    }

    #[test]
    fn whole_secret_inside_one_delta_is_redacted() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let written = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.reasoning.summary.delta",
            json!({"itemId":"reasoning-1","delta":format!("prefix {} suffix", SECRET)}),
            Some(&redactor),
        );
        assert!(written.evidence.is_none());
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "activity.completed",
            json!({"item":{"id":"reasoning-1","type":"reasoning","status":"completed"}}),
            Some(&redactor),
        );
        assert!(sealed.evidence.is_none());
        assert_eq!(sealed.invalidations.len(), 1);
        assert_eq!(
            sealed.invalidations[0].event_type,
            REASONING_SUMMARY_BLOCK_EVENT
        );
        let payload = block_payloads(&database, &run).remove(0);
        assert_eq!(payload["text"], "prefix [redacted] suffix");
        assert!(!block_rows(&database, &run)[0].1.contains(SECRET));
    }

    // Only a *missing* redactor fails closed. An initialized redactor that has no saved
    // value (official OAuth / subscription login) is a legitimate no-op scrubber.
    #[test]
    fn missing_redactor_drops_the_block_but_an_empty_redactor_still_stores_it() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let text = format!("UNREDACTED_PRIVATE_THOUGHT {}", SECRET);
        let dropped = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"pi-text-1-2","delta":text.clone()}),
            None,
        );
        assert!(dropped.evidence.is_none());
        let dropped_done = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"pi-text-1-2"}),
            None,
        );
        assert!(dropped_done.invalidations.is_empty());
        assert!(
            rows(&database, &run).is_empty(),
            "no row and no announcement"
        );
        let leaked: bool = database
            .connection()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_run_execution_evidence WHERE instr(payload_preview_json,'UNREDACTED_PRIVATE_THOUGHT')>0)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!leaked);

        let empty = CredentialRedactor::from_values(Vec::new());
        let kept = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"pi-text-2-2","delta":"official login body"}),
            Some(&empty),
        );
        assert!(kept.evidence.is_none());
        let kept_done = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"pi-text-2-2"}),
            Some(&empty),
        );
        assert_eq!(kept_done.invalidations.len(), 1);
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["text"], "official login body");
        assert_eq!(payloads[0]["itemId"], "pi-text-2-2");
    }

    // Redaction runs on the whole block; the display budget is applied to the redacted
    // result. A cut placed inside the secret therefore cannot leak its prefix.
    #[test]
    fn secret_spanning_the_display_budget_is_redacted_before_truncation() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let filler = "x".repeat(THOUGHT_BLOCK_TEXT_LIMIT_BYTES - 4);
        let body = format!("{}{}{}", filler, SECRET, "tail");
        let written = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"codex-reasoning","delta":body}),
            Some(&redactor),
        );
        assert!(written.evidence.is_none());
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"codex-reasoning"}),
            Some(&redactor),
        );
        assert_eq!(sealed.invalidations.len(), 1);
        let stored = block_rows(&database, &run);
        assert_eq!(stored.len(), 1);
        assert!(stored[0].2, "the sealed body reports its truncation");
        let payload = block_payloads(&database, &run).remove(0);
        let text = payload["text"].as_str().unwrap();
        assert!(text.len() <= THOUGHT_BLOCK_TEXT_LIMIT_BYTES);
        assert!(text.starts_with('x'));
        // The cut lands inside `[redacted]`, which proves redaction ran first.
        assert!(text.ends_with("[red") || text.contains("[redac"));
        // The old truncate-then-redact order left exactly these four characters in the row.
        assert!(
            !text.contains(&SECRET[..4]),
            "prefixed secret leaked: {text}"
        );
        assert!(
            !text.contains(&SECRET[..8]),
            "prefixed secret leaked: {text}"
        );
        assert!(!text.contains(SECRET));
    }

    // An over-budget block is dropped whole and stays closed until its boundary event.
    #[test]
    fn over_budget_block_is_suppressed_until_its_boundary() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let chunk = "y".repeat(THOUGHT_BLOCK_TEXT_LIMIT_BYTES);
        for _ in 0..((THOUGHT_BLOCK_MEMORY_LIMIT_BYTES / THOUGHT_BLOCK_TEXT_LIMIT_BYTES) + 1) {
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId":"acp-huge","delta":chunk.clone()}),
                Some(&redactor),
            );
            assert!(written.invalidations.is_empty());
        }
        assert!(
            database.execution_text.thoughts.is_empty(),
            "over-budget body dropped"
        );
        assert_eq!(database.execution_text.suppressed_thoughts.len(), 1);
        // Every later delta of the same item is ignored until the boundary clears it.
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"acp-huge","delta":"late fragment"}),
            Some(&redactor),
        );
        assert!(database.execution_text.thoughts.is_empty());
        let boundary = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"acp-huge"}),
            Some(&redactor),
        );
        assert!(boundary.invalidations.is_empty());
        assert!(
            rows(&database, &run).is_empty(),
            "nothing was stored for the dropped block"
        );
        assert!(
            database.execution_text.suppressed_thoughts.is_empty(),
            "boundary clears it"
        );
        // The identity is usable again after its boundary, with only the new body.
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"acp-huge","delta":"second attempt"}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"acp-huge"}),
            Some(&redactor),
        );
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["text"], "second attempt");
    }

    // Every seal path announces the row with metadata only, and the row keeps transport order.
    #[test]
    fn public_event_seals_pending_thought_before_its_own_row() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let thought = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"pi-text-9-1","delta":SECRET}),
            Some(&redactor),
        );
        assert!(thought.invalidations.is_empty());
        let live = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.text.delta",
            json!({"itemId":"pi-text-9-0","delta":"public answer"}),
            Some(&redactor),
        );
        let live = live.evidence.expect("a narration delta still streams live");
        assert_eq!(live.event_type, "agent.text.delta");
        let stored = rows(&database, &run);
        assert_eq!(
            stored
                .iter()
                .map(|(event, _, _)| event.as_str())
                .collect::<Vec<_>>(),
            vec![THOUGHT_BLOCK_EVENT, "agent.text.block"]
        );
        assert!(stored[0].1.contains("[redacted]"));
        assert!(!stored[1].1.contains(SECRET));
        assert_eq!(live.payload["blockId"], live.payload["itemId"]);
    }

    #[test]
    fn completed_boundary_announces_the_sealed_block() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        for (event, payload) in [
            (
                "agent.thought.started",
                json!({"itemId":"pi-text-3-1","contentIndex":1}),
            ),
            (
                "agent.thought.delta",
                json!({"itemId":"pi-text-3-1","contentIndex":1,"delta":"plan "}),
            ),
            (
                "agent.thought.delta",
                json!({"itemId":"pi-text-3-1","contentIndex":1,"delta":"step"}),
            ),
        ] {
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                event,
                payload,
                Some(&redactor),
            );
            assert!(written.evidence.is_none() && written.invalidations.is_empty());
        }
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"pi-text-3-1","contentIndex":1}),
            Some(&redactor),
        );
        assert!(sealed.evidence.is_none());
        assert_eq!(sealed.invalidations.len(), 1);
        assert_metadata_only(&sealed.invalidations[0], "plan step");
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["text"], "plan step");
        assert_eq!(
            block_rows(&database, &run).len(),
            1,
            "one row for the native block"
        );
    }

    #[test]
    fn run_settlement_seals_pending_thought_block_without_a_body_record() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"codex-reasoning","delta":format!("before {}", SECRET)}),
            Some(&redactor),
        );
        database
            .connection()
            .execute(
                "UPDATE agent_run SET status='succeeded',ended_at=?2 WHERE id=?1",
                params![run, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
        request_settlement(&mut database);
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.error.is_none());
        assert!(maintenance.attempted);
        assert!(
            maintenance.finalized.is_empty(),
            "a body-bearing private record never joins the terminal outcome"
        );
        assert_eq!(maintenance.thought_invalidations.len(), 1);
        assert_metadata_only(&maintenance.thought_invalidations[0], "before ");
        assert!(database.execution_text.thoughts.is_empty());
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["text"], "before [redacted]");
        // A second maintenance pass must not write a duplicate row.
        request_settlement(&mut database);
        let again = maintain_settled(&mut database);
        assert!(again.thought_invalidations.is_empty());
        assert_eq!(block_rows(&database, &run).len(), 1);
    }

    // The epoch/cancel fence is never bypassed by finalization: stale or vanished Runs
    // only clear memory, and a cancelled Run never gains new durable private text.
    #[test]
    fn stale_or_vanished_runs_never_seal_a_thought_block() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"thought-stale","delta":"stale epoch body"}),
            Some(&redactor),
        );
        database
            .connection()
            .execute(
                "UPDATE agent_run SET status='succeeded',execution_epoch=?2,ended_at=?3 WHERE id=?1",
                params![run, epoch + 1, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
        request_settlement(&mut database);
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.thought_invalidations.is_empty());
        assert!(maintenance.finalized.is_empty());
        assert!(database.execution_text.thoughts.is_empty());
        assert!(
            rows(&database, &run).is_empty(),
            "a stale epoch writes nothing"
        );

        // A vanished Run behaves identically; the pending entry is injected directly
        // because no admitted ingress can exist for a Run that is gone.
        let ghost_run = "run-that-vanished";
        let ghost_key = key(ghost_run, 1, "thought", Some("ghost"));
        let mut ghost = ThoughtBlock::new(ghost_run, 1, "ghost", THOUGHT_BLOCK_EVENT, &redactor);
        ghost.text = "never stored".to_string();
        database.execution_text.thoughts.insert(ghost_key, ghost);
        request_settlement(&mut database);
        let vanished = maintain_settled(&mut database);
        assert!(vanished.thought_invalidations.is_empty());
        assert!(vanished.finalized.is_empty());
        assert!(database.execution_text.thoughts.is_empty());
        let ghost_rows: i64 = database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM agent_run_execution_evidence WHERE agent_run_id='run-that-vanished'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(ghost_rows, 0);
    }

    // A failed finalization keeps the block pending (the narration retry semantics) and
    // the unique source key rules out a duplicate row on the retry.
    #[test]
    fn seal_failure_keeps_the_block_pending_and_never_duplicates() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"pi-text-4-1","delta":"retry me"}),
            Some(&redactor),
        );
        database.execution_text.fail_next_thought_seals = 1;
        // The failure is confined to the private block: the boundary event still succeeds.
        let failed = try_write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"pi-text-4-1"}),
            Some(&redactor),
        )
        .expect("a private seal failure never fails its own event");
        assert!(failed.evidence.is_none() && failed.invalidations.is_empty());
        assert_eq!(
            database.execution_text.thoughts.len(),
            1,
            "kept for the next boundary"
        );
        assert!(rows(&database, &run).is_empty());
        let retried = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"pi-text-4-1"}),
            Some(&redactor),
        );
        assert_eq!(retried.invalidations.len(), 1);
        assert_eq!(block_rows(&database, &run).len(), 1);
        database
            .connection()
            .execute(
                "UPDATE agent_run SET status='succeeded',ended_at=?2 WHERE id=?1",
                params![run, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
        request_settlement(&mut database);
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.thought_invalidations.is_empty());
        assert_eq!(
            block_rows(&database, &run).len(),
            1,
            "flush never duplicates a row"
        );
    }

    // Two native messages both restart at contentIndex 0 and must not merge into one block;
    // an unidentifiable transport frame gets a fresh local identity after each seal.
    #[test]
    fn two_messages_with_the_same_content_index_keep_distinct_blocks() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        for (message, body) in [
            ("pi-text-msgA-0", "first message"),
            ("pi-text-msgB-0", "second message"),
        ] {
            write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId":message,"contentIndex":0,"delta":body}),
                Some(&redactor),
            );
            write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.completed",
                json!({"itemId":message,"contentIndex":0}),
                Some(&redactor),
            );
        }
        let payloads = block_payloads(&database, &run);
        assert_eq!(
            payloads.len(),
            2,
            "same contentIndex must not merge two messages"
        );
        assert_ne!(payloads[0]["itemId"], payloads[1]["itemId"]);
        assert_eq!(payloads[0]["text"], "first message");
        assert_eq!(payloads[1]["text"], "second message");

        // Anonymous ACP/DSH frames: a public event closes the current block, so the next
        // frame starts with a new local identity instead of appending to the old one.
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"content":{"type":"text","text":"anonymous one"}}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "runtime.plan",
            json!({"explanation":"boundary","plan":[]}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"content":{"type":"text","text":"anonymous two"}}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "runtime.plan",
            json!({"explanation":"boundary","plan":[]}),
            Some(&redactor),
        );
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 4);
        assert_eq!(payloads[2]["text"], "anonymous one");
        assert_eq!(payloads[3]["text"], "anonymous two");
        assert_ne!(payloads[2]["itemId"], payloads[3]["itemId"]);
    }

    /// A row shaped like a pre-mask build could have written it: same event name, no
    /// `chat-masked-thought:v1:` proof in `source_event_key`.
    fn inject_thought_row(
        database: &mut Database,
        run: &str,
        epoch: i64,
        id: &str,
        sequence: i64,
        event_type: &str,
        kind: &str,
        phase: &str,
        source_event_key: Option<&str>,
        payload: Value,
    ) {
        let encoded = payload.to_string();
        database
            .connection()
            .execute(
                "INSERT INTO agent_run_execution_evidence(id,agent_run_id,execution_epoch,sequence,event_type,kind,phase,source_event_key,payload_preview_json,content_blob_id,content_byte_count,is_truncated,occurred_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,?10,0,?11)",
                params![
                    id,
                    run,
                    epoch,
                    sequence,
                    event_type,
                    kind,
                    phase,
                    source_event_key,
                    encoded,
                    encoded.len() as i64,
                    chrono::Utc::now().to_rfc3339()
                ],
            )
            .unwrap();
    }

    // A row with the reserved block name but without the post-redaction proof must never
    // become a chat item, and no list surface may hand its body to anyone.
    #[test]
    fn legacy_unmasked_thought_rows_never_reach_the_chat_projection() {
        let (mut database, directory, camp_id, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        // 1. Legacy shape: nothing but the event name ties it to the chat.
        inject_thought_row(
            &mut database,
            &run,
            epoch,
            "legacy-unmasked-thought",
            900,
            THOUGHT_BLOCK_EVENT,
            "reasoning_summary",
            "completed",
            None,
            json!({"itemId":"legacy","text":format!("LEGACY_RAW_THOUGHT {}", SECRET)}),
        );
        // 2. Prefixed but not terminal: the phase gate keeps it out of the chat.
        let pending_key = format!(
            "{}[\"\",{},\"thought\",\"pending\"]",
            THOUGHT_BLOCK_SOURCE_PREFIX, epoch
        );
        inject_thought_row(
            &mut database,
            &run,
            epoch,
            "incomplete-masked-thought",
            901,
            REASONING_SUMMARY_BLOCK_EVENT,
            "reasoning_summary",
            "failed",
            Some(pending_key.as_str()),
            json!({"itemId":"pending","text":"PENDING_MASKED_THOUGHT_MARKER"}),
        );
        // 3. Prefixed and completed but not classified as private reasoning.
        let wrong_kind_key = format!(
            "{}[\"\",{},\"thought\",\"wrong-kind\"]",
            THOUGHT_BLOCK_SOURCE_PREFIX, epoch
        );
        inject_thought_row(
            &mut database,
            &run,
            epoch,
            "wrong-kind-thought",
            902,
            THOUGHT_BLOCK_EVENT,
            "narration",
            "completed",
            Some(wrong_kind_key.as_str()),
            json!({"itemId":"wrong-kind","text":"WRONG_KIND_THOUGHT_MARKER"}),
        );
        // 4. A genuine post-redaction seal: the only row the chat may render.
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"masked-visible","delta":"masked body"}),
            Some(&redactor),
        );
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"masked-visible"}),
            Some(&redactor),
        );
        let evidence_id = sealed.invalidations[0].evidence_id.clone();
        let (source_key, kind, phase): (String, String, String) = database
            .connection()
            .query_row(
                "SELECT source_event_key, kind, phase FROM agent_run_execution_evidence WHERE id=?1",
                [&evidence_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert!(
            source_key.starts_with(THOUGHT_BLOCK_SOURCE_PREFIX),
            "the write path must prove masking: {source_key}"
        );
        assert_eq!(kind, "reasoning_summary");
        assert_eq!(phase, "completed");

        let read_model = ReadModelService;
        let open = read_model
            .camp_open_projection(&mut database, &camp_id)
            .unwrap();
        assert_eq!(
            open.execution_evidence.len(),
            1,
            "only the masked seal is a chat item"
        );
        assert_eq!(open.execution_evidence[0].id, evidence_id);
        assert_eq!(open.execution_evidence[0].payload["text"], "masked body");
        let open_json = serde_json::to_string(&open.execution_evidence).unwrap();
        for marker in [
            "LEGACY_RAW_THOUGHT",
            "PENDING_MASKED_THOUGHT_MARKER",
            "WRONG_KIND_THOUGHT_MARKER",
            SECRET,
        ] {
            assert!(
                !open_json.contains(marker),
                "{marker} reached the chat projection"
            );
        }
        let snapshot = read_model.camp_snapshot(&mut database, &camp_id).unwrap();
        assert!(
            snapshot.execution_evidence.is_empty(),
            "snapshot carries no thought body"
        );
        let page = read_model
            .agent_run_execution_evidence_page(&mut database, &camp_id, &run, 0, 100)
            .unwrap();
        assert!(
            page.evidence.is_empty(),
            "agentRunEvidence.list carries no thought body"
        );
        let public =
            crate::read_model::public_execution_evidence_for_agent_run(database.connection(), &run)
                .unwrap();
        assert!(
            public.is_empty(),
            "the remote public surface carries no thought body"
        );
        let window =
            crate::execution_window::read_page(&mut database, &camp_id, &run, None, 24).unwrap();
        assert!(
            window.evidence.is_empty(),
            "the Execution window carries no thought body"
        );
        // `agentRunEvidence.getContent` is not the chat's surface: a full-body read of a
        // private block is refused, for the new sealed row and the legacy one alike.
        for id in [
            "legacy-unmasked-thought",
            "incomplete-masked-thought",
            "wrong-kind-thought",
            evidence_id.as_str(),
        ] {
            let refused =
                ExecutionEvidenceService.read_full_payload(&database, &store, &camp_id, id);
            let error = refused.expect_err("private reasoning must not be readable in full");
            let rendered = format!("{error:#}");
            assert!(
                !rendered.contains(SECRET),
                "the refusal must not echo the body"
            );
            assert!(!rendered.contains("LEGACY_RAW_THOUGHT"));
        }
    }

    // Only `threads.open` may carry the folded block; every list surface and the public
    // projection stay private-reasoning free.
    #[test]
    fn sealed_block_is_only_visible_on_the_opened_thread_projection() {
        let (mut database, directory, camp_id, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"thought-visible","delta":"folded body"}),
            Some(&redactor),
        );
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"thought-visible"}),
            Some(&redactor),
        );
        let evidence_id = sealed.invalidations[0].evidence_id.clone();
        let read_model = ReadModelService;
        let open = read_model
            .camp_open_projection(&mut database, &camp_id)
            .unwrap();
        assert_eq!(open.schema_version, CAMP_OPEN_SCHEMA_VERSION);
        assert_eq!(open.execution_evidence.len(), 1);
        assert_eq!(open.execution_evidence[0].id, evidence_id);
        assert_eq!(open.execution_evidence[0].payload["text"], "folded body");
        let snapshot = read_model.camp_snapshot(&mut database, &camp_id).unwrap();
        assert!(
            snapshot.execution_evidence.is_empty(),
            "snapshot stays private-free"
        );
        let page = read_model
            .agent_run_execution_evidence_page(&mut database, &camp_id, &run, 0, 100)
            .unwrap();
        assert!(
            page.evidence.is_empty(),
            "agentRunEvidence.list stays private-free"
        );
        let public =
            crate::read_model::public_execution_evidence_for_agent_run(database.connection(), &run)
                .unwrap();
        assert!(
            public.is_empty(),
            "the remote public surface never sees a block"
        );
        let window =
            crate::execution_window::read_page(&mut database, &camp_id, &run, None, 24).unwrap();
        assert!(
            window.evidence.is_empty(),
            "the Execution window ignores a reasoning_summary kind"
        );
    }

    // A private seal failure may not disturb the public event it happens to precede.
    #[test]
    fn failed_thought_seal_never_fails_the_public_event() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"pi-text-5-1","delta":format!("held {}", SECRET)}),
            Some(&redactor),
        );
        database.execution_text.fail_next_thought_seals = 1;
        let public = try_write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.text.delta",
            json!({"itemId":"pi-text-5-0","delta":"public answer"}),
            Some(&redactor),
        )
        .expect("the public event must not fail because a private block could not seal");
        let live = public
            .evidence
            .expect("the public narration still streams live");
        assert_eq!(live.event_type, "agent.text.delta");
        assert!(public.invalidations.is_empty());
        assert!(
            rows(&database, &run)
                .iter()
                .any(|(event, _, _)| event == "agent.text.block"),
            "the public narration row is durable"
        );
        assert!(
            block_rows(&database, &run).is_empty(),
            "no partial private row"
        );
        assert_eq!(
            database.execution_text.thoughts.len(),
            1,
            "the private block waits for its own boundary"
        );
        // Its own boundary retries and succeeds; nothing was ever written twice.
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"pi-text-5-1"}),
            Some(&redactor),
        );
        assert_eq!(sealed.invalidations.len(), 1);
        assert_eq!(block_rows(&database, &run).len(), 1);
        assert!(!block_rows(&database, &run)[0].1.contains(SECRET));
    }

    // ACP marks sub-agent chunks with `runtimeRootOutput: false`; only root thought is the
    // chat's folded item.
    #[test]
    fn child_agent_thought_is_never_stored() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        for (event, payload) in [
            (
                "agent.thought.delta",
                json!({"content":{"type":"text","text":"CHILD_SECRET_THOUGHT"},"runtimeRootOutput":false}),
            ),
            (
                "agent.thought.completed",
                json!({"messageId":"child","runtimeRootOutput":false}),
            ),
        ] {
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                event,
                payload,
                Some(&redactor),
            );
            assert!(written.evidence.is_none() && written.invalidations.is_empty());
        }
        assert!(
            database.execution_text.thoughts.is_empty(),
            "no shell, no accumulation"
        );
        assert!(
            rows(&database, &run).is_empty(),
            "a child thought never becomes a row"
        );

        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"messageId":"root","content":{"type":"text","text":"root thought"},
                "runtimeRootOutput":true}),
            Some(&redactor),
        );
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"messageId":"root","runtimeRootOutput":true}),
            Some(&redactor),
        );
        assert_eq!(sealed.invalidations.len(), 1);
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["text"], "root thought");
    }

    // Codex reports summary and raw reasoning under the same native item id; they must not
    // merge into one folded item.
    #[test]
    fn summary_and_raw_reasoning_keep_distinct_identities() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"reasoning-1","delta":"raw stream"}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.reasoning.summary.delta",
            json!({"itemId":"reasoning-1","delta":"summary stream"}),
            Some(&redactor),
        );
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "activity.completed",
            json!({"item":{"id":"reasoning-1","type":"reasoning","status":"completed"}}),
            Some(&redactor),
        );
        assert_eq!(sealed.invalidations.len(), 2, "both identities are closed");
        let payloads = block_payloads(&database, &run);
        assert_eq!(
            payloads.len(),
            2,
            "one native item never merges two streams"
        );
        assert_eq!(payloads[0]["itemId"], "reasoning-1");
        assert_eq!(payloads[0]["text"], "raw stream");
        assert_eq!(payloads[1]["itemId"], "reasoning-1:summary");
        assert_eq!(payloads[1]["text"], "summary stream");
    }

    // A conflicting seal is the unique index saying "already sealed": drop the copy, never
    // write a second row, never announce twice, never retry forever.
    #[test]
    fn duplicate_identity_is_treated_as_already_sealed() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"dup-item","delta":"mine"}),
            Some(&redactor),
        );
        let source_key = thought_source_key(epoch, "dup-item");
        inject_thought_row(
            &mut database,
            &run,
            epoch,
            "already-sealed-thought",
            950,
            THOUGHT_BLOCK_EVENT,
            "reasoning_summary",
            "completed",
            Some(source_key.as_str()),
            json!({"itemId":"dup-item","text":"theirs"}),
        );
        let conflict = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"dup-item"}),
            Some(&redactor),
        );
        assert!(conflict.invalidations.is_empty(), "no second announcement");
        assert!(database.execution_text.thoughts.is_empty(), "no retry loop");
        assert_eq!(block_rows(&database, &run).len(), 1, "no duplicate row");
        let again = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"dup-item"}),
            Some(&redactor),
        );
        assert!(again.invalidations.is_empty());
        assert_eq!(block_rows(&database, &run).len(), 1);
    }

    // Suppression overflow must never reopen an item that is already closed.
    #[test]
    fn suppression_overflow_closes_the_run_instead_of_reopening_items() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let prefilled = key(&run, epoch, "thought", Some("prefilled"));
        for index in 0..MAX_SUPPRESSED_THOUGHTS {
            let key = if index == 0 {
                prefilled.clone()
            } else {
                format!("suppressed-filler-{index}")
            };
            database
                .execution_text
                .suppressed_thoughts
                .insert(key, (run.clone(), epoch));
        }
        let chunk = "z".repeat(THOUGHT_BLOCK_TEXT_LIMIT_BYTES);
        for _ in 0..((THOUGHT_BLOCK_MEMORY_LIMIT_BYTES / THOUGHT_BLOCK_TEXT_LIMIT_BYTES) + 1) {
            write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId":"acp-overflow","delta":chunk.clone()}),
                Some(&redactor),
            );
        }
        assert_eq!(
            database.execution_text.suppressed_runs.get(&run),
            Some(&epoch)
        );
        // The already suppressed item stays closed even though the per-item map overflowed.
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"prefilled","delta":"must not appear"}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"prefilled"}),
            Some(&redactor),
        );
        assert!(
            rows(&database, &run).is_empty(),
            "nothing was reopened before the boundary"
        );
        // The boundary reopens the Run for the next item.
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "runtime.plan",
            json!({"explanation":"boundary","plan":[]}),
            Some(&redactor),
        );
        assert!(database.execution_text.suppressed_runs.is_empty());
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"prefilled","delta":"after boundary"}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"prefilled"}),
            Some(&redactor),
        );
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["text"], "after boundary");
    }

    // A cancelled Run keeps no durable private text (the epoch/cancel fence wins).
    #[test]
    fn cancelled_run_flush_discards_pending_thought() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"cancel-me","delta":"cancelled body"}),
            Some(&redactor),
        );
        database
            .connection()
            .execute(
                "UPDATE agent_run SET cancel_requested_at=?2, cancel_reason_code='user_requested_agent_run_stop' WHERE id=?1",
                params![run, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
        request_settlement(&mut database);
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.thought_invalidations.is_empty());
        assert!(maintenance.finalized.is_empty());
        assert!(database.execution_text.thoughts.is_empty());
        assert!(
            rows(&database, &run).is_empty(),
            "a cancelled Run stores no private body"
        );
    }

    // The open-item cap is fail closed: the extra item leaves no partial row behind.
    #[test]
    fn open_thought_cap_drops_the_extra_item_without_a_partial_row() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        for index in 0..MAX_OPEN_THOUGHTS {
            write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId":format!("item-{index}"),"delta":"x"}),
                Some(&redactor),
            );
        }
        assert_eq!(database.execution_text.thoughts.len(), MAX_OPEN_THOUGHTS);
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"one-too-many","delta":"partial"}),
            Some(&redactor),
        );
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId":"one-too-many"}),
            Some(&redactor),
        );
        assert!(
            rows(&database, &run).is_empty(),
            "no partial row for the dropped item"
        );
        assert_eq!(database.execution_text.thoughts.len(), MAX_OPEN_THOUGHTS);
    }

    // The shutdown settlement has no Renderer channel, so it may only carry identity-only
    // announcements; no body can leak through a path that has no payload to print.
    #[test]
    fn shutdown_settlement_announces_identity_only() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"shutdown-item","delta":format!("shutdown {}", SECRET)}),
            Some(&redactor),
        );
        database
            .connection()
            .execute(
                "UPDATE agent_run SET status='succeeded',ended_at=?2 WHERE id=?1",
                params![&run, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
        let outcome =
            settle_before_shutdown(&mut database, Instant::now() + Duration::from_secs(5));
        assert!(outcome.error.is_none());
        assert!(
            outcome.finalized.is_empty(),
            "no body-bearing record leaves shutdown"
        );
        assert_eq!(outcome.thought_invalidations.len(), 1);
        let params = outcome.thought_invalidations[0].params();
        assert_eq!(params["agentRunId"], run);
        assert!(params.get("payload").is_none());
        assert!(params.get("canonical").is_none());
        assert!(params.get("nativeMethod").is_none());
        let serialized = serde_json::to_string(&params).unwrap();
        assert!(!serialized.contains(SECRET));
        assert_eq!(block_rows(&database, &run).len(), 1);
    }

    // The announcement shape has one constructor, and it is identity-only.
    #[test]
    fn invalidation_params_are_identity_only() {
        let invalidation = ThoughtBlockInvalidation {
            agent_run_id: "run-1".to_string(),
            execution_epoch: 3,
            event_type: THOUGHT_BLOCK_EVENT.to_string(),
            evidence_id: "ev-1".to_string(),
            revision: Some(2),
            change_sequence: Some(9),
        };
        let params = invalidation.params();
        let object = params.as_object().unwrap();
        let mut keys = object.keys().map(String::as_str).collect::<Vec<_>>();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "agentRunId",
                "changeSequence",
                "evidenceId",
                "executionEpoch",
                "revision"
            ],
            "an announcement carries identity and revision only"
        );
        assert_eq!(params["agentRunId"], "run-1");
        assert_eq!(params["executionEpoch"], 3);
        assert_eq!(params["evidenceId"], "ev-1");
        let serialized = serde_json::to_string(&params).unwrap();
        for forbidden in ["payload", "canonical", "nativeMethod", "text", "itemId"] {
            assert!(
                !serialized.contains(forbidden),
                "announcement carried {forbidden}"
            );
        }
    }

    // The same contentIndex restarts on every Pi message; the real normalizer must still
    // hand out distinct item identities.
    #[test]
    fn pi_message_restart_keeps_distinct_thought_items() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let mut state = crate::pi::PiTextState::default();
        let mut item_ids = Vec::new();
        for message_id in ["msg-a", "msg-b"] {
            for frame in [
                json!({"type":"message_start","message":{"role":"assistant","id":message_id}}),
                json!({"type":"message_update","assistantMessageEvent":{
                    "type":"thinking_delta","contentIndex":0,
                    "delta":format!("thought of {message_id}")
                }}),
                json!({"type":"message_update","assistantMessageEvent":{
                    "type":"thinking_end","contentIndex":0
                }}),
            ] {
                for (event, payload) in state.normalize(&frame) {
                    if !event.starts_with("agent.thought.") {
                        continue;
                    }
                    if event == "agent.thought.delta" {
                        item_ids.push(payload["itemId"].as_str().unwrap_or("").to_string());
                    }
                    write(
                        &mut database,
                        &store,
                        &run,
                        epoch,
                        event,
                        payload,
                        Some(&redactor),
                    );
                }
            }
        }
        assert_eq!(item_ids.len(), 2);
        assert_ne!(
            item_ids[0], item_ids[1],
            "a new message restarts contentIndex, not the item identity"
        );
        let payloads = block_payloads(&database, &run);
        assert_eq!(payloads.len(), 2);
        assert_eq!(payloads[0]["text"], "thought of msg-a");
        assert_eq!(payloads[1]["text"], "thought of msg-b");
    }

    /// Everything the live preview released for one item, in stream order.
    fn preview_text(previews: &[ThoughtPreviewFragment], item_id: &str) -> String {
        previews
            .iter()
            .filter(|fragment| fragment.item_id == item_id)
            .map(|fragment| fragment.text.as_str())
            .collect()
    }

    /// No fragment may carry an 8-byte window of the secret. Eight bytes is longer than any
    /// "a token is short" assumption, so this also shows safety does not depend on length.
    fn assert_no_secret_window(text: &str, secret: &str) {
        assert!(secret.len() >= 8);
        for window in secret.as_bytes().windows(8) {
            let window = std::str::from_utf8(window).expect("ascii secret window");
            assert!(
                !text.contains(window),
                "preview leaked {window:?} in {text:?}"
            );
        }
    }

    // The live channel must not depend on a secret staying inside one transport frame: every
    // split of the same body has to yield the same masked prefix and never a fragment of it.
    #[test]
    fn incremental_thought_previews_never_leak_a_secret_at_any_chunk_split() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let tail_flush = format!(" {}", "safe ".repeat(12));
        let body = format!("before {SECRET} after{tail_flush}");
        let expected = redactor.text(&body);
        assert!(expected.contains(THOUGHT_PREVIEW_MARKER));
        let mut splits = 0usize;
        for split in 1..body.len() {
            if !body.is_char_boundary(split) {
                continue;
            }
            splits += 1;
            let item = format!("split-{split}");
            let mut released = String::new();
            for piece in [&body[..split], &body[split..]] {
                let written = write(
                    &mut database,
                    &store,
                    &run,
                    epoch,
                    "agent.thought.delta",
                    json!({"itemId": item, "delta": piece}),
                    Some(&redactor),
                );
                assert!(written.evidence.is_none());
                assert!(written.invalidations.is_empty());
                for fragment in &written.previews {
                    assert_no_secret_window(&fragment.text, SECRET);
                }
                released.push_str(&preview_text(&written.previews, &item));
            }
            assert_no_secret_window(&released, SECRET);
            assert!(
                expected.starts_with(&released),
                "split {split}: {released:?} is not a prefix of {expected:?}"
            );
            assert_eq!(
                released.matches(THOUGHT_PREVIEW_MARKER).count(),
                1,
                "split {split} never replaced the credential: {released:?}"
            );
            // A real stream, not a buffer: at most the masker's own holdback (a few bytes)
            // is still withheld after the last transport frame.
            assert!(
                released.len() + 64 >= expected.len(),
                "split {split} withheld more than a tail: {released:?}"
            );
        }
        assert!(splits > 10, "the body must exercise many splits");
        assert!(
            rows(&database, &run).is_empty(),
            "a preview is never a durable row"
        );
    }

    // A token larger than the tail window can never release its continuation: the masker
    // emits the replacement once and swallows the rest until a delimiter, so safety does not
    // depend on the token being short.
    #[test]
    fn generic_over_window_token_keeps_its_suffix_out_of_previews() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        // No saved secret at all: the empty form set is a legitimate no-op scrubber, so only
        // the structural token masking stands between the body and the reader.
        let redactor = CredentialRedactor::from_values(Vec::new());
        let body = format!("前缀 sk-{} 后缀", "A".repeat(STREAM_TAIL_WINDOW + 1000));
        let mut released = String::new();
        let mut pushed = 0usize;
        for chunk in body.chars().collect::<Vec<_>>().chunks(137) {
            let piece: String = chunk.iter().collect();
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId": "long-token", "delta": piece}),
                Some(&redactor),
            );
            for fragment in &written.previews {
                assert!(
                    !fragment.text.contains("AAAA"),
                    "preview released a token suffix: {:?}",
                    fragment.text
                );
            }
            released.push_str(&preview_text(&written.previews, "long-token"));
            pushed += 1;
        }
        assert!(pushed > 20);
        assert!(!released.contains("AAAA"), "released: {released:?}");
        assert_eq!(
            released.matches(THOUGHT_PREVIEW_MARKER).count(),
            1,
            "released: {released:?}"
        );
        assert!(released.starts_with("前缀 "), "released: {released:?}");
        assert!(released.ends_with(" 后缀"), "released: {released:?}");
    }

    // A *saved* form far larger than the default window still grows the window, so it is held
    // whole instead of being released in pieces.
    #[test]
    fn long_saved_secret_larger_than_the_window_is_held_whole() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let secret = format!("sk-live-{}", "Q".repeat(6000));
        let redactor = CredentialRedactor::from_values(vec![secret.clone()]);
        let body = format!("head {secret} tail");
        let mut released = String::new();
        for chunk in body.as_bytes().chunks(97) {
            let piece = String::from_utf8(chunk.to_vec()).unwrap();
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId": "huge-form", "delta": piece}),
                Some(&redactor),
            );
            for fragment in &written.previews {
                assert!(
                    !fragment.text.contains("QQQQ"),
                    "preview released a saved form in pieces: {:?}",
                    fragment.text
                );
            }
            released.push_str(&preview_text(&written.previews, "huge-form"));
        }
        assert!(!released.contains("QQQQ"), "released: {released:?}");
        assert_eq!(
            released.matches(THOUGHT_PREVIEW_MARKER).count(),
            1,
            "released: {released:?}"
        );
        assert!(released.starts_with("head "), "released: {released:?}");
        assert!(released.ends_with(" tail"), "released: {released:?}");
    }

    // The point of the change: an item that has not sealed is already readable, fragment by
    // fragment, without waiting for any boundary event.
    #[test]
    fn open_thought_is_readable_incrementally_before_it_seals() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let item = "pi-text-message-live-1";
        let body = "first step\nsecond step\nthird step\n";
        let mut released = String::new();
        let mut fragments = 0usize;
        for piece in ["first step\n", "second step\n", "third step\n"] {
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId": item, "delta": piece}),
                Some(&redactor),
            );
            let fresh = preview_text(&written.previews, item);
            assert!(!fresh.is_empty(), "an open item must stream: {piece:?}");
            for fragment in &written.previews {
                assert_eq!(fragment.agent_run_id, run);
                assert_eq!(fragment.execution_epoch, epoch);
                assert_eq!(fragment.item_id, item);
                assert_eq!(fragment.block_event_type, THOUGHT_BLOCK_EVENT);
                assert_eq!(fragment.offset, released.len());
                assert!(!fragment.truncated);
                assert_eq!(fragment.method(), THOUGHT_PREVIEW_EVENT);
                let params = fragment.params();
                assert_eq!(params["masked"], true);
                assert_eq!(params["agentRunId"], run.as_str());
                assert_eq!(params["executionEpoch"], epoch);
                assert_eq!(params["itemId"], item);
                assert_eq!(params["blockEventType"], THOUGHT_BLOCK_EVENT);
                assert_eq!(params["offset"], released.len());
                assert_eq!(params["truncated"], false);
                assert!(params.get("payload").is_none());
                assert!(params.get("canonical").is_none());
                assert!(params.get("evidenceId").is_none());
            }
            released.push_str(&fresh);
            fragments += written.previews.len();
        }
        assert_eq!(fragments, 3, "one fragment per delta, none buffered");
        assert_eq!(released, body);
        assert!(rows(&database, &run).is_empty(), "still nothing durable");
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId": item}),
            Some(&redactor),
        );
        assert_eq!(sealed.invalidations.len(), 1);
        assert!(
            sealed.previews.is_empty(),
            "sealing never previews: the row is authoritative"
        );
        let payload = block_payloads(&database, &run).remove(0);
        assert_eq!(payload["text"], body);
    }

    // The live display budget is the same 16 KiB as the sealed body and is spent on
    // already-masked bytes: a multi-byte body is cut on a char boundary, never mid-char.
    #[test]
    fn thought_preview_display_budget_truncates_on_char_boundaries() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let item = "pi-text-budget-1";
        let chunk = "思".repeat(512);
        let mut released = String::new();
        let mut truncated = false;
        for _ in 0..16 {
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                "agent.thought.delta",
                json!({"itemId": item, "delta": chunk}),
                Some(&redactor),
            );
            for fragment in &written.previews {
                assert_eq!(fragment.offset, released.len());
                truncated |= fragment.truncated;
            }
            released.push_str(&preview_text(&written.previews, item));
        }
        assert!(truncated, "the display cap must be reported");
        assert!(released.len() <= THOUGHT_BLOCK_TEXT_LIMIT_BYTES);
        assert!(released.chars().all(|character| character == '思'));
        assert_eq!(released.len(), THOUGHT_BLOCK_TEXT_LIMIT_BYTES - 1);
        // A closed item never reopens: its prefix stays contiguous.
        let after = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId": item, "delta": "思"}),
            Some(&redactor),
        );
        assert!(after.previews.is_empty());
        let sealed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.completed",
            json!({"itemId": item}),
            Some(&redactor),
        );
        assert_eq!(sealed.invalidations.len(), 1);
        let stored = block_rows(&database, &run);
        assert_eq!(stored.len(), 1);
        assert!(stored[0].2, "the sealed body reports its truncation");
        let payload = block_payloads(&database, &run).remove(0);
        assert_eq!(
            payload["text"].as_str().unwrap().len(),
            THOUGHT_BLOCK_TEXT_LIMIT_BYTES - 1
        );
    }

    // The display cut must not land inside the replacement marker: half a `[redacted]` would
    // hide that a credential was replaced exactly at the boundary.
    #[test]
    fn thought_preview_never_cuts_inside_the_replacement_marker() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let filler = "x".repeat(THOUGHT_BLOCK_TEXT_LIMIT_BYTES - 7);
        let written = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId": "pi-text-marker-1", "delta": format!("{filler}{SECRET} tail")}),
            Some(&redactor),
        );
        let released = preview_text(&written.previews, "pi-text-marker-1");
        assert_eq!(released.len(), THOUGHT_BLOCK_TEXT_LIMIT_BYTES - 7);
        assert_eq!(released, filler);
        assert!(!released.contains("[red"));
        assert!(written.previews.last().is_some_and(|f| f.truncated));
    }

    // Display state is bound to one Run and one epoch: it is delivered exactly once, never
    // stolen by another Run, and never re-bound to a newer epoch of the same Run.
    #[test]
    fn thought_preview_is_bound_to_its_run_and_epoch() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let record = |database: &mut Database, item: &str, delta: &str| {
            ExecutionEvidenceService
                .record_runtime_event_with_ingress_redactor(
                    database,
                    &store,
                    &run,
                    epoch,
                    "agent.thought.delta",
                    &json!({"itemId": item, "delta": delta}),
                    None,
                    Some(&redactor),
                )
                .unwrap()
        };
        let recorded = record(&mut database, "pi-text-bound-1", "bound preview");
        assert!(recorded.evidence.is_none());
        let mut stolen = Vec::new();
        drain_thought_previews(&mut database, "another-run", epoch, &mut stolen);
        assert!(stolen.is_empty(), "another Run can not read this fragment");
        let mut stale = Vec::new();
        drain_thought_previews(&mut database, &run, epoch + 1, &mut stale);
        assert!(stale.is_empty());
        let mut late = Vec::new();
        drain_thought_previews(&mut database, &run, epoch, &mut late);
        assert!(
            late.is_empty(),
            "a stale-epoch fragment is dropped, never delivered later"
        );
        record(&mut database, "pi-text-bound-2", "second preview");
        let mut live = Vec::new();
        drain_thought_previews(&mut database, &run, epoch, &mut live);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].agent_run_id, run);
        assert_eq!(live[0].execution_epoch, epoch);
        assert_eq!(live[0].item_id, "pi-text-bound-2");
        assert_eq!(live[0].text, "second preview");
        assert_eq!(live[0].offset, 0);
        let mut again = Vec::new();
        drain_thought_previews(&mut database, &run, epoch, &mut again);
        assert!(again.is_empty(), "a fragment is delivered exactly once");
    }

    // Everything that must stay invisible stays invisible on the live channel too.
    #[test]
    fn child_missing_redactor_and_over_budget_thoughts_preview_nothing() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let child = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"child", "delta":"CHILD_SECRET_THOUGHT", "runtimeRootOutput": false}),
            Some(&redactor),
        );
        assert!(child.previews.is_empty(), "a child thought never previews");
        let unscrubbed = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"no-redactor", "delta": SECRET}),
            None,
        );
        assert!(
            unscrubbed.previews.is_empty(),
            "no redactor is fail closed, never a raw fragment"
        );
        let huge = "z".repeat(THOUGHT_BLOCK_MEMORY_LIMIT_BYTES + 1);
        let over = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"over-budget", "delta": huge}),
            Some(&redactor),
        );
        assert!(
            over.previews.is_empty(),
            "the delta that overflows the item previews nothing"
        );
        assert!(database.execution_text.thoughts.is_empty());
        assert!(rows(&database, &run).is_empty());
        // A present-but-empty form set is legitimate and still previews.
        let plain = write(
            &mut database,
            &store,
            &run,
            epoch,
            "agent.thought.delta",
            json!({"itemId":"empty-redactor", "delta":"plain thinking "}),
            Some(&CredentialRedactor::from_values(Vec::new())),
        );
        assert_eq!(
            preview_text(&plain.previews, "empty-redactor"),
            "plain thinking "
        );
    }

    // The ingress caller may hand a *raw* private delta straight to this module once it stops
    // pre-redacting per transport frame (a per-chunk mask guts a token that straddles two
    // frames and destroys the known-form match the whole-block redaction and the tail window
    // both depend on). That is only safe while every accumulating event type is intercepted
    // here, produces no Evidence at all, and leaves only already-masked display text.
    #[test]
    fn raw_private_deltas_never_become_a_row_and_only_preview_masked_text() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        for event in ["agent.thought.delta", "agent.reasoning.summary.delta"] {
            assert!(
                is_thought_delta(event),
                "{event} must be the accumulator's own exemption"
            );
            assert!(
                ExecutionEvidenceService::is_private_thought_event(event),
                "{event} must stay on the private intercept list"
            );
            let written = write(
                &mut database,
                &store,
                &run,
                epoch,
                event,
                json!({"itemId": format!("raw-{event}"), "delta": format!("raw {SECRET} end")}),
                Some(&redactor),
            );
            assert!(
                written.evidence.is_none(),
                "{event} produced public Evidence"
            );
            assert!(written.invalidations.is_empty());
            let released: String = written
                .previews
                .iter()
                .map(|fragment| fragment.text.as_str())
                .collect();
            assert_eq!(released, format!("raw {THOUGHT_PREVIEW_MARKER} end"));
            for fragment in &written.previews {
                assert!(!fragment.text.contains(SECRET));
            }
        }
        assert!(
            rows(&database, &run).is_empty(),
            "a private delta never leaves a raw row"
        );
        // Only the accumulating deltas may be handed over raw. The title and the block
        // boundaries feed public metadata (a `thinkingTitle`), so their text must keep
        // arriving already redacted per frame.
        for event in [
            "agent.thinking.title",
            "agent.thought.started",
            "agent.thought.completed",
            "agent.thought.block",
            "agent.reasoning.summary.block",
        ] {
            assert!(!is_thought_delta(event), "{event} must not be exempted");
            assert!(ExecutionEvidenceService::is_private_thought_event(event));
        }
    }

    /// Drives one private delta *without* draining, so a test can inspect the queue itself.
    fn write_undrained(
        database: &mut Database,
        store: &ManagedBlobStore,
        run: &str,
        epoch: i64,
        item: &str,
        delta: &str,
        redactor: &CredentialRedactor,
    ) {
        ExecutionEvidenceService
            .record_runtime_event_with_ingress_redactor(
                database,
                store,
                run,
                epoch,
                "agent.thought.delta",
                &json!({"itemId": item, "delta": delta}),
                None,
                Some(redactor),
            )
            .expect("private delta ingress");
    }

    // Settlement is the release boundary for live display state: a queue nobody drained after
    // its Run settled must not sit in the process forever, and a live Run must keep its bytes so
    // the ingress call that is about to hand them over never loses them.
    #[test]
    fn settlement_releases_queued_previews_of_settled_runs_only() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        write_undrained(
            &mut database,
            &store,
            &run,
            epoch,
            "pi-text-life-1",
            "live thinking",
            &redactor,
        );
        assert_eq!(database.execution_text.thought_previews.len(), 1);
        // What a consumer that never drained a Run which has already settled would leave behind.
        database
            .execution_text
            .thought_previews
            .push(ThoughtPreviewFragment {
                agent_run_id: "settled-run".to_string(),
                execution_epoch: 7,
                item_id: "ghost".to_string(),
                block_event_type: THOUGHT_BLOCK_EVENT,
                text: "already masked".to_string(),
                offset: 0,
                truncated: false,
            });
        database.execution_text.thought_preview_bytes += "already masked".len();
        request_settlement(&mut database);
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.thought_invalidations.is_empty());
        assert!(maintenance.finalized.is_empty());
        let mut live = Vec::new();
        drain_thought_previews(&mut database, &run, epoch, &mut live);
        assert_eq!(live.len(), 1, "a live Run keeps its queued preview");
        assert!(live[0].text.starts_with("live think"));
        assert_eq!(database.execution_text.thought_preview_bytes, 0);
        let mut ghost = Vec::new();
        drain_thought_previews(&mut database, "settled-run", 7, &mut ghost);
        assert!(
            ghost.is_empty(),
            "a settled Run's queue is released, never delivered late"
        );
    }

    // A process that only ever queued display state still has to release it: the wake guard
    // counts queued previews and the empty settlement path runs the same release.
    #[test]
    fn settlement_releases_previews_when_nothing_else_is_pending() {
        let (mut database, _, _, _, _) = admitted_run();
        database
            .execution_text
            .thought_previews
            .push(ThoughtPreviewFragment {
                agent_run_id: "gone-run".to_string(),
                execution_epoch: 3,
                item_id: "ghost".to_string(),
                block_event_type: THOUGHT_BLOCK_EVENT,
                text: "masked".to_string(),
                offset: 0,
                truncated: false,
            });
        database.execution_text.thought_preview_bytes = "masked".len();
        request_settlement(&mut database);
        assert!(
            retry_deadline(&database).is_some(),
            "queued previews must wake settlement"
        );
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.finalized.is_empty());
        assert!(
            database.execution_text.thought_previews.is_empty(),
            "nothing else is pending, so settlement is the only release"
        );
        assert_eq!(database.execution_text.thought_preview_bytes, 0);
    }

    // A failed liveness lookup must leave the queue and its byte count exactly as they were:
    // mutating first would drop fragments the counter still accounts for and make the caller's
    // retry premise false.
    #[test]
    fn preview_release_failure_keeps_the_queue_and_its_byte_count() {
        let (mut database, _, _, _, _) = admitted_run();
        database
            .execution_text
            .thought_previews
            .push(ThoughtPreviewFragment {
                agent_run_id: "kept-run".to_string(),
                execution_epoch: 2,
                item_id: "kept-item".to_string(),
                block_event_type: THOUGHT_BLOCK_EVENT,
                text: "kept".to_string(),
                offset: 0,
                truncated: false,
            });
        database.execution_text.thought_preview_bytes = "kept".len();
        // The liveness lookup reads `agent_run`; denying that read fails the query without
        // touching the queue and without any global fault switch.
        database
            .connection()
            .authorizer(Some(
                |context: rusqlite::hooks::AuthContext<'_>| match context.action {
                    rusqlite::hooks::AuthAction::Read {
                        table_name: "agent_run",
                        ..
                    } => rusqlite::hooks::Authorization::Deny,
                    _ => rusqlite::hooks::Authorization::Allow,
                },
            ))
            .unwrap();
        let mut buffer = std::mem::take(&mut database.execution_text);
        let released = clear_settled_thought_previews(&database, &mut buffer);
        database.execution_text = buffer;
        assert!(released.is_err(), "the lookup must report its failure");
        assert_eq!(database.execution_text.thought_previews.len(), 1);
        assert_eq!(database.execution_text.thought_previews[0].text, "kept");
        assert_eq!(database.execution_text.thought_preview_bytes, "kept".len());
    }

    // When the bounded queue refuses a fragment the item is closed on the spot, so the last
    // fragment of that item already queued has to say so; an item with nothing queued stays
    // silent (fail closed) instead of inventing a shell fragment.
    #[test]
    fn queue_refusal_marks_the_last_queued_fragment_of_that_item_truncated() {
        let (mut database, directory, _, run, epoch) = admitted_run();
        let store = ManagedBlobStore::new(&directory);
        let redactor = redactor();
        let first_payload = format!("first {} ", "ok ".repeat(24));
        let second_payload = format!("second {} ", "ok ".repeat(24));
        write_undrained(
            &mut database,
            &store,
            &run,
            epoch,
            "pi-text-cap-1",
            &first_payload,
            &redactor,
        );
        while database.execution_text.thought_previews.len() < MAX_PENDING_THOUGHT_PREVIEWS {
            database
                .execution_text
                .thought_previews
                .push(ThoughtPreviewFragment {
                    agent_run_id: "other-run".to_string(),
                    execution_epoch: 1,
                    item_id: "other-item".to_string(),
                    block_event_type: THOUGHT_BLOCK_EVENT,
                    text: "x".to_string(),
                    offset: 0,
                    truncated: false,
                });
            database.execution_text.thought_preview_bytes += 1;
        }
        write_undrained(
            &mut database,
            &store,
            &run,
            epoch,
            "pi-text-cap-1",
            &second_payload,
            &redactor,
        );
        let mut queued = database
            .execution_text
            .thought_previews
            .iter()
            .filter(|fragment| fragment.agent_run_id == run && fragment.item_id == "pi-text-cap-1")
            .map(|fragment| (fragment.text.clone(), fragment.truncated));
        let first = queued.next().expect("the first fragment stays queued");
        assert!(
            queued.next().is_none(),
            "the refused fragment is never queued"
        );
        assert!(first.0.starts_with("first "));
        assert!(first.1, "the last queued fragment reports the stop");
        // An item whose fragment was never queued has nothing to mark: it stays silent.
        write_undrained(
            &mut database,
            &store,
            &run,
            epoch,
            "pi-text-cap-2",
            "third",
            &redactor,
        );
        assert!(
            !database
                .execution_text
                .thought_previews
                .iter()
                .any(|fragment| fragment.item_id == "pi-text-cap-2"),
            "no shell fragment for an item that never reached the queue"
        );
        let closed = database
            .execution_text
            .thoughts
            .get(&key(&run, epoch, "thought", Some("pi-text-cap-1")))
            .is_some_and(|block| block.preview_closed);
        assert!(closed, "a refused item stops previewing");
    }
}

#[cfg(test)]
mod secret_masker_tests {
    use super::*;

    fn stream(redactor: &CredentialRedactor, chunks: &[&str], window: Option<usize>) -> String {
        let mut masker = match window {
            Some(window) => StreamSecretMasker::with_tail_window(redactor.clone(), window),
            None => StreamSecretMasker::new(redactor.clone()),
        };
        let mut output = String::new();
        for chunk in chunks {
            output.push_str(&masker.push(chunk));
        }
        output.push_str(&masker.finish());
        output
    }

    #[test]
    fn streamed_known_forms_match_one_shot_masking_at_every_two_and_three_way_split() {
        use base64::Engine as _;
        let value = "sk_live_a+b/c=d?e&f";
        let redactor = CredentialRedactor::from_values(vec![value.to_string()]);
        let encoded: String = url::form_urlencoded::byte_serialize(value.as_bytes()).collect();
        let forms = [
            value.to_string(),
            encoded,
            base64::engine::general_purpose::STANDARD.encode(value),
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value),
        ];
        for form in forms {
            let text = format!("前 {form} 后");
            let expected = redactor.mask(&text);
            assert_eq!(expected, "前 [REDACTED] 后");
            for split in 1..text.len() {
                if !text.is_char_boundary(split) {
                    continue;
                }
                assert_eq!(
                    stream(&redactor, &[&text[..split], &text[split..]], None),
                    expected,
                    "split {split}"
                );
            }
            for first in (1..text.len()).step_by(5) {
                if !text.is_char_boundary(first) {
                    continue;
                }
                for second in ((first + 1)..text.len()).step_by(7) {
                    if !text.is_char_boundary(second) {
                        continue;
                    }
                    assert_eq!(
                        stream(
                            &redactor,
                            &[&text[..first], &text[first..second], &text[second..]],
                            None
                        ),
                        expected
                    );
                }
            }
        }
    }

    #[test]
    fn streamed_generic_tokens_and_header_values_never_release_a_fragment() {
        let redactor = CredentialRedactor::from_values(Vec::new());
        let installation = "ghs_1234567_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.abcdefghij";
        let text = format!("token {installation} ok");
        assert_eq!(redactor.mask(&text), "token [REDACTED] ok");
        for split in [1, 3, 7, 13, text.len() - 2] {
            assert_eq!(
                stream(&redactor, &[&text[..split], &text[split..]], None),
                "token [REDACTED] ok",
                "split {split}"
            );
        }
        assert_eq!(
            stream(
                &redactor,
                &["Authorization: Bear", "er abcdefg", "hijklmnop", " tail"],
                None
            ),
            "Authorization: Bearer [REDACTED] tail"
        );
    }

    #[test]
    fn char_by_char_token_past_the_window_starts_with_the_prefix_in_view() {
        let redactor = CredentialRedactor::from_values(Vec::new());
        let mut masker = StreamSecretMasker::with_tail_window(redactor, 64);
        let mut output = String::new();
        for character in ["s", "k", "-"]
            .into_iter()
            .chain(std::iter::repeat_n("A", 80))
        {
            output.push_str(&masker.push(character));
        }
        output.push_str(&masker.finish());
        assert_eq!(output, "[REDACTED]");
        assert!(!output.contains("AAA"));
    }

    #[test]
    fn generic_token_beyond_the_tail_window_never_releases_its_suffix() {
        let redactor = CredentialRedactor::from_values(Vec::new());
        for window in [64, 4096] {
            let mut masker = StreamSecretMasker::with_tail_window(redactor.clone(), window);
            assert!(masker.tail_window >= 64);
            let mut output = String::new();
            output.push_str(&masker.push("前 sk-"));
            let chunk = "A".repeat(100);
            for _ in 0..100 {
                output.push_str(&masker.push(&chunk));
            }
            output.push_str(&masker.push(" 后"));
            output.push_str(&masker.finish());
            assert_eq!(output, "前 [REDACTED] 后", "window {window}");
            assert!(!output.contains("AAA"));
            assert_eq!(masker.finish(), "");
        }
    }

    #[test]
    fn streamed_known_prefix_is_held_and_finish_flushes_utf8_diagnostics() {
        let redactor = CredentialRedactor::from_values(vec!["sk_live_streamsecret_42".into()]);
        let mut masker = StreamSecretMasker::new(redactor);
        let mut output = String::new();
        output.push_str(&masker.push("before sk_live_stream"));
        assert!(!output.contains("sk_live"));
        output.push_str(&masker.push("secret_42 after"));
        output.push_str(&masker.finish());
        assert_eq!(output, "before [REDACTED] after");

        let plain = CredentialRedactor::from_values(Vec::new());
        let text = "中文 GET https://api.example.com/v1 401 invalid_request_error at /Users/echo/src/main.rs:42:13 结束";
        let split = text.char_indices().nth(6).map(|(index, _)| index).unwrap();
        assert_eq!(
            stream(&plain, &[&text[..split], &text[split..]], None),
            text
        );
    }
}

#[cfg(all(test, feature = "slow-tests"))]
mod slow_tests {
    use super::*;
    use crate::{
        collaboration::{
            CollaborationService, ProjectBindingKind, TestThreadConversationCommand,
            TestThreadMessageAddress,
        },
        command::{ActorRef, CommandEnvelope},
        execution_evidence::ExecutionEvidenceService,
        read_model::ReadModelService,
        runtime::ExecutionRuntimeService,
    };

    // This owns the cross-module ingress/read/shutdown boundary; the raw Evidence test
    // cannot prove that a transient stream survives navigation and cancel-all together.
    #[test]
    fn text_blocks_preserve_interleaving_live_reads_and_shutdown_without_fragment_writes() {
        let mut database = crate::test_support::seeded_runtime_database_fast_owned();
        let root = database.directory().to_path_buf();
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let created = CollaborationService::default()
            .create_test_camp_conversation(
                &mut database,
                &CommandEnvelope {
                    command_id: "block-fixture".into(),
                    actor: ActorRef::User {
                        user_id: "local_user".into(),
                    },
                    camp_id: None,
                    expected_versions: vec![],
                    execution_epoch: None,
                    payload: TestThreadConversationCommand {
                        project_binding_kind: ProjectBindingKind::Directory,
                        project_path: workspace.to_string_lossy().into(),
                        body: "检查流式正文".into(),
                        address: TestThreadMessageAddress::Explicit {
                            agent_ids: vec!["agent_1".into()],
                        },
                        purpose: "text block verification".into(),
                    },
                },
            )
            .unwrap();
        let camp = created.result.payload["threadId"].as_str().unwrap();
        let run = created.result.payload["agentRunIds"][0].as_str().unwrap();
        database
            .connection()
            .execute(
                "UPDATE agent_run SET status='running',execution_epoch=1 WHERE id=?1",
                [run],
            )
            .unwrap();
        let store = ManagedBlobStore::new(&root);
        let write = |db: &mut Database, event: &str, payload: Value| {
            ExecutionEvidenceService
                .record_runtime_event(db, &store, run, 1, event, &payload)
                .unwrap()
        };
        let delta = "正文🙂".repeat(16);
        let first = write(
            &mut database,
            "agent.text.delta",
            json!({"itemId":"A","delta":delta}),
        )
        .unwrap();
        let baseline = database.connection().total_changes();
        let first_page =
            crate::execution_window::read_block_page(&mut database, camp, run, None, None, 24)
                .unwrap();
        assert_eq!(first_page.blocks[0].evidence[0].payload["text"], delta);
        let first_cursor = first_page.through_change_sequence;
        // Cardinality is the property: 1,000 fragments of one native message must produce zero further SQLite writes.
        for _ in 1..1000 {
            write(
                &mut database,
                "agent.text.delta",
                json!({"itemId":"A","delta":delta}),
            );
        }
        assert_eq!(database.connection().total_changes(), baseline);
        assert!(
            database
                .execution_text
                .blocks
                .values()
                .next()
                .unwrap()
                .body
                .spool
                .is_some()
        );
        let open = ReadModelService
            .camp_open_projection(&mut database, camp)
            .unwrap();
        assert!(open.execution_evidence.is_empty());
        let live = crate::execution_window::read_page(&mut database, camp, run, None, 24).unwrap();
        assert_eq!(live.evidence[0].payload["text"], delta.repeat(1000));
        let block_view = crate::execution_window::read_block_changes(
            &mut database,
            camp,
            run,
            first_cursor,
            &[first_page.blocks[0].evidence[0].id.clone()],
            24,
        )
        .unwrap();
        assert!(
            block_view.blocks.is_empty(),
            "in-memory deltas must not invent durable changes"
        );
        assert_eq!(block_view.next_after_change_sequence, first_cursor);
        assert_eq!(
            block_view.refreshed_blocks[0].evidence[0].payload["text"],
            delta.repeat(1000)
        );
        write(
            &mut database,
            "activity.started",
            json!({"item":{"type":"commandExecution","id":"tool-1","command":"pwd"}}),
        );
        let before_completion_change: i64 = database
            .connection()
            .query_row(
                "SELECT execution_evidence_change_sequence FROM agent_run WHERE id=?1",
                [run],
                |row| row.get(0),
            )
            .unwrap();
        let complete=write(&mut database,"activity.completed",json!({"item":{"type":"agentMessage","id":"A","text":format!("{}终态",delta.repeat(1000))}})).unwrap();
        // Text completion mutates the same display row and advances the independent change cursor.
        let delta_view = crate::execution_window::read_changes(
            &mut database,
            camp,
            run,
            before_completion_change,
            &[],
            24,
        )
        .unwrap();
        assert_eq!(delta_view.evidence.len(), 1);
        assert!(delta_view.refreshed_evidence.is_empty());
        assert_eq!(delta_view.evidence[0].phase, "completed");
        assert_eq!(
            delta_view.evidence[0].content_blob_id,
            complete.content_blob_id
        );
        assert_eq!(first.sequence, complete.sequence);
        assert!(complete.content_blob_id.is_some());
        let full = ExecutionEvidenceService
            .read_full_payload(&database, &store, camp, &complete.id)
            .unwrap();
        assert_eq!(full["text"], format!("{}终态", delta.repeat(1000)));
        assert!(
            write(
                &mut database,
                "activity.completed",
                json!({"item":{"type":"agentMessage","id":"A","text":full["text"]}})
            )
            .is_none()
        );
        let user_message_baseline = database.connection().total_changes();
        assert!(
            write(
                &mut database,
                "activity.started",
                json!({"item":{"type":"userMessage","id":"user-message-1"}})
            )
            .is_none()
        );
        assert!(
            write(
                &mut database,
                "activity.completed",
                json!({"item":{"type":"userMessage","id":"user-message-1"}})
            )
            .is_none()
        );
        assert_eq!(database.connection().total_changes(), user_message_baseline);
        write(&mut database, "agent.text.delta", json!({"delta":"正文B"}));
        write(
            &mut database,
            "agent.thought.delta",
            json!({"delta":"保留的说明"}),
        );
        write(
            &mut database,
            "runtime.action",
            json!({"toolCallId":"tool-2","title":"Read","status":"completed"}),
        );
        let tail = write(
            &mut database,
            "agent.text.delta",
            json!({"delta":"正文C尚未完成"}),
        )
        .unwrap();
        let runtime = ExecutionRuntimeService::default();
        runtime
            .record_controlled_shutdown_cycle(&mut database, "block-shutdown", 3)
            .unwrap();
        runtime
            .settle_controlled_shutdown_runs(&mut database, "block-shutdown", true, (0, 0))
            .unwrap();
        database
            .execution_text
            .retry
            .as_mut()
            .unwrap()
            .retry_not_before = Instant::now() + Duration::from_secs(60);
        // The final shutdown attempt bypasses retry backoff, but an exhausted
        // budget must retain the buffer without starting another persistence.
        let expired = settle_before_shutdown(&mut database, Instant::now());
        assert!(expired.error.is_some());
        assert!(expired.finalized.is_empty());
        assert!(!database.execution_text.blocks.is_empty());
        let maintenance =
            settle_before_shutdown(&mut database, Instant::now() + Duration::from_secs(1));
        assert!(maintenance.error.is_none());
        assert!(database.execution_text.blocks.is_empty());
        let tail_id = tail.payload["blockId"].as_str().unwrap();
        let interrupted = ExecutionEvidenceService
            .read_full_payload(&database, &store, camp, tail_id)
            .unwrap();
        assert_eq!(interrupted["text"], "正文C尚未完成");
        assert_eq!(interrupted["status"], "interrupted");
        assert!(
            write(
                &mut database,
                "agent.text.delta",
                json!({"delta":"迟到内容"})
            )
            .is_none()
        );
        let page = ReadModelService
            .agent_run_execution_evidence_page(&mut database, camp, run, 0, 100)
            .unwrap();
        let types = page
            .evidence
            .iter()
            .map(|e| e.event_type.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            types,
            vec![
                "agent.text.block",
                "activity.started",
                "agent.text.block",
                "runtime.action",
                "agent.text.block"
            ]
        );
        assert_eq!(page.evidence.last().unwrap().phase, "failed");
        assert_eq!(
            page.evidence
                .iter()
                .filter(|e| e.event_type == "agent.text.block")
                .count(),
            3
        );
        // Reopen a terminal history without the in-memory owner, including its interrupted tail.
        let mut reopened = Database::open_read_only_measurement(database.path()).unwrap();
        let history = ReadModelService
            .agent_run_execution_evidence_page(&mut reopened, camp, run, 0, 100)
            .unwrap();
        assert_eq!(history.evidence.len(), page.evidence.len());
        assert_eq!(history.evidence.last().unwrap().payload, interrupted);
        assert_eq!(
            ExecutionEvidenceService
                .read_full_payload(&reopened, &store, camp, &complete.id)
                .unwrap(),
            full
        );

        // A new epoch must not alias an already finalized native item with the same ID.
        database.connection().execute("UPDATE agent_run SET status='running',execution_epoch=2,cancel_requested_at=NULL,cancel_reason_code=NULL,ended_at=NULL,terminal_resolution_source=NULL,terminal_reason_code=NULL WHERE id=?1", [run]).unwrap();
        ExecutionEvidenceService
            .record_runtime_event(
                &mut database,
                &store,
                run,
                2,
                "agent.reasoning.summary.delta",
                &json!({"itemId":"A","delta":"received summary"}),
            )
            .unwrap();
        let summary = ExecutionEvidenceService.record_runtime_event(&mut database, &store, run, 2, "activity.completed", &json!({"item":{"type":"reasoning","id":"A","summary":["full summary","second part"]}})).unwrap();
        assert!(summary.is_none());
        for event in [
            "agent.thought.started",
            "agent.thought.completed",
            "agent.thinking.title",
        ] {
            assert!(ExecutionEvidenceService.record_runtime_event(&mut database, &store, run, 2, event,
                &json!({"itemId":"A","title":"PUBLIC_EPHEMERAL_TITLE","signature":"PRIVATE_SIGNATURE"})).unwrap().is_none());
        }
        // Private reasoning has exactly one durable shape: the sealed, redacted block.
        // A transport delta never becomes a row, and a *missing* credential redactor drops
        // the whole item (fail closed) instead of storing it unredacted.
        let private_transport_rows: i64 = database.connection().query_row(
            "SELECT COUNT(*) FROM agent_run_execution_evidence WHERE agent_run_id=?1 AND execution_epoch=2 AND event_type IN ('agent.thought.delta','agent.thought.started','agent.thought.completed','agent.thinking.title','agent.reasoning.summary.delta')",
            [run],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(
            private_transport_rows, 0,
            "private transport frames must never become durable rows"
        );
        let private_rows: i64 = database.connection().query_row(
            "SELECT COUNT(*) FROM agent_run_execution_evidence WHERE agent_run_id=?1 AND execution_epoch=2",
            [run],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(
            private_rows, 0,
            "an unredacted private item has no row at all"
        );
        // ACP transports messageId rather than itemId. Preserve even concurrent
        // named messages without a native completion packet until Run settlement.
        let mut acp_ids = Vec::new();
        for (id, text) in [("acp-A", "A1"), ("acp-B", "B1"), ("acp-A", "A2")] {
            let event = ExecutionEvidenceService
                .record_runtime_event(
                    &mut database,
                    &store,
                    run,
                    2,
                    "agent.text.delta",
                    &json!({"itemId":null,"messageId":id,"delta":text}),
                )
                .unwrap()
                .unwrap();
            acp_ids.push(event.payload["blockId"].as_str().unwrap().to_owned());
        }
        assert_eq!(acp_ids[0], acp_ids[2]);
        assert_ne!(acp_ids[0], acp_ids[1]);
        assert_eq!(
            live_payload(&database, &acp_ids[0]).unwrap().unwrap()["text"],
            "A1A2"
        );
        assert_eq!(
            live_payload(&database, &acp_ids[1]).unwrap().unwrap()["text"],
            "B1"
        );
        let failed_text = "failed run partial".repeat(2_000);
        let failed_tail = ExecutionEvidenceService
            .record_runtime_event(
                &mut database,
                &store,
                run,
                2,
                "agent.text.delta",
                &json!({"itemId":"A","delta":failed_text.clone()}),
            )
            .unwrap()
            .unwrap();
        let failed_tail_id = failed_tail.payload["blockId"].as_str().unwrap().to_string();
        let version = database
            .connection()
            .query_row("SELECT version FROM agent_run WHERE id=?1", [run], |r| {
                r.get(0)
            })
            .unwrap();
        let command = CommandEnvelope {
            command_id: "block-failure".into(),
            actor: ActorRef::System {
                component_id: "runtime-adapter:test".into(),
            },
            camp_id: Some(camp.into()),
            expected_versions: vec![],
            execution_epoch: None,
            payload: crate::runtime::FailAgentRunCommand {
                agent_run_id: run.into(),
                expected_version: version,
                execution_epoch: 2,
                error_code: "test_failure".into(),
                error_detail: None,
                failure: None,
                manual_retry_allowed: false,
                ending_git_observation: None,
            },
        };
        let terminal_count_before: i64 = database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM event_log WHERE entity_id=?1 AND event_type='agent_run.failed'",
                [run],
                |row| row.get(0),
            )
            .unwrap();
        let take_hint = |notify: &tokio::sync::Notify| {
            std::future::Future::poll(
                std::pin::pin!(notify.notified()).as_mut(),
                &mut std::task::Context::from_waker(std::task::Waker::noop()),
            )
            .is_ready()
        };
        let hints = database.execution_wake.clone();
        for notify in [
            &hints.runs,
            &hints.automation,
            &hints.cancellation,
            &hints.text,
        ] {
            while take_hint(notify) {}
        }
        assert!(retry_deadline(&database).is_none());
        database.execution_text.fail_next_settled_finishes = 1;
        let applied = runtime.fail_agent_run(&mut database, &command).unwrap();
        assert_eq!(applied.result.code, "agent_run.failed");
        assert!(!applied.replayed);
        assert_eq!(
            database.execution_text.fail_next_settled_finishes, 1,
            "business commit must not attempt optional text I/O"
        );
        for notify in [
            &hints.runs,
            &hints.automation,
            &hints.cancellation,
            &hints.text,
        ] {
            assert!(
                take_hint(notify),
                "a committed terminal must wake owners even when finalization fails"
            );
        }
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.attempted);
        assert!(
            format!("{:#}", maintenance.error.unwrap())
                .contains("injected Execution text finalization failure")
        );
        assert!(retry_deadline(&database).is_some());
        let status: String = database
            .connection()
            .query_row("SELECT status FROM agent_run WHERE id=?1", [run], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(status, "failed");
        let receipt_count: i64 = database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM event_log WHERE command_id=?1 AND event_type='command.result'",
                [&command.command_id],
                |row| row.get(0),
            )
            .unwrap();
        let terminal_count: i64 = database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM event_log WHERE entity_id=?1 AND event_type='agent_run.failed'",
                [run],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(receipt_count, 1);
        assert_eq!(terminal_count, terminal_count_before + 1);
        assert!(!database.execution_text.blocks.is_empty());
        database
            .execution_text
            .retry
            .as_mut()
            .unwrap()
            .retry_not_before = Instant::now() + Duration::from_secs(60);
        let changes_after_commit = database.connection().total_changes();
        database
            .connection()
            .authorizer(Some(
                |context: rusqlite::hooks::AuthContext<'_>| match context.action {
                    rusqlite::hooks::AuthAction::Read {
                        table_name: "agent_run",
                        ..
                    } => rusqlite::hooks::Authorization::Deny,
                    _ => rusqlite::hooks::Authorization::Allow,
                },
            ))
            .unwrap();
        let immediate_replay = runtime.fail_agent_run(&mut database, &command).unwrap();
        assert!(immediate_replay.replayed);
        assert_eq!(immediate_replay.result.code, "agent_run.failed");
        let early = maintain_settled(&mut database);
        database
            .connection()
            .authorizer(
                None::<fn(rusqlite::hooks::AuthContext<'_>) -> rusqlite::hooks::Authorization>,
            )
            .unwrap();
        assert!(!early.attempted);
        assert!(early.finalized.is_empty() && early.error.is_none());
        assert_eq!(database.connection().total_changes(), changes_after_commit);
        assert!(!database.execution_text.blocks.is_empty());

        database
            .execution_text
            .retry
            .as_mut()
            .unwrap()
            .retry_not_before = Instant::now();
        let maintenance = maintain_settled(&mut database);
        assert!(maintenance.attempted);
        assert!(maintenance.error.is_none());
        assert_eq!(maintenance.finalized.len(), 3);
        assert!(database.execution_text.blocks.is_empty());
        assert!(retry_deadline(&database).is_none());
        assert!(
            maintenance
                .finalized
                .iter()
                .all(|item| item.phase == "failed")
        );

        assert_eq!(
            maintenance
                .finalized
                .iter()
                .find(|item| item.id == failed_tail_id)
                .unwrap()
                .payload["text"],
            failed_text
        );
        let payload = ExecutionEvidenceService
            .read_full_payload(&database, &store, camp, &failed_tail_id)
            .unwrap();
        assert_eq!(payload["text"], failed_text);
        assert_eq!(payload["status"], "interrupted");
        for (id, expected) in [(&acp_ids[0], "A1A2"), (&acp_ids[1], "B1")] {
            let payload = ExecutionEvidenceService
                .read_full_payload(&database, &store, camp, id)
                .unwrap();
            assert_eq!(payload["text"], expected);
            assert_eq!(payload["status"], "interrupted");
        }
        let writes = database.connection().total_changes();
        let replay = runtime.fail_agent_run(&mut database, &command).unwrap();
        assert!(replay.replayed);
        assert_eq!(replay.result.code, "agent_run.failed");
        assert_eq!(database.connection().total_changes(), writes);
    }
}
