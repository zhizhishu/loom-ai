use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::OnceLock,
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::team_tool_catalog::builtin_tool_definitions;

pub const BUILTIN_TOOL_CONTRACT_VERSION: u32 = 46;
pub const BUILTIN_TOOL_IPC_PROTOCOL_VERSION: u32 = 3;
pub const BUILTIN_TOOL_ENVELOPE_VERSION: u32 = 2;
pub const BUILTIN_TOOL_CLI_COMMAND_VERSION: u32 = 46;
pub const BUILTIN_TOOL_AGENT_OUTPUT_CONTRACT_VERSION: u32 = 15;
pub const BUILTIN_TOOL_RUNTIME_CAPABILITY: &str = "builtin_cli.transport.v46";
pub const LOOM_AGENT_CLI_ENV: &str = "LOOM_AGENT_CLI";
pub const LOOM_CLI_CONTEXT_ENV: &str = "LOOM_CLI_CONTEXT";
pub const LOOM_RUN_TMP_ENV: &str = "LOOM_RUN_TMP";
/// This Run's durable Camp attachment output root (`attachment_authorization.output_root`).
///
/// Core sets it on a Pi Host launch so the managed bridge can materialize generated copies where
/// they outlive the Run. It carries no new authority: it is the same directory `RUN_FACTS` already
/// publishes to the Run as `attachmentOutputRoot`.
pub const LOOM_ATTACHMENT_OUTPUT_DIR_ENV: &str = "LOOM_ATTACHMENT_OUTPUT_DIR";
/// Per-invocation request identity for the managed LOOM workflow tool.
///
/// The Pi managed bridge sets this on the exact child process it spawns, derived from the provider
/// tool-call id plus the authenticated Run binding and the operation. It is never read from model
/// output, so a payload can never name its own command identity. The CLI accepts it for the managed
/// operations only (`accepts_managed_request_id`); every other operation keeps its previous
/// request-id behaviour.
pub const LOOM_BUILTIN_REQUEST_ID_ENV: &str = "LOOM_BUILTIN_REQUEST_ID";
/// The complete operation set the managed workflow tool (`loom_loom`) may reach: the ten LOOM
/// business operations the CLI already ships, plus the one bounded child (`loom.subagent.run`) —
/// read-only unless that call names `worktree_write`, in which case Core's own live claim gate and
/// not this bridge decides — plus the three workspace RPC operations a managed Run needs to move real
/// bytes into and out of its authorized workspace, plus approved workspace run/poll/cancel, plus
/// the one ordinary group send that turns those bytes into an attachment, plus the on-demand
/// directory/Memory/Mission/task/thread/automation/Member reads and writes a managed Run needs to
/// orient itself before it acts.
///
/// This is a CLOSED set: every entry is a shipped CLI identity ([`BUILTIN_TOOL_CLI_IDENTITIES`]),
/// every entry resolves to exactly one `team_tool_catalog` definition (the only schema authority),
/// and the set is exactly the CLI identities minus [`MANAGED_SHARE_PAGE_OPERATIONS`] — the share
/// bridge is a separate managed tool, and `share.page.confirm` must never be reachable from the
/// model-facing workflow tool (a model cannot confirm its own share).
///
/// Native `bash`, MCP and every other operation stay outside it.
///
/// The first eighteen entries are the original managed delivery set and keep their order so the
/// published workflow Host contract only ever grows by appending.
pub const MANAGED_WORKFLOW_OPERATIONS: [&str; 47] = [
    "loom.status",
    "loom.skill_suggest",
    "loom.plan",
    "loom.release",
    "loom.claim",
    "loom.claim_heartbeat",
    "loom.evidence",
    "loom.submit",
    "loom.inspect",
    "loom.stage-review",
    "loom.subagent.run",
    "loom.workspace.list",
    "loom.workspace.read",
    "loom.workspace.write",
    "loom.workspace.run",
    "loom.workspace.poll",
    "loom.workspace.cancel",
    "thread.message.send",
    // The on-demand directory tier. Each of these is an existing CLI identity whose input schema
    // and Core handler already exist; the managed bridge adds reach, never a second schema.
    "memory.view",
    "memory.search",
    "memory.read",
    "memory.write",
    "mission.list",
    "mission.get",
    "mission.update",
    "mission.status",
    "team.create_task",
    "team.get_task",
    "team.list_tasks",
    "team.update_task",
    "thread.list",
    "thread.search",
    "thread.read",
    "thread.runs",
    "single_chat.history",
    "history.search",
    "automation.list",
    "automation.get",
    "automation.create",
    "automation.run",
    "automation.close",
    "automation.update",
    "automation.delete",
    "member.list",
    "member.get",
    "member.update",
    "member.create",
];

pub fn is_managed_workflow_operation(operation: &str) -> bool {
    MANAGED_WORKFLOW_OPERATIONS.contains(&operation)
}

/// The fixed CLI words for one built-in operation, derived from [`BUILTIN_TOOL_CLI_IDENTITIES`].
///
/// This is the ONE place a managed operation's argv is named, so the managed workflow contract the
/// Host materializes and the CLI's own parser can never disagree: the model never supplies a word,
/// and a new operation cannot invent one. `thread.message.send` is the single one-word form.
pub fn builtin_tool_cli_argv(operation: &str) -> Option<Vec<String>> {
    let identity = builtin_tool_identity_by_operation(operation)?;
    Some(if identity.action.is_empty() {
        vec![identity.group.to_string()]
    } else {
        vec![identity.group.to_string(), identity.action.to_string()]
    })
}

/// The CLI group word (`loom`, `workspace`, `memory`, `task`, …) one operation belongs to.
///
/// Discovery groups by this word, so a managed Run can ask for one family at a time instead of
/// receiving every schema at once.
pub fn managed_workflow_group(operation: &str) -> Option<&'static str> {
    builtin_tool_identity_by_operation(operation).map(|identity| identity.group)
}

/// How one managed operation behaves, for the projection-coverage test and for the documentation
/// the bridge publishes. It is NOT a second authorization path: Core remains the only authority,
/// and [`Self::UserConfirmed`] exists precisely to record that Core's own user confirmation sits in
/// front of the operation and must never be bypassed by the bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedWorkflowEffect {
    /// Reads only; no domain state changes.
    ReadOnly,
    /// Changes domain state under Core's normal per-operation authorization.
    Mutating,
    /// Changes domain state AND requires a real user confirmation Core itself enforces
    /// (`member.user_confirmation_required`). The bridge can never supply that confirmation.
    UserConfirmed,
}

/// The behaviour classification of one managed operation (`None` for anything outside the closed
/// set, and `None` for a member of it whose class nobody decided yet).
///
/// This is the OPERATION-level class, and it stays exactly as shipped for `loom.subagent.run`: the
/// child was classified as the read-only child, and reading is still the default. It is deliberately
/// input-blind. A call may name `mode: worktree_write`, and that widens what the CHILD may do — but
/// the authority for it is not this table. The live fenced claim gate in Core's production subagent
/// plan (`pi::subagent::derive_plan`) refuses `worktree_write` without the parent Run's live claim
/// triple and re-reads the parent grant for the whole child lifetime; that gate is load-bearing and
/// no bridge can supply the claim it checks. Nothing here may be read as permission.
///
/// The mutating remainder is enumerated explicitly on purpose: a catch-all `_ => Mutating` would
/// silently classify a future operation, and the projection-coverage test would then prove nothing.
pub fn managed_workflow_effect(operation: &str) -> Option<ManagedWorkflowEffect> {
    if !is_managed_workflow_operation(operation) {
        return None;
    }
    Some(match operation {
        // Core asks the User before either mutation, so neither is plain mutating.
        "member.create" | "member.update" => ManagedWorkflowEffect::UserConfirmed,
        // Reads: memory, mission, task lookup, thread, history, automation views, member views,
        // workspace listing/reading, LOOM status/inspection/claim polling, and the child operation,
        // whose read-only default this class records. A `worktree_write` child is authorized by the
        // live fenced claim gate in `pi::subagent::derive_plan`, never by this classification.
        "memory.view"
        | "memory.search"
        | "memory.read"
        | "mission.list"
        | "mission.get"
        | "team.get_task"
        | "team.list_tasks"
        | "thread.list"
        | "thread.search"
        | "thread.read"
        | "thread.runs"
        | "single_chat.history"
        | "history.search"
        | "automation.list"
        | "automation.get"
        | "member.list"
        | "member.get"
        | "loom.status"
        | "loom.inspect"
        | "loom.subagent.run"
        | "loom.workspace.list"
        | "loom.workspace.read"
        | "loom.workspace.poll" => ManagedWorkflowEffect::ReadOnly,
        // Every remaining mutation, named one by one: a new managed operation has NO class until
        // somebody decides it, so the coverage test below cannot pass by inheritance.
        "loom.skill_suggest"
        | "loom.plan"
        | "loom.release"
        | "loom.claim"
        | "loom.claim_heartbeat"
        | "loom.evidence"
        | "loom.submit"
        | "loom.stage-review"
        | "loom.workspace.write"
        | "loom.workspace.run"
        | "loom.workspace.cancel"
        | "thread.message.send"
        | "memory.write"
        | "mission.update"
        | "mission.status"
        | "team.create_task"
        | "team.update_task"
        | "automation.create"
        | "automation.run"
        | "automation.close"
        | "automation.update"
        | "automation.delete" => ManagedWorkflowEffect::Mutating,
        _ => return None,
    })
}

/// A schema is closed when every object that declares `properties` also forbids undeclared ones; a
/// container that declares none (`oneOf`/`anyOf` branches) delegates the rule to its branches.
///
/// This is the projection-side reading of Core's own schemas, used by the tests of BOTH owners (the
/// transport projection and `team_tool_catalog`), so neither can invent a flatter assumption than
/// the schemas Core actually ships (`memory.view`, `memory.write`, `automation.create` and
/// `thread.read` are rooted at `oneOf`).
#[cfg(test)]
pub(crate) fn closed_input_schema(schema: &Value) -> bool {
    let Some(object) = schema.as_object() else {
        return false;
    };
    let mut closed = true;
    if object.get("properties").is_some_and(Value::is_object)
        && object.get("additionalProperties") != Some(&Value::Bool(false))
    {
        closed = false;
    }
    for keyword in ["oneOf", "anyOf", "allOf"] {
        if let Some(variants) = object.get(keyword).and_then(Value::as_array) {
            for variant in variants {
                closed &= closed_input_schema(variant);
            }
        }
    }
    closed
}

/// The three managed share-page operations the `loom_share_page` tool reaches: request → user
/// dialog → confirm/cancel. They are their own managed bridge, so they stay outside
/// [`MANAGED_WORKFLOW_OPERATIONS`] — that set IS the workflow Host contract
/// (`pi::managed_workflow_contract`) and its published fixture — while still taking their request
/// identity from `LOOM_BUILTIN_REQUEST_ID` exactly like the workflow tool.
pub const MANAGED_SHARE_PAGE_OPERATIONS: [&str; 3] = [
    "share.page.request",
    "share.page.confirm",
    "share.page.cancel",
];

/// Whether the CLI accepts a bridge-supplied request identity for this operation. A managed bridge
/// names each call's request id through `LOOM_BUILTIN_REQUEST_ID`; every other operation keeps its
/// previous request-id behaviour, so an inherited value can never name another tool's command.
pub fn accepts_managed_request_id(operation: &str) -> bool {
    is_managed_workflow_operation(operation) || MANAGED_SHARE_PAGE_OPERATIONS.contains(&operation)
}
pub const COMPACTION_HOOK_IPC_PROTOCOL_VERSION: u32 = 1;
pub const COMPACTION_OBSERVATION_IPC_KIND: &str = "compaction_observation";
pub const COMPACTION_OBSERVATION_OUTBOX_SCHEMA_VERSION: u32 = 1;

pub use loom_local_ipc::LocalIpcEndpoint;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolLeaseContext {
    pub execution_root: String,
    pub run_tmp: String,
    pub lease_id: String,
    pub lease_generation: u64,
    pub lease_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolCliContext {
    pub contract_version: u32,
    pub ipc_protocol_version: u32,
    pub core_endpoint: LocalIpcEndpoint,
    pub process_id: String,
    pub process_token: String,
    pub lease: Option<BuiltinToolLeaseContext>,
    #[serde(default)]
    pub tasks_enabled: bool,
}

impl BuiltinToolCliContext {
    pub fn auth(&self) -> Result<BuiltinToolAuth> {
        if self.contract_version != BUILTIN_TOOL_CONTRACT_VERSION
            || self.ipc_protocol_version != BUILTIN_TOOL_IPC_PROTOCOL_VERSION
        {
            bail!("Built-in Tool CLI context version is unsupported");
        }
        self.core_endpoint.validate()?;
        if self.process_id.trim().is_empty() || self.process_token.trim().is_empty() {
            bail!("Built-in Tool CLI context is incomplete");
        }
        let lease = self
            .lease
            .as_ref()
            .context("Built-in Tool CLI is not bound to an active AgentRun")?;
        if lease.lease_id.trim().is_empty()
            || lease.lease_generation == 0
            || lease.lease_token.trim().is_empty()
            || !std::path::Path::new(&lease.execution_root).is_absolute()
            || !std::path::Path::new(&lease.run_tmp).is_absolute()
        {
            bail!("Built-in Tool active lease is incomplete");
        }
        Ok(BuiltinToolAuth {
            process_id: self.process_id.clone(),
            process_token: self.process_token.clone(),
            lease_id: lease.lease_id.clone(),
            lease_generation: lease.lease_generation,
            lease_token: lease.lease_token.clone(),
        })
    }

    pub fn process_auth(&self) -> Result<(String, String)> {
        if self.contract_version != BUILTIN_TOOL_CONTRACT_VERSION
            || self.ipc_protocol_version != BUILTIN_TOOL_IPC_PROTOCOL_VERSION
            || self.process_id.trim().is_empty()
            || self.process_token.trim().is_empty()
        {
            bail!("Built-in Tool process context is incomplete");
        }
        self.core_endpoint.validate()?;
        Ok((self.process_id.clone(), self.process_token.clone()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionHookIpcRequest {
    pub kind: String,
    pub ipc_protocol_version: u32,
    pub process_id: String,
    pub process_token: String,
    pub request_id: String,
    pub adapter_kind: String,
    pub host_instance_id: String,
    pub native_session_id: String,
    pub hook_event_name: String,
    pub trigger: String,
    pub source_event_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_auth: Option<BuiltinToolAuth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionHookIpcResponse {
    pub accepted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionObservationOutboxRecord {
    pub schema_version: u32,
    pub request_id: String,
    pub adapter_kind: String,
    pub host_instance_id: String,
    pub relay_process_id: String,
    pub native_session_id: String,
    pub hook_event_name: String,
    pub trigger: String,
    pub source_event_digest: String,
    pub observed_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuiltinToolCliIdentity {
    pub operation: &'static str,
    pub group: &'static str,
    pub action: &'static str,
}

pub const BUILTIN_TOOL_CLI_IDENTITIES: [BuiltinToolCliIdentity; 50] = [
    BuiltinToolCliIdentity {
        operation: "share.page.request",
        group: "share-page",
        action: "request",
    },
    BuiltinToolCliIdentity {
        operation: "share.page.confirm",
        group: "share-page",
        action: "confirm",
    },
    BuiltinToolCliIdentity {
        operation: "share.page.cancel",
        group: "share-page",
        action: "cancel",
    },
    BuiltinToolCliIdentity {
        operation: "thread.message.send",
        group: "send",
        action: "",
    },
    BuiltinToolCliIdentity {
        operation: "member.list",
        group: "member",
        action: "list",
    },
    BuiltinToolCliIdentity {
        operation: "member.get",
        group: "member",
        action: "get",
    },
    BuiltinToolCliIdentity {
        operation: "member.update",
        group: "member",
        action: "update",
    },
    BuiltinToolCliIdentity {
        operation: "member.create",
        group: "member",
        action: "create",
    },
    BuiltinToolCliIdentity {
        operation: "team.create_task",
        group: "task",
        action: "create",
    },
    BuiltinToolCliIdentity {
        operation: "team.get_task",
        group: "task",
        action: "get",
    },
    BuiltinToolCliIdentity {
        operation: "team.list_tasks",
        group: "task",
        action: "list",
    },
    BuiltinToolCliIdentity {
        operation: "team.update_task",
        group: "task",
        action: "update",
    },
    BuiltinToolCliIdentity {
        operation: "thread.list",
        group: "thread",
        action: "list",
    },
    BuiltinToolCliIdentity {
        operation: "thread.search",
        group: "thread",
        action: "search",
    },
    BuiltinToolCliIdentity {
        operation: "thread.read",
        group: "thread",
        action: "read",
    },
    BuiltinToolCliIdentity {
        operation: "thread.runs",
        group: "thread",
        action: "runs",
    },
    BuiltinToolCliIdentity {
        operation: "single_chat.history",
        group: "single-chat",
        action: "history",
    },
    BuiltinToolCliIdentity {
        operation: "history.search",
        group: "history",
        action: "search",
    },
    BuiltinToolCliIdentity {
        operation: "memory.view",
        group: "memory",
        action: "view",
    },
    BuiltinToolCliIdentity {
        operation: "memory.search",
        group: "memory",
        action: "search",
    },
    BuiltinToolCliIdentity {
        operation: "memory.read",
        group: "memory",
        action: "read",
    },
    BuiltinToolCliIdentity {
        operation: "memory.write",
        group: "memory",
        action: "write",
    },
    BuiltinToolCliIdentity {
        operation: "mission.list",
        group: "mission",
        action: "list",
    },
    BuiltinToolCliIdentity {
        operation: "mission.get",
        group: "mission",
        action: "get",
    },
    BuiltinToolCliIdentity {
        operation: "mission.update",
        group: "mission",
        action: "update",
    },
    BuiltinToolCliIdentity {
        operation: "mission.status",
        group: "mission",
        action: "status",
    },
    BuiltinToolCliIdentity {
        operation: "loom.status",
        group: "loom",
        action: "status",
    },
    BuiltinToolCliIdentity {
        operation: "loom.skill_suggest",
        group: "loom",
        action: "skill-suggest",
    },
    BuiltinToolCliIdentity {
        operation: "loom.plan",
        group: "loom",
        action: "plan",
    },
    BuiltinToolCliIdentity {
        operation: "loom.release",
        group: "loom",
        action: "release",
    },
    BuiltinToolCliIdentity {
        operation: "loom.claim",
        group: "loom",
        action: "claim",
    },
    // The one operation whose payload names a claim: the CLI word stays hyphenated like the other
    // multi-word LOOM actions, while the operation keeps its `loom.*` name.
    BuiltinToolCliIdentity {
        operation: "loom.claim_heartbeat",
        group: "loom",
        action: "claim-heartbeat",
    },
    BuiltinToolCliIdentity {
        operation: "loom.evidence",
        group: "loom",
        action: "evidence",
    },
    BuiltinToolCliIdentity {
        operation: "loom.submit",
        group: "loom",
        action: "submit",
    },
    BuiltinToolCliIdentity {
        operation: "loom.inspect",
        group: "loom",
        action: "inspect",
    },
    BuiltinToolCliIdentity {
        operation: "loom.stage-review",
        group: "loom",
        action: "stage-review",
    },
    BuiltinToolCliIdentity {
        operation: "loom.subagent.run",
        group: "loom",
        action: "subagent-run",
    },
    BuiltinToolCliIdentity {
        operation: "loom.workspace.list",
        group: "workspace",
        action: "list",
    },
    BuiltinToolCliIdentity {
        operation: "loom.workspace.read",
        group: "workspace",
        action: "read",
    },
    BuiltinToolCliIdentity {
        operation: "loom.workspace.write",
        group: "workspace",
        action: "write",
    },
    BuiltinToolCliIdentity {
        operation: "loom.workspace.run",
        group: "workspace",
        action: "run",
    },
    BuiltinToolCliIdentity {
        operation: "loom.workspace.poll",
        group: "workspace",
        action: "poll",
    },
    BuiltinToolCliIdentity {
        operation: "loom.workspace.cancel",
        group: "workspace",
        action: "cancel",
    },
    BuiltinToolCliIdentity {
        operation: "automation.list",
        group: "automation",
        action: "list",
    },
    BuiltinToolCliIdentity {
        operation: "automation.get",
        group: "automation",
        action: "get",
    },
    BuiltinToolCliIdentity {
        operation: "automation.create",
        group: "automation",
        action: "create",
    },
    BuiltinToolCliIdentity {
        operation: "automation.run",
        group: "automation",
        action: "run",
    },
    BuiltinToolCliIdentity {
        operation: "automation.close",
        group: "automation",
        action: "close",
    },
    BuiltinToolCliIdentity {
        operation: "automation.update",
        group: "automation",
        action: "update",
    },
    BuiltinToolCliIdentity {
        operation: "automation.delete",
        group: "automation",
        action: "delete",
    },
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolAuth {
    pub process_id: String,
    pub process_token: String,
    pub lease_id: String,
    pub lease_generation: u64,
    pub lease_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BuiltinToolIpcRequestBody {
    Invoke {
        request_id: String,
        operation: String,
        input: Value,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "sendInputFilePath"
        )]
        send_input_file_path: Option<String>,
    },
}

/// A display-only source identity. Never opens the file or resolves symlinks.
pub fn normalize_send_input_file_path(path: &Path) -> Option<String> {
    let path = crate::runtime_diff::normalize_absolute_path(path)?;
    let path = path.to_str()?;
    (!path.contains('\0')).then(|| path.replace('\\', "/"))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolIpcRequest {
    pub ipc_protocol_version: u32,
    #[serde(flatten)]
    pub auth: BuiltinToolAuth,
    #[serde(flatten)]
    pub body: BuiltinToolIpcRequestBody,
}

/// Hermes identifies the logical native session; Core resolves the current
/// execution exactly once. No context exchange or CLI-supplied Run identity.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HermesSessionIpcRequest {
    pub source: HermesSessionSource,
    pub native_session_id: String,
    #[serde(flatten)]
    pub body: BuiltinToolIpcRequestBody,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum HermesSessionSource {
    #[serde(rename = "hermes_native_session")]
    NativeSession,
}

/// One endpoint for the current Core instance, never a Session/Run map.
/// The Windows host layout resolves to `%LOCALAPPDATA%\LOOM`; `data_local_dir`
/// is the same Known Folder this build's private storage already uses.
pub fn builtin_tool_discovery_path() -> Result<std::path::PathBuf> {
    Ok(dirs::data_local_dir()
        .context("LOOM data directory is unavailable")?
        .join("LOOM")
        .join("builtin-tools")
        .join("connection.json"))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BuiltinToolIpcResponse {
    Envelope {
        envelope: BuiltinToolInvocationEnvelope,
    },
    Error {
        error: BuiltinToolIpcError,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolIpcError {
    pub code: String,
    pub message: String,
}

impl BuiltinToolIpcResponse {
    pub fn ipc_error(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Error {
            error: BuiltinToolIpcError {
                code: code.into(),
                message: message.into(),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BuiltinToolRecovery {
    FixInput,
    RefreshThenDecide,
    RetrySameRequest,
    Stop,
    ConfirmOutcome,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolError {
    pub code: String,
    pub message: String,
    pub recovery: BuiltinToolRecovery,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolInvocationEnvelope {
    pub contract_version: u32,
    pub ok: bool,
    pub operation: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<BuiltinToolError>,
}

impl BuiltinToolInvocationEnvelope {
    pub fn success(operation: &str, request_id: &str, result: Value) -> Result<Self> {
        let envelope = Self {
            contract_version: BUILTIN_TOOL_ENVELOPE_VERSION,
            ok: true,
            operation: operation.to_string(),
            request_id: request_id.to_string(),
            result: Some(result),
            error: None,
        };
        envelope.validate()?;
        Ok(envelope)
    }

    pub fn rejected(operation: &str, request_id: &str, error: BuiltinToolError) -> Result<Self> {
        let envelope = Self {
            contract_version: BUILTIN_TOOL_ENVELOPE_VERSION,
            ok: false,
            operation: operation.to_string(),
            request_id: request_id.to_string(),
            result: None,
            error: Some(error),
        };
        envelope.validate()?;
        Ok(envelope)
    }

    pub fn validate(&self) -> Result<()> {
        if self.contract_version != BUILTIN_TOOL_ENVELOPE_VERSION {
            bail!("unknown Built-in Tool envelope contract version");
        }
        if builtin_tool_identity_by_operation(&self.operation).is_none() {
            bail!("Built-in Tool envelope operation is not canonical");
        }
        uuid::Uuid::parse_str(&self.request_id)
            .context("Built-in Tool envelope requestId must be a UUID")?;
        match (self.ok, self.result.as_ref(), self.error.as_ref()) {
            (true, Some(result), None) => {
                validate_canonical_operation_result(result, Some(&self.operation))?;
            }
            (false, None, Some(error)) => {
                if error.code.trim().is_empty() || error.message.trim().is_empty() {
                    bail!("Built-in Tool error code and message must not be empty");
                }
                if error
                    .details
                    .as_ref()
                    .is_some_and(|details| !details.is_object())
                {
                    bail!("Built-in Tool error details must be an object");
                }
            }
            _ => bail!("Built-in Tool envelope must contain exactly one of result or error"),
        };
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolListItem {
    pub name: String,
    pub command: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolList {
    pub contract_version: u32,
    pub operations: Vec<BuiltinToolListItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolArgument {
    pub flag: String,
    pub field: String,
    pub value_kind: String,
    pub repeatable: bool,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolErrorContract {
    pub code: String,
    pub recovery: BuiltinToolRecovery,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolEnvelopeContract {
    pub version: u32,
    pub schema: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinToolDescription {
    pub contract_version: u32,
    pub name: String,
    pub command: Vec<String>,
    pub summary: String,
    pub arguments: Vec<BuiltinToolArgument>,
    pub input_schema: Value,
    pub result_schema: Value,
    pub agent_output_schema: Value,
    pub projection_identity: String,
    pub errors: Vec<BuiltinToolErrorContract>,
    pub envelope_contract: BuiltinToolEnvelopeContract,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct CatalogOperation {
    name: String,
    command: Vec<String>,
    summary: String,
    arguments: Vec<BuiltinToolArgument>,
    input_schema: Value,
    result_schema: Value,
    agent_output_schema: Value,
    projection_identity: String,
    errors: Vec<BuiltinToolErrorContract>,
}

pub fn builtin_tool_identity_by_operation(operation: &str) -> Option<BuiltinToolCliIdentity> {
    let operation = crate::thread_compat::canonical_operation(operation);
    BUILTIN_TOOL_CLI_IDENTITIES
        .iter()
        .copied()
        .find(|identity| identity.operation == operation)
}

pub fn builtin_tool_identity_by_command(
    group: &str,
    action: &str,
) -> Option<BuiltinToolCliIdentity> {
    let group = if group == "camp" { "thread" } else { group };
    BUILTIN_TOOL_CLI_IDENTITIES
        .iter()
        .copied()
        .find(|identity| identity.group == group && identity.action == action)
}

pub fn builtin_tool_list(tasks_enabled: bool) -> Result<BuiltinToolList> {
    let definitions = catalog_operations()?;
    Ok(BuiltinToolList {
        contract_version: BUILTIN_TOOL_CONTRACT_VERSION,
        operations: definitions
            .iter()
            .filter(|definition| {
                tasks_enabled || !crate::task_capability::is_task_operation(&definition.name)
            })
            .map(|definition| BuiltinToolListItem {
                name: definition.name.clone(),
                command: definition.command.clone(),
                summary: definition.summary.clone(),
            })
            .collect(),
    })
}

pub fn builtin_tool_description(
    operation: &str,
    tasks_enabled: bool,
) -> Result<BuiltinToolDescription> {
    let operation = crate::thread_compat::canonical_operation(operation);
    anyhow::ensure!(
        tasks_enabled || !crate::task_capability::is_task_operation(operation),
        "{}: {}",
        crate::task_capability::DISABLED_CODE,
        crate::task_capability::DISABLED_MESSAGE
    );
    let definitions = catalog_operations()?;
    let definition = definitions
        .iter()
        .find(|definition| definition.name == operation)
        .cloned()
        .with_context(|| format!("unknown Built-in Tool operation: {operation}"))?;
    Ok(BuiltinToolDescription {
        contract_version: BUILTIN_TOOL_CONTRACT_VERSION,
        name: definition.name,
        command: definition.command,
        summary: definition.summary,
        arguments: definition.arguments,
        input_schema: definition.input_schema,
        result_schema: definition.result_schema,
        agent_output_schema: definition.agent_output_schema,
        projection_identity: definition.projection_identity,
        errors: definition.errors,
        envelope_contract: BuiltinToolEnvelopeContract {
            version: BUILTIN_TOOL_ENVELOPE_VERSION,
            schema: builtin_tool_envelope_schema(),
        },
    })
}

fn catalog_operations() -> Result<&'static [CatalogOperation]> {
    static CATALOG: OnceLock<std::result::Result<Vec<CatalogOperation>, String>> = OnceLock::new();
    CATALOG
        .get_or_init(|| build_catalog_operations().map_err(|error| format!("{error:#}")))
        .as_ref()
        .map(Vec::as_slice)
        .map_err(|error| anyhow::anyhow!(error.clone()))
}

fn build_catalog_operations() -> Result<Vec<CatalogOperation>> {
    let mut definitions_by_name = builtin_tool_definitions()
        .iter()
        .map(|definition| {
            let name = definition["name"]
                .as_str()
                .context("Built-in Tool definition has no name")?
                .to_string();
            Ok((name, definition))
        })
        .collect::<Result<BTreeMap<_, _>>>()?;
    let mut operations = Vec::with_capacity(BUILTIN_TOOL_CLI_IDENTITIES.len());
    for identity in BUILTIN_TOOL_CLI_IDENTITIES {
        let definition = definitions_by_name
            .remove(identity.operation)
            .with_context(|| format!("catalog is missing {}", identity.operation))?;
        let input_schema = definition["inputSchema"].clone();
        let result_schema = definition["outputSchema"].clone();
        let agent_output_schema =
            crate::builtin_tool_cli_output::agent_output_schema(identity.operation)?;
        operations.push(CatalogOperation {
            name: identity.operation.to_string(),
            command: if identity.action.is_empty() {
                vec![identity.group.to_string()]
            } else {
                vec![identity.group.to_string(), identity.action.to_string()]
            },
            summary: definition["description"]
                .as_str()
                .or_else(|| definition["title"].as_str())
                .unwrap_or(identity.operation)
                .to_string(),
            arguments: direct_arguments(&input_schema),
            input_schema,
            result_schema,
            agent_output_schema,
            projection_identity: projection_identity(identity.operation)?.to_string(),
            errors: error_contracts(identity.operation),
        });
    }
    operations.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(operations)
}

pub fn canonical_operation_result(value: Value) -> Result<Value> {
    validate_canonical_operation_result(&value, None)?;
    Ok(value)
}

fn validate_canonical_operation_result(value: &Value, operation: Option<&str>) -> Result<()> {
    let result = value
        .as_object()
        .context("Canonical Operation Result must be an object")?;
    for forbidden in ["loomTeamTool", "loomTeamReceipt", "task"] {
        if forbidden == "task" && operation == Some("loom.inspect") {
            continue;
        }
        if result.contains_key(forbidden) {
            bail!("Canonical Operation Result contains forbidden field {forbidden}");
        }
    }
    Ok(())
}

fn direct_arguments(input_schema: &Value) -> Vec<BuiltinToolArgument> {
    let mut properties = BTreeMap::<String, Value>::new();
    collect_schema_properties(input_schema, &mut properties);
    let required = required_in_every_variant(input_schema);
    properties
        .into_iter()
        .map(|(field, schema)| {
            let value_kind = schema_value_kind(&schema);
            BuiltinToolArgument {
                flag: direct_argument_flag(&field),
                field: field.clone(),
                repeatable: value_kind == "array",
                value_kind,
                required: required.contains(&field),
            }
        })
        .collect()
}

fn direct_argument_flag(field: &str) -> String {
    match field {
        // Keep the legacy --to-principal alias in the parser only.
        "mentionUser" => "--to-user".to_string(),
        "files" => "--file".to_string(),
        _ => format!("--{}", camel_to_kebab(field)),
    }
}

fn collect_schema_properties(schema: &Value, properties: &mut BTreeMap<String, Value>) {
    if let Some(object) = schema.get("properties").and_then(Value::as_object) {
        for (name, definition) in object {
            properties
                .entry(name.clone())
                .or_insert_with(|| definition.clone());
        }
    }
    for keyword in ["oneOf", "anyOf", "allOf"] {
        if let Some(variants) = schema.get(keyword).and_then(Value::as_array) {
            for variant in variants {
                collect_schema_properties(variant, properties);
            }
        }
    }
}

fn required_in_every_variant(schema: &Value) -> BTreeSet<String> {
    for keyword in ["oneOf", "anyOf"] {
        if let Some(variants) = schema.get(keyword).and_then(Value::as_array) {
            let mut iter = variants.iter().map(required_in_every_variant);
            return iter.next().map_or_else(BTreeSet::new, |first| {
                iter.fold(first, |intersection, next| {
                    intersection.intersection(&next).cloned().collect()
                })
            });
        }
    }
    let mut required = schema
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<BTreeSet<_>>();
    if let Some(variants) = schema.get("allOf").and_then(Value::as_array) {
        for variant in variants {
            required.extend(required_in_every_variant(variant));
        }
    }
    required
}

fn schema_value_kind(schema: &Value) -> String {
    if schema.get("type").and_then(Value::as_str) == Some("array") {
        return "array".to_string();
    }
    if let Some(kind) = schema.get("type").and_then(Value::as_str) {
        return kind.to_string();
    }
    if let Some(types) = schema.get("type").and_then(Value::as_array)
        && let Some(kind) = types
            .iter()
            .filter_map(Value::as_str)
            .find(|kind| *kind != "null")
    {
        return kind.to_string();
    }
    if schema.get("const").is_some() || schema.get("enum").is_some() {
        return "string".to_string();
    }
    "json".to_string()
}

fn camel_to_kebab(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for character in value.chars() {
        if character.is_ascii_uppercase() {
            output.push('-');
            output.push(character.to_ascii_lowercase());
        } else {
            output.push(character);
        }
    }
    output
}

fn error_contracts(operation: &str) -> Vec<BuiltinToolErrorContract> {
    let mut errors = vec![
        BuiltinToolErrorContract {
            code: "builtin_tool.invalid_input".to_string(),
            recovery: BuiltinToolRecovery::FixInput,
        },
        BuiltinToolErrorContract {
            code: "builtin_tool.run_not_bound".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        },
        BuiltinToolErrorContract {
            code: "builtin_tool.idempotency_conflict".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        },
        BuiltinToolErrorContract {
            code: "builtin_tool.outcome_indeterminate".to_string(),
            recovery: BuiltinToolRecovery::ConfirmOutcome,
        },
        BuiltinToolErrorContract {
            code: "builtin_tool.output_contract_mismatch".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        },
    ];
    if matches!(
        operation,
        "thread.list" | "thread.search" | "thread.read" | "history.search"
    ) {
        errors.push(BuiltinToolErrorContract {
            code: "camp.invalid_argument".to_string(),
            recovery: BuiltinToolRecovery::FixInput,
        });
    }
    if crate::task_capability::is_task_operation(operation) {
        errors.push(BuiltinToolErrorContract {
            code: crate::task_capability::DISABLED_CODE.into(),
            recovery: BuiltinToolRecovery::Stop,
        });
    }
    match operation {
        "thread.message.send" => {
            for code in ["message.addressing_invalid", "message.public_only_conflict"] {
                errors.push(BuiltinToolErrorContract {
                    code: code.to_string(),
                    recovery: BuiltinToolRecovery::FixInput,
                });
            }
        }
        "member.list" | "member.get" | "member.update" => {
            for code in ["member.access_denied", "member.user_confirmation_required"] {
                errors.push(BuiltinToolErrorContract {
                    code: code.into(),
                    recovery: BuiltinToolRecovery::Stop,
                });
            }
            if operation == "member.update" {
                errors.push(BuiltinToolErrorContract {
                    code: "version_conflict".into(),
                    recovery: BuiltinToolRecovery::RefreshThenDecide,
                });
                for code in [
                    "member.invalid_patch",
                    "member.invalid_identity",
                    "member.avatar_invalid",
                    "agent_profile.display_name_conflict",
                ] {
                    errors.push(BuiltinToolErrorContract {
                        code: code.into(),
                        recovery: BuiltinToolRecovery::FixInput,
                    });
                }
            }
        }
        "member.create" => {
            for code in [
                "member.invalid_creation_key",
                "member.invalid_identity",
                "member.avatar_invalid",
                "agent_profile.display_name_conflict",
            ] {
                errors.push(BuiltinToolErrorContract {
                    code: code.to_string(),
                    recovery: BuiltinToolRecovery::FixInput,
                });
            }
            for code in [
                "member.user_confirmation_required",
                "member.creation_key_conflict",
            ] {
                errors.push(BuiltinToolErrorContract {
                    code: code.to_string(),
                    recovery: BuiltinToolRecovery::Stop,
                });
            }
        }
        "memory.write" => {
            for code in ["memory.revision_conflict", "memory.review_version_conflict"] {
                errors.push(BuiltinToolErrorContract {
                    code: code.to_string(),
                    recovery: BuiltinToolRecovery::RefreshThenDecide,
                });
            }
        }
        "memory.view" => errors.push(BuiltinToolErrorContract {
            code: "memory.view_unavailable".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        }),
        "thread.search" => errors.push(BuiltinToolErrorContract {
            code: "thread.search_unavailable".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        }),
        "thread.runs" => errors.extend([
            BuiltinToolErrorContract {
                code: "thread.runs_unavailable".into(),
                recovery: BuiltinToolRecovery::Stop,
            },
            BuiltinToolErrorContract {
                code: "single_chat.operation_denied".into(),
                recovery: BuiltinToolRecovery::Stop,
            },
        ]),
        "thread.read" => errors.push(BuiltinToolErrorContract {
            code: "thread.read_unavailable".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        }),
        "single_chat.history" => errors.push(BuiltinToolErrorContract {
            code: "single_chat.history_unavailable".to_string(),
            recovery: BuiltinToolRecovery::Stop,
        }),
        _ => {}
    }
    if matches!(operation, "mission.list" | "mission.get") {
        for code in [
            "mission.invalid_input",
            "mission.invalid_cursor",
            "mission.not_found",
            "mission.current_unavailable",
        ] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery: BuiltinToolRecovery::FixInput,
            });
        }
    }
    if matches!(operation, "mission.update" | "mission.status") {
        for code in ["mission.current_unavailable", "mission.forbidden"] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery: BuiltinToolRecovery::Stop,
            });
        }
        for code in [
            "mission.invalid_input",
            "mission.content_required",
            "mission.invalid_title",
            "mission.description_too_long",
            "mission.invalid_source_message",
        ] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery: BuiltinToolRecovery::FixInput,
            });
        }
    }
    if crate::loom_tool::is_loom_tool(operation) {
        // Stop: the caller cannot fix it by editing input.
        for code in [
            "loom.current_unavailable",
            "loom.forbidden",
            "loom.lead_required",
            "loom.mission_not_found",
            // Authority, pause, expiry and the approved task/reviewer set are the User's to
            // change; a reviewer that loops on them only burns Runs.
            "loom.control_not_authorized",
            "loom.control_disabled",
            "loom.control_paused",
            "loom.control_expired",
            "loom.control_task_invalid",
            "loom.control_reviewer_invalid",
            "loom.control_reviewer_self",
            "loom.control_command_reused",
            "loom.stage_review_exists",
            "loom.stage_review_replay_conflict",
            "loom.stage_reviewer_run_invalid",
            // The plan's assignee is immutable; another agent cannot repair this input.
            "loom.claim_assignee",
        ] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery: BuiltinToolRecovery::Stop,
            });
        }
        // Refresh: the plan moved on; read `loom loom status` before deciding.
        for code in [
            "loom.plan_exists",
            "loom.plan_not_found",
            "loom.task_not_draft",
            "loom.task_not_ready",
            "loom.dependency_unreleased",
            "loom.claim_held",
            "loom.claim_expired",
            "loom.claim_fence_stale",
            "loom.claim_agent_run_mismatch",
            "loom.acceptance_criteria_version_mismatch",
            // The approval or the candidate moved on: inspect again before deciding.
            "loom.control_policy_not_found",
            "loom.control_revision_conflict",
            "loom.stage_manifest_mismatch",
            "loom.stage_candidate_stale",
        ] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery: BuiltinToolRecovery::RefreshThenDecide,
            });
        }
        // Fix input: the request itself is wrong.
        for code in [
            "loom.invalid_input",
            "loom.claim_absent",
            "loom.task_not_found",
            "loom.task_duplicate",
            "loom.task_exists",
            "loom.criterion_duplicate",
            "loom.acceptance_criteria_empty",
            "loom.dag_cycle",
            "loom.dependency_duplicate",
            "loom.dependency_self",
            "loom.dependency_task_missing",
            "loom.artifact_path_rejected",
            "loom.artifact_content_changed",
            "loom.evidence_not_found",
            "loom.candidate_previous_invalid",
            "loom.stage_criteria_incomplete",
        ] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery: BuiltinToolRecovery::FixInput,
            });
        }
    }
    if matches!(
        operation,
        "loom.workspace.list"
            | "loom.workspace.read"
            | "loom.workspace.write"
            | "loom.workspace.run"
            | "loom.workspace.poll"
            | "loom.workspace.cancel"
    ) {
        for (code, recovery) in [
            ("unsupported_version", BuiltinToolRecovery::Stop),
            ("invalid_request", BuiltinToolRecovery::FixInput),
            ("path_rejected", BuiltinToolRecovery::FixInput),
            ("unauthorized", BuiltinToolRecovery::Stop),
            ("wrong_node", BuiltinToolRecovery::Stop),
            ("policy_mismatch", BuiltinToolRecovery::Stop),
            ("tool_denied", BuiltinToolRecovery::Stop),
            ("deadline_exceeded", BuiltinToolRecovery::ConfirmOutcome),
            ("request_conflict", BuiltinToolRecovery::Stop),
            ("not_found", BuiltinToolRecovery::FixInput),
            ("not_directory", BuiltinToolRecovery::FixInput),
            ("not_file", BuiltinToolRecovery::FixInput),
            ("node_offline", BuiltinToolRecovery::RetrySameRequest),
            ("busy", BuiltinToolRecovery::RetrySameRequest),
            ("output_limit", BuiltinToolRecovery::FixInput),
            ("sequence_conflict", BuiltinToolRecovery::Stop),
            ("unknown_outcome", BuiltinToolRecovery::ConfirmOutcome),
            ("spawn_failed", BuiltinToolRecovery::Stop),
            ("cancelled", BuiltinToolRecovery::Stop),
            ("storage_unavailable", BuiltinToolRecovery::Stop),
            ("unsupported_platform", BuiltinToolRecovery::Stop),
        ] {
            errors.push(BuiltinToolErrorContract {
                code: code.into(),
                recovery,
            });
        }
    }
    errors.sort_by(|left, right| left.code.cmp(&right.code));
    errors
}

pub fn projection_identity(operation: &str) -> Result<&'static str> {
    match operation {
        "thread.message.send" => Ok("camp-message-send-v2"),
        "memory.write" => Ok("memory-write-v2"),
        "member.list"
        | "member.get"
        | "member.update"
        | "member.create"
        | "team.create_task"
        | "team.get_task"
        | "team.list_tasks"
        | "team.update_task"
        | "thread.list"
        | "thread.search"
        | "thread.read"
        | "thread.runs"
        | "history.search"
        | "memory.search"
        | "memory.read"
        | "memory.view"
        | "single_chat.history"
        | "mission.list"
        | "mission.get"
        | "mission.update"
        | "mission.status"
        | "loom.status"
        | "loom.skill_suggest"
        | "loom.plan"
        | "loom.release"
        | "loom.claim"
        | "loom.claim_heartbeat"
        | "loom.evidence"
        | "loom.submit"
        | "loom.inspect"
        | "loom.stage-review"
        | "loom.subagent.run"
        | "loom.workspace.list"
        | "loom.workspace.read"
        | "loom.workspace.write"
        | "loom.workspace.run"
        | "loom.workspace.poll"
        | "loom.workspace.cancel"
        | "share.page.request"
        | "share.page.confirm"
        | "share.page.cancel"
        | "automation.list"
        | "automation.get"
        | "automation.create"
        | "automation.run"
        | "automation.close"
        | "automation.update"
        | "automation.delete" => Ok("canonical-result-v1"),
        _ => bail!("unknown built-in operation for Agent output projection"),
    }
}

pub fn recovery_for_error_code(code: &str) -> BuiltinToolRecovery {
    if code.ends_with(".version_conflict")
        || code.ends_with(".revision_conflict")
        || code.ends_with(".review_conflict")
        || code.ends_with(".review_stale")
    {
        BuiltinToolRecovery::RefreshThenDecide
    } else if code.ends_with(".invalid_input")
        || code.starts_with("message.addressing_")
        || matches!(
            code,
            "message.reply_invalid"
                | "message.public_only_conflict"
                | "message.fanout_exceeded"
                | "message.a2a_depth_exhausted"
                | "message.task_recipient_ambiguous"
                | "message.invalid_task"
                | "message.execution_budget_exceeded"
                | "member.invalid_creation_key"
                | "member.invalid_identity"
                | "member.avatar_invalid"
                | "agent_profile.display_name_conflict"
                | "camp.invalid_argument"
        )
        || code == "builtin_tool.unknown_operation"
    {
        BuiltinToolRecovery::FixInput
    } else if code == "builtin_tool.outcome_indeterminate" {
        BuiltinToolRecovery::ConfirmOutcome
    } else if code == "builtin_tool.retryable" {
        BuiltinToolRecovery::RetrySameRequest
    } else {
        BuiltinToolRecovery::Stop
    }
}

pub fn recovery_for_operation_error(operation: &str, code: &str) -> BuiltinToolRecovery {
    error_contracts(operation)
        .into_iter()
        .find(|error| error.code == code)
        .map(|error| error.recovery)
        .unwrap_or_else(|| recovery_for_error_code(code))
}

pub fn builtin_tool_envelope_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["contractVersion", "ok", "operation", "requestId"],
        "properties": {
            "contractVersion": {"const": BUILTIN_TOOL_ENVELOPE_VERSION},
            "ok": {"type": "boolean"},
            "operation": {"type": "string"},
            "requestId": {"type": "string", "format": "uuid"},
            "result": {"type": "object"},
            "error": {
                "type": "object",
                "additionalProperties": false,
                "required": ["code", "message", "recovery"],
                "properties": {
                    "code": {"type": "string"},
                    "message": {"type": "string"},
                    "recovery": {
                        "type": "string",
                        "enum": [
                            "fix_input", "refresh_then_decide", "retry_same_request",
                            "stop", "confirm_outcome"
                        ]
                    },
                    "details": {"type": "object"}
                }
            }
        },
        "oneOf": [
            {"properties": {"ok": {"const": true}}, "required": ["result"], "not": {"required": ["error"]}},
            {"properties": {"ok": {"const": false}}, "required": ["error"], "not": {"required": ["result"]}}
        ]
    })
}

pub fn validate_builtin_tool_contract() -> Result<()> {
    let list = builtin_tool_list(true)?;
    if list.operations.len() != BUILTIN_TOOL_CLI_IDENTITIES.len() {
        bail!("Built-in Tool catalog is incomplete");
    }
    for identity in BUILTIN_TOOL_CLI_IDENTITIES {
        let description = builtin_tool_description(identity.operation, true)?;
        let expected_command = if identity.action.is_empty() {
            vec![identity.group]
        } else {
            vec![identity.group, identity.action]
        };
        if description.command != expected_command {
            bail!(
                "Built-in Tool CLI mapping drifted for {}",
                identity.operation
            );
        }
    }
    Ok(())
}

pub fn input_schema_properties(input_schema: &Value) -> Map<String, Value> {
    let mut properties = BTreeMap::new();
    collect_schema_properties(input_schema, &mut properties);
    properties.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_workflow_operations_are_the_loom_business_operations_plus_workspace_and_send() {
        assert_eq!(MANAGED_WORKFLOW_OPERATIONS.len(), 47);
        // The original eighteen managed delivery operations keep their exact order and prefix, so the
        // published Host contract only ever grows by appending.
        assert_eq!(
            &MANAGED_WORKFLOW_OPERATIONS[..18],
            &[
                "loom.status",
                "loom.skill_suggest",
                "loom.plan",
                "loom.release",
                "loom.claim",
                "loom.claim_heartbeat",
                "loom.evidence",
                "loom.submit",
                "loom.inspect",
                "loom.stage-review",
                "loom.subagent.run",
                "loom.workspace.list",
                "loom.workspace.read",
                "loom.workspace.write",
                "loom.workspace.run",
                "loom.workspace.poll",
                "loom.workspace.cancel",
                "thread.message.send",
            ]
        );
        // The read-only child is one managed operation like any other: it takes the bridge-supplied
        // request id and is reachable only through the closed catalog identity.
        assert!(is_managed_workflow_operation("loom.subagent.run"));
        assert!(accepts_managed_request_id("loom.subagent.run"));
        assert!(
            BUILTIN_TOOL_CLI_IDENTITIES
                .iter()
                .any(|identity| identity.operation == "loom.subagent.run"
                    && identity.group == "loom"
                    && identity.action == "subagent-run")
        );
        for operation in MANAGED_WORKFLOW_OPERATIONS {
            assert!(is_managed_workflow_operation(operation));
            // Every one of them is a CLI operation the transport already ships.
            assert!(
                BUILTIN_TOOL_CLI_IDENTITIES
                    .iter()
                    .any(|identity| identity.operation == operation),
                "{operation} is not a shipped CLI operation"
            );
        }
        // The managed share-page tool names its request identity the same way as the workflow tool,
        // but it is its own managed bridge: the three share operations must NOT enter the workflow
        // Host contract, and they must still accept the bridge-supplied request id (`loom share-page`
        // prints the managed envelope only then; without it the bridge reported invalid output).
        for operation in [
            "share.page.request",
            "share.page.confirm",
            "share.page.cancel",
        ] {
            assert!(
                accepts_managed_request_id(operation),
                "{operation} must accept the bridge-supplied request id"
            );
            assert!(
                !is_managed_workflow_operation(operation),
                "{operation} must stay outside the workflow Host contract"
            );
            assert!(
                BUILTIN_TOOL_CLI_IDENTITIES
                    .iter()
                    .any(|identity| identity.operation == operation),
                "{operation} is not a shipped CLI operation"
            );
        }
        for operation in ["share.page", "shares.create", "bash", ""] {
            assert!(
                !accepts_managed_request_id(operation),
                "{operation} must not take a bridge-supplied request id"
            );
        }
        // The on-demand directory tier reads only: they reach the same closed catalog and never a
        // second schema, a generic Core method or an arbitrary command.
        for operation in [
            "memory.view",
            "memory.search",
            "memory.read",
            "memory.write",
            "mission.list",
            "mission.get",
            "mission.update",
            "mission.status",
            "team.create_task",
            "team.get_task",
            "team.list_tasks",
            "team.update_task",
            "thread.list",
            "thread.search",
            "thread.read",
            "thread.runs",
            "single_chat.history",
            "history.search",
            "automation.list",
            "automation.get",
            "automation.create",
            "automation.run",
            "automation.close",
            "automation.update",
            "automation.delete",
            "member.list",
            "member.get",
            "member.update",
            "member.create",
        ] {
            assert!(
                is_managed_workflow_operation(operation),
                "{operation} must be managed"
            );
        }
        // bash, an empty name and the retired/alias spellings stay outside the managed set.
        for operation in [
            "bash",
            "",
            "share.page",
            "shares.create",
            "team.call_member",
        ] {
            assert!(
                !is_managed_workflow_operation(operation),
                "{operation} must stay outside"
            );
        }
    }

    /// The 50-operation catalog is projected exactly once: 47 managed workflow operations plus the
    /// three operations of the separate managed share-page bridge. Every managed operation resolves
    /// to exactly one catalog definition (the ONLY schema authority), one fixed CLI argv, one group
    /// and one behaviour class — and nothing else in the catalog is projected at all.
    #[test]
    fn managed_projection_covers_the_whole_fifty_operation_catalog_once() {
        assert_eq!(BUILTIN_TOOL_CLI_IDENTITIES.len(), 50);
        assert_eq!(
            MANAGED_WORKFLOW_OPERATIONS.len() + MANAGED_SHARE_PAGE_OPERATIONS.len(),
            BUILTIN_TOOL_CLI_IDENTITIES.len()
        );
        let identities = BUILTIN_TOOL_CLI_IDENTITIES
            .iter()
            .map(|identity| identity.operation)
            .collect::<BTreeSet<_>>();
        assert_eq!(identities.len(), BUILTIN_TOOL_CLI_IDENTITIES.len());

        let mut projected = BTreeSet::new();
        for operation in MANAGED_WORKFLOW_OPERATIONS {
            assert!(
                projected.insert(operation),
                "{operation} is projected twice"
            );
            // One shipped CLI identity, whose derived argv is fixed lowercase words.
            let identity = builtin_tool_identity_by_operation(operation)
                .unwrap_or_else(|| panic!("{operation} has no CLI identity"));
            assert_eq!(managed_workflow_group(operation), Some(identity.group));
            let argv = builtin_tool_cli_argv(operation)
                .unwrap_or_else(|| panic!("{operation} has no CLI argv"));
            assert!(!argv.is_empty(), "{operation} has an empty argv");
            if identity.action.is_empty() {
                assert_eq!(argv, vec![identity.group.to_string()]);
            } else {
                assert_eq!(
                    argv,
                    vec![identity.group.to_string(), identity.action.to_string()]
                );
            }
            for word in &argv {
                assert!(
                    !word.is_empty()
                        && word
                            .chars()
                            .all(|character| character.is_ascii_lowercase() || character == '-'),
                    "{operation} has a non-literal CLI word: {word}"
                );
            }
            // Exactly one definition in the single schema authority, and it is a closed shape.
            // A real Core schema is not always a flat object — `memory.view`, `memory.write`,
            // `automation.create` and `thread.read` are rooted at `oneOf` — so closure is read
            // recursively: every object that declares `properties` forbids undeclared ones, and a
            // branch container delegates that rule to its branches.
            let definitions = builtin_tool_definitions()
                .iter()
                .filter(|definition| definition["name"].as_str() == Some(operation))
                .collect::<Vec<_>>();
            assert_eq!(
                definitions.len(),
                1,
                "{operation} must have exactly one definition"
            );
            let schema = &definitions[0]["inputSchema"];
            assert!(
                closed_input_schema(schema),
                "{operation} must keep Core's closed input schema"
            );
            // The recursive union the bridge accepts keys from is Core's own collector, and every
            // key the schema requires is one it actually declares.
            let mut fields = BTreeMap::new();
            collect_schema_properties(schema, &mut fields);
            for key in required_in_every_variant(schema) {
                assert!(
                    fields.contains_key(&key),
                    "{operation} requires an undeclared input key {key}"
                );
            }
            // A projection identity and an error contract exist for it like for every other op.
            assert!(
                !projection_identity(operation).unwrap().is_empty(),
                "{operation} has no projection identity"
            );
            assert!(
                !error_contracts(operation).is_empty(),
                "{operation} has no error contract"
            );
            // ...and it is classified exactly once.
            assert!(
                managed_workflow_effect(operation).is_some(),
                "{operation} has no behaviour classification"
            );
        }
        for operation in MANAGED_SHARE_PAGE_OPERATIONS {
            assert!(
                projected.insert(operation),
                "{operation} is projected twice"
            );
            assert!(!is_managed_workflow_operation(operation));
        }
        // A model-facing workflow call can never confirm a share on the User's behalf: the one
        // confirming operation lives in the separate share bridge and is refused here outright.
        assert!(!is_managed_workflow_operation("share.page.confirm"));
        assert_eq!(
            projected, identities,
            "the managed projection must cover the whole 50-operation catalog and nothing else"
        );
        // The confirmation gate belongs to Core: the only managed operations that ask the User are
        // the two Member mutations, and that is recorded, not bypassed.
        for operation in MANAGED_WORKFLOW_OPERATIONS {
            let expected = matches!(operation, "member.create" | "member.update");
            assert_eq!(
                managed_workflow_effect(operation) == Some(ManagedWorkflowEffect::UserConfirmed),
                expected,
                "{operation} user-confirmation classification drifted"
            );
        }
    }

    /// The caller's own authority and command identity. Mirrors `AUTHORITY_INPUT_KEYS` in the
    /// managed bridge (asserted below from its embedded source). `requestId` is deliberately NOT
    /// here: `member.update` requires it as a caller-chosen UUID and the workspace RPC operations
    /// document it as an explicit retry id, so it is a TARGET field Core validates — while this
    /// bridge's own per-call identity stays derived from the Run binding and travels as
    /// `LOOM_BUILTIN_REQUEST_ID`.
    const AUTHORITY_INPUT_KEYS: [&str; 11] = [
        "agentRunId",
        "runId",
        "botId",
        "creatorId",
        "commandId",
        "executionEpoch",
        "reviewerAgentId",
        "reviewedAt",
        "tenantId",
        "workspaceReal",
        "logPath",
    ];
    /// The User's own decision. Mirrors `USER_DECISION_INPUT_KEYS` in the managed bridge.
    const USER_DECISION_INPUT_KEYS: [&str; 10] = [
        "confirm",
        "confirmed",
        "confirmation",
        "approve",
        "approved",
        "approval",
        "userConfirmed",
        "force",
        "skipConfirmation",
        "bypassApproval",
    ];

    /// The recursive union of every key Core declares for one operation.
    fn declared_input_keys(operation: &str) -> BTreeMap<String, Value> {
        let definition = builtin_tool_definitions()
            .iter()
            .find(|definition| definition["name"].as_str() == Some(operation))
            .unwrap_or_else(|| panic!("{operation} has no catalog definition"));
        let mut fields = BTreeMap::new();
        collect_schema_properties(&definition["inputSchema"], &mut fields);
        fields
    }

    /// The equivalent of `validateLoomParams`' admission rule, expressed over the real catalog:
    /// Core must declare the key for THIS operation, and it must be neither the User's decision nor
    /// the caller's own authority.
    fn bridge_accepts_input_key(operation: &str, key: &str) -> bool {
        if !declared_input_keys(operation).contains_key(key) {
            return false;
        }
        if USER_DECISION_INPUT_KEYS.contains(&key) {
            return false;
        }
        !AUTHORITY_INPUT_KEYS.contains(&key)
    }

    /// The blocker this test closes: a blanket identity refusal made legitimate TARGET identifiers
    /// unreachable, so `mission.get` (missionId), `member.get`/`member.update` (agentId) and
    /// `thread.runs` (threadId/agentId) could never be called through the managed tool. Every key a
    /// real catalog operation declares must pass the bridge's condition except the caller's own
    /// authority and the User's decision.
    #[test]
    fn every_declared_catalog_key_is_admitted_unless_it_is_authority_or_user_decision() {
        for operation in MANAGED_WORKFLOW_OPERATIONS {
            for key in declared_input_keys(operation).keys() {
                let blocked_by_policy = AUTHORITY_INPUT_KEYS.contains(&key.as_str())
                    || USER_DECISION_INPUT_KEYS.contains(&key.as_str());
                assert_eq!(
                    bridge_accepts_input_key(operation, key),
                    !blocked_by_policy,
                    "{operation}.{key} admission drifted"
                );
            }
        }
        // The exact targets the review named, checked one by one.
        for (operation, key) in [
            ("mission.get", "missionId"),
            ("mission.list", "query"),
            ("member.get", "agentId"),
            ("member.update", "agentId"),
            // `member.update` REQUIRES this caller-chosen UUID; refusing it made the operation
            // unreachable. It is a business idempotency key, not this bridge's call identity.
            ("member.update", "requestId"),
            ("member.create", "creationKey"),
            ("member.list", "agentId"),
            ("thread.runs", "threadId"),
            ("thread.runs", "agentId"),
            ("thread.read", "messageId"),
            ("thread.read", "replyChain"),
            ("thread.search", "threadId"),
            ("history.search", "threadIds"),
            ("single_chat.history", "threadId"),
            ("automation.get", "automationId"),
            ("automation.create", "prompt"),
            ("automation.create", "member"),
            ("memory.view", "scope"),
            ("memory.search", "query"),
            ("memory.read", "memoryIds"),
            ("memory.write", "scope"),
            ("team.get_task", "taskId"),
            // A workspace RPC retry id Core documents as caller-chosen.
            ("loom.workspace.read", "requestId"),
            ("loom.workspace.poll", "requestId"),
            ("loom.workspace.cancel", "requestId"),
        ] {
            if declared_input_keys(operation).contains_key(key) {
                assert!(
                    bridge_accepts_input_key(operation, key),
                    "{operation}.{key} is a legitimate catalog input and must be admitted"
                );
            }
        }
        // ...and the refusals that must survive the split.
        for (operation, key) in [
            ("mission.get", "agentRunId"),
            ("member.get", "confirm"),
            ("member.update", "approved"),
            ("thread.message.send", "force"),
            ("loom.stage-review", "reviewerAgentId"),
            ("loom.plan", "creatorId"),
        ] {
            assert!(
                !bridge_accepts_input_key(operation, key),
                "{operation}.{key} must stay refused"
            );
        }
        // The one field the review found mis-blocked is required by Core, and the bridge must keep
        // its OWN call identity out of it.
        let member_update = builtin_tool_definitions()
            .iter()
            .find(|definition| definition["name"] == "member.update")
            .unwrap();
        assert!(
            required_in_every_variant(&member_update["inputSchema"])
                .contains(&"requestId".to_string()),
            "member.update must require requestId"
        );
        assert!(!AUTHORITY_INPUT_KEYS.contains(&"requestId"));
        assert!(
            crate::pi::MANAGED_WORKFLOW_TOOL_EXTENSION.contains("env[REQUEST_ID_ENV] = requestId"),
            "the child request identity must come from the derived id, never from an input field"
        );
        // The bridge's own lists are the same two sets: every name appears in its embedded source, so
        // the TypeScript policy and this boundary test cannot drift apart silently.
        let source = crate::pi::MANAGED_WORKFLOW_TOOL_EXTENSION;
        for key in AUTHORITY_INPUT_KEYS
            .iter()
            .chain(USER_DECISION_INPUT_KEYS.iter())
        {
            assert!(source.contains(*key), "the bridge source lost {key}");
        }
        for key in ["missionId", "agentId", "threadId", "campId", "memberId"] {
            assert!(
                !AUTHORITY_INPUT_KEYS.contains(&key),
                "{key} is a TARGET identifier, not caller authority"
            );
        }
        // The classification is explicit: no catch-all can hide a new operation behind `Mutating`.
        let read_only = MANAGED_WORKFLOW_OPERATIONS
            .iter()
            .filter(|operation| {
                managed_workflow_effect(operation) == Some(ManagedWorkflowEffect::ReadOnly)
            })
            .count();
        let mutating = MANAGED_WORKFLOW_OPERATIONS
            .iter()
            .filter(|operation| {
                managed_workflow_effect(operation) == Some(ManagedWorkflowEffect::Mutating)
            })
            .count();
        let user_confirmed = MANAGED_WORKFLOW_OPERATIONS
            .iter()
            .filter(|operation| {
                managed_workflow_effect(operation) == Some(ManagedWorkflowEffect::UserConfirmed)
            })
            .count();
        assert_eq!((read_only, mutating, user_confirmed), (23, 22, 2));
        assert_eq!(managed_workflow_effect("bash"), None);
        assert_eq!(managed_workflow_effect("share.page.confirm"), None);
    }

    #[test]
    fn cli_mapping_is_complete_unique_and_contract_valid() {
        assert_eq!(BUILTIN_TOOL_CONTRACT_VERSION, 46);
        assert_eq!(BUILTIN_TOOL_CLI_COMMAND_VERSION, 46);
        assert_eq!(BUILTIN_TOOL_AGENT_OUTPUT_CONTRACT_VERSION, 15);
        assert_eq!(BUILTIN_TOOL_RUNTIME_CAPABILITY, "builtin_cli.transport.v46");
        validate_builtin_tool_contract().unwrap();
        let operations = BUILTIN_TOOL_CLI_IDENTITIES
            .iter()
            .map(|identity| identity.operation)
            .collect::<BTreeSet<_>>();
        let commands = BUILTIN_TOOL_CLI_IDENTITIES
            .iter()
            .map(|identity| (identity.group, identity.action))
            .collect::<BTreeSet<_>>();
        assert_eq!(operations.len(), BUILTIN_TOOL_CLI_IDENTITIES.len());
        assert_eq!(commands.len(), BUILTIN_TOOL_CLI_IDENTITIES.len());
    }

    #[test]
    fn local_ipc_endpoint_is_one_closed_tagged_transport() {
        let unix = LocalIpcEndpoint::UnixSocket {
            path: "/tmp/loom-builtin-7/core.sock".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&unix).unwrap(),
            json!({"transport": "unix_socket", "path": "/tmp/loom-builtin-7/core.sock"})
        );
        #[cfg(unix)]
        unix.validate().unwrap();
        let windows = LocalIpcEndpoint::WindowsNamedPipe {
            name: r"\\.\pipe\loom-ai-42-7b5db24c-4a43-4cab-9217-d982b08f7691".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&windows).unwrap(),
            json!({
                "transport": "windows_named_pipe",
                "name": r"\\.\pipe\loom-ai-42-7b5db24c-4a43-4cab-9217-d982b08f7691"
            })
        );
        #[cfg(windows)]
        windows.validate().unwrap();
        for invalid in [
            r"\\server\pipe\loom-ai-42-7b5db24c-4a43-4cab-9217-d982b08f7691",
            r"\\.\pipe\loom-ai-zero-7b5db24c-4a43-4cab-9217-d982b08f7691",
            r"\\.\pipe\loom-ai-42-not-a-uuid",
        ] {
            assert!(
                LocalIpcEndpoint::WindowsNamedPipe {
                    name: invalid.to_string()
                }
                .validate()
                .is_err()
            );
        }
    }

    #[test]
    fn result_contract_keeps_business_fields_flat() {
        let result = BuiltinToolInvocationEnvelope::success(
            "team.update_task",
            "7b5db24c-4a43-4cab-9217-d982b08f7691",
            json!({
                "taskId": "task-1",
                "status": "completed"
            }),
        )
        .unwrap();
        result.validate().unwrap();
        assert_eq!(result.result.as_ref().unwrap()["taskId"], "task-1");
        assert!(result.result.as_ref().unwrap().get("task").is_none());
        for identity in BUILTIN_TOOL_CLI_IDENTITIES {
            let with_task = BuiltinToolInvocationEnvelope::success(
                identity.operation,
                "7b5db24c-4a43-4cab-9217-d982b08f7691",
                json!({"task": {"taskId": "task-1"}}),
            );
            assert_eq!(with_task.is_ok(), identity.operation == "loom.inspect");
        }
        assert!(canonical_operation_result(json!({"task": {}})).is_err());
        for forbidden in ["loomTeamTool", "loomTeamReceipt"] {
            assert!(
                BuiltinToolInvocationEnvelope::success(
                    "loom.inspect",
                    "7b5db24c-4a43-4cab-9217-d982b08f7691",
                    json!({"task": {}, forbidden: {}}),
                )
                .is_err()
            );
        }
    }

    #[test]
    fn malformed_envelope_fails_outcome_and_operation_validation() {
        let mut envelope = BuiltinToolInvocationEnvelope::success(
            "thread.list",
            "7b5db24c-4a43-4cab-9217-d982b08f7691",
            json!({"threads": [], "truncated": false}),
        )
        .unwrap();
        envelope.error = Some(BuiltinToolError {
            code: "unexpected".to_string(),
            message: "result and error cannot coexist".to_string(),
            recovery: BuiltinToolRecovery::Stop,
            details: None,
        });
        assert!(envelope.validate().is_err());

        let mut envelope = BuiltinToolInvocationEnvelope::success(
            "thread.list",
            "7b5db24c-4a43-4cab-9217-d982b08f7691",
            json!({"threads": [], "truncated": false}),
        )
        .unwrap();
        envelope.operation = "unknown.operation".to_string();
        assert!(envelope.validate().is_err());
    }

    #[test]
    fn list_and_describe_share_the_current_catalog() {
        // Narrow contract regression: every real CLI identity the Node/Core
        // builtin transport can carry must pass `BuiltinCallV1::validate`.
        // The count is not pinned; the hyphenated real name must be present.
        let mut identities_seen = 0usize;
        let mut saw_stage_review = false;
        for identity in BUILTIN_TOOL_CLI_IDENTITIES {
            identities_seen += 1;
            if identity.operation == "loom.stage-review" {
                saw_stage_review = true;
            }
            let call = loom_protocol::builtin_pipe::BuiltinCallV1 {
                version: loom_protocol::builtin_pipe::BUILTIN_PIPE_VERSION,
                key: loom_protocol::process_pipe::RemoteProcessKey {
                    node_id: "node".into(),
                    process_id: "process".into(),
                    process_epoch: 1,
                },
                owner: loom_protocol::process_pipe::AgentRunOwner {
                    agent_run_id: "run".into(),
                    execution_epoch: 1,
                },
                binding_seq: 0,
                request_id: "request".into(),
                operation: identity.operation.to_owned(),
                input: json!({}),
                send_input_file_path: None,
            };
            call.validate()
                .unwrap_or_else(|error| panic!("{}: {error}", identity.operation));
        }
        assert!(
            identities_seen > 0,
            "the CLI identity table must not be empty"
        );
        assert!(
            saw_stage_review,
            "loom.stage-review is missing from the CLI identity table"
        );
        let list = builtin_tool_list(true).unwrap();
        assert!(
            serde_json::to_value(&list)
                .unwrap()
                .get("catalogDigest")
                .is_none()
        );
        for operation in &list.operations {
            let description = builtin_tool_description(&operation.name, true).unwrap();
            assert_eq!(description.name, operation.name);
            assert_eq!(description.summary, operation.summary);
            assert_eq!(description.command, operation.command);
            assert!(description.agent_output_schema.is_object());
            assert!(!description.projection_identity.is_empty());
            assert!(description.errors.iter().any(|error| {
                error.code == "builtin_tool.output_contract_mismatch"
                    && error.recovery == BuiltinToolRecovery::Stop
            }));
        }
        let camp_search = builtin_tool_description("thread.search", true).unwrap();
        assert!(camp_search.errors.iter().any(|error| {
            error.code == "camp.invalid_argument" && error.recovery == BuiltinToolRecovery::FixInput
        }));
        assert!(camp_search.errors.iter().any(|error| {
            error.code == "thread.search_unavailable" && error.recovery == BuiltinToolRecovery::Stop
        }));
        assert_eq!(
            recovery_for_operation_error("mission.get", "mission.current_unavailable"),
            BuiltinToolRecovery::FixInput
        );
        assert_eq!(
            recovery_for_operation_error("mission.status", "mission.current_unavailable"),
            BuiltinToolRecovery::Stop
        );
        assert_eq!(
            recovery_for_operation_error("mission.status", "mission.invalid_source_message"),
            BuiltinToolRecovery::FixInput
        );
        let mission_status = builtin_tool_description("mission.status", true).unwrap();
        assert!(mission_status.errors.iter().any(|error| {
            error.code == "mission.invalid_source_message"
                && error.recovery == BuiltinToolRecovery::FixInput
        }));
        assert!(
            mission_status
                .errors
                .iter()
                .all(|error| error.code != "mission.source_message_required")
        );
        let send = builtin_tool_description("thread.message.send", true).unwrap();
        assert_eq!(
            send.arguments
                .iter()
                .find(|argument| argument.field == "mentionUser")
                .map(|argument| argument.flag.as_str()),
            Some("--to-user")
        );
        assert!(send.input_schema["properties"].get("threadId").is_none());
        assert!(
            send.input_schema["properties"]
                .get("replyToThreadMessageId")
                .is_none()
        );
        assert!(
            send.errors
                .iter()
                .all(|error| error.code != "message.camp_mismatch")
        );
        assert!(
            send.errors
                .iter()
                .all(|error| error.code != "message.reply_invalid")
        );
        assert!(
            send.errors
                .iter()
                .any(|error| error.code == "builtin_tool.idempotency_conflict")
        );
        assert!(
            send.input_schema["properties"]["mentionUser"]["description"]
                .as_str()
                .is_some_and(|description| {
                    description.contains("new unresolved decision, answer, or action for the User")
                        && description.contains("User attention is message-local")
                })
        );
    }
}
