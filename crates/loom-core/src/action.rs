use std::{collections::BTreeSet, path::Path};

use anyhow::{Context, Result};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    command::{
        ActorRef, CommandEnvelope, CommandExecution, CommandHandlerResult, DomainCommand,
        DomainCommandGateway, EntityReference, canonical_json_digest, sealed,
    },
    db::Database,
    runtime::{
        PermissionSemantics, fail_lost_agent_run_in_tx, pump_target_after_run_terminal,
        recompute_camp_turn, settle_abortive_agent_run_in_tx,
    },
    runtime_failure::RuntimeFailureView,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionControlMode {
    Mediated,
    Intercepted,
    Observed,
}

impl ActionControlMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Mediated => "mediated",
            Self::Intercepted => "intercepted",
            Self::Observed => "observed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CanonicalActionInput {
    /// A remote request identity, not a Core-local shell invocation.
    WorkspaceRun {
        request: loom_protocol::workspace_rpc::WorkspaceRequest,
        owner_node_id: String,
        policy_revision: u64,
    },
    ShellCommand {
        argv: Vec<String>,
        cwd: String,
        #[serde(default)]
        environment_refs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command_transport: Option<ShellCommandTransport>,
    },
    FileWrite {
        path: String,
        operation: String,
        content_digest: String,
    },
    FileDelete {
        path: String,
    },
    GitMutation {
        workspace_path: String,
        operation: String,
        reference_name: Option<String>,
        expected_oid: Option<String>,
    },
    NetworkWrite {
        scheme: String,
        host: String,
        port: u16,
        method: String,
        body_digest: Option<String>,
    },
    NetworkAccess {
        protocol: String,
        host: String,
        port: Option<u16>,
    },
    McpTool {
        server: String,
        tool: String,
        arguments: Value,
    },
    SensitiveRead {
        resource: String,
    },
    RuntimePermissionGrant {
        cwd: String,
        permissions: Value,
        request_digest: String,
    },
    RuntimeObservedUnknown {
        native_kind: String,
        observation_digest: String,
    },
}

/// Lossless execution transport for Runtime-owned shell tools whose process
/// invocation cannot be inferred from a command string alone. Existing Core
/// scheduled shell actions omit this field and retain their v1 argv meaning.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShellCommandTransport {
    CommandArgument {
        command_index: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_seconds: Option<f64>,
    },
    StandardInput {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_seconds: Option<f64>,
    },
}

impl CanonicalActionInput {
    fn action_kind(&self) -> &'static str {
        match self {
            Self::WorkspaceRun { .. } => "workspace_run",
            Self::ShellCommand { .. } => "shell_command",
            Self::FileWrite { .. } => "file_write",
            Self::FileDelete { .. } => "file_delete",
            Self::GitMutation { .. } => "git_mutation",
            Self::NetworkWrite { .. } => "network_write",
            Self::NetworkAccess { .. } => "network_access",
            Self::McpTool { .. } => "mcp_tool",
            Self::SensitiveRead { .. } => "sensitive_read",
            Self::RuntimePermissionGrant { .. } => "runtime_permission_grant",
            Self::RuntimeObservedUnknown { .. } => "runtime_observed_unknown",
        }
    }

    fn summary(&self) -> String {
        match self {
            Self::WorkspaceRun {
                request,
                owner_node_id,
                ..
            } => {
                let loom_protocol::workspace_rpc::WorkspaceOperation::Run { tool_id, args, cwd } =
                    &request.operation
                else {
                    return "Invalid workspace execution".to_string();
                };
                let command = if tool_id == "shell.command" {
                    args.first().map(String::as_str).unwrap_or("")
                } else {
                    tool_id.as_str()
                };
                format!(
                    "Run {command} on {owner_node_id} in workspace {} cwd {cwd}",
                    request.workspace_id
                )
            }
            Self::ShellCommand {
                argv,
                cwd,
                command_transport,
                ..
            } => {
                let command = match command_transport {
                    Some(ShellCommandTransport::CommandArgument { command_index, .. }) => argv
                        .get(*command_index)
                        .cloned()
                        .unwrap_or_else(|| argv.join(" ")),
                    Some(ShellCommandTransport::StandardInput { command, .. }) => command.clone(),
                    None => match argv.as_slice() {
                        [shell, flag, command, ..]
                            if flag == "-lc"
                                && matches!(
                                    shell.as_str(),
                                    "/bin/zsh" | "/bin/bash" | "/bin/sh"
                                ) =>
                        {
                            command.clone()
                        }
                        _ => argv.join(" "),
                    },
                };
                format!("Run {command} in {cwd}")
            }
            Self::FileWrite {
                path, operation, ..
            } => format!("{operation} {path}"),
            Self::FileDelete { path } => format!("Delete {path}"),
            Self::GitMutation {
                operation,
                reference_name,
                ..
            } => format!(
                "Git {operation} {}",
                reference_name.as_deref().unwrap_or("repository")
            ),
            Self::NetworkWrite {
                scheme,
                host,
                port,
                method,
                ..
            } => format!("{method} {scheme}://{host}:{port}"),
            Self::NetworkAccess {
                protocol,
                host,
                port,
            } => port.map_or_else(
                || format!("Connect to {host} over {protocol}"),
                |port| format!("Connect to {host}:{port} over {protocol}"),
            ),
            Self::McpTool { server, tool, .. } => format!("Call MCP {server}/{tool}"),
            Self::SensitiveRead { resource } => format!("Read restricted resource {resource}"),
            Self::RuntimePermissionGrant { cwd, .. } => {
                format!("Grant additional Runtime permissions in {cwd}")
            }
            Self::RuntimeObservedUnknown { native_kind, .. } => {
                format!("Observed runtime action {native_kind}")
            }
        }
    }

    fn validate(&self) -> Result<()> {
        match self {
            Self::WorkspaceRun {
                request,
                owner_node_id,
                policy_revision,
            } => {
                request
                    .validate()
                    .map_err(|_| anyhow::anyhow!("Invalid workspace execution request"))?;
                anyhow::ensure!(
                    !owner_node_id.is_empty()
                        && owner_node_id.len() <= loom_protocol::workspace_rpc::MAX_ID_BYTES
                        && owner_node_id.bytes().all(|byte| {
                            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')
                        })
                        && *policy_revision > 0,
                    "Invalid workspace execution owner or revision"
                );
                match &request.operation {
                    loom_protocol::workspace_rpc::WorkspaceOperation::Run {
                        tool_id, args, ..
                    } if (tool_id == "git.status" && args.is_empty())
                        || (tool_id == "shell.command"
                            && args.len() == 1
                            && !args[0].trim().is_empty()) => {}
                    _ => anyhow::bail!("Workspace action requires a supported run request"),
                }
            }
            Self::ShellCommand {
                argv,
                cwd,
                command_transport,
                ..
            } => {
                if argv.is_empty() || argv.iter().any(|part| part.is_empty()) {
                    anyhow::bail!("Shell action requires non-empty argv");
                }
                require_absolute_path(cwd, "shell cwd")?;
                if let Some(transport) = command_transport {
                    match transport {
                        ShellCommandTransport::CommandArgument {
                            command_index,
                            timeout_seconds,
                        } => {
                            if argv
                                .get(*command_index)
                                .is_none_or(|command| command.trim().is_empty())
                            {
                                anyhow::bail!(
                                    "Shell action command argument index is out of range"
                                );
                            }
                            validate_shell_timeout(*timeout_seconds)?;
                        }
                        ShellCommandTransport::StandardInput {
                            command,
                            timeout_seconds,
                        } => {
                            if command.trim().is_empty() {
                                anyhow::bail!("Shell stdin command must not be empty");
                            }
                            validate_shell_timeout(*timeout_seconds)?;
                        }
                    }
                }
            }
            Self::FileWrite {
                path,
                operation,
                content_digest,
            } => {
                require_absolute_path(path, "file path")?;
                if !matches!(operation.as_str(), "create" | "replace" | "patch")
                    || content_digest.trim().is_empty()
                {
                    anyhow::bail!("File write operation or content digest is invalid");
                }
            }
            Self::FileDelete { path } => require_absolute_path(path, "file path")?,
            Self::GitMutation {
                workspace_path,
                operation,
                expected_oid,
                ..
            } => {
                require_absolute_path(workspace_path, "Git workspace path")?;
                if !matches!(
                    operation.as_str(),
                    "commit" | "update_ref" | "merge" | "rebase" | "push" | "worktree"
                ) {
                    anyhow::bail!("Git action is invalid");
                }
                if expected_oid
                    .as_deref()
                    .is_some_and(|oid| !is_full_git_oid(oid))
                {
                    anyhow::bail!("Git expected OID must be a full SHA-1 or SHA-256 OID");
                }
            }
            Self::NetworkWrite {
                scheme,
                host,
                method,
                ..
            } => {
                if !matches!(scheme.as_str(), "http" | "https")
                    || host.trim().is_empty()
                    || method.trim().is_empty()
                {
                    anyhow::bail!("Network action target is invalid");
                }
            }
            Self::NetworkAccess {
                protocol,
                host,
                port,
            } => {
                if !matches!(
                    protocol.as_str(),
                    "http" | "https" | "socks5Tcp" | "socks5Udp"
                ) || host.trim().is_empty()
                    || port.is_some_and(|port| port == 0)
                {
                    anyhow::bail!("Network access target is invalid");
                }
            }
            Self::McpTool {
                server,
                tool,
                arguments,
            } => {
                if server.trim().is_empty() || tool.trim().is_empty() || !arguments.is_object() {
                    anyhow::bail!("MCP action requires server, tool and object arguments");
                }
            }
            Self::SensitiveRead { resource } => {
                if resource.trim().is_empty() {
                    anyhow::bail!("Sensitive read resource must not be empty");
                }
            }
            Self::RuntimePermissionGrant {
                cwd,
                permissions,
                request_digest,
            } => {
                require_absolute_path(cwd, "permission cwd")?;
                if !permissions.is_object() || request_digest.trim().is_empty() {
                    anyhow::bail!(
                        "Runtime permission grant requires object permissions and a request digest"
                    );
                }
            }
            Self::RuntimeObservedUnknown {
                native_kind,
                observation_digest,
            } => {
                if native_kind.trim().is_empty() || observation_digest.trim().is_empty() {
                    anyhow::bail!("Observed action requires stable kind and digest");
                }
            }
        }
        Ok(())
    }
}

fn validate_shell_timeout(timeout_seconds: Option<f64>) -> Result<()> {
    if timeout_seconds.is_some_and(|timeout| !timeout.is_finite() || timeout <= 0.0) {
        anyhow::bail!("Shell action timeout is invalid");
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePermissionOption {
    pub option_id: String,
    pub kind: String,
    pub label: String,
    pub consequence: String,
    pub native_response_digest: String,
    pub native_response: Value,
    pub allows_action: bool,
}

impl RuntimePermissionOption {
    pub fn from_native(
        option_id: impl Into<String>,
        kind: impl Into<String>,
        label: impl Into<String>,
        consequence: impl Into<String>,
        native_response: Value,
        allows_action: bool,
    ) -> Result<Self> {
        let native_response_digest = canonical_json_digest(&native_response)?;
        let option = Self {
            option_id: option_id.into(),
            kind: kind.into(),
            label: label.into(),
            consequence: consequence.into(),
            native_response_digest,
            native_response,
            allows_action,
        };
        option.validate()?;
        Ok(option)
    }

    fn validate(&self) -> Result<()> {
        if self.option_id.trim().is_empty()
            || self.label.trim().is_empty()
            || self.consequence.trim().is_empty()
            || !matches!(
                self.kind.as_str(),
                "allow_once" | "allow_session" | "deny" | "cancel" | "other"
            )
        {
            anyhow::bail!("Runtime permission option is incomplete");
        }
        let digest = canonical_json_digest(&self.native_response)?;
        if digest != self.native_response_digest {
            anyhow::bail!("Runtime permission option response digest does not match");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeActionRequestBinding {
    pub native_method: String,
    pub native_request_id: Value,
    pub native_item_id: String,
    pub native_thread_id: String,
    pub native_turn_id: String,
    #[serde(default)]
    pub response_context: Value,
    #[serde(default)]
    pub options: Vec<RuntimePermissionOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareActionCommand {
    pub action_id: String,
    pub input: CanonicalActionInput,
    pub control_mode: ActionControlMode,
    pub native_action_id: Option<String>,
    pub runtime_request: Option<RuntimeActionRequestBinding>,
    pub reason: Option<String>,
    pub execute_before: Option<String>,
    pub requested_for_user_id: String,
}

impl sealed::Sealed for PrepareActionCommand {}
impl DomainCommand for PrepareActionCommand {
    const TYPE: &'static str = "action.prepare";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveActionApprovalCommand {
    pub approval_id: String,
    pub option_id: String,
    pub expected_version: i64,
    pub reason: Option<String>,
}

impl sealed::Sealed for ResolveActionApprovalCommand {}
impl DomainCommand for ResolveActionApprovalCommand {
    const TYPE: &'static str = "action.approval.resolve";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimActionCommand {
    pub action_id: String,
    pub expected_version: i64,
    pub lease_owner: String,
    pub lease_seconds: i64,
    pub authorization_delivery_id: Option<String>,
    pub authorization_delivery_lease_owner: Option<String>,
}

impl sealed::Sealed for ClaimActionCommand {}
impl DomainCommand for ClaimActionCommand {
    const TYPE: &'static str = "action.claim";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkActionDispatchStartedCommand {
    pub action_id: String,
    pub attempt_id: String,
    pub action_execution_epoch: i64,
    pub lease_owner: String,
}

impl sealed::Sealed for MarkActionDispatchStartedCommand {}
impl DomainCommand for MarkActionDispatchStartedCommand {
    const TYPE: &'static str = "action.dispatch_started";
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionResultOutcome {
    Succeeded,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordActionResultCommand {
    pub action_id: String,
    pub attempt_id: String,
    pub action_execution_epoch: i64,
    pub outcome: ActionResultOutcome,
    pub result_code: String,
    pub result_summary: String,
    pub result_data: Value,
    pub effect_disposition: String,
}

impl sealed::Sealed for RecordActionResultCommand {}
impl DomainCommand for RecordActionResultCommand {
    const TYPE: &'static str = "action.result.record";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordObservedActionCommand {
    pub action_id: String,
    pub native_action_id: String,
    pub native_kind: String,
    pub observation_digest: String,
    pub outcome: ActionResultOutcome,
    pub result_code: String,
    pub result_summary: String,
    pub result_data: Value,
    pub effect_disposition: String,
}

impl sealed::Sealed for RecordObservedActionCommand {}
impl DomainCommand for RecordObservedActionCommand {
    const TYPE: &'static str = "action.observed.record";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquireRuntimeDeliveryCommand {
    pub delivery_id: String,
    pub expected_version: i64,
    pub lease_owner: String,
    pub lease_seconds: i64,
}

impl sealed::Sealed for AcquireRuntimeDeliveryCommand {}
impl DomainCommand for AcquireRuntimeDeliveryCommand {
    const TYPE: &'static str = "runtime_delivery.acquire";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcknowledgeRuntimeDeliveryCommand {
    pub delivery_id: String,
    pub payload_digest: String,
    pub target_execution_epoch: i64,
    pub lease_owner: String,
}

impl sealed::Sealed for AcknowledgeRuntimeDeliveryCommand {}
impl DomainCommand for AcknowledgeRuntimeDeliveryCommand {
    const TYPE: &'static str = "runtime_delivery.acknowledge";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailRuntimeDeliveryCommand {
    pub delivery_id: String,
    pub payload_digest: String,
    pub target_execution_epoch: i64,
    pub lease_owner: String,
    pub error: String,
}

impl sealed::Sealed for FailRuntimeDeliveryCommand {}
impl DomainCommand for FailRuntimeDeliveryCommand {
    const TYPE: &'static str = "runtime_delivery.fail";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRuntimeRequestResolvedCommand {
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub native_thread_id: String,
    pub native_request_id: Value,
}

impl sealed::Sealed for ConfirmRuntimeRequestResolvedCommand {}
impl DomainCommand for ConfirmRuntimeRequestResolvedCommand {
    const TYPE: &'static str = "runtime_request.confirm_resolved";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileRuntimeLossCommand {
    pub agent_run_id: String,
    pub expected_version: i64,
    pub execution_epoch: i64,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<RuntimeFailureView>,
}

impl sealed::Sealed for ReconcileRuntimeLossCommand {}
impl DomainCommand for ReconcileRuntimeLossCommand {
    const TYPE: &'static str = "runtime_loss.reconcile";
}

#[derive(Debug, Clone)]
pub struct RuntimeDeliveryCandidate {
    pub delivery_id: String,
    pub camp_id: String,
    pub agent_run_id: String,
    pub action_id: String,
    pub action_version: i64,
    pub action_status: String,
    pub action_kind: String,
    pub permission_semantics: PermissionSemantics,
    pub delivery_kind: String,
    pub delivery_version: i64,
    pub target_execution_epoch: i64,
    pub native_method: String,
    pub native_request_id: Value,
    pub response_context: Value,
}

#[derive(Debug, Clone)]
pub struct InterceptedActionAttempt {
    pub action_id: String,
    pub camp_id: String,
    pub attempt_id: String,
    pub action_execution_epoch: i64,
    pub action_kind: String,
}

#[derive(Debug, Default)]
pub struct ActionSafetyService {
    gateway: DomainCommandGateway,
}

#[derive(Debug)]
struct AgentActionContext {
    effective_config: Value,
    workspace: Option<Value>,
    permission_semantics: PermissionSemantics,
}

#[derive(Debug)]
struct PolicyEvaluation {
    decision: &'static str,
    version: String,
    matched_rule_ids: Vec<String>,
}

// Only the authenticated owner RPC may call these mutations. Never accept an action kind,
// target, user ID or native option from the wire: resolve all of them from the frozen card.
fn muse_owner(actor: &ActorRef) -> Result<&str> {
    match actor {
        ActorRef::User { user_id } if user_id == crate::current_user::CURRENT_USER_ID => {
            Ok(user_id)
        }
        _ => anyhow::bail!("Only the current user can manage approval grants"),
    }
}

fn action_grant_store(db: &Database) -> Result<crate::muse_grants::GrantStore> {
    crate::muse_grants::GrantStore::open(
        db.path()
            .parent()
            .context("Missing authority data directory")?,
    )
}

pub fn list_muse_grants(
    db: &Database,
    actor: &ActorRef,
    thread_id: &str,
) -> Result<Vec<crate::muse_grants::Grant>> {
    muse_owner(actor)?;
    anyhow::ensure!(!thread_id.trim().is_empty(), "Missing thread ID");
    action_grant_store(db)?.list_active_grants(thread_id)
}

pub fn revoke_muse_grant(
    db: &mut Database,
    actor: &ActorRef,
    thread_id: &str,
    grant_id: &str,
) -> Result<bool> {
    muse_owner(actor)?;
    anyhow::ensure!(!thread_id.trim().is_empty(), "Missing thread ID");
    let store = action_grant_store(db)?;
    let tx = db
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let revoked = store.revoke_grant(thread_id, grant_id)?;
    tx.commit()?;
    Ok(revoked)
}

fn grant_can_cover(
    tx: &Transaction<'_>,
    context: &AgentActionContext,
    input: &CanonicalActionInput,
    agent_id: &str,
) -> Result<bool> {
    if matches!(
        input,
        CanonicalActionInput::WorkspaceRun { .. }
            | CanonicalActionInput::RuntimeObservedUnknown { .. }
            | CanonicalActionInput::RuntimePermissionGrant { .. }
    ) {
        return Ok(false);
    }
    let rules = evaluate_policy(&context.effective_config, input.action_kind())?;
    Ok(
        !(rules.decision == "deny" && !rules.matched_rule_ids.is_empty())
            && owner_permission_decision(tx, input, agent_id)? != Some("deny"),
    )
}

fn unique_allow_once(options: &[RuntimePermissionOption]) -> Option<&RuntimePermissionOption> {
    let mut once = options
        .iter()
        .filter(|o| o.kind == "allow_once" && o.allows_action);
    let picked = once.next()?;
    (once.next().is_none() && picked.validate().is_ok()).then_some(picked)
}

fn grant_boundary(
    agent_id: &str,
    context: &AgentActionContext,
    control_mode: &str,
    native_method: Option<&str>,
    option: &RuntimePermissionOption,
) -> Result<String> {
    canonical_json_digest(&json!({
        "agentId": agent_id, "workspace": context.workspace, "controlMode": control_mode,
        "nativeMethod": native_method, "optionId": option.option_id,
        "runtimeManaged": context.permission_semantics == PermissionSemantics::RuntimeManagedV2,
        "responseDigest": option.native_response_digest,
    }))
}

fn grant_target(action_digest: &str, native_context: Option<&Value>) -> Result<String> {
    canonical_json_digest(&json!({"actionDigest": action_digest, "nativeContext": native_context}))
}

struct PendingGrant {
    kind: &'static str,
    target: String,
    boundary: String,
    option_id: String,
}

fn pending_grant(
    tx: &Transaction<'_>,
    owner: &str,
    thread_id: &str,
    approval_id: &str,
    expected_version: i64,
) -> Result<PendingGrant> {
    let (input, digest, run_id, agent_id, epoch, mode, method, native_context, options) = tx.query_row(
        "SELECT x.canonical_input_json, x.action_digest, r.id, c.agent_id,
                x.source_agent_run_execution_epoch, x.control_mode, x.native_request_method,
                x.native_response_context_json, a.native_options_json
         FROM approval a JOIN action_execution x ON x.id=a.action_id
         JOIN agent_run r ON r.id=x.agent_run_id JOIN conversation c ON c.id=r.conversation_id
         LEFT JOIN camp_turn t ON t.id=r.camp_turn_id
         WHERE a.id=?1 AND a.version=?2 AND a.requested_for_user_id=?3
           AND COALESCE(r.camp_id,t.camp_id)=?4
           AND a.status='pending' AND a.approval_type='action' AND x.status='prepared'
           AND x.policy_decision='ask' AND x.input_completeness='complete'
           AND a.action_digest=x.action_digest AND a.action_kind=x.action_kind
           AND (a.decision_expires_at IS NULL OR julianday(a.decision_expires_at)>julianday('now'))",
        params![approval_id, expected_version, owner, thread_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
            r.get::<_, String>(3)?, r.get::<_, i64>(4)?, r.get::<_, String>(5)?,
            r.get::<_, Option<String>>(6)?, r.get::<_, Option<String>>(7)?, r.get::<_, String>(8)?))
    ).optional()?.context("Approval is no longer available to this user in this thread")?;
    let agent = ActorRef::Agent {
        agent_id: agent_id.clone(),
        source_agent_run_id: run_id,
    };
    let context = agent_action_admission_context(tx, &agent, Some(epoch), thread_id)?
        .context("Approval belongs to an inactive agent run")?;
    let input: CanonicalActionInput = serde_json::from_str(&input)?;
    anyhow::ensure!(
        canonical_json_digest(&serde_json::to_value(&input)?)? == digest
            && grant_can_cover(tx, &context, &input, &agent_id)?,
        "This action cannot receive a grant"
    );
    let options: Vec<RuntimePermissionOption> = serde_json::from_str(&options)?;
    let option = unique_allow_once(&options).context("Action requires individual review")?;
    let native_context: Option<Value> = native_context
        .map(|s| serde_json::from_str(&s))
        .transpose()?;
    Ok(PendingGrant {
        kind: input.action_kind(),
        target: grant_target(&digest, native_context.as_ref())?,
        boundary: grant_boundary(&agent_id, &context, &mode, method.as_deref(), option)?,
        option_id: option.option_id.clone(),
    })
}

pub fn add_muse_grant(
    db: &mut Database,
    actor: &ActorRef,
    thread_id: &str,
    approval_id: &str,
    expected_version: i64,
    scope: &str,
    whole_kind: bool,
) -> Result<crate::muse_grants::Grant> {
    let owner = muse_owner(actor)?;
    // Only an explicit null target from the owner menu selects the entire kind in this thread.
    anyhow::ensure!(
        matches!(scope, "session" | "24h"),
        "Invalid approval grant scope"
    );
    let store = action_grant_store(db)?;
    let tx = db
        .connection_mut()
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let pending = pending_grant(&tx, owner, thread_id, approval_id, expected_version)?;
    let target = (!whole_kind).then_some(pending.target.as_str());
    let grant = store.add_grant(
        Some(thread_id),
        pending.kind,
        target,
        scope,
        &pending.boundary,
    )?;
    tx.commit()?;
    Ok(grant)
}

impl ActionSafetyService {
    pub fn prepare_action(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<PrepareActionCommand>,
    ) -> Result<CommandExecution> {
        anyhow::ensure!(
            !matches!(
                &envelope.payload.input,
                CanonicalActionInput::WorkspaceRun { .. }
            ),
            "Workspace execution requires the workspace-owned approval entry"
        );
        self.prepare_action_inner(database, envelope, false)
    }

    /// Only the authenticated Workspace RPC adapter may prepare this remote action.
    /// It remains mediated by Core, but never enters a Core-local shell executor.
    pub(crate) fn prepare_workspace_run(
        &self,
        database: &mut Database,
        authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
        request: loom_protocol::workspace_rpc::WorkspaceRequest,
    ) -> Result<CommandExecution> {
        use loom_protocol::workspace_rpc::WorkspaceOperation;
        anyhow::ensure!(
            matches!(&request.operation, WorkspaceOperation::Run { tool_id, .. } if tool_id == "shell.command"),
            "Expected workspace command"
        );
        let (_, grant) = crate::workspace_rpc_authority::resolve_workspace_authority(
            database.connection(),
            authenticated,
            &request.workspace_id,
            None,
        )?;
        // A local owner executes on this Host. The database-provable half of the
        // personal-local admission is enforced before any approval can exist, so a
        // Member's cloud Host never even shows a command approval card.
        if local_execution_host(database.connection(), &grant.owner_node_id)? {
            local_workspace_run_ready(
                database.connection(),
                authenticated,
                &request.workspace_id,
                &grant.owner_node_id,
            )?;
        }
        let action_id = format!("action_{}", request.request_id);
        let input = CanonicalActionInput::WorkspaceRun {
            request,
            owner_node_id: grant.owner_node_id,
            policy_revision: grant.policy_revision,
        };
        input.validate()?;
        // The shared command gateway replays by command identity, not payload. Check the
        // saved action BEFORE entering it so a changed request cannot replay old approval.
        let saved: Option<(String, String, String, i64, Option<String>)> = database.connection().query_row(
            "SELECT canonical_input_json,action_digest,agent_run_id,source_agent_run_execution_epoch,
                    execute_before FROM action_execution WHERE id=?1",
            [&action_id],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)),
        ).optional()?;
        let execute_before = if let Some((canonical, digest, run_id, epoch, deadline)) = saved {
            let saved_input: CanonicalActionInput = serde_json::from_str(&canonical)?;
            anyhow::ensure!(
                saved_input == input
                    && digest == canonical_json_digest(&serde_json::to_value(&input)?)?
                    && run_id == authenticated.agent_run_id
                    && epoch == authenticated.execution_epoch,
                "Workspace action identity or canonical input conflict"
            );
            deadline.context("Workspace action execution deadline is missing")?
        } else {
            (chrono::Utc::now() + chrono::Duration::minutes(15)).to_rfc3339()
        };
        self.prepare_action_inner(
            database,
            &CommandEnvelope {
                command_id: format!("prepare_{action_id}"),
                actor: ActorRef::Agent {
                    agent_id: authenticated.agent_id.clone(),
                    source_agent_run_id: authenticated.agent_run_id.clone(),
                },
                camp_id: Some(authenticated.camp_id.clone()),
                expected_versions: Vec::new(),
                execution_epoch: Some(authenticated.execution_epoch),
                payload: PrepareActionCommand {
                    action_id,
                    input,
                    control_mode: ActionControlMode::Mediated,
                    native_action_id: None,
                    runtime_request: None,
                    reason: None,
                    execute_before: Some(execute_before),
                    requested_for_user_id: crate::current_user::CURRENT_USER_ID.into(),
                },
            },
            true,
        )
    }

    /// Read this Run/epoch's saved request, settling unclaimed expiry/revocation atomically.
    /// No approval decision comes from input.
    pub(crate) fn workspace_run_status(
        &self,
        database: &Database,
        authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
        request_id: &str,
    ) -> Result<Option<(loom_protocol::workspace_rpc::WorkspaceRequest, Value)>> {
        let tx = Transaction::new_unchecked(
            database.connection(),
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let row: Option<(
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        )> = tx
            .query_row(
                "SELECT a.canonical_input_json,a.status,a.execute_before,p.id,p.status
             FROM action_execution a JOIN agent_run r ON r.id=a.agent_run_id
             JOIN conversation c ON c.id=r.conversation_id
             LEFT JOIN approval p ON p.action_id=a.id
             WHERE a.id=?1 AND a.action_kind='workspace_run' AND r.id=?2
               AND a.source_agent_run_execution_epoch=?3 AND r.execution_epoch=?3
               AND c.agent_id=?4 AND c.camp_id=?5
               AND r.status IN ('running','waiting') AND r.cancel_requested_at IS NULL",
                params![
                    format!("action_{request_id}"),
                    authenticated.agent_run_id,
                    authenticated.execution_epoch,
                    authenticated.agent_id,
                    authenticated.camp_id
                ],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((canonical, mut status, execute_before, approval_id, mut approval_status)) = row
        else {
            return Ok(None);
        };
        let CanonicalActionInput::WorkspaceRun {
            request,
            owner_node_id,
            policy_revision,
        } = serde_json::from_str(&canonical)?
        else {
            anyhow::bail!("Invalid workspace action record");
        };
        anyhow::ensure!(
            request.request_id == request_id,
            "Workspace action identity mismatch"
        );
        let (_, grant) = crate::workspace_rpc_authority::resolve_workspace_authority(
            &tx,
            authenticated,
            &request.workspace_id,
            None,
        )?;
        anyhow::ensure!(
            grant.owner_node_id == owner_node_id && grant.policy_revision == policy_revision,
            "Workspace action owner or revision changed"
        );
        let expired = execute_before
            .as_deref()
            .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
            .is_none_or(|deadline| deadline <= chrono::Utc::now());
        if status == "prepared" {
            let denied = crate::creation_preferences::workspace_run_permission(&tx)? == "deny";
            if expired || denied {
                let terminal = if expired { "expired" } else { "denied" };
                let reason = if expired {
                    "approval_expired"
                } else {
                    "policy_denied"
                };
                let now = chrono::Utc::now().to_rfc3339();
                let changed = tx.execute(
                    "UPDATE action_execution SET status='not_executed',not_executed_reason=?2,
                     effect_disposition='none',ended_at=?3,updated_at=?3,version=version+1
                     WHERE id=?1 AND status='prepared'",
                    params![format!("action_{request_id}"), reason, now],
                )?;
                if changed == 1 {
                    tx.execute(
                        "UPDATE approval SET status=?2,resolution_code=?3,decision_json=?4,
                         resolved_by_type='system',resolved_by_id='workspace-rpc',resolved_at=?5,
                         updated_at=?5,version=version+1
                         WHERE action_id=?1 AND status IN ('pending','approved')",
                        params![
                            format!("action_{request_id}"),
                            terminal,
                            reason,
                            serde_json::to_string(&json!({"decision":terminal}))?,
                            now
                        ],
                    )?;
                    resume_agent_run_if_unblocked(&tx, &authenticated.agent_run_id, &now)?;
                    status = "not_executed".into();
                    approval_status = Some(terminal.into());
                }
            }
        }
        let state = match (status.as_str(), approval_status.as_deref()) {
            ("not_executed", Some("expired")) => "expired",
            ("not_executed", Some("cancelled")) => "cancelled",
            ("not_executed", _) => "denied",
            ("cancelled", _) => "cancelled",
            ("prepared", Some("pending")) => "awaitingApproval",
            // Approval is not an execution receipt; only the workspace adapter may claim it.
            ("prepared", Some("approved")) => "awaitingExecution",
            ("executing", _) => "running",
            ("succeeded", _) => "completed",
            ("failed", _) => "failed",
            ("prepared", _) => "denied",
            _ => "unknown",
        };
        let result = json!({"requestId":request_id,"state":state,"approvalId":approval_id});
        tx.commit()?;
        Ok(Some((request, result)))
    }

    pub(crate) fn cancel_workspace_run(
        &self,
        database: &mut Database,
        authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
        request_id: &str,
    ) -> Result<()> {
        anyhow::ensure!(
            self.workspace_run_status(database, authenticated, request_id)?
                .is_some(),
            "Workspace request is not owned by this Run"
        );
        let tx = database.connection_mut().transaction()?;
        let action_id = format!("action_{request_id}");
        let now = chrono::Utc::now().to_rfc3339();
        let changed = tx.execute(
            "UPDATE action_execution SET status='not_executed',not_executed_reason='user_cancelled',
             effect_disposition='none',ended_at=?2,updated_at=?2,version=version+1
             WHERE id=?1 AND status='prepared'", params![action_id,now],
        )?;
        if changed == 1 {
            tx.execute(
                "UPDATE approval SET status='cancelled',resolution_code='user_cancelled',
                decision_json='{\"decision\":\"cancelled\"}',resolved_by_type='system',
                resolved_by_id='workspace-rpc',resolved_at=?2,updated_at=?2,version=version+1
                WHERE action_id=?1 AND status IN ('pending','approved')",
                params![action_id, now],
            )?;
        }
        if changed == 1 {
            resume_agent_run_if_unblocked(&tx, &authenticated.agent_run_id, &now)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Claim once through the existing Action lease before Workspace admission.
    /// A claimed action without a journal row after a crash stays unknown; it is never reclaimed.
    pub(crate) fn claim_workspace_run(
        &self,
        database: &mut Database,
        authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
        request_id: &str,
    ) -> Result<
        Option<(
            loom_protocol::workspace_rpc::WorkspaceRequest,
            loom_protocol::workspace_rpc::WorkspaceExecutionAuthorization,
        )>,
    > {
        let Some((request, state)) =
            self.workspace_run_status(database, authenticated, request_id)?
        else {
            return Ok(None);
        };
        if state["state"] != "awaitingExecution" {
            return Ok(None);
        }
        let action_id = format!("action_{request_id}");
        let (version, digest, deadline): (i64, String, String) = database.connection().query_row(
            "SELECT version,action_digest,execute_before FROM action_execution WHERE id=?1",
            [&action_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let deadline = chrono::DateTime::parse_from_rfc3339(&deadline)?
            .timestamp_millis()
            .max(0) as u64;
        let system = ActorRef::System {
            component_id: "action-executor".into(),
        };
        let claimed = self.claim_action(
            database,
            &CommandEnvelope {
                command_id: format!("claim_{action_id}"),
                actor: system.clone(),
                camp_id: Some(authenticated.camp_id.clone()),
                expected_versions: vec![],
                execution_epoch: None,
                payload: ClaimActionCommand {
                    action_id: action_id.clone(),
                    expected_version: version,
                    lease_owner: "workspace-rpc".into(),
                    lease_seconds: 360,
                    authorization_delivery_id: None,
                    authorization_delivery_lease_owner: None,
                },
            },
        )?;
        anyhow::ensure!(
            claimed.result.status == crate::command::CommandResultStatus::Accepted,
            "Workspace action claim rejected"
        );
        let attempt = claimed.result.payload["attemptId"]
            .as_str()
            .context("Missing workspace attempt")?;
        let epoch = claimed.result.payload["actionExecutionEpoch"]
            .as_i64()
            .context("Missing workspace action epoch")?;
        let marked = self.mark_dispatch_started(
            database,
            &CommandEnvelope {
                command_id: format!("mark_{action_id}"),
                actor: system,
                camp_id: Some(authenticated.camp_id.clone()),
                expected_versions: vec![],
                execution_epoch: None,
                payload: MarkActionDispatchStartedCommand {
                    action_id: action_id.clone(),
                    attempt_id: attempt.into(),
                    action_execution_epoch: epoch,
                    lease_owner: "workspace-rpc".into(),
                },
            },
        )?;
        anyhow::ensure!(
            marked.result.status == crate::command::CommandResultStatus::Applied,
            "Workspace dispatch marker rejected"
        );
        let loom_protocol::workspace_rpc::WorkspaceOperation::Run { cwd, .. } = &request.operation
        else {
            unreachable!()
        };
        let authorization = loom_protocol::workspace_rpc::WorkspaceExecutionAuthorization {
            action_id,
            action_digest: digest,
            cwd_prefix: cwd.clone(),
            expires_at_unix_ms: deadline,
        };
        Ok(Some((request, authorization)))
    }

    pub(crate) fn settle_workspace_run(
        &self,
        database: &mut Database,
        authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
        request_id: &str,
        outcome: ActionResultOutcome,
        result_data: Value,
    ) -> Result<()> {
        let action_id = format!("action_{request_id}");
        let row: Option<(Option<String>,i64,String)> = database.connection().query_row(
            "SELECT active_attempt_id,action_execution_epoch,status FROM action_execution
             WHERE id=?1 AND action_kind='workspace_run' AND agent_run_id=?2 AND source_agent_run_execution_epoch=?3",
            params![action_id,authenticated.agent_run_id,authenticated.execution_epoch],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
        ).optional()?;
        let Some((attempt, epoch, status)) = row else {
            return Ok(());
        };
        if !matches!(status.as_str(), "executing" | "unknown") {
            return Ok(());
        }
        let attempt = attempt.context("Workspace executing action has no attempt")?;
        let tag = match outcome {
            ActionResultOutcome::Succeeded => "succeeded",
            ActionResultOutcome::Failed => "failed",
            ActionResultOutcome::Unknown => "unknown",
        };
        let result = self.record_result(
            database,
            &CommandEnvelope {
                command_id: format!("result_{action_id}_{tag}"),
                actor: ActorRef::System {
                    component_id: "action-reconciler".into(),
                },
                camp_id: Some(authenticated.camp_id.clone()),
                expected_versions: vec![],
                execution_epoch: None,
                payload: RecordActionResultCommand {
                    action_id,
                    attempt_id: attempt,
                    action_execution_epoch: epoch,
                    outcome,
                    result_code: format!("workspace_{tag}"),
                    result_summary: format!("Workspace request {tag}"),
                    result_data,
                    effect_disposition: if tag == "succeeded" {
                        "complete"
                    } else {
                        "unknown"
                    }
                    .into(),
                },
            },
        )?;
        anyhow::ensure!(
            result.result.status == crate::command::CommandResultStatus::Applied,
            "Workspace result rejected"
        );
        Ok(())
    }

    fn prepare_action_inner(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<PrepareActionCommand>,
        workspace_run: bool,
    ) -> Result<CommandExecution> {
        envelope.payload.input.validate()?;
        anyhow::ensure!(
            workspace_run
                == matches!(
                    &envelope.payload.input,
                    CanonicalActionInput::WorkspaceRun { .. }
                ),
            "Workspace action entry mismatch"
        );
        validate_prepare_action(&envelope.payload)?;
        let grants_dir = database.path().parent().map(Path::to_path_buf);
        self.gateway.execute(database, envelope, |transaction| {
            let camp_id = match envelope.camp_id.as_deref() {
                Some(camp_id) => camp_id,
                None => return Ok(rejected("action.camp_required", "Action requires a Thread")),
            };
            let context = match match envelope.payload.control_mode {
                ActionControlMode::Observed => agent_action_observation_context(
                    transaction,
                    &envelope.actor,
                    envelope.execution_epoch,
                    camp_id,
                ),
                ActionControlMode::Mediated | ActionControlMode::Intercepted => {
                    agent_action_admission_context(
                        transaction,
                        &envelope.actor,
                        envelope.execution_epoch,
                        camp_id,
                    )
                }
            }? {
                Some(context) => context,
                None => {
                    return Ok(rejected(
                        "action.stale_agent_run",
                        "Action source AgentRun is unavailable or fenced",
                    ));
                }
            };
            let runtime_managed_request = context.permission_semantics
                == PermissionSemantics::RuntimeManagedV2
                && envelope.payload.control_mode == ActionControlMode::Intercepted;
            if !workspace_run && !runtime_managed_request
                && !has_capability(&context.effective_config, "action.request")
            {
                return Ok(rejected(
                    "action.capability_denied",
                    "AgentRun lacks action.request",
                ));
            }
            if !workspace_run && context.permission_semantics == PermissionSemantics::CoreEnforcedV1
                && let Err(message) =
                    validate_workspace_scope(&envelope.payload.input, context.workspace.as_ref())
            {
                return Ok(rejected("action.workspace_scope_denied", &message));
            }
            if runtime_managed_request {
                let options = &envelope
                    .payload
                    .runtime_request
                    .as_ref()
                    .expect("intercepted request was validated")
                    .options;
                if options.is_empty() {
                    return Ok(rejected(
                        "action.native_options_missing",
                        "Runtime permission request supplied no lossless native options",
                    ));
                }
                let mut option_ids = BTreeSet::new();
                for option in options {
                    if let Err(error) = option.validate() {
                        return Ok(rejected(
                            "action.native_option_invalid",
                            &format!("{error:#}"),
                        ));
                    }
                    if !option_ids.insert(option.option_id.as_str()) {
                        return Ok(rejected(
                            "action.native_option_conflict",
                            "Runtime permission option IDs must be unique within the request",
                        ));
                    }
                }
                if !options
                    .iter()
                    .any(|option| matches!(option.kind.as_str(), "cancel" | "deny"))
                {
                    return Ok(rejected(
                        "action.native_deny_option_missing",
                        "Runtime permission request supplied no fail-closed deny or cancel option",
                    ));
                }
            }

            let canonical_input = serde_json::to_value(&envelope.payload.input)?;
            let action_digest = canonical_json_digest(&canonical_input)?;
            let action_summary = envelope.payload.input.summary();
            let runtime_request = envelope.payload.runtime_request.as_ref();
            let native_request_digest = runtime_request
                .map(|binding| {
                    canonical_json_digest(&json!({
                        "nativeMethod": binding.native_method,
                        "nativeRequestId": binding.native_request_id,
                        "nativeItemId": binding.native_item_id,
                        "nativeThreadId": binding.native_thread_id,
                        "nativeTurnId": binding.native_turn_id,
                        "responseContext": binding.response_context,
                        "options": binding.options,
                    }))
                })
                .transpose()?;
            if let Some((existing_kind, existing_digest, existing_native_digest, status)) =
                transaction
                    .query_row(
                        r#"
                    SELECT action_kind, action_digest, native_request_digest, status
                    FROM action_execution
                    WHERE id = ?1
                    "#,
                        [&envelope.payload.action_id],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, Option<String>>(2)?,
                                row.get::<_, String>(3)?,
                            ))
                        },
                    )
                    .optional()?
            {
                if existing_kind == envelope.payload.input.action_kind()
                    && existing_digest == action_digest
                    && existing_native_digest == native_request_digest
                {
                    return Ok(CommandHandlerResult::applied(
                        "action.already_prepared",
                        json!({
                            "actionId": envelope.payload.action_id,
                            "status": status,
                        }),
                        Some(entity_ref("action_execution", &envelope.payload.action_id)),
                    ));
                }
                return Ok(rejected(
                    "action.action_id_conflict",
                    "Action ID is already bound to different canonical input or Runtime request",
                ));
            }

            let ActorRef::Agent {
                agent_id: actor_agent_id,
                ..
            } = &envelope.actor
            else {
                unreachable!("agent_action_context rejects non-agent Actors")
            };
            let bot_full = envelope.payload.control_mode != ActionControlMode::Observed
                && bot_full_permission(transaction, actor_agent_id)?;
            let owner_decision = if workspace_run {
                Some(crate::creation_preferences::workspace_run_permission(transaction)?)
            } else if envelope.payload.control_mode == ActionControlMode::Observed {
                None
            } else if bot_full {
                Some("ask")
            } else if runtime_managed_request {
                owner_permission_decision(transaction, &envelope.payload.input, actor_agent_id)?
            } else {
                None
            };
            let policy = if envelope.payload.control_mode == ActionControlMode::Observed {
                PolicyEvaluation {
                    decision: "observed",
                    version: "observed-v1".to_string(),
                    matched_rule_ids: Vec::new(),
                }
            } else if let Some(decision) = owner_decision {
                PolicyEvaluation {
                    decision,
                    version: if bot_full {
                        "bot-full-permission-v1".to_string()
                    } else {
                        "owner-permissions-v1".to_string()
                    },
                    matched_rule_ids: Vec::new(),
                }
            } else if runtime_managed_request {
                PolicyEvaluation {
                    decision: "ask",
                    version: "runtime-managed-v2".to_string(),
                    matched_rule_ids: Vec::new(),
                }
            } else {
                evaluate_policy(
                    &context.effective_config,
                    envelope.payload.input.action_kind(),
                )?
            };
            let now = chrono::Utc::now().to_rfc3339();
            let (status, not_executed_reason, unknown_disposition, effect_disposition, ended_at) =
                match policy.decision {
                    "deny" => (
                        "not_executed",
                        Some("policy_denied"),
                        None,
                        Some("none"),
                        Some(now.as_str()),
                    ),
                    "observed" => ("unknown", None, Some("active"), None, None),
                    _ => ("prepared", None, None, None, None),
                };
            let source_agent_run_id = match &envelope.actor {
                ActorRef::Agent {
                    source_agent_run_id,
                    ..
                } => source_agent_run_id,
                _ => unreachable!("agent_action_context rejects non-agent Actors"),
            };
            let input_completeness = if matches!(
                envelope.payload.input,
                CanonicalActionInput::RuntimeObservedUnknown { .. }
            ) {
                "partial"
            } else {
                "complete"
            };
            let execution_authority = match envelope.payload.control_mode {
                ActionControlMode::Mediated => "core",
                ActionControlMode::Intercepted => "runtime",
                ActionControlMode::Observed => "external",
            };
            let native_request_id_json = runtime_request
                .map(|binding| serde_json::to_string(&binding.native_request_id))
                .transpose()?;
            let native_response_context_json = runtime_request
                .map(|binding| serde_json::to_string(&binding.response_context))
                .transpose()?;
            transaction.execute(
                r#"
                INSERT INTO action_execution(
                    id, agent_run_id, action_kind, action_schema_version,
                    action_digest, digest_algorithm, canonicalization_version,
                    canonical_input_json, input_completeness, action_summary,
                    execution_authority, control_mode, native_action_id,
                    source_agent_run_execution_epoch,
                    native_request_method, native_request_id_json, native_item_id,
                    native_thread_id, native_turn_id, native_response_context_json,
                    native_request_digest,
                    first_observed_at, execute_before, policy_decision,
                    policy_version, matched_policy_rule_ids_json,
                    status, not_executed_reason, unknown_disposition,
                    effect_disposition, version, created_at, ended_at, updated_at
                ) VALUES (
                    ?1, ?2, ?3, '1', ?4, 'sha256', 'canonical-json-v1',
                    ?5, ?6, ?7, ?8, ?9, ?10, ?11,
                    ?12, ?13, ?14, ?15, ?16, ?17, ?18,
                    ?19, ?20, ?21, ?22, ?23,
                    ?24, ?25, ?26, ?27, 1, ?28, ?29, ?28
                )
                "#,
                params![
                    envelope.payload.action_id,
                    source_agent_run_id,
                    envelope.payload.input.action_kind(),
                    action_digest,
                    serde_json::to_string(&canonical_input)?,
                    input_completeness,
                    action_summary,
                    execution_authority,
                    envelope.payload.control_mode.as_str(),
                    envelope.payload.native_action_id,
                    envelope
                        .execution_epoch
                        .expect("Agent action requires epoch"),
                    runtime_request.map(|binding| binding.native_method.as_str()),
                    native_request_id_json,
                    runtime_request.map(|binding| binding.native_item_id.as_str()),
                    runtime_request.map(|binding| binding.native_thread_id.as_str()),
                    runtime_request.map(|binding| binding.native_turn_id.as_str()),
                    native_response_context_json,
                    native_request_digest,
                    (envelope.payload.control_mode == ActionControlMode::Observed)
                        .then_some(now.as_str()),
                    envelope.payload.execute_before,
                    policy.decision,
                    policy.version,
                    serde_json::to_string(&policy.matched_rule_ids)?,
                    status,
                    not_executed_reason,
                    unknown_disposition,
                    effect_disposition,
                    now,
                    ended_at,
                ],
            )?;

            let mut approval_id = None;
            let mut approval_auto_approved = false;
            if policy.decision == "ask" {
                let id = Uuid::new_v4().to_string();
                let approval_options = match runtime_request {
                    Some(binding) => binding.options.clone(),
                    None if workspace_run => vec![
                        RuntimePermissionOption::from_native("workspace.deny", "deny", "拒绝", "不在远程电脑执行。", Value::Null, false)?,
                        RuntimePermissionOption::from_native("workspace.allow_once", "allow_once", "允许一次", "仅允许此请求执行一次。", Value::Null, true)?,
                        RuntimePermissionOption::from_native("workspace.allow_cwd_15m", "allow_session", "当前目录及子目录放行15分钟", "仅限制启动 cwd，不是文件系统沙箱。", Value::Null, true)?,
                    ],
                    None => vec![
                        RuntimePermissionOption::from_native(
                            "core.deny",
                            "deny",
                            "拒绝",
                            "拒绝当前 Core 管理的领域动作。",
                            Value::Null,
                            false,
                        )?,
                        RuntimePermissionOption::from_native(
                            "core.allow_once",
                            "allow_once",
                            "允许一次",
                            "仅批准当前 Core 管理的领域动作。",
                            Value::Null,
                            true,
                        )?,
                    ],
                };
                transaction.execute(
                    r#"
                    INSERT INTO approval(
                        id, task_id, turn_id, native_request_id, approval_type,
                        reason, request_json, decision_json,
                        action_id, action_kind, action_digest, digest_algorithm,
                        canonicalization_version, action_summary,
                        requested_for_user_id, request_policy_version,
                        matched_policy_rule_id, status, decision_expires_at,
                        resolved_by_type, resolved_by_id, resolution_code,
                        resolution_reason, version, requested_at, updated_at, resolved_at,
                        native_options_json
                    ) VALUES (
                        ?1, NULL, NULL, ?2, 'action', ?3, ?4, NULL,
                        ?5, ?6, ?7, 'sha256', 'canonical-json-v1', ?8,
                        ?9, ?10, ?11, 'pending', ?12,
                        NULL, NULL, NULL, NULL, 1, ?13, ?13, NULL, ?14
                    )
                    "#,
                    params![
                        id,
                        envelope.payload.native_action_id,
                        envelope
                            .payload
                            .reason
                            .as_deref()
                            .unwrap_or(&action_summary),
                        serde_json::to_string(&canonical_input)?,
                        envelope.payload.action_id,
                        envelope.payload.input.action_kind(),
                        action_digest,
                        action_summary,
                        envelope.payload.requested_for_user_id,
                        policy.version,
                        policy.matched_rule_ids.first(),
                        envelope.payload.execute_before,
                        now,
                        serde_json::to_string(&approval_options)?,
                    ],
                )?;
                if workspace_run {
                    if let CanonicalActionInput::WorkspaceRun {request,owner_node_id,policy_revision}=&envelope.payload.input {
                        if let Some((source,expires))=workspace_scoped_grant(transaction,actor_agent_id,
                            &envelope.payload.requested_for_user_id,request,owner_node_id,*policy_revision)? {
                            let deadline=envelope.payload.execute_before.as_deref().context("Missing workspace deadline")?;
                            let capped=if chrono::DateTime::parse_from_rfc3339(deadline)? < expires {deadline.to_owned()} else {expires.to_rfc3339()};
                            transaction.execute("UPDATE action_execution SET execute_before=?2 WHERE id=?1",
                                params![envelope.payload.action_id,capped])?;
                            transaction.execute("UPDATE approval SET status='approved',decision_json=?2,
                                resolved_by_type='user',resolved_by_id=?3,resolution_code='scoped_workspace_grant',
                                resolved_at=?4,updated_at=?4,version=version+1 WHERE id=?1",
                                params![id,serde_json::to_string(&json!({"decision":"approved","optionId":"workspace.allow_once","sourceApprovalId":source}))?,
                                    envelope.payload.requested_for_user_id,now])?;
                            approval_auto_approved=true;
                        }
                    }
                }
                // Keep remote workspace grants and per-assistant full permission independent.
                // Only the same target, runtime option, scoped user and policy may skip a card.
                let once = unique_allow_once(&approval_options);
                let muse_grant = if !bot_full && !workspace_run && !approval_auto_approved
                    && envelope.payload.requested_for_user_id == crate::current_user::CURRENT_USER_ID
                    && envelope.payload.execute_before.as_deref().is_none_or(|deadline|
                        chrono::DateTime::parse_from_rfc3339(deadline)
                            .is_ok_and(|t| t > chrono::Utc::now()))
                    && let (Some(dir), Some(option)) = (grants_dir.as_deref(), once)
                    && grant_can_cover(transaction, &context, &envelope.payload.input, actor_agent_id)
                        .unwrap_or(false)
                {
                    let boundary = grant_boundary(actor_agent_id, &context, envelope.payload.control_mode.as_str(),
                        runtime_request.map(|r| r.native_method.as_str()), option)?;
                    let target = grant_target(&action_digest, runtime_request.map(|r| &r.response_context))?;
                    // Unreadable/corrupt ledger must leave a normal pending card.
                    crate::muse_grants::GrantStore::open(dir)
                        .and_then(|s| s.match_grant(camp_id, envelope.payload.input.action_kind(),
                            Some(&target), &boundary, None))
                        .ok().flatten()
                } else { None };
                let automatic_option = if bot_full {
                    approval_options.iter().find(|o| o.allows_action && o.kind == "allow_once")
                        .or_else(|| approval_options.iter().find(|o| o.allows_action))
                } else { muse_grant.as_ref().and(once) };
                if !approval_auto_approved && let Some(selected_option) = automatic_option {
                    let (authority, resolution, label) = if let Some(grant) = &muse_grant {
                        ("muse-grant", format!("muse_grant:{}", grant.scope), "持续授权")
                    } else {
                        ("bot-full-permission", "bot_full_permission".to_owned(), "全权限")
                    };
                    let reason = if muse_grant.is_some() { resolution.as_str() } else { "当前助手已开启全权限运行" };
                    transaction.execute(
                        r#"
                        UPDATE approval
                        SET status = 'approved', decision_json = ?2,
                            resolved_by_type = 'system', resolved_by_id = ?4,
                            resolution_code = ?5, resolution_reason = ?6,
                            version = version + 1, resolved_at = ?3, updated_at = ?3
                        WHERE id = ?1 AND status = 'pending'
                        "#,
                        params![
                            id,
                            serde_json::to_string(&json!({
                                "decision": "approved",
                                "optionId": selected_option.option_id,
                                "kind": selected_option.kind,
                                "label": selected_option.label,
                                "consequence": selected_option.consequence,
                                "nativeResponseDigest": selected_option.native_response_digest,
                            }))?,
                            now, authority, resolution, reason,
                        ],
                    )?;
                    if envelope.payload.control_mode == ActionControlMode::Intercepted {
                        create_runtime_delivery(
                            transaction,
                            source_agent_run_id,
                            &envelope.payload.action_id,
                            "authorization_resolution",
                            envelope.execution_epoch.expect("Agent command requires epoch"),
                            &json!({
                                "actionId": envelope.payload.action_id,
                                "actionKind": envelope.payload.input.action_kind(),
                                "actionDigest": action_digest,
                                "decision": "approved",
                                "optionId": selected_option.option_id,
                                "optionKind": selected_option.kind,
                                "allowsAction": true,
                                "nativeResponseDigest": selected_option.native_response_digest,
                                "nativeResponse": (context.permission_semantics == PermissionSemantics::RuntimeManagedV2).then_some(&selected_option.native_response),
                            }),
                        )?;
                    }
                    let mut audit = json!({
                        "actionId": envelope.payload.action_id,
                        "decision": "approved",
                        "optionId": selected_option.option_id,
                        "actionStatus": "prepared",
                        "automatic": true,
                        "label": label,
                    });
                    if let Some(grant) = &muse_grant {
                        audit["grantId"] = json!(grant.id);
                        audit["resolutionCode"] = json!(resolution);
                    }
                    append_domain_event(
                        transaction, "approval.resolved", Some(camp_id), Some(("approval", &id)),
                        &ActorRef::System { component_id: authority.to_string() }, None, &audit,
                    )?;
                    approval_auto_approved = true;
                }
                approval_id = Some(id);
            }

            let wait_reason = match policy.decision {
                "deny" if workspace_run => None,
                "ask" if approval_auto_approved && envelope.payload.control_mode == ActionControlMode::Intercepted => Some("runtime_delivery"),
                "ask" if approval_auto_approved => Some("action_execution"),
                "ask" => Some("approval"),
                "deny" => Some("runtime_delivery"),
                "observed" => Some("unknown_action_outcome"),
                "allow" if envelope.payload.control_mode == ActionControlMode::Mediated => {
                    Some("action_execution")
                }
                "allow" if envelope.payload.control_mode == ActionControlMode::Intercepted => {
                    Some("runtime_delivery")
                }
                _ => None,
            };
            if let Some(wait_reason) = wait_reason {
                mark_agent_run_waiting(transaction, source_agent_run_id, wait_reason, &now)?;
            }
            if policy.decision == "deny" && !workspace_run {
                let (delivery_kind, payload) =
                    if envelope.payload.control_mode == ActionControlMode::Intercepted {
                        (
                            "authorization_resolution",
                            json!({
                                "actionId": envelope.payload.action_id,
                                "actionKind": envelope.payload.input.action_kind(),
                                "actionDigest": action_digest,
                                "decision": "denied_by_policy",
                            }),
                        )
                    } else {
                        (
                            "action_result",
                            json!({
                                "actionId": envelope.payload.action_id,
                                "status": "not_executed",
                                "reason": "policy_denied",
                            }),
                        )
                    };
                create_runtime_delivery(
                    transaction,
                    source_agent_run_id,
                    &envelope.payload.action_id,
                    delivery_kind,
                    envelope
                        .execution_epoch
                        .expect("Agent command requires epoch"),
                    &payload,
                )?;
            } else if policy.decision == "allow"
                && envelope.payload.control_mode == ActionControlMode::Intercepted
            {
                create_runtime_delivery(
                    transaction,
                    source_agent_run_id,
                    &envelope.payload.action_id,
                    "authorization_resolution",
                    envelope
                        .execution_epoch
                        .expect("Agent command requires epoch"),
                    &json!({
                        "actionId": envelope.payload.action_id,
                        "actionKind": envelope.payload.input.action_kind(),
                        "actionDigest": action_digest,
                        "decision": "approved_by_policy",
                    }),
                )?;
            }
            append_domain_event(
                transaction,
                "action.prepared",
                Some(camp_id),
                Some(("action_execution", &envelope.payload.action_id)),
                &envelope.actor,
                envelope.execution_epoch,
                &json!({
                    "agentRunId": source_agent_run_id,
                    "actionKind": envelope.payload.input.action_kind(),
                    "actionDigest": action_digest,
                    "controlMode": envelope.payload.control_mode,
                    "policyDecision": policy.decision,
                    "status": status,
                    "approvalId": approval_id,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "action.prepared",
                json!({
                    "actionId": envelope.payload.action_id,
                    "actionDigest": action_digest,
                    "status": status,
                    "policyDecision": policy.decision,
                    "approvalId": approval_id,
                }),
                Some(entity_ref("action_execution", &envelope.payload.action_id)),
            ))
        })
    }

    /// Records a side effect that a permissive native Runtime performed before
    /// LOOM received a protocol-level authorization request. This is an
    /// explicit degradation from intercepted execution: it never fabricates an
    /// Approval, Policy decision, dispatch Attempt, or exactly-once guarantee.
    pub fn record_observed_action(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<RecordObservedActionCommand>,
    ) -> Result<CommandExecution> {
        let canonical_input = CanonicalActionInput::RuntimeObservedUnknown {
            native_kind: envelope.payload.native_kind.clone(),
            observation_digest: envelope.payload.observation_digest.clone(),
        };
        canonical_input.validate()?;
        validate_action_result_fields(
            envelope.payload.outcome,
            &envelope.payload.result_code,
            &envelope.payload.result_summary,
            &envelope.payload.effect_disposition,
        )?;
        self.gateway.execute(database, envelope, |transaction| {
            let camp_id = match envelope.camp_id.as_deref() {
                Some(camp_id) => camp_id,
                None => {
                    return Ok(rejected(
                        "action.camp_required",
                        "Observed Action requires a Thread",
                    ));
                }
            };
            let context = match agent_action_observation_context(
                transaction,
                &envelope.actor,
                envelope.execution_epoch,
                camp_id,
            )? {
                Some(context) => context,
                None => {
                    return Ok(rejected(
                        "action.stale_agent_run",
                        "Observed Action source AgentRun is unavailable or fenced",
                    ));
                }
            };
            if context.permission_semantics == PermissionSemantics::CoreEnforcedV1
                && !has_capability(&context.effective_config, "action.request")
            {
                return Ok(rejected(
                    "action.capability_denied",
                    "AgentRun lacks action.request",
                ));
            }
            let source_agent_run_id = match &envelope.actor {
                ActorRef::Agent {
                    source_agent_run_id,
                    ..
                } => source_agent_run_id,
                _ => unreachable!("agent_action_context rejects non-agent Actors"),
            };
            let canonical_input_json = serde_json::to_value(&canonical_input)?;
            let action_digest = canonical_json_digest(&canonical_input_json)?;
            if let Some((existing_digest, status)) = transaction
                .query_row(
                    "SELECT action_digest, status FROM action_execution WHERE id = ?1",
                    [&envelope.payload.action_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()?
            {
                if existing_digest == action_digest {
                    return Ok(CommandHandlerResult::applied(
                        "action.observation_already_recorded",
                        json!({
                            "actionId": envelope.payload.action_id,
                            "status": status,
                            "guarantee": "observed",
                        }),
                        Some(entity_ref("action_execution", &envelope.payload.action_id)),
                    ));
                }
                return Ok(rejected(
                    "action.action_id_conflict",
                    "Observed Action ID is already bound to a different observation",
                ));
            }
            let (status, unknown_disposition, ended_at) = match envelope.payload.outcome {
                ActionResultOutcome::Succeeded => {
                    ("succeeded", None, Some(chrono::Utc::now().to_rfc3339()))
                }
                ActionResultOutcome::Failed => {
                    ("failed", None, Some(chrono::Utc::now().to_rfc3339()))
                }
                ActionResultOutcome::Unknown => ("unknown", Some("active"), None),
            };
            let result_digest = canonical_json_digest(&json!({
                "outcome": envelope.payload.outcome,
                "resultCode": envelope.payload.result_code,
                "resultSummary": envelope.payload.result_summary,
                "resultData": envelope.payload.result_data,
                "effectDisposition": envelope.payload.effect_disposition,
            }))?;
            let now = chrono::Utc::now().to_rfc3339();
            transaction.execute(
                r#"
                INSERT INTO action_execution(
                    id, agent_run_id, action_kind, action_schema_version,
                    action_digest, digest_algorithm, canonicalization_version,
                    canonical_input_json, input_completeness, action_summary,
                    execution_authority, control_mode, native_action_id,
                    source_agent_run_execution_epoch, native_item_id,
                    first_observed_at, policy_decision, policy_version,
                    matched_policy_rule_ids_json, status, unknown_disposition,
                    attempt_count, action_execution_epoch,
                    result_code, result_schema_version, result_summary,
                    result_data_json, result_digest, effect_disposition,
                    resolution_source, resolution_evidence_refs_json,
                    version, created_at, started_at, ended_at, updated_at
                ) VALUES (
                    ?1, ?2, 'runtime_observed_unknown', '1',
                    ?3, 'sha256', 'canonical-json-v1',
                    ?4, 'partial', ?5,
                    'external', 'observed', ?6,
                    ?7, ?6,
                    ?8, 'observed', 'observed-v1',
                    '[]', ?9, ?10,
                    0, 0,
                    ?11, '1', ?12,
                    ?13, ?14, ?15,
                    'runtime', '[]',
                    1, ?8, ?8, ?16, ?8
                )
                "#,
                params![
                    envelope.payload.action_id,
                    source_agent_run_id,
                    action_digest,
                    serde_json::to_string(&canonical_input_json)?,
                    canonical_input.summary(),
                    envelope.payload.native_action_id,
                    envelope
                        .execution_epoch
                        .expect("Observed Agent action requires epoch"),
                    now,
                    status,
                    unknown_disposition,
                    envelope.payload.result_code,
                    envelope.payload.result_summary,
                    serde_json::to_string(&envelope.payload.result_data)?,
                    result_digest,
                    envelope.payload.effect_disposition,
                    ended_at,
                ],
            )?;
            if status == "unknown" {
                mark_agent_run_waiting(
                    transaction,
                    source_agent_run_id,
                    "unknown_action_outcome",
                    &now,
                )?;
            }
            append_domain_event(
                transaction,
                "action.observed",
                Some(camp_id),
                Some(("action_execution", &envelope.payload.action_id)),
                &envelope.actor,
                envelope.execution_epoch,
                &json!({
                    "agentRunId": source_agent_run_id,
                    "nativeActionId": envelope.payload.native_action_id,
                    "nativeKind": envelope.payload.native_kind,
                    "status": status,
                    "resultDigest": result_digest,
                    "guarantee": "observed",
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "action.observed",
                json!({
                    "actionId": envelope.payload.action_id,
                    "status": status,
                    "resultDigest": result_digest,
                    "guarantee": "observed",
                }),
                Some(entity_ref("action_execution", &envelope.payload.action_id)),
            ))
        })
    }

    pub fn resolve_approval(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ResolveActionApprovalCommand>,
    ) -> Result<CommandExecution> {
        self.resolve_scoped_approval(database, envelope, false, None)
    }

    /// Batch is not a second permission policy. Positive decisions, runtime prompts and device
    /// actions still require the existing individual review. Denials use its receipt and audit.
    pub fn resolve_batch_item(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ResolveActionApprovalCommand>,
    ) -> Result<CommandExecution> {
        self.resolve_scoped_approval(database, envelope, true, None)
    }

    /// Grant-triggered batches must recheck every card inside its own resolution transaction.
    pub fn resolve_granted_batch_item(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ResolveActionApprovalCommand>,
        grant_id: &str,
    ) -> Result<CommandExecution> {
        self.resolve_scoped_approval(database, envelope, true, Some(grant_id))
    }

    fn resolve_scoped_approval(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ResolveActionApprovalCommand>,
        batch: bool,
        grant_id: Option<&str>,
    ) -> Result<CommandExecution> {
        let grant_store = grant_id.map(|_| action_grant_store(database)).transpose()?;
        self.gateway.execute(database, envelope, |transaction| {
            let ActorRef::User { user_id } = &envelope.actor else {
                return Ok(rejected(
                    "approval.user_required",
                    "Only the target user can resolve an Action Approval",
                ));
            };
            let row = transaction
                .query_row(
                    r#"
                    SELECT approval.action_id, approval.action_kind,
                           approval.action_digest, approval.requested_for_user_id,
                           approval.status, approval.decision_expires_at,
                           approval.version, approval.native_options_json,
                           action_execution.agent_run_id,
                           action_execution.status, action_execution.control_mode,
                           action_execution.version,
                           COALESCE(agent_run.camp_id, camp_turn.camp_id),
                           action_execution.source_agent_run_execution_epoch,
                           agent_run.execution_epoch, agent_run.permission_semantics,
                           agent_run.status, agent_run.cancel_requested_at,
                           approval.decision_json
                    FROM approval
                    JOIN action_execution ON action_execution.id = approval.action_id
                    JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE approval.id = ?1
                    "#,
                    [&envelope.payload.approval_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, Option<String>>(5)?,
                            row.get::<_, i64>(6)?,
                            row.get::<_, String>(7)?,
                            row.get::<_, String>(8)?,
                            row.get::<_, String>(9)?,
                            row.get::<_, String>(10)?,
                            row.get::<_, i64>(11)?,
                            row.get::<_, String>(12)?,
                            row.get::<_, i64>(13)?,
                            row.get::<_, i64>(14)?,
                            row.get::<_, String>(15)?,
                            row.get::<_, String>(16)?,
                            row.get::<_, Option<String>>(17)?,
                            row.get::<_, Option<String>>(18)?,
                        ))
                    },
                )
                .optional()?;
            let Some((
                action_id,
                action_kind,
                action_digest,
                requested_for_user,
                approval_status,
                decision_expires_at,
                approval_version,
                native_options_json,
                agent_run_id,
                action_status,
                control_mode,
                action_version,
                camp_id,
                action_source_epoch,
                run_epoch,
                permission_semantics,
                run_status,
                run_cancel_requested_at,
                decision_json,
            )) = row
            else {
                return Ok(rejected("approval.not_found", "Action Approval does not exist"));
            };
            if envelope.camp_id.as_deref() != Some(camp_id.as_str()) {
                return Ok(rejected("approval.camp_mismatch", "Approval is outside the Thread"));
            }
            if requested_for_user != *user_id {
                return Ok(rejected(
                    "approval.wrong_user",
                    "Approval is assigned to a different user",
                ));
            }
            if batch {
                let options: Vec<RuntimePermissionOption> = serde_json::from_str(&native_options_json)?;
                let matched = options.iter().find(|o| {
                    o.option_id == envelope.payload.option_id && o.validate().is_ok()
                });
                let batch_allowed = matched.is_some_and(|o| {
                    (o.kind == "deny" && !o.allows_action)
                        || (o.kind == "allow_once" && o.allows_action)
                });
                if !batch_allowed {
                    return Ok(rejected("approval.individual_review_required",
                        "This option requires individual review"));
                }
            }
            if approval_status != "pending" {
                let settled_option = decision_json
                    .as_deref()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .and_then(|decision| {
                        decision
                            .get("optionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    });
                if settled_option.as_deref() == Some(envelope.payload.option_id.as_str()) {
                    return Ok(CommandHandlerResult::applied(
                        "approval.resolved",
                        json!({
                            "approvalId": envelope.payload.approval_id,
                            "actionId": action_id,
                            "decision": approval_status,
                            "optionId": envelope.payload.option_id,
                            "replayed": true,
                        }),
                        Some(entity_ref("approval", &envelope.payload.approval_id)),
                    ));
                }
                return Ok(rejected(
                    "approval.not_pending",
                    "Approval is no longer pending",
                ));
            }
            if approval_version != envelope.payload.expected_version {
                return Ok(rejected(
                    "approval.version_conflict",
                    "Approval version is stale",
                ));
            }
            if action_status != "prepared" {
                return Ok(rejected(
                    "approval.action_not_prepared",
                    "Action is no longer prepared",
                ));
            }
            if action_source_epoch != run_epoch {
                return Ok(rejected(
                    "approval.runtime_request_fenced",
                    "Approval belongs to an earlier AgentRun execution epoch",
                ));
            }
            let permission_semantics = PermissionSemantics::parse(&permission_semantics)?;
            let native_options: Vec<RuntimePermissionOption> =
                serde_json::from_str(&native_options_json)
                    .context("Approval native options are invalid")?;
            let Some(selected_option) = native_options
                .iter()
                .find(|option| option.option_id == envelope.payload.option_id)
            else {
                return Ok(rejected(
                    "approval.option_not_found",
                    "Selected option is not part of the frozen Runtime request",
                ));
            };
            let run_accepts_new_effects = matches!(run_status.as_str(), "running" | "waiting")
                && run_cancel_requested_at.is_none();
            if selected_option.allows_action && !run_accepts_new_effects {
                return Ok(rejected(
                    "approval.agent_run_effects_fenced",
                    "Approval cannot authorize new effects for a stopping AgentRun",
                ));
            }
            if permission_semantics == PermissionSemantics::RuntimeManagedV2
                && let Err(error) = selected_option.validate()
            {
                return Ok(rejected(
                    "approval.option_invalid",
                    &format!("{error:#}"),
                ));
            }
            let now = chrono::Utc::now();
            if let Some(expires_at) = decision_expires_at
                && chrono::DateTime::parse_from_rfc3339(&expires_at)
                    .map(|expiry| expiry < now)
                    .unwrap_or(true)
            {
                let expiry_option = native_options
                    .iter()
                    .find(|option| matches!(option.kind.as_str(), "cancel" | "deny"))
                    .context("Approval has no fail-closed Runtime option")?;
                let now_text = now.to_rfc3339();
                transaction.execute(
                    r#"
                    UPDATE approval
                    SET status = 'expired', decision_json = ?2,
                        resolution_code = 'expired',
                        resolved_by_type = 'system', resolved_by_id = 'approval-expirer',
                        version = version + 1, resolved_at = ?3, updated_at = ?3
                    WHERE id = ?1
                    "#,
                    params![
                        envelope.payload.approval_id,
                        serde_json::to_string(&json!({
                            "decision": "expired",
                            "optionId": expiry_option.option_id,
                            "kind": expiry_option.kind,
                            "label": expiry_option.label,
                            "consequence": expiry_option.consequence,
                            "nativeResponseDigest": expiry_option.native_response_digest,
                        }))?,
                        now_text,
                    ],
                )?;
                set_action_not_executed(
                    transaction,
                    &action_id,
                    action_version,
                    "approval_expired",
                    &now_text,
                )?;
                if run_accepts_new_effects && action_kind != "workspace_run" {
                    create_runtime_delivery(
                        transaction,
                        &agent_run_id,
                        &action_id,
                        "authorization_resolution",
                        run_epoch,
                        &json!({
                            "actionId": action_id,
                            "actionKind": action_kind,
                            "actionDigest": action_digest,
                            "decision": "expired",
                            "optionId": expiry_option.option_id,
                            "optionKind": expiry_option.kind,
                            "allowsAction": false,
                            "nativeResponseDigest": expiry_option.native_response_digest,
                            "nativeResponse": (
                                permission_semantics == PermissionSemantics::RuntimeManagedV2
                            ).then_some(&expiry_option.native_response),
                        }),
                    )?;
                }
                if action_kind == "workspace_run" {
                    resume_agent_run_if_unblocked(transaction,&agent_run_id,&now_text)?;
                }
                return Ok(CommandHandlerResult::applied(
                    "approval.expired",
                    json!({ "approvalId": envelope.payload.approval_id, "actionId": action_id }),
                    Some(entity_ref("approval", &envelope.payload.approval_id)),
                ));
            }

            let grant = if let (Some(id), Some(store)) = (grant_id, grant_store.as_ref()) {
                let verified = muse_owner(&envelope.actor)
                    .and_then(|owner| pending_grant(transaction, owner, &camp_id,
                        &envelope.payload.approval_id, envelope.payload.expected_version))
                    .and_then(|pending| {
                        anyhow::ensure!(pending.option_id == selected_option.option_id,
                            "Grant requires the frozen allow-once option");
                        store.match_grant(&camp_id, pending.kind, Some(&pending.target), &pending.boundary, Some(id))
                    }).ok().flatten();
                if verified.is_none() {
                    return Ok(rejected("approval.grant_not_applicable",
                        "Grant revoked, expired or not valid for this action"));
                }
                verified
            } else { None };
            let now_text = now.to_rfc3339();
            let (approval_status, resolution_code) = match selected_option.kind.as_str() {
                "cancel" => ("cancelled", "user_cancelled"),
                _ if selected_option.allows_action => ("approved", "user_selected_allow"),
                _ => ("denied", "user_selected_deny"),
            };
            let mut decision = json!({
                "decision": approval_status,
                "optionId": selected_option.option_id,
                "kind": selected_option.kind,
                "label": selected_option.label,
                "consequence": selected_option.consequence,
                "nativeResponseDigest": selected_option.native_response_digest,
            });
            let grant_reason = grant.as_ref().map(|g| format!("muse_grant:{}", g.scope));
            if let Some(grant) = &grant { decision["grantId"] = json!(grant.id); }
            if action_kind == "workspace_run" && selected_option.option_id == "workspace.allow_cwd_15m" {
                decision["workspaceGrantExpiresAt"] = json!((now + chrono::Duration::minutes(15)).to_rfc3339());
            }
            let approval_updated = transaction.execute(
                r#"
                UPDATE approval
                SET status = ?2, decision_json = ?3,
                    resolved_by_type = 'user', resolved_by_id = ?4,
                    resolution_code = ?5, resolution_reason = ?6,
                    version = version + 1, resolved_at = ?7, updated_at = ?7
                WHERE id = ?1 AND status = 'pending' AND version = ?8
                  AND (
                    ?9 = 0
                    OR EXISTS (
                      SELECT 1
                      FROM action_execution
                      JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                      WHERE action_execution.id = approval.action_id
                        AND agent_run.status IN ('running', 'waiting')
                        AND agent_run.execution_epoch =
                            action_execution.source_agent_run_execution_epoch
                        AND agent_run.cancel_requested_at IS NULL
                    )
                  )
                "#,
                params![
                    envelope.payload.approval_id,
                    approval_status,
                    serde_json::to_string(&decision)?,
                    user_id,
                    grant_reason.as_deref().unwrap_or(resolution_code),
                    grant_reason.as_deref().or(envelope.payload.reason.as_deref()),
                    now_text,
                    envelope.payload.expected_version,
                    i64::from(selected_option.allows_action),
                ],
            )?;
            if approval_updated != 1 {
                return Ok(rejected(
                    "approval.resolution_fenced",
                    "Approval changed or its AgentRun stopped before resolution",
                ));
            }
            if !selected_option.allows_action {
                set_action_not_executed(
                    transaction,
                    &action_id,
                    action_version,
                    "approval_denied",
                    &now_text,
                )?;
            }
            if run_accepts_new_effects && action_kind != "workspace_run"
                && (control_mode == "intercepted" || !selected_option.allows_action)
            {
                create_runtime_delivery(
                    transaction,
                    &agent_run_id,
                    &action_id,
                    "authorization_resolution",
                    run_epoch,
                    &json!({
                        "actionId": action_id,
                        "actionKind": action_kind,
                        "actionDigest": action_digest,
                        "decision": approval_status,
                        "optionId": selected_option.option_id,
                        "optionKind": selected_option.kind,
                        "allowsAction": selected_option.allows_action,
                        "nativeResponseDigest": selected_option.native_response_digest,
                        "nativeResponse": (
                            permission_semantics == PermissionSemantics::RuntimeManagedV2
                        ).then_some(&selected_option.native_response),
                    }),
                )?;
                mark_agent_run_waiting(transaction, &agent_run_id, "runtime_delivery", &now_text)?;
            } else if selected_option.allows_action {
                mark_agent_run_waiting(transaction, &agent_run_id, "action_execution", &now_text)?;
            } else if action_kind == "workspace_run" {
                resume_agent_run_if_unblocked(transaction,&agent_run_id,&now_text)?;
            }
            append_domain_event(
                transaction,
                "approval.resolved",
                Some(&camp_id),
                Some(("approval", &envelope.payload.approval_id)),
                &envelope.actor,
                None,
                &json!({
                    "actionId": action_id,
                    "decision": approval_status,
                    "optionId": selected_option.option_id,
                    "actionStatus": if approval_status == "approved" { "prepared" } else { "not_executed" },
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "approval.resolved",
                json!({
                    "approvalId": envelope.payload.approval_id,
                    "actionId": action_id,
                    "decision": approval_status,
                    "optionId": selected_option.option_id,
                }),
                Some(entity_ref("approval", &envelope.payload.approval_id)),
            ))
        })
    }

    pub fn claim_action(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ClaimActionCommand>,
    ) -> Result<CommandExecution> {
        self.gateway.execute(database, envelope, |transaction| {
            if !matches!(
                &envelope.actor,
                ActorRef::System { component_id }
                    if component_id == "action-executor" || component_id.starts_with("runtime-adapter:")
            ) {
                return Ok(rejected(
                    "action.executor_required",
                    "Only an Action Executor or Runtime Adapter can claim an Action",
                ));
            }
            if envelope.payload.lease_owner.trim().is_empty() || envelope.payload.lease_seconds <= 0 {
                return Ok(rejected("action.invalid_lease", "Action lease is invalid"));
            }
            let row = transaction
                .query_row(
                    r#"
                    SELECT action_execution.status, action_execution.policy_decision,
                           action_execution.control_mode, action_execution.execute_before,
                           action_execution.version, action_execution.attempt_count,
                           action_execution.agent_run_id,
                           COALESCE(agent_run.camp_id, camp_turn.camp_id),
                           agent_run.status, agent_run.execution_epoch,
                           agent_run.cancel_requested_at
                    FROM action_execution
                    JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE action_execution.id = ?1
                    "#,
                    [&envelope.payload.action_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, Option<String>>(3)?,
                            row.get::<_, i64>(4)?,
                            row.get::<_, i64>(5)?,
                            row.get::<_, String>(6)?,
                            row.get::<_, String>(7)?,
                            row.get::<_, String>(8)?,
                            row.get::<_, i64>(9)?,
                            row.get::<_, Option<String>>(10)?,
                        ))
                    },
                )
                .optional()?;
            let Some((
                status,
                policy_decision,
                control_mode,
                execute_before,
                version,
                attempt_count,
                agent_run_id,
                camp_id,
                run_status,
                run_epoch,
                run_cancel_requested_at,
            )) = row
            else {
                return Ok(rejected("action.not_found", "Action does not exist"));
            };
            if envelope.camp_id.as_deref() != Some(camp_id.as_str()) {
                return Ok(rejected("action.camp_mismatch", "Action is outside the Thread"));
            }
            if status != "prepared" || version != envelope.payload.expected_version {
                return Ok(rejected(
                    "action.not_claimable",
                    "Action is not prepared at the expected version",
                ));
            }
            if !matches!(run_status.as_str(), "running" | "waiting") {
                return Ok(rejected(
                    "action.agent_run_terminal",
                    "Action source AgentRun is no longer active",
                ));
            }
            if run_cancel_requested_at.is_some() {
                return Ok(rejected(
                    "action.agent_run_effects_fenced",
                    "Action source AgentRun is stopping",
                ));
            }
            if let Some(execute_before) = execute_before
                && chrono::DateTime::parse_from_rfc3339(&execute_before)
                    .map(|expiry| expiry < chrono::Utc::now())
                    .unwrap_or(true)
            {
                return Ok(rejected("action.expired", "Action execution deadline has passed"));
            }
            if policy_decision == "ask" {
                let approved: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM approval WHERE action_id = ?1 AND status = 'approved'",
                    [&envelope.payload.action_id],
                    |row| row.get(0),
                )?;
                if approved != 1 {
                    return Ok(rejected(
                        "action.approval_required",
                        "Action has not been approved",
                    ));
                }
            } else if policy_decision != "allow" {
                return Ok(rejected(
                    "action.policy_denied",
                    "Action policy does not permit execution",
                ));
            }
            let valid_component = match (&envelope.actor, control_mode.as_str()) {
                (ActorRef::System { component_id }, "mediated") => component_id == "action-executor",
                (ActorRef::System { component_id }, "intercepted") => {
                    component_id.starts_with("runtime-adapter:")
                }
                _ => false,
            };
            if !valid_component {
                return Ok(rejected(
                    "action.control_mode_mismatch",
                    "Claiming component does not own this control mode",
                ));
            }
            if control_mode == "intercepted" {
                let Some(delivery_id) = envelope.payload.authorization_delivery_id.as_deref()
                else {
                    return Ok(rejected(
                        "action.authorization_delivery_required",
                        "Intercepted Action requires the exact leased authorization delivery",
                    ));
                };
                let Some(delivery_lease_owner) = envelope
                    .payload
                    .authorization_delivery_lease_owner
                    .as_deref()
                else {
                    return Ok(rejected(
                        "action.authorization_delivery_required",
                        "Intercepted Action requires the authorization delivery lease owner",
                    ));
                };
                let leased: i64 = transaction.query_row(
                    r#"
                    SELECT COUNT(*) FROM runtime_delivery_checkpoint
                    WHERE action_id = ?1 AND id = ?2
                      AND delivery_kind = 'authorization_resolution'
                      AND status = 'delivering'
                      AND target_execution_epoch = ?3
                      AND lease_owner = ?4
                    "#,
                    params![
                        envelope.payload.action_id,
                        delivery_id,
                        run_epoch,
                        delivery_lease_owner,
                    ],
                    |row| row.get(0),
                )?;
                if leased != 1 {
                    return Ok(rejected(
                        "action.authorization_delivery_not_owned",
                        "Runtime Adapter does not own the exact authorization delivery lease",
                    ));
                }
            } else if envelope.payload.authorization_delivery_id.is_some()
                || envelope
                    .payload
                    .authorization_delivery_lease_owner
                    .is_some()
            {
                return Ok(rejected(
                    "action.authorization_delivery_unexpected",
                    "Mediated Action cannot claim a Runtime authorization delivery",
                ));
            }

            let now = chrono::Utc::now();
            let now_text = now.to_rfc3339();
            let lease_expires_at = (now + chrono::Duration::seconds(envelope.payload.lease_seconds))
                .to_rfc3339();
            let attempt_id = Uuid::new_v4().to_string();
            let attempt_number = attempt_count + 1;
            let action_epoch = version + 1;
            transaction.execute(
                r#"
                INSERT INTO action_attempt(
                    id, action_id, attempt_number, action_execution_epoch,
                    lease_owner, dispatch_may_have_started_at,
                    external_operation_id, outcome, started_at, ended_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, NULL)
                "#,
                params![
                    attempt_id,
                    envelope.payload.action_id,
                    attempt_number,
                    action_epoch,
                    envelope.payload.lease_owner,
                    now_text,
                ],
            )?;
            let updated = transaction.execute(
                r#"
                UPDATE action_execution
                SET status = 'executing', attempt_count = ?2,
                    active_attempt_id = ?3, active_attempt_number = ?2,
                    action_execution_epoch = ?4,
                    agent_run_execution_epoch_at_dispatch = ?5,
                    execution_lease_owner = ?6,
                    execution_lease_expires_at = ?7,
                    started_at = COALESCE(started_at, ?8),
                    version = version + 1, updated_at = ?8
                WHERE id = ?1 AND status = 'prepared' AND version = ?9
                  AND EXISTS (
                    SELECT 1 FROM agent_run
                    WHERE agent_run.id = action_execution.agent_run_id
                      AND agent_run.status IN ('running', 'waiting')
                      AND agent_run.execution_epoch = ?5
                      AND agent_run.cancel_requested_at IS NULL
                  )
                "#,
                params![
                    envelope.payload.action_id,
                    attempt_number,
                    attempt_id,
                    action_epoch,
                    run_epoch,
                    envelope.payload.lease_owner,
                    lease_expires_at,
                    now_text,
                    envelope.payload.expected_version,
                ],
            )?;
            if updated != 1 {
                anyhow::bail!("Action claim lost optimistic concurrency after attempt creation");
            }
            append_domain_event(
                transaction,
                "action.claimed",
                Some(&camp_id),
                Some(("action_execution", &envelope.payload.action_id)),
                &envelope.actor,
                None,
                &json!({
                    "agentRunId": agent_run_id,
                    "attemptId": attempt_id,
                    "attemptNumber": attempt_number,
                    "actionExecutionEpoch": action_epoch,
                    "agentRunExecutionEpoch": run_epoch,
                }),
            )?;
            Ok(CommandHandlerResult::accepted(
                "action.claimed",
                json!({
                    "actionId": envelope.payload.action_id,
                    "attemptId": attempt_id,
                    "attemptNumber": attempt_number,
                    "actionExecutionEpoch": action_epoch,
                    "leaseExpiresAt": lease_expires_at,
                }),
                Some(entity_ref("action_execution", &envelope.payload.action_id)),
            ))
        })
    }

    pub fn mark_dispatch_started(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<MarkActionDispatchStartedCommand>,
    ) -> Result<CommandExecution> {
        self.gateway.execute(database, envelope, |transaction| {
            if !matches!(&envelope.actor, ActorRef::System { .. }) {
                return Ok(rejected(
                    "action.system_required",
                    "Dispatch marker requires a System Actor",
                ));
            }
            let now = chrono::Utc::now().to_rfc3339();
            let updated = transaction.execute(
                r#"
                UPDATE action_execution
                SET dispatch_may_have_started_at = COALESCE(dispatch_may_have_started_at, ?5),
                    version = version + 1, updated_at = ?5
                WHERE id = ?1 AND active_attempt_id = ?2
                  AND action_execution_epoch = ?3 AND execution_lease_owner = ?4
                  AND status = 'executing'
                  AND EXISTS (
                    SELECT 1 FROM agent_run
                    WHERE agent_run.id = action_execution.agent_run_id
                      AND agent_run.status IN ('running', 'waiting')
                      AND agent_run.execution_epoch =
                          action_execution.agent_run_execution_epoch_at_dispatch
                      AND agent_run.cancel_requested_at IS NULL
                  )
                "#,
                params![
                    envelope.payload.action_id,
                    envelope.payload.attempt_id,
                    envelope.payload.action_execution_epoch,
                    envelope.payload.lease_owner,
                    now,
                ],
            )?;
            if updated != 1 {
                return Ok(rejected(
                    "action.attempt_fenced",
                    "Action Attempt is stale or no longer owns the lease",
                ));
            }
            transaction.execute(
                r#"
                UPDATE action_attempt
                SET dispatch_may_have_started_at = COALESCE(dispatch_may_have_started_at, ?2)
                WHERE id = ?1 AND action_id = ?3 AND action_execution_epoch = ?4
                "#,
                params![
                    envelope.payload.attempt_id,
                    now,
                    envelope.payload.action_id,
                    envelope.payload.action_execution_epoch,
                ],
            )?;
            Ok(CommandHandlerResult::applied(
                "action.dispatch_started",
                json!({
                    "actionId": envelope.payload.action_id,
                    "attemptId": envelope.payload.attempt_id,
                    "startedAt": now,
                }),
                Some(entity_ref("action_execution", &envelope.payload.action_id)),
            ))
        })
    }

    pub fn record_result(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<RecordActionResultCommand>,
    ) -> Result<CommandExecution> {
        validate_action_result(&envelope.payload)?;
        self.gateway.execute(database, envelope, |transaction| {
            self.record_result_in_tx(transaction, envelope)
        })
    }

    fn record_result_in_tx(
        &self,
        transaction: &Transaction<'_>,
        envelope: &CommandEnvelope<RecordActionResultCommand>,
    ) -> Result<CommandHandlerResult> {
        validate_action_result(&envelope.payload)?;
        if !matches!(&envelope.actor, ActorRef::System { .. }) {
            return Ok(rejected(
                "action.system_required",
                "Action result requires a System Actor",
            ));
        }
        let row = transaction
            .query_row(
                r#"
                    SELECT action_execution.status, action_execution.active_attempt_id,
                           action_execution.action_execution_epoch,
                           action_execution.execution_lease_owner,
                           action_execution.agent_run_id,
                           action_execution.control_mode,
                           action_execution.dispatch_may_have_started_at,
                           COALESCE(agent_run.camp_id, camp_turn.camp_id),
                           agent_run.execution_epoch
                    FROM action_execution
                    JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE action_execution.id = ?1
                    "#,
                [&envelope.payload.action_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, Option<String>>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, i64>(8)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            status,
            attempt_id,
            action_epoch,
            _lease_owner,
            agent_run_id,
            control_mode,
            dispatch_started_at,
            camp_id,
            run_epoch,
        )) = row
        else {
            return Ok(rejected("action.not_found", "Action does not exist"));
        };
        if envelope.camp_id.as_deref() != Some(camp_id.as_str()) {
            return Ok(rejected(
                "action.camp_mismatch",
                "Action is outside the Thread",
            ));
        }
        let zcode_background_result: bool = if matches!(&envelope.actor, ActorRef::System { component_id } if component_id == "runtime-adapter:zcode-app")
        {
            transaction.query_row("SELECT EXISTS(SELECT 1 FROM agent_run_execution_evidence AS e
                    JOIN action_execution AS a ON a.agent_run_id = e.agent_run_id
                    JOIN agent_run AS r ON r.id = a.agent_run_id
                    WHERE a.id = ?1 AND a.control_mode = 'intercepted' AND r.runtime_adapter_kind = 'zcode-app'
                      AND e.execution_epoch = a.source_agent_run_execution_epoch AND r.execution_epoch = e.execution_epoch
                      AND e.event_type = 'runtime.action'
                      AND CASE WHEN e.storage_version = 1 THEN json_extract(e.payload_preview_json, '$.zcodeBackground.toolCallId') ELSE COALESCE(json_extract(e.result_preview_json, '$.zcodeBackground.toolCallId'), json_extract(e.input_preview_json, '$.zcodeBackground.toolCallId')) END = a.native_item_id
                      AND CASE WHEN e.storage_version = 1 THEN json_extract(e.payload_preview_json, '$.zcodeBackground.status') ELSE COALESCE(json_extract(e.result_preview_json, '$.zcodeBackground.status'), json_extract(e.input_preview_json, '$.zcodeBackground.status')) END IN ('completed','failed','cancelled','host_closed'))",
                    [&envelope.payload.action_id], |row| row.get(0))?
        } else {
            false
        };
        let reconciling_unknown = status == "unknown"
            && (zcode_background_result
                || matches!(
                    &envelope.actor,
                    ActorRef::System { component_id } if component_id == "action-reconciler"
                ));
        if (status != "executing" && !reconciling_unknown)
            || attempt_id.as_deref() != Some(envelope.payload.attempt_id.as_str())
            || action_epoch != envelope.payload.action_execution_epoch
        {
            return Ok(rejected(
                "action.attempt_fenced",
                "Old or inactive Action Attempt cannot update the result",
            ));
        }
        let valid_component = match (&envelope.actor, control_mode.as_str()) {
            (ActorRef::System { component_id }, "mediated") => {
                component_id == "action-executor" || component_id == "action-reconciler"
            }
            (ActorRef::System { component_id }, "intercepted") => {
                component_id.starts_with("runtime-adapter:") || component_id == "action-reconciler"
            }
            _ => false,
        };
        if !valid_component || dispatch_started_at.is_none() {
            return Ok(rejected(
                "action.result_source_invalid",
                "Action result lacks the owning component or durable dispatch marker",
            ));
        }
        let result_data = serde_json::to_value(&envelope.payload.result_data)?;
        let result_digest = canonical_json_digest(&json!({
            "outcome": envelope.payload.outcome,
            "resultCode": envelope.payload.result_code,
            "resultSummary": envelope.payload.result_summary,
            "resultData": result_data,
            "effectDisposition": envelope.payload.effect_disposition,
        }))?;
        let (outcome, unknown_disposition, ended_at) = match envelope.payload.outcome {
            ActionResultOutcome::Succeeded => {
                ("succeeded", None, Some(chrono::Utc::now().to_rfc3339()))
            }
            ActionResultOutcome::Failed => ("failed", None, Some(chrono::Utc::now().to_rfc3339())),
            ActionResultOutcome::Unknown => ("unknown", Some("active"), None),
        };
        let now = chrono::Utc::now().to_rfc3339();
        transaction.execute(
                r#"
                UPDATE action_execution
                SET status = ?2, unknown_disposition = ?3,
                    result_code = ?4, result_schema_version = '1',
                    result_summary = ?5, result_data_json = ?6,
                    result_digest = ?7, effect_disposition = ?8,
                    resolution_source = ?9,
                    execution_lease_owner = NULL, execution_lease_expires_at = NULL,
                    next_reconcile_at = ?10, ended_at = ?11,
                    version = version + 1, updated_at = ?12
                WHERE id = ?1 AND status IN ('executing', 'unknown')
                  AND active_attempt_id = ?13 AND action_execution_epoch = ?14
                "#,
                params![
                    envelope.payload.action_id,
                    outcome,
                    unknown_disposition,
                    envelope.payload.result_code,
                    envelope.payload.result_summary,
                    serde_json::to_string(&result_data)?,
                    result_digest,
                    envelope.payload.effect_disposition,
                    if matches!(&envelope.actor, ActorRef::System { component_id } if component_id == "action-reconciler") {
                        "reconciler"
                    } else {
                        "executor"
                    },
                    (outcome == "unknown").then_some(now.as_str()),
                    ended_at,
                    now,
                    envelope.payload.attempt_id,
                    envelope.payload.action_execution_epoch,
                ],
            )?;
        transaction.execute(
            r#"
                UPDATE action_attempt
                SET outcome = ?2, ended_at = ?3
                WHERE id = ?1 AND action_id = ?4 AND action_execution_epoch = ?5
                "#,
            params![
                envelope.payload.attempt_id,
                outcome,
                now,
                envelope.payload.action_id,
                envelope.payload.action_execution_epoch,
            ],
        )?;
        if outcome == "unknown" {
            mark_agent_run_waiting(transaction, &agent_run_id, "unknown_action_outcome", &now)?;
        } else if control_mode == "mediated"
            && !transaction.query_row(
                "SELECT action_kind='workspace_run' FROM action_execution WHERE id=?1",
                [&envelope.payload.action_id],
                |row| row.get::<_, bool>(0),
            )?
        {
            create_runtime_delivery(
                transaction,
                &agent_run_id,
                &envelope.payload.action_id,
                "action_result",
                run_epoch,
                &json!({
                    "actionId": envelope.payload.action_id,
                    "outcome": outcome,
                    "resultCode": envelope.payload.result_code,
                    "resultSummary": envelope.payload.result_summary,
                    "effectDisposition": envelope.payload.effect_disposition,
                }),
            )?;
            mark_agent_run_waiting(transaction, &agent_run_id, "runtime_delivery", &now)?;
        } else {
            resume_agent_run_if_unblocked(transaction, &agent_run_id, &now)?;
        }
        append_domain_event(
            transaction,
            "action.result_recorded",
            Some(&camp_id),
            Some(("action_execution", &envelope.payload.action_id)),
            &envelope.actor,
            None,
            &json!({
                "agentRunId": agent_run_id,
                "attemptId": envelope.payload.attempt_id,
                "outcome": outcome,
                "effectDisposition": envelope.payload.effect_disposition,
                "resultDigest": result_digest,
            }),
        )?;
        Ok(CommandHandlerResult::applied(
            "action.result_recorded",
            json!({
                "actionId": envelope.payload.action_id,
                "status": outcome,
                "resultDigest": result_digest,
            }),
            Some(entity_ref("action_execution", &envelope.payload.action_id)),
        ))
    }

    /// Called inside Workspace journal ingestion/cancellation: receipt and Action outcome
    /// commit together even when the original caller never polls again.
    pub(crate) fn reconcile_workspace_receipt(
        &self,
        transaction: &Transaction<'_>,
        dispatch: &loom_protocol::workspace_rpc::WorkspaceDispatch,
        body: &loom_protocol::workspace_rpc::WorkspaceEventBody,
    ) -> Result<()> {
        use loom_protocol::workspace_rpc::{WorkspaceEventBody, WorkspaceResult};
        let Some(authorization) = &dispatch.execution_authorization else {
            return Ok(());
        };
        let outcome = match body {
            WorkspaceEventBody::Completed {
                result: WorkspaceResult::Run { exit_code: 0, .. },
            } => ActionResultOutcome::Succeeded,
            WorkspaceEventBody::Completed { .. }
            | WorkspaceEventBody::Failed { .. }
            | WorkspaceEventBody::Cancelled { .. } => ActionResultOutcome::Failed,
            WorkspaceEventBody::Unknown { .. } => ActionResultOutcome::Unknown,
            _ => return Ok(()),
        };
        let row: Option<(Option<String>, i64, String)> = transaction
            .query_row(
                "SELECT active_attempt_id,action_execution_epoch,status FROM action_execution
             WHERE id=?1 AND action_kind='workspace_run' AND agent_run_id=?2
               AND source_agent_run_execution_epoch=?3 AND action_digest=?4",
                params![
                    authorization.action_id,
                    dispatch.scope.run_id,
                    i64::from(dispatch.scope.attempt),
                    authorization.action_digest
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let (attempt, epoch, status) = row.context("Workspace receipt has no matching Action")?;
        if !matches!(status.as_str(), "executing" | "unknown") {
            return Ok(());
        }
        let camp_id: String = transaction.query_row(
            "SELECT camp_id FROM conversation WHERE id=?1 AND agent_id=?2",
            params![dispatch.scope.session_id, dispatch.scope.member_id],
            |row| row.get(0),
        )?;
        let result = self.record_result_in_tx(
            transaction,
            &CommandEnvelope {
                command_id: format!("receipt_{}", dispatch.request.request_id),
                actor: ActorRef::System {
                    component_id: "action-reconciler".into(),
                },
                camp_id: Some(camp_id),
                expected_versions: vec![],
                execution_epoch: None,
                payload: RecordActionResultCommand {
                    action_id: authorization.action_id.clone(),
                    attempt_id: attempt.context("Workspace Action has no attempt")?,
                    action_execution_epoch: epoch,
                    outcome,
                    result_code: "workspace_receipt".into(),
                    result_summary: "Durable workspace receipt".into(),
                    result_data: serde_json::to_value(body)?,
                    effect_disposition: if matches!(outcome, ActionResultOutcome::Succeeded) {
                        "complete"
                    } else {
                        "unknown"
                    }
                    .into(),
                },
            },
        )?;
        anyhow::ensure!(
            result.status == crate::command::CommandResultStatus::Applied,
            "Workspace receipt settlement rejected"
        );
        Ok(())
    }

    pub fn acquire_runtime_delivery(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<AcquireRuntimeDeliveryCommand>,
    ) -> Result<CommandExecution> {
        self.gateway.execute(database, envelope, |transaction| {
            if !matches!(
                &envelope.actor,
                ActorRef::System { component_id } if component_id.starts_with("runtime-adapter:")
            ) {
                return Ok(rejected(
                    "runtime_delivery.adapter_required",
                    "Runtime Delivery requires a Runtime Adapter",
                ));
            }
            if envelope.payload.lease_owner.trim().is_empty() || envelope.payload.lease_seconds <= 0
            {
                return Ok(rejected(
                    "runtime_delivery.invalid_lease",
                    "Runtime Delivery lease is invalid",
                ));
            }
            let row = transaction
                .query_row(
                    r#"
                    SELECT runtime_delivery_checkpoint.status,
                           runtime_delivery_checkpoint.available_at,
                           runtime_delivery_checkpoint.lease_expires_at,
                           runtime_delivery_checkpoint.version,
                           runtime_delivery_checkpoint.agent_run_id,
                           runtime_delivery_checkpoint.target_execution_epoch,
                           runtime_delivery_checkpoint.payload_digest,
                           runtime_delivery_checkpoint.payload_json,
                           COALESCE(agent_run.camp_id, camp_turn.camp_id), agent_run.status,
                           agent_run.execution_epoch, agent_run.cancel_requested_at
                    FROM runtime_delivery_checkpoint
                    JOIN agent_run ON agent_run.id = runtime_delivery_checkpoint.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE runtime_delivery_checkpoint.id = ?1
                    "#,
                    [&envelope.payload.delivery_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, i64>(5)?,
                            row.get::<_, String>(6)?,
                            row.get::<_, String>(7)?,
                            row.get::<_, String>(8)?,
                            row.get::<_, String>(9)?,
                            row.get::<_, i64>(10)?,
                            row.get::<_, Option<String>>(11)?,
                        ))
                    },
                )
                .optional()?;
            let Some((
                status,
                available_at,
                lease_expires_at,
                version,
                agent_run_id,
                target_epoch,
                payload_digest,
                payload_json,
                camp_id,
                run_status,
                run_epoch,
                run_cancel_requested_at,
            )) = row
            else {
                return Ok(rejected(
                    "runtime_delivery.not_found",
                    "Runtime Delivery does not exist",
                ));
            };
            if envelope.camp_id.as_deref() != Some(camp_id.as_str())
                || version != envelope.payload.expected_version
            {
                return Ok(rejected(
                    "runtime_delivery.version_or_scope_conflict",
                    "Runtime Delivery scope or version is stale",
                ));
            }
            let now = chrono::Utc::now();
            let available = chrono::DateTime::parse_from_rfc3339(&available_at)
                .map(|value| value <= now)
                .unwrap_or(false);
            let lease_expired = lease_expires_at
                .as_deref()
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .is_some_and(|value| value <= now);
            if !(status == "pending" || (status == "delivering" && lease_expired)) || !available {
                return Ok(rejected(
                    "runtime_delivery.not_claimable",
                    "Runtime Delivery is not available for delivery",
                ));
            }
            if !matches!(run_status.as_str(), "running" | "waiting")
                || run_epoch != target_epoch
                || run_cancel_requested_at.is_some()
            {
                return Ok(rejected(
                    "runtime_delivery.target_fenced",
                    "Runtime Delivery targets an inactive AgentRun epoch",
                ));
            }
            let now_text = now.to_rfc3339();
            let lease_expires_at =
                (now + chrono::Duration::seconds(envelope.payload.lease_seconds)).to_rfc3339();
            let updated = transaction.execute(
                r#"
                UPDATE runtime_delivery_checkpoint
                SET status = 'delivering', attempt_count = attempt_count + 1,
                    lease_owner = ?2, lease_expires_at = ?3,
                    version = version + 1, updated_at = ?4
                WHERE id = ?1 AND version = ?5
                  AND EXISTS (
                    SELECT 1 FROM agent_run
                    WHERE agent_run.id = runtime_delivery_checkpoint.agent_run_id
                      AND agent_run.status IN ('running', 'waiting')
                      AND agent_run.execution_epoch =
                          runtime_delivery_checkpoint.target_execution_epoch
                      AND agent_run.cancel_requested_at IS NULL
                  )
                "#,
                params![
                    envelope.payload.delivery_id,
                    envelope.payload.lease_owner,
                    lease_expires_at,
                    now_text,
                    envelope.payload.expected_version,
                ],
            )?;
            if updated != 1 {
                return Ok(rejected(
                    "runtime_delivery.claim_race_lost",
                    "Runtime Delivery changed before lease acquisition",
                ));
            }
            Ok(CommandHandlerResult::accepted(
                "runtime_delivery.acquired",
                json!({
                    "deliveryId": envelope.payload.delivery_id,
                    "agentRunId": agent_run_id,
                    "targetExecutionEpoch": target_epoch,
                    "payloadDigest": payload_digest,
                    "payload": serde_json::from_str::<Value>(&payload_json)?,
                    "leaseExpiresAt": lease_expires_at,
                }),
                Some(entity_ref(
                    "runtime_delivery_checkpoint",
                    &envelope.payload.delivery_id,
                )),
            ))
        })
    }

    pub fn acknowledge_runtime_delivery(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<AcknowledgeRuntimeDeliveryCommand>,
    ) -> Result<CommandExecution> {
        self.gateway.execute(database, envelope, |transaction| {
            if !matches!(
                &envelope.actor,
                ActorRef::System { component_id } if component_id.starts_with("runtime-adapter:")
            ) {
                return Ok(rejected(
                    "runtime_delivery.adapter_required",
                    "Runtime Delivery ACK requires a Runtime Adapter",
                ));
            }
            let row = transaction
                .query_row(
                    r#"
                    SELECT runtime_delivery_checkpoint.agent_run_id,
                           runtime_delivery_checkpoint.status,
                           runtime_delivery_checkpoint.payload_digest,
                           runtime_delivery_checkpoint.target_execution_epoch,
                           runtime_delivery_checkpoint.lease_owner,
                           COALESCE(agent_run.camp_id, camp_turn.camp_id), agent_run.status,
                           agent_run.execution_epoch
                    FROM runtime_delivery_checkpoint
                    JOIN agent_run ON agent_run.id = runtime_delivery_checkpoint.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE runtime_delivery_checkpoint.id = ?1
                    "#,
                    [&envelope.payload.delivery_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, Option<String>>(4)?,
                            row.get::<_, String>(5)?,
                            row.get::<_, String>(6)?,
                            row.get::<_, i64>(7)?,
                        ))
                    },
                )
                .optional()?;
            let Some((
                agent_run_id,
                status,
                payload_digest,
                target_epoch,
                lease_owner,
                camp_id,
                run_status,
                run_epoch,
            )) = row
            else {
                return Ok(rejected(
                    "runtime_delivery.not_found",
                    "Runtime Delivery does not exist",
                ));
            };
            if envelope.camp_id.as_deref() != Some(camp_id.as_str())
                || status != "delivering"
                || payload_digest != envelope.payload.payload_digest
                || target_epoch != envelope.payload.target_execution_epoch
                || lease_owner.as_deref() != Some(envelope.payload.lease_owner.as_str())
                || run_epoch != target_epoch
                || !matches!(run_status.as_str(), "running" | "waiting")
            {
                return Ok(rejected(
                    "runtime_delivery.ack_fenced",
                    "Runtime Delivery ACK does not match the active payload and Run epoch",
                ));
            }
            let now = chrono::Utc::now().to_rfc3339();
            let updated = transaction.execute(
                r#"
                UPDATE runtime_delivery_checkpoint
                SET status = 'acked', acked_at = ?2,
                    lease_owner = NULL, lease_expires_at = NULL,
                    version = version + 1, updated_at = ?2
                WHERE id = ?1 AND status = 'delivering'
                  AND payload_digest = ?3 AND target_execution_epoch = ?4
                  AND lease_owner = ?5
                "#,
                params![
                    envelope.payload.delivery_id,
                    now,
                    envelope.payload.payload_digest,
                    envelope.payload.target_execution_epoch,
                    envelope.payload.lease_owner,
                ],
            )?;
            if updated != 1 {
                return Ok(rejected(
                    "runtime_delivery.ack_race_lost",
                    "Runtime Delivery changed before ACK",
                ));
            }
            resume_agent_run_if_unblocked(transaction, &agent_run_id, &now)?;
            append_domain_event(
                transaction,
                "runtime_delivery.acknowledged",
                Some(&camp_id),
                Some(("runtime_delivery_checkpoint", &envelope.payload.delivery_id)),
                &envelope.actor,
                None,
                &json!({
                    "agentRunId": agent_run_id,
                    "payloadDigest": envelope.payload.payload_digest,
                    "targetExecutionEpoch": envelope.payload.target_execution_epoch,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "runtime_delivery.acknowledged",
                json!({
                    "deliveryId": envelope.payload.delivery_id,
                    "agentRunId": agent_run_id,
                }),
                Some(entity_ref(
                    "runtime_delivery_checkpoint",
                    &envelope.payload.delivery_id,
                )),
            ))
        })
    }

    pub fn confirm_runtime_request_resolved(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ConfirmRuntimeRequestResolvedCommand>,
    ) -> Result<CommandExecution> {
        self.gateway.execute(database, envelope, |transaction| {
            if !matches!(
                &envelope.actor,
                ActorRef::System { component_id } if component_id.starts_with("runtime-adapter:")
            ) {
                return Ok(rejected(
                    "runtime_request.adapter_required",
                    "Runtime request confirmation requires a Runtime Adapter",
                ));
            }
            let native_request_id_json =
                serde_json::to_string(&envelope.payload.native_request_id)?;
            let row = transaction
                .query_row(
                    r#"
                    SELECT action_execution.id, action_execution.status,
                           action_execution.version, action_execution.native_thread_id,
                           COALESCE(agent_run.camp_id, camp_turn.camp_id),
                           agent_run.status, agent_run.execution_epoch,
                           approval.id, approval.status,
                           runtime_delivery_checkpoint.id,
                           runtime_delivery_checkpoint.status
                    FROM action_execution
                    JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    LEFT JOIN approval ON approval.action_id = action_execution.id
                    LEFT JOIN runtime_delivery_checkpoint
                      ON runtime_delivery_checkpoint.action_id = action_execution.id
                     AND runtime_delivery_checkpoint.delivery_kind = 'authorization_resolution'
                    WHERE action_execution.agent_run_id = ?1
                      AND action_execution.control_mode = 'intercepted'
                      AND action_execution.source_agent_run_execution_epoch = ?2
                      AND action_execution.native_request_id_json = ?3
                    "#,
                    params![
                        envelope.payload.agent_run_id,
                        envelope.payload.execution_epoch,
                        native_request_id_json,
                    ],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, Option<String>>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, String>(5)?,
                            row.get::<_, i64>(6)?,
                            row.get::<_, Option<String>>(7)?,
                            row.get::<_, Option<String>>(8)?,
                            row.get::<_, Option<String>>(9)?,
                            row.get::<_, Option<String>>(10)?,
                        ))
                    },
                )
                .optional()?;
            let Some((
                action_id,
                action_status,
                action_version,
                native_thread_id,
                camp_id,
                run_status,
                run_epoch,
                approval_id,
                approval_status,
                delivery_id,
                delivery_status,
            )) = row
            else {
                return Ok(rejected(
                    "runtime_request.not_found",
                    "Resolved Runtime request is not bound to an intercepted Action",
                ));
            };
            if envelope
                .camp_id
                .as_deref()
                .is_some_and(|scope| scope != camp_id)
                || native_thread_id.as_deref() != Some(envelope.payload.native_thread_id.as_str())
                || run_epoch != envelope.payload.execution_epoch
                || !matches!(run_status.as_str(), "running" | "waiting")
            {
                return Ok(rejected(
                    "runtime_request.resolution_fenced",
                    "Resolved Runtime request is outside the active Run binding",
                ));
            }

            let now = chrono::Utc::now().to_rfc3339();
            let mut resolution = "already_settled";
            match delivery_status.as_deref() {
                Some("delivering") => {
                    transaction.execute(
                        r#"
                        UPDATE runtime_delivery_checkpoint
                        SET status = 'acked', acked_at = ?2,
                            lease_owner = NULL, lease_expires_at = NULL,
                            version = version + 1, updated_at = ?2
                        WHERE id = ?1 AND status = 'delivering'
                        "#,
                        params![delivery_id, now],
                    )?;
                    resolution = "delivery_acknowledged";
                }
                Some("pending") | None => {
                    if let Some(delivery_id) = delivery_id.as_deref() {
                        transaction.execute(
                            r#"
                            UPDATE runtime_delivery_checkpoint
                            SET status = 'safely_closed', safely_closed_at = ?2,
                                lease_owner = NULL, lease_expires_at = NULL,
                                last_error = 'native_request_resolved_before_delivery',
                                version = version + 1, updated_at = ?2
                            WHERE id = ?1 AND status = 'pending'
                            "#,
                            params![delivery_id, now],
                        )?;
                    }
                    if action_status == "prepared" {
                        set_action_not_executed(
                            transaction,
                            &action_id,
                            action_version,
                            "runtime_request_resolved",
                            &now,
                        )?;
                    }
                    if approval_status.as_deref() == Some("pending") {
                        transaction.execute(
                            r#"
                            UPDATE approval
                            SET status = 'cancelled',
                                decision_json = '{"reason":"native_request_resolved"}',
                                resolved_by_type = 'system',
                                resolved_by_id = ?3,
                                resolution_code = 'native_request_resolved',
                                version = version + 1,
                                resolved_at = ?2, updated_at = ?2
                            WHERE id = ?1 AND status = 'pending'
                            "#,
                            params![
                                approval_id,
                                now,
                                match &envelope.actor {
                                    ActorRef::System { component_id } => component_id,
                                    _ => unreachable!("Runtime adapter actor was admitted above"),
                                }
                            ],
                        )?;
                    }
                    resolution = "request_closed_without_delivery";
                }
                Some("failed") => {
                    transaction.execute(
                        r#"
                        UPDATE runtime_delivery_checkpoint
                        SET status = 'safely_closed', safely_closed_at = ?2,
                            lease_owner = NULL, lease_expires_at = NULL,
                            version = version + 1, updated_at = ?2
                        WHERE id = ?1 AND status = 'failed'
                        "#,
                        params![delivery_id, now],
                    )?;
                    resolution = "request_closed_after_delivery_failure";
                }
                Some("acked" | "safely_closed") => {}
                Some(_) => {
                    return Ok(rejected(
                        "runtime_request.delivery_state_invalid",
                        "Runtime request has an unsupported delivery state",
                    ));
                }
            }
            resume_agent_run_if_unblocked(transaction, &envelope.payload.agent_run_id, &now)?;
            append_domain_event(
                transaction,
                "runtime_request.resolved",
                Some(&camp_id),
                Some(("action_execution", &action_id)),
                &envelope.actor,
                Some(envelope.payload.execution_epoch),
                &json!({
                    "agentRunId": envelope.payload.agent_run_id,
                    "actionId": action_id,
                    "deliveryId": delivery_id,
                    "resolution": resolution,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "runtime_request.resolved",
                json!({
                    "agentRunId": envelope.payload.agent_run_id,
                    "actionId": action_id,
                    "deliveryId": delivery_id,
                    "resolution": resolution,
                }),
                Some(entity_ref("action_execution", &action_id)),
            ))
        })
    }

    pub fn reconcile_runtime_loss(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<ReconcileRuntimeLossCommand>,
    ) -> Result<CommandExecution> {
        if let Some(failure) = &envelope.payload.failure {
            failure.validate()?;
        }
        let execution = self.gateway.execute(database, envelope, |transaction| {
            if !matches!(
                &envelope.actor,
                ActorRef::System { component_id }
                    if component_id == "runtime-recovery-coordinator"
            ) {
                return Ok(rejected(
                    "runtime_loss.coordinator_required",
                    "Runtime loss reconciliation requires its coordinator",
                ));
            }
            let run = transaction
                .query_row(
                    r#"
                    SELECT COALESCE(agent_run.camp_id, camp_turn.camp_id), agent_run.status,
                           agent_run.version, agent_run.execution_epoch,
                           agent_run.invocation_kind, agent_run.camp_turn_id
                    FROM agent_run
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE agent_run.id = ?1
                    "#,
                    [&envelope.payload.agent_run_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, Option<String>>(5)?,
                        ))
                    },
                )
                .optional()?;
            let Some((camp_id, run_status, run_version, run_epoch, invocation_kind, camp_turn_id)) =
                run
            else {
                return Ok(rejected("agent_run.not_found", "AgentRun does not exist"));
            };
            if envelope.camp_id.as_deref() != Some(camp_id.as_str())
                || run_version != envelope.payload.expected_version
                || run_epoch != envelope.payload.execution_epoch
                || !matches!(run_status.as_str(), "running" | "waiting")
            {
                return Ok(rejected(
                    "runtime_loss.fenced",
                    "Runtime loss report is stale or outside the active Run",
                ));
            }

            let now = chrono::Utc::now().to_rfc3339();
            if let Some(failure) = &envelope.payload.failure {
                let adapter: Option<String> = transaction.query_row(
                    "SELECT runtime_adapter_kind FROM agent_run WHERE id = ?1",
                    [&envelope.payload.agent_run_id],
                    |row| row.get(0),
                )?;
                if adapter.as_deref() != Some(failure.runtime_kind.as_str()) {
                    anyhow::bail!("Runtime loss failure must match the active Runtime");
                }
            }
            if invocation_kind == "single_chat" {
                let camp_turn_id = camp_turn_id
                    .as_deref()
                    .context("Single Chat AgentRun has no ThreadTurn")?;
                let settlement = settle_abortive_agent_run_in_tx(
                    transaction,
                    &envelope.payload.agent_run_id,
                    "runtime_connection_lost",
                    &envelope.actor,
                    &now,
                )?;
                let camp_turn_status = recompute_camp_turn(
                    transaction,
                    &camp_id,
                    camp_turn_id,
                    &envelope.actor,
                    Some(run_epoch),
                    &now,
                )?;
                if let Some(failure) = &envelope.payload.failure {
                    transaction.execute(
                        "UPDATE agent_run SET public_runtime_failure_json = ?2 WHERE id = ?1",
                        params![
                            envelope.payload.agent_run_id,
                            serde_json::to_string(failure)?
                        ],
                    )?;
                }
                return Ok(CommandHandlerResult::applied(
                    "agent_run.cancelled",
                    json!({
                        "agentRunId": envelope.payload.agent_run_id,
                        "campTurnId": camp_turn_id,
                        "campTurnStatus": camp_turn_status,
                        "status": settlement.terminal_status,
                    }),
                    Some(entity_ref("agent_run", &envelope.payload.agent_run_id)),
                ));
            }
            // This command is entered after the matching Host's exit. An input
            // that may have executed has no remaining owner and cannot be replayed.
            let input_may_have_executed: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM runtime_input_delivery
                 WHERE agent_run_id = ?1
                   AND (status IN ('accepted', 'delivery_unknown')
                     OR (status = 'prepared' AND dispatch_started_at IS NOT NULL)))",
                [&envelope.payload.agent_run_id],
                |row| row.get(0),
            )?;
            if input_may_have_executed {
                return fail_lost_agent_run_in_tx(
                    transaction,
                    &envelope.payload.agent_run_id,
                    &envelope.actor,
                    &envelope.payload.reason,
                    envelope.payload.failure.as_ref(),
                );
            }
            let actions_marked_unknown = transaction.execute(
                r#"
                UPDATE action_execution
                SET status = 'unknown', unknown_disposition = 'active',
                    effect_disposition = 'unknown', resolution_source = 'reconciler',
                    execution_lease_owner = NULL, execution_lease_expires_at = NULL,
                    last_error_code = 'runtime_lost_after_dispatch',
                    next_reconcile_at = ?3,
                    version = version + 1, updated_at = ?3
                WHERE agent_run_id = ?1
                  AND source_agent_run_execution_epoch = ?2
                  AND control_mode = 'intercepted'
                  AND status = 'executing'
                  AND dispatch_may_have_started_at IS NOT NULL
                "#,
                params![
                    envelope.payload.agent_run_id,
                    envelope.payload.execution_epoch,
                    now,
                ],
            )?;
            transaction.execute(
                r#"
                UPDATE action_attempt
                SET outcome = 'unknown', ended_at = COALESCE(ended_at, ?3)
                WHERE outcome IS NULL
                  AND action_id IN (
                      SELECT id FROM action_execution
                      WHERE agent_run_id = ?1
                        AND source_agent_run_execution_epoch = ?2
                        AND status = 'unknown'
                        AND last_error_code = 'runtime_lost_after_dispatch'
                  )
                "#,
                params![
                    envelope.payload.agent_run_id,
                    envelope.payload.execution_epoch,
                    now,
                ],
            )?;
            let actions_closed = transaction.execute(
                r#"
                UPDATE action_execution
                SET status = 'not_executed',
                    not_executed_reason = 'runtime_request_lost',
                    effect_disposition = 'none', ended_at = ?3,
                    execution_lease_owner = NULL, execution_lease_expires_at = NULL,
                    version = version + 1, updated_at = ?3
                WHERE agent_run_id = ?1
                  AND source_agent_run_execution_epoch = ?2
                  AND control_mode = 'intercepted'
                  AND status = 'prepared'
                "#,
                params![
                    envelope.payload.agent_run_id,
                    envelope.payload.execution_epoch,
                    now,
                ],
            )?;
            let approvals_cancelled = transaction.execute(
                r#"
                UPDATE approval
                SET status = 'cancelled',
                    decision_json = '{"reason":"runtime_request_lost"}',
                    resolved_by_type = 'system',
                    resolved_by_id = 'runtime-recovery-coordinator',
                    resolution_code = 'runtime_request_lost',
                    version = version + 1,
                    resolved_at = ?3, updated_at = ?3
                WHERE status = 'pending'
                  AND action_id IN (
                      SELECT id FROM action_execution
                      WHERE agent_run_id = ?1
                        AND source_agent_run_execution_epoch = ?2
                        AND control_mode = 'intercepted'
                  )
                "#,
                params![
                    envelope.payload.agent_run_id,
                    envelope.payload.execution_epoch,
                    now,
                ],
            )?;
            let deliveries_closed = transaction.execute(
                r#"
                UPDATE runtime_delivery_checkpoint
                SET status = 'safely_closed', safely_closed_at = ?3,
                    lease_owner = NULL, lease_expires_at = NULL,
                    last_error = 'runtime_request_lost',
                    version = version + 1, updated_at = ?3
                WHERE agent_run_id = ?1
                  AND target_execution_epoch = ?2
                  AND delivery_kind = 'authorization_resolution'
                  AND status IN ('pending', 'delivering', 'failed')
                "#,
                params![
                    envelope.payload.agent_run_id,
                    envelope.payload.execution_epoch,
                    now,
                ],
            )?;
            let has_unknown: i64 = transaction.query_row(
                r#"
                SELECT EXISTS(
                    SELECT 1 FROM action_execution
                    WHERE agent_run_id = ?1
                      AND status = 'unknown'
                      AND unknown_disposition = 'active'
                )
                "#,
                [&envelope.payload.agent_run_id],
                |row| row.get(0),
            )?;
            let updated = transaction.execute(
                r#"
                UPDATE agent_run
                SET status = 'waiting',
                    wait_reason = CASE
                        WHEN ?4 <> 0 THEN 'unknown_action_outcome'
                        WHEN status = 'running'
                          OR wait_reason IN ('approval', 'action_execution', 'runtime_delivery')
                            THEN 'runtime_recovery'
                        ELSE wait_reason
                    END,
                    runtime_recovery_required = 1,
                    execution_lease_owner = NULL, execution_lease_expires_at = NULL,
                    last_error_code = CASE
                        WHEN ?4 <> 0 THEN 'runtime_lost_with_unknown_action'
                        ELSE 'runtime_connection_lost'
                    END,
                    version = version + 1, updated_at = ?5
                WHERE id = ?1 AND version = ?2 AND execution_epoch = ?3
                  AND status IN ('running', 'waiting')
                "#,
                params![
                    envelope.payload.agent_run_id,
                    envelope.payload.expected_version,
                    envelope.payload.execution_epoch,
                    has_unknown,
                    now,
                ],
            )?;
            if updated != 1 {
                return Ok(rejected(
                    "runtime_loss.race_lost",
                    "AgentRun changed while Runtime loss was reconciled",
                ));
            }
            let wait_reason: String = transaction.query_row(
                "SELECT wait_reason FROM agent_run WHERE id = ?1",
                [&envelope.payload.agent_run_id],
                |row| row.get(0),
            )?;
            append_domain_event(
                transaction,
                "agent_run.runtime_loss_reconciled",
                Some(&camp_id),
                Some(("agent_run", &envelope.payload.agent_run_id)),
                &envelope.actor,
                Some(envelope.payload.execution_epoch),
                &json!({
                    "reason": envelope.payload.reason,
                    "actionsMarkedUnknown": actions_marked_unknown,
                    "actionsClosed": actions_closed,
                    "approvalsCancelled": approvals_cancelled,
                    "deliveriesClosed": deliveries_closed,
                    "hasUnknownAction": has_unknown != 0,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "agent_run.runtime_loss_reconciled",
                json!({
                    "agentRunId": envelope.payload.agent_run_id,
                    "waitReason": wait_reason,
                }),
                Some(entity_ref("agent_run", &envelope.payload.agent_run_id)),
            ))
        })?;
        if !execution.replayed && execution.result.code == "agent_run.failed" {
            pump_target_after_run_terminal(database, &envelope.payload.agent_run_id)?;
        }
        Ok(execution)
    }

    pub fn fail_runtime_delivery(
        &self,
        database: &mut Database,
        envelope: &CommandEnvelope<FailRuntimeDeliveryCommand>,
    ) -> Result<CommandExecution> {
        self.gateway.execute(database, envelope, |transaction| {
            if !matches!(
                &envelope.actor,
                ActorRef::System { component_id } if component_id.starts_with("runtime-adapter:")
            ) {
                return Ok(rejected(
                    "runtime_delivery.adapter_required",
                    "Runtime Delivery failure requires a Runtime Adapter",
                ));
            }
            if envelope.payload.error.trim().is_empty() {
                return Ok(rejected(
                    "runtime_delivery.error_required",
                    "Runtime Delivery failure requires an error",
                ));
            }
            let row = transaction
                .query_row(
                    r#"
                    SELECT COALESCE(agent_run.camp_id, camp_turn.camp_id),
                           runtime_delivery_checkpoint.agent_run_id,
                           agent_run.execution_epoch
                    FROM runtime_delivery_checkpoint
                    JOIN agent_run ON agent_run.id = runtime_delivery_checkpoint.agent_run_id
                    LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
                    WHERE runtime_delivery_checkpoint.id = ?1
                    "#,
                    [&envelope.payload.delivery_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    },
                )
                .optional()?;
            let Some((camp_id, agent_run_id, run_epoch)) = row else {
                return Ok(rejected(
                    "runtime_delivery.not_found",
                    "Runtime Delivery does not exist",
                ));
            };
            if envelope.camp_id.as_deref() != Some(camp_id.as_str())
                || run_epoch != envelope.payload.target_execution_epoch
            {
                return Ok(rejected(
                    "runtime_delivery.failure_fenced",
                    "Runtime Delivery failure is outside the active Run epoch",
                ));
            }
            let now = chrono::Utc::now().to_rfc3339();
            let updated = transaction.execute(
                r#"
                UPDATE runtime_delivery_checkpoint
                SET status = 'failed', last_error = ?2,
                    lease_owner = NULL, lease_expires_at = NULL,
                    version = version + 1, updated_at = ?3
                WHERE id = ?1 AND status = 'delivering'
                  AND payload_digest = ?4 AND target_execution_epoch = ?5
                  AND lease_owner = ?6
                "#,
                params![
                    envelope.payload.delivery_id,
                    envelope.payload.error,
                    now,
                    envelope.payload.payload_digest,
                    envelope.payload.target_execution_epoch,
                    envelope.payload.lease_owner,
                ],
            )?;
            if updated != 1 {
                return Ok(rejected(
                    "runtime_delivery.failure_race_lost",
                    "Runtime Delivery changed before failure was recorded",
                ));
            }
            append_domain_event(
                transaction,
                "runtime_delivery.failed",
                Some(&camp_id),
                Some(("runtime_delivery_checkpoint", &envelope.payload.delivery_id)),
                &envelope.actor,
                None,
                &json!({
                    "agentRunId": agent_run_id,
                    "payloadDigest": envelope.payload.payload_digest,
                    "targetExecutionEpoch": envelope.payload.target_execution_epoch,
                }),
            )?;
            Ok(CommandHandlerResult::applied(
                "runtime_delivery.failed",
                json!({
                    "deliveryId": envelope.payload.delivery_id,
                    "agentRunId": agent_run_id,
                }),
                Some(entity_ref(
                    "runtime_delivery_checkpoint",
                    &envelope.payload.delivery_id,
                )),
            ))
        })
    }

    pub(crate) fn next_runtime_delivery_wake(
        &self,
        database: &Database,
        observed_through: chrono::DateTime<chrono::Utc>,
    ) -> Result<Option<chrono::DateTime<chrono::Utc>>> {
        let at: Option<String> = database.connection().query_row(
            "SELECT MIN(available_at) FROM runtime_delivery_checkpoint
             WHERE status = 'pending' AND delivery_kind = 'authorization_resolution' AND available_at > ?1",
            [observed_through.to_rfc3339()], |row| row.get(0),
        )?;
        at.map(|at| {
            chrono::DateTime::parse_from_rfc3339(&at)
                .map(|at| at.with_timezone(&chrono::Utc))
                .map_err(Into::into)
        })
        .transpose()
    }

    pub fn list_runtime_delivery_candidates(
        &self,
        database: &Database,
        limit: i64,
    ) -> Result<Vec<RuntimeDeliveryCandidate>> {
        self.list_runtime_delivery_candidates_page(database, limit, 0)
    }

    pub(crate) fn list_runtime_delivery_candidates_page(
        &self,
        database: &Database,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<RuntimeDeliveryCandidate>> {
        let mut statement = database.connection().prepare(
            r#"
            SELECT runtime_delivery_checkpoint.id,
                   COALESCE(agent_run.camp_id, camp_turn.camp_id),
                   runtime_delivery_checkpoint.agent_run_id,
                   action_execution.id, action_execution.version,
                   action_execution.status, action_execution.action_kind,
                   agent_run.permission_semantics,
                   runtime_delivery_checkpoint.delivery_kind,
                   runtime_delivery_checkpoint.version,
                   runtime_delivery_checkpoint.target_execution_epoch,
                   action_execution.native_request_method,
                   runtime_delivery_checkpoint.native_request_id,
                   action_execution.native_response_context_json
            FROM runtime_delivery_checkpoint
            JOIN action_execution ON action_execution.id = runtime_delivery_checkpoint.action_id
            JOIN agent_run ON agent_run.id = runtime_delivery_checkpoint.agent_run_id
            LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
            WHERE runtime_delivery_checkpoint.status = 'pending'
              AND runtime_delivery_checkpoint.delivery_kind = 'authorization_resolution'
              AND runtime_delivery_checkpoint.available_at <= ?1
              AND action_execution.control_mode = 'intercepted'
              AND action_execution.source_agent_run_execution_epoch =
                  runtime_delivery_checkpoint.target_execution_epoch
              AND agent_run.execution_epoch = runtime_delivery_checkpoint.target_execution_epoch
              AND agent_run.status IN ('running', 'waiting')
              AND agent_run.cancel_requested_at IS NULL
              AND action_execution.native_request_method IS NOT NULL
              AND runtime_delivery_checkpoint.native_request_id IS NOT NULL
              AND action_execution.native_response_context_json IS NOT NULL
            ORDER BY runtime_delivery_checkpoint.created_at, runtime_delivery_checkpoint.id
            LIMIT ?2 OFFSET ?3
            "#,
        )?;
        let now = chrono::Utc::now().to_rfc3339();
        statement
            .query_map(params![now, limit.clamp(1, 100), offset], |row| {
                let native_request_id_json = row.get::<_, String>(12)?;
                let response_context_json = row.get::<_, String>(13)?;
                Ok(RuntimeDeliveryCandidate {
                    delivery_id: row.get(0)?,
                    camp_id: row.get(1)?,
                    agent_run_id: row.get(2)?,
                    action_id: row.get(3)?,
                    action_version: row.get(4)?,
                    action_status: row.get(5)?,
                    action_kind: row.get(6)?,
                    permission_semantics: PermissionSemantics::parse(&row.get::<_, String>(7)?)
                        .map_err(|error| {
                            rusqlite::Error::FromSqlConversionFailure(
                                7,
                                rusqlite::types::Type::Text,
                                error.into(),
                            )
                        })?,
                    delivery_kind: row.get(8)?,
                    delivery_version: row.get(9)?,
                    target_execution_epoch: row.get(10)?,
                    native_method: row.get(11)?,
                    native_request_id: serde_json::from_str(&native_request_id_json).map_err(
                        |error| {
                            rusqlite::Error::FromSqlConversionFailure(
                                12,
                                rusqlite::types::Type::Text,
                                Box::new(error),
                            )
                        },
                    )?,
                    response_context: serde_json::from_str(&response_context_json).map_err(
                        |error| {
                            rusqlite::Error::FromSqlConversionFailure(
                                13,
                                rusqlite::types::Type::Text,
                                Box::new(error),
                            )
                        },
                    )?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
            .context("failed to scan Runtime Delivery candidates")
    }

    pub fn load_intercepted_action_attempts(
        &self,
        database: &Database,
        agent_run_id: &str,
        execution_epoch: i64,
        native_item_id: &str,
    ) -> Result<Vec<InterceptedActionAttempt>> {
        let mut statement = database.connection().prepare(
            r#"
            SELECT action_execution.id,
                   COALESCE(agent_run.camp_id, camp_turn.camp_id),
                   action_execution.active_attempt_id,
                   action_execution.action_execution_epoch,
                   action_execution.action_kind
            FROM action_execution
            JOIN agent_run ON agent_run.id = action_execution.agent_run_id
            LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
            WHERE action_execution.agent_run_id = ?1
              AND action_execution.source_agent_run_execution_epoch = ?2
              AND agent_run.execution_epoch = ?2
              AND action_execution.native_item_id = ?3
              AND action_execution.control_mode = 'intercepted'
              AND (action_execution.status = 'executing'
                   OR (action_execution.status = 'unknown' AND agent_run.runtime_adapter_kind = 'zcode-app'))
              AND action_execution.active_attempt_id IS NOT NULL
            ORDER BY action_execution.created_at, action_execution.id
            "#,
        )?;
        statement
            .query_map(
                params![agent_run_id, execution_epoch, native_item_id],
                |row| {
                    Ok(InterceptedActionAttempt {
                        action_id: row.get(0)?,
                        camp_id: row.get(1)?,
                        attempt_id: row.get(2)?,
                        action_execution_epoch: row.get(3)?,
                        action_kind: row.get(4)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()
            .context("failed to load intercepted Action Attempts")
    }
}

fn validate_prepare_action(command: &PrepareActionCommand) -> Result<()> {
    if command.action_id.trim().is_empty() || command.requested_for_user_id.trim().is_empty() {
        anyhow::bail!("Action ID and target user are required");
    }
    let observed_input = matches!(
        command.input,
        CanonicalActionInput::RuntimeObservedUnknown { .. }
    );
    if (command.control_mode == ActionControlMode::Observed) != observed_input {
        anyhow::bail!("Observed control mode requires RuntimeObservedUnknown input and vice versa");
    }
    match command.control_mode {
        ActionControlMode::Intercepted => {
            let native_action_id = command
                .native_action_id
                .as_deref()
                .filter(|value| !value.trim().is_empty())
                .context("Intercepted Action requires a Native Action ID")?;
            let binding = command
                .runtime_request
                .as_ref()
                .context("Intercepted Action requires an exact Runtime request binding")?;
            if native_action_id.trim().is_empty()
                || binding.native_method.trim().is_empty()
                || binding.native_item_id.trim().is_empty()
                || binding.native_thread_id.trim().is_empty()
                || binding.native_turn_id.trim().is_empty()
                || binding.native_request_id.is_null()
                || !binding.response_context.is_object()
            {
                anyhow::bail!("Intercepted Runtime request binding is incomplete");
            }
        }
        ActionControlMode::Mediated | ActionControlMode::Observed => {
            if command.runtime_request.is_some() {
                anyhow::bail!("Only intercepted Actions may bind a Runtime server request");
            }
        }
    }
    if let Some(execute_before) = &command.execute_before {
        chrono::DateTime::parse_from_rfc3339(execute_before)
            .context("executeBefore must be RFC3339")?;
    }
    Ok(())
}

fn validate_action_result(command: &RecordActionResultCommand) -> Result<()> {
    validate_action_result_fields(
        command.outcome,
        &command.result_code,
        &command.result_summary,
        &command.effect_disposition,
    )
}

fn validate_action_result_fields(
    outcome: ActionResultOutcome,
    result_code: &str,
    result_summary: &str,
    effect_disposition: &str,
) -> Result<()> {
    if result_code.trim().is_empty() || result_summary.trim().is_empty() {
        anyhow::bail!("Action result code and summary are required");
    }
    let valid = match outcome {
        ActionResultOutcome::Succeeded => {
            matches!(effect_disposition, "none" | "complete" | "partial")
        }
        ActionResultOutcome::Failed => matches!(effect_disposition, "none" | "partial" | "unknown"),
        ActionResultOutcome::Unknown => matches!(effect_disposition, "partial" | "unknown"),
    };
    if !valid {
        anyhow::bail!("Action outcome and effect disposition are inconsistent");
    }
    Ok(())
}

fn agent_action_admission_context(
    transaction: &Transaction<'_>,
    actor: &ActorRef,
    execution_epoch: Option<i64>,
    camp_id: &str,
) -> Result<Option<AgentActionContext>> {
    load_agent_action_context(transaction, actor, execution_epoch, camp_id, true)
}

fn agent_action_observation_context(
    transaction: &Transaction<'_>,
    actor: &ActorRef,
    execution_epoch: Option<i64>,
    camp_id: &str,
) -> Result<Option<AgentActionContext>> {
    load_agent_action_context(transaction, actor, execution_epoch, camp_id, false)
}

fn load_agent_action_context(
    transaction: &Transaction<'_>,
    actor: &ActorRef,
    execution_epoch: Option<i64>,
    camp_id: &str,
    require_effect_admission: bool,
) -> Result<Option<AgentActionContext>> {
    let ActorRef::Agent {
        agent_id,
        source_agent_run_id,
    } = actor
    else {
        return Ok(None);
    };
    let Some(execution_epoch) = execution_epoch else {
        return Ok(None);
    };
    transaction
        .query_row(
            r#"
            SELECT agent_run.effective_config_json, agent_run.workspace_json,
                   agent_run.permission_semantics
            FROM agent_run
            LEFT JOIN camp_turn ON camp_turn.id = agent_run.camp_turn_id
            JOIN conversation ON conversation.id = agent_run.conversation_id
            JOIN camp_member
              ON camp_member.camp_id = COALESCE(agent_run.camp_id, camp_turn.camp_id)
             AND camp_member.agent_id = conversation.agent_id
            JOIN agent_profile ON agent_profile.id = conversation.agent_id
            WHERE agent_run.id = ?1
              AND COALESCE(agent_run.camp_id, camp_turn.camp_id) = ?2
              AND conversation.agent_id = ?3
              AND agent_run.execution_epoch = ?4
              AND agent_run.status IN ('running', 'waiting')
              AND (?5 = 0 OR agent_run.cancel_requested_at IS NULL)
              AND camp_member.status = 'active'
              AND camp_member.leave_requested_at IS NULL
            "#,
            params![
                source_agent_run_id,
                camp_id,
                agent_id,
                execution_epoch,
                i64::from(require_effect_admission),
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
        .map(|(effective_config, workspace, permission_semantics)| {
            Ok(AgentActionContext {
                effective_config: serde_json::from_str(&effective_config)
                    .context("AgentRun effective config is invalid")?,
                workspace: workspace
                    .map(|value| {
                        serde_json::from_str(&value).context("AgentRun workspace is invalid")
                    })
                    .transpose()?,
                permission_semantics: PermissionSemantics::parse(&permission_semantics)?,
            })
        })
        .transpose()
}

fn has_capability(effective_config: &Value, capability: &str) -> bool {
    effective_config["capabilities"]
        .as_array()
        .is_some_and(|values| {
            values
                .iter()
                .any(|value| value.as_str() == Some(capability))
        })
}

fn evaluate_policy(effective_config: &Value, action_kind: &str) -> Result<PolicyEvaluation> {
    let envelope = &effective_config["actionPermissionEnvelope"];
    let rules = envelope["rules"].as_array().cloned().unwrap_or_default();
    let mut matched_rule_ids = Vec::new();
    let mut decisions = BTreeSet::new();
    for rule in rules {
        let matches_kind = rule["actionKind"].as_str() == Some(action_kind)
            || rule["actionKind"].as_str() == Some("*");
        if !matches_kind {
            continue;
        }
        let Some(effect) = rule["effect"].as_str() else {
            anyhow::bail!("Action permission rule is missing an effect");
        };
        if !matches!(effect, "allow" | "ask" | "deny") {
            anyhow::bail!("Action permission rule has an invalid effect");
        }
        decisions.insert(effect.to_string());
        matched_rule_ids.push(rule["id"].as_str().unwrap_or("anonymous-rule").to_string());
    }
    let decision = if decisions.contains("deny") {
        "deny"
    } else if decisions.contains("ask") {
        "ask"
    } else if decisions.contains("allow") {
        "allow"
    } else {
        "deny"
    };
    Ok(PolicyEvaluation {
        decision,
        version: envelope["schemaVersion"]
            .as_i64()
            .map(|value| value.to_string())
            .unwrap_or_else(|| "1".to_string()),
        matched_rule_ids,
    })
}

pub(crate) fn bot_full_permission(
    transaction: &rusqlite::Transaction<'_>,
    agent_id: &str,
) -> Result<bool> {
    bot_full_permission_conn(transaction, agent_id)
}

pub(crate) fn bot_full_permission_conn(
    conn: &rusqlite::Connection,
    agent_id: &str,
) -> Result<bool> {
    let state: Option<String> = conn
        .query_row(
            "SELECT state_json FROM creation_preferences WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(state
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|value| {
            value["botControlModes"][agent_id]
                .as_str()
                .map(str::to_owned)
        })
        .as_deref()
        == Some("full"))
}

/// Is `owner_node_id` this Host's own execution row?
///
/// The local row is the machine this Core process runs on. A Member's workspace
/// always belongs to that Member's own remote Node, so a local owner can only
/// appear on the personal Host.
pub(crate) fn local_execution_host(
    conn: &rusqlite::Connection,
    owner_node_id: &str,
) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM execution_node n
           JOIN mission_execution_host h ON h.id=n.node_id AND h.singleton=1
          WHERE n.node_id=?1 AND n.role='local' AND n.revoked_at IS NULL)",
        [owner_node_id],
        |row| row.get(0),
    )?)
}

/// The database-provable half of the personal-local workspace command admission.
///
/// Proves, from Core-owned state only, that the owner is this Host's own
/// execution row, that the Run's frozen Runtime is the managed or seeded Pi, and
/// that the target is this Mission's ready local worktree whose stored paths are
/// still their own canonical paths. It says nothing about *who* drives this Core:
/// a shared cloud Host must still refuse on its own instance policy, so no caller
/// may read this as proof of host mode.
pub(crate) fn local_workspace_run_ready(
    conn: &rusqlite::Connection,
    authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
    workspace_id: &str,
    owner_node_id: &str,
) -> Result<()> {
    anyhow::ensure!(
        local_execution_host(conn, owner_node_id)?,
        "Workspace owner is not this Host"
    );
    let runtime: Option<(Option<String>, Option<String>, bool)> = conn
        .query_row(
            "SELECT r.runtime_adapter_kind,
                    (SELECT i.installation_class FROM adapter_installation i
                      WHERE i.id=r.runtime_installation_id),
                    EXISTS(SELECT 1 FROM agent_profile p WHERE p.id=c.agent_id AND p.slug=?5)
               FROM agent_run r JOIN conversation c ON c.id=r.conversation_id
              WHERE r.id=?1 AND r.execution_epoch=?2 AND c.agent_id=?3 AND c.camp_id=?4
                AND r.status IN ('running','waiting') AND r.cancel_requested_at IS NULL",
            params![
                authenticated.agent_run_id,
                authenticated.execution_epoch,
                authenticated.agent_id,
                authenticated.camp_id,
                crate::agent_profile::LOOM_BUILTIN_PI_PRIMARY_SLUG
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((adapter_kind, installation_class, seeded)) = runtime else {
        anyhow::bail!("Workspace Run is not current");
    };
    anyhow::ensure!(
        adapter_kind.as_deref() == Some("pi"),
        "Only the Pi Runtime may run a local workspace command"
    );
    anyhow::ensure!(
        seeded || installation_class.as_deref() == Some("managed_default"),
        "Only the managed or seeded Pi Runtime may run a local workspace command"
    );
    let workspace: Option<(String, String)> = conn
        .query_row(
            "SELECT w.worktree_path,w.working_directory
               FROM mission_workspace w
               JOIN mission m ON m.id=w.mission_id
               JOIN agent_run r ON r.id=?1
               JOIN conversation c ON c.id=r.conversation_id
              WHERE w.id=?2 AND w.state='ready' AND length(w.preparation_token)>0
                AND w.execution_host_id=?3 AND w.camp_id=c.camp_id AND m.camp_id=c.camp_id
                AND r.execution_epoch=?4 AND c.agent_id=?5 AND c.camp_id=?6
                AND r.status IN ('running','waiting') AND r.cancel_requested_at IS NULL",
            params![
                authenticated.agent_run_id,
                workspace_id,
                owner_node_id,
                authenticated.execution_epoch,
                authenticated.agent_id,
                authenticated.camp_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (worktree, working_directory) =
        workspace.context("Workspace is not this Host's ready workspace")?;
    let root = std::fs::canonicalize(&worktree).context("Local workspace root is unavailable")?;
    anyhow::ensure!(
        root == std::path::Path::new(&worktree),
        "Local workspace root was replaced"
    );
    let working = std::fs::canonicalize(&working_directory)
        .context("Local workspace directory is unavailable")?;
    anyhow::ensure!(
        working == std::path::Path::new(&working_directory) && working.starts_with(&root),
        "Local workspace directory was replaced or left its root"
    );
    Ok(())
}

/// This Run's own Mission local prepared workspaces, bounded to two so an
/// ambiguous Host can be told apart from a single Core-bound answer.
pub(crate) fn local_mission_workspace_candidates(
    conn: &rusqlite::Connection,
    authenticated: &crate::team_tool::AuthenticatedTeamToolRun,
) -> Result<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT w.id FROM mission_workspace w
           JOIN mission m ON m.id=w.mission_id
           JOIN agent_run r ON r.id=?1
           JOIN conversation c ON c.id=r.conversation_id
           JOIN camp_member cm ON cm.camp_id=c.camp_id AND cm.agent_id=c.agent_id
           JOIN execution_node n ON n.node_id=w.execution_host_id
          WHERE r.execution_epoch=?2 AND r.status IN ('running','waiting')
            AND r.cancel_requested_at IS NULL
            AND c.agent_id=?3 AND c.camp_id=?4
            AND cm.status='active' AND cm.leave_requested_at IS NULL
            AND w.state='ready' AND length(w.preparation_token)>0
            AND w.camp_id=c.camp_id AND m.camp_id=c.camp_id
            AND w.execution_host_id=(SELECT id FROM mission_execution_host WHERE singleton=1)
            AND n.role='local' AND n.revoked_at IS NULL
          ORDER BY w.created_at,w.id LIMIT 2",
    )?;
    let ids = statement
        .query_map(
            params![
                authenticated.agent_run_id,
                authenticated.execution_epoch,
                authenticated.agent_id,
                authenticated.camp_id
            ],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(ids)
}

/// Reuse only the original user-approved cwd grant, never another automatic approval.
pub(crate) fn workspace_scoped_grant(
    conn: &rusqlite::Connection,
    member: &str,
    user: &str,
    request: &loom_protocol::workspace_rpc::WorkspaceRequest,
    node: &str,
    revision: u64,
) -> Result<Option<(String, chrono::DateTime<chrono::FixedOffset>)>> {
    workspace_scoped_grant_source(conn, member, user, request, node, revision, None)
}

pub(crate) fn workspace_scoped_grant_source(
    conn: &rusqlite::Connection,
    member: &str,
    user: &str,
    request: &loom_protocol::workspace_rpc::WorkspaceRequest,
    node: &str,
    revision: u64,
    source: Option<&str>,
) -> Result<Option<(String, chrono::DateTime<chrono::FixedOffset>)>> {
    let loom_protocol::workspace_rpc::WorkspaceOperation::Run { cwd, .. } = &request.operation
    else {
        return Ok(None);
    };
    let mut statement = conn.prepare(
        "SELECT p.id,p.decision_json,a.canonical_input_json
        FROM approval p JOIN action_execution a ON a.id=p.action_id
        JOIN agent_run r ON r.id=a.agent_run_id JOIN conversation c ON c.id=r.conversation_id
        WHERE a.action_kind='workspace_run' AND c.agent_id=?1 AND p.status='approved'
          AND p.resolved_by_type='user' AND p.resolved_by_id=?2 AND p.requested_for_user_id=?2
          AND (?3 IS NULL OR p.id=?3)
        ORDER BY p.resolved_at DESC",
    )?;
    let rows = statement.query_map(params![member, user, source], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (id, decision, canonical) = row?;
        let decision: Value = serde_json::from_str(&decision)?;
        if decision["optionId"] != "workspace.allow_cwd_15m" {
            continue;
        }
        let Some(expiry) = decision["workspaceGrantExpiresAt"]
            .as_str()
            .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        else {
            continue;
        };
        if expiry <= chrono::Utc::now() {
            continue;
        }
        let CanonicalActionInput::WorkspaceRun {
            request: source,
            owner_node_id,
            policy_revision,
        } = serde_json::from_str(&canonical)?
        else {
            continue;
        };
        let loom_protocol::workspace_rpc::WorkspaceOperation::Run { cwd: prefix, .. } =
            source.operation
        else {
            continue;
        };
        if source.workspace_id == request.workspace_id
            && owner_node_id == node
            && policy_revision == revision
            && (prefix.is_empty()
                || cwd == &prefix
                || cwd
                    .strip_prefix(prefix.as_str())
                    .is_some_and(|suffix| suffix.starts_with('/')))
        {
            return Ok(Some((id, expiry)));
        }
    }
    Ok(None)
}

fn owner_permission_key(input: &CanonicalActionInput) -> Option<&'static str> {
    match input {
        CanonicalActionInput::ShellCommand { argv, .. } => {
            let command = argv.join(" ").to_lowercase();
            if [
                "pnpm install",
                "pnpm add",
                "npm install",
                "npm i ",
                "yarn add",
                "cargo add",
                "pip install",
                "apt install",
                "brew install",
            ]
            .iter()
            .any(|needle| command.contains(needle))
            {
                Some("install_dependency")
            } else {
                None
            }
        }
        CanonicalActionInput::FileWrite { .. } | CanonicalActionInput::FileDelete { .. } => {
            Some("write_outside_repo")
        }
        CanonicalActionInput::GitMutation { operation, .. } => {
            if operation == "push" {
                Some("git_push")
            } else {
                Some("write_outside_repo")
            }
        }
        CanonicalActionInput::NetworkWrite { .. } | CanonicalActionInput::NetworkAccess { .. } => {
            Some("network")
        }
        CanonicalActionInput::RuntimePermissionGrant { permissions, .. } => {
            if permissions["network"]["enabled"].as_bool() == Some(true) {
                Some("network")
            } else {
                Some("write_outside_repo")
            }
        }
        _ => None,
    }
}

fn owner_permission_decision(
    transaction: &rusqlite::Transaction<'_>,
    input: &CanonicalActionInput,
    _agent_id: &str,
) -> Result<Option<&'static str>> {
    let state: Option<String> = transaction
        .query_row(
            "SELECT state_json FROM creation_preferences WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let parsed = state
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let Some(key) = owner_permission_key(input) else {
        return Ok(None);
    };
    let stored =
        parsed.and_then(|value| value["ownerPermissions"][key].as_str().map(str::to_owned));
    let decision = match stored.as_deref() {
        Some(value) if crate::creation_preferences::valid_owner_permission(key, value) => {
            match value {
                "allow" => "allow",
                "deny" => "deny",
                _ => "ask",
            }
        }
        _ => match key {
            "write_outside_repo" => "ask",
            "git_push" => "deny",
            _ => "allow",
        },
    };
    Ok(Some(decision))
}

fn validate_workspace_scope(
    input: &CanonicalActionInput,
    workspace: Option<&Value>,
) -> std::result::Result<(), String> {
    let target = match input {
        CanonicalActionInput::ShellCommand { cwd, .. } => Some(cwd.as_str()),
        CanonicalActionInput::FileWrite { path, .. }
        | CanonicalActionInput::FileDelete { path } => Some(path.as_str()),
        CanonicalActionInput::RuntimePermissionGrant { cwd, .. } => Some(cwd.as_str()),
        _ => None,
    };
    let Some(target) = target else {
        return Ok(());
    };
    let Some(workspace) = workspace else {
        return Err("Filesystem action requires a frozen AgentRun workspace".to_string());
    };
    let Some(root) = workspace["executionRoot"].as_str() else {
        return Err("AgentRun workspace has no executionRoot".to_string());
    };
    if !path_is_within_workspace(Path::new(target), Path::new(root))? {
        return Err("Filesystem action target is outside the frozen executionRoot".to_string());
    }
    if matches!(
        input,
        CanonicalActionInput::FileWrite { .. } | CanonicalActionInput::FileDelete { .. }
    ) && workspace["access"].as_str() != Some("write")
    {
        return Err("Read-only AgentRun workspace cannot mutate files".to_string());
    }
    if let CanonicalActionInput::RuntimePermissionGrant { permissions, .. } = input {
        validate_runtime_permission_scope(permissions, workspace, Path::new(root))?;
    }
    Ok(())
}

fn validate_runtime_permission_scope(
    permissions: &Value,
    workspace: &Value,
    root: &Path,
) -> std::result::Result<(), String> {
    let permissions = permissions
        .as_object()
        .ok_or_else(|| "Runtime permission profile must be an object".to_string())?;
    if permissions
        .keys()
        .any(|key| !matches!(key.as_str(), "fileSystem" | "network"))
    {
        return Err("Runtime permission profile contains an unsupported field".to_string());
    }
    if let Some(network) = permissions.get("network").filter(|value| !value.is_null()) {
        let network = network
            .as_object()
            .ok_or_else(|| "Runtime network permission must be an object".to_string())?;
        if network.keys().any(|key| key != "enabled")
            || network
                .get("enabled")
                .is_some_and(|enabled| !enabled.is_null() && !enabled.is_boolean())
        {
            return Err("Runtime network permission is not supported safely".to_string());
        }
    }
    let Some(file_system) = permissions
        .get("fileSystem")
        .filter(|value| !value.is_null())
    else {
        return Ok(());
    };
    let file_system = file_system
        .as_object()
        .ok_or_else(|| "Runtime filesystem permission must be an object".to_string())?;
    if file_system.keys().any(|key| {
        !matches!(
            key.as_str(),
            "entries" | "read" | "write" | "globScanMaxDepth"
        )
    }) {
        return Err("Runtime filesystem permission contains an unsupported field".to_string());
    }
    if file_system
        .get("globScanMaxDepth")
        .is_some_and(|depth| !depth.is_null() && depth.as_u64().is_none_or(|depth| depth == 0))
    {
        return Err("Runtime filesystem globScanMaxDepth is invalid".to_string());
    }
    for (field, requires_write) in [("read", false), ("write", true)] {
        let Some(paths) = file_system.get(field).filter(|value| !value.is_null()) else {
            continue;
        };
        let paths = paths
            .as_array()
            .ok_or_else(|| format!("Runtime filesystem {field} permission must be an array"))?;
        for path in paths {
            let path = path
                .as_str()
                .ok_or_else(|| "Runtime filesystem permission path must be a string".to_string())?;
            validate_permission_path(path, requires_write, workspace, root)?;
        }
    }
    if let Some(entries) = file_system.get("entries").filter(|value| !value.is_null()) {
        let entries = entries
            .as_array()
            .ok_or_else(|| "Runtime filesystem entries must be an array".to_string())?;
        for entry in entries {
            let entry = entry
                .as_object()
                .ok_or_else(|| "Runtime filesystem entry must be an object".to_string())?;
            let access = entry
                .get("access")
                .and_then(Value::as_str)
                .ok_or_else(|| "Runtime filesystem entry has no access mode".to_string())?;
            if access == "deny" {
                continue;
            }
            if !matches!(access, "read" | "write") {
                return Err("Runtime filesystem entry has an unsupported access mode".to_string());
            }
            let path = entry
                .get("path")
                .and_then(Value::as_object)
                .ok_or_else(|| "Runtime filesystem entry has no path".to_string())?;
            if path.get("type").and_then(Value::as_str) != Some("path") {
                return Err(
                    "Glob and special Runtime filesystem grants are not supported in v0.02"
                        .to_string(),
                );
            }
            let path = path
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| "Runtime filesystem entry path is invalid".to_string())?;
            validate_permission_path(path, access == "write", workspace, root)?;
        }
    }
    Ok(())
}

fn validate_permission_path(
    path: &str,
    requires_write: bool,
    workspace: &Value,
    root: &Path,
) -> std::result::Result<(), String> {
    let path = Path::new(path);
    if !path.is_absolute() || !path_is_within_workspace(path, root)? {
        return Err("Runtime permission path is outside the frozen executionRoot".to_string());
    }
    if requires_write && workspace["access"].as_str() != Some("write") {
        return Err("Read-only AgentRun cannot receive additional write access".to_string());
    }
    Ok(())
}

fn path_is_within_workspace(target: &Path, root: &Path) -> std::result::Result<bool, String> {
    use std::path::Component;

    if !target.is_absolute() || !root.is_absolute() {
        return Ok(false);
    }
    if target
        .components()
        .chain(root.components())
        .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return Ok(false);
    }
    let canonical_root = std::fs::canonicalize(root)
        .map_err(|error| format!("frozen executionRoot cannot be resolved: {error}"))?;
    let mut existing_ancestor = target;
    while !existing_ancestor.exists() {
        existing_ancestor = existing_ancestor
            .parent()
            .ok_or_else(|| "filesystem Action target has no existing ancestor".to_string())?;
    }
    let canonical_ancestor = std::fs::canonicalize(existing_ancestor)
        .map_err(|error| format!("filesystem Action target cannot be resolved: {error}"))?;
    Ok(canonical_ancestor.starts_with(canonical_root))
}

fn set_action_not_executed(
    transaction: &Transaction<'_>,
    action_id: &str,
    expected_version: i64,
    reason: &str,
    now: &str,
) -> Result<()> {
    let updated = transaction.execute(
        r#"
        UPDATE action_execution
        SET status = 'not_executed', not_executed_reason = ?2,
            effect_disposition = 'none', ended_at = ?3,
            version = version + 1, updated_at = ?3
        WHERE id = ?1 AND status = 'prepared' AND version = ?4
        "#,
        params![action_id, reason, now, expected_version],
    )?;
    if updated != 1 {
        anyhow::bail!("Action changed while resolving Approval");
    }
    Ok(())
}

fn mark_agent_run_waiting(
    transaction: &Transaction<'_>,
    agent_run_id: &str,
    reason: &str,
    now: &str,
) -> Result<()> {
    transaction.execute(
        r#"
        UPDATE agent_run
        SET status = 'waiting', wait_reason = ?2,
            version = version + 1, updated_at = ?3
        WHERE id = ?1 AND status IN ('running', 'waiting')
        "#,
        params![agent_run_id, reason, now],
    )?;
    Ok(())
}

fn resume_agent_run_if_unblocked(
    transaction: &Transaction<'_>,
    agent_run_id: &str,
    now: &str,
) -> Result<()> {
    let other_blockers: i64 = transaction.query_row(
        r#"
        SELECT
            (SELECT COUNT(*) FROM approval
             JOIN action_execution ON action_execution.id = approval.action_id
             WHERE action_execution.agent_run_id = ?1 AND approval.status = 'pending')
          + (SELECT COUNT(*) FROM action_execution
             WHERE agent_run_id = ?1 AND (status IN ('prepared','executing')
                 OR (status = 'unknown' AND unknown_disposition = 'active')))
          + (SELECT COUNT(*) FROM runtime_delivery_checkpoint
             WHERE agent_run_id = ?1 AND status IN ('pending', 'delivering', 'failed'))
        "#,
        [agent_run_id],
        |row| row.get(0),
    )?;
    if other_blockers == 0 {
        transaction.execute(
            r#"
            UPDATE agent_run
            SET status = CASE
                    WHEN runtime_recovery_required = 1 THEN 'waiting'
                    ELSE 'running'
                END,
                wait_reason = CASE
                    WHEN runtime_recovery_required = 1 THEN 'runtime_recovery'
                    ELSE NULL
                END,
                version = version + 1, updated_at = ?2
            WHERE id = ?1 AND status = 'waiting'
              AND wait_reason IN ('approval', 'action_execution', 'runtime_delivery', 'unknown_action_outcome')
            "#,
            params![agent_run_id, now],
        )?;
    }
    Ok(())
}

fn create_runtime_delivery(
    transaction: &Transaction<'_>,
    agent_run_id: &str,
    action_id: &str,
    delivery_kind: &str,
    target_execution_epoch: i64,
    payload: &Value,
) -> Result<String> {
    let payload_digest = canonical_json_digest(payload)?;
    let delivery_id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    transaction.execute(
        r#"
        INSERT OR IGNORE INTO runtime_delivery_checkpoint(
            id, agent_run_id, action_id, delivery_kind,
            payload_digest, payload_json, target_execution_epoch,
            native_request_id, status, attempt_count, available_at,
            lease_owner, lease_expires_at, acked_at, safely_closed_at,
            last_error, version, created_at, updated_at
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7,
            (SELECT native_request_id_json FROM action_execution WHERE id = ?3),
            'pending', 0, ?8,
            NULL, NULL, NULL, NULL, NULL, 1, ?8, ?8
        )
        "#,
        params![
            delivery_id,
            agent_run_id,
            action_id,
            delivery_kind,
            payload_digest,
            serde_json::to_string(payload)?,
            target_execution_epoch,
            now,
        ],
    )?;
    let persisted_id = transaction.query_row(
        r#"
        SELECT id FROM runtime_delivery_checkpoint
        WHERE action_id = ?1 AND delivery_kind = ?2 AND payload_digest = ?3
        "#,
        params![action_id, delivery_kind, payload_digest],
        |row| row.get(0),
    )?;
    Ok(persisted_id)
}

fn append_domain_event(
    transaction: &Transaction<'_>,
    event_type: &str,
    camp_id: Option<&str>,
    entity: Option<(&str, &str)>,
    actor: &ActorRef,
    execution_epoch: Option<i64>,
    payload: &Value,
) -> Result<()> {
    let (actor_type, actor_id, source_agent_run_id) = match actor {
        ActorRef::User { user_id } => ("user", user_id.as_str(), None),
        ActorRef::Agent {
            agent_id,
            source_agent_run_id,
        } => (
            "agent",
            agent_id.as_str(),
            Some(source_agent_run_id.as_str()),
        ),
        ActorRef::System { component_id } => ("system", component_id.as_str(), None),
    };
    transaction.execute(
        r#"
        INSERT INTO event_log(
            event_id, task_id, turn_id, sequence, event_type, native_method,
            payload_json, camp_id, entity_type, entity_id,
            actor_type, actor_id, source_agent_run_id, execution_epoch, created_at
        ) VALUES (?1, NULL, NULL, NULL, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        "#,
        params![
            Uuid::new_v4().to_string(),
            event_type,
            serde_json::to_string(payload)?,
            camp_id,
            entity.map(|value| value.0),
            entity.map(|value| value.1),
            actor_type,
            actor_id,
            source_agent_run_id,
            execution_epoch,
            chrono::Utc::now().to_rfc3339(),
        ],
    )?;
    Ok(())
}

fn rejected(code: &str, message: &str) -> CommandHandlerResult {
    CommandHandlerResult::rejected(code, json!({ "message": message }))
}

fn entity_ref(entity_type: &str, entity_id: &str) -> EntityReference {
    EntityReference {
        entity_type: entity_type.to_string(),
        entity_id: entity_id.to_string(),
    }
}

fn require_absolute_path(value: &str, label: &str) -> Result<()> {
    if value.trim().is_empty() || !Path::new(value).is_absolute() {
        anyhow::bail!("{label} must be an absolute path");
    }
    Ok(())
}

fn is_full_git_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "slow-tests")]
    use crate::read_model::ReadModelService;
    use crate::{
        collaboration::{
            AddThreadMemberCommand, CollaborationService, CreateThreadCommand, ExecutionRequest,
            TestThreadMessageAddress, TestThreadMessageCommand,
        },
        command::CommandResultStatus,
    };

    fn workspace_action() -> CanonicalActionInput {
        CanonicalActionInput::WorkspaceRun {
            request: loom_protocol::workspace_rpc::WorkspaceRequest {
                version: loom_protocol::workspace_rpc::RPC_VERSION,
                request_id: "wrpc_fixture".into(),
                workspace_id: "workspace-b".into(),
                timeout_ms: 30_000,
                operation: loom_protocol::workspace_rpc::WorkspaceOperation::Run {
                    tool_id: "shell.command".into(),
                    args: vec!["printf hello".into()],
                    cwd: "src".into(),
                },
            },
            owner_node_id: "node-b".into(),
            policy_revision: 1,
        }
    }

    #[test]
    fn workspace_action_preserves_full_identity_and_rejects_invalid_commands() {
        let action = workspace_action();
        action.validate().unwrap();
        assert_eq!(action.action_kind(), "workspace_run");
        assert!(action.summary().contains("printf hello on node-b"));
        let value = serde_json::to_value(&action).unwrap();
        assert_eq!(value["kind"], "workspace_run");
        let decoded: CanonicalActionInput = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(decoded, action);
        let digest = canonical_json_digest(&value).unwrap();
        for (field, replacement) in [
            ("owner_node_id", json!("node-c")),
            ("policy_revision", json!(2)),
        ] {
            let mut changed = value.clone();
            changed[field] = replacement;
            assert_ne!(canonical_json_digest(&changed).unwrap(), digest);
        }
        for (field, replacement) in [
            ("workspaceId", json!("workspace-c")),
            ("requestId", json!("wrpc_other")),
            ("timeoutMs", json!(1)),
        ] {
            let mut changed = value.clone();
            changed["request"][field] = replacement;
            assert_ne!(canonical_json_digest(&changed).unwrap(), digest);
        }
        for (field, replacement) in [("args", json!(["echo changed"])), ("cwd", json!("other"))] {
            let mut changed = value.clone();
            changed["request"]["operation"][field] = replacement;
            assert_ne!(canonical_json_digest(&changed).unwrap(), digest);
        }
        for (owner, revision) in [("", 1), ("bad/node", 1), ("node-b", 0)] {
            let mut invalid = action.clone();
            if let CanonicalActionInput::WorkspaceRun {
                owner_node_id,
                policy_revision,
                ..
            } = &mut invalid
            {
                *owner_node_id = owner.into();
                *policy_revision = revision;
            }
            assert!(invalid.validate().is_err());
        }
        for args in [
            vec![],
            vec![" ".to_string()],
            vec!["echo".into(), "extra".into()],
            vec!["bad\0command".into()],
        ] {
            let mut invalid = action.clone();
            if let CanonicalActionInput::WorkspaceRun { request, .. } = &mut invalid {
                if let loom_protocol::workspace_rpc::WorkspaceOperation::Run {
                    args: actual, ..
                } = &mut request.operation
                {
                    *actual = args;
                }
            }
            assert!(invalid.validate().is_err());
        }
        let mut git = action.clone();
        if let CanonicalActionInput::WorkspaceRun { request, .. } = &mut git {
            request.operation = loom_protocol::workspace_rpc::WorkspaceOperation::Run {
                tool_id: "git.status".into(),
                args: vec![],
                cwd: String::new(),
            };
        }
        git.validate().unwrap();
        if let CanonicalActionInput::WorkspaceRun { request, .. } = &mut git {
            request.operation = loom_protocol::workspace_rpc::WorkspaceOperation::List {
                path: String::new(),
                limit: 1,
            };
        }
        assert!(git.validate().is_err());
        let legacy = CanonicalActionInput::ShellCommand {
            argv: vec!["echo".into()],
            cwd: "/workspace".into(),
            environment_refs: vec![],
            command_transport: None,
        };
        assert_eq!(
            serde_json::to_value(legacy).unwrap(),
            json!({
                "kind":"shell_command", "argv":["echo"], "cwd":"/workspace", "environment_refs":[]
            })
        );
    }

    struct Fixture {
        database: Database,
        directory: std::path::PathBuf,
        camp_id: String,
        agent_run_id: String,
        workspace: String,
    }

    fn user_envelope<P>(command_id: &str, camp_id: Option<&str>, payload: P) -> CommandEnvelope<P> {
        CommandEnvelope {
            command_id: command_id.to_string(),
            actor: ActorRef::User {
                user_id: "local_user".to_string(),
            },
            camp_id: camp_id.map(str::to_string),
            expected_versions: Vec::new(),
            execution_epoch: None,
            payload,
        }
    }

    fn system_envelope<P>(
        command_id: &str,
        camp_id: &str,
        component: &str,
        payload: P,
    ) -> CommandEnvelope<P> {
        CommandEnvelope {
            command_id: command_id.to_string(),
            actor: ActorRef::System {
                component_id: component.to_string(),
            },
            camp_id: Some(camp_id.to_string()),
            expected_versions: Vec::new(),
            execution_epoch: None,
            payload,
        }
    }

    fn fixture(policy_effect: &str) -> Fixture {
        let (mut database, directory) = crate::test_support::seeded_runtime_database();
        let workspace = directory.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let collaboration = CollaborationService::default();
        let created = collaboration
            .create_camp(
                &mut database,
                &user_envelope(
                    "create-camp",
                    None,
                    CreateThreadCommand::for_test_with_members(
                        workspace.to_string_lossy().to_string(),
                        &["agent_2"],
                        "agent_2",
                    ),
                ),
            )
            .unwrap();
        let camp_id = created.result.payload["threadId"]
            .as_str()
            .unwrap()
            .to_string();
        collaboration
            .add_camp_member(
                &mut database,
                &user_envelope(
                    "add-beta",
                    Some(&camp_id),
                    AddThreadMemberCommand {
                        camp_id: camp_id.clone(),
                        agent_id: "agent_2".to_string(),
                        expected_membership_generation: 1,
                        capability_overrides: json!({}),
                        source: None,
                    },
                ),
            )
            .unwrap();
        let turn = collaboration
            .send_test_camp_message(
                &mut database,
                &user_envelope(
                    "start-run",
                    Some(&camp_id),
                    TestThreadMessageCommand {
                        camp_id: camp_id.clone(),
                        draft_revision: None,
                        body: "执行一个受限动作".to_string(),
                        prepared_attachment_ids: Vec::new(),
                        address: TestThreadMessageAddress::Default,
                        reply_to_camp_message_id: None,
                        execution: Some(ExecutionRequest {
                            task_id: None,
                            purpose: "测试动作安全".to_string(),
                            completion_role: "required".to_string(),
                            budget: None,
                        }),
                    },
                ),
            )
            .unwrap();
        let agent_run_id = turn.result.payload["agentRunIds"][0]
            .as_str()
            .unwrap()
            .to_string();
        let config_json: String = database
            .connection()
            .query_row(
                "SELECT effective_config_json FROM agent_run WHERE id = ?1",
                [&agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        let mut config: Value = serde_json::from_str(&config_json).unwrap();
        config["actionPermissionEnvelope"] = json!({
            "schemaVersion": 1,
            "rules": [{
                "id": "shell-policy",
                "actionKind": "shell_command",
                "effect": policy_effect,
            }],
        });
        database
            .connection()
            .execute(
                r#"
                UPDATE agent_run
                SET effective_config_json = ?2,
                    workspace_json = ?3,
                    status = 'running', execution_epoch = 1,
                    started_at = ?4, updated_at = ?4
                WHERE id = ?1
                "#,
                params![
                    agent_run_id,
                    serde_json::to_string(&config).unwrap(),
                    serde_json::to_string(&json!({
                        "executionRoot": workspace.to_string_lossy(),
                        "access": "write",
                        "isolation": "shared",
                    }))
                    .unwrap(),
                    chrono::Utc::now().to_rfc3339(),
                ],
            )
            .unwrap();
        Fixture {
            database,
            directory,
            camp_id,
            agent_run_id,
            workspace: workspace.to_string_lossy().to_string(),
        }
    }

    fn require_install_dependency_approval(fixture: &mut Fixture) {
        crate::creation_preferences::execute(
            &fixture.directory,
            &mut fixture.database,
            "preferences.ownerPermissions.set",
            json!({"key": "install_dependency", "value": "ask"}),
        )
        .unwrap();
    }

    fn prepare_envelope(
        fixture: &Fixture,
        action_id: &str,
    ) -> CommandEnvelope<PrepareActionCommand> {
        CommandEnvelope {
            command_id: format!("prepare-{action_id}"),
            actor: ActorRef::Agent {
                agent_id: "agent_2".to_string(),
                source_agent_run_id: fixture.agent_run_id.clone(),
            },
            camp_id: Some(fixture.camp_id.clone()),
            expected_versions: Vec::new(),
            execution_epoch: Some(1),
            payload: PrepareActionCommand {
                action_id: action_id.to_string(),
                input: CanonicalActionInput::ShellCommand {
                    argv: vec!["npm".to_string(), "install".to_string()],
                    cwd: fixture.workspace.clone(),
                    environment_refs: Vec::new(),
                    command_transport: None,
                },
                control_mode: ActionControlMode::Mediated,
                native_action_id: Some(format!("native-{action_id}")),
                runtime_request: None,
                reason: None,
                execute_before: None,
                requested_for_user_id: "local_user".to_string(),
            },
        }
    }

    fn prepare_inert(fixture: &mut Fixture, id: &str, text: &str) -> String {
        let mut envelope = prepare_envelope(fixture, id);
        if let CanonicalActionInput::ShellCommand { argv, .. } = &mut envelope.payload.input {
            *argv = vec!["echo".into(), text.into()];
        }
        let result = ActionSafetyService::default()
            .prepare_action(&mut fixture.database, &envelope)
            .unwrap();
        result.result.payload["approvalId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn only_owner_of_live_approval_can_grant_and_wildcard_rechecks_deny_at_resolution() {
        let mut f = fixture("ask");
        let first = prepare_inert(&mut f, "muse-seed", "one");
        let pending = prepare_inert(&mut f, "muse-queued", "two");
        let owner = ActorRef::User {
            user_id: crate::current_user::CURRENT_USER_ID.into(),
        };
        let other = ActorRef::User {
            user_id: "not-assignee".into(),
        };
        assert!(
            add_muse_grant(
                &mut f.database,
                &other,
                &f.camp_id,
                &first,
                1,
                "session",
                true
            )
            .is_err()
        );
        assert!(
            add_muse_grant(
                &mut f.database,
                &owner,
                "another-thread",
                &first,
                1,
                "session",
                true
            )
            .is_err()
        );
        assert!(
            add_muse_grant(
                &mut f.database,
                &owner,
                &f.camp_id,
                &first,
                2,
                "session",
                true
            )
            .is_err()
        );
        let g = add_muse_grant(
            &mut f.database,
            &owner,
            &f.camp_id,
            &first,
            1,
            "session",
            true,
        )
        .unwrap();
        assert_eq!(g.target, None);
        let repeated = prepare_inert(&mut f, "muse-auto", "different");
        let reason: String = f
            .database
            .connection()
            .query_row(
                "SELECT resolution_code FROM approval WHERE id=?1 AND status='approved'",
                [&repeated],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(reason, "muse_grant:session");

        f.database.connection().execute("UPDATE agent_run SET effective_config_json=
            json_set(effective_config_json,'$.actionPermissionEnvelope.rules[0].effect','deny') WHERE id=?1",
            [&f.agent_run_id]).unwrap();
        let command = user_envelope(
            "muse-batch",
            Some(&f.camp_id),
            ResolveActionApprovalCommand {
                approval_id: pending,
                option_id: "core.allow_once".into(),
                expected_version: 1,
                reason: None,
            },
        );
        let result = ActionSafetyService::default()
            .resolve_granted_batch_item(&mut f.database, &command, &g.id)
            .unwrap();
        assert_eq!(result.result.code, "approval.grant_not_applicable");
        let denied = prepare_envelope(&f, "muse-denied");
        let result = ActionSafetyService::default()
            .prepare_action(&mut f.database, &denied)
            .unwrap();
        assert_eq!(result.result.payload["policyDecision"], "deny");
        assert!(revoke_muse_grant(&mut f.database, &owner, &f.camp_id, &g.id).unwrap());
    }

    #[test]
    fn exact_card_cannot_silently_become_a_kind_grant() {
        let mut f = fixture("ask");
        let original = prepare_inert(&mut f, "exact-first", "alpha");
        let owner = ActorRef::User {
            user_id: crate::current_user::CURRENT_USER_ID.into(),
        };
        let g = add_muse_grant(
            &mut f.database,
            &owner,
            &f.camp_id,
            &original,
            1,
            "session",
            false,
        )
        .unwrap();
        assert!(g.target.is_some());
        let other = prepare_inert(&mut f, "exact-other", "beta");
        let same = prepare_inert(&mut f, "exact-same", "alpha");
        let status = |id: &str| -> String {
            f.database
                .connection()
                .query_row("SELECT status FROM approval WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .unwrap()
        };
        assert_eq!(status(&other), "pending");
        assert_eq!(status(&same), "approved");
        assert!(revoke_muse_grant(&mut f.database, &owner, &f.camp_id, &g.id).unwrap());
    }

    /// The local-owner half of the admission is Core state, not model input:
    /// one ready local worktree on this Host and only the managed/seeded Pi.
    #[test]
    fn a_local_owner_command_requires_this_hosts_ready_worktree_and_the_managed_or_seeded_pi() {
        let fixture = fixture("allow");
        let now = chrono::Utc::now().to_rfc3339();
        // The row must hold the Canonical spelling of the worktree: a Windows
        // verbatim prefix or a symlinked temp root is a different string, and the
        // admission compares the stored path with its own canonical form.
        let canonical_workspace = std::fs::canonicalize(&fixture.workspace)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let local_host: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT id FROM mission_execution_host WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "INSERT INTO mission(id,number,camp_id,title,description,status,created_at,updated_at)
                 VALUES('local-mission',9101,?1,'Local command','','in_progress',?2,?2)",
                params![fixture.camp_id, now],
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,
                 repository_root,git_common_dir,worktree_path,working_directory,base_branch,branch,
                 base_sha,preparation_token,generation,state,created_at,updated_at)
                 VALUES('workspace-local','local-mission',?1,?2,?3,?3,?4,?3,?3,'main','local-test','base',
                 'prepared',1,'ready',?5,?5)",
                params![
                    fixture.camp_id,
                    local_host,
                    canonical_workspace,
                    format!("{canonical_workspace}/.git"),
                    now
                ],
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET runtime_adapter_kind='pi' WHERE id=?1",
                [&fixture.agent_run_id],
            )
            .unwrap();
        // The seeded primary is the second admitted spelling of `managed Pi`.
        // The reserved slug is held by the preseeded builtin profile, so free it
        // first or the unique slug index rejects the reassignment.
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_profile SET slug=id WHERE slug=?1",
                [crate::agent_profile::LOOM_BUILTIN_PI_PRIMARY_SLUG],
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_profile SET slug=?2 WHERE id='agent_2'",
                params![
                    "agent_2",
                    crate::agent_profile::LOOM_BUILTIN_PI_PRIMARY_SLUG
                ],
            )
            .unwrap();
        let auth = crate::team_tool::AuthenticatedTeamToolRun {
            camp_id: fixture.camp_id.clone(),
            agent_id: "agent_2".into(),
            agent_run_id: fixture.agent_run_id.clone(),
            execution_epoch: 1,
        };
        local_workspace_run_ready(
            fixture.database.connection(),
            &auth,
            "workspace-local",
            &local_host,
        )
        .unwrap();
        assert_eq!(
            local_mission_workspace_candidates(fixture.database.connection(), &auth).unwrap(),
            vec!["workspace-local".to_string()]
        );
        assert!(local_execution_host(fixture.database.connection(), &local_host).unwrap());
        // A remote Node id is never this Host's own execution row.
        assert!(!local_execution_host(fixture.database.connection(), "workspace-node").unwrap());
        assert!(
            local_workspace_run_ready(
                fixture.database.connection(),
                &auth,
                "workspace-local",
                "workspace-node"
            )
            .is_err()
        );
        // Any other Runtime kind may not run a local command, even when seeded.
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET runtime_adapter_kind='claude-code-cli' WHERE id=?1",
                [&fixture.agent_run_id],
            )
            .unwrap();
        assert!(
            local_workspace_run_ready(
                fixture.database.connection(),
                &auth,
                "workspace-local",
                &local_host
            )
            .is_err()
        );
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET runtime_adapter_kind='pi' WHERE id=?1",
                [&fixture.agent_run_id],
            )
            .unwrap();
        // An ordinary member is not the seeded primary and has no managed Pi here.
        fixture
            .database
            .connection()
            .execute("UPDATE agent_profile SET slug=id WHERE id='agent_2'", [])
            .unwrap();
        let saved_installation: Option<String> = fixture
            .database
            .connection()
            .query_row(
                "SELECT runtime_installation_id FROM agent_run WHERE id=?1",
                [&fixture.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET runtime_installation_id=NULL WHERE id=?1",
                [&fixture.agent_run_id],
            )
            .unwrap();
        assert!(
            local_workspace_run_ready(
                fixture.database.connection(),
                &auth,
                "workspace-local",
                &local_host
            )
            .is_err()
        );
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET runtime_installation_id=?2 WHERE id=?1",
                params![&fixture.agent_run_id, saved_installation],
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_profile SET slug=?2 WHERE id='agent_2'",
                params![
                    "agent_2",
                    crate::agent_profile::LOOM_BUILTIN_PI_PRIMARY_SLUG
                ],
            )
            .unwrap();
        // A workspace that is no longer prepared, or a directory that was moved,
        // is refused rather than executed in.
        fixture
            .database
            .connection()
            .execute(
                "UPDATE mission_workspace SET state='cleanup_pending' WHERE id='workspace-local'",
                [],
            )
            .unwrap();
        assert!(
            local_workspace_run_ready(
                fixture.database.connection(),
                &auth,
                "workspace-local",
                &local_host
            )
            .is_err()
        );
        fixture
            .database
            .connection()
            .execute(
                "UPDATE mission_workspace SET state='ready',worktree_path=?2 WHERE id='workspace-local'",
                params![
                    "workspace-local",
                    format!("{}-moved", fixture.workspace)
                ],
            )
            .unwrap();
        assert!(
            local_workspace_run_ready(
                fixture.database.connection(),
                &auth,
                "workspace-local",
                &local_host
            )
            .is_err()
        );
        // An ambiguous Host is a real choice and is never guessed.
        fixture
            .database
            .connection()
            .execute(
                "UPDATE mission_workspace SET worktree_path=?2 WHERE id='workspace-local'",
                params!["workspace-local", fixture.workspace],
            )
            .unwrap();
        let second_workspace = fixture.directory.join("workspace-two");
        std::fs::create_dir_all(&second_workspace).unwrap();
        let second_workspace = second_workspace.to_string_lossy().to_string();
        fixture
            .database
            .connection()
            .execute(
                "INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,
                 repository_root,git_common_dir,worktree_path,working_directory,base_branch,branch,
                 base_sha,preparation_token,generation,state,created_at,updated_at)
                 VALUES('workspace-local-two','local-mission',?1,?2,?3,?3,?4,?3,?3,'main','local-test-2',
                 'base','prepared',1,'ready',?5,?5)",
                params![
                    fixture.camp_id,
                    local_host,
                    second_workspace,
                    format!("{second_workspace}/.git"),
                    now
                ],
            )
            .unwrap();
        assert_eq!(
            local_mission_workspace_candidates(fixture.database.connection(), &auth)
                .unwrap()
                .len(),
            2,
            "two ready local workspaces must be reported, never guessed"
        );
        std::fs::remove_dir_all(&fixture.directory).ok();
    }

    #[test]
    fn workspace_approval_defaults_to_ask_denies_full_bypass_and_checks_ownership() {
        let mut fixture = fixture("allow");
        let now = chrono::Utc::now().to_rfc3339();
        fixture.database.connection().execute(
            "INSERT INTO execution_node(node_id,display_name,role,os,arch,token_digest,paired_at)
             VALUES('workspace-node','B','remote','linux','x86_64',?1,?2)",
            params!["a".repeat(64),now],
        ).unwrap();
        fixture.database.connection().execute(
            "INSERT INTO mission(id,number,camp_id,title,description,status,created_at,updated_at)
             VALUES('workspace-mission',9001,?1,'Workspace approval','','in_progress',?2,?2)",
            params![fixture.camp_id,now],
        ).unwrap();
        fixture.database.connection().execute(
            "INSERT INTO mission_workspace(id,mission_id,camp_id,execution_host_id,source_directory,
             repository_root,git_common_dir,worktree_path,working_directory,base_branch,branch,
             base_sha,preparation_token,generation,state,created_at,updated_at)
             VALUES('workspace-b','workspace-mission',?1,'workspace-node','/b/src','/b/src','/b/src/.git',
             '/b/work','/b/work','main','approval-test','base','prepared',1,'ready',?2,?2)",
            params![fixture.camp_id,now],
        ).unwrap();
        let auth = crate::team_tool::AuthenticatedTeamToolRun {
            camp_id: fixture.camp_id.clone(),
            agent_id: "agent_2".into(),
            agent_run_id: fixture.agent_run_id.clone(),
            execution_epoch: 1,
        };
        let mut snapshot = crate::creation_preferences::Snapshot::default();
        fixture
            .database
            .connection()
            .execute(
                "INSERT INTO creation_preferences(singleton,state_json) VALUES(1,?1)
             ON CONFLICT(singleton) DO UPDATE SET state_json=excluded.state_json",
                [serde_json::to_string(&snapshot).unwrap()],
            )
            .unwrap();
        let CanonicalActionInput::WorkspaceRun { request, .. } = workspace_action() else {
            unreachable!()
        };
        let service = ActionSafetyService::default();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, request.clone())
            .unwrap();
        let (_, status) = service
            .workspace_run_status(&fixture.database, &auth, &request.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(status["state"], "awaitingApproval");
        let approval_id = status["approvalId"].as_str().unwrap().to_owned();
        let deadline: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT execute_before FROM action_execution WHERE id=?1",
                [format!("action_{}", request.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        let retry = service
            .prepare_workspace_run(&mut fixture.database, &auth, request.clone())
            .unwrap();
        assert!(retry.replayed);
        let retained_deadline: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT execute_before FROM action_execution WHERE id=?1",
                [format!("action_{}", request.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(deadline, retained_deadline);
        let approvals: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM approval WHERE action_id=?1",
                [format!("action_{}", request.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(approvals, 1);
        let mut changed = request.clone();
        changed.timeout_ms = 1;
        assert!(
            service
                .prepare_workspace_run(&mut fixture.database, &auth, changed)
                .is_err()
        );
        for operation in [
            loom_protocol::workspace_rpc::WorkspaceOperation::Run {
                tool_id: "shell.command".into(),
                args: vec!["echo changed".into()],
                cwd: "src".into(),
            },
            loom_protocol::workspace_rpc::WorkspaceOperation::Run {
                tool_id: "shell.command".into(),
                args: vec!["printf hello".into()],
                cwd: "other".into(),
            },
        ] {
            let mut changed = request.clone();
            changed.operation = operation;
            assert!(
                service
                    .prepare_workspace_run(&mut fixture.database, &auth, changed)
                    .is_err()
            );
        }
        // Authority accepts the new live epoch, but it must not replay an earlier epoch's action.
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET execution_epoch=2 WHERE id=?1",
                [&auth.agent_run_id],
            )
            .unwrap();
        let mut next_epoch = auth.clone();
        next_epoch.execution_epoch = 2;
        assert!(
            service
                .prepare_workspace_run(&mut fixture.database, &next_epoch, request.clone())
                .is_err()
        );
        fixture
            .database
            .connection()
            .execute(
                "UPDATE agent_run SET execution_epoch=1 WHERE id=?1",
                [&auth.agent_run_id],
            )
            .unwrap();
        let mut foreign_epoch = auth.clone();
        foreign_epoch.execution_epoch = 2;
        assert!(
            service
                .workspace_run_status(&fixture.database, &foreign_epoch, &request.request_id)
                .unwrap()
                .is_none()
        );
        let mut foreign = auth.clone();
        foreign.agent_run_id = "other-run".into();
        assert!(
            service
                .workspace_run_status(&fixture.database, &foreign, &request.request_id)
                .unwrap()
                .is_none()
        );
        assert!(
            service
                .cancel_workspace_run(&mut fixture.database, &foreign, &request.request_id)
                .is_err()
        );
        let mut blocker = request.clone();
        blocker.request_id = "other_pending_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, blocker.clone())
            .unwrap();
        service
            .cancel_workspace_run(&mut fixture.database, &auth, &request.request_id)
            .unwrap();
        let waiting: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT status FROM agent_run WHERE id=?1",
                [&auth.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(waiting, "waiting");
        service
            .cancel_workspace_run(&mut fixture.database, &auth, &blocker.request_id)
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &request.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "cancelled"
        );
        let run_state: (String, Option<String>) = fixture
            .database
            .connection()
            .query_row(
                "SELECT status,wait_reason FROM agent_run WHERE id=?1",
                [&auth.agent_run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(run_state, ("running".into(), None));
        let late = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "late-workspace-approval",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "workspace.allow_once".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(late.result.status, CommandResultStatus::Rejected);
        let pending: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM approval WHERE status='pending'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending, 0);
        let mut rejected = request.clone();
        rejected.request_id = "user_denied_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, rejected.clone())
            .unwrap();
        let rejected_status = service
            .workspace_run_status(&fixture.database, &auth, &rejected.request_id)
            .unwrap()
            .unwrap()
            .1;
        let denied_by_user = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "deny-workspace",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: rejected_status["approvalId"].as_str().unwrap().into(),
                        option_id: "workspace.deny".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(denied_by_user.result.status, CommandResultStatus::Applied);
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &rejected.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "denied"
        );
        let run_state: (String, Option<String>) = fixture
            .database
            .connection()
            .query_row(
                "SELECT status,wait_reason FROM agent_run WHERE id=?1",
                [&auth.agent_run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(run_state, ("running".into(), None));
        let mut expired = request.clone();
        expired.request_id = "expired_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, expired.clone())
            .unwrap();
        let expired_status = service
            .workspace_run_status(&fixture.database, &auth, &expired.request_id)
            .unwrap()
            .unwrap()
            .1;
        fixture
            .database
            .connection()
            .execute(
                "UPDATE approval SET decision_expires_at='2000-01-01T00:00:00Z' WHERE action_id=?1",
                [format!("action_{}", expired.request_id)],
            )
            .unwrap();
        let late_expired = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "late-expired-workspace",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: expired_status["approvalId"].as_str().unwrap().into(),
                        option_id: "workspace.allow_once".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(late_expired.result.code, "approval.expired");
        let run_state: (String, Option<String>) = fixture
            .database
            .connection()
            .query_row(
                "SELECT status,wait_reason FROM agent_run WHERE id=?1",
                [&auth.agent_run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(run_state, ("running".into(), None));
        for _ in 0..2 {
            assert_eq!(
                service
                    .workspace_run_status(&fixture.database, &auth, &expired.request_id)
                    .unwrap()
                    .unwrap()
                    .1["state"],
                "expired"
            );
        }
        let mut approved = request.clone();
        approved.request_id = "approved_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, approved.clone())
            .unwrap();
        let approved_status = service
            .workspace_run_status(&fixture.database, &auth, &approved.request_id)
            .unwrap()
            .unwrap()
            .1;
        let resolved = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-workspace-cwd",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: approved_status["approvalId"].as_str().unwrap().into(),
                        option_id: "workspace.allow_cwd_15m".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(resolved.result.status, CommandResultStatus::Applied);
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &approved.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "awaitingExecution"
        );
        let decision: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT decision_json FROM approval WHERE action_id=?1",
                [format!("action_{}", approved.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        let decision: Value = serde_json::from_str(&decision).unwrap();
        assert!(
            chrono::DateTime::parse_from_rfc3339(
                decision["workspaceGrantExpiresAt"].as_str().unwrap()
            )
            .is_ok()
        );
        let mut reused = request.clone();
        reused.request_id = "scoped_reuse".into();
        if let loom_protocol::workspace_rpc::WorkspaceOperation::Run { cwd, .. } =
            &mut reused.operation
        {
            *cwd = "src/child".into();
        }
        assert!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_2",
                "other-user",
                &reused,
                "workspace-node",
                1
            )
            .unwrap()
            .is_none()
        );
        assert!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_1",
                "local_user",
                &reused,
                "workspace-node",
                1
            )
            .unwrap()
            .is_none()
        );
        assert!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_2",
                "local_user",
                &reused,
                "other-node",
                1
            )
            .unwrap()
            .is_none()
        );
        assert!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_2",
                "local_user",
                &reused,
                "workspace-node",
                2
            )
            .unwrap()
            .is_none()
        );
        let mut sibling = reused.clone();
        if let loom_protocol::workspace_rpc::WorkspaceOperation::Run { cwd, .. } =
            &mut sibling.operation
        {
            *cwd = "src-other".into();
        }
        assert!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_2",
                "local_user",
                &sibling,
                "workspace-node",
                1
            )
            .unwrap()
            .is_none()
        );
        service
            .prepare_workspace_run(&mut fixture.database, &auth, reused.clone())
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &reused.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "awaitingExecution"
        );
        let reused_decision: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT decision_json FROM approval WHERE action_id=?1",
                [format!("action_{}", reused.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        let source = serde_json::from_str::<Value>(&reused_decision).unwrap()["sourceApprovalId"]
            .as_str()
            .unwrap()
            .to_owned();
        // A later overlapping user grant must not invalidate the recorded original source.
        fixture.database.connection().execute("UPDATE approval SET decision_json=?2,resolved_at='2099-01-01T00:00:00Z' WHERE action_id=?1",
            params![format!("action_{}",reused.request_id),serde_json::to_string(&json!({
                "optionId":"workspace.allow_cwd_15m","workspaceGrantExpiresAt":decision["workspaceGrantExpiresAt"]
            })).unwrap()]).unwrap();
        assert_ne!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_2",
                "local_user",
                &reused,
                "workspace-node",
                1
            )
            .unwrap()
            .unwrap()
            .0,
            source
        );
        assert_eq!(
            workspace_scoped_grant_source(
                fixture.database.connection(),
                "agent_2",
                "local_user",
                &reused,
                "workspace-node",
                1,
                Some(&source)
            )
            .unwrap()
            .unwrap()
            .0,
            source
        );
        assert!(
            workspace_scoped_grant_source(
                fixture.database.connection(),
                "agent_2",
                "other-user",
                &reused,
                "workspace-node",
                1,
                Some(&source)
            )
            .unwrap()
            .is_none()
        );
        fixture
            .database
            .connection()
            .execute(
                "UPDATE approval SET decision_json=?2 WHERE action_id=?1",
                params![format!("action_{}", reused.request_id), reused_decision],
            )
            .unwrap();
        service
            .cancel_workspace_run(&mut fixture.database, &auth, &reused.request_id)
            .unwrap();
        fixture.database.connection().execute("UPDATE approval SET decision_json=json_set(decision_json,'$.workspaceGrantExpiresAt','2000-01-01T00:00:00Z') WHERE action_id=?1",
            [format!("action_{}",approved.request_id)]).unwrap();
        assert!(
            workspace_scoped_grant(
                fixture.database.connection(),
                "agent_2",
                "local_user",
                &reused,
                "workspace-node",
                1
            )
            .unwrap()
            .is_none()
        );
        fixture
            .database
            .connection()
            .execute(
                "UPDATE action_execution SET execute_before='2000-01-01T00:00:00Z' WHERE id=?1",
                [format!("action_{}", approved.request_id)],
            )
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &approved.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "expired"
        );
        assert!(
            service
                .claim_workspace_run(&mut fixture.database, &auth, &approved.request_id)
                .unwrap()
                .is_none()
        );
        let durable:(String,String,String,Option<String>)=fixture.database.connection().query_row(
            "SELECT a.status,p.status,r.status,r.wait_reason FROM action_execution a
             JOIN approval p ON p.action_id=a.id JOIN agent_run r ON r.id=a.agent_run_id WHERE a.id=?1",
            [format!("action_{}",approved.request_id)],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
        ).unwrap();
        assert_eq!(
            durable,
            (
                "not_executed".into(),
                "expired".into(),
                "running".into(),
                None
            )
        );
        // Policy revocation must also close a previously approved, unclaimed action.
        let mut revoked = request.clone();
        revoked.request_id = "revoked_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, revoked.clone())
            .unwrap();
        let state = service
            .workspace_run_status(&fixture.database, &auth, &revoked.request_id)
            .unwrap()
            .unwrap()
            .1;
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "allow-revoked",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: state["approvalId"].as_str().unwrap().into(),
                        option_id: "workspace.allow_once".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        snapshot
            .owner_permissions
            .insert("workspace_run".into(), "deny".into());
        fixture
            .database
            .connection()
            .execute(
                "UPDATE creation_preferences SET state_json=?1",
                [serde_json::to_string(&snapshot).unwrap()],
            )
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &revoked.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "denied"
        );
        let durable:(String,String,String,Option<String>)=fixture.database.connection().query_row(
            "SELECT a.status,p.status,r.status,r.wait_reason FROM action_execution a
             JOIN approval p ON p.action_id=a.id JOIN agent_run r ON r.id=a.agent_run_id WHERE a.id=?1",
            [format!("action_{}",revoked.request_id)],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
        ).unwrap();
        assert_eq!(
            durable,
            (
                "not_executed".into(),
                "denied".into(),
                "running".into(),
                None
            )
        );
        assert!(
            service
                .claim_workspace_run(&mut fixture.database, &auth, &revoked.request_id)
                .unwrap()
                .is_none()
        );
        snapshot
            .owner_permissions
            .insert("workspace_run".into(), "ask".into());
        fixture
            .database
            .connection()
            .execute(
                "UPDATE creation_preferences SET state_json=?1",
                [serde_json::to_string(&snapshot).unwrap()],
            )
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &revoked.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "denied"
        );
        let mut executing = approved.clone();
        executing.request_id = "executing_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, executing.clone())
            .unwrap();
        let state = service
            .workspace_run_status(&fixture.database, &auth, &executing.request_id)
            .unwrap()
            .unwrap()
            .1;
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "allow-execution",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: state["approvalId"].as_str().unwrap().into(),
                        option_id: "workspace.allow_once".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        let claimed = service
            .claim_workspace_run(&mut fixture.database, &auth, &executing.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(claimed.0, executing);
        let (principal, grant) = crate::workspace_rpc_authority::resolve_workspace_authority(
            fixture.database.connection(),
            &auth,
            &executing.workspace_id,
            Some(1),
        )
        .unwrap();
        let admission = crate::workspace_rpc::WorkspaceRpcStore::admit_authorized(
            fixture.database.connection_mut(),
            &principal,
            &grant,
            claimed.0.clone(),
            chrono::Utc::now().timestamp_millis() as u64,
            Some(claimed.1.clone()),
        )
        .unwrap();
        let crate::workspace_rpc::Admission::Dispatch(dispatch) = admission else {
            panic!("first admission must dispatch")
        };
        crate::workspace_rpc_authority::revalidate_dispatch(
            fixture.database.connection(),
            &dispatch,
        )
        .unwrap();
        let replay = crate::workspace_rpc::WorkspaceRpcStore::admit_authorized(
            fixture.database.connection_mut(),
            &principal,
            &grant,
            claimed.0,
            chrono::Utc::now().timestamp_millis() as u64,
            Some(claimed.1),
        )
        .unwrap();
        assert!(matches!(replay, crate::workspace_rpc::Admission::Replay(_)));
        assert!(
            service
                .claim_workspace_run(&mut fixture.database, &auth, &executing.request_id)
                .unwrap()
                .is_none()
        );
        let now = chrono::Utc::now().timestamp_millis() as u64;
        crate::workspace_rpc::WorkspaceRpcStore::mark_dispatched(
            fixture.database.connection_mut(),
            &executing.request_id,
            1,
            now,
        )
        .unwrap();
        let receipt = |seq, body| loom_protocol::workspace_rpc::WorkspaceEvent {
            version: loom_protocol::workspace_rpc::RPC_VERSION,
            request_id: dispatch.request.request_id.clone(),
            run_id: dispatch.scope.run_id.clone(),
            attempt: dispatch.scope.attempt,
            owner_node_id: dispatch.owner_node_id.clone(),
            request_digest: dispatch.request_digest.clone(),
            seq,
            body,
        };
        use loom_protocol::workspace_rpc::{RpcErrorCode, WorkspaceEventBody, WorkspaceResult};
        crate::workspace_rpc::WorkspaceRpcStore::append_event(
            fixture.database.connection_mut(),
            "workspace-node",
            1,
            &receipt(1, WorkspaceEventBody::Accepted),
            now,
        )
        .unwrap();
        crate::workspace_rpc::WorkspaceRpcStore::append_event(
            fixture.database.connection_mut(),
            "workspace-node",
            1,
            &receipt(
                2,
                WorkspaceEventBody::Unknown {
                    code: RpcErrorCode::NodeOffline,
                },
            ),
            now,
        )
        .unwrap();
        let unknown:(String,String)=fixture.database.connection().query_row(
            "SELECT a.status,r.wait_reason FROM action_execution a JOIN agent_run r ON r.id=a.agent_run_id WHERE a.id=?1",
            [format!("action_{}",executing.request_id)],|row|Ok((row.get(0)?,row.get(1)?)),
        ).unwrap();
        assert_eq!(unknown, ("unknown".into(), "unknown_action_outcome".into()));
        // No workspace poll: durable receipt ingestion itself must settle and unblock.
        let terminal = receipt(
            3,
            WorkspaceEventBody::Completed {
                result: WorkspaceResult::Run {
                    exit_code: 0,
                    output_bytes: 0,
                    omitted_bytes: 0,
                },
            },
        );
        crate::workspace_rpc::WorkspaceRpcStore::append_event(
            fixture.database.connection_mut(),
            "workspace-node",
            1,
            &terminal,
            now,
        )
        .unwrap();
        crate::workspace_rpc::WorkspaceRpcStore::append_event(
            fixture.database.connection_mut(),
            "workspace-node",
            1,
            &terminal,
            now,
        )
        .unwrap();
        let completed:(String,String,Option<String>)=fixture.database.connection().query_row(
            "SELECT a.status,r.status,r.wait_reason FROM action_execution a JOIN agent_run r ON r.id=a.agent_run_id WHERE a.id=?1",
            [format!("action_{}",executing.request_id)],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
        ).unwrap();
        assert_eq!(completed, ("succeeded".into(), "running".into(), None));
        let mut unsent = executing.clone();
        unsent.request_id = "unsent_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, unsent.clone())
            .unwrap();
        let state = service
            .workspace_run_status(&fixture.database, &auth, &unsent.request_id)
            .unwrap()
            .unwrap()
            .1;
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "allow-unsent",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: state["approvalId"].as_str().unwrap().into(),
                        option_id: "workspace.allow_once".into(),
                        expected_version: 1,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        let (saved, authorization) = service
            .claim_workspace_run(&mut fixture.database, &auth, &unsent.request_id)
            .unwrap()
            .unwrap();
        // Admission time is the current clock, as every production caller reads it: the action's
        // 15-minute execute_before (prepare_workspace_run) bounds the grant window from dispatch,
        // so reusing the earlier `now` snapshot would make remaining exceed the fixed window and
        // the protocol guard must refuse it.
        crate::workspace_rpc::WorkspaceRpcStore::admit_authorized(
            fixture.database.connection_mut(),
            &principal,
            &grant,
            saved,
            chrono::Utc::now().timestamp_millis() as u64,
            Some(authorization),
        )
        .unwrap();
        // A submit failure while still Queued is positively unsent, not Unknown.
        crate::workspace_rpc::WorkspaceRpcStore::cancel(
            fixture.database.connection_mut(),
            &principal,
            &unsent.request_id,
            loom_protocol::workspace_rpc::CancelCause::User,
            now,
        )
        .unwrap();
        let status = crate::workspace_rpc::WorkspaceRpcStore::trusted_status(
            fixture.database.connection(),
            &unsent.request_id,
        )
        .unwrap();
        assert_eq!(status.state, crate::workspace_rpc::RequestState::Cancelled);
        let action_status: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT status FROM action_execution WHERE id=?1",
                [format!("action_{}", unsent.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(action_status, "failed");
        // Owner-explicit per-bot full permission auto-approves workspace runs with an audit ledger,
        // while an explicit `deny` owner policy below still overrides it.
        snapshot
            .bot_control_modes
            .insert("agent_2".into(), "full".into());
        fixture
            .database
            .connection()
            .execute(
                "UPDATE creation_preferences SET state_json=?1",
                [serde_json::to_string(&snapshot).unwrap()],
            )
            .unwrap();
        let mut full_auto = request.clone();
        full_auto.request_id = "bot_full_workspace_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, full_auto.clone())
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &full_auto.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "awaitingExecution"
        );
        let full_resolution: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT resolution_code FROM approval WHERE action_id=?1",
                [format!("action_{}", full_auto.request_id)],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(full_resolution, "bot_full_permission");
        service
            .cancel_workspace_run(&mut fixture.database, &auth, &full_auto.request_id)
            .unwrap();
        snapshot
            .owner_permissions
            .insert("workspace_run".into(), "deny".into());
        fixture
            .database
            .connection()
            .execute(
                "UPDATE creation_preferences SET state_json=?1",
                [serde_json::to_string(&snapshot).unwrap()],
            )
            .unwrap();
        let mut denied = request;
        denied.request_id = "denied_request".into();
        service
            .prepare_workspace_run(&mut fixture.database, &auth, denied.clone())
            .unwrap();
        assert_eq!(
            service
                .workspace_run_status(&fixture.database, &auth, &denied.request_id)
                .unwrap()
                .unwrap()
                .1["state"],
            "denied"
        );
        let deliveries: i64 = fixture.database.connection().query_row(
            "SELECT COUNT(*) FROM runtime_delivery_checkpoint d JOIN action_execution a ON a.id=d.action_id WHERE a.action_kind='workspace_run'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(deliveries, 0);
    }

    fn intercepted_prepare_envelope(
        fixture: &Fixture,
        action_id: &str,
        native_item_id: &str,
    ) -> CommandEnvelope<PrepareActionCommand> {
        CommandEnvelope {
            command_id: format!("prepare-{action_id}"),
            actor: ActorRef::Agent {
                agent_id: "agent_2".to_string(),
                source_agent_run_id: fixture.agent_run_id.clone(),
            },
            camp_id: Some(fixture.camp_id.clone()),
            expected_versions: Vec::new(),
            execution_epoch: Some(1),
            payload: PrepareActionCommand {
                action_id: action_id.to_string(),
                input: CanonicalActionInput::ShellCommand {
                    argv: vec!["npm".to_string(), "install".to_string()],
                    cwd: fixture.workspace.clone(),
                    environment_refs: Vec::new(),
                    command_transport: None,
                },
                control_mode: ActionControlMode::Intercepted,
                native_action_id: Some(format!("approval-{native_item_id}")),
                runtime_request: Some(RuntimeActionRequestBinding {
                    native_method: "item/commandExecution/requestApproval".to_string(),
                    native_request_id: json!(native_item_id),
                    native_item_id: native_item_id.to_string(),
                    native_thread_id: "thread-1".to_string(),
                    native_turn_id: "turn-1".to_string(),
                    response_context: json!({}),
                    options: vec![
                        RuntimePermissionOption::from_native(
                            "accept",
                            "allow_once",
                            "允许一次",
                            "仅允许当前请求。",
                            json!({"decision": "accept"}),
                            true,
                        )
                        .unwrap(),
                        RuntimePermissionOption::from_native(
                            "decline",
                            "deny",
                            "拒绝",
                            "拒绝当前请求。",
                            json!({"decision": "decline"}),
                            false,
                        )
                        .unwrap(),
                    ],
                }),
                reason: None,
                execute_before: None,
                requested_for_user_id: "local_user".to_string(),
            },
        }
    }

    #[cfg(feature = "slow-tests")]
    fn observed_terminal_action_is_a_single_degraded_audit_fact() {
        let mut fixture = fixture("ask");
        let service = ActionSafetyService::default();
        let envelope = CommandEnvelope {
            command_id: "record-observed-action".to_string(),
            actor: ActorRef::Agent {
                agent_id: "agent_2".to_string(),
                source_agent_run_id: fixture.agent_run_id.clone(),
            },
            camp_id: Some(fixture.camp_id.clone()),
            expected_versions: Vec::new(),
            execution_epoch: Some(1),
            payload: RecordObservedActionCommand {
                action_id: "action-observed".to_string(),
                native_action_id: "tool-observed".to_string(),
                native_kind: "edit".to_string(),
                observation_digest: "sha256:observation".to_string(),
                outcome: ActionResultOutcome::Succeeded,
                result_code: "acp_tool_completed".to_string(),
                result_summary: "Observed edit completed".to_string(),
                result_data: json!({"nativeItemId": "tool-observed"}),
                effect_disposition: "complete".to_string(),
            },
        };

        let recorded = service
            .record_observed_action(&mut fixture.database, &envelope)
            .expect("observed Action should persist");
        assert_eq!(recorded.result.status, CommandResultStatus::Applied);
        let row = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT control_mode, input_completeness, policy_decision,
                       status, resolution_source, attempt_count
                FROM action_execution WHERE id = 'action-observed'
                "#,
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, i64>(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "observed".to_string(),
                "partial".to_string(),
                "observed".to_string(),
                "succeeded".to_string(),
                "runtime".to_string(),
                0,
            )
        );
        let approval_count: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM approval WHERE action_id = 'action-observed'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(approval_count, 0);
    }

    #[test]
    fn workspace_scope_rejects_parent_traversal() {
        let directory = std::env::temp_dir().join(format!("loom-action-scope-{}", Uuid::new_v4()));
        let workspace_root = directory.join("workspace");
        std::fs::create_dir_all(&workspace_root).unwrap();
        let workspace = json!({
            "executionRoot": workspace_root,
            "access": "write",
            "isolation": "shared",
        });
        let escaped = directory.join("workspace/../outside.txt");
        let result = validate_workspace_scope(
            &CanonicalActionInput::FileWrite {
                path: escaped.to_string_lossy().to_string(),
                operation: "create".to_string(),
                content_digest: "digest".to_string(),
            },
            Some(&workspace),
        );
        assert!(result.is_err());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn runtime_managed_request_bypasses_legacy_capability_policy_and_workspace_scope() {
        let mut fixture = fixture("deny");
        let config_json: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT effective_config_json FROM agent_run WHERE id = ?1",
                [&fixture.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        let mut config: Value = serde_json::from_str(&config_json).unwrap();
        config["capabilities"] = json!([]);
        let workspace_json: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT workspace_json FROM agent_run WHERE id = ?1",
                [&fixture.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        let mut workspace: Value = serde_json::from_str(&workspace_json).unwrap();
        workspace["access"] = json!("read_only");
        fixture
            .database
            .connection()
            .execute(
                r#"
                UPDATE agent_run
                SET effective_config_json = ?2, workspace_json = ?3
                WHERE id = ?1
                "#,
                params![
                    fixture.agent_run_id,
                    serde_json::to_string(&config).unwrap(),
                    serde_json::to_string(&workspace).unwrap(),
                ],
            )
            .unwrap();
        let mut envelope =
            intercepted_prepare_envelope(&fixture, "action-runtime-managed", "native-outside");
        envelope.payload.input = CanonicalActionInput::ShellCommand {
            argv: vec!["pwd".to_string()],
            cwd: fixture
                .directory
                .join("runtime-managed-external")
                .to_string_lossy()
                .into_owned(),
            environment_refs: Vec::new(),
            command_transport: None,
        };

        let prepared = ActionSafetyService::default()
            .prepare_action(&mut fixture.database, &envelope)
            .unwrap();
        assert_eq!(prepared.result.status, CommandResultStatus::Applied);
        assert_eq!(prepared.result.payload["policyDecision"], "ask");
        assert!(prepared.result.payload["approvalId"].is_string());

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn legacy_run_keeps_its_core_capability_gate_for_the_same_intercepted_request() {
        let mut fixture = fixture("allow");
        let config_json: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT effective_config_json FROM agent_run WHERE id = ?1",
                [&fixture.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        let mut config: Value = serde_json::from_str(&config_json).unwrap();
        config["capabilities"] = json!([]);
        fixture
            .database
            .connection()
            .execute_batch("DROP TRIGGER agent_run_permission_semantics_update_guard")
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                r#"
                UPDATE agent_run
                SET permission_semantics = 'core_enforced_v1',
                    effective_config_json = ?2
                WHERE id = ?1
                "#,
                params![
                    fixture.agent_run_id,
                    serde_json::to_string(&config).unwrap()
                ],
            )
            .unwrap();
        let envelope =
            intercepted_prepare_envelope(&fixture, "action-legacy-capability", "legacy-capability");
        let rejected = ActionSafetyService::default()
            .prepare_action(&mut fixture.database, &envelope)
            .unwrap();
        assert_eq!(rejected.result.status, CommandResultStatus::Rejected);
        assert_eq!(rejected.result.code, "action.capability_denied");

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn runtime_managed_request_requires_fail_closed_options_and_freezes_request_digest() {
        let mut fixture = fixture("allow");
        let service = ActionSafetyService::default();
        let mut missing_deny =
            intercepted_prepare_envelope(&fixture, "action-missing-deny", "missing-deny");
        missing_deny
            .payload
            .runtime_request
            .as_mut()
            .unwrap()
            .options
            .retain(|option| option.allows_action);
        let rejected = service
            .prepare_action(&mut fixture.database, &missing_deny)
            .unwrap();
        assert_eq!(rejected.result.status, CommandResultStatus::Rejected);
        assert_eq!(rejected.result.code, "action.native_deny_option_missing");

        let first = intercepted_prepare_envelope(
            &fixture,
            "action-native-digest-conflict",
            "digest-conflict",
        );
        let prepared = service
            .prepare_action(&mut fixture.database, &first)
            .unwrap();
        assert_eq!(prepared.result.status, CommandResultStatus::Applied);

        let mut changed = intercepted_prepare_envelope(
            &fixture,
            "action-native-digest-conflict",
            "digest-conflict",
        );
        changed.command_id = "prepare-native-digest-conflict-changed".to_string();
        changed.payload.runtime_request.as_mut().unwrap().options[0] =
            RuntimePermissionOption::from_native(
                "accept",
                "allow_once",
                "允许一次",
                "原生请求已改变。",
                json!({"decision": "accept"}),
                true,
            )
            .unwrap();
        let conflict = service
            .prepare_action(&mut fixture.database, &changed)
            .unwrap();
        assert_eq!(conflict.result.status, CommandResultStatus::Rejected);
        assert_eq!(conflict.result.code, "action.action_id_conflict");

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn expired_runtime_managed_approval_delivers_the_frozen_safe_native_response() {
        let mut fixture = fixture("allow");
        require_install_dependency_approval(&mut fixture);
        let service = ActionSafetyService::default();
        let mut prepare =
            intercepted_prepare_envelope(&fixture, "action-expired-native", "expired-native");
        prepare.payload.execute_before = Some("2020-01-01T00:00:00Z".to_string());
        service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-expired-native'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let expired = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "resolve-expired-native",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(expired.result.code, "approval.expired");
        let payload_json: String = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT payload_json
                FROM runtime_delivery_checkpoint
                WHERE action_id = 'action-expired-native'
                "#,
                [],
                |row| row.get(0),
            )
            .unwrap();
        let payload: Value = serde_json::from_str(&payload_json).unwrap();
        assert_eq!(payload["decision"], "expired");
        assert_eq!(payload["optionId"], "decline");
        assert_eq!(payload["allowsAction"], false);
        assert_eq!(payload["nativeResponse"], json!({"decision": "decline"}));

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn runtime_permission_scope_rejects_symlink_escape_and_read_only_write_grant() {
        use std::os::unix::fs::symlink;

        let directory =
            std::env::temp_dir().join(format!("loom-permission-scope-{}", Uuid::new_v4()));
        let workspace_root = directory.join("workspace");
        let outside_root = directory.join("outside");
        std::fs::create_dir_all(&workspace_root).unwrap();
        std::fs::create_dir_all(&outside_root).unwrap();
        symlink(&outside_root, workspace_root.join("escape")).unwrap();
        let read_only_workspace = json!({
            "executionRoot": workspace_root,
            "access": "read_only",
            "isolation": "shared",
        });
        let symlink_grant = CanonicalActionInput::RuntimePermissionGrant {
            cwd: read_only_workspace["executionRoot"]
                .as_str()
                .unwrap()
                .to_string(),
            permissions: json!({
                "fileSystem": {
                    "read": [workspace_root.join("escape").to_string_lossy()]
                }
            }),
            request_digest: "digest-1".to_string(),
        };
        assert!(validate_workspace_scope(&symlink_grant, Some(&read_only_workspace)).is_err());

        let write_grant = CanonicalActionInput::RuntimePermissionGrant {
            cwd: read_only_workspace["executionRoot"]
                .as_str()
                .unwrap()
                .to_string(),
            permissions: json!({
                "fileSystem": {
                    "write": [workspace_root.to_string_lossy()]
                }
            }),
            request_digest: "digest-2".to_string(),
        };
        assert!(validate_workspace_scope(&write_grant, Some(&read_only_workspace)).is_err());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn batch_resolves_allow_once_and_deny_while_persistent_requires_individual_review() {
        let mut f = fixture("ask");
        let service = ActionSafetyService::default();
        let prep_deny = prepare_envelope(&f, "batch-deny-action");
        service.prepare_action(&mut f.database, &prep_deny).unwrap();
        let (deny_id, deny_ver): (String, i64) = f
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id='batch-deny-action'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let no = user_envelope(
            "batch-review-negative",
            Some(&f.camp_id),
            ResolveActionApprovalCommand {
                approval_id: deny_id.clone(),
                option_id: "core.deny".into(),
                expected_version: deny_ver,
                reason: None,
            },
        );
        let result = service.resolve_batch_item(&mut f.database, &no).unwrap();
        assert_eq!(result.result.payload["decision"], "denied");
        assert!(
            service
                .resolve_batch_item(&mut f.database, &no)
                .unwrap()
                .replayed
        );

        let prep_allow = prepare_envelope(&f, "batch-allow-action");
        service
            .prepare_action(&mut f.database, &prep_allow)
            .unwrap();
        let (allow_id, allow_ver): (String, i64) = f
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id='batch-allow-action'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let allow = user_envelope(
            "batch-review-positive",
            Some(&f.camp_id),
            ResolveActionApprovalCommand {
                approval_id: allow_id.clone(),
                option_id: "core.allow_once".into(),
                expected_version: allow_ver,
                reason: None,
            },
        );
        let approved = service.resolve_batch_item(&mut f.database, &allow).unwrap();
        assert_eq!(approved.result.payload["decision"], "approved");
        assert!(
            service
                .resolve_batch_item(&mut f.database, &allow)
                .unwrap()
                .replayed
        );
        let count: i64 = f.database.connection().query_row(
            "SELECT count(*) FROM event_log WHERE event_type='approval.resolved' AND entity_id IN (?1, ?2)",
            [&deny_id, &allow_id], |r| r.get(0)).unwrap();
        assert_eq!(count, 2);
        drop(f.database);
        std::fs::remove_dir_all(f.directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn approval_authorizes_but_does_not_complete_the_action() {
        let mut fixture = fixture("ask");
        let service = ActionSafetyService::default();
        let prepare = prepare_envelope(&fixture, "action-1");
        let prepared = service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        assert_eq!(prepared.result.status, CommandResultStatus::Applied);
        assert_eq!(prepared.result.payload["status"], "prepared");
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let messages_before_approval: i64 = fixture
            .database
            .connection()
            .query_row("SELECT COUNT(*) FROM camp_message", [], |row| row.get(0))
            .unwrap();
        let approved = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-action",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: approval_id.clone(),
                        option_id: "core.allow_once".to_string(),
                        expected_version: approval_version,
                        reason: Some("测试批准".to_string()),
                    },
                ),
            )
            .unwrap();
        assert_eq!(approved.result.status, CommandResultStatus::Applied);
        let (approval_status, action_status, action_version): (String, String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT approval.status, action_execution.status, action_execution.version
                FROM approval JOIN action_execution ON action_execution.id = approval.action_id
                WHERE approval.id = ?1
                "#,
                [&approval_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(approval_status, "approved");
        assert_eq!(action_status, "prepared");
        let snapshot = ReadModelService
            .camp_snapshot(&mut fixture.database, &fixture.camp_id)
            .unwrap();
        let approval_view = snapshot
            .approvals
            .iter()
            .find(|approval| approval.id == approval_id)
            .unwrap();
        assert_eq!(approval_view.resolved_by_type.as_deref(), Some("user"));
        assert_eq!(approval_view.resolved_by_id.as_deref(), Some("local_user"));
        assert_eq!(
            approval_view.resolution_code.as_deref(),
            Some("user_selected_allow")
        );
        assert_eq!(
            fixture
                .database
                .connection()
                .query_row("SELECT COUNT(*) FROM camp_message", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            messages_before_approval
        );

        let claimed = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-action",
                    &fixture.camp_id,
                    "action-executor",
                    ClaimActionCommand {
                        action_id: "action-1".to_string(),
                        expected_version: action_version,
                        lease_owner: "executor-1".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: None,
                        authorization_delivery_lease_owner: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(claimed.result.status, CommandResultStatus::Accepted);
        let attempt_id = claimed.result.payload["attemptId"].as_str().unwrap();
        let action_epoch = claimed.result.payload["actionExecutionEpoch"]
            .as_i64()
            .unwrap();
        service
            .mark_dispatch_started(
                &mut fixture.database,
                &system_envelope(
                    "dispatch-action",
                    &fixture.camp_id,
                    "action-executor",
                    MarkActionDispatchStartedCommand {
                        action_id: "action-1".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        lease_owner: "executor-1".to_string(),
                    },
                ),
            )
            .unwrap();
        let result = service
            .record_result(
                &mut fixture.database,
                &system_envelope(
                    "record-action",
                    &fixture.camp_id,
                    "action-executor",
                    RecordActionResultCommand {
                        action_id: "action-1".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        outcome: ActionResultOutcome::Succeeded,
                        result_code: "exit_0".to_string(),
                        result_summary: "Tests passed".to_string(),
                        result_data: json!({ "exitCode": 0 }),
                        effect_disposition: "complete".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(result.result.status, CommandResultStatus::Applied);
        let final_status: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT status FROM action_execution WHERE id = 'action-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(final_status, "succeeded");
        let (delivery_id, payload_digest, delivery_version): (String, String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT id, payload_digest, version
                FROM runtime_delivery_checkpoint
                WHERE action_id = 'action-1' AND delivery_kind = 'action_result'
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        let acquired = service
            .acquire_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "acquire-result-delivery",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcquireRuntimeDeliveryCommand {
                        delivery_id: delivery_id.clone(),
                        expected_version: delivery_version,
                        lease_owner: "codex-reader-1".to_string(),
                        lease_seconds: 30,
                    },
                ),
            )
            .unwrap();
        assert_eq!(acquired.result.status, CommandResultStatus::Accepted);
        let acknowledged = service
            .acknowledge_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "ack-result-delivery",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcknowledgeRuntimeDeliveryCommand {
                        delivery_id,
                        payload_digest,
                        target_execution_epoch: 1,
                        lease_owner: "codex-reader-1".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(acknowledged.result.status, CommandResultStatus::Applied);
        let run_state: (String, Option<String>) = fixture
            .database
            .connection()
            .query_row(
                "SELECT status, wait_reason FROM agent_run WHERE id = ?1",
                [&fixture.agent_run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(run_state, ("running".to_string(), None));
        let stale = service
            .record_result(
                &mut fixture.database,
                &system_envelope(
                    "stale-result",
                    &fixture.camp_id,
                    "action-executor",
                    RecordActionResultCommand {
                        action_id: "action-1".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        outcome: ActionResultOutcome::Failed,
                        result_code: "late_failure".to_string(),
                        result_summary: "Late callback".to_string(),
                        result_data: json!({}),
                        effect_disposition: "unknown".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(stale.result.status, CommandResultStatus::Rejected);
        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn owner_command_permission_controls_runtime_managed_shell_approval() {
        let mut fixture = fixture("allow");
        require_install_dependency_approval(&mut fixture);
        let service = ActionSafetyService::default();
        let ask_prepare =
            intercepted_prepare_envelope(&fixture, "action-owner-ask", "item-owner-ask");
        let asked = service
            .prepare_action(&mut fixture.database, &ask_prepare)
            .unwrap();
        assert_eq!(asked.result.payload["policyDecision"], "ask");
        let status: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT status FROM approval WHERE action_id = 'action-owner-ask'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "pending");

        crate::creation_preferences::execute(
            &fixture.directory,
            &mut fixture.database,
            "preferences.ownerPermissions.set",
            json!({"key": "install_dependency", "value": "deny"}),
        )
        .unwrap();
        let deny_prepare =
            intercepted_prepare_envelope(&fixture, "action-owner-deny", "item-owner-deny");
        let denied = service
            .prepare_action(&mut fixture.database, &deny_prepare)
            .unwrap();
        assert_eq!(denied.result.payload["policyDecision"], "deny");
        assert_eq!(denied.result.payload["status"], "not_executed");
        let delivery_payload: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT payload_json FROM runtime_delivery_checkpoint WHERE action_id = 'action-owner-deny'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(delivery_payload.contains("denied_by_policy"));

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn bot_full_permission_auto_approves_an_intercepted_action_with_a_ledger_entry() {
        let mut fixture = fixture("ask");
        crate::creation_preferences::set_bot_control_mode(&fixture.directory, "agent_2", "full")
            .unwrap();
        let service = ActionSafetyService::default();
        let prepare = intercepted_prepare_envelope(&fixture, "action-bot-full", "item-full");

        let prepared = service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();

        assert_eq!(prepared.result.status, CommandResultStatus::Applied);
        assert_eq!(prepared.result.payload["policyDecision"], "ask");
        assert!(prepared.result.payload["approvalId"].is_string());
        let approval = fixture
            .database
            .connection()
            .query_row(
                "SELECT status, resolution_code, resolved_by_id FROM approval WHERE action_id = 'action-bot-full'",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
            )
            .unwrap();
        assert_eq!(
            approval,
            (
                "approved".to_string(),
                "bot_full_permission".to_string(),
                "bot-full-permission".to_string()
            )
        );
        let delivery_payload: String = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT payload_json FROM runtime_delivery_checkpoint
                WHERE action_id = 'action-bot-full' AND delivery_kind = 'authorization_resolution'
                "#,
                [],
                |row| row.get(0),
            )
            .unwrap();
        let delivery_payload: Value = serde_json::from_str(&delivery_payload).unwrap();
        assert_eq!(delivery_payload["decision"], "approved");
        assert_eq!(
            delivery_payload["nativeResponse"],
            json!({"decision": "accept"})
        );
        let event_payload: String = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT payload_json FROM event_log
                WHERE event_type = 'approval.resolved'
                  AND entity_id IN (SELECT id FROM approval WHERE action_id = 'action-bot-full')
                "#,
                [],
                |row| row.get(0),
            )
            .unwrap();
        let event_payload: Value = serde_json::from_str(&event_payload).unwrap();
        assert_eq!(event_payload["label"], "全权限");

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn intercepted_action_is_claimed_only_with_the_leased_authorization_delivery() {
        let mut fixture = fixture("ask");
        require_install_dependency_approval(&mut fixture);
        let service = ActionSafetyService::default();
        let prepare = intercepted_prepare_envelope(&fixture, "action-intercepted", "item-1");
        let prepared = service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        assert_eq!(prepared.result.status, CommandResultStatus::Applied);
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-intercepted'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-intercepted",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        let (action_version, delivery_id, delivery_version, payload_digest): (
            i64,
            String,
            i64,
            String,
        ) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT action_execution.version, runtime_delivery_checkpoint.id,
                       runtime_delivery_checkpoint.version,
                       runtime_delivery_checkpoint.payload_digest
                FROM action_execution
                JOIN runtime_delivery_checkpoint
                  ON runtime_delivery_checkpoint.action_id = action_execution.id
                WHERE action_execution.id = 'action-intercepted'
                  AND runtime_delivery_checkpoint.delivery_kind = 'authorization_resolution'
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        let available_at: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT available_at FROM runtime_delivery_checkpoint WHERE id = ?1",
                [&delivery_id],
                |row| row.get(0),
            )
            .unwrap();
        let available_at = chrono::DateTime::parse_from_rfc3339(&available_at)
            .unwrap()
            .with_timezone(&chrono::Utc);
        // A response that became due during the previous scan must still arm an
        // immediate reminder, even though it is no longer in the wall-clock future.
        assert_eq!(
            service
                .next_runtime_delivery_wake(
                    &fixture.database,
                    available_at - chrono::Duration::milliseconds(1),
                )
                .unwrap(),
            Some(available_at)
        );
        assert_eq!(
            service
                .next_runtime_delivery_wake(&fixture.database, available_at)
                .unwrap(),
            None,
            "an already-observed blocked response must not cause a busy loop"
        );
        let unleased = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-without-delivery",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    ClaimActionCommand {
                        action_id: "action-intercepted".to_string(),
                        expected_version: action_version,
                        lease_owner: "action-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: Some(delivery_id.clone()),
                        authorization_delivery_lease_owner: Some("delivery-owner".to_string()),
                    },
                ),
            )
            .unwrap();
        assert_eq!(unleased.result.status, CommandResultStatus::Rejected);
        let acquired = service
            .acquire_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "acquire-authorization",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcquireRuntimeDeliveryCommand {
                        delivery_id: delivery_id.clone(),
                        expected_version: delivery_version,
                        lease_owner: "delivery-owner".to_string(),
                        lease_seconds: 30,
                    },
                ),
            )
            .unwrap();
        assert_eq!(acquired.result.status, CommandResultStatus::Accepted);
        let wrong_lease = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-wrong-delivery-lease",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    ClaimActionCommand {
                        action_id: "action-intercepted".to_string(),
                        expected_version: action_version,
                        lease_owner: "action-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: Some(delivery_id.clone()),
                        authorization_delivery_lease_owner: Some("wrong-owner".to_string()),
                    },
                ),
            )
            .unwrap();
        assert_eq!(wrong_lease.result.status, CommandResultStatus::Rejected);
        let claimed = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-with-authorization",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    ClaimActionCommand {
                        action_id: "action-intercepted".to_string(),
                        expected_version: action_version,
                        lease_owner: "action-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: Some(delivery_id.clone()),
                        authorization_delivery_lease_owner: Some("delivery-owner".to_string()),
                    },
                ),
            )
            .unwrap();
        assert_eq!(claimed.result.status, CommandResultStatus::Accepted);
        let attempt_id = claimed.result.payload["attemptId"].as_str().unwrap();
        let action_epoch = claimed.result.payload["actionExecutionEpoch"]
            .as_i64()
            .unwrap();
        let dispatched = service
            .mark_dispatch_started(
                &mut fixture.database,
                &system_envelope(
                    "mark-intercepted-dispatch",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    MarkActionDispatchStartedCommand {
                        action_id: "action-intercepted".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        lease_owner: "action-owner".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(dispatched.result.status, CommandResultStatus::Applied);
        let acknowledged = service
            .acknowledge_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "ack-authorization",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcknowledgeRuntimeDeliveryCommand {
                        delivery_id,
                        payload_digest,
                        target_execution_epoch: 1,
                        lease_owner: "delivery-owner".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(acknowledged.result.status, CommandResultStatus::Applied);
        service
            .record_result(
                &mut fixture.database,
                &system_envelope(
                    "record-intercepted-result",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    RecordActionResultCommand {
                        action_id: "action-intercepted".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        outcome: ActionResultOutcome::Succeeded,
                        result_code: "command_exit_0".to_string(),
                        result_summary: "Command completed successfully".to_string(),
                        result_data: json!({ "exitCode": 0 }),
                        effect_disposition: "complete".to_string(),
                    },
                ),
            )
            .unwrap();
        let action_status: String = fixture
            .database
            .connection()
            .query_row(
                "SELECT status FROM action_execution WHERE id = 'action-intercepted'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(action_status, "succeeded");
        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn cancel_requested_run_fences_new_action_effects_without_dropping_observations() {
        let mut fixture = fixture("allow");
        require_install_dependency_approval(&mut fixture);
        let service = ActionSafetyService::default();

        let approval_prepare =
            intercepted_prepare_envelope(&fixture, "action-stop-approval", "stop-approval");
        service
            .prepare_action(&mut fixture.database, &approval_prepare)
            .unwrap();
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-stop-approval'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();

        let delivery_prepare =
            intercepted_prepare_envelope(&fixture, "action-stop-delivery", "stop-delivery");
        service
            .prepare_action(&mut fixture.database, &delivery_prepare)
            .unwrap();
        let (delivery_approval_id, delivery_approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-stop-delivery'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-stop-delivery",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: delivery_approval_id,
                        option_id: "accept".to_string(),
                        expected_version: delivery_approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        let (delivery_id, delivery_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT id, version FROM runtime_delivery_checkpoint
                WHERE action_id = 'action-stop-delivery'
                  AND delivery_kind = 'authorization_resolution'
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();

        let claim_prepare = prepare_envelope(&fixture, "action-stop-claim");
        service
            .prepare_action(&mut fixture.database, &claim_prepare)
            .unwrap();
        let claim_version: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT version FROM action_execution WHERE id = 'action-stop-claim'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        let dispatch_prepare = prepare_envelope(&fixture, "action-stop-dispatch");
        service
            .prepare_action(&mut fixture.database, &dispatch_prepare)
            .unwrap();
        let dispatch_version: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT version FROM action_execution WHERE id = 'action-stop-dispatch'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let dispatch_claim = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-stop-dispatch",
                    &fixture.camp_id,
                    "action-executor",
                    ClaimActionCommand {
                        action_id: "action-stop-dispatch".to_string(),
                        expected_version: dispatch_version,
                        lease_owner: "stop-dispatch-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: None,
                        authorization_delivery_lease_owner: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(dispatch_claim.result.status, CommandResultStatus::Accepted);
        let dispatch_attempt_id = dispatch_claim.result.payload["attemptId"]
            .as_str()
            .unwrap()
            .to_string();
        let dispatch_epoch = dispatch_claim.result.payload["actionExecutionEpoch"]
            .as_i64()
            .unwrap();

        let result_prepare = prepare_envelope(&fixture, "action-stop-result");
        service
            .prepare_action(&mut fixture.database, &result_prepare)
            .unwrap();
        let result_version: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT version FROM action_execution WHERE id = 'action-stop-result'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let result_claim = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-stop-result",
                    &fixture.camp_id,
                    "action-executor",
                    ClaimActionCommand {
                        action_id: "action-stop-result".to_string(),
                        expected_version: result_version,
                        lease_owner: "stop-result-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: None,
                        authorization_delivery_lease_owner: None,
                    },
                ),
            )
            .unwrap();
        let result_attempt_id = result_claim.result.payload["attemptId"]
            .as_str()
            .unwrap()
            .to_string();
        let result_epoch = result_claim.result.payload["actionExecutionEpoch"]
            .as_i64()
            .unwrap();
        let dispatch_started = service
            .mark_dispatch_started(
                &mut fixture.database,
                &system_envelope(
                    "mark-stop-result-dispatch",
                    &fixture.camp_id,
                    "action-executor",
                    MarkActionDispatchStartedCommand {
                        action_id: "action-stop-result".to_string(),
                        attempt_id: result_attempt_id.clone(),
                        action_execution_epoch: result_epoch,
                        lease_owner: "stop-result-owner".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(dispatch_started.result.status, CommandResultStatus::Applied);

        let now = chrono::Utc::now().to_rfc3339();
        fixture
            .database
            .connection()
            .execute(
                r#"
                UPDATE agent_run
                SET cancel_requested_at = ?2,
                    cancel_reason_code = 'user_requested_agent_run_stop',
                    version = version + 1, updated_at = ?2
                WHERE id = ?1
                "#,
                params![fixture.agent_run_id, now],
            )
            .unwrap();

        let prepare_after_stop_envelope = prepare_envelope(&fixture, "action-after-stop");
        let prepare_after_stop = service
            .prepare_action(&mut fixture.database, &prepare_after_stop_envelope)
            .unwrap();
        assert_eq!(
            prepare_after_stop.result.status,
            CommandResultStatus::Rejected
        );
        assert_eq!(prepare_after_stop.result.code, "action.stale_agent_run");

        let allow_after_stop = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "allow-after-stop",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: approval_id.clone(),
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(
            allow_after_stop.result.status,
            CommandResultStatus::Rejected
        );
        assert_eq!(
            allow_after_stop.result.code,
            "approval.agent_run_effects_fenced"
        );
        let deny_after_stop = service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "deny-after-stop",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: approval_id.clone(),
                        option_id: "decline".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(deny_after_stop.result.status, CommandResultStatus::Applied);
        let denied_state: (String, String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT approval.status, action_execution.status,
                       (SELECT COUNT(*) FROM runtime_delivery_checkpoint
                        WHERE action_id = action_execution.id)
                FROM approval
                JOIN action_execution ON action_execution.id = approval.action_id
                WHERE approval.id = ?1
                "#,
                [approval_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            denied_state,
            ("denied".to_string(), "not_executed".to_string(), 0)
        );

        let claim_after_stop = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-after-stop",
                    &fixture.camp_id,
                    "action-executor",
                    ClaimActionCommand {
                        action_id: "action-stop-claim".to_string(),
                        expected_version: claim_version,
                        lease_owner: "stop-claim-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: None,
                        authorization_delivery_lease_owner: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(
            claim_after_stop.result.status,
            CommandResultStatus::Rejected
        );
        assert_eq!(
            claim_after_stop.result.code,
            "action.agent_run_effects_fenced"
        );

        let dispatch_after_stop = service
            .mark_dispatch_started(
                &mut fixture.database,
                &system_envelope(
                    "dispatch-after-stop",
                    &fixture.camp_id,
                    "action-executor",
                    MarkActionDispatchStartedCommand {
                        action_id: "action-stop-dispatch".to_string(),
                        attempt_id: dispatch_attempt_id,
                        action_execution_epoch: dispatch_epoch,
                        lease_owner: "stop-dispatch-owner".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(
            dispatch_after_stop.result.status,
            CommandResultStatus::Rejected
        );
        assert_eq!(dispatch_after_stop.result.code, "action.attempt_fenced");

        let candidates = service
            .list_runtime_delivery_candidates(&fixture.database, 100)
            .unwrap();
        assert!(
            candidates
                .iter()
                .all(|candidate| candidate.delivery_id != delivery_id)
        );
        let acquire_after_stop = service
            .acquire_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "acquire-after-stop",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcquireRuntimeDeliveryCommand {
                        delivery_id,
                        expected_version: delivery_version,
                        lease_owner: "stop-delivery-owner".to_string(),
                        lease_seconds: 30,
                    },
                ),
            )
            .unwrap();
        assert_eq!(
            acquire_after_stop.result.status,
            CommandResultStatus::Rejected
        );
        assert_eq!(
            acquire_after_stop.result.code,
            "runtime_delivery.target_fenced"
        );

        let recorded_result = service
            .record_result(
                &mut fixture.database,
                &system_envelope(
                    "record-result-after-stop",
                    &fixture.camp_id,
                    "action-executor",
                    RecordActionResultCommand {
                        action_id: "action-stop-result".to_string(),
                        attempt_id: result_attempt_id,
                        action_execution_epoch: result_epoch,
                        outcome: ActionResultOutcome::Succeeded,
                        result_code: "exit_0".to_string(),
                        result_summary: "Effect completed before cancellation".to_string(),
                        result_data: json!({ "exitCode": 0 }),
                        effect_disposition: "complete".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(recorded_result.result.status, CommandResultStatus::Applied);

        let observed_after_stop = service
            .record_observed_action(
                &mut fixture.database,
                &CommandEnvelope {
                    command_id: "observe-after-stop".to_string(),
                    actor: ActorRef::Agent {
                        agent_id: "agent_2".to_string(),
                        source_agent_run_id: fixture.agent_run_id.clone(),
                    },
                    camp_id: Some(fixture.camp_id.clone()),
                    expected_versions: Vec::new(),
                    execution_epoch: Some(1),
                    payload: RecordObservedActionCommand {
                        action_id: "action-observed-after-stop".to_string(),
                        native_action_id: "native-observed-after-stop".to_string(),
                        native_kind: "edit".to_string(),
                        observation_digest: "sha256:observed-after-stop".to_string(),
                        outcome: ActionResultOutcome::Succeeded,
                        result_code: "observed_complete".to_string(),
                        result_summary: "Observed effect completed before stop".to_string(),
                        result_data: json!({}),
                        effect_disposition: "complete".to_string(),
                    },
                },
            )
            .unwrap();
        assert_eq!(
            observed_after_stop.result.status,
            CommandResultStatus::Applied
        );

        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn restart_preserves_intercepted_approvals_and_authorization_deliveries() {
        let mut fixture = fixture("ask");
        require_install_dependency_approval(&mut fixture);
        let service = ActionSafetyService::default();
        for (action_id, item_id) in [
            ("action-awaiting-user", "item-awaiting-user"),
            ("action-awaiting-runtime", "item-awaiting-runtime"),
        ] {
            let prepare = intercepted_prepare_envelope(&fixture, action_id, item_id);
            service
                .prepare_action(&mut fixture.database, &prepare)
                .unwrap();
        }
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT id, version FROM approval
                WHERE action_id = 'action-awaiting-runtime'
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-before-restart",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: approval_id.clone(),
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        fixture
            .database
            .connection()
            .execute(
                "UPDATE runtime_delivery_checkpoint SET status = 'delivering', lease_owner = 'runtime-adapter:test', lease_expires_at = '2999-01-01T00:00:00Z' WHERE action_id = 'action-awaiting-runtime'",
                [],
            )
            .unwrap();
        let directory = fixture.directory.clone();
        drop(fixture.database);

        let mut reopened = Database::open(&directory).unwrap();
        let recovery = reopened.prepare_v2_recovery().unwrap();
        assert_eq!(recovery.deliveries_returned_to_pending, 1);
        assert_eq!(recovery.intercepted_actions_failed_closed, 0);
        assert_eq!(recovery.action_approvals_cancelled, 0);
        assert_eq!(recovery.authorization_deliveries_failed_closed, 0);
        let states = {
            let mut statement = reopened
                .connection()
                .prepare(
                    r#"
                    SELECT action_execution.id, action_execution.status,
                           COALESCE(action_execution.not_executed_reason, ''), approval.status
                    FROM action_execution
                    JOIN approval ON approval.action_id = action_execution.id
                    WHERE action_execution.id IN (
                        'action-awaiting-user', 'action-awaiting-runtime'
                    )
                    ORDER BY action_execution.id
                    "#,
                )
                .unwrap();
            statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(
            states,
            vec![
                (
                    "action-awaiting-runtime".to_string(),
                    "prepared".to_string(),
                    "".to_string(),
                    "approved".to_string(),
                ),
                (
                    "action-awaiting-user".to_string(),
                    "prepared".to_string(),
                    "".to_string(),
                    "pending".to_string(),
                ),
            ]
        );
        let checkpoint_status: String = reopened
            .connection()
            .query_row(
                "SELECT status FROM runtime_delivery_checkpoint WHERE action_id = 'action-awaiting-runtime'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(checkpoint_status, "pending");
        let replayed = service
            .resolve_approval(
                &mut reopened,
                &user_envelope(
                    "approve-before-restart-retry",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(replayed.result.status, CommandResultStatus::Applied);
        assert_eq!(replayed.result.payload["replayed"], true);
        let checkpoint_count: i64 = reopened
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM runtime_delivery_checkpoint WHERE action_id = 'action-awaiting-runtime'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(checkpoint_count, 1);
        let (pending_approval_id, pending_approval_version): (String, i64) = reopened
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-awaiting-user'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let answered_after_restart = service
            .resolve_approval(
                &mut reopened,
                &user_envelope(
                    "approve-after-restart",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id: pending_approval_id,
                        option_id: "accept".to_string(),
                        expected_version: pending_approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        assert_eq!(
            answered_after_restart.result.status,
            CommandResultStatus::Applied
        );
        assert_eq!(
            answered_after_restart.result.payload["replayed"],
            Value::Null
        );
        let pending_checkpoint_count: i64 = reopened
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM runtime_delivery_checkpoint WHERE action_id = 'action-awaiting-user'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pending_checkpoint_count, 1);
        let second = reopened.prepare_v2_recovery().unwrap();
        assert_eq!(second.intercepted_actions_failed_closed, 0);
        assert_eq!(second.action_approvals_cancelled, 0);
        assert_eq!(second.authorization_deliveries_failed_closed, 0);
        drop(reopened);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn runtime_loss_closes_an_unanswered_intercepted_request_and_fails_the_run() {
        let mut fixture = fixture("ask");
        require_install_dependency_approval(&mut fixture);
        // A native intercepted request follows accepted task input.
        crate::test_support::insert_test_runtime_input(
            &fixture.database,
            &fixture.agent_run_id,
            1,
            "accepted",
        );
        let service = ActionSafetyService::default();
        let prepare = intercepted_prepare_envelope(&fixture, "action-runtime-lost", "request-1");
        service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        let run_version: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT version FROM agent_run WHERE id = ?1",
                [&fixture.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        let reconciled = service
            .reconcile_runtime_loss(
                &mut fixture.database,
                &system_envelope(
                    "reconcile-runtime-loss",
                    &fixture.camp_id,
                    "runtime-recovery-coordinator",
                    ReconcileRuntimeLossCommand {
                        failure: None,
                        agent_run_id: fixture.agent_run_id.clone(),
                        expected_version: run_version,
                        execution_epoch: 1,
                        reason: "host_exited".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(reconciled.result.status, CommandResultStatus::Applied);
        let state: (String, String, String, Option<String>, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT action_execution.status, action_execution.not_executed_reason,
                       approval.status, agent_run.wait_reason,
                       agent_run.runtime_recovery_required
                FROM action_execution
                JOIN approval ON approval.action_id = action_execution.id
                JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                WHERE action_execution.id = 'action-runtime-lost'
                "#,
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            state,
            (
                "not_executed".to_string(),
                "runtime_request_lost".to_string(),
                "cancelled".to_string(),
                None,
                0,
            )
        );
        let run: (String, String, bool) = fixture.database.connection().query_row(
            "SELECT status, last_error_code, cancel_acknowledged_at IS NULL FROM agent_run WHERE id = ?1",
            [&fixture.agent_run_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(
            run,
            (
                "failed".into(),
                "accepted_input_outcome_unknown".into(),
                true
            )
        );
        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn runtime_loss_marks_a_dispatched_intercepted_action_unknown() {
        let mut fixture = fixture("allow");
        require_install_dependency_approval(&mut fixture);
        // A native intercepted request follows accepted task input.
        crate::test_support::insert_test_runtime_input(
            &fixture.database,
            &fixture.agent_run_id,
            1,
            "accepted",
        );
        let service = ActionSafetyService::default();
        let prepare = intercepted_prepare_envelope(&fixture, "action-runtime-unknown", "request-2");
        service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-runtime-unknown'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-runtime-unknown",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        let (action_version, delivery_id, delivery_version): (i64, String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT action_execution.version, runtime_delivery_checkpoint.id,
                       runtime_delivery_checkpoint.version
                FROM action_execution
                JOIN runtime_delivery_checkpoint
                  ON runtime_delivery_checkpoint.action_id = action_execution.id
                WHERE action_execution.id = 'action-runtime-unknown'
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        service
            .acquire_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "acquire-runtime-unknown",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcquireRuntimeDeliveryCommand {
                        delivery_id: delivery_id.clone(),
                        expected_version: delivery_version,
                        lease_owner: "delivery-owner".to_string(),
                        lease_seconds: 30,
                    },
                ),
            )
            .unwrap();
        let claimed = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-runtime-unknown",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    ClaimActionCommand {
                        action_id: "action-runtime-unknown".to_string(),
                        expected_version: action_version,
                        lease_owner: "action-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: Some(delivery_id),
                        authorization_delivery_lease_owner: Some("delivery-owner".to_string()),
                    },
                ),
            )
            .unwrap();
        let attempt_id = claimed.result.payload["attemptId"]
            .as_str()
            .unwrap()
            .to_string();
        let action_execution_epoch = claimed.result.payload["actionExecutionEpoch"]
            .as_i64()
            .unwrap();
        service
            .mark_dispatch_started(
                &mut fixture.database,
                &system_envelope(
                    "dispatch-runtime-unknown",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    MarkActionDispatchStartedCommand {
                        action_id: "action-runtime-unknown".to_string(),
                        attempt_id,
                        action_execution_epoch,
                        lease_owner: "action-owner".to_string(),
                    },
                ),
            )
            .unwrap();
        let run_version: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT version FROM agent_run WHERE id = ?1",
                [&fixture.agent_run_id],
                |row| row.get(0),
            )
            .unwrap();
        service
            .reconcile_runtime_loss(
                &mut fixture.database,
                &system_envelope(
                    "reconcile-runtime-unknown",
                    &fixture.camp_id,
                    "runtime-recovery-coordinator",
                    ReconcileRuntimeLossCommand {
                        failure: None,
                        agent_run_id: fixture.agent_run_id.clone(),
                        expected_version: run_version,
                        execution_epoch: 1,
                        reason: "host_exited".to_string(),
                    },
                ),
            )
            .unwrap();
        let state: (String, String, String, Option<String>, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT action_execution.status, action_attempt.outcome,
                       runtime_delivery_checkpoint.status, agent_run.wait_reason,
                       agent_run.runtime_recovery_required
                FROM action_execution
                JOIN action_attempt ON action_attempt.action_id = action_execution.id
                JOIN runtime_delivery_checkpoint
                  ON runtime_delivery_checkpoint.action_id = action_execution.id
                JOIN agent_run ON agent_run.id = action_execution.agent_run_id
                WHERE action_execution.id = 'action-runtime-unknown'
                "#,
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            state,
            (
                "unknown".to_string(),
                "unknown".to_string(),
                "safely_closed".to_string(),
                None,
                0,
            )
        );
        let run: (String, String, bool) = fixture.database.connection().query_row(
            "SELECT status, last_error_code, cancel_acknowledged_at IS NULL FROM agent_run WHERE id = ?1",
            [&fixture.agent_run_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(
            run,
            (
                "failed".into(),
                "accepted_input_outcome_unknown".into(),
                true
            )
        );
        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    fn native_request_resolution_is_the_exact_authorization_delivery_ack() {
        let mut fixture = fixture("allow");
        require_install_dependency_approval(&mut fixture);
        let service = ActionSafetyService::default();
        let prepare =
            intercepted_prepare_envelope(&fixture, "action-request-resolved", "request-resolved");
        service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        let (approval_id, approval_version): (String, i64) = fixture
            .database
            .connection()
            .query_row(
                "SELECT id, version FROM approval WHERE action_id = 'action-request-resolved'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        service
            .resolve_approval(
                &mut fixture.database,
                &user_envelope(
                    "approve-request-resolved",
                    Some(&fixture.camp_id),
                    ResolveActionApprovalCommand {
                        approval_id,
                        option_id: "accept".to_string(),
                        expected_version: approval_version,
                        reason: None,
                    },
                ),
            )
            .unwrap();
        let (action_version, delivery_id, delivery_version): (i64, String, i64) = fixture
            .database
            .connection()
            .query_row(
                r#"
                SELECT action_execution.version, runtime_delivery_checkpoint.id,
                       runtime_delivery_checkpoint.version
                FROM action_execution
                JOIN runtime_delivery_checkpoint
                  ON runtime_delivery_checkpoint.action_id = action_execution.id
                WHERE action_execution.id = 'action-request-resolved'
                "#,
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        service
            .acquire_runtime_delivery(
                &mut fixture.database,
                &system_envelope(
                    "acquire-request-resolved",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    AcquireRuntimeDeliveryCommand {
                        delivery_id: delivery_id.clone(),
                        expected_version: delivery_version,
                        lease_owner: "delivery-owner".to_string(),
                        lease_seconds: 30,
                    },
                ),
            )
            .unwrap();
        let claimed = service
            .claim_action(
                &mut fixture.database,
                &system_envelope(
                    "claim-request-resolved",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    ClaimActionCommand {
                        action_id: "action-request-resolved".to_string(),
                        expected_version: action_version,
                        lease_owner: "action-owner".to_string(),
                        lease_seconds: 30,
                        authorization_delivery_id: Some(delivery_id.clone()),
                        authorization_delivery_lease_owner: Some("delivery-owner".to_string()),
                    },
                ),
            )
            .unwrap();
        assert_eq!(claimed.result.status, CommandResultStatus::Accepted);
        let attempt_id = claimed.result.payload["attemptId"].as_str().unwrap();
        let action_epoch = claimed.result.payload["actionExecutionEpoch"]
            .as_i64()
            .unwrap();
        let dispatched = service
            .mark_dispatch_started(
                &mut fixture.database,
                &system_envelope(
                    "dispatch-request-resolved",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    MarkActionDispatchStartedCommand {
                        action_id: "action-request-resolved".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        lease_owner: "action-owner".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(dispatched.result.status, CommandResultStatus::Applied);
        let confirmed = service
            .confirm_runtime_request_resolved(
                &mut fixture.database,
                &system_envelope(
                    "confirm-request-resolved",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    ConfirmRuntimeRequestResolvedCommand {
                        agent_run_id: fixture.agent_run_id.clone(),
                        execution_epoch: 1,
                        native_thread_id: "thread-1".to_string(),
                        native_request_id: json!("request-resolved"),
                    },
                ),
            )
            .unwrap();
        assert_eq!(confirmed.result.status, CommandResultStatus::Applied);
        // Native resolution acknowledges authorization, not the still-running command.
        let state = |db: &Database| -> (String, String, String) {
            db.connection()
                .query_row(
                    r#"
                    SELECT d.status, r.status, a.status
                    FROM runtime_delivery_checkpoint d
                    JOIN agent_run r ON r.id = d.agent_run_id
                    JOIN action_execution a ON a.id = d.action_id
                    WHERE d.id = ?1
                    "#,
                    [&delivery_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap()
        };
        assert_eq!(
            state(&fixture.database),
            ("acked".into(), "waiting".into(), "executing".into())
        );
        let recorded = service
            .record_result(
                &mut fixture.database,
                &system_envelope(
                    "record-request-resolved",
                    &fixture.camp_id,
                    "runtime-adapter:codex",
                    RecordActionResultCommand {
                        action_id: "action-request-resolved".to_string(),
                        attempt_id: attempt_id.to_string(),
                        action_execution_epoch: action_epoch,
                        outcome: ActionResultOutcome::Succeeded,
                        result_code: "command_exit_0".to_string(),
                        result_summary: "Intercepted command completed".to_string(),
                        result_data: json!({ "exitCode": 0 }),
                        effect_disposition: "complete".to_string(),
                    },
                ),
            )
            .unwrap();
        assert_eq!(recorded.result.status, CommandResultStatus::Applied);
        assert_eq!(
            state(&fixture.database),
            ("acked".into(), "running".into(), "succeeded".into())
        );
        // The same native-resolution transaction must close an unanswered
        // request and attribute cancellation to its actual Runtime adapter.
        for component in ["runtime-adapter:codex", "runtime-adapter:claude-code-cli"] {
            let action_id = format!("action-pending-{component}");
            let request_id = format!("request-pending-{component}");
            let prepare = intercepted_prepare_envelope(&fixture, &action_id, &request_id);
            service
                .prepare_action(&mut fixture.database, &prepare)
                .unwrap();
            let confirmed = service
                .confirm_runtime_request_resolved(
                    &mut fixture.database,
                    &system_envelope(
                        &format!("confirm-{request_id}"),
                        &fixture.camp_id,
                        component,
                        ConfirmRuntimeRequestResolvedCommand {
                            agent_run_id: fixture.agent_run_id.clone(),
                            execution_epoch: 1,
                            native_thread_id: "thread-1".to_string(),
                            native_request_id: json!(request_id),
                        },
                    ),
                )
                .unwrap();
            assert_eq!(confirmed.result.status, CommandResultStatus::Applied);
            let state: (String, String, String) = fixture
                .database
                .connection()
                .query_row(
                    "SELECT action_execution.status, approval.status, approval.resolved_by_id
                     FROM action_execution JOIN approval ON approval.action_id = action_execution.id
                     WHERE action_execution.id = ?1",
                    [&action_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(
                state,
                ("not_executed".into(), "cancelled".into(), component.into())
            );
        }
        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn deny_policy_records_not_executed_without_creating_approval() {
        let mut fixture = fixture("deny");
        let service = ActionSafetyService::default();
        let prepare = prepare_envelope(&fixture, "action-denied");
        let result = service
            .prepare_action(&mut fixture.database, &prepare)
            .unwrap();
        assert_eq!(result.result.payload["status"], "not_executed");
        let approvals: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM approval WHERE action_id = 'action-denied'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(approvals, 0);
        drop(fixture.database);
        std::fs::remove_dir_all(fixture.directory).unwrap();
    }

    #[test]
    fn unknown_action_is_not_replayed_and_only_reconciler_can_settle_it() {
        for background in [false, true] {
            let mut fixture = fixture("allow");
            let service = ActionSafetyService::default();
            let prepare = prepare_envelope(&fixture, "action-unknown");
            service
                .prepare_action(&mut fixture.database, &prepare)
                .unwrap();
            let claimed = service
                .claim_action(
                    &mut fixture.database,
                    &system_envelope(
                        "claim-unknown-action",
                        &fixture.camp_id,
                        "action-executor",
                        ClaimActionCommand {
                            action_id: "action-unknown".to_string(),
                            expected_version: 1,
                            lease_owner: "executor-unknown".to_string(),
                            lease_seconds: 30,
                            authorization_delivery_id: None,
                            authorization_delivery_lease_owner: None,
                        },
                    ),
                )
                .unwrap();
            let attempt_id = claimed.result.payload["attemptId"]
                .as_str()
                .unwrap()
                .to_string();
            let action_epoch = claimed.result.payload["actionExecutionEpoch"]
                .as_i64()
                .unwrap();
            service
                .mark_dispatch_started(
                    &mut fixture.database,
                    &system_envelope(
                        "dispatch-unknown-action",
                        &fixture.camp_id,
                        "action-executor",
                        MarkActionDispatchStartedCommand {
                            action_id: "action-unknown".to_string(),
                            attempt_id: attempt_id.clone(),
                            action_execution_epoch: action_epoch,
                            lease_owner: "executor-unknown".to_string(),
                        },
                    ),
                )
                .unwrap();
            service
                .record_result(
                    &mut fixture.database,
                    &system_envelope(
                        "record-unknown-action",
                        &fixture.camp_id,
                        "action-executor",
                        RecordActionResultCommand {
                            action_id: "action-unknown".to_string(),
                            attempt_id: attempt_id.clone(),
                            action_execution_epoch: action_epoch,
                            outcome: ActionResultOutcome::Unknown,
                            result_code: "connection_lost".to_string(),
                            result_summary: "Dispatch may have completed".to_string(),
                            result_data: json!({}),
                            effect_disposition: "unknown".to_string(),
                        },
                    ),
                )
                .unwrap();
            let version: i64 = fixture
            .database
            .connection()
            .query_row(
                "SELECT version FROM action_execution WHERE id = 'action-unknown' AND status = 'unknown'",
                [],
                |row| row.get(0),
            )
            .unwrap();
            let replay_attempt = service
                .claim_action(
                    &mut fixture.database,
                    &system_envelope(
                        "replay-unknown-action",
                        &fixture.camp_id,
                        "action-executor",
                        ClaimActionCommand {
                            action_id: "action-unknown".to_string(),
                            expected_version: version,
                            lease_owner: "executor-replay".to_string(),
                            lease_seconds: 30,
                            authorization_delivery_id: None,
                            authorization_delivery_lease_owner: None,
                        },
                    ),
                )
                .unwrap();
            assert_eq!(replay_attempt.result.status, CommandResultStatus::Rejected);
            if background {
                fixture.database.connection().execute("UPDATE action_execution SET control_mode = 'intercepted', native_item_id = 'background-tool' WHERE id = 'action-unknown'", []).unwrap();
                fixture
                    .database
                    .connection()
                    .execute(
                        "UPDATE agent_run SET runtime_adapter_kind = 'zcode-app' WHERE id = ?1",
                        [&fixture.agent_run_id],
                    )
                    .unwrap();
                let rejected = service
                    .record_result(
                        &mut fixture.database,
                        &system_envelope(
                            "unproven-background-result",
                            &fixture.camp_id,
                            "runtime-adapter:zcode-app",
                            RecordActionResultCommand {
                                action_id: "action-unknown".to_string(),
                                attempt_id: attempt_id.clone(),
                                action_execution_epoch: action_epoch,
                                outcome: ActionResultOutcome::Succeeded,
                                result_code: "unproven".to_string(),
                                result_summary: "No native exit yet".to_string(),
                                result_data: json!({}),
                                effect_disposition: "complete".to_string(),
                            },
                        ),
                    )
                    .unwrap();
                assert_eq!(rejected.result.code, "action.attempt_fenced");
                fixture.database.connection().execute(r#"INSERT INTO agent_run_execution_evidence(id, agent_run_id, execution_epoch, sequence, event_type, kind, phase, payload_preview_json, content_byte_count, is_truncated, occurred_at)
                VALUES ('background-ended', ?1, 1, 100000, 'runtime.action', 'command', 'completed', '{"zcodeBackground":{"toolCallId":"background-tool","status":"completed"}}', 0, 0, '2026-09-10T00:00:00Z')"#, [&fixture.agent_run_id]).unwrap();
            }
            let reconciled = service
                .record_result(
                    &mut fixture.database,
                    &system_envelope(
                        "reconcile-unknown-action",
                        &fixture.camp_id,
                        if background {
                            "runtime-adapter:zcode-app"
                        } else {
                            "action-reconciler"
                        },
                        RecordActionResultCommand {
                            action_id: "action-unknown".to_string(),
                            attempt_id,
                            action_execution_epoch: action_epoch,
                            outcome: ActionResultOutcome::Succeeded,
                            result_code: "verified_complete".to_string(),
                            result_summary: "External state confirms completion".to_string(),
                            result_data: json!({ "verified": true }),
                            effect_disposition: "complete".to_string(),
                        },
                    ),
                )
                .unwrap();
            assert_eq!(reconciled.result.status, CommandResultStatus::Applied);
            assert_eq!(reconciled.result.payload["status"], "succeeded");
            drop(fixture.database);
            std::fs::remove_dir_all(fixture.directory).unwrap();
        }
    }

    #[cfg(feature = "slow-tests")]
    fn restart_distinguishes_not_dispatched_from_unknown_effects() {
        let mut fixture = fixture("allow");
        let service = ActionSafetyService::default();
        for action_id in ["action-before-dispatch", "action-after-dispatch"] {
            let prepare = prepare_envelope(&fixture, action_id);
            service
                .prepare_action(&mut fixture.database, &prepare)
                .unwrap();
            let claimed = service
                .claim_action(
                    &mut fixture.database,
                    &system_envelope(
                        &format!("claim-{action_id}"),
                        &fixture.camp_id,
                        "action-executor",
                        ClaimActionCommand {
                            action_id: action_id.to_string(),
                            expected_version: 1,
                            lease_owner: format!("executor-{action_id}"),
                            lease_seconds: 300,
                            authorization_delivery_id: None,
                            authorization_delivery_lease_owner: None,
                        },
                    ),
                )
                .unwrap();
            if action_id == "action-after-dispatch" {
                service
                    .mark_dispatch_started(
                        &mut fixture.database,
                        &system_envelope(
                            "mark-after-dispatch",
                            &fixture.camp_id,
                            "action-executor",
                            MarkActionDispatchStartedCommand {
                                action_id: action_id.to_string(),
                                attempt_id: claimed.result.payload["attemptId"]
                                    .as_str()
                                    .unwrap()
                                    .to_string(),
                                action_execution_epoch:
                                    claimed.result.payload["actionExecutionEpoch"]
                                        .as_i64()
                                        .unwrap(),
                                lease_owner: format!("executor-{action_id}"),
                            },
                        ),
                    )
                    .unwrap();
            }
        }
        let directory = fixture.directory.clone();
        let run_id = fixture.agent_run_id.clone();
        drop(fixture.database);

        let mut reopened = Database::open(&directory).unwrap();
        let recovery = reopened.prepare_v2_recovery().unwrap();
        assert_eq!(recovery.actions_returned_to_prepared, 1);
        assert_eq!(recovery.actions_marked_unknown, 1);
        let states = {
            let mut statement = reopened
                .connection()
                .prepare("SELECT id, status FROM action_execution ORDER BY id")
                .unwrap();
            statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(
            states,
            vec![
                ("action-after-dispatch".to_string(), "unknown".to_string()),
                ("action-before-dispatch".to_string(), "prepared".to_string()),
            ]
        );
        let run_state: (String, String) = reopened
            .connection()
            .query_row(
                "SELECT status, wait_reason FROM agent_run WHERE id = ?1",
                [&run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            run_state,
            ("waiting".to_string(), "unknown_action_outcome".to_string())
        );
        let second_recovery = reopened.prepare_v2_recovery().unwrap();
        assert_eq!(second_recovery.actions_marked_unknown, 0);
        assert_eq!(second_recovery.actions_returned_to_prepared, 0);
        drop(reopened);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(feature = "slow-tests")]
    mod slow_tests {
        #[test]
        fn observed_terminal_action_is_a_single_degraded_audit_fact() {
            super::observed_terminal_action_is_a_single_degraded_audit_fact();
        }

        #[test]
        fn runtime_managed_request_bypasses_legacy_capability_policy_and_workspace_scope() {
            super::runtime_managed_request_bypasses_legacy_capability_policy_and_workspace_scope();
        }

        #[test]
        fn legacy_run_keeps_its_core_capability_gate_for_the_same_intercepted_request() {
            super::legacy_run_keeps_its_core_capability_gate_for_the_same_intercepted_request();
        }

        #[test]
        fn expired_runtime_managed_approval_delivers_the_frozen_safe_native_response() {
            super::expired_runtime_managed_approval_delivers_the_frozen_safe_native_response();
        }

        #[test]
        fn approval_authorizes_but_does_not_complete_the_action() {
            super::approval_authorizes_but_does_not_complete_the_action();
        }

        #[test]
        fn runtime_loss_closes_an_unanswered_intercepted_request_and_fails_the_run() {
            super::runtime_loss_closes_an_unanswered_intercepted_request_and_fails_the_run();
        }

        #[test]
        fn runtime_loss_marks_a_dispatched_intercepted_action_unknown() {
            super::runtime_loss_marks_a_dispatched_intercepted_action_unknown();
        }

        #[test]
        fn native_request_resolution_is_the_exact_authorization_delivery_ack() {
            super::native_request_resolution_is_the_exact_authorization_delivery_ack();
        }

        #[test]
        fn restart_distinguishes_not_dispatched_from_unknown_effects() {
            super::restart_distinguishes_not_dispatched_from_unknown_effects();
        }

        #[test]
        fn cancel_requested_run_fences_new_action_effects_without_dropping_observations() {
            super::cancel_requested_run_fences_new_action_effects_without_dropping_observations();
        }
    }
}
