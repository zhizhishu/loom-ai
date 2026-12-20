use std::sync::OnceLock;

use anyhow::{Result, bail};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    automation::{
        AUTOMATION_CLOSE_TOOL_NAME, AUTOMATION_CREATE_TOOL_NAME, AUTOMATION_DELETE_TOOL_NAME,
        AUTOMATION_GET_TOOL_NAME, AUTOMATION_LIST_TOOL_NAME, AUTOMATION_RUN_TOOL_NAME,
        AUTOMATION_UPDATE_TOOL_NAME, AutomationCreateToolInput, AutomationGetToolInput,
        AutomationListToolInput, AutomationRunToolInput, AutomationUpdateToolInput,
        AutomationVersionedToolInput,
    },
    builtin_tool_cli_output::validate_schema,
    camp_history::{
        CAMP_LIST_TOOL_NAME, CAMP_READ_TOOL_NAME, CAMP_SEARCH_TOOL_NAME, HISTORY_SEARCH_TOOL_NAME,
        HistorySearchInput, ThreadHistoryService, ThreadListInput, ThreadReadInput,
        ThreadSearchInput,
    },
    camp_message_send_teaching::CAMP_MESSAGE_SEND_SUMMARY,
    member_studio::{MEMBER_CREATE_TOOL_NAME, MemberCreateInput, member_create_input_schema},
    member_tool::*,
    memory_retrieval::{
        MEMORY_READ_TOOL_NAME, MEMORY_SEARCH_TOOL_NAME, MEMORY_VIEW_TOOL_NAME, MemoryReadInput,
        MemoryRetrievalService, MemorySearchInput, MemoryViewInput,
    },
    memory_tool::{MEMORY_WRITE_TOOL_NAME, MemoryToolService, MemoryWriteToolInput},
    message_delivery::CAMP_MESSAGE_SEND_TOOL_NAME,
    single_chat::{SINGLE_CHAT_HISTORY_TOOL_NAME, SingleChatHistoryInput, SingleChatService},
    team_tool::{
        TEAM_CREATE_TASK_TOOL_NAME, TEAM_GET_TASK_TOOL_NAME, TEAM_LIST_TASKS_TOOL_NAME,
        TEAM_UPDATE_TASK_TOOL_NAME, TeamCreateTaskInput, TeamGetTaskInput, TeamListTasksInput,
        TeamToolService, TeamUpdateTaskInput, ThreadMessageSendInput,
    },
};

pub fn validate_builtin_tool_input(canonical_name: &str, input: &Value) -> Result<()> {
    let canonical_name = crate::thread_compat::canonical_operation(canonical_name);
    let input = crate::thread_compat::normalize_builtin_input(canonical_name, input.clone())?;
    let input = &crate::member_studio::normalize_identity_tool_input(canonical_name, input)?;
    let definition = builtin_tool_definitions()
        .iter()
        .find(|definition| definition["name"].as_str() == Some(canonical_name))
        .ok_or_else(|| anyhow::anyhow!("unknown built-in operation: {canonical_name}"))?;
    // The retired association is accepted only at the compatibility boundary.
    // Keep the original request for digest/replay; validate the current public shape.
    let mut public_input = input.clone();
    if canonical_name == CAMP_MESSAGE_SEND_TOOL_NAME {
        if let Some(object) = public_input.as_object_mut() {
            if let Some(task_id) = object.remove("taskId") {
                anyhow::ensure!(
                    task_id.is_null() || task_id.as_str().is_some_and(|value| !value.is_empty()),
                    "legacy taskId must be null or a nonempty string"
                );
            }
        }
    }
    validate_schema(&public_input, &definition["inputSchema"])
        .map_err(|_| anyhow::anyhow!("{canonical_name} input does not match its schema"))?;
    if canonical_name == crate::thread_runs::THREAD_RUNS_TOOL_NAME {
        return serde_json::from_value::<crate::thread_runs::ThreadRunsInput>(input.clone())?
            .validate();
    }
    if canonical_name == MEMBER_UPDATE_TOOL_NAME {
        return serde_json::from_value::<MemberUpdateInput>(input.clone())?.validate();
    }
    if canonical_name == "loom.workspace.run" {
        let args = input.get("args").and_then(Value::as_array);
        anyhow::ensure!(
            match input["toolId"].as_str() {
                Some("git.status") => args.is_none_or(|args| args.is_empty()),
                Some("shell.command") => args.is_some_and(|args| args.len() == 1
                    && args[0]
                        .as_str()
                        .is_some_and(|text| !text.trim().is_empty() && !text.contains('\0'))),
                _ => false,
            },
            "workspace command arguments are invalid"
        );
    }
    if canonical_name == LOOM_SUBAGENT_RUN_TOOL_NAME {
        // `Option` would otherwise coerce an explicit JSON `null` into "omitted"; the contract
        // wants the key absent, so a caller can never name a bound — or a mode — as null. The byte
        // bounds and the non-whitespace task rule are the part of this contract JSON Schema cannot
        // express; the two-value mode rule is stated here once for the schema and the parser.
        for key in ["mode", "focus", "timeoutSeconds", "maxSummaryChars"] {
            anyhow::ensure!(
                input.get(key).is_none_or(|value| !value.is_null()),
                "{canonical_name} input does not match its schema"
            );
        }
        return serde_json::from_value::<LoomSubagentRunInput>(input.clone())
            .map_err(anyhow::Error::from)
            .and_then(|input| input.validate())
            .map_err(|_| anyhow::anyhow!("{canonical_name} input does not match its schema"));
    }
    let valid = match canonical_name {
        "loom.workspace.list"
        | "loom.workspace.read"
        | "loom.workspace.write"
        | "loom.workspace.run"
        | "loom.workspace.poll"
        | "loom.workspace.cancel" => Ok(()),
        MEMBER_LIST_TOOL_NAME => Ok(()),
        MEMBER_GET_TOOL_NAME => serde_json::from_value::<MemberGetInput>(input.clone()).map(|_| ()),
        CAMP_MESSAGE_SEND_TOOL_NAME => {
            serde_json::from_value::<ThreadMessageSendInput>(input.clone()).map(|_| ())
        }
        MEMBER_CREATE_TOOL_NAME => {
            serde_json::from_value::<MemberCreateInput>(input.clone()).map(|_| ())
        }
        TEAM_CREATE_TASK_TOOL_NAME => {
            serde_json::from_value::<TeamCreateTaskInput>(input.clone()).map(|_| ())
        }
        TEAM_GET_TASK_TOOL_NAME => {
            serde_json::from_value::<TeamGetTaskInput>(input.clone()).map(|_| ())
        }
        TEAM_UPDATE_TASK_TOOL_NAME => {
            serde_json::from_value::<TeamUpdateTaskInput>(input.clone()).map(|_| ())
        }
        TEAM_LIST_TASKS_TOOL_NAME => {
            serde_json::from_value::<TeamListTasksInput>(input.clone()).map(|_| ())
        }
        CAMP_LIST_TOOL_NAME => serde_json::from_value::<ThreadListInput>(input.clone()).map(|_| ()),
        CAMP_SEARCH_TOOL_NAME => {
            serde_json::from_value::<ThreadSearchInput>(input.clone()).map(|_| ())
        }
        HISTORY_SEARCH_TOOL_NAME => {
            serde_json::from_value::<HistorySearchInput>(input.clone()).map(|_| ())
        }
        CAMP_READ_TOOL_NAME => serde_json::from_value::<ThreadReadInput>(input.clone()).map(|_| ()),
        SINGLE_CHAT_HISTORY_TOOL_NAME => {
            serde_json::from_value::<SingleChatHistoryInput>(input.clone()).map(|_| ())
        }
        MEMORY_SEARCH_TOOL_NAME => {
            serde_json::from_value::<MemorySearchInput>(input.clone()).map(|_| ())
        }
        MEMORY_READ_TOOL_NAME => {
            serde_json::from_value::<MemoryReadInput>(input.clone()).map(|_| ())
        }
        MEMORY_VIEW_TOOL_NAME => {
            serde_json::from_value::<MemoryViewInput>(input.clone()).map(|_| ())
        }
        MEMORY_WRITE_TOOL_NAME => {
            serde_json::from_value::<MemoryWriteToolInput>(input.clone()).map(|_| ())
        }
        "mission.list" => {
            serde_json::from_value::<crate::mission::MissionListInput>(input.clone()).map(|_| ())
        }
        "mission.get" => {
            serde_json::from_value::<crate::mission::MissionGetInput>(input.clone()).map(|_| ())
        }
        "mission.update" => {
            serde_json::from_value::<crate::mission::MissionUpdateInput>(input.clone()).map(|_| ())
        }
        "mission.status" => {
            serde_json::from_value::<crate::mission::MissionStatusInput>(input.clone()).map(|_| ())
        }
        AUTOMATION_LIST_TOOL_NAME => {
            serde_json::from_value::<AutomationListToolInput>(input.clone()).map(|_| ())
        }
        AUTOMATION_GET_TOOL_NAME => {
            serde_json::from_value::<AutomationGetToolInput>(input.clone()).map(|_| ())
        }
        AUTOMATION_CREATE_TOOL_NAME => {
            serde_json::from_value::<AutomationCreateToolInput>(input.clone()).map(|_| ())
        }
        AUTOMATION_RUN_TOOL_NAME => {
            serde_json::from_value::<AutomationRunToolInput>(input.clone()).map(|_| ())
        }
        AUTOMATION_CLOSE_TOOL_NAME | AUTOMATION_DELETE_TOOL_NAME => {
            serde_json::from_value::<AutomationVersionedToolInput>(input.clone()).map(|_| ())
        }
        AUTOMATION_UPDATE_TOOL_NAME => {
            serde_json::from_value::<AutomationUpdateToolInput>(input.clone()).map(|_| ())
        }
        // The three managed share-page operations are admitted exactly like the workspace ones: the
        // closed camelCase shape above is the whole contract, and `application::share_page` re-reads
        // the same fields with `deny_unknown_fields` before it touches the staged page.
        "share.page.request" | "share.page.confirm" | "share.page.cancel" => Ok(()),
        LOOM_SUBAGENT_RUN_TOOL_NAME => Ok(()),
        name if crate::loom_tool::is_loom_tool(name) => {
            return crate::loom_tool::validate_input(name, input);
        }
        _ => bail!("unknown built-in operation: {canonical_name}"),
    };
    valid.map_err(|_| anyhow::anyhow!("{canonical_name} input does not match its schema"))
}

/// The one managed child-agent operation. Core mints the child call identity; the model supplies
/// only the task text, the mode and two optional bounds that may narrow, never widen, the defaults.
pub const LOOM_SUBAGENT_RUN_TOOL_NAME: &str = "loom.subagent.run";
pub const LOOM_SUBAGENT_TASK_MAX_BYTES: usize = 16_384;
pub const LOOM_SUBAGENT_FOCUS_MAX_BYTES: usize = 4_096;
pub const LOOM_SUBAGENT_TIMEOUT_SECONDS_MAX: u32 = 120;
pub const LOOM_SUBAGENT_SUMMARY_CHARS_MAX: u32 = 8_192;
/// The child summary budget in UTF-8 bytes, independent of the caller's `maxSummaryChars`.
pub const LOOM_SUBAGENT_SUMMARY_MAX_BYTES: usize = 8_192;
/// The two child modes, in schema order. These strings ARE the wire names: they are exactly the
/// `snake_case` serde names of [`LoomSubagentMode`], and the only two values the input schema's
/// `enum` admits.
pub const LOOM_SUBAGENT_MODE_READ_ONLY: &str = "read_only";
pub const LOOM_SUBAGENT_MODE_WORKTREE_WRITE: &str = "worktree_write";
pub const LOOM_SUBAGENT_MODES: [&str; 2] = [
    LOOM_SUBAGENT_MODE_READ_ONLY,
    LOOM_SUBAGENT_MODE_WORKTREE_WRITE,
];
/// The child-worktree evidence bounds, shared by the schema and by whatever fills the document, so a
/// parent never receives an unbounded list or an unbounded diff text.
pub const LOOM_SUBAGENT_WORKTREE_CHANGED_FILES_MAX: usize = 256;
pub const LOOM_SUBAGENT_WORKTREE_DIFF_SUMMARY_CHARS_MAX: u32 = 4_096;
/// Every `cleanupStatus` value, in schema order. The schema's `enum` and whatever emits the
/// document read this one list, so Core can never emit a status its own schema refuses.
pub const LOOM_SUBAGENT_CLEANUP_STATUSES: [&str; 3] = ["retained", "removed", "cleanup_failed"];

/// The child mode one `loom.subagent.run` call names.
///
/// `ReadOnly` is the shipped default and the only mode an omitted `mode` selects; `WorktreeWrite`
/// lets the child write inside one fresh child worktree. The caller never supplies an identity, a
/// path, a branch or a deadline — only this word — and Core mints everything else. This is the one
/// shared definition of that word: `pi::subagent` reuses it instead of keeping a second enum.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoomSubagentMode {
    #[default]
    ReadOnly,
    WorktreeWrite,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoomSubagentRunInput {
    /// The child mode. Absence is `read_only`; an explicit `null`, an unknown string or a non-string
    /// is a deserialize error before this struct exists, so a caller can never fall back to the
    /// default by naming a mode Core does not know.
    #[serde(default)]
    pub mode: LoomSubagentMode,
    pub task: String,
    #[serde(default)]
    pub focus: Option<String>,
    #[serde(default)]
    pub timeout_seconds: Option<u32>,
    #[serde(default)]
    pub max_summary_chars: Option<u32>,
}

impl LoomSubagentRunInput {
    /// The JSON Schema can bound code points but not UTF-8 bytes, so the byte bounds and the
    /// "not only whitespace" rule are enforced here, on the exact value the CLI sent.
    pub fn validate(&self) -> Result<()> {
        anyhow::ensure!(
            !self.task.trim().is_empty(),
            "subagent task must contain non-whitespace text"
        );
        anyhow::ensure!(
            self.task.len() <= LOOM_SUBAGENT_TASK_MAX_BYTES,
            "subagent task exceeds its UTF-8 byte bound"
        );
        if let Some(focus) = &self.focus {
            anyhow::ensure!(
                focus.len() <= LOOM_SUBAGENT_FOCUS_MAX_BYTES,
                "subagent focus exceeds its UTF-8 byte bound"
            );
        }
        if let Some(timeout) = self.timeout_seconds {
            anyhow::ensure!(
                (1..=LOOM_SUBAGENT_TIMEOUT_SECONDS_MAX).contains(&timeout),
                "subagent timeoutSeconds is out of range"
            );
        }
        if let Some(chars) = self.max_summary_chars {
            anyhow::ensure!(
                (1..=LOOM_SUBAGENT_SUMMARY_CHARS_MAX).contains(&chars),
                "subagent maxSummaryChars is out of range"
            );
        }
        Ok(())
    }
}

/// The closed output contract of `loom.subagent.run`: a completed, failed, cancelled, timed-out or
/// budget-exhausted child still returns exactly one document; `Err` alone means no child ran.
/// `artifactRef` is `null` for a `read_only` child (the shipped document, unchanged), the closed
/// child-worktree evidence object for a `worktree_write` child, and may later be a bounded string.
fn loom_subagent_run_definition() -> Value {
    json!({
        "name": LOOM_SUBAGENT_RUN_TOOL_NAME,
        "title": "Run one bounded child agent",
        "description": "Run one bounded child of this Run for research, summarization or one isolated edit. The default mode read_only inherits this Run's workspace boundary and can only read: it cannot write files, run workspace commands, message, or claim work. The optional mode worktree_write instead writes only inside one fresh child worktree, and Core refuses it unless this Run holds a live fenced write claim. One call is synchronous and may take up to 120 seconds; timeoutSeconds and maxSummaryChars may only narrow their defaults. Core chooses the child's identity, worktree, branch and model; the task never names them. Inspect status before acting on the summary: failed, cancelled, timed_out and budget_exceeded are real outcomes, and a call without a result is unknown rather than retryable.",
        "inputSchema": {
            "type": "object", "additionalProperties": false, "required": ["task"],
            "properties": {
                "mode": {"type": "string", "enum": LOOM_SUBAGENT_MODES, "default": LOOM_SUBAGENT_MODE_READ_ONLY, "description": "read_only (the default) lets the child read only. worktree_write lets it write inside one fresh child worktree and returns that worktree as artifactRef; Core refuses it without this Run's live fenced write claim."},
                "task": {"type": "string", "minLength": 1, "maxLength": 16384},
                "focus": {"type": "string", "maxLength": 4096},
                "timeoutSeconds": {"type": "integer", "minimum": 1, "maximum": 120},
                "maxSummaryChars": {"type": "integer", "minimum": 1, "maximum": 8192}
            }
        },
        "outputSchema": {
            "type": "object", "additionalProperties": false,
            "required": ["childCallId", "status", "summary", "usage", "artifactRef"],
            "properties": {
                "childCallId": {"type": "string", "minLength": 1, "maxLength": 128},
                "status": {"type": "string", "enum": ["completed", "failed", "cancelled", "timed_out", "budget_exceeded"]},
                "summary": {"type": "string", "maxLength": 8192},
                "usage": {
                    "type": "object", "additionalProperties": false,
                    "required": ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd", "contextTokens", "turns"],
                    "properties": {
                        "inputTokens": {"type": "number", "minimum": 0, "default": 0},
                        "outputTokens": {"type": "number", "minimum": 0, "default": 0},
                        "cacheReadTokens": {"type": "number", "minimum": 0, "default": 0},
                        "cacheWriteTokens": {"type": "number", "minimum": 0, "default": 0},
                        "costUsd": {"type": "number", "minimum": 0, "default": 0},
                        "contextTokens": {"type": "number", "minimum": 0, "default": 0},
                        "turns": {"type": "number", "minimum": 0, "default": 0}
                    }
                },
                "artifactRef": {"oneOf": [
                    {"type": "null"},
                    {"type": "string", "minLength": 1, "maxLength": 128},
                    loom_subagent_worktree_evidence_schema()
                ]}
            }
        }
    })
}

/// The closed child-worktree evidence object a `worktree_write` child reports in `artifactRef`.
///
/// It is only ever reached from the `artifactRef` union above: a `read_only` child reports `null`
/// instead of an empty object, so the absence of a worktree is expressed as `null`, never as a
/// partially filled evidence document. `baseSha` is bounded by length only — the selected validator
/// does not implement `pattern` — and Core fills it from Git, never from child text.
///
/// `patchPath` and `patchSha256` are the exported result patch of this child tree: the managed
/// `.patch` file a person reviews and the SHA-256 of its exact bytes. They are nullable but always
/// present, because "this child changed nothing" is one value (`null` twice), never a missing key —
/// so a parent can never confuse an absent field with an empty result.
fn loom_subagent_worktree_evidence_schema() -> Value {
    json!({
        "type": "object", "additionalProperties": false,
        "required": [
            "mode", "worktreePath", "branchOrRef", "baseSha", "changedFiles",
            "diffSummary", "cleanupStatus", "patchPath", "patchSha256"
        ],
        "properties": {
            "mode": {"const": LOOM_SUBAGENT_MODE_WORKTREE_WRITE},
            "worktreePath": {"type": "string", "minLength": 1, "maxLength": 1024},
            "branchOrRef": {"type": "string", "minLength": 1, "maxLength": 256},
            "baseSha": {"type": "string", "minLength": 7, "maxLength": 64},
            "changedFiles": {
                "type": "array",
                "maxItems": LOOM_SUBAGENT_WORKTREE_CHANGED_FILES_MAX,
                "uniqueItems": true,
                "items": {"type": "string", "minLength": 1, "maxLength": 512}
            },
            "diffSummary": {
                "type": "string",
                "maxLength": LOOM_SUBAGENT_WORKTREE_DIFF_SUMMARY_CHARS_MAX
            },
            "cleanupStatus": {"type": "string", "enum": LOOM_SUBAGENT_CLEANUP_STATUSES},
            "patchPath": {"type": ["string", "null"], "minLength": 1, "maxLength": 1024},
            "patchSha256": {"type": ["string", "null"], "minLength": 64, "maxLength": 64}
        }
    })
}

fn camp_list_success_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["threads", "truncated"],
        "properties": {
            "threads": {
                "type": "array", "maxItems": 50,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["threadId", "title", "lastVisibleActivityAt"],
                    "properties": {
                        "threadId": {"type": "string"},
                        "title": {"type": "string"},
                        "lastVisibleActivityAt": {"type": "string", "format": "date-time"}
                    }
                }
            },
            "truncated": {"type": "boolean"}
        }
    })
}

fn camp_search_success_schema(include_camp_title: bool) -> Value {
    let mut schema = legacy_camp_search_success_schema(include_camp_title);
    let item = &mut schema["properties"]["results"]["items"];
    *item = message_sender_schema(item.take());
    schema
}

pub(crate) fn legacy_camp_search_success_schema(include_camp_title: bool) -> Value {
    let max_items = if include_camp_title { 30 } else { 20 };
    let mut result_properties = json!({
        "threadId": {"type": "string"},
        "messageId": {"type": "string"},
        "sequence": {"type": "integer", "minimum": 1},
        "authorType": {"type": "string"},
        "authorId": {"type": "string"},
        "anchorMessageId": {"type": ["string", "null"]},
        "createdAt": {"type": "string", "format": "date-time"},
        "snippet": {"type": "string", "maxLength": 200},
        "quotes": crate::message_quote::model_quotes_schema("thread_messages")
    });
    let mut required = vec![
        "threadId",
        "messageId",
        "sequence",
        "authorType",
        "authorId",
        "anchorMessageId",
        "createdAt",
        "snippet",
    ];
    if include_camp_title {
        result_properties["threadTitle"] = json!({"type": "string"});
        required.push("threadTitle");
    }
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["results", "truncated", "searchIncomplete"],
        "properties": {
            "results": {
                "type": "array", "maxItems": max_items,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": required,
                    "properties": result_properties
                }
            },
            "truncated": {"type": "boolean"},
            "searchIncomplete": {"type": "boolean"}
        }
    })
}

// Each sender variant owns a complete, closed normal message shape. Quote authors
// are independent snapshots and are deliberately left untouched.
fn message_sender_schema(mut legacy: Value) -> Value {
    let properties = legacy["properties"]
        .as_object_mut()
        .expect("message properties");
    properties.remove("authorType");
    properties.remove("authorId");
    let required = legacy["required"]
        .as_array_mut()
        .expect("message required fields");
    required.retain(|field| field != "authorType" && field != "authorId");
    required.extend([json!("senderType"), json!("senderId")]);
    let variants = ["agent", "user", "system"].map(|kind| {
        let mut variant = legacy.clone();
        variant["properties"]["senderType"] = json!({"const": kind});
        variant["properties"]["senderId"] = if kind == "agent" {
            json!({"type":"string"})
        } else {
            json!({"const":kind})
        };
        if kind != "user" {
            variant["required"]
                .as_array_mut()
                .unwrap()
                .push(json!("senderName"));
            variant["properties"]["senderName"] = json!({"type":["string", "null"], "description":"Display name at projection time, or null if unavailable. Not routing or authorization identity."});
        }
        variant
    });
    json!({"oneOf": variants})
}

fn message_mentions_schema(legacy: bool) -> Value {
    if legacy {
        return json!({
            "type": "object", "additionalProperties": false,
            "required": ["effectiveAgentRecipients", "mentionsCurrentUser"],
            "properties": {
                "effectiveAgentRecipients": {"type":"array", "maxItems":16, "uniqueItems":true, "items":{"type":"string"}},
                "mentionsCurrentUser": {"type":"boolean"}
            }
        });
    }
    json!({
        "type":"array", "maxItems":17, "uniqueItems":true,
        "items":{"oneOf":[
            {"type":"object", "additionalProperties":false, "required":["id","name"],
             "properties":{"id":{"type":"string","pattern":"^agent_[1-9][0-9]*$"},"name":{"type":"string","minLength":1}}},
            {"type":"object", "additionalProperties":false, "required":["id"],
             "properties":{"id":{"const":"user"}}}
        ]}
    })
}

fn collection_message_schema(legacy: bool) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": [
            "messageId", "sequence", "authorType", "authorId", "anchorMessageId",
            "createdAt", "body", "attachmentCount", if legacy { "addressing" } else { "mentions" }
        ],
        "properties": {
            "messageId": {"type": "string"},
            "sequence": {"type": "integer", "minimum": 1},
            "authorType": {"type": "string"},
            "authorId": {"type": "string"},
            "anchorMessageId": {"type": ["string", "null"]},
            "createdAt": {"type": "string", "format": "date-time"},
            "body": {"type": "string"},
            "quotes": crate::message_quote::model_quotes_schema("thread_messages"),
            "attachmentCount": {"type": "integer", "minimum": 0},
            (if legacy { "addressing" } else { "mentions" }): message_mentions_schema(legacy)
        }
    })
}

fn withdrawn_message_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["messageId", "sequence", "withdrawn", "displayText"],
        "properties": {
            "messageId": {"type": "string"},
            "sequence": {"type": "integer", "minimum": 1},
            "withdrawn": {"const": true},
            "displayText": {"const": "Message withdrawn"}
        }
    })
}

fn camp_read_attachment_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": [
            "attachmentId", "name", "kind", "fileCount", "mediaType", "byteSize"
        ],
        "properties": {
            "attachmentId": {"type": "string"},
            "name": {"type": "string"},
            "kind": {"type": "string"},
            "fileCount": {"type": ["integer", "null"], "minimum": 0},
            "mediaType": {"type": ["string", "null"]},
            "byteSize": {"type": ["integer", "null"], "minimum": 0},
            "path": {"type": "string"}
        }
    })
}

fn item_message_schema(legacy: bool) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": [
            "messageId", "sequence", "authorType", "authorId", "anchorMessageId",
            "createdAt", "body", "attachmentCount", "attachments", "attachmentsTruncated",
            "attachmentOmittedCount", if legacy { "addressing" } else { "mentions" }
        ],
        "properties": {
            "messageId": {"type": "string"},
            "sequence": {"type": "integer", "minimum": 1},
            "authorType": {"type": "string"},
            "authorId": {"type": "string"},
            "anchorMessageId": {"type": ["string", "null"]},
            "createdAt": {"type": "string", "format": "date-time"},
            "body": {"type": "string"},
            "quotes": crate::message_quote::model_quotes_schema("thread_messages"),
            "attachmentCount": {"type": "integer", "minimum": 0},
            "attachments": {
                "type": "array", "maxItems": 10,
                "items": camp_read_attachment_schema()
            },
            "attachmentsTruncated": {"type": "boolean"},
            "attachmentOmittedCount": {"type": "integer", "minimum": 0},
            (if legacy { "addressing" } else { "mentions" }): message_mentions_schema(legacy)
        }
    })
}

fn camp_read_item_schema(legacy: bool) -> Value {
    json!({
        "additionalProperties": false,
        "required": ["threadId", "mode", "items"],
        "properties": {
            "threadId": {"type": "string"},
            "mode": {"const": "item"},
            "items": {
                "type": "array", "minItems": 1, "maxItems": 1,
                "items": {"oneOf": [item_message_schema(legacy), withdrawn_message_schema()]}
            }
        }
    })
}

fn camp_read_thread_schema(legacy: bool) -> Value {
    json!({
        "additionalProperties": false,
        "required": [
            "threadId", "mode",
            "anchorMessageId", "replyChainRootMessageId", "direction", "items",
            "nextCursor", "hasMore"
        ],
        "properties": {
            "threadId": {"type": "string"},
            "mode": {"const": "reply_chain"},
            "anchorMessageId": {"type": "string"},
            "replyChainRootMessageId": {"type": "string"},
            "direction": {"type": "string", "enum": ["before", "after"]},
            "items": {"type": "array", "maxItems": 100,
                "items": {"oneOf": [collection_message_schema(legacy), withdrawn_message_schema()]}},
            "nextCursor": {"type": ["integer", "null"], "minimum": 1},
            "hasMore": {"type": "boolean"}
        }
    })
}

fn camp_read_timeline_schema(legacy: bool) -> Value {
    json!({
        "additionalProperties": false,
        "required": [
            "threadId", "mode", "direction",
            "items", "nextCursor", "hasMore"
        ],
        "properties": {
            "threadId": {"type": "string"},
            "mode": {"const": "timeline"},
            "direction": {"type": "string", "enum": ["before", "after"]},
            "items": {"type": "array", "maxItems": 100,
                "items": {"oneOf": [collection_message_schema(legacy), withdrawn_message_schema()]}},
            "nextCursor": {"type": ["integer", "null"], "minimum": 1},
            "hasMore": {"type": "boolean"}
        }
    })
}

fn camp_read_success_schema() -> Value {
    let mut schema = legacy_camp_read_success_schema(false);
    for mode in schema["oneOf"].as_array_mut().expect("read modes") {
        let normal = &mut mode["properties"]["items"]["items"]["oneOf"][0];
        *normal = message_sender_schema(normal.take());
    }
    schema
}

pub(crate) fn legacy_camp_read_success_schema(legacy: bool) -> Value {
    json!({
        "type": "object",
        "oneOf": [
            camp_read_item_schema(legacy),
            camp_read_thread_schema(legacy),
            camp_read_timeline_schema(legacy)
        ]
    })
}

fn task_list_success_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["tasks", "nextCursor", "truncated"],
        "properties": {
            "tasks": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": [
                        "taskId", "title", "status", "assigneeAgentId", "availableActions"
                    ],
                    "properties": {
                        "taskId": {"type": "string"},
                        "title": {"type": "string"},
                        "status": {
                            "type": "string",
                            "enum": ["pending", "in_progress", "blocked", "completed", "cancelled"]
                        },
                        "assigneeAgentId": {"type": ["string", "null"]},
                        "availableActions": {
                            "type": "array",
                            "items": {"type": "string", "enum": ["update"]},
                            "uniqueItems": true
                        }
                    }
                }
            },
            "nextCursor": {"type": ["string", "null"]},
            "truncated": {"type": "boolean"}
        }
    })
}

fn member_create_success_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["agentId", "version", "avatarRef", "avatarStatus"],
        "properties": {
            "agentId": {"type": "string"},
            "version": {"type": "integer", "minimum": 1},
            "avatarRef": {"type": ["string", "null"]},
            "avatarStatus": {"type": "string", "enum": ["saved", "not_requested"]}
        }
    })
}

fn task_detail_success_schema(include_changed: bool) -> Value {
    let mut required = vec![
        "taskId",
        "threadId",
        "title",
        "description",
        "status",
        "assigneeAgentId",
        "blockedReason",
        "completionSummary",
        "cancelReason",
        "createdByType",
        "createdById",
        "sourceAgentRunId",
        "closedByType",
        "closedById",
        "closedByAgentRunId",
        "createdAt",
        "updatedAt",
        "closedAt",
        "availableActions",
    ];
    if include_changed {
        required.push("changed");
    }
    let mut properties = json!({
        "taskId": {"type": "string"},
        "threadId": {"type": "string"},
        "title": {"type": "string"},
        "description": {"type": "string", "maxLength": 16000},
        "status": {"type": "string", "enum": ["pending", "in_progress", "blocked", "completed", "cancelled"]},
        "assigneeAgentId": {"type": ["string", "null"]},
        "blockedReason": {"type": ["string", "null"]},
        "completionSummary": {"type": ["string", "null"]},
        "cancelReason": {"type": ["string", "null"]},
        "createdByType": {"type": "string", "enum": ["user", "agent"]},
        "createdById": {"type": "string"},
        "sourceAgentRunId": {"type": ["string", "null"]},
        "closedByType": {"type": ["string", "null"]},
        "closedById": {"type": ["string", "null"]},
        "closedByAgentRunId": {"type": ["string", "null"]},
        "createdAt": {"type": "string", "format": "date-time"},
        "updatedAt": {"type": "string", "format": "date-time"},
        "closedAt": {"type": ["string", "null"], "format": "date-time"},
        "availableActions": {"type": "array", "uniqueItems": true, "items": {"type": "string", "enum": ["update"]}}
    });
    if include_changed {
        properties["changed"] = json!({"type": "boolean"});
    }
    json!({
        "type": "object", "additionalProperties": false,
        "required": required, "properties": properties
    })
}

fn memory_search_success_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["results"],
        "properties": {
            "results": {
                "type": "array",
                "maxItems": 6,
                "items": {
                    "oneOf": [
                        memory_search_result_schema("hearth", false),
                        memory_search_result_schema("companion", false),
                        memory_search_result_schema("relationship", true)
                    ]
                }
            }
        }
    })
}

fn memory_search_result_schema(scope: &str, relationship: bool) -> Value {
    let mut required = vec![
        "memoryId",
        "revisionId",
        "kind",
        "scope",
        "retrievalKeys",
        "snippet",
    ];
    let kinds = if relationship {
        json!(["agreement", "lesson"])
    } else {
        json!(["preference", "agreement", "lesson"])
    };
    let mut properties = json!({
        "memoryId": {"type": "string"},
        "revisionId": {"type": "string"},
        "kind": {"type": "string", "enum": kinds},
        "scope": {"const": scope},
        "retrievalKeys": {
            "type": "array",
            "items": {"type": "string"},
            "uniqueItems": true
        },
        "snippet": {"type": "string"}
    });
    if relationship {
        required.extend(["counterpartyAgentId", "direction"]);
        properties["counterpartyAgentId"] = json!({"type": "string"});
        properties["direction"] = json!({"type": "string", "enum": ["mutual", "directed"]});
    }
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties
    })
}

fn memory_read_success_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["memories"],
        "properties": {
            "memories": {
                "type": "array",
                "maxItems": 4,
                "items": {
                    "oneOf": [
                        memory_read_authorized_schema("hearth", None, true),
                        memory_read_authorized_schema("companion", None, true),
                        memory_read_authorized_schema("relationship", Some("directed"), true),
                        memory_read_authorized_schema("relationship", Some("mutual"), false),
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["memoryId", "cacheState"],
                            "properties": {
                                "memoryId": {"type": "string"},
                                "cacheState": {
                                    "type": "string",
                                    "enum": ["inactive", "deleted", "access_changed", "unavailable"]
                                }
                            }
                        }
                    ]
                }
            }
        }
    })
}

fn memory_read_authorized_schema(
    scope: &str,
    relationship_direction: Option<&str>,
    agent_can_revise: bool,
) -> Value {
    let required = vec![
        "memoryId",
        "cacheState",
        "target",
        "kind",
        "agentCanRevise",
        "retrievalKeys",
        "body",
    ];
    let kinds = if relationship_direction.is_some() {
        json!(["agreement", "lesson"])
    } else {
        json!(["preference", "agreement", "lesson"])
    };
    let properties = json!({
        "memoryId": {"type": "string"},
        "cacheState": {"type": "string", "enum": ["current", "revision_changed"]},
        "target": memory_target_schema(scope, relationship_direction),
        "kind": {"type": "string", "enum": kinds},
        "agentCanRevise": {"const": agent_can_revise},
        "retrievalKeys": {
            "type": "array",
            "items": {"type": "string"},
            "uniqueItems": true
        },
        "body": {"type": "string"}
    });
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties
    })
}

fn memory_target_schema(scope: &str, relationship_direction: Option<&str>) -> Value {
    let mut required = vec!["memoryId", "revisionId", "scope"];
    let mut properties = json!({
        "memoryId": {"type": "string"},
        "revisionId": {"type": "string"},
        "scope": {"const": scope}
    });
    if let Some(direction) = relationship_direction {
        required.extend(["counterpartyAgentId", "direction"]);
        properties["counterpartyAgentId"] = json!({"type": "string"});
        properties["direction"] = json!({"const": direction});
    }
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties
    })
}

fn automation_identifier_schema() -> Value {
    json!({"type": "string", "minLength": 1, "maxLength": 256})
}

fn automation_notify_schema() -> Value {
    json!({
        "type": "array", "maxItems": 2, "uniqueItems": true,
        "items": {"type": "string", "enum": ["feishu", "lark", "dingtalk"]}
    })
}

fn automation_time_schema() -> Value {
    json!({"type": "string", "pattern": "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$"})
}

fn automation_project_ref_schema() -> Value {
    json!({
        "oneOf": [
            {
                "type": "object", "additionalProperties": false,
                "required": ["kind"],
                "properties": {"kind": {"const": "quick_chat"}}
            },
            {
                "type": "object", "additionalProperties": false,
                "required": ["kind", "path"],
                "properties": {
                    "kind": {"const": "directory"},
                    "path": {"type": "string", "minLength": 1}
                }
            }
        ]
    })
}

fn automation_stored_schedule_schema() -> Value {
    let timed = |kind: &str| {
        json!({
            "type": "object", "additionalProperties": false,
            "required": ["kind", "at"],
            "properties": {"kind": {"const": kind}, "at": automation_time_schema()}
        })
    };
    json!({
        "oneOf": [
            timed("daily"),
            timed("weekdays"),
            {
                "type": "object", "additionalProperties": false,
                "required": ["kind", "weekday", "at"],
                "properties": {
                    "kind": {"const": "weekly"},
                    "weekday": {"type": "string", "enum": ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]},
                    "at": automation_time_schema()
                }
            },
            {
                "type": "object", "additionalProperties": false,
                "required": ["kind", "date", "at"],
                "properties": {
                    "kind": {"const": "once"},
                    "date": {"type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},
                    "at": automation_time_schema()
                }
            },
            {
                "type": "object", "additionalProperties": false,
                "required": ["kind", "expression"],
                "properties": {
                    "kind": {"const": "cron"},
                    "expression": {"type": "string", "minLength": 1, "maxLength": 128}
                }
            },
            {
                "type": "object", "additionalProperties": false,
                "required": ["kind"],
                "properties": {"kind": {"const": "manual"}}
            }
        ]
    })
}

fn automation_run_summary_schema() -> Value {
    json!({
        "type": "object", "additionalProperties": false,
        "required": ["runId", "status", "reason", "scheduledFor", "threadId", "resultMessageId", "notificationStatus", "createdAt", "endedAt"],
        "properties": {
            "runId": {"type": "string", "minLength": 1},
            "status": {"type": "string", "enum": ["running", "cancelling", "completed", "failed", "skipped"]},
            "reason": {"type": ["string", "null"]},
            "scheduledFor": {"type": "string"},
            "threadId": {"type": ["string", "null"]},
            "resultMessageId": {"type": ["string", "null"]},
            "notificationStatus": {"type": "string", "enum": ["none", "pending", "sent", "failed", "partial"]},
            "createdAt": {"type": "string"},
            "endedAt": {"type": ["string", "null"]}
        }
    })
}

fn automation_schedule_schema() -> Value {
    let common = json!({
        "name": {"type": "string", "maxLength": 80},
        "prompt": {"type": "string", "minLength": 1, "maxLength": 100000},
        "member": {"type": "string", "minLength": 1},
        "project": {"type": "string", "minLength": 1},
        "notify": automation_notify_schema()
    });
    let properties = |repeat: &str| {
        let mut value = common.clone();
        value["repeat"] = json!({"const": repeat});
        value
    };
    let mut daily = properties("daily");
    daily["at"] = automation_time_schema();
    let mut weekdays = properties("weekdays");
    weekdays["at"] = daily["at"].clone();
    let mut weekly = properties("weekly");
    weekly["at"] = daily["at"].clone();
    weekly["weekday"] = json!({"type": "string", "enum": ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]});
    let mut once = properties("once");
    once["at"] = daily["at"].clone();
    once["date"] = json!({"type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"});
    let mut cron = properties("cron");
    cron["cron"] = json!({"type": "string", "minLength": 1, "maxLength": 128});
    json!({
        "oneOf": [
            {"type": "object", "additionalProperties": false, "required": ["prompt", "repeat", "at"], "properties": daily},
            {"type": "object", "additionalProperties": false, "required": ["prompt", "repeat", "at"], "properties": weekdays},
            {"type": "object", "additionalProperties": false, "required": ["prompt", "repeat", "weekday", "at"], "properties": weekly},
            {"type": "object", "additionalProperties": false, "required": ["prompt", "repeat", "date", "at"], "properties": once},
            {"type": "object", "additionalProperties": false, "required": ["prompt", "repeat", "cron"], "properties": cron},
            {"type": "object", "additionalProperties": false, "required": ["prompt", "repeat"], "properties": properties("manual")}
        ]
    })
}

fn automation_view_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["automationId", "version", "name", "prompt", "enabled", "memberId", "projectRef", "schedule", "notifyChannels", "nextRunAt", "lastRun", "createdAt", "updatedAt"],
        "properties": {
            "automationId": automation_identifier_schema(),
            "version": {"type": "integer", "minimum": 1},
            "name": {"type": "string", "maxLength": 80},
            "prompt": {"type": "string", "minLength": 1, "maxLength": 100000},
            "enabled": {"type": "boolean"},
            "memberId": {"type": "string", "minLength": 1},
            "projectRef": automation_project_ref_schema(),
            "schedule": automation_stored_schedule_schema(),
            "notifyChannels": automation_notify_schema(),
            "nextRunAt": {"type": ["string", "null"]},
            "lastRun": {"oneOf": [automation_run_summary_schema(), {"type": "null"}]},
            "createdAt": {"type": "string"},
            "updatedAt": {"type": "string"}
        }
    })
}

fn automation_update_input_schema() -> Value {
    json!({
        "type": "object", "additionalProperties": false,
        "required": ["automationId", "expectedVersion"],
        "properties": {
            "automationId": automation_identifier_schema(),
            "expectedVersion": {"type": "integer", "minimum": 1},
            "name": {"type": "string", "maxLength": 80},
            "prompt": {"type": "string", "minLength": 1, "maxLength": 100000},
            "member": {"type": "string", "minLength": 1},
            "project": {"type": "string", "minLength": 1},
            "repeat": {"type": "string", "enum": ["daily", "weekdays", "weekly", "once", "cron", "manual"]},
            "at": {"type": "string"},
            "weekday": {"type": "string", "enum": ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]},
            "date": {"type": "string"},
            "cron": {"type": "string"},
            "notify": automation_notify_schema(),
            "clearNotify": {"type": "boolean"},
            "enabled": {"type": "boolean"}
        }
    })
}

fn memory_view_success_schema() -> Value {
    json!({
        "oneOf": [
            memory_view_scope_schema("hearth", false, 32, 16 * 1024),
            memory_view_scope_schema("companion", false, 32, 16 * 1024),
            memory_view_scope_schema("relationship", true, 12, 12 * 1024)
        ]
    })
}

fn memory_view_scope_schema(
    scope: &str,
    relationship: bool,
    max_items: usize,
    max_body_bytes: usize,
) -> Value {
    let item_schema = if relationship {
        json!({
            "oneOf": [
                memory_view_item_schema(scope, Some("directed"), true),
                memory_view_item_schema(scope, Some("mutual"), false)
            ]
        })
    } else {
        memory_view_item_schema(scope, None, true)
    };
    let mut required = vec!["scope", "complete", "itemCount", "totalBodyBytes", "items"];
    let mut properties = json!({
        "scope": {"const": scope},
        "complete": {"const": true},
        "itemCount": {"type": "integer", "minimum": 0, "maximum": max_items},
        "totalBodyBytes": {"type": "integer", "minimum": 0, "maximum": max_body_bytes},
        "items": {
            "type": "array",
            "maxItems": max_items,
            "items": item_schema
        }
    });
    if relationship {
        required.push("counterpartyAgentId");
        properties["counterpartyAgentId"] = json!({"type": "string"});
    }
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties
    })
}

fn memory_view_item_schema(
    scope: &str,
    relationship_direction: Option<&str>,
    agent_can_revise: bool,
) -> Value {
    let kinds = if relationship_direction.is_some() {
        json!(["agreement", "lesson"])
    } else {
        json!(["preference", "agreement", "lesson"])
    };
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["target", "kind", "retrievalKeys", "body", "agentCanRevise"],
        "properties": {
            "target": memory_target_schema(scope, relationship_direction),
            "kind": {"type": "string", "enum": kinds},
            "retrievalKeys": {
                "type": "array", "minItems": 1, "maxItems": 3,
                "uniqueItems": true, "items": {"type": "string"}
            },
            "body": {"type": "string"},
            "agentCanRevise": {"const": agent_can_revise}
        }
    })
}

fn mission_mutation_schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["missionId","changed"],"properties":{"missionId":{"type":"string"},"changed":{"type":"boolean"}}})
}

fn mission_attachment_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": [
            "attachmentId", "name", "kind", "fileCount", "mediaType", "byteSize", "path"
        ],
        "properties": {
            "attachmentId": {"type": "string"},
            "name": {"type": "string"},
            "kind": {"type": "string", "enum": ["file", "directory"]},
            "fileCount": {"type": ["integer", "null"], "minimum": 0},
            "mediaType": {"type": ["string", "null"]},
            "byteSize": {"type": ["integer", "null"], "minimum": 0},
            "path": {"type": "string"}
        }
    })
}

fn mission_status_schema() -> Value {
    json!({"type":"string","enum":["needs_you","not_started","in_progress","completed"]})
}

fn mission_list_success_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["missions", "nextCursor", "hasMore"],
        "properties": {
            "missions": {
                "type": "array",
                "maxItems": crate::mission::MISSION_LIST_MAX_LIMIT,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["missionId", "threadId", "title", "status", "updatedAt"],
                    "properties": {
                        "missionId": {"type": "string"},
                        "threadId": {"type": "string"},
                        "title": {"type": "string"},
                        "status": mission_status_schema(),
                        "updatedAt": {"type": "string", "format": "date-time"}
                    }
                }
            },
            "nextCursor": {"type": ["string", "null"]},
            "hasMore": {"type": "boolean"}
        }
    })
}

pub fn builtin_tool_definitions() -> &'static [Value] {
    static DEFINITIONS: OnceLock<Vec<Value>> = OnceLock::new();
    DEFINITIONS.get_or_init(build_builtin_tool_definitions)
}

fn workspace_rpc_object(required: &[&str], properties: Value) -> Value {
    json!({"type":"object","additionalProperties":false,"required":required,"properties":properties})
}

/// The managed share-page operations (S3): request → user dialog → confirm/cancel. The dialog
/// strings are composed by Core; the token appears once in the confirm reply and is never stored
/// in plaintext.
fn share_page_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "share.page.request",
            "title": "Prepare one web page for sharing",
            "description": "Hand one generated single-file web page (at most 2 MiB) to Core as a pending public share. Core reads and hashes the bytes and returns the exact confirmation dialog strings the user must answer. The link is minted only after the user confirms through share page confirm.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["title", "expiry", "htmlPath", "htmlSha256", "byteSize"],
                "properties": {
                    "title": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Human-readable page title shown in the confirmation dialog and on the public page."},
                    "expiry": {"type": "string", "enum": ["1d", "7d", "30d", "never"], "description": "How long the public link stays open: 1 day, 7 days, 30 days, or never."},
                    "htmlPath": {"type": "string", "minLength": 1, "maxLength": 1024, "description": "Absolute path of the staged page file inside this Run's private temp directory."},
                    "htmlSha256": {"type": "string", "minLength": 64, "maxLength": 64, "pattern": "^[0-9a-f]{64}$", "description": "sha256 of the staged file bytes, computed by the bridge."},
                    "byteSize": {"type": "integer", "minimum": 1, "maximum": 2097152, "description": "Staged file size in bytes."}
                }
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["requestId", "dialogTitle", "dialogMessage", "title", "expiry", "sha256", "byteSize"],
                "properties": {
                    "requestId": {"type": "string", "minLength": 1, "maxLength": 64, "description": "The pending request id Core issued; pass it back unchanged."},
                    "dialogTitle": {"type": "string", "minLength": 1, "maxLength": 256, "description": "The exact dialog title the user must see."},
                    "dialogMessage": {"type": "string", "minLength": 1, "maxLength": 8192, "description": "The exact dialog message the user must see, including Core's confirm marker. Show it verbatim; never edit it."},
                    "title": {"type": "string", "minLength": 1, "maxLength": 200},
                    "expiry": {"type": "string", "enum": ["1d", "7d", "30d", "never"]},
                    "sha256": {"type": "string", "minLength": 64, "maxLength": 64},
                    "byteSize": {"type": "integer", "minimum": 1, "maximum": 2097152}
                }
            }
        }),
        json!({
            "name": "share.page.confirm",
            "title": "Mint the confirmed share link",
            "description": "Mint the public link for one pending share request after the user confirmed its dialog. Core refuses unless the human confirmation was recorded for this exact request; the token appears once in the reply.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["requestId"],
                "properties": {"requestId": {"type": "string", "minLength": 1, "maxLength": 64, "description": "The requestId returned by share page request."}}
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["shareId", "urlPath", "expiresAt"],
                "properties": {
                    "shareId": {"type": "string", "minLength": 1, "maxLength": 64},
                    "urlPath": {"type": "string", "minLength": 1, "maxLength": 128, "description": "The public path /s/<token>."},
                    "expiresAt": {"type": ["string", "null"], "description": "When the link stops resolving; null means never."}
                }
            }
        }),
        json!({
            "name": "share.page.cancel",
            "title": "Discard one pending share request",
            "description": "Discard one pending share request after the user declined or the dialog timed out. Unknown or expired requests report cancelled=false.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["requestId"],
                "properties": {"requestId": {"type": "string", "minLength": 1, "maxLength": 64}}
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["cancelled"],
                "properties": {"cancelled": {"type": "boolean"}}
            }
        }),
    ]
}
fn workspace_rpc_error_schema(wire: bool) -> Value {
    let codes = [
        loom_protocol::workspace_rpc::RpcErrorCode::UnsupportedVersion,
        loom_protocol::workspace_rpc::RpcErrorCode::InvalidRequest,
        loom_protocol::workspace_rpc::RpcErrorCode::PathRejected,
        loom_protocol::workspace_rpc::RpcErrorCode::Unauthorized,
        loom_protocol::workspace_rpc::RpcErrorCode::WrongNode,
        loom_protocol::workspace_rpc::RpcErrorCode::PolicyMismatch,
        loom_protocol::workspace_rpc::RpcErrorCode::ToolDenied,
        loom_protocol::workspace_rpc::RpcErrorCode::DeadlineExceeded,
        loom_protocol::workspace_rpc::RpcErrorCode::RequestConflict,
        loom_protocol::workspace_rpc::RpcErrorCode::NotFound,
        loom_protocol::workspace_rpc::RpcErrorCode::NotDirectory,
        loom_protocol::workspace_rpc::RpcErrorCode::NotFile,
        loom_protocol::workspace_rpc::RpcErrorCode::NodeOffline,
        loom_protocol::workspace_rpc::RpcErrorCode::Busy,
        loom_protocol::workspace_rpc::RpcErrorCode::OutputLimit,
        loom_protocol::workspace_rpc::RpcErrorCode::SequenceConflict,
        loom_protocol::workspace_rpc::RpcErrorCode::UnknownOutcome,
        loom_protocol::workspace_rpc::RpcErrorCode::SpawnFailed,
        loom_protocol::workspace_rpc::RpcErrorCode::Cancelled,
        loom_protocol::workspace_rpc::RpcErrorCode::StorageUnavailable,
        loom_protocol::workspace_rpc::RpcErrorCode::UnsupportedPlatform,
    ];
    let codes = codes
        .into_iter()
        .map(|code| {
            if wire {
                json!(code)
            } else {
                json!(code.code())
            }
        })
        .collect::<Vec<_>>();
    json!({"type":"string","enum":codes})
}
fn workspace_rpc_encoded_schemas(read: bool) -> Vec<Value> {
    ["utf8", "base64"]
        .into_iter()
        .map(|encoding| {
            let (field, maximum) = match (read, encoding) {
                (true, "utf8") => ("text", 1_048_576),
                (true, _) => ("data", 1_398_104),
                (false, "utf8") => ("text", 16_384),
                (false, _) => ("data", 21_848),
            };
            let mut properties = json!({
                "kind":{"const":if read {"read"}else{"output"}},
                "encoding":{"const":encoding},
            });
            properties[field] = json!({"type":"string","maxLength":maximum});
            let mut required = vec!["kind", "encoding", field];
            if read {
                properties["offset"] = json!({"type":"integer","minimum":0,"maximum":u64::MAX});
                properties["truncated"] = json!({"type":"boolean"});
                required.extend(["offset", "truncated"]);
            } else {
                properties["stream"] = json!({"type":"string","enum":["stdout","stderr"]});
                required.push("stream");
            }
            workspace_rpc_object(&required, properties)
        })
        .collect()
}
fn workspace_rpc_success_schema() -> Value {
    let mut result_variants = workspace_rpc_encoded_schemas(true);
    result_variants.push(workspace_rpc_object(&["kind","entries","truncated"],json!({
        "kind":{"const":"list"},"truncated":{"type":"boolean"},
        "entries":{"type":"array","maxItems":200,"items":workspace_rpc_object(&["name","kind"],json!({
            "name":{"type":"string","minLength":1,"maxLength":4096},
            "kind":{"type":"string","enum":["file","directory"]}}))}
    })));
    result_variants.push(workspace_rpc_object(
        &["kind", "bytesWritten", "created"],
        json!({
            "kind":{"const":"write"},
            "bytesWritten":{"type":"integer","minimum":0,"maximum":1_048_576},
            "created":{"type":"boolean"}
        }),
    ));
    result_variants.push(workspace_rpc_object(&["kind","exitCode","outputBytes","omittedBytes"],json!({
        "kind":{"const":"run"},"exitCode":{"type":"integer","minimum":i32::MIN,"maximum":i32::MAX},
        "outputBytes":{"type":"integer","minimum":0,"maximum":1_048_576},
        "omittedBytes":{"type":"integer","minimum":0,"maximum":u64::MAX}
    })));
    let mut bodies = workspace_rpc_encoded_schemas(false);
    bodies.push(workspace_rpc_object(
        &["kind"],
        json!({"kind":{"const":"accepted"}}),
    ));
    bodies.push(workspace_rpc_object(&["kind","omittedBytes"],json!({
        "kind":{"const":"outputTruncated"},"omittedBytes":{"type":"integer","minimum":1,"maximum":u64::MAX}
    })));
    bodies.push(workspace_rpc_object(
        &["kind", "result"],
        json!({
            "kind":{"const":"completed"},"result":{"oneOf":result_variants}
        }),
    ));
    for kind in ["failed", "unknown"] {
        bodies.push(workspace_rpc_object(
            &["kind", "code"],
            json!({
                "kind":{"const":kind},"code":workspace_rpc_error_schema(true)
            }),
        ));
    }
    bodies.push(workspace_rpc_object(
        &["kind", "cause"],
        json!({
            "kind":{"const":"cancelled"},"cause":{"type":"string","enum":["user","deadline"]}
        }),
    ));
    let id = json!({"type":"string","minLength":1,"maxLength":128});
    let receipt = workspace_rpc_object(
        &[
            "version",
            "archiveId",
            "requestId",
            "kind",
            "sha256",
            "sizeBytes",
            "truncated",
        ],
        json!({"version":{"const":1},"archiveId":id,"requestId":id,
            "kind":{"type":"string","enum":["read","stdout","stderr"]},
            "sha256":{"type":"string","minLength":64,"maxLength":64,"pattern":"^[0-9a-f]{64}$"},
            "sizeBytes":{"type":"integer","minimum":0,"maximum":1_048_576},
            "truncated":{"type":"boolean"}}),
    );
    workspace_rpc_object(
        &[
            "requestId",
            "state",
            "runId",
            "sessionId",
            "attempt",
            "deadlineUnixMs",
            "lastSeq",
            "nextAfterSeq",
            "hasMore",
            "outputBytes",
            "omittedBytes",
            "archives",
            "events",
        ],
        json!({
            "requestId":id,"runId":id,"sessionId":id,
            "state":{"type":"string","enum":["queued","dispatched","running","cancelRequested","completed","failed","cancelled","unknown"]},
            "attempt":{"type":"integer","minimum":1,"maximum":u32::MAX},
            "deadlineUnixMs":{"type":"integer","minimum":1,"maximum":u64::MAX},
            "lastSeq":{"type":"integer","minimum":0,"maximum":512},
            "nextAfterSeq":{"type":"integer","minimum":0,"maximum":u64::MAX},
            "hasMore":{"type":"boolean"},"outputBytes":{"type":"integer","minimum":0,"maximum":1_048_576},
            "omittedBytes":{"type":"integer","minimum":0,"maximum":u64::MAX},
            "deliveryError":workspace_rpc_error_schema(false),
            "archives":{"type":"array","maxItems":2,"items":receipt},
            "events":{"type":"array","maxItems":256,"items":workspace_rpc_object(&["seq","body"],json!({
                "seq":{"type":"integer","minimum":1,"maximum":512},"body":{"oneOf":bodies}}))}
        }),
    )
}
fn workspace_rpc_definitions() -> Vec<Value> {
    let id = json!({"type":"string","minLength":1,"maxLength":128,
        "description":"Optional prepared workspace ID. Omit it and Core uses this Mission's only ready remote workspace; when the Mission has more than one, name the one to use."});
    let relative = json!({"type":"string","maxLength":4096,"description":"Path relative to the prepared workspace; absolute paths and traversal are refused."});
    let initial = json!({
        "workspaceId":id,
        "requestId":{"type":"string","format":"uuid","minLength":36,"maxLength":36,"description":"Optional UUID for an explicit retry. Reuse with identical arguments within the same Run; Core retains the original deadline and never executes it twice."},
        "timeoutMs":{"type":"integer","minimum":1,"maximum":300_000,"default":30_000}
    });
    let output = json!({"oneOf":[workspace_rpc_success_schema(),workspace_rpc_object(
    &["requestId","state"],json!({
        "requestId":{"type":"string","minLength":69,"maxLength":69,"pattern":"^wrpc_[0-9a-f]{64}$"},
        "state":{"type":"string","enum":["awaitingApproval","awaitingExecution","expired","denied","cancelled","unknown"]},
        "approvalId":{"type":["string","null"]}
    }))]});
    [
        // `workspaceId` stays available but is no longer required: Core resolves the one
        // ready remote workspace of this Run's Mission, and two candidates must be named.
        ("list","List a remote workspace","List bounded entries in a prepared workspace. The active Run and workspace owner determine access. Omit workspaceId to use this Mission's only ready remote workspace; with more than one, name it.",vec![]),
        ("read","Read a remote workspace file","Read at most 1 MiB. A whole, untruncated read from offset zero receives a Core-verified archive receipt. Omit workspaceId to use this Mission's only ready remote workspace; with more than one, name it.",vec!["path"]),
        ("write","Write a remote workspace file","Write one contained file with complete base64 bytes, at most 1 MiB decoded. The path is relative to the prepared workspace, no directory is created, and nothing is deleted. Omit workspaceId to use this Mission's only ready remote workspace; with more than one, name it.",vec!["path","data"]),
        ("run","Run an allowed remote workspace tool","Run git.status with no args or shell.command with exactly one command-text arg on the workspace owner Node. Shell execution defaults to user approval; cwd is workspace-relative, not an OS sandbox. No program, environment or approval can be supplied. Retry by request ID to observe the same execution. Omit workspaceId to use this Mission's only ready remote workspace; with more than one, name it.",vec!["toolId"]),
        ("poll","Poll a workspace request","Read a bounded event page for an existing request owned by this Run. Unknown outcomes stay unknown until actual Node evidence resolves them.",vec!["requestId"]),
        ("cancel","Cancel a workspace request","Request cancellation of one request. Cancellation becomes final only after the Node confirms its process boundary stopped.",vec!["requestId"]),
    ].into_iter().map(|(action,title,description,required)|{
        let mut properties=if matches!(action,"poll"|"cancel"){json!({"requestId":{"type":"string","minLength":69,"maxLength":69,"pattern":"^wrpc_[0-9a-f]{64}$"}})}else{initial.clone()};
        match action {
            // The provider-facing managed tool merges every operation's properties into one flat
            // object, so the three workspace operations share ONE `path` shape: a non-empty relative
            // path. The workspace root is expressed by omitting `path`, never by sending "".
            "list"=>{properties["path"]=relative.clone();properties["path"]["minLength"]=json!(1);
                properties["limit"]=json!({"type":"integer","minimum":1,"maximum":200,"default":200});},
            "read"=>{properties["path"]=relative.clone();properties["path"]["minLength"]=json!(1);
                properties["offset"]=json!({"type":"integer","minimum":0,"maximum":u64::MAX,"default":0});
                properties["maxBytes"]=json!({"type":"integer","minimum":1,"maximum":1_048_576,"default":65_536});},
            "write"=>{properties["path"]=relative.clone();properties["path"]["minLength"]=json!(1);
                properties["data"]=json!({"type":"string","maxLength":1_398_104,
                    "description":"Standard padded base64 of the complete new file bytes, at most 1 MiB decoded. The owner replaces that contained regular file in place; no directory is created and nothing is deleted."});},
            "run"=>{properties["toolId"]=json!({"type":"string","enum":["git.status","shell.command"]});
                properties["args"]=json!({"type":"array","maxItems":1,"items":{"type":"string","maxLength":8192},"default":[]});
                properties["cwd"]=relative.clone();},
            "poll"=>{properties["afterSeq"]=json!({"type":"integer","minimum":0,"maximum":u64::MAX,"default":0});
                properties["limit"]=json!({"type":"integer","minimum":1,"maximum":256,"default":256});},
            _=>{}
        }
        json!({"name":format!("loom.workspace.{action}"),"title":title,"description":description,
            "inputSchema":workspace_rpc_object(&required,properties),"outputSchema":output})
    }).collect()
}

fn build_builtin_tool_definitions() -> Vec<Value> {
    let mut definitions = vec![
        json!({
            "name": "mission.list",
            "title": "List Missions",
            "description": "List all Missions in this LOOM instance, newest first. Use mission get for details.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "properties": {
                    "query": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Title substring or exact Mission ID."},
                    "status": mission_status_schema(),
                    "limit": {"type": "integer", "minimum": 1, "maximum": crate::mission::MISSION_LIST_MAX_LIMIT, "description": "Default 20; maximum 50."},
                    "cursor": {"type": "string", "minLength": 1, "maxLength": 2048, "description": "Continue with the same filters."}
                }
            },
            "outputSchema": mission_list_success_schema()
        }),
        json!({
            "name": "mission.get",
            "title": "Read a Mission",
            "description": "Read any Mission in this LOOM instance. Omit --mission-id for the current Thread's Mission. Reading does not switch context.\n\nAttachments include saved metadata and source paths, not live file checks.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "properties": {
                    "missionId": {"type": "string", "minLength": 1, "maxLength": 128, "description": "Optional opaque Mission ID returned by mission list or Run Facts, for example rvm_example."}
                }
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["missionId", "title", "description", "status", "sourceMessageId", "attachments"],
                "properties": {
                    "missionId": {"type": "string"},
                    "title": {"type": "string"},
                    "description": {"type": "string"},
                    "status": mission_status_schema(),
                    "sourceMessageId": {"type": ["string", "null"]},
                    "attachments": {"type": "array", "items": mission_attachment_schema()}
                }
            }
        }),
        json!({"name":"mission.update","title":"Update the current Mission","description":"Update the current Mission's title or description without starting work.","inputSchema":{"type":"object","additionalProperties":false,"anyOf":[{"required":["title"]},{"required":["description"]}],"properties":{"title":{"type":"string","minLength":1,"maxLength":200},"description":{"type":"string","maxLength":12000}}},"outputSchema":mission_mutation_schema()}),
        json!({"name":"mission.status","title":"Set the current Mission status","description":"Set the current Mission's status without starting or stopping work.","inputSchema":{"type":"object","additionalProperties":false,"required":["status"],"properties":{"status":{"type":"string","enum":["needs_you","not_started","in_progress","completed"],"description":"One of: needs_you, not_started, in_progress, completed."},"sourceMessageId":{"type":"string","minLength":1,"description":"Optional reference to an existing public message in this Thread."}}},"outputSchema":mission_mutation_schema()}),
        json!({
            "name": AUTOMATION_LIST_TOOL_NAME,
            "title": "List scheduled Automations",
            "description": "List a bounded page of the local user's scheduled Automations. Filter by enabled state, name or prompt text, and stable project reference. This read does not run or modify an Automation.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "properties": {
                    "status": {"type": "string", "enum": ["all", "enabled", "closed"]},
                    "query": {"type": "string"},
                    "project": {"type": "string", "minLength": 1},
                    "cursor": {"type": "string"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50}
                }
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["automations", "nextCursor", "truncated"],
                "properties": {
                    "automations": {"type": "array", "maxItems": 50, "items": automation_view_schema()},
                    "nextCursor": {"type": ["string", "null"]},
                    "truncated": {"type": "boolean"}
                }
            }
        }),
        json!({
            "name": AUTOMATION_GET_TOOL_NAME,
            "title": "Get one scheduled Automation",
            "description": "Read one Automation by stable ID. Use automationId=current only from a Thread created by that Automation.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["automationId"],
                "properties": {"automationId": automation_identifier_schema()}
            },
            "outputSchema": automation_view_schema()
        }),
        json!({
            "name": AUTOMATION_CREATE_TOOL_NAME,
            "title": "Create a scheduled Automation",
            "description": "Create and enable one durable Automation only when the user explicitly asks. member defaults to the current Agent; project defaults to the current Thread project or Quick Chat. Times use the device timezone; notify may include feishu and dingtalk.",
            "inputSchema": automation_schedule_schema(),
            "outputSchema": automation_view_schema()
        }),
        json!({
            "name": AUTOMATION_RUN_TOOL_NAME,
            "title": "Run an Automation now",
            "description": "Run one enabled Automation immediately only when the user explicitly asks. A successful start creates a new ordinary Thread; an overlapping run is skipped.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["automationId"],
                "properties": {"automationId": automation_identifier_schema()}
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["status", "runId", "threadId", "reason"],
                "properties": {
                    "status": {"type": "string", "enum": ["started", "skipped", "failed"]},
                    "runId": {"type": "string"},
                    "threadId": {"type": ["string", "null"]},
                    "reason": {"type": ["string", "null"]}
                }
            }
        }),
        json!({
            "name": AUTOMATION_CLOSE_TOOL_NAME,
            "title": "Close a scheduled Automation",
            "description": "Disable one Automation only when the user explicitly asks, using its current version. Existing claimed runs continue to their terminal state.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["automationId", "expectedVersion"],
                "properties": {"automationId": automation_identifier_schema(), "expectedVersion": {"type": "integer", "minimum": 1}}
            },
            "outputSchema": automation_view_schema()
        }),
        json!({
            "name": AUTOMATION_UPDATE_TOOL_NAME,
            "title": "Update a scheduled Automation",
            "description": "Update one Automation only when the user explicitly asks, using its current version. Omitted fields stay unchanged. notify replaces all channels; clear-notify removes all. Providing repeat replaces the full schedule.",
            "inputSchema": automation_update_input_schema(),
            "outputSchema": automation_view_schema()
        }),
        json!({
            "name": AUTOMATION_DELETE_TOOL_NAME,
            "title": "Delete a scheduled Automation",
            "description": "Permanently delete one Automation definition only when the user explicitly asks, using its current version. Existing run Threads and immutable run history remain available.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["automationId", "expectedVersion"],
                "properties": {"automationId": automation_identifier_schema(), "expectedVersion": {"type": "integer", "minimum": 1}}
            },
            "outputSchema": {
                "type": "object", "additionalProperties": false,
                "required": ["automationId", "deleted"],
                "properties": {"automationId": {"type": "string"}, "deleted": {"const": true}}
            }
        }),
        json!({
            "name": CAMP_MESSAGE_SEND_TOOL_NAME,
            "title": "Send a public Thread message",
            "description": CAMP_MESSAGE_SEND_SUMMARY,
            "inputSchema": TeamToolService::camp_message_send_input_schema(),
            "outputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": [
                    "status", "messageId", "visibility",
                    "agentAddressingMode",
                    "effectiveRecipients", "recipientPresentation", "recipientSetDigest",
                    "deliveryIds", "attachments"
                ],
                "properties": {
                    "status": {"const": "accepted"},
                    "messageId": {"type": "string"},
                    "visibility": {"const": "camp_public"},
                    "anchorMessageId": {"type": ["string", "null"]},
                    "agentAddressingMode": {
                        "type": "string",
                        "enum": ["automatic", "public_only"]
                    },
                    "effectiveRecipients": {
                        "type": "array", "uniqueItems": true,
                        "items": {"type": "string"}
                    },
                    "recipientPresentation": {"type": "object"},
                    "recipientSetDigest": {"type": "string"},
                    "deliveryIds": {
                        "type": "array", "uniqueItems": true,
                        "items": {"type": "string"}
                    },
                    "attachments": {
                        "type": "array",
                        "items": {
                            "type": "object", "additionalProperties": false,
                            "required": ["attachmentId", "path"],
                            "properties": {
                                "attachmentId": {"type": "string"},
                                "path": {"type": "string"}
                            }
                        }
                    }
                }
            }
        }),
        json!({
            "name": MEMBER_LIST_TOOL_NAME,
            "title": "Member list",
            "description": "List current Thread members, team roles and the default Lead.",
            "inputSchema": member_list_input_schema(),
            "outputSchema": member_list_output_schema()
        }),
        json!({
            "name": MEMBER_GET_TOOL_NAME,
            "title": "Member get",
            "description": "Read a member's full identity, version and avatar file path.\nTarget a current Thread member or one you created in this Thread. The avatar path lasts for this Run; avatar.displayCrop describes its saved framing.",
            "inputSchema": member_get_input_schema(),
            "outputSchema": member_get_output_schema()
        }),
        json!({
            "name": MEMBER_UPDATE_TOOL_NAME,
            "title": "Member update",
            "description": "Patch a member's global Profile only at the User's explicit request in a direct user-triggered Run. Use the version from member get and send only intended changes. Omitted fields stay unchanged; text and image references commit together. Saving does not refresh an existing Session.",
            "inputSchema": member_update_input_schema(),
            "outputSchema": member_update_output_schema()
        }),
        json!({
            "name": MEMBER_CREATE_TOOL_NAME,
            "title": "Create a confirmed LOOM member",
            "description": "Create one member from the complete card explicitly confirmed by the User in this direct user-triggered Run.",
            "inputSchema": member_create_input_schema(),
            "outputSchema": member_create_success_schema()
        }),
        json!({
            "name": TEAM_CREATE_TASK_TOOL_NAME,
            "title": "Create a durable Task",
            "description": crate::team_tool::TASK_CREATE_DESCRIPTION,
            "inputSchema": TeamToolService::create_task_input_schema(),
            "outputSchema": task_detail_success_schema(false)
        }),
        json!({
            "name": TEAM_GET_TASK_TOOL_NAME,
            "title": "Get a durable Task",
            "description": "Read a task's current content, status and owner in this Thread.",
            "inputSchema": TeamToolService::get_task_input_schema(),
            "outputSchema": task_detail_success_schema(false)
        }),
        json!({
            "name": TEAM_UPDATE_TASK_TOOL_NAME,
            "title": "Update a durable Task",
            "description": "Update explicit fields of a non-terminal task.\nUser/Default Lead may edit task content, assignment and status.\nOther assignees may update only their own status and matching blockedReason or completionSummary.\nDoes not notify or start work.",
            "inputSchema": TeamToolService::update_task_input_schema(),
            "outputSchema": task_detail_success_schema(true)
        }),
        json!({
            "name": TEAM_LIST_TASKS_TOOL_NAME,
            "title": "List Thread Tasks",
            "description": "List task summaries in this Thread. Use task get for details. Do not poll.",
            "inputSchema": TeamToolService::list_tasks_input_schema(),
            "outputSchema": task_list_success_schema()
        }),
        json!({
            "name": CAMP_LIST_TOOL_NAME,
            "title": "Discover other Threads",
            "description": "List a bounded Top-K of other public Threads, using current names and latest visible message activity. Target-Thread membership is not a read permission. Query filters Thread names, not messages; omit it for recent Threads. Older Runs may retain a frozen directory. This tool never paginates, and listing a Thread does not advance the historical message search boundary.",
            "inputSchema": ThreadHistoryService::camp_list_input_schema(),
            "outputSchema": camp_list_success_schema()
        }),
        json!({
            "name": CAMP_SEARCH_TOOL_NAME,
            "title": "Search one public Thread timeline",
            "description": "Search one public Thread timeline. Omit threadId to search the current Thread, or pass any extant public Thread ID; target-Thread membership is not a read permission. Search is discovery, not traversal: use a stable messageId with thread.read. Summaries and attachments are not searched.",
            "inputSchema": ThreadHistoryService::camp_search_input_schema(),
            "outputSchema": camp_search_success_schema(false)
        }),
        json!({
            "name": HISTORY_SEARCH_TOOL_NAME,
            "title": "Search public Thread history",
            "description": "Discover messages across public historical Threads when the target Thread is unknown. Target-Thread membership is not a read permission. Thread titles are metadata, not hits. Once a Thread is known, prefer thread.search and thread.read with stable IDs. Summaries and attachments are not searched.",
            "inputSchema": ThreadHistoryService::history_search_input_schema(),
            "outputSchema": camp_search_success_schema(true)
        }),
        json!({
            "name": CAMP_READ_TOOL_NAME,
            "title": "Read public Thread messages",
            "description": "Read published messages from one public Thread using its live state, including an explicit historical Thread. Target membership is not a read permission. Default: newest 20 messages; limit 1-100. before N reads sequence < N; after N reads sequence > N, oldest first. Both return ascending order. before and after are mutually exclusive. after 0 starts at the oldest visible message. While hasMore, pass nextCursor with the same flag. Use messageId for one message or replyChain for a reply chain. messageId cannot combine with replyChain, before, after or limit. Normal items include mentions: Agent entries {id,name} are persisted effective targets; {id:\"user\"} marks a structured current User mention. Mentions do not indicate reading or execution; withdrawn items contain only a withdrawal marker. IDs and cursors never bypass visibility.",
            "inputSchema": ThreadHistoryService::camp_read_input_schema(),
            "outputSchema": camp_read_success_schema()
        }),
        json!({
            "name": crate::thread_runs::THREAD_RUNS_TOOL_NAME,
            "title": "Read Thread execution state",
            "description": "Read public executions and queued work in one Thread. Omit threadId for the current Thread; explicit Threads are read live. Private Single Chat executions are excluded, and Single Chat callers cannot use this command. Business calls return JSON only.\n\nEach item identifies an Agent and its status. A non-null agentRunId identifies a real Run. A null ID is allowed only for queued work; those messages may be split across future Runs. Item counts are not Run counts. waitReason is always null: this interface does not provide reasons.\n\nmessageCount is the input count, or null when unknown. messagePreview shows the first message as readable now, up to 200 Unicode code points plus an ellipsis if truncated; unavailable previews are null.\n\nExecution and queues can change between pages; pagination does not guarantee a complete traversal of queued work. Start again without cursor when checking current state.",
            "inputSchema": crate::thread_runs::input_schema(),
            "outputSchema": crate::thread_runs::output_schema()
        }),
        json!({
            "name": SINGLE_CHAT_HISTORY_TOOL_NAME,
            "title": "Read current Single Chat history",
            "description": "Read a bounded page of user and assistant messages before CURRENT_INPUT in the active Single Chat. Core selects the active Single Chat from the authenticated current Run and caps every requested boundary at the current input sequence. This operation does not read execution evidence or mutate Single Chat state.",
            "inputSchema": SingleChatService::history_input_schema(),
            "outputSchema": SingleChatService::history_output_schema()
        }),
        json!({
            "name": MEMORY_VIEW_TOOL_NAME,
            "title": "View one complete Memory scope",
            "description": "Return this Agent's complete Companion or actor-owned directed Relationship Memory for the current project. Hearth and mutual Memory are unassigned and invisible, including to Pi. The result is never paginated or truncated; copy one returned target unchanged into memory.write revise.",
            "inputSchema": MemoryRetrievalService::view_input_schema(),
            "outputSchema": memory_view_success_schema()
        }),
        json!({
            "name": MEMORY_SEARCH_TOOL_NAME,
            "title": "Search current Memory",
            "description": "Search active Memory that is currently accessible to this Agent. Results are discovery hints, include immutable Scope identity for safe target selection, and do not include full bodies.",
            "inputSchema": MemoryRetrievalService::search_input_schema(),
            "outputSchema": memory_search_success_schema()
        }),
        json!({
            "name": MEMORY_READ_TOOL_NAME,
            "title": "Read current Memory",
            "description": "Resolve stable Memory IDs against current Revision, lifecycle, Thread access, and Presence. Authorized current results include one copyable target; stale/deleted results never return old bodies or target identity.",
            "inputSchema": MemoryRetrievalService::read_input_schema(),
            "outputSchema": memory_read_success_schema()
        }),
        json!({
            "name": MEMORY_WRITE_TOOL_NAME,
            "title": "Write actor-bounded Memory",
            "description": "Add, propose for user confirmation, or revise only the executing Agent's own Companion Memory, or add/revise directed Relationship Memory. Group messages do not share long-term Memory. Revise must copy the exact target from the deciding memory.view or current memory.read result. Shared Hearth and mutual writes are forbidden.",
            "inputSchema": MemoryToolService::write_input_schema(),
            "outputSchema": {
                "oneOf": [
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["outcome", "memoryId", "revisionId"],
                        "properties": {
                            "outcome": {"const": "effective"},
                            "memoryId": {"type": "string"},
                            "revisionId": {"type": "string"}
                        }
                    },
                    {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["outcome", "reviewItemId"],
                        "properties": {
                            "outcome": {"const": "review_pending"},
                            "reviewItemId": {"type": "string"}
                        }
                    }
                ]
            }
        }),
    ];
    // LOOM definitions live with their adapter; keep them right after the Mission family so the
    // catalog order matches `TEAM_TOOL_NAMES`.
    let after_mission = definitions
        .iter()
        .position(|definition| definition["name"] == "mission.status")
        .map_or(definitions.len(), |index| index + 1);
    definitions.splice(
        after_mission..after_mission,
        crate::loom_tool::tool_definitions()
            .into_iter()
            .chain([loom_subagent_run_definition()])
            .chain(workspace_rpc_definitions())
            .chain(share_page_definitions()),
    );
    definitions
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::team_tool::TEAM_TOOL_NAMES;

    #[test]
    fn catalog_is_complete_and_contains_only_domain_schemas() {
        let definitions = builtin_tool_definitions();
        assert_eq!(definitions.len(), TEAM_TOOL_NAMES.len());
        assert_eq!(
            definitions
                .iter()
                .map(|definition| definition["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            TEAM_TOOL_NAMES
        );
        let serialized = serde_json::to_string(&definitions).unwrap();
        assert!(!serialized.contains("\"loomTeamTool\""));
        assert!(!serialized.contains("\"loomTeamReceipt\""));
        assert!(!serialized.contains("team.call_member"));
        assert!(!serialized.contains("loom member call"));
    }

    /// This owner is the ONLY input-schema authority for the managed Pi projection. The managed
    /// workflow set (47) and the separate managed share-page set (3) partition the catalog, and every
    /// managed operation resolves to exactly one CLOSED definition here — so the managed bridge can
    /// never grow a second schema table beside this one, and no catalog entry is unreachable or
    /// projected twice.
    ///
    /// "Closed" is read recursively, because a real Core schema is not always a flat object:
    /// `memory.view`, `memory.write`, `automation.create` and `thread.read` are rooted at `oneOf` and
    /// carry no root `properties`. A flat-root assumption here would fail — and, worse, it is what
    /// once refused the whole managed Host at load time.
    #[test]
    fn every_managed_projection_operation_has_exactly_one_closed_definition() {
        use crate::builtin_tool_transport::{
            MANAGED_SHARE_PAGE_OPERATIONS, MANAGED_WORKFLOW_OPERATIONS,
        };

        let definitions = builtin_tool_definitions();
        for operation in MANAGED_WORKFLOW_OPERATIONS
            .iter()
            .chain(MANAGED_SHARE_PAGE_OPERATIONS.iter())
        {
            let matching = definitions
                .iter()
                .filter(|definition| definition["name"].as_str() == Some(*operation))
                .collect::<Vec<_>>();
            assert_eq!(
                matching.len(),
                1,
                "{operation} must be defined exactly once"
            );
            // Closed root OR closed branches — the same rule the managed bridge applies.
            assert!(
                crate::builtin_tool_transport::closed_input_schema(&matching[0]["inputSchema"]),
                "{operation} must keep its closed input schema"
            );
            assert!(
                matching[0]["outputSchema"].is_object(),
                "{operation} must publish its output schema"
            );
        }
        for definition in definitions {
            let name = definition["name"].as_str().unwrap();
            assert!(
                MANAGED_WORKFLOW_OPERATIONS.contains(&name)
                    || MANAGED_SHARE_PAGE_OPERATIONS.contains(&name),
                "{name} is in the catalog but outside every managed projection"
            );
        }
        // The two managed sets are disjoint: a share-page operation is never reachable through the
        // model-facing workflow tool, so a model can never confirm its own share.
        for operation in MANAGED_SHARE_PAGE_OPERATIONS {
            assert!(!MANAGED_WORKFLOW_OPERATIONS.contains(&operation));
        }
    }

    /// The three managed share-page operations reach the same closed admission path as every other
    /// built-in operation. `application::handle_builtin_operation` validates the CLI input through
    /// this owner BEFORE dispatch, so an operation missing from the arms above refused every
    /// `loom share-page …` call with `builtin_tool.invalid_input` (CLI exit 1) long before Core could
    /// read the staged page — the L10 failure.
    #[test]
    fn share_page_operations_round_trip_through_the_closed_catalog() {
        let request = json!({
            "title": "本周总结",
            "expiry": "7d",
            "htmlPath": "/tmp/run-tmp/share-page-3a1f000000000000.html",
            "htmlSha256": format!("3a1f{}", "0".repeat(60)),
            "byteSize": 1024
        });
        validate_builtin_tool_input("share.page.request", &request).unwrap();
        for operation in ["share.page.confirm", "share.page.cancel"] {
            validate_builtin_tool_input(
                operation,
                &json!({"requestId": "f8d3a1c2-0000-4000-8000-000000000001"}),
            )
            .unwrap();
            // One bounded Core-issued id, and never the user's decision as an input field.
            for invalid in [
                json!({}),
                json!({"requestId": ""}),
                json!({"requestId": "f8d3a1c2-0000-4000-8000-000000000001", "confirmed": true}),
            ] {
                assert!(validate_builtin_tool_input(operation, &invalid).is_err());
            }
        }
        // The request shape stays closed: a missing, extra or out-of-range field is still refused.
        let mut extra_field = request.clone();
        extra_field["html"] = json!("<html><body>page</body></html>");
        let mut oversized = request.clone();
        oversized["byteSize"] = json!(2_097_153);
        let mut short_digest = request.clone();
        short_digest["htmlSha256"] = json!("3a1f");
        let mut unknown_expiry = request.clone();
        unknown_expiry["expiry"] = json!("forever");
        for invalid in [
            json!({"title": "本周总结"}),
            extra_field,
            oversized,
            short_digest,
            unknown_expiry,
        ] {
            assert!(validate_builtin_tool_input("share.page.request", &invalid).is_err());
        }
    }

    /// The two LOOM control tools are admitted, validated and refused exactly like every other
    /// closed tool: this owner checks the routing, not another copy of the shapes.
    #[test]
    fn loom_control_tools_round_trip_through_the_closed_catalog() {
        let stage_review = json!({
            "taskId": "t1",
            "candidateId": "lcand_example",
            "policyRevision": 1,
            "manifestHash": "0".repeat(64),
            "verdict": "pass",
            "reason": "The candidate matches every acceptance criterion.",
            "criteriaResults": [{"criterionId": "c1", "satisfied": true}]
        });
        validate_builtin_tool_input("loom.inspect", &json!({"taskId": "t1"})).unwrap();
        validate_builtin_tool_input("loom.stage-review", &stage_review).unwrap();
        // An identity the caller must never nominate, and an unknown field the model invented.
        for injected in [
            json!({"taskId": "t1", "reviewerAgentId": "agent_2", "candidateId": "lcand_example",
                "policyRevision": 1, "manifestHash": "0".repeat(64), "verdict": "pass",
                "reason": "ok", "criteriaResults": [{"criterionId": "c1", "satisfied": true}]}),
            json!({"taskId": "t1", "task_id": "t2"}),
            json!({"taskId": "t1", "verdict": "pass"}),
        ] {
            let operation = if injected.get("verdict").is_some() {
                "loom.stage-review"
            } else {
                "loom.inspect"
            };
            assert!(
                validate_builtin_tool_input(operation, &injected).is_err(),
                "{operation} still refuses {injected}"
            );
        }
        // Catalog bounds and the shared domain shape guard both run before dispatch.
        let mut short_hash = stage_review.clone();
        short_hash["manifestHash"] = json!("abc");
        let mut upper_hash = stage_review.clone();
        upper_hash["manifestHash"] = json!("A".repeat(64));
        let mut long_reason = stage_review.clone();
        long_reason["reason"] = json!("x".repeat(4001));
        let mut no_criteria = stage_review.clone();
        no_criteria["criteriaResults"] = json!([]);
        let mut unknown_criterion = stage_review.clone();
        unknown_criterion["criteriaResults"] =
            json!([{"criterionId": "c1", "satisfied": true, "futureField": 1}]);
        let mut zero_revision = stage_review.clone();
        zero_revision["policyRevision"] = json!(0);
        for invalid in [
            short_hash,
            upper_hash,
            long_reason,
            no_criteria,
            unknown_criterion,
            zero_revision,
        ] {
            assert!(
                validate_builtin_tool_input("loom.stage-review", &invalid).is_err(),
                "the closed schema still refuses {invalid}"
            );
        }
        assert!(
            validate_builtin_tool_input("loom.inspect", &json!({"taskId": ""})).is_err(),
            "an empty task id is not a task"
        );
    }

    #[test]
    fn task_descriptions_and_input_schemas_use_the_current_copy() {
        let definitions = builtin_tool_definitions();
        let definition = |name: &str| {
            definitions
                .iter()
                .find(|definition| definition["name"] == name)
                .unwrap()
        };
        let create = definition(TEAM_CREATE_TASK_TOOL_NAME);
        let update = definition(TEAM_UPDATE_TASK_TOOL_NAME);
        assert_eq!(create["description"], create["inputSchema"]["description"]);
        assert_eq!(update["description"], update["inputSchema"]["description"]);
        assert_eq!(
            definition(TEAM_GET_TASK_TOOL_NAME)["description"],
            "Read a task's current content, status and owner in this Thread."
        );
        assert_eq!(
            definition(TEAM_LIST_TASKS_TOOL_NAME)["description"],
            "List task summaries in this Thread. Use task get for details. Do not poll."
        );
        for current in [create, update] {
            assert_eq!(
                current["inputSchema"]["properties"]["description"]["description"],
                "Task scope and requirements."
            );
        }
    }

    #[test]
    fn loom_plan_description_names_the_cli_operations_reference() {
        let plan = builtin_tool_definitions()
            .iter()
            .find(|definition| definition["name"] == "loom.plan")
            .unwrap();
        assert_eq!(
            plan["description"],
            "Import the current Mission's one LOOM plan. Default Lead only. A Mission accepts one plan; it cannot be replaced. Importing starts approved automatic dispatch for assigned tasks; do not release, message, claim, or implement them in the Lead run. In multi-task plans, task acceptanceCriteria must reference only that task output; cross-task Mission criteria belong on the terminal task. Pass the plan as JSON with --input-file; the exact file shape is in the cli-operations LOOM reference."
        );
        assert_eq!(plan["inputSchema"]["additionalProperties"], false);
        assert_eq!(
            plan["inputSchema"]["required"],
            json!(["goal", "criteria", "tasks"])
        );
        assert!(plan["inputSchema"]["properties"].get("missionId").is_none());
        assert_eq!(
            plan["inputSchema"]["properties"]["dependencies"]["items"]["properties"]["condition"]["enum"],
            json!(["task_done", "artifact_accepted"])
        );
    }

    #[test]
    fn retired_context_operations_are_not_accepted() {
        assert!(
            validate_builtin_tool_input(
                "context.search",
                &json!({
                    "query": "old"
                })
            )
            .is_err()
        );
        assert!(
            validate_builtin_tool_input(
                "context.read",
                &json!({
                    "threadId": "loomcamp_01h47kvsy5fk1shh6w1g60eecf",
                    "messageId": "message-1"
                })
            )
            .is_err()
        );
        assert!(
            TEAM_TOOL_NAMES
                .iter()
                .all(|name| !name.starts_with("context."))
        );
    }

    #[test]
    fn single_chat_history_accepts_only_its_bounded_cursor_shape() {
        for valid in [json!({}), json!({"beforeSequence": 12, "limit": 50})] {
            validate_builtin_tool_input(SINGLE_CHAT_HISTORY_TOOL_NAME, &valid).unwrap();
        }
        for invalid in [
            json!({"conversationId": "conversation-1"}),
            json!({"threadId": "loomcamp_01h47kvsy5fk1shh6w1g60eecf"}),
            json!({"agentId": "agent_1"}),
            json!({"beforeSequence": 0}),
            json!({"limit": 51}),
        ] {
            assert!(validate_builtin_tool_input(SINGLE_CHAT_HISTORY_TOOL_NAME, &invalid).is_err());
        }
    }

    #[test]
    fn public_send_has_no_agent_supplied_camp_scope() {
        #[allow(clippy::into_iter_on_ref)]
        let send = builtin_tool_definitions()
            .into_iter()
            .find(|definition| definition["name"] == CAMP_MESSAGE_SEND_TOOL_NAME)
            .unwrap();
        assert!(send["inputSchema"].get("required").is_none());
        assert_eq!(send["inputSchema"]["properties"]["body"]["default"], "");
        assert_eq!(
            send["inputSchema"]["properties"]["files"]["default"],
            json!([])
        );
        assert!(send["inputSchema"]["properties"].get("threadId").is_none());
        assert!(
            send["inputSchema"]["properties"]
                .get("replyToThreadMessageId")
                .is_none()
        );
        assert!(
            validate_builtin_tool_input(
                CAMP_MESSAGE_SEND_TOOL_NAME,
                &json!({"threadId": "camp-legacy", "body": "hello"})
            )
            .is_err()
        );
        assert!(
            validate_builtin_tool_input(
                CAMP_MESSAGE_SEND_TOOL_NAME,
                &json!({"body": "hello", "replyToThreadMessageId": "message-legacy"})
            )
            .is_err()
        );
        validate_builtin_tool_input(CAMP_MESSAGE_SEND_TOOL_NAME, &json!({"body": "hello"}))
            .unwrap();
        validate_builtin_tool_input(
            CAMP_MESSAGE_SEND_TOOL_NAME,
            &json!({"files": ["report.pdf"]}),
        )
        .unwrap();
        validate_builtin_tool_input(
            CAMP_MESSAGE_SEND_TOOL_NAME,
            &json!({"body": "hello", "mentionUser": true}),
        )
        .unwrap();
        for forbidden in [
            "userId",
            "currentUserId",
            "attentionUserId",
            "mentionedUserId",
        ] {
            let mut input = json!({"body": "hello"});
            input
                .as_object_mut()
                .unwrap()
                .insert(forbidden.to_string(), json!("local_user"));
            assert!(
                validate_builtin_tool_input(CAMP_MESSAGE_SEND_TOOL_NAME, &input).is_err(),
                "{forbidden} must not cross the closed Agent input boundary"
            );
        }
    }

    #[test]
    fn ipc_input_validation_enforces_catalog_bounds_before_domain_dispatch() {
        for input in [
            json!({
                "title": "legacy",
                "assigneeAgentId": "agent_1",
                "acceptanceCriteria": ["removed"]
            }),
            json!({
                "taskId": "task_1",
                "expectedVersion": 1,
                "clearAcceptanceCriteria": true
            }),
        ] {
            let operation = if input.get("taskId").is_some() {
                TEAM_UPDATE_TASK_TOOL_NAME
            } else {
                TEAM_CREATE_TASK_TOOL_NAME
            };
            assert!(
                validate_builtin_tool_input(operation, &input).is_err(),
                "legacy Task fields must be rejected: {input}"
            );
        }
        validate_builtin_tool_input(
            TEAM_CREATE_TASK_TOOL_NAME,
            &json!({
                "title": "long description",
                "description": "x".repeat(16_000),
                "assigneeAgentId": "agent_1"
            }),
        )
        .unwrap();
        assert!(
            validate_builtin_tool_input(
                TEAM_CREATE_TASK_TOOL_NAME,
                &json!({
                    "title": "too long",
                    "description": "x".repeat(16_001),
                    "assigneeAgentId": "agent_1"
                })
            )
            .is_err()
        );
        assert!(
            validate_builtin_tool_input(TEAM_LIST_TASKS_TOOL_NAME, &json!({"statuses": []}))
                .is_err()
        );
        assert!(
            validate_builtin_tool_input(TEAM_LIST_TASKS_TOOL_NAME, &json!({"limit": 101})).is_err()
        );
        validate_builtin_tool_input(CAMP_MESSAGE_SEND_TOOL_NAME, &json!({"body": ""})).unwrap();
        validate_builtin_tool_input(TEAM_LIST_TASKS_TOOL_NAME, &json!({"limit": 100})).unwrap();
        validate_builtin_tool_input("mission.list", &json!({})).unwrap();
        validate_builtin_tool_input(
            "mission.list",
            &json!({"query": "rvm_example", "status": "in_progress", "limit": 50}),
        )
        .unwrap();
        validate_builtin_tool_input("mission.get", &json!({})).unwrap();
        validate_builtin_tool_input("mission.get", &json!({"missionId": "rvm_example"})).unwrap();
        validate_builtin_tool_input("mission.update", &json!({"description": ""})).unwrap();
        validate_builtin_tool_input("mission.status", &json!({"status": "in_progress"})).unwrap();
        for (operation, input) in [
            ("mission.get", json!({"version": 1})),
            ("mission.list", json!({"limit": 51})),
            ("mission.list", json!({"query": ""})),
            ("mission.update", json!({})),
            ("mission.update", json!({"title": "x", "version": 1})),
            (
                "mission.update",
                json!({"title": "x", "workingDirectory": "/tmp"}),
            ),
            ("mission.status", json!({"status": "running"})),
            (
                "mission.status",
                json!({"status": "completed", "sourceMessageId": ""}),
            ),
        ] {
            assert!(
                validate_builtin_tool_input(operation, &input).is_err(),
                "{operation}: {input}"
            );
        }
    }

    #[test]
    fn camp_search_and_read_accept_an_omitted_or_explicit_single_camp_target() {
        for operation in ["camp.read", "thread.read"] {
            validate_builtin_tool_input(
                operation,
                &json!({"campId":"loomcamp_01h47kvsy5fk1shh6w1g60eecf", "thread":"message_123"}),
            )
            .unwrap();
            validate_builtin_tool_input(operation, &json!({"threadId":"loomcamp_01h47kvsy5fk1shh6w1g60eecf", "replyChain":"message_123"})).unwrap();
            for mixed in [
                json!({"campId":"a", "threadId":"a"}),
                json!({"thread":"a", "replyChain":"a"}),
            ] {
                assert!(validate_builtin_tool_input(operation, &mixed).is_err());
            }
        }
        for operation in ["camp.message.send", "thread.message.send"] {
            for field in ["campId", "threadId", "conversationId"] {
                assert!(
                    validate_builtin_tool_input(
                        operation,
                        &json!({"body":"hello",field:"forbidden"})
                    )
                    .is_err()
                );
            }
        }
        validate_builtin_tool_input(CAMP_SEARCH_TOOL_NAME, &json!({"query": "amount"})).unwrap();
        validate_builtin_tool_input(
            CAMP_SEARCH_TOOL_NAME,
            &json!({
                "threadId": "7b5db24c-4a43-4cab-9217-d982b08f7691",
                "query": "amount"
            }),
        )
        .unwrap();
        validate_builtin_tool_input(CAMP_READ_TOOL_NAME, &json!({"messageId": "message_123"}))
            .unwrap();
        validate_builtin_tool_input(
            CAMP_READ_TOOL_NAME,
            &json!({
                "threadId": "7b5db24c-4a43-4cab-9217-d982b08f7691",
                "before": 42,
                "limit": 20
            }),
        )
        .unwrap();
        validate_builtin_tool_input(
            CAMP_READ_TOOL_NAME,
            &json!({"replyChain": "message_123", "limit": 100}),
        )
        .unwrap();
        validate_builtin_tool_input(CAMP_READ_TOOL_NAME, &json!({"limit": 100})).unwrap();
        for after in [0, 1, 123] {
            for input in [
                json!({"after": after}),
                json!({"replyChain": "message_123", "after": after, "limit": 100}),
            ] {
                validate_builtin_tool_input(CAMP_READ_TOOL_NAME, &input).unwrap();
            }
        }
        for invalid in [
            json!({"after": -1}),
            json!({"after": 1.5}),
            json!({"after": "20"}),
            json!({"after": null}),
            json!({"after": true}),
            json!({"before": 10, "after": 0}),
            json!({"replyChain": "message_123", "before": 10, "after": 0}),
            json!({"messageId": "message_123", "after": 0}),
            json!({"before": 0}),
        ] {
            assert!(validate_builtin_tool_input(CAMP_READ_TOOL_NAME, &invalid).is_err());
        }
        for invalid in [json!(0), json!(101), json!(-1), json!(1.5), json!("20")] {
            assert!(
                validate_builtin_tool_input(CAMP_READ_TOOL_NAME, &json!({"limit": invalid}))
                    .is_err()
            );
        }
        for legacy in [
            json!({"mode": "timeline"}),
            json!({"direction": "before"}),
            json!({"cursor": 42}),
            json!({"since": 5}),
        ] {
            assert!(validate_builtin_tool_input(CAMP_READ_TOOL_NAME, &legacy).is_err());
        }
    }

    #[test]
    fn camp_read_output_contract_distinguishes_original_and_withdrawn_items() {
        let schema = camp_read_success_schema();
        let mut item = json!({
            "threadId": "camp_123",
            "mode": "item",
            "items": [{
                "messageId": "message_123",
                "sequence": 1,
                "senderType": "agent",
                "senderId": "agent_1",
                "senderName": "Alice",
                "anchorMessageId": null,
                "createdAt": "2026-08-18T00:00:00Z",
                "body": "evidence",
                "attachmentCount": 1,
                "attachments": [{
                    "attachmentId": "attachment_123",
                    "name": "notes.txt",
                    "kind": "file",
                    "fileCount": 1,
                    "mediaType": "text/plain",
                    "byteSize": 8
                }],
                "attachmentsTruncated": false,
                "attachmentOmittedCount": 0,
                "mentions": [{"id":"agent_1","name":"Alice"}]
            }]
        });
        crate::builtin_tool_cli_output::validate_schema(&item, &schema).unwrap();
        let mut collection = item["items"][0].clone();
        for field in [
            "attachments",
            "attachmentsTruncated",
            "attachmentOmittedCount",
        ] {
            collection.as_object_mut().unwrap().remove(field);
        }
        crate::builtin_tool_cli_output::validate_schema(
            &collection,
            &message_sender_schema(collection_message_schema(false)),
        )
        .unwrap();
        collection.as_object_mut().unwrap().remove("mentions");
        assert!(
            crate::builtin_tool_cli_output::validate_schema(
                &collection,
                &message_sender_schema(collection_message_schema(false))
            )
            .is_err()
        );

        item["items"][0]["attachments"][0]
            .as_object_mut()
            .unwrap()
            .remove("kind");
        assert!(crate::builtin_tool_cli_output::validate_schema(&item, &schema).is_err());

        let mut withdrawn = json!({
            "threadId": "camp_123",
            "mode": "item",
            "items": [{
                "messageId": "message_123",
                "sequence": 1,
                "withdrawn": true,
                "displayText": "Message withdrawn"
            }]
        });
        crate::builtin_tool_cli_output::validate_schema(&withdrawn, &schema).unwrap();
        withdrawn["items"][0]["body"] = json!("erased content");
        assert!(crate::builtin_tool_cli_output::validate_schema(&withdrawn, &schema).is_err());
    }

    #[test]
    fn memory_revise_schema_requires_one_complete_copyable_target() {
        let old_shape = json!({
            "action": "revise",
            "memoryId": "memory_1",
            "baseRevisionId": "revision_1",
            "body": "Replacement durable agreement.",
            "retrievalKeys": ["replacement agreement"]
        });
        assert!(validate_builtin_tool_input(MEMORY_WRITE_TOOL_NAME, &old_shape).is_err());

        let companion = json!({
            "action": "revise",
            "target": {
                "memoryId": "memory_1",
                "revisionId": "revision_1",
                "scope": "companion"
            },
            "body": "Replacement durable agreement.",
            "retrievalKeys": ["replacement agreement"]
        });
        validate_builtin_tool_input(MEMORY_WRITE_TOOL_NAME, &companion).unwrap();

        let mut relationship = companion.clone();
        relationship["target"] = json!({
            "memoryId": "memory_1",
            "revisionId": "revision_1",
            "scope": "relationship",
            "counterpartyAgentId": "agent_3",
            "direction": "directed"
        });
        validate_builtin_tool_input(MEMORY_WRITE_TOOL_NAME, &relationship).unwrap();
        relationship["target"]["direction"] = json!("mutual");
        assert!(validate_builtin_tool_input(MEMORY_WRITE_TOOL_NAME, &relationship).is_err());

        let mut hearth = companion;
        hearth["target"] = json!({
            "memoryId": "memory_1",
            "revisionId": "revision_1",
            "scope": "hearth",
            "counterpartyAgentId": "agent_3"
        });
        assert!(validate_builtin_tool_input(MEMORY_WRITE_TOOL_NAME, &hearth).is_err());
    }
}

#[cfg(test)]
mod workspace_rpc_contract_tests {
    use super::*;

    /// `workspaceId` is an optional target, not a required field: omitting it asks
    /// Core for this Mission's only ready remote workspace, and more than one must
    /// be named. The property and its bound stay, so an explicit id is unchanged.
    #[test]
    fn workspace_operations_take_the_workspace_id_as_an_optional_target() {
        for action in ["list", "read", "write", "run"] {
            let name = format!("loom.workspace.{action}");
            let definition = builtin_tool_definitions()
                .iter()
                .find(|definition| definition["name"].as_str() == Some(name.as_str()))
                .expect("the operation is in the catalog");
            let schema = &definition["inputSchema"];
            assert!(
                !schema["required"]
                    .as_array()
                    .expect("every catalog input schema declares required")
                    .iter()
                    .any(|key| key.as_str() == Some("workspaceId")),
                "{name} must not require workspaceId"
            );
            assert_eq!(schema["properties"]["workspaceId"]["maxLength"], json!(128));
            assert!(
                schema["properties"]["workspaceId"]["description"]
                    .as_str()
                    .expect("the optional target explains itself")
                    .contains("only ready remote workspace"),
                "{name} must say how an omitted workspaceId is chosen"
            );
        }
        // The omission is a valid call; the shape each operation does need is not relaxed.
        validate_builtin_tool_input("loom.workspace.list", &json!({})).unwrap();
        validate_builtin_tool_input("loom.workspace.read", &json!({"path":"data.txt"})).unwrap();
        validate_builtin_tool_input(
            "loom.workspace.write",
            &json!({"path":"out/report.md","data":"eA=="}),
        )
        .unwrap();
        validate_builtin_tool_input("loom.workspace.run", &json!({"toolId":"git.status"})).unwrap();
        validate_builtin_tool_input(
            "loom.workspace.run",
            &json!({"toolId":"shell.command","args":["echo ready"]}),
        )
        .unwrap();
        for args in [
            json!([]),
            json!([""]),
            json!(["one", "two"]),
            json!(["bad\0command"]),
        ] {
            assert!(
                validate_builtin_tool_input(
                    "loom.workspace.run",
                    &json!({"toolId":"shell.command","args":args})
                )
                .is_err()
            );
        }
        validate_builtin_tool_input("loom.workspace.list", &json!({"workspaceId":"ws_1"})).unwrap();
        assert!(validate_builtin_tool_input("loom.workspace.read", &json!({})).is_err());
        assert!(
            validate_builtin_tool_input("loom.workspace.run", &json!({"workspaceId":"ws_1"}))
                .is_err()
        );
    }
    #[test]
    fn workspace_rpc_schema_rejects_identity_injection_arbitrary_commands_and_unbounded_results() {
        let good = json!({"workspaceId":"workspace","path":"data.txt"});
        validate_builtin_tool_input("loom.workspace.read", &good).unwrap();
        let mut foreign = good.clone();
        foreign["memberId"] = json!("foreign");
        assert!(validate_builtin_tool_input("loom.workspace.read", &foreign).is_err());
        assert!(
            validate_builtin_tool_input(
                "loom.workspace.run",
                &json!({"workspaceId":"workspace","toolId":"shell","args":[]})
            )
            .is_err()
        );
        assert!(
            validate_builtin_tool_input(
                "loom.workspace.run",
                &json!({"workspaceId":"workspace","toolId":"git.status","args":["--help"]})
            )
            .is_err()
        );
        // Write is one relative path plus complete base64 bytes. There is no
        // append mode, no delete flag, no absolute output path and no identity
        // field: every extra key is refused before a request exists.
        validate_builtin_tool_input(
            "loom.workspace.write",
            &json!({"workspaceId":"workspace","path":"out/report.md","data":"IyByZXBvcnQK"}),
        )
        .unwrap();
        validate_builtin_tool_input(
            "loom.workspace.write",
            &json!({ "workspaceId":"workspace", "path":"out/report.md", "data":"",
                     "timeoutMs":30000, "requestId":"6e71a1b4-6b19-4f86-8c18-988552586a37" }),
        )
        .unwrap();
        for refused in [
            json!({"workspaceId":"workspace","path":"out/report.md"}),
            json!({"workspaceId":"workspace","data":"eA=="}),
            json!({"workspaceId":"workspace","path":"out/report.md","data":"eA==","mode":"append"}),
            json!({"workspaceId":"workspace","path":"out/report.md","data":"eA==","delete":true}),
            json!({"workspaceId":"workspace","path":"/abs/report.md","data":"eA==","outputPath":"/tmp/x"}),
            json!({"workspaceId":"workspace","memberId":"foreign","path":"out/report.md","data":"eA=="}),
            json!({"workspaceId":"workspace","path":"out/report.md","data":["eA=="]}),
            json!({"workspaceId":"workspace","path":"out/report.md","data":"eA==","timeoutMs":0}),
        ] {
            assert!(
                validate_builtin_tool_input("loom.workspace.write", &refused).is_err(),
                "{refused} must be refused"
            );
        }
        let fixtures: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/builtin-tool-agent-output-v17.json"
        ))
        .unwrap();
        let schema = workspace_rpc_success_schema();
        let good = fixtures["loom.workspace.read"]["canonicalResult"].clone();
        validate_schema(&good, &schema).unwrap();
        let mut extra = good.clone();
        extra["archives"][0]["localPath"] = json!("C:/untrusted");
        assert!(validate_schema(&extra, &schema).is_err());
        let mut bad = good.clone();
        bad["events"][1]["body"]["result"]["text"] = json!("x".repeat(1_048_577));
        assert!(validate_schema(&bad, &schema).is_err());
        let mut wrong_tag = good.clone();
        let body = wrong_tag["events"][1]["body"].as_object_mut().unwrap();
        let kind = body.remove("kind").unwrap();
        body.insert("type".into(), kind);
        assert!(validate_schema(&wrong_tag, &schema).is_err());
        // The write result is counts only and carries no path or payload back.
        let written: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/builtin-tool-agent-output-v18.json"
        ))
        .unwrap();
        let result = written["loom.workspace.write"]["canonicalResult"].clone();
        validate_schema(&result, &schema).unwrap();
        for field in ["path", "data", "text", "encoding"] {
            let mut echoed = result.clone();
            echoed["events"][1]["body"]["result"][field] = json!("leak");
            assert!(validate_schema(&echoed, &schema).is_err(), "{field}");
        }
        let mut over = result.clone();
        over["events"][1]["body"]["result"]["bytesWritten"] = json!(1_048_577);
        assert!(validate_schema(&over, &schema).is_err());
    }

    /// The child takes one bounded task, one of two modes and two narrowing bounds. The JSON Schema
    /// bounds code points only, so the UTF-8 byte rule, the two-word mode rule and the explicit-null
    /// refusal are proven here.
    #[test]
    fn subagent_run_accepts_one_bounded_task_and_refuses_identity_depth_or_unbounded_input() {
        let definition = builtin_tool_definitions()
            .iter()
            .find(|definition| definition["name"] == LOOM_SUBAGENT_RUN_TOOL_NAME)
            .expect("the catalog must define loom.subagent.run");
        for accepted in [
            json!({"task": "Summarize the current Mission."}),
            json!({"task": "Read the README", "focus": "only the build section"}),
            json!({"task": "t", "timeoutSeconds": 1, "maxSummaryChars": 1}),
            json!({"task": "t", "timeoutSeconds": 120, "maxSummaryChars": 8192}),
            json!({"task": "t", "mode": "read_only"}),
            json!({"task": "t", "mode": "worktree_write"}),
        ] {
            validate_builtin_tool_input(LOOM_SUBAGENT_RUN_TOOL_NAME, &accepted)
                .unwrap_or_else(|error| panic!("{accepted} must be accepted: {error:#}"));
            validate_schema(&accepted, &definition["inputSchema"]).unwrap();
        }
        // `mode` is optional, closed to the two shipped words and defaults to the read-only child;
        // the required set is still exactly `task`, so an old caller payload stays valid.
        assert_eq!(definition["inputSchema"]["required"], json!(["task"]));
        assert_eq!(
            definition["inputSchema"]["properties"]["mode"]["enum"],
            json!(LOOM_SUBAGENT_MODES)
        );
        assert_eq!(
            definition["inputSchema"]["properties"]["mode"]["default"],
            json!(LOOM_SUBAGENT_MODE_READ_ONLY)
        );
        let max_task = "a".repeat(LOOM_SUBAGENT_TASK_MAX_BYTES);
        validate_builtin_tool_input(LOOM_SUBAGENT_RUN_TOOL_NAME, &json!({"task": max_task}))
            .unwrap();
        let max_focus = "f".repeat(LOOM_SUBAGENT_FOCUS_MAX_BYTES);
        validate_builtin_tool_input(
            LOOM_SUBAGENT_RUN_TOOL_NAME,
            &json!({"task": "t", "focus": max_focus}),
        )
        .unwrap();
        // 8192 two-byte characters are exactly 16384 UTF-8 bytes; the schema sees only 8192 chars,
        // so acceptance here proves the byte rule, and the next case proves the byte refusal.
        let multibyte = "é".repeat(LOOM_SUBAGENT_TASK_MAX_BYTES / 2);
        assert_eq!(multibyte.len(), LOOM_SUBAGENT_TASK_MAX_BYTES);
        validate_builtin_tool_input(LOOM_SUBAGENT_RUN_TOOL_NAME, &json!({"task": multibyte}))
            .unwrap();
        for refused in [
            json!({}),
            json!({"task": null}),
            json!({"task": ""}),
            json!({"task": "   \n\t "}),
            json!({"task": "a".repeat(LOOM_SUBAGENT_TASK_MAX_BYTES + 1)}),
            json!({"task": "é".repeat(LOOM_SUBAGENT_TASK_MAX_BYTES / 2 + 1)}),
            json!({"task": "t", "focus": null}),
            json!({"task": "t", "focus": "é".repeat(LOOM_SUBAGENT_FOCUS_MAX_BYTES / 2 + 1)}),
            json!({"task": "t", "timeoutSeconds": null}),
            json!({"task": "t", "timeoutSeconds": 0}),
            json!({"task": "t", "timeoutSeconds": 121}),
            json!({"task": "t", "timeoutSeconds": 1.5}),
            json!({"task": "t", "maxSummaryChars": null}),
            json!({"task": "t", "maxSummaryChars": 0}),
            json!({"task": "t", "maxSummaryChars": 8193}),
            json!({"task": "t", "maxSummaryChars": "8192"}),
            json!({"task": "t", "mode": null}),
            json!({"task": "t", "mode": "write"}),
            json!({"task": "t", "mode": "Worktree_Write"}),
            json!({"task": "t", "mode": ""}),
            json!({"task": "t", "mode": true}),
            json!({"task": "t", "mode": "task"}),
            json!({"task": "t", "childCallId": "child-1"}),
            json!({"task": "t", "status": "completed"}),
            json!({"task": "t", "summary": "already done"}),
            json!({"task": "t", "usage": {}}),
            json!({"task": "t", "artifactRef": null}),
            json!({"task": "t", "agentRunId": "run-1"}),
            json!({"task": "t", "depth": 1}),
            json!({"task": "t", "model": "gpt-4"}),
            json!({"task": "t", "cwd": "/"}),
            json!({"task": "t", "toolId": "shell.command"}),
            json!({"task": "t", "taskId": "task-1"}),
        ] {
            assert!(
                validate_builtin_tool_input(LOOM_SUBAGENT_RUN_TOOL_NAME, &refused).is_err(),
                "{refused} must be refused"
            );
        }
    }

    /// One child always reports its terminal status and seven nonnegative usage numbers; the audit
    /// surface never receives the task, the focus or the summary text as a field of this schema.
    #[test]
    fn subagent_run_result_is_one_closed_child_document() {
        let definition = builtin_tool_definitions()
            .iter()
            .find(|definition| definition["name"] == LOOM_SUBAGENT_RUN_TOOL_NAME)
            .expect("the catalog must define loom.subagent.run");
        let schema = &definition["outputSchema"];
        let usage = json!({
            "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0,
            "cacheWriteTokens": 0, "costUsd": 0, "contextTokens": 0, "turns": 0
        });
        for status in [
            "completed",
            "failed",
            "cancelled",
            "timed_out",
            "budget_exceeded",
        ] {
            validate_schema(
                &json!({
                    "childCallId": "child-1", "status": status, "summary": "",
                    "usage": usage, "artifactRef": null
                }),
                schema,
            )
            .unwrap_or_else(|error| panic!("{status} must be a contract status: {error:#}"));
        }
        let base = json!({
            "childCallId": "child-1", "status": "completed", "summary": "done",
            "usage": usage, "artifactRef": null
        });
        validate_schema(&base, schema).unwrap();
        for extra in [
            "task",
            "focus",
            "status_text",
            "model",
            "depth",
            "cwd",
            "toolId",
            "agentRunId",
        ] {
            let mut value = base.clone();
            value[extra] = json!("leak");
            assert!(
                validate_schema(&value, schema).is_err(),
                "{extra} must be refused"
            );
        }
        let mut unknown_status = base.clone();
        unknown_status["status"] = json!("ok");
        assert!(validate_schema(&unknown_status, schema).is_err());
        let mut negative = base.clone();
        negative["usage"]["inputTokens"] = json!(-1);
        assert!(validate_schema(&negative, schema).is_err());
        let mut missing_usage = base.clone();
        missing_usage["usage"]
            .as_object_mut()
            .unwrap()
            .remove("turns");
        assert!(validate_schema(&missing_usage, schema).is_err());
        let mut extra_usage = base.clone();
        extra_usage["usage"]["totalTokens"] = json!(1);
        assert!(validate_schema(&extra_usage, schema).is_err());
        let mut long_summary = base.clone();
        long_summary["summary"] = json!("x".repeat(8_193));
        assert!(validate_schema(&long_summary, schema).is_err());
        // `artifactRef` stays a bounded string for a later read-only artifact, and the schema also
        // admits exactly one closed worktree-evidence object; anything else is refused.
        let mut artifact = base.clone();
        artifact["artifactRef"] = json!("artifact-1");
        validate_schema(&artifact, schema).unwrap();
        for refused in [
            json!(1),
            json!(true),
            json!(""),
            json!("x".repeat(129)),
            json!(["artifact-1"]),
            json!({}),
        ] {
            let mut value = base.clone();
            value["artifactRef"] = refused.clone();
            assert!(
                validate_schema(&value, schema).is_err(),
                "{refused} must be refused as artifactRef"
            );
        }
    }

    /// The child worktree evidence rides `artifactRef` as ONE closed object: the nine contracted
    /// keys, a fixed `worktree_write` mode word, bounded paths, a bounded unique file list, a
    /// closed cleanup status and the two nullable patch fields. There is no second `status` inside
    /// it — the child's terminal status stays the top-level `status` of the same document, and
    /// `cleanupStatus` is the only worktree lifecycle. A `read_only` child keeps the shipped
    /// `null`, so its document did not change. The document below is a plain JSON fixture: Core's
    /// producer emits this JSON itself, so no second shape of it lives in Rust.
    #[test]
    fn subagent_worktree_evidence_is_one_closed_object_in_artifact_ref() {
        let definition = builtin_tool_definitions()
            .iter()
            .find(|definition| definition["name"] == LOOM_SUBAGENT_RUN_TOOL_NAME)
            .expect("the catalog must define loom.subagent.run");
        let schema = &definition["outputSchema"];
        let document = json!({
            "mode": "worktree_write",
            "worktreePath": "C:/runs/run-1/worktrees/child-1",
            "branchOrRef": "loom/child-1",
            "baseSha": "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
            "changedFiles": ["crates/loom-core/src/team_tool_catalog.rs"],
            "diffSummary": "1 file changed, 12 insertions(+), 3 deletions(-)",
            "cleanupStatus": "retained",
            // A child that changed nothing: both patch fields are present and `null`.
            "patchPath": null,
            "patchSha256": null
        });
        let keys = document.as_object().expect("the evidence is one object");
        assert_eq!(keys.len(), 9, "the evidence carries exactly nine keys");
        for key in [
            "mode",
            "worktreePath",
            "branchOrRef",
            "baseSha",
            "changedFiles",
            "diffSummary",
            "cleanupStatus",
            "patchPath",
            "patchSha256",
        ] {
            assert!(keys.contains_key(key), "artifactRef evidence needs {key}");
        }
        let usage = json!({
            "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "costUsd": 0, "contextTokens": 0, "turns": 0
        });
        let result = json!({
            "childCallId": "child-1", "status": "completed", "summary": "done",
            "usage": usage, "artifactRef": document
        });
        validate_schema(&result, schema).unwrap();
        // Every documented cleanup status is one the schema admits.
        for status in LOOM_SUBAGENT_CLEANUP_STATUSES {
            let mut value = result.clone();
            value["artifactRef"]["cleanupStatus"] = json!(status);
            validate_schema(&value, schema).unwrap_or_else(|error| {
                panic!("{status} must be a contract cleanup status: {error:#}")
            });
        }
        // Each way the evidence can be wrong is refused, never projected.
        for (field, wrong) in [
            ("mode", json!("read_only")),
            ("mode", json!(null)),
            ("worktreePath", json!("")),
            ("worktreePath", json!(42)),
            ("worktreePath", json!("x".repeat(1_025))),
            ("branchOrRef", json!("")),
            ("baseSha", json!("abc12")),
            ("baseSha", json!("a".repeat(65))),
            ("changedFiles", json!(["same", "same"])),
            ("changedFiles", json!([""])),
            (
                "changedFiles",
                json!(vec!["f"; LOOM_SUBAGENT_WORKTREE_CHANGED_FILES_MAX + 1]),
            ),
            (
                "diffSummary",
                json!("x".repeat(LOOM_SUBAGENT_WORKTREE_DIFF_SUMMARY_CHARS_MAX as usize + 1)),
            ),
            ("cleanupStatus", json!("gone")),
            ("cleanupStatus", json!(null)),
            // The two patch fields are nullable but bounded: an empty path, a non-string and an
            // over-long path are refused, and a digest that is not one full SHA-256 is refused.
            ("patchPath", json!("")),
            ("patchPath", json!(42)),
            ("patchPath", json!("x".repeat(1_025))),
            ("patchSha256", json!("")),
            ("patchSha256", json!("a".repeat(63))),
            ("patchSha256", json!("a".repeat(65))),
            ("patchSha256", json!(true)),
        ] {
            let mut value = result.clone();
            value["artifactRef"][field] = wrong.clone();
            assert!(
                validate_schema(&value, schema).is_err(),
                "artifactRef.{field} = {wrong} must be refused"
            );
        }
        // Both patch fields are genuinely nullable (a child that changed nothing) and both are
        // real strings when a patch was exported: the same closed object, two legal states.
        let exported = json!({
            "patchPath": "C:/runs/run-1/pi-subagent-patches/child-1.patch",
            "patchSha256": "b".repeat(64),
        });
        for (field, value) in [
            ("patchPath", exported["patchPath"].clone()),
            ("patchSha256", exported["patchSha256"].clone()),
        ] {
            let mut document = result.clone();
            document["artifactRef"][field] = value;
            validate_schema(&document, schema)
                .unwrap_or_else(|error| panic!("a non-null {field} must be contracted: {error:#}"));
        }
        let mut both_null = result.clone();
        both_null["artifactRef"]["patchPath"] = json!(null);
        both_null["artifactRef"]["patchSha256"] = json!(null);
        validate_schema(&both_null, schema).unwrap();
        // A missing key and an undeclared key are both refused: the object is closed.
        for field in [
            "mode",
            "worktreePath",
            "branchOrRef",
            "baseSha",
            "changedFiles",
            "diffSummary",
            "cleanupStatus",
            "patchPath",
            "patchSha256",
        ] {
            let mut value = result.clone();
            value["artifactRef"]
                .as_object_mut()
                .expect("the evidence is one object")
                .remove(field);
            assert!(
                validate_schema(&value, schema).is_err(),
                "artifactRef requires {field}"
            );
        }
        let mut extra = result.clone();
        extra["artifactRef"]["status"] = json!("completed");
        assert!(
            validate_schema(&extra, schema).is_err(),
            "artifactRef carries no second status"
        );
        // The patch fields are the only patch surface the contract admits: no export status, no
        // digest algorithm, no size or file count leaves Core as a second field.
        for undeclared in ["patchStatus", "patchBytes", "patchFiles"] {
            let mut value = result.clone();
            value["artifactRef"][undeclared] = json!("leak");
            assert!(
                validate_schema(&value, schema).is_err(),
                "artifactRef must refuse {undeclared}"
            );
        }
    }
}
