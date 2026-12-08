//! Live, read-only public execution and queue projection. No scheduling happens here.

use std::collections::{BTreeMap, HashMap};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Transaction, functions::FunctionFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    camp_history::{public_read_target, visible_message_bodies},
    camp_id::ThreadId,
    db::Database,
    runtime_failure::RuntimeFailureView,
    team_tool::{AuthenticatedTeamToolRun, TeamToolInvocationError},
};

pub const THREAD_RUNS_TOOL_NAME: &str = "thread.runs";
pub const THREAD_RUNS_CONTRACT_VERSION: u32 = 2;
const STATUSES: [&str; 6] = [
    "queued",
    "running",
    "waiting",
    "succeeded",
    "failed",
    "cancelled",
];

/// Public summary cap, in Unicode code points: the same unit the output
/// schema's `maxLength` counts.
pub const WAIT_REASON_SUMMARY_MAX_CHARS: usize = 120;

/// The only causes this projection publishes. Every other existing Wait Reason
/// stays null so a reader never receives a guessed cause.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReasonKind {
    UserApproval,
    Gateway,
    RemoteNode,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReasonRecovery {
    Approve,
    Inspect,
    Retry,
}

/// Closed `{kind, summary, recovery?}` projection, built only from facts that
/// already exist in stored columns and live Node sessions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitReason {
    pub kind: WaitReasonKind,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<WaitReasonRecovery>,
}

impl WaitReason {
    fn new(kind: WaitReasonKind, summary: &str, recovery: Option<WaitReasonRecovery>) -> Self {
        Self {
            kind,
            summary: clipped_summary(summary, kind),
            recovery,
        }
    }
}

impl WaitReasonKind {
    /// Only reachable when every recorded fact is empty text, so the published
    /// sentence still satisfies the schema without inventing a cause.
    fn fallback_summary(self) -> &'static str {
        match self {
            Self::UserApproval => "等待你批准待确认的动作。",
            Self::Gateway => "运行时投递未确认。",
            Self::RemoteNode => "远程节点离线。",
            Self::Error => "执行失败。",
        }
    }
}

fn wait_reason_schema() -> Value {
    json!({
        "oneOf": [
            {"type": "null"},
            {"type": "object", "additionalProperties": false,
             "required": ["kind", "summary"],
             "properties": {
                "kind": {"type": "string", "enum": ["user_approval", "gateway", "remote_node", "error"]},
                "summary": {"type": "string", "minLength": 1, "maxLength": WAIT_REASON_SUMMARY_MAX_CHARS},
                "recovery": {"type": "string", "enum": ["approve", "inspect", "retry"]}
             }}
        ]
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadRunsInput {
    pub thread_id: Option<String>,
    pub agent_id: Option<String>,
    pub active: Option<bool>,
    pub status: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    thread_id: String,
    agent_id: Option<String>,
    active: bool,
    status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SortKey {
    created_at: DateTime<Utc>,
    // Internal only. Queues use (Thread, Agent); the Thread is bound by Filter.
    identity: (u8, String),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    version: u8,
    filter: Filter,
    last: SortKey,
}

struct Candidate {
    key: SortKey,
    run_id: Option<String>,
    agent_id: String,
    status: String,
    batch: bool,
    count: Option<i64>,
    first_message: Option<String>,
    started_at: Option<String>,
    ended_at: Option<String>,
    cancel_requested_at: Option<String>,
}

fn invalid(message: &str) -> anyhow::Error {
    TeamToolInvocationError {
        code: "builtin_tool.invalid_input".into(),
        message: message.into(),
    }
    .into()
}

fn unavailable() -> anyhow::Error {
    TeamToolInvocationError {
        code: "thread.runs_unavailable".into(),
        message: "Thread executions are unavailable.".into(),
    }
    .into()
}

fn trimmed(value: Option<&str>) -> Result<Option<String>> {
    value
        .map(|value| {
            let value = value.trim();
            if value.is_empty() {
                return Err(invalid("Identifiers and cursors must not be empty."));
            }
            Ok(value.to_owned())
        })
        .transpose()
}

impl ThreadRunsInput {
    pub fn validate(&self) -> Result<()> {
        if self.active.is_some() && self.status.is_some() {
            return Err(invalid("active and status cannot be supplied together."));
        }
        if self
            .status
            .as_deref()
            .is_some_and(|status| !STATUSES.contains(&status))
        {
            return Err(invalid("Unknown execution status."));
        }
        if !(1..=100).contains(&self.limit.unwrap_or(20)) {
            return Err(invalid("limit must be between 1 and 100."));
        }
        if let Some(id) = trimmed(self.thread_id.as_deref())? {
            ThreadId::parse(&id).map_err(|_| invalid("threadId must be a LOOM Thread ID."))?;
        }
        trimmed(self.agent_id.as_deref())?;
        trimmed(self.cursor.as_deref())?;
        Ok(())
    }
}

pub fn input_schema() -> Value {
    json!({
        "type": "object", "additionalProperties": false,
        "properties": {
            "threadId": {"type": "string", "minLength": 1},
            "agentId": {"type": "string", "minLength": 1},
            "active": {"type": "boolean"},
            "status": {"type": "string", "enum": STATUSES},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            "cursor": {"type": "string", "minLength": 1}
        }
    })
}

pub fn output_schema() -> Value {
    let timestamp = json!({"type": ["string", "null"], "format": "date-time"});
    let mut item = json!({
        "type": "object", "additionalProperties": false,
        "required": ["agentRunId", "agentId", "status", "messageCount", "messagePreview", "waitReason", "cancelRequestedAt", "createdAt", "startedAt", "endedAt"],
        "properties": {
            "agentRunId": {"type": "string", "minLength": 1},
            "agentId": {"type": "string", "minLength": 1},
            "status": {"type": "string", "enum": STATUSES},
            "messageCount": {"type": ["integer", "null"], "minimum": 0},
            "messagePreview": {"oneOf": [
                {"type": "null"},
                {"type": "object", "additionalProperties": false,
                 "required": ["messageId", "text", "truncated"],
                 "properties": {"messageId": {"type": "string"}, "text": {"type": "string", "maxLength": 201}, "truncated": {"type": "boolean"}}}
            ]},
            "waitReason": wait_reason_schema(),
            "cancelRequestedAt": timestamp,
            "createdAt": {"type": "string", "format": "date-time"},
            "startedAt": timestamp,
            "endedAt": timestamp
        }
    });
    let actual = item.clone();
    item["properties"]["agentRunId"] = json!({"type": "null"});
    item["properties"]["status"] = json!({"const": "queued"});
    item["properties"]["messageCount"] = json!({"type": "integer", "minimum": 1});
    for field in ["startedAt", "endedAt", "cancelRequestedAt"] {
        item["properties"][field] = json!({"type": "null"});
    }
    json!({
        "type": "object", "additionalProperties": false,
        "required": ["threadId", "observedAt", "items", "hasMore", "nextCursor"],
        "properties": {
            "threadId": {"type": "string"},
            "observedAt": {"type": "string", "format": "date-time"},
            "items": {"type": "array", "maxItems": 100, "items": {"oneOf": [actual, item]}},
            "hasMore": {"type": "boolean"},
            "nextCursor": {"type": ["string", "null"]}
        }
    })
}

pub fn read(
    database: &mut Database,
    run: &AuthenticatedTeamToolRun,
    input: &ThreadRunsInput,
) -> Result<Value> {
    input.validate()?;
    let transaction = database.connection_mut().transaction()?;
    let result = read_transaction(&transaction, run, input)?;
    transaction.commit()?;
    Ok(result)
}

fn read_transaction(
    transaction: &Transaction<'_>,
    run: &AuthenticatedTeamToolRun,
    input: &ThreadRunsInput,
) -> Result<Value> {
    input.validate()?;
    let requested = trimmed(input.thread_id.as_deref())?;
    let target = public_read_target(transaction, run, requested.as_deref())
        .map_err(|error| {
            if error
                .downcast_ref::<TeamToolInvocationError>()
                .is_some_and(|error| error.code == "camp.manifest_unavailable")
            {
                unavailable()
            } else {
                error
            }
        })?
        .ok_or_else(unavailable)?;
    let observed_at = Utc::now().to_rfc3339();
    let filter = Filter {
        thread_id: target.camp_id.clone(),
        agent_id: trimmed(input.agent_id.as_deref())?,
        active: input.active.unwrap_or(false),
        status: input.status.clone(),
    };
    let after = trimmed(input.cursor.as_deref())?
        .map(|text| decode_cursor(&text, &filter))
        .transpose()?;
    let limit = input.limit.unwrap_or(20);
    let mut rows = candidates(transaction, &filter, after.as_ref(), limit + 1)?;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = if has_more {
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&Cursor {
            version: 1,
            filter,
            last: rows.last().context("missing cursor row")?.key.clone(),
        })?))
    } else {
        None
    };
    let run_ids: Vec<_> = rows
        .iter()
        .filter_map(|row| row.run_id.as_deref())
        .collect();
    let inputs = frozen_inputs(transaction, &run_ids)?;
    let mut wait_facts = load_run_wait_facts(transaction, &run_ids)?;
    let queued_agents: Vec<_> = rows
        .iter()
        .filter(|row| row.run_id.is_none())
        .map(|row| row.agent_id.as_str())
        .collect();
    let member_remote_nodes = load_member_remote_nodes(transaction, &queued_agents)?;
    for row in &mut rows {
        if let Some(run_id) = &row.run_id {
            if row.batch {
                ensure!(
                    inputs.contains_key(run_id),
                    "batch Run is missing frozen inputs"
                );
            }
            if let Some((count, first)) = inputs.get(run_id) {
                row.count = Some(*count);
                row.first_message = Some(first.clone());
            }
        }
    }
    let message_ids: Vec<_> = rows
        .iter()
        .filter_map(|row| row.first_message.as_deref())
        .collect();
    let bodies = visible_message_bodies(transaction, &target, &message_ids)?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let preview = row
            .first_message
            .as_ref()
            .and_then(|id| bodies.get(id).map(|body| message_preview(id, body)));
        // Unclaimed queued work has no Run row: its only stored fact is the
        // member's current remote target.
        let facts = match &row.run_id {
            Some(run_id) => wait_facts.remove(run_id).unwrap_or_else(|| RunWaitFacts {
                status: row.status.clone(),
                ..RunWaitFacts::default()
            }),
            None => RunWaitFacts {
                status: "queued".into(),
                remote_node: member_remote_nodes.get(&row.agent_id).cloned(),
                ..RunWaitFacts::default()
            },
        };
        let wait_reason = classify_wait_reason(&facts);
        items.push(json!({
            "agentRunId": row.run_id, "agentId": row.agent_id, "status": row.status,
            "messageCount": row.count, "messagePreview": preview, "waitReason": wait_reason,
            "createdAt": row.key.created_at.to_rfc3339(), "startedAt": utc_timestamp(row.started_at)?,
            "endedAt": utc_timestamp(row.ended_at)?, "cancelRequestedAt": utc_timestamp(row.cancel_requested_at)?
        }));
    }
    Ok(
        json!({"threadId": target.camp_id, "observedAt": observed_at, "items": items, "hasMore": has_more, "nextCursor": next_cursor}),
    )
}

fn frozen_inputs(
    transaction: &Transaction<'_>,
    run_ids: &[&str],
) -> Result<HashMap<String, (i64, String)>> {
    if run_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut statement = transaction.prepare(
        "SELECT input.agent_run_id, COUNT(*),
                (SELECT first.message_id FROM agent_run_input first
                 WHERE first.agent_run_id = input.agent_run_id ORDER BY first.ordinal LIMIT 1)
         FROM agent_run_input input
         WHERE input.agent_run_id IN (SELECT value FROM json_each(?1))
         GROUP BY input.agent_run_id",
    )?;
    Ok(statement
        .query_map([serde_json::to_string(run_ids)?], |row| {
            Ok((row.get(0)?, (row.get(1)?, row.get(2)?)))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?)
}

fn parse_timestamp(value: &str) -> Result<DateTime<Utc>> {
    // Older SQLite-written rows use SQLite's UTC datetime spelling.
    if let Ok(value) = DateTime::parse_from_rfc3339(value) {
        return Ok(value.with_timezone(&Utc));
    }
    Ok(chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f")?.and_utc())
}

fn utc_timestamp(value: Option<String>) -> Result<Option<String>> {
    value
        .map(|value| Ok(parse_timestamp(&value)?.to_rfc3339()))
        .transpose()
}

fn decode_cursor(text: &str, filter: &Filter) -> Result<SortKey> {
    let decode =
        || -> Result<Cursor> { Ok(serde_json::from_slice(&URL_SAFE_NO_PAD.decode(text)?)?) };
    let cursor = decode().map_err(|_| invalid("Invalid execution cursor."))?;
    if cursor.version != 1
        || cursor.filter != *filter
        || cursor.last.identity.0 > 1
        || cursor.last.identity.1.is_empty()
    {
        return Err(invalid("Cursor does not match the Thread and filters."));
    }
    Ok(cursor.last)
}

// Each source contributes at most the page size plus one before the final merge.
// Existing indexes bound the Thread lookup, not the timestamp sort: SQLite still
// examines matching Runs, and queue counts still cover the entire waiting set.
const CANDIDATES_SQL: &str = r#"
        WITH direct_runs AS (
            SELECT r.id AS run_id, c.agent_id, r.status, r.invocation_kind = 'batch' AS batch,
                   r.created_at, r.started_at, r.ended_at, r.cancel_requested_at,
                   NULL AS message_count, NULL AS first_message,
                   loom_thread_run_time_key(r.created_at) AS created_key,
                   1 AS source, r.id AS identity
            FROM agent_run r JOIN conversation c ON c.id = r.conversation_id
            WHERE r.camp_id = ?1
              AND r.invocation_kind <> 'single_chat' AND c.kind <> 'single_chat'
              AND (?2 IS NULL OR c.agent_id = ?2) AND (?3 IS NULL OR r.status = ?3)
              AND (?4 = 0 OR r.status IN ('queued', 'running', 'waiting'))
              AND (?5 IS NULL OR (created_key, 1, r.id) < (?5, ?6, ?7))
            ORDER BY created_key DESC, r.id DESC LIMIT ?8
        ), legacy_runs AS (
            SELECT r.id AS run_id, c.agent_id, r.status, r.invocation_kind = 'batch' AS batch,
                   r.created_at, r.started_at, r.ended_at, r.cancel_requested_at,
                   NULL AS message_count, NULL AS first_message,
                   loom_thread_run_time_key(r.created_at) AS created_key,
                   1 AS source, r.id AS identity
            FROM camp_turn turn JOIN agent_run r ON r.camp_turn_id = turn.id
            JOIN conversation c ON c.id = r.conversation_id
            WHERE turn.camp_id = ?1 AND r.camp_id IS NULL
              AND r.invocation_kind <> 'single_chat' AND c.kind <> 'single_chat'
              AND (?2 IS NULL OR c.agent_id = ?2) AND (?3 IS NULL OR r.status = ?3)
              AND (?4 = 0 OR r.status IN ('queued', 'running', 'waiting'))
              AND (?5 IS NULL OR (created_key, 1, r.id) < (?5, ?6, ?7))
            ORDER BY created_key DESC, r.id DESC LIMIT ?8
        ), waiting AS (
            SELECT recipient_agent_id AS agent_id,
                   SUM(CASE WHEN continuation.delivery_id IS NULL THEN 1 ELSE (
                     SELECT COUNT(*) FROM agent_run_input WHERE agent_run_id = continuation.source_agent_run_id
                   ) END) AS message_count, MIN(queue_sequence) AS head
            FROM camp_message_delivery
            LEFT JOIN camp_run_continuation AS continuation ON continuation.delivery_id = camp_message_delivery.id
            WHERE camp_id = ?1 AND status = 'waiting'
              AND (?2 IS NULL OR recipient_agent_id = ?2) AND (?3 IS NULL OR ?3 = 'queued')
            GROUP BY recipient_agent_id
        ), queued AS (
            SELECT NULL AS run_id, waiting.agent_id, 'queued' AS status, 0 AS batch,
                   delivery.created_at, NULL AS started_at, NULL AS ended_at, NULL AS cancel_requested_at,
                   waiting.message_count, COALESCE(delivery.message_id, (
                     SELECT message_id FROM agent_run_input
                     WHERE agent_run_id = continuation.source_agent_run_id ORDER BY ordinal LIMIT 1
                   )) AS first_message,
                   loom_thread_run_time_key(delivery.created_at) AS created_key,
                   0 AS source, waiting.agent_id AS identity
            -- Drive head lookups from the aggregate, not from every waiting delivery.
            FROM waiting CROSS JOIN camp_message_delivery delivery
              ON delivery.camp_id = ?1 AND delivery.recipient_agent_id = waiting.agent_id
             AND delivery.queue_sequence = waiting.head AND delivery.status = 'waiting'
            LEFT JOIN camp_run_continuation AS continuation ON continuation.delivery_id = delivery.id
            WHERE ?5 IS NULL OR (created_key, 0, waiting.agent_id) < (?5, ?6, ?7)
            ORDER BY created_key DESC, waiting.agent_id DESC LIMIT ?8
        )
        SELECT * FROM direct_runs
        UNION ALL SELECT * FROM legacy_runs
        UNION ALL SELECT * FROM queued
        ORDER BY created_key DESC, source DESC, identity DESC LIMIT ?8
    "#;

fn timestamp_key(value: &DateTime<Utc>) -> Vec<u8> {
    // Order-preserving seconds + nanoseconds. SQLite datetime/julianday would
    // lose precision; raw timestamp text would misorder offsets and old spellings.
    let mut key = Vec::with_capacity(12);
    key.extend_from_slice(&(value.timestamp() ^ i64::MIN).to_be_bytes());
    key.extend_from_slice(&value.timestamp_subsec_nanos().to_be_bytes());
    key
}

fn candidates(
    transaction: &Transaction<'_>,
    filter: &Filter,
    after: Option<&SortKey>,
    take: usize,
) -> Result<Vec<Candidate>> {
    transaction.create_scalar_function(
        "loom_thread_run_time_key",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |context| {
            let value = context.get::<String>(0)?;
            parse_timestamp(&value)
                .map(|value| timestamp_key(&value))
                .map_err(|error| rusqlite::Error::UserFunctionError(error.into()))
        },
    )?;
    let mut statement = transaction.prepare(CANDIDATES_SQL)?;
    let mut rows = statement.query(params![
        filter.thread_id,
        filter.agent_id,
        filter.status,
        filter.active,
        after.map(|key| timestamp_key(&key.created_at)),
        after.map(|key| key.identity.0),
        after.map(|key| &key.identity.1),
        i64::try_from(take)?,
    ])?;
    let mut candidates = Vec::with_capacity(take);
    while let Some(row) = rows.next()? {
        let run_id: Option<String> = row.get(0)?;
        let agent_id: String = row.get(1)?;
        let timestamp: String = row.get(4)?;
        let key = SortKey {
            created_at: parse_timestamp(&timestamp)?,
            identity: run_id
                .as_ref()
                .map_or_else(|| (0, agent_id.clone()), |id| (1, id.clone())),
        };
        candidates.push(Candidate {
            key,
            run_id,
            agent_id,
            status: row.get(2)?,
            batch: row.get(3)?,
            count: row.get(8)?,
            first_message: row.get(9)?,
            started_at: row.get(5)?,
            ended_at: row.get(6)?,
            cancel_requested_at: row.get(7)?,
        });
    }
    Ok(candidates)
}

fn message_preview(id: &str, body: &str) -> Value {
    let normalized = body.replace(['\n', '\r', '\t'], " ");
    let mut chars = normalized.trim().chars();
    let mut text: String = chars.by_ref().take(200).collect();
    let truncated = chars.next().is_some();
    if truncated {
        text.push('…');
    }
    json!({"messageId": id, "text": text, "truncated": truncated})
}

fn clipped_summary(text: &str, kind: WaitReasonKind) -> String {
    // One line, no trailing whitespace, bounded in code points. Nothing here
    // adds information: it only shortens stored public text.
    let normalized = text.replace(['\n', '\r', '\t'], " ");
    let trimmed = normalized.trim();
    let mut chars = trimmed.chars();
    let mut clipped: String = chars.by_ref().take(WAIT_REASON_SUMMARY_MAX_CHARS).collect();
    if chars.next().is_some() {
        clipped = clipped
            .chars()
            .take(WAIT_REASON_SUMMARY_MAX_CHARS - 1)
            .collect();
        clipped.push('…');
    }
    if clipped.is_empty() {
        return kind.fallback_summary().to_owned();
    }
    clipped
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct DeliveryWaitCounts {
    pending: i64,
    delivering: i64,
    failed: i64,
}

/// A frozen (or currently selected) remote target plus the Node's own session
/// fact. `online` is only recorded when the target itself is provable.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RemoteNodeWait {
    node_id: String,
    online: bool,
}

/// One item's stored facts. Every field is an existing column or an existing
/// read-only projection of the approval, delivery and Node tables; this query
/// persists nothing new.
#[derive(Debug, Clone, Default)]
struct RunWaitFacts {
    status: String,
    wait_reason: Option<String>,
    manual_retry_allowed: bool,
    public_runtime_failure_json: Option<String>,
    terminal_reason_code: Option<String>,
    /// `true` only when a pending approval row joins this Run, so the cause is
    /// provable instead of inferred from the Wait Reason alone.
    has_pending_approval: bool,
    pending_approval_summary: Option<String>,
    deliveries: DeliveryWaitCounts,
    remote_node: Option<RemoteNodeWait>,
}

fn table_available(connection: &Connection, table: &str) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )?)
}

fn column_available(connection: &Connection, table: &str, column: &str) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        params![table, column],
        |row| row.get(0),
    )?)
}

/// The Node's socket pair is the only presence fact. An older contract without
/// it cannot prove presence, so no remote cause is published.
fn node_session_available(connection: &Connection) -> Result<bool> {
    if !table_available(connection, "execution_node")? {
        return Ok(false);
    }
    for column in [
        "role",
        "revoked_at",
        "session_opened_at",
        "session_closed_at",
    ] {
        if !column_available(connection, "execution_node", column)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `0` means the target points at a live remote Node; anything else (missing
/// row, revoked, local role) is not an offline fact and must stay unclassified.
fn node_unproven_sql() -> &'static str {
    "COALESCE(node.node_id IS NULL OR node.revoked_at IS NOT NULL OR node.role <> 'remote', 0)"
}

/// Batched in the style of `frozen_inputs`: one query per fact source for the
/// whole page, never one per item.
fn load_run_wait_facts(
    connection: &Connection,
    run_ids: &[&str],
) -> Result<HashMap<String, RunWaitFacts>> {
    let mut facts = run_ids
        .iter()
        .map(|run_id| ((*run_id).to_owned(), RunWaitFacts::default()))
        .collect::<HashMap<_, _>>();
    if facts.is_empty() {
        return Ok(facts);
    }
    let ids = serde_json::to_string(run_ids)?;
    {
        let mut statement = connection.prepare(
            "SELECT id, status, wait_reason, manual_retry_allowed,
                    public_runtime_failure_json, terminal_reason_code
             FROM agent_run WHERE id IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = statement.query([&ids])?;
        while let Some(row) = rows.next()? {
            let run_id: String = row.get(0)?;
            if let Some(facts) = facts.get_mut(&run_id) {
                facts.status = row.get(1)?;
                facts.wait_reason = row.get(2)?;
                facts.manual_retry_allowed = row.get::<_, i64>(3)? != 0;
                facts.public_runtime_failure_json = row.get(4)?;
                facts.terminal_reason_code = row.get(5)?;
            }
        }
    }
    // The approval summary is the same public action text the Thread read
    // projection already publishes; no request body or secret is read here.
    if table_available(connection, "approval")? && table_available(connection, "action_execution")?
    {
        let mut statement = connection.prepare(
            "SELECT execution.agent_run_id, approval.action_summary
             FROM approval
             JOIN action_execution AS execution ON execution.id = approval.action_id
             WHERE approval.status = 'pending'
               AND execution.agent_run_id IN (SELECT value FROM json_each(?1))
             ORDER BY approval.requested_at, approval.id",
        )?;
        let mut rows = statement.query([&ids])?;
        while let Some(row) = rows.next()? {
            let run_id: String = row.get(0)?;
            if let Some(facts) = facts.get_mut(&run_id) {
                facts.has_pending_approval = true;
                if facts.pending_approval_summary.is_none() {
                    let summary: Option<String> = row.get(1)?;
                    facts.pending_approval_summary =
                        summary.filter(|summary| !summary.trim().is_empty());
                }
            }
        }
    }
    if table_available(connection, "runtime_delivery_checkpoint")? {
        let mut statement = connection.prepare(
            "SELECT agent_run_id, SUM(status = 'pending'), SUM(status = 'delivering'),
                    SUM(status = 'failed')
             FROM runtime_delivery_checkpoint
             WHERE agent_run_id IN (SELECT value FROM json_each(?1))
             GROUP BY agent_run_id",
        )?;
        let mut rows = statement.query([&ids])?;
        while let Some(row) = rows.next()? {
            let run_id: String = row.get(0)?;
            if let Some(facts) = facts.get_mut(&run_id) {
                facts.deliveries = DeliveryWaitCounts {
                    pending: row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    delivering: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    failed: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                };
            }
        }
    }
    if crate::remote_execution::authority_table_available(connection, "agent_run_execution_target")?
        && node_session_available(connection)?
    {
        let online = crate::device_presence::device_session_open_sql("node");
        let unproven = node_unproven_sql();
        let mut statement = connection.prepare(&format!(
            "SELECT target.agent_run_id, target.node_id, {unproven} AS unproven,
                    {online} AS online
             FROM agent_run_execution_target AS target
             LEFT JOIN execution_node AS node ON node.node_id = target.node_id
             WHERE target.agent_run_id IN (SELECT value FROM json_each(?1))"
        ))?;
        let mut rows = statement.query([&ids])?;
        while let Some(row) = rows.next()? {
            if row.get::<_, i64>(2)? != 0 {
                continue;
            }
            let run_id: String = row.get(0)?;
            if let Some(facts) = facts.get_mut(&run_id) {
                facts.remote_node = Some(RemoteNodeWait {
                    node_id: row.get(1)?,
                    online: row.get::<_, i64>(3)? == 1,
                });
            }
        }
    }
    Ok(facts)
}

/// Unclaimed queued work has no frozen target, so the member's current explicit
/// remote selection is the only stored fact about where it would run.
fn load_member_remote_nodes(
    connection: &Connection,
    agent_ids: &[&str],
) -> Result<HashMap<String, RemoteNodeWait>> {
    let mut nodes = HashMap::new();
    if agent_ids.is_empty() {
        return Ok(nodes);
    }
    if !crate::remote_execution::authority_table_available(connection, "member_execution_target")?
        || !node_session_available(connection)?
    {
        return Ok(nodes);
    }
    let ids = serde_json::to_string(agent_ids)?;
    let online = crate::device_presence::device_session_open_sql("node");
    let unproven = node_unproven_sql();
    let mut statement = connection.prepare(&format!(
        "SELECT target.member_id, target.node_id, {unproven} AS unproven, {online} AS online
         FROM member_execution_target AS target
         LEFT JOIN execution_node AS node ON node.node_id = target.node_id
         WHERE target.node_id IS NOT NULL
           AND target.member_id IN (SELECT value FROM json_each(?1))"
    ))?;
    let mut rows = statement.query([&ids])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, i64>(2)? != 0 {
            continue;
        }
        nodes.insert(
            row.get(0)?,
            RemoteNodeWait {
                node_id: row.get(1)?,
                online: row.get::<_, i64>(3)? == 1,
            },
        );
    }
    Ok(nodes)
}

fn delivery_detail(counts: &DeliveryWaitCounts) -> String {
    let mut parts = Vec::new();
    if counts.pending + counts.delivering > 0 {
        parts.push(format!("待投递 {} 项", counts.pending + counts.delivering));
    }
    if counts.failed > 0 {
        parts.push(format!("失败 {} 项", counts.failed));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("（{}）", parts.join("，"))
    }
}

fn terminal_reason_summary(code: &str) -> String {
    match code {
        "planned_shutdown_failed" => "计划关闭时执行失败。",
        "planned_shutdown_cancelled" => "计划关闭时执行被取消。",
        "planned_shutdown_completed" => "计划关闭前执行已结束。",
        // The status is still a stored fact, but an unmapped code is not this
        // projection's meaning to interpret.
        _ => "执行失败。",
    }
    .to_owned()
}

fn failed_wait_reason(facts: &RunWaitFacts) -> WaitReason {
    let summary = facts
        .public_runtime_failure_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<RuntimeFailureView>(raw).ok())
        .map(|failure| failure.summary)
        .filter(|summary| !summary.trim().is_empty())
        .or_else(|| {
            facts
                .terminal_reason_code
                .as_deref()
                .map(terminal_reason_summary)
        })
        .unwrap_or_else(|| "执行失败。".to_owned());
    WaitReason::new(
        WaitReasonKind::Error,
        &summary,
        facts
            .manual_retry_allowed
            .then_some(WaitReasonRecovery::Retry),
    )
}

/// The single judgement used by `thread.runs` and the Mission projection. Any
/// case that cannot be proven from stored facts stays `None`, never a guess.
fn classify_wait_reason(facts: &RunWaitFacts) -> Option<WaitReason> {
    match facts.status.as_str() {
        "waiting" => match facts.wait_reason.as_deref() {
            // The action approval is the only proof that a user can act now.
            Some("approval") if facts.has_pending_approval => {
                let summary = facts
                    .pending_approval_summary
                    .as_deref()
                    .map(|action| format!("等待你批准：{action}"))
                    .unwrap_or_else(|| "等待你批准待确认的动作。".to_owned());
                Some(WaitReason::new(
                    WaitReasonKind::UserApproval,
                    &summary,
                    Some(WaitReasonRecovery::Approve),
                ))
            }
            Some("runtime_delivery") | Some("runtime_delivery_recovery") => {
                let lead = if facts.wait_reason.as_deref() == Some("runtime_delivery") {
                    "运行时投递待确认"
                } else {
                    "运行时投递恢复中"
                };
                let recovery = (facts.deliveries.failed > 0).then_some(WaitReasonRecovery::Inspect);
                Some(WaitReason::new(
                    WaitReasonKind::Gateway,
                    &format!("{lead}{}。", delivery_detail(&facts.deliveries)),
                    recovery,
                ))
            }
            Some("delivery_unknown") => Some(WaitReason::new(
                WaitReasonKind::Gateway,
                "运行时投递结果未知，需要检查。",
                Some(WaitReasonRecovery::Inspect),
            )),
            Some("recovery_blocked") => Some(WaitReason::new(
                WaitReasonKind::Error,
                "运行时恢复受阻，需要检查。",
                Some(WaitReasonRecovery::Inspect),
            )),
            Some("network_recovery_blocked") => Some(WaitReason::new(
                WaitReasonKind::Error,
                "网络恢复受阻，需要检查。",
                Some(WaitReasonRecovery::Inspect),
            )),
            // runtime_recovery, network_recovery, runtime_initializing,
            // context_compaction, skill_projection_drain, action_execution,
            // unknown_action_outcome, user_input, an approval without a pending
            // row, and every unknown value stay null.
            _ => None,
        },
        // Queued work has no Run to wait on. Only a provable frozen/selected
        // remote target with an absent Node session is publishable; an online
        // Node or an unknown target is not.
        "queued" => facts
            .remote_node
            .as_ref()
            .filter(|node| !node.online)
            .map(|node| {
                WaitReason::new(
                    WaitReasonKind::RemoteNode,
                    &format!("远程节点 {} 离线，等待上线后执行。", node.node_id),
                    None,
                )
            }),
        "failed" => Some(failed_wait_reason(facts)),
        _ => None,
    }
}

/// The Mission projection's shared view of the same classification. Its scope is
/// `thread.runs` item for item, so a Mission card never publishes a wait the
/// Thread query hides and never hides one it publishes:
///
/// - Runs owned by this Thread through `agent_run.camp_id`, or, for a legacy row,
///   through `camp_turn.camp_id` (`thread.runs`' `legacy_runs` branch).
/// - Single Chat invocations and Single Chat Conversations are excluded, exactly
///   like `thread.runs`, so a private approval wait cannot reach the board.
/// - Unclaimed queued work has no Run to inspect. It publishes the same
///   `remote_node` cause `thread.runs` publishes for its queued item, from the
///   recipient's current explicit remote target and that Node's own session fact.
///   A queued or legacy item only publishes when the Agent has no classified
///   active Run wait, because one Agent has one card slot.
/// - The newest active Run wins when an Agent has more than one. Ordering uses
///   the same instant key `thread.runs` sorts with: raw `created_at` text
///   misorders mixed spellings and offsets.
///
/// Keys are the waiting item's `agent_id`: the Run's `conversation.agent_id`, or
/// the queued delivery's `recipient_agent_id`.
pub(crate) fn active_run_wait_reasons(
    connection: &Connection,
    camp_id: &str,
) -> Result<BTreeMap<String, WaitReason>> {
    // The two ownership branches of `thread.runs`' candidate query, so both keep
    // their existing indexes instead of scanning `agent_run` per Mission.
    let mut runs = {
        let mut statement = connection.prepare(
            "SELECT run.id, conversation.agent_id, run.created_at
             FROM agent_run AS run
             JOIN conversation ON conversation.id = run.conversation_id
             WHERE run.camp_id = ?1
               AND run.invocation_kind <> 'single_chat' AND conversation.kind <> 'single_chat'
               AND run.status IN ('queued', 'running', 'waiting')
             UNION ALL
             SELECT run.id, conversation.agent_id, run.created_at
             FROM camp_turn AS turn
             JOIN agent_run AS run ON run.camp_turn_id = turn.id
             JOIN conversation ON conversation.id = run.conversation_id
             WHERE turn.camp_id = ?1 AND run.camp_id IS NULL
               AND run.invocation_kind <> 'single_chat' AND conversation.kind <> 'single_chat'
               AND run.status IN ('queued', 'running', 'waiting')",
        )?;
        statement
            .query_map([camp_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    // Newest instant first, then Run id; an unparsable stored timestamp sorts
    // with the oldest instead of failing the whole Mission list.
    runs.sort_by(|left, right| {
        instant_sort_key(&right.2)
            .cmp(&instant_sort_key(&left.2))
            .then_with(|| right.0.cmp(&left.0))
    });
    let run_ids: Vec<_> = runs.iter().map(|(run_id, _, _)| run_id.as_str()).collect();
    let mut facts = load_run_wait_facts(connection, &run_ids)?;
    let mut waits = BTreeMap::new();
    for (run_id, agent_id, _) in runs {
        if waits.contains_key(&agent_id) {
            continue;
        }
        if let Some(reason) = facts
            .remove(&run_id)
            .as_ref()
            .and_then(classify_wait_reason)
        {
            waits.insert(agent_id, reason);
        }
    }
    let waiting_agents = {
        let mut statement = connection.prepare(
            "SELECT DISTINCT recipient_agent_id FROM camp_message_delivery
             WHERE camp_id = ?1 AND status = 'waiting'",
        )?;
        statement
            .query_map([camp_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let queued: Vec<_> = waiting_agents
        .iter()
        .filter(|agent_id| !waits.contains_key(*agent_id))
        .map(String::as_str)
        .collect();
    for (agent_id, node) in load_member_remote_nodes(connection, &queued)? {
        let facts = RunWaitFacts {
            status: "queued".into(),
            remote_node: Some(node),
            ..RunWaitFacts::default()
        };
        if let Some(reason) = classify_wait_reason(&facts) {
            waits.insert(agent_id, reason);
        }
    }
    Ok(waits)
}

/// The stored `created_at` instant in the same order-preserving form
/// `loom_thread_run_time_key` returns for `thread.runs` pagination.
fn instant_sort_key(value: &str) -> Option<Vec<u8>> {
    parse_timestamp(value)
        .ok()
        .map(|value| timestamp_key(&value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_counts_code_points_and_keeps_empty_visible_messages() {
        for length in [0, 199, 200, 201] {
            let body = "😀".repeat(length);
            let preview = message_preview("first", &body);
            assert_eq!(preview["truncated"], length > 200);
            assert_eq!(
                preview["text"].as_str().unwrap().chars().count(),
                length.min(200) + usize::from(length > 200)
            );
            assert_eq!(preview["messageId"], "first");
        }
        assert_eq!(
            message_preview("m", "\u{2003}一\r\n二\t三  四\u{2003}")["text"],
            "一  二 三  四"
        );
        assert_eq!(
            message_preview("m", &("a".repeat(199) + "e\u{301}"))["text"],
            "a".repeat(199) + "e…"
        );
    }

    #[test]
    fn input_and_cursor_bind_the_complete_scope_without_page_size() {
        for input in [
            json!({"active": false, "status": "queued"}),
            json!({"limit": 0}),
            json!({"limit": 101}),
            json!({"agentId": " "}),
            json!({"cursor": " "}),
            json!({"status": "WAITING"}),
            json!({"campId": "x"}),
            json!({"kind": "run"}),
        ] {
            assert!(
                crate::team_tool_catalog::validate_builtin_tool_input(
                    THREAD_RUNS_TOOL_NAME,
                    &input
                )
                .is_err(),
                "{input}"
            );
        }
        for status in STATUSES {
            crate::team_tool_catalog::validate_builtin_tool_input(
                THREAD_RUNS_TOOL_NAME,
                &json!({"status": status}),
            )
            .unwrap();
        }
        let filter = Filter {
            thread_id: "t".into(),
            agent_id: None,
            active: false,
            status: None,
        };
        let cursor = Cursor {
            version: 1,
            filter,
            last: SortKey {
                created_at: parse_timestamp("2026-10-03T12:00:00.000000001Z").unwrap(),
                identity: (0, "agent_1".into()),
            },
        };
        let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor).unwrap());
        assert_eq!(
            decode_cursor(&encoded, &cursor.filter).unwrap(),
            cursor.last
        );
        for filter in [
            Filter {
                thread_id: "other".into(),
                agent_id: None,
                active: false,
                status: None,
            },
            Filter {
                thread_id: "t".into(),
                agent_id: Some("agent_1".into()),
                active: false,
                status: None,
            },
            Filter {
                thread_id: "t".into(),
                agent_id: None,
                active: true,
                status: None,
            },
            Filter {
                thread_id: "t".into(),
                agent_id: None,
                active: false,
                status: Some("queued".into()),
            },
        ] {
            assert!(decode_cursor(&encoded, &filter).is_err());
        }
        assert!(decode_cursor("not a cursor", &cursor.filter).is_err());
        assert!(cursor.last.created_at > parse_timestamp("2026-10-03 12:00:00").unwrap());
        let instants = [
            "1969-12-31T23:59:59.999999999Z",
            "1970-01-01 00:00:00",
            "2016-12-31T23:59:60Z",
            "2017-01-01T00:00:00Z",
            "2026-10-03T12:00:00.000000001Z",
            "2026-10-03T20:00:00.000000002+08:00",
        ]
        .map(|value| parse_timestamp(value).unwrap());
        for pair in instants.windows(2) {
            assert!(pair[0] < pair[1]);
            assert!(timestamp_key(&pair[0]) < timestamp_key(&pair[1]));
        }
        assert_eq!(
            timestamp_key(&parse_timestamp("2026-10-03 12:00:00.000000001").unwrap()),
            timestamp_key(&cursor.last.created_at)
        );
    }
    fn facts(status: &str, wait_reason: Option<&str>) -> RunWaitFacts {
        RunWaitFacts {
            status: status.into(),
            wait_reason: wait_reason.map(str::to_owned),
            ..RunWaitFacts::default()
        }
    }

    fn schema_valid(reason: &WaitReason) -> bool {
        crate::builtin_tool_cli_output::validate_schema(
            &serde_json::to_value(reason).unwrap(),
            &wait_reason_schema(),
        )
        .is_ok()
    }

    #[test]
    fn wait_reason_publishes_only_the_four_provable_causes() {
        // user_approval needs a pending approval row, not the Wait Reason alone.
        let mut approved = facts("waiting", Some("approval"));
        approved.has_pending_approval = true;
        approved.pending_approval_summary = Some("Run git push origin main in /srv/app".into());
        let reason = classify_wait_reason(&approved).unwrap();
        assert_eq!(reason.kind, WaitReasonKind::UserApproval);
        assert_eq!(
            reason.summary,
            "等待你批准：Run git push origin main in /srv/app"
        );
        assert_eq!(reason.recovery, Some(WaitReasonRecovery::Approve));
        assert!(schema_valid(&reason));
        assert!(classify_wait_reason(&facts("waiting", Some("approval"))).is_none());
        let mut bare = facts("waiting", Some("approval"));
        bare.has_pending_approval = true;
        assert_eq!(
            classify_wait_reason(&bare).unwrap().summary,
            "等待你批准待确认的动作。"
        );

        // gateway covers the three runtime delivery reasons, with count facts.
        let mut delivery = facts("waiting", Some("runtime_delivery"));
        delivery.deliveries = DeliveryWaitCounts {
            pending: 2,
            delivering: 0,
            failed: 0,
        };
        let reason = classify_wait_reason(&delivery).unwrap();
        assert_eq!(reason.kind, WaitReasonKind::Gateway);
        assert_eq!(reason.summary, "运行时投递待确认（待投递 2 项）。");
        assert_eq!(reason.recovery, None);
        delivery.deliveries.failed = 1;
        let reason = classify_wait_reason(&delivery).unwrap();
        assert_eq!(
            reason.summary,
            "运行时投递待确认（待投递 2 项，失败 1 项）。"
        );
        assert_eq!(reason.recovery, Some(WaitReasonRecovery::Inspect));
        assert_eq!(
            classify_wait_reason(&facts("waiting", Some("runtime_delivery_recovery")))
                .unwrap()
                .summary,
            "运行时投递恢复中。"
        );
        let unknown = classify_wait_reason(&facts("waiting", Some("delivery_unknown"))).unwrap();
        assert_eq!(unknown.kind, WaitReasonKind::Gateway);
        assert_eq!(unknown.summary, "运行时投递结果未知，需要检查。");
        assert_eq!(unknown.recovery, Some(WaitReasonRecovery::Inspect));

        // remote_node: queued plus a provable offline target only.
        let mut queued = facts("queued", None);
        queued.remote_node = Some(RemoteNodeWait {
            node_id: "node-7".into(),
            online: false,
        });
        let reason = classify_wait_reason(&queued).unwrap();
        assert_eq!(reason.kind, WaitReasonKind::RemoteNode);
        assert_eq!(reason.summary, "远程节点 node-7 离线，等待上线后执行。");
        assert_eq!(reason.recovery, None);
        queued.remote_node = Some(RemoteNodeWait {
            node_id: "node-7".into(),
            online: true,
        });
        assert!(classify_wait_reason(&queued).is_none());
        assert!(classify_wait_reason(&facts("queued", None)).is_none());
        let mut waiting_remote = facts("waiting", Some("runtime_recovery"));
        waiting_remote.remote_node = Some(RemoteNodeWait {
            node_id: "node-7".into(),
            online: false,
        });
        assert!(classify_wait_reason(&waiting_remote).is_none());

        // error covers failure and the two blocked recovery reasons.
        let mut failed = facts("failed", None);
        failed.public_runtime_failure_json = Some(
            json!({
                "runtimeKind": "codex-cli", "origin": "runtime", "phase": "execution",
                "code": "provider_error", "summary": "模型调用失败。", "detail": null,
                "retryable": true
            })
            .to_string(),
        );
        failed.manual_retry_allowed = true;
        let reason = classify_wait_reason(&failed).unwrap();
        assert_eq!(reason.kind, WaitReasonKind::Error);
        assert_eq!(reason.summary, "模型调用失败。");
        assert_eq!(reason.recovery, Some(WaitReasonRecovery::Retry));
        failed.manual_retry_allowed = false;
        assert_eq!(classify_wait_reason(&failed).unwrap().recovery, None);
        failed.public_runtime_failure_json = None;
        failed.terminal_reason_code = Some("planned_shutdown_failed".into());
        assert_eq!(
            classify_wait_reason(&failed).unwrap().summary,
            "计划关闭时执行失败。"
        );
        failed.terminal_reason_code = Some("camp_identity_clean_break".into());
        assert_eq!(classify_wait_reason(&failed).unwrap().summary, "执行失败。");
        assert_eq!(
            classify_wait_reason(&facts("waiting", Some("recovery_blocked")))
                .unwrap()
                .kind,
            WaitReasonKind::Error
        );
        assert_eq!(
            classify_wait_reason(&facts("waiting", Some("network_recovery_blocked")))
                .unwrap()
                .recovery,
            Some(WaitReasonRecovery::Inspect)
        );

        // Every other existing reason, and every unknown value, stays null.
        for reason in [
            "runtime_recovery",
            "network_recovery",
            "runtime_initializing",
            "context_compaction",
            "skill_projection_drain",
            "action_execution",
            "unknown_action_outcome",
            "user_input",
            "future_reason",
        ] {
            assert!(
                classify_wait_reason(&facts("waiting", Some(reason))).is_none(),
                "{reason}"
            );
        }
        assert!(classify_wait_reason(&facts("waiting", None)).is_none());
        for status in ["running", "succeeded", "cancelled"] {
            assert!(
                classify_wait_reason(&facts(status, Some("approval"))).is_none(),
                "{status}"
            );
        }
    }

    #[test]
    fn wait_reason_summaries_are_one_bounded_closed_line() {
        let long = "很长的批准动作".repeat(40) + "\n第二行\t结束";
        let reason = WaitReason::new(WaitReasonKind::UserApproval, &long, None);
        assert_eq!(
            reason.summary.chars().count(),
            WAIT_REASON_SUMMARY_MAX_CHARS
        );
        assert!(reason.summary.ends_with('…'));
        assert!(!reason.summary.contains('\n') && !reason.summary.contains('\t'));
        assert!(schema_valid(&reason));
        let exact = WaitReason::new(
            WaitReasonKind::Gateway,
            &"网".repeat(WAIT_REASON_SUMMARY_MAX_CHARS),
            None,
        );
        assert_eq!(exact.summary.chars().count(), WAIT_REASON_SUMMARY_MAX_CHARS);
        assert!(!exact.summary.ends_with('…'));
        let empty = WaitReason::new(WaitReasonKind::Error, " \n ", None);
        assert_eq!(empty.summary, "执行失败。");
        for kind in [
            WaitReasonKind::UserApproval,
            WaitReasonKind::Gateway,
            WaitReasonKind::RemoteNode,
            WaitReasonKind::Error,
        ] {
            for recovery in [
                None,
                Some(WaitReasonRecovery::Approve),
                Some(WaitReasonRecovery::Inspect),
                Some(WaitReasonRecovery::Retry),
            ] {
                let reason = WaitReason::new(kind, "简短原因。", recovery);
                assert!(schema_valid(&reason), "{reason:?}");
            }
        }
        // The widened schema still accepts the historical null item field.
        assert!(
            crate::builtin_tool_cli_output::validate_schema(&Value::Null, &wait_reason_schema())
                .is_ok()
        );
        for invalid in [
            json!({"kind":"busy","summary":"x"}),
            json!({"summary":"x"}),
            json!({"kind":"error","summary":""}),
            json!({"kind":"error","summary":"x","recovery":"escalate"}),
            json!({"kind":"error","summary":"x","detail":"extra"}),
            json!({"kind":"error","summary":"x".repeat(WAIT_REASON_SUMMARY_MAX_CHARS + 1)}),
        ] {
            assert!(
                crate::builtin_tool_cli_output::validate_schema(&invalid, &wait_reason_schema())
                    .is_err(),
                "{invalid}"
            );
        }
    }

    /// Read-only fact sources for the Mission projection. Fixture DDL only: every
    /// column already exists in the shipped schema.
    fn wait_projection_fixture() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE conversation(id TEXT PRIMARY KEY, camp_id TEXT, agent_id TEXT, kind TEXT);
                CREATE TABLE camp_turn(id TEXT PRIMARY KEY, camp_id TEXT);
                CREATE TABLE agent_run(id TEXT PRIMARY KEY, camp_id TEXT, camp_turn_id TEXT,
                    conversation_id TEXT, invocation_kind TEXT, status TEXT, wait_reason TEXT,
                    manual_retry_allowed INTEGER NOT NULL DEFAULT 0,
                    public_runtime_failure_json TEXT, terminal_reason_code TEXT, created_at TEXT);
                CREATE TABLE approval(id TEXT PRIMARY KEY, action_id TEXT, action_summary TEXT,
                    status TEXT, requested_at TEXT);
                CREATE TABLE action_execution(id TEXT PRIMARY KEY, agent_run_id TEXT);
                CREATE TABLE runtime_delivery_checkpoint(id TEXT PRIMARY KEY, agent_run_id TEXT, status TEXT);
                CREATE TABLE execution_node(node_id TEXT PRIMARY KEY, role TEXT,
                    session_opened_at TEXT, session_closed_at TEXT, revoked_at TEXT);
                CREATE TABLE agent_run_execution_target(agent_run_id TEXT PRIMARY KEY, node_id TEXT);
                CREATE TABLE member_execution_target(member_id TEXT PRIMARY KEY, node_id TEXT);
                CREATE TABLE camp_message_delivery(id TEXT PRIMARY KEY, camp_id TEXT,
                    recipient_agent_id TEXT, status TEXT, queue_sequence INTEGER,
                    created_at TEXT, message_id TEXT);
                "#,
            )
            .unwrap();
        connection
    }

    #[test]
    fn active_run_waits_use_the_thread_runs_scope_and_the_newest_instant() {
        let connection = wait_projection_fixture();
        connection
            .execute_batch(
                r#"
                INSERT INTO conversation VALUES
                    ('public', 'camp_1', 'agent_1', 'camp'),
                    ('private', 'camp_1', 'agent_2', 'single_chat'),
                    ('legacy-conversation', 'camp_1', 'agent_3', 'camp'),
                    ('batch-conversation', 'camp_1', 'agent_9', 'camp'),
                    ('other', 'camp_2', 'agent_5', 'camp');
                INSERT INTO camp_turn VALUES ('legacy-turn', 'camp_1'), ('other-turn', 'camp_2');
                -- A stored `direct` or `single_chat` Run owns no `camp_id`: its Thread
                -- comes from the `camp_turn` row, exactly like `thread.runs`.
                -- `gateway-old` is the older instant but the larger text spelling:
                -- raw `created_at` DESC would pick it instead of `approval-new`.
                INSERT INTO agent_run(id,camp_id,camp_turn_id,conversation_id,invocation_kind,
                    status,wait_reason,created_at) VALUES
                    ('gateway-old', NULL, 'legacy-turn', 'public', 'direct', 'waiting',
                        'runtime_delivery', '2026-10-03T20:00:00+08:00'),
                    ('approval-new', NULL, 'legacy-turn', 'public', 'direct', 'waiting',
                        'approval', '2026-10-03T13:00:00Z'),
                    ('private-invocation', NULL, 'legacy-turn', 'public', 'single_chat', 'waiting',
                        'approval', '2026-10-03T14:00:00Z'),
                    ('private-conversation', NULL, 'legacy-turn', 'private', 'direct', 'waiting',
                        'approval', '2026-10-03T14:00:00Z'),
                    ('legacy', NULL, 'legacy-turn', 'legacy-conversation', 'direct', 'waiting',
                        'approval', '2026-10-03T11:00:00Z'),
                    ('batch-run', 'camp_1', NULL, 'batch-conversation', 'batch', 'waiting',
                        'approval', '2026-10-03T10:00:00Z'),
                    ('elsewhere', NULL, 'other-turn', 'other', 'direct', 'waiting',
                        'approval', '2026-10-03T14:30:00Z'),
                    ('legacy-elsewhere', NULL, 'other-turn', 'other', 'direct', 'waiting',
                        'approval', '2026-10-03T15:00:00Z');
                INSERT INTO action_execution VALUES ('approval-action','approval-new'),
                    ('private-invocation-action','private-invocation'),
                    ('private-conversation-action','private-conversation'),
                    ('legacy-action','legacy'),('batch-action','batch-run'),
                    ('elsewhere-action','elsewhere'),
                    ('legacy-elsewhere-action','legacy-elsewhere');
                INSERT INTO approval VALUES
                    ('a1','approval-action','Run git push origin main','pending','2026-10-03T12:00:00Z'),
                    ('a2','private-invocation-action','Send private note','pending','2026-10-03T13:00:00Z'),
                    ('a3','private-conversation-action','Send private note','pending','2026-10-03T13:30:00Z'),
                    ('a4','legacy-action','Run the owned turn','pending','2026-10-03T10:00:00Z'),
                    ('a5','batch-action','Run the batch turn','pending','2026-10-03T09:00:00Z'),
                    ('a6','elsewhere-action','Run elsewhere','pending','2026-10-03T13:00:00Z'),
                    ('a7','legacy-elsewhere-action','Run elsewhere','pending','2026-10-03T13:00:00Z');
                INSERT INTO runtime_delivery_checkpoint VALUES
                    ('c1','gateway-old','pending'),('c2','gateway-old','delivering');
                -- Unclaimed queued work: only the member's explicit offline target proves it.
                INSERT INTO camp_message_delivery VALUES
                    ('d-agent-1','camp_1','agent_1','waiting',1,'2026-10-03T13:00:00Z',NULL),
                    ('d-offline','camp_1','agent_6','waiting',2,'2026-10-03T13:00:00Z',NULL),
                    ('d-online','camp_1','agent_7','waiting',3,'2026-10-03T13:00:00Z',NULL),
                    ('d-claimed','camp_1','agent_8','claimed',4,'2026-10-03T13:00:00Z',NULL);
                INSERT INTO execution_node VALUES
                    ('node-offline','remote','2026-10-03T10:00:00Z','2026-10-03T10:00:20Z',NULL),
                    ('node-online','remote','2026-10-03T10:00:00Z',NULL,NULL);
                INSERT INTO member_execution_target VALUES
                    ('agent_1','node-offline'),('agent_6','node-offline'),('agent_7','node-online');
                "#,
            )
            .unwrap();
        let waits = active_run_wait_reasons(&connection, "camp_1").unwrap();
        assert_eq!(
            waits.keys().cloned().collect::<Vec<_>>(),
            ["agent_1", "agent_3", "agent_6", "agent_9"],
            "newest Run per Agent; Single Chat, other Threads and unproven queues publish nothing"
        );
        // One of the four causes, end to end, from a pending approval row. The
        // newest Run wins by instant, not by `created_at` text.
        assert_eq!(waits["agent_1"].kind, WaitReasonKind::UserApproval);
        assert_eq!(
            waits["agent_1"].summary,
            "等待你批准：Run git push origin main"
        );
        assert_eq!(waits["agent_1"].recovery, Some(WaitReasonRecovery::Approve));
        // A Run owned through `camp_turn.camp_id` is in scope, exactly like
        // `thread.runs`' `legacy_runs` branch.
        assert_eq!(waits["agent_3"].kind, WaitReasonKind::UserApproval);
        // A `batch` Run owns its `camp_id` directly: the other ownership branch.
        assert_eq!(waits["agent_9"].kind, WaitReasonKind::UserApproval);
        assert_eq!(waits["agent_9"].summary, "等待你批准：Run the batch turn");
        // Unclaimed queued work publishes the same closed remote_node cause.
        assert_eq!(waits["agent_6"].kind, WaitReasonKind::RemoteNode);
        assert_eq!(
            waits["agent_6"].summary,
            "远程节点 node-offline 离线，等待上线后执行。"
        );
        // Single Chat invocation and Conversation, an online Node and a claimed
        // Delivery never publish a wait.
        for absent in ["agent_2", "agent_4", "agent_5", "agent_7", "agent_8"] {
            assert!(!waits.contains_key(absent), "{absent}");
        }
        // The projection is a pure read.
        let before = connection.total_changes();
        assert_eq!(
            active_run_wait_reasons(&connection, "camp_1").unwrap(),
            waits
        );
        assert_eq!(connection.total_changes(), before);
        // The camp filter is exact: another Thread sees only its own newest Run,
        // so `camp_1`'s waiting Agents never leak into it.
        let elsewhere = active_run_wait_reasons(&connection, "camp_2").unwrap();
        assert_eq!(elsewhere.keys().cloned().collect::<Vec<_>>(), ["agent_5"]);
        assert_eq!(elsewhere["agent_5"].summary, "等待你批准：Run elsewhere");
    }
}

#[cfg(all(test, feature = "extended-tests"))]
mod read_tests {
    use super::*;
    use rusqlite::Connection;

    const THREAD: &str = "loomcamp_01h47kvsy5fk1shh6w1g60eecf";
    const OTHER: &str = "loomcamp_01h47kvsy5fk1shh6w1g60eecg";

    fn read_fixture() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(r#"
            CREATE TABLE camp(id TEXT, last_message_sequence INTEGER, deletion_operation_id TEXT);
            CREATE TABLE conversation(id TEXT PRIMARY KEY, agent_id TEXT, kind TEXT);
            CREATE TABLE camp_turn(id TEXT PRIMARY KEY, camp_id TEXT, trigger_type TEXT, trigger_id TEXT,
                UNIQUE(camp_id, trigger_type, trigger_id));
            CREATE TABLE agent_run(id TEXT PRIMARY KEY, camp_id TEXT, camp_turn_id TEXT, conversation_id TEXT,
                invocation_kind TEXT, execution_epoch INTEGER DEFAULT 1, status TEXT, wait_reason TEXT,
                last_error_code TEXT, manual_retry_allowed INTEGER NOT NULL DEFAULT 0,
                public_runtime_failure_json TEXT, terminal_reason_code TEXT,
                created_at TEXT DEFAULT '2026-10-03T12:00:00Z', started_at TEXT, ended_at TEXT, cancel_requested_at TEXT);
            CREATE INDEX agent_run_camp_delete_idx ON agent_run(camp_id, id) WHERE camp_id IS NOT NULL;
            CREATE INDEX agent_run_a2a_turn_idx ON agent_run(camp_turn_id, invocation_kind, created_at);
            CREATE TABLE context_manifest(id TEXT, agent_run_id TEXT, global_public_message_boundary INTEGER, history_fence_version INTEGER);
            CREATE TABLE agent_run_input(agent_run_id TEXT, ordinal INTEGER, message_id TEXT);
            CREATE TABLE camp_message_delivery(camp_id TEXT, recipient_agent_id TEXT, status TEXT,
                queue_sequence INTEGER, created_at TEXT, message_id TEXT, id TEXT PRIMARY KEY);
            CREATE TABLE camp_run_continuation(delivery_id TEXT PRIMARY KEY, source_agent_run_id TEXT);
            CREATE INDEX camp_message_delivery_waiting_idx
                ON camp_message_delivery(camp_id, recipient_agent_id, queue_sequence) WHERE status = 'waiting';
            CREATE TABLE camp_message(id TEXT, camp_id TEXT, sequence INTEGER, author_type TEXT DEFAULT 'user',
                author_id TEXT DEFAULT 'local_user', reply_to_camp_message_id TEXT, body TEXT DEFAULT 'STALE BODY',
                created_at TEXT DEFAULT '2026-10-03T12:00:00Z', tombstoned_at TEXT,
                recall_state TEXT DEFAULT 'closed', structured_content_json TEXT);
            INSERT INTO conversation VALUES ('public', 'agent_1', 'camp'), ('private', 'agent_1', 'single_chat');
            INSERT INTO context_manifest VALUES ('manifest', 'caller', 0, 1);
            ALTER TABLE context_manifest ADD COLUMN source_delivery_id TEXT;
            ALTER TABLE context_manifest ADD COLUMN created_at TEXT;
            ALTER TABLE context_manifest ADD COLUMN live_history_directory INTEGER NOT NULL DEFAULT 0;
            CREATE TABLE runtime_input_delivery(context_manifest_id TEXT, status TEXT);
            -- Read-only fact sources for the wait reason projection. These are
            -- fixture DDL, not a migration: every column already exists in the
            -- shipped schema.
            CREATE TABLE approval(id TEXT PRIMARY KEY, action_id TEXT, action_summary TEXT, status TEXT, requested_at TEXT);
            CREATE TABLE action_execution(id TEXT PRIMARY KEY, agent_run_id TEXT);
            CREATE TABLE runtime_delivery_checkpoint(id TEXT PRIMARY KEY, agent_run_id TEXT, status TEXT);
            CREATE TABLE execution_node(node_id TEXT PRIMARY KEY, role TEXT, session_opened_at TEXT,
                session_closed_at TEXT, revoked_at TEXT);
            CREATE TABLE agent_run_execution_target(agent_run_id TEXT PRIMARY KEY, node_id TEXT);
            CREATE TABLE member_execution_target(member_id TEXT PRIMARY KEY, node_id TEXT);
            CREATE TABLE camp_member(camp_id TEXT, agent_id TEXT, status TEXT,
                leave_requested_at TEXT);
        "#).unwrap();
        for agent_id in ["agent_1", "agent_2"] {
            connection
                .execute(
                    "INSERT INTO camp_member VALUES(?1,?2,'active',NULL)",
                    params![OTHER, agent_id],
                )
                .unwrap();
        }
        connection
    }

    // This fixture owns the read SQL/transaction seam; claim writes are covered by delivery_queue.
    #[test]
    fn public_scope_frozen_inputs_and_dynamic_queues_share_one_read_view() {
        let mut connection = read_fixture();
        for thread in [THREAD, OTHER] {
            connection
                .execute("INSERT INTO camp VALUES (?1, 10, NULL)", [thread])
                .unwrap();
        }
        connection
            .execute(
                "INSERT INTO camp_turn(id,camp_id) VALUES ('historical', ?1)",
                [THREAD],
            )
            .unwrap();
        for (id, thread, turn, conversation, kind, status) in [
            (
                "caller",
                Some(THREAD),
                Some("historical"),
                "public",
                "direct",
                "running",
            ),
            (
                "actual-queued",
                Some(THREAD),
                None,
                "public",
                "batch",
                "queued",
            ),
            ("waiting", Some(THREAD), None, "public", "direct", "waiting"),
            (
                "failed",
                None,
                Some("historical"),
                "public",
                "direct",
                "failed",
            ),
            (
                "private-kind",
                Some(THREAD),
                None,
                "public",
                "single_chat",
                "running",
            ),
            (
                "private-conversation",
                Some(THREAD),
                None,
                "private",
                "direct",
                "running",
            ),
            (
                "elsewhere",
                Some(OTHER),
                Some("historical"),
                "public",
                "direct",
                "running",
            ),
        ] {
            connection.execute("INSERT INTO agent_run(id,camp_id,camp_turn_id,conversation_id,invocation_kind,status) VALUES(?1,?2,?3,?4,?5,?6)", params![id,thread,turn,conversation,kind,status]).unwrap();
        }
        for (id, sequence) in [("first", 1), ("anchor", 2), ("q1", 3), ("q2", 4), ("q3", 5)] {
            connection.execute("INSERT INTO camp_message(id,camp_id,sequence,structured_content_json) VALUES(?1,?2,?3,?4)", params![id,THREAD,sequence, json!([{"kind":"text","text": id}]).to_string()]).unwrap();
        }
        // Insertion order and anchor cannot replace the frozen ordinal.
        connection.execute_batch("INSERT INTO agent_run_input VALUES ('actual-queued',1,'anchor'),('actual-queued',0,'first');").unwrap();
        for (id, sequence) in [("q1", 3), ("q2", 4), ("q3", 5)] {
            connection.execute("INSERT INTO camp_message_delivery(camp_id,recipient_agent_id,status,queue_sequence,created_at,message_id) VALUES(?1,'agent_1','waiting',?2,'2026-10-03T13:00:00Z',?3)", params![THREAD,sequence,id]).unwrap();
        }
        let run = AuthenticatedTeamToolRun {
            camp_id: THREAD.into(),
            agent_id: "agent_1".into(),
            agent_run_id: "caller".into(),
            execution_epoch: 1,
        };
        let read = |connection: &mut Connection, input: ThreadRunsInput| {
            let tx = connection.transaction().unwrap();
            let before = tx.total_changes();
            let result = read_transaction(&tx, &run, &input);
            assert_eq!(
                tx.total_changes(),
                before,
                "query must not mutate business data"
            );
            if let Ok(result) = &result {
                crate::builtin_tool_cli_output::validate_schema(result, &output_schema()).unwrap();
            }
            tx.commit().unwrap();
            result
        };
        let all = read(&mut connection, ThreadRunsInput::default()).unwrap();
        assert_eq!(all["items"].as_array().unwrap().len(), 5);
        assert_eq!(all["items"][0]["agentRunId"], Value::Null);
        assert_eq!(all["items"][0]["messageCount"], 3);
        assert_eq!(all["items"][0]["messagePreview"]["text"], "q1");
        let actual = all["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["agentRunId"] == "actual-queued")
            .unwrap();
        assert_eq!(actual["messageCount"], 2);
        assert_eq!(actual["messagePreview"]["messageId"], "first");
        assert!(
            all["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(
                    |item| item["agentRunId"] != "actual-queued" && !item["agentRunId"].is_null()
                )
                .all(|item| item["messageCount"].is_null() && item["messagePreview"].is_null())
        );
        let active = read(
            &mut connection,
            ThreadRunsInput {
                active: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(active["items"].as_array().unwrap().len(), 4);
        let queued = read(
            &mut connection,
            ThreadRunsInput {
                status: Some("queued".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(queued["items"].as_array().unwrap().len(), 2);
        let failed = read(
            &mut connection,
            ThreadRunsInput {
                status: Some("failed".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(failed["items"][0]["agentRunId"], "failed");
        let page = read(
            &mut connection,
            ThreadRunsInput {
                limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
        let cursor = page["nextCursor"].as_str().unwrap().to_owned();
        assert_eq!(page["items"][0]["messageCount"], 3);
        // Continuation requests count all original inputs, including repeated requests,
        // while the FIFO head still selects the first business message preview.
        connection.execute("INSERT INTO camp_message_delivery VALUES(?1,'agent_1','waiting',1,'2026-10-03T13:00:00Z',NULL,'continuation-a')", [THREAD]).unwrap();
        connection.execute("INSERT INTO camp_message_delivery VALUES(?1,'agent_1','waiting',2,'2026-10-03T13:00:00Z',NULL,'continuation-b')", [THREAD]).unwrap();
        connection.execute_batch("INSERT INTO camp_run_continuation VALUES ('continuation-a','actual-queued'),('continuation-b','actual-queued');").unwrap();
        let continued = read(&mut connection, ThreadRunsInput::default()).unwrap();
        assert_eq!(continued["items"][0]["messageCount"], 7);
        assert_eq!(
            continued["items"][0]["messagePreview"]["messageId"],
            "first"
        );
        // The queue vanishes between pages. Its cursor is still a value, not a row lookup.
        connection
            .execute("DELETE FROM camp_message_delivery", [])
            .unwrap();
        let tail = read(
            &mut connection,
            ThreadRunsInput {
                cursor: Some(cursor.clone()),
                active: Some(false),
                thread_id: Some(THREAD.into()),
                limit: Some(100),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(tail["items"].as_array().unwrap().len(), 4);
        assert_eq!(tail["hasMore"], false);
        assert!(
            read(
                &mut connection,
                ThreadRunsInput {
                    cursor: Some(cursor),
                    active: Some(true),
                    ..Default::default()
                }
            )
            .is_err()
        );
        for update in [
            "UPDATE camp_message SET recall_state='withdrawn' WHERE id='first'",
            "UPDATE camp_message SET recall_state='closed',tombstoned_at='now' WHERE id='first'",
            "DELETE FROM camp_message WHERE id='first'",
        ] {
            connection.execute(update, []).unwrap();
            let result = read(
                &mut connection,
                ThreadRunsInput {
                    status: Some("queued".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(result["items"][0]["messageCount"], 2);
            assert!(result["items"][0]["messagePreview"].is_null());
        }
        let other = read(
            &mut connection,
            ThreadRunsInput {
                thread_id: Some(OTHER.into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(other["items"][0]["agentRunId"], "elsewhere");
        connection
            .execute(
                "UPDATE camp SET deletion_operation_id='deleting' WHERE id=?1",
                [OTHER],
            )
            .unwrap();
        assert!(
            read(
                &mut connection,
                ThreadRunsInput {
                    thread_id: Some(OTHER.into()),
                    ..Default::default()
                }
            )
            .is_err()
        );
        connection
            .execute("DELETE FROM agent_run_input", [])
            .unwrap();
        assert!(
            read(
                &mut connection,
                ThreadRunsInput {
                    status: Some("queued".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn wait_reasons_are_recomputed_from_existing_rows_only() {
        let mut connection = read_fixture();
        connection
            .execute("INSERT INTO camp VALUES (?1, 10, NULL)", [THREAD])
            .unwrap();
        connection
            .execute(
                "INSERT INTO camp_turn(id,camp_id) VALUES ('historical', ?1)",
                [THREAD],
            )
            .unwrap();
        let insert_run = |connection: &Connection, id: &str, status: &str, wait: Option<&str>| {
            connection
                .execute(
                    "INSERT INTO agent_run(id,camp_id,camp_turn_id,conversation_id,invocation_kind,status,wait_reason)
                     VALUES(?1,?2,'historical','public','direct',?3,?4)",
                    params![id, THREAD, status, wait],
                )
                .unwrap();
        };
        insert_run(&connection, "caller", "running", None);
        insert_run(&connection, "approval-run", "waiting", Some("approval"));
        insert_run(&connection, "approval-settled", "waiting", Some("approval"));
        insert_run(
            &connection,
            "delivery-run",
            "waiting",
            Some("runtime_delivery"),
        );
        insert_run(
            &connection,
            "delivery-recovery-run",
            "waiting",
            Some("runtime_delivery_recovery"),
        );
        insert_run(
            &connection,
            "delivery-unknown-run",
            "waiting",
            Some("delivery_unknown"),
        );
        insert_run(
            &connection,
            "blocked-run",
            "waiting",
            Some("network_recovery_blocked"),
        );
        insert_run(
            &connection,
            "recovery-run",
            "waiting",
            Some("runtime_recovery"),
        );
        insert_run(
            &connection,
            "compaction-run",
            "waiting",
            Some("context_compaction"),
        );
        insert_run(&connection, "failed-run", "failed", None);
        insert_run(&connection, "remote-queued", "queued", None);
        insert_run(&connection, "remote-online", "queued", None);
        insert_run(&connection, "remote-revoked", "queued", None);
        insert_run(&connection, "local-queued", "queued", None);
        connection
            .execute_batch(
                "INSERT INTO action_execution VALUES ('approval-action','approval-run'),
                    ('settled-action','approval-settled');
                 INSERT INTO approval VALUES ('pending-approval','approval-action',
                    'Run git push origin main in /srv/app','pending','2026-10-03T12:00:00Z'),
                    ('settled-approval','settled-action','Run tests in /srv/app','approved','2026-10-03T12:00:00Z');
                 INSERT INTO runtime_delivery_checkpoint VALUES ('d1','delivery-run','pending'),
                    ('d2','delivery-run','pending'),('d3','delivery-run','failed'),
                    ('d4','delivery-recovery-run','delivering'),
                    ('d5','delivery-unknown-run','failed');
                 INSERT INTO execution_node VALUES
                    ('node-offline','remote','2026-10-03T10:00:00Z','2026-10-03T10:00:20Z',NULL),
                    ('node-online','remote','2026-10-03T10:00:00Z',NULL,NULL),
                    ('node-revoked','remote','2026-10-03T10:00:00Z',NULL,'2026-10-03T11:00:00Z');
                 INSERT INTO agent_run_execution_target VALUES
                    ('remote-queued','node-offline'),('remote-online','node-online'),
                    ('remote-revoked','node-revoked');",
            )
            .unwrap();
        let failure = json!({
            "runtimeKind": "codex-cli", "origin": "runtime", "phase": "execution",
            "code": "provider_error", "summary": "模型调用失败。", "detail": null,
            "retryable": true
        });
        connection
            .execute(
                "UPDATE agent_run SET public_runtime_failure_json = ?1, manual_retry_allowed = 1 WHERE id = 'failed-run'",
                [failure.to_string()],
            )
            .unwrap();
        // Unclaimed queued work: the member's own remote selection is the fact.
        for (agent, sequence) in [("agent_2", 2), ("agent_3", 3), ("agent_4", 4)] {
            connection
                .execute(
                    "INSERT INTO camp_message_delivery(camp_id,recipient_agent_id,status,queue_sequence,created_at,message_id,id)
                     VALUES(?1,?2,'waiting',?3,'2026-10-03T13:00:00Z',NULL,?4)",
                    params![THREAD, agent, sequence, format!("delivery-{agent}")],
                )
                .unwrap();
        }
        connection
            .execute_batch(
                "INSERT INTO member_execution_target VALUES ('agent_2','node-offline'),
                    ('agent_3','node-online');",
            )
            .unwrap();
        let run = AuthenticatedTeamToolRun {
            camp_id: THREAD.into(),
            agent_id: "agent_1".into(),
            agent_run_id: "caller".into(),
            execution_epoch: 1,
        };
        let tx = connection.transaction().unwrap();
        let before = tx.total_changes();
        let result = read_transaction(&tx, &run, &ThreadRunsInput::default()).unwrap();
        assert_eq!(
            tx.total_changes(),
            before,
            "query must not mutate business data"
        );
        crate::builtin_tool_cli_output::validate_schema(&result, &output_schema()).unwrap();
        tx.commit().unwrap();
        let items = result["items"].as_array().unwrap();
        let by_run = |id: &str| {
            items.iter().find(|item| item["agentRunId"] == id).unwrap()["waitReason"].clone()
        };
        let unclaimed = |agent: &str| {
            items
                .iter()
                .find(|item| item["agentId"] == agent && item["agentRunId"].is_null())
                .unwrap()["waitReason"]
                .clone()
        };
        let approval = by_run("approval-run");
        assert_eq!(approval["kind"], "user_approval");
        assert_eq!(
            approval["summary"],
            "等待你批准：Run git push origin main in /srv/app"
        );
        assert_eq!(approval["recovery"], "approve");
        assert_eq!(approval.as_object().unwrap().len(), 3);
        // The same Wait Reason without a pending approval proves nothing.
        assert_eq!(by_run("approval-settled"), Value::Null);
        let delivery = by_run("delivery-run");
        assert_eq!(delivery["kind"], "gateway");
        assert_eq!(
            delivery["summary"],
            "运行时投递待确认（待投递 2 项，失败 1 项）。"
        );
        assert_eq!(delivery["recovery"], "inspect");
        let recovery = by_run("delivery-recovery-run");
        assert_eq!(recovery["summary"], "运行时投递恢复中（待投递 1 项）。");
        assert!(recovery.get("recovery").is_none());
        assert_eq!(by_run("delivery-unknown-run")["kind"], "gateway");
        assert_eq!(by_run("delivery-unknown-run")["recovery"], "inspect");
        assert_eq!(by_run("blocked-run")["kind"], "error");
        assert_eq!(by_run("blocked-run")["recovery"], "inspect");
        let failed = by_run("failed-run");
        assert_eq!(failed["kind"], "error");
        assert_eq!(failed["summary"], "模型调用失败。");
        assert_eq!(failed["recovery"], "retry");
        // Existing recovery reasons stay unclassified instead of being guessed.
        for id in ["recovery-run", "compaction-run", "caller"] {
            assert_eq!(by_run(id), Value::Null, "{id}");
        }
        let remote = by_run("remote-queued");
        assert_eq!(remote["kind"], "remote_node");
        assert_eq!(
            remote["summary"],
            "远程节点 node-offline 离线，等待上线后执行。"
        );
        assert!(remote.get("recovery").is_none());
        // An online or revoked target, and a local Run, publish no remote cause.
        for id in ["remote-online", "remote-revoked", "local-queued"] {
            assert_eq!(by_run(id), Value::Null, "{id}");
        }
        let queued = unclaimed("agent_2");
        assert_eq!(queued["kind"], "remote_node");
        assert_eq!(
            queued["summary"],
            "远程节点 node-offline 离线，等待上线后执行。"
        );
        assert_eq!(unclaimed("agent_3"), Value::Null);
        assert_eq!(unclaimed("agent_4"), Value::Null);
        // The same facts, read again, produce the same projection: nothing above
        // wrote a wait reason anywhere.
        let tx = connection.transaction().unwrap();
        let again = read_transaction(&tx, &run, &ThreadRunsInput::default()).unwrap();
        crate::builtin_tool_cli_output::validate_schema(&again, &output_schema()).unwrap();
        tx.commit().unwrap();
        assert_eq!(again["items"], result["items"]);
    }

    #[test]
    fn candidate_pages_bound_materialization_and_use_thread_indexes() {
        let mut connection = read_fixture();
        connection
            .execute(
                "INSERT INTO camp_turn(id,camp_id) VALUES ('historical', ?1)",
                [THREAD],
            )
            .unwrap();
        // 50k public Runs, half with each ownership form. Adjacent Runs share an
        // instant, while the four timestamp spellings disagree lexicographically.
        connection.execute(r#"
            WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 50000)
            INSERT INTO agent_run(id,camp_id,camp_turn_id,conversation_id,invocation_kind,status,created_at)
            SELECT printf('run-%05d',n), CASE WHEN n % 2 = 0 THEN ?1 END,
                   CASE WHEN n % 2 = 1 THEN 'historical' END, 'public', 'direct', 'succeeded',
                   CASE n % 4
                       WHEN 0 THEN printf('2026-10-03T12:00:00.%09dZ',n/2)
                       WHEN 1 THEN printf('2026-10-03T20:00:00.%09d+08:00',n/2)
                       WHEN 2 THEN printf('2026-10-03 12:00:00.%09d',n/2)
                       ELSE printf('2026-10-03T07:00:00.%09d-05:00',n/2)
                   END
            FROM numbers
        "#, [THREAD]).unwrap();
        // An equally long unrelated Thread must not join the candidate scan.
        connection.execute(r#"
            INSERT INTO agent_run(id,camp_id,conversation_id,invocation_kind,status,created_at)
            SELECT 'other-' || id, ?1, conversation_id, invocation_kind,status,created_at FROM agent_run
        "#, [OTHER]).unwrap();
        connection.execute(r#"
            WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 2000)
            INSERT INTO camp_message_delivery(camp_id,recipient_agent_id,status,queue_sequence,created_at,message_id)
            SELECT ?1, CASE WHEN n % 2 = 0 THEN 'agent_1' ELSE 'agent_2' END, 'waiting', n,
                   '2026-10-03T12:00:00.000025000Z', printf('message-%d', n) FROM numbers
        "#, [THREAD]).unwrap();
        let tx = connection.transaction().unwrap();
        let filter = Filter {
            thread_id: THREAD.into(),
            agent_id: None,
            active: false,
            status: None,
        };
        let before = tx.total_changes();
        // Exercise SQL's returned-candidate boundary, before public projection or
        // Rust truncation. The previous all-candidate query returned 50,002 here.
        let page = candidates(&tx, &filter, None, 21).unwrap();
        assert_eq!(page.len(), 21);
        assert_eq!(page[0].run_id.as_deref(), Some("run-50000"));
        assert_eq!(page[1].agent_id, "agent_2");
        assert_eq!(page[2].agent_id, "agent_1");
        for (queue, first) in [(&page[1], "message-1"), (&page[2], "message-2")] {
            assert!(queue.run_id.is_none());
            assert_eq!(queue.count, Some(1000));
            assert_eq!(queue.first_message.as_deref(), Some(first));
        }
        for (row, n) in page[3..].iter().zip((49982..=49999).rev()) {
            assert_eq!(row.run_id.as_deref(), Some(format!("run-{n:05}").as_str()));
        }
        // Both source identities at the same instant must survive page seams;
        // changing page size does not change the order or duplicate the last row.
        for (after, expected) in [
            (&page[0].key, (0, "agent_2")),
            (&page[1].key, (0, "agent_1")),
            (&page[2].key, (1, "run-49999")),
            (&page[19].key, (1, "run-49982")),
        ] {
            let next = candidates(&tx, &filter, Some(after), 2).unwrap();
            assert_eq!(next.len(), 2);
            assert_eq!(next[0].key.identity, (expected.0, expected.1.into()));
            assert!(next.iter().all(|row| row.key < *after));
        }
        let deep = SortKey {
            created_at: parse_timestamp("2026-10-03T12:00:00.000005000Z").unwrap(),
            identity: (1, "run-10000".into()),
        };
        let page = candidates(&tx, &filter, Some(&deep), 21).unwrap();
        assert_eq!(page.len(), 21);
        for (row, n) in page.iter().zip((9979..=9999).rev()) {
            assert_eq!(row.run_id.as_deref(), Some(format!("run-{n:05}").as_str()));
        }
        let first = SortKey {
            created_at: parse_timestamp("2026-10-03T12:00:00Z").unwrap(),
            identity: (1, "run-00001".into()),
        };
        assert!(
            candidates(&tx, &filter, Some(&first), 21)
                .unwrap()
                .is_empty()
        );
        let agent_filter = Filter {
            agent_id: Some("agent_1".into()),
            active: true,
            ..filter
        };
        let queues = candidates(&tx, &agent_filter, None, 2).unwrap();
        assert_eq!(queues.len(), 1);
        assert_eq!(queues[0].count, Some(1000));

        // Verify access paths against production index definitions. Timestamp
        // sorting remains proportional to matching history; do not claim O(limit).
        let plan = tx
            .prepare(&format!("EXPLAIN QUERY PLAN {CANDIDATES_SQL}"))
            .unwrap()
            .query_map(
                params![
                    THREAD,
                    None::<String>,
                    None::<String>,
                    false,
                    None::<Vec<u8>>,
                    None::<u8>,
                    None::<String>,
                    21
                ],
                |row| row.get::<_, String>(3),
            )
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("SEARCH r USING INDEX agent_run_camp_delete_idx (camp_id=?)"),
            "{plan}"
        );
        assert!(
            plan.contains("SEARCH r USING INDEX agent_run_a2a_turn_idx (camp_turn_id=?)"),
            "{plan}"
        );
        assert!(plan.contains("SEARCH camp_message_delivery USING INDEX camp_message_delivery_waiting_idx (camp_id=?)"), "{plan}");
        assert!(plan.contains("SEARCH delivery USING INDEX camp_message_delivery_waiting_idx (camp_id=? AND recipient_agent_id=? AND queue_sequence=?)"), "{plan}");
        assert!(!plan.contains("SCAN r"), "{plan}");
        assert_eq!(tx.total_changes(), before);
    }
}
