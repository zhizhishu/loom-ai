use std::{
    cmp::Ordering as EpochOrdering,
    collections::HashMap,
    fs::File,
    io::{BufRead as _, BufReader as StdBufReader, Read as _},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

#[cfg(not(windows))]
use std::{fs::OpenOptions, io::Write as _};

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use loom_core::{
    agent_profile::{AdapterKind, FrozenAgentRuntimeConfig, PiPurgeMode, PiPurgeSelection},
    agent_runtime_adapter::{
        AdapterRuntimeProjection, AdapterRuntimeResolutionInput, AgentRuntimeAdapter,
        AgentRuntimeAdapterRegistry, McpProjectionCapability, PI_RUNTIME_DEFAULT_MODEL_ID,
        SkillDiscoveryCapability,
    },
    command::canonical_json_digest,
    context::PreparedSessionBootstrap,
    managed_process::{
        ManagedProcessLaunchSpec, ManagedProcessPurpose, ManagedStdinPolicy,
        ManagedWindowsArgvDialect,
    },
    runtime_compaction_display::{
        RUNTIME_COMPACTION_DISPLAY_EVENT, RuntimeCompactionCompletionEvidence,
        RuntimeCompactionDisplayEvent, RuntimeCompactionDisplayPhase,
        RuntimeCompactionTokenSnapshot,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
// `optional()` on `query_row`: a dialog row legitimately may not exist yet.
use rusqlite::OptionalExtension as _;
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::Command,
    sync::{Mutex, RwLock, mpsc, oneshot},
    time::timeout,
};
use url::Url;

use crate::{
    acp::CompletedAcpAction,
    builtin_tool_runtime::{BuiltinToolProcessConfig, BuiltinToolProcessConfigFactory},
    builtin_tool_transport::LOOM_ATTACHMENT_OUTPUT_DIR_ENV,
    loom::LiveClaim,
    runtime_fleet::{
        AgentRuntimeFleetManager, FleetAcquireRequest, FleetReleaseDisposition,
        RuntimeCompatibilityKey, RuntimeProcessHost,
    },
    runtime_process::{
        RemoteRuntimeLaunch, RuntimeProcess, RuntimeStderr, RuntimeStdin, RuntimeStdout,
    },
};

use super::subagent::{SUBAGENT_STOP_BUDGET, SubagentAbortReason, SubagentGate};
use super::{
    LOOM_GRANT_REISSUE_COMMAND, PI_COMMAND_TIMEOUT, PI_HOST_EXTENSION_VERSION, PI_LOOM_TOOL_NAME,
    PI_MAX_INBOUND_RECORD_BYTES, PI_MAX_OUTBOUND_RECORD_BYTES, PI_PROTOCOL_VERSION,
    PiFileAccessMode, PiFileGrant, PiIncoming, PiTransportFailure, REMOTE_GRANT_REFRESH_BUDGET,
    REMOTE_LIVENESS_PROBE_INTERVAL, assistant_message_text, completed_action,
    mode_from_permissions, now_epoch_ms, read_jsonl_record, value_id,
};

const MANAGED_HOST_EXTENSION: &str = include_str!("managed-host.ts");
pub(crate) const QUESTION_EXTENSION: &str = include_str!("adapted/ask-user-question.mjs");
pub(crate) const QUESTION_GUARD: &str = include_str!("question-guard.mjs");
const QUESTION_EXTENSION_NAME: &str = "ask-user-question.mjs";
const QUESTION_GUARD_NAME: &str = "question-guard.mjs";
const MANAGED_PURGE_ADAPTER: &str =
    include_str!("../../../../scripts/loom-v2-pi-purge-extension.ts");
const PI_PURGE_SOURCE_SHA256: &str =
    "983a3c3cc3011928a33805d84414060729fd2aa81822bc7ba94008943a65d71d";
const MANAGED_PI_HOOK_EXTENSION: &str = include_str!("managed-pi-hook.ts");
const MAX_PI_HOOK_RECEIPTS_BYTES: u64 = 8 * 1024 * 1024;

struct PreparedPiHook {
    extension_path: PathBuf,
    snapshot_path: PathBuf,
    snapshot_sha256: String,
    receipts_path: PathBuf,
}

struct StagedPiHook {
    agent_run_id: String,
    execution_epoch: i64,
    snapshot_digest: String,
    receipts_path: PathBuf,
}

/// Materialise only the frozen Run's reviewed Pi Hook rule file into a fresh
/// Host-private subdirectory. Never touches the workspace or global Pi config.
fn stage_pi_hook(
    launch: &PiHostLaunch<'_>,
    config_root: &Path,
    grant_present: bool,
) -> Result<Option<PreparedPiHook>> {
    let Some(pi_hook) = launch.pi_hook else {
        return Ok(None);
    };
    anyhow::ensure!(grant_present, "pi_hook_requires_core_file_grant");
    anyhow::ensure!(
        pi_hook.agent_run_id == launch.initial_binding.agent_run_id
            && pi_hook.execution_epoch == launch.initial_binding.execution_epoch,
        "pi_hook_run_binding_mismatch"
    );
    let hook_dir = config_root.join("pi-hook");
    create_private_directory(&hook_dir)?;
    let extension_path = hook_dir.join("managed-pi-hook.ts");
    let snapshot_path = hook_dir.join("snapshot.json");
    let receipts_path = hook_dir.join("receipts.jsonl");
    write_private_file(&extension_path, MANAGED_PI_HOOK_EXTENSION.as_bytes())?;
    let snapshot_bytes = serde_json::to_vec(pi_hook)?;
    let snapshot_sha256 = format!("{:x}", Sha256::digest(&snapshot_bytes));
    write_private_file(&snapshot_path, &snapshot_bytes)?;
    Ok(Some(PreparedPiHook {
        extension_path,
        snapshot_path,
        snapshot_sha256,
        receipts_path,
    }))
}

fn read_pi_hook_receipts(hook: &StagedPiHook, expected_session_id: &str) -> Result<Vec<Value>> {
    let metadata = match std::fs::symlink_metadata(&hook.receipts_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "pi_hook_receipt_invalid_file"
    );
    anyhow::ensure!(
        metadata.len() <= MAX_PI_HOOK_RECEIPTS_BYTES,
        "pi_hook_receipt_oversized"
    );
    let content = std::fs::read_to_string(&hook.receipts_path)?;
    let mut receipts = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let record: Value =
            serde_json::from_str(trimmed).context("pi_hook_receipt_json_invalid")?;
        if record.get("kind").and_then(Value::as_str) == Some("ready") {
            let object = record.as_object().context("pi_hook_ready_not_object")?;
            anyhow::ensure!(
                object.len() == 5
                    && record.get("sessionId").and_then(Value::as_str) == Some(expected_session_id)
                    && record.get("agentRunId").and_then(Value::as_str)
                        == Some(hook.agent_run_id.as_str())
                    && record.get("executionEpoch").and_then(Value::as_i64)
                        == Some(hook.execution_epoch)
                    && record.get("snapshotDigest").and_then(Value::as_str)
                        == Some(hook.snapshot_digest.as_str()),
                "pi_hook_ready_receipt_mismatch"
            );
            continue;
        }
        receipts.push(record);
    }
    Ok(receipts)
}

struct PreparedPiPurge {
    adapter_path: PathBuf,
    binding_path: PathBuf,
    receipt_path: PathBuf,
}

/// Materialise only the frozen Run's selected Persona, after the native file
/// grant is available. Never infer an opt-in from global Pi configuration.
fn stage_pi_purge(
    launch: &PiHostLaunch<'_>,
    config_root: &Path,
    grant_present: bool,
) -> Result<Option<PreparedPiPurge>> {
    let Some(selection) = launch.pi_purge else {
        return Ok(None);
    };
    if selection.mode == PiPurgeMode::Off {
        return Ok(None);
    }
    anyhow::ensure!(grant_present, "pi_purge_requires_core_file_grant");
    anyhow::ensure!(
        selection.mode == PiPurgeMode::Append
            && !selection.persona.trim().is_empty()
            && selection.persona.len() <= 16 * 1024
            && !selection.persona.contains('\0'),
        "pi_purge_persona_invalid"
    );
    let runtime_root = launch
        .executable
        .parent()
        .and_then(Path::parent)
        .context("pi_purge_bundled_runtime_root_missing")?;
    let upstream_path = runtime_root
        .join("extensions")
        .join("pi-purge")
        .join("upstream")
        .join("extensions")
        .join("pi-purge.ts");
    let metadata =
        std::fs::symlink_metadata(&upstream_path).context("pi_purge_pinned_source_not_packaged")?;
    anyhow::ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "pi_purge_pinned_source_not_regular"
    );
    anyhow::ensure!(
        metadata.len() <= 256 * 1024,
        "pi_purge_pinned_source_oversized"
    );
    let bytes = std::fs::read(&upstream_path)?;
    let digest = format!("{:x}", Sha256::digest(&bytes));
    anyhow::ensure!(
        digest == PI_PURGE_SOURCE_SHA256,
        "pi_purge_upstream_digest_mismatch"
    );

    let persona_path = config_root.join("pi-purge-persona.md");
    let binding_path = config_root.join("pi-purge-run.json");
    let adapter_path = config_root.join("loom-pi-purge-extension.ts");
    let receipt_path = config_root.join("pi-purge-receipt.jsonl");
    write_private_file(&persona_path, selection.persona.as_bytes())?;
    write_private_file(&adapter_path, MANAGED_PURGE_ADAPTER.as_bytes())?;
    write_private_json(
        &binding_path,
        &json!({
            "schema": "loom.pi-purge.run.v1",
            "runId": launch.initial_binding.agent_run_id,
            "botId": launch.agent_id,
            "executionEpoch": launch.initial_binding.execution_epoch,
            "mode": "append",
            "upstreamPath": node_path(&upstream_path),
            "upstreamSha256": PI_PURGE_SOURCE_SHA256,
            "personaPath": node_path(&persona_path),
            "personaSha256": format!("{:x}", Sha256::digest(selection.persona.as_bytes())),
            "receiptPath": node_path(&receipt_path),
        }),
    )?;
    Ok(Some(PreparedPiPurge {
        adapter_path,
        binding_path,
        receipt_path,
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PiHostBindingDocument {
    pub schema_version: i64,
    pub extension_version: String,
    pub host_instance_id: String,
    pub host_binding_generation: u64,
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub native_binding_id: String,
    pub native_binding_generation: i64,
    pub expected_native_session_id: Option<String>,
    pub bootstrap: String,
    pub bootstrap_payload_digest: String,
}

#[derive(Debug, Clone)]
struct PiBindingSeed {
    agent_run_id: String,
    execution_epoch: i64,
    native_binding_id: String,
    native_binding_generation: i64,
    expected_native_session_id: Option<String>,
    bootstrap: String,
    bootstrap_payload_digest: String,
}

impl PiBindingSeed {
    fn document(
        &self,
        host_instance_id: &str,
        host_binding_generation: u64,
    ) -> PiHostBindingDocument {
        PiHostBindingDocument {
            schema_version: 3,
            extension_version: PI_HOST_EXTENSION_VERSION.to_string(),
            host_instance_id: host_instance_id.to_string(),
            host_binding_generation,
            agent_run_id: self.agent_run_id.clone(),
            execution_epoch: self.execution_epoch,
            native_binding_id: self.native_binding_id.clone(),
            native_binding_generation: self.native_binding_generation,
            expected_native_session_id: self.expected_native_session_id.clone(),
            bootstrap: self.bootstrap.clone(),
            bootstrap_payload_digest: self.bootstrap_payload_digest.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PiSessionLocator {
    schema_version: i64,
    session_id: String,
    session_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PiManagedSessionState {
    schema_version: i64,
    extension_version: String,
    host_instance_id: String,
    host_binding_generation: u64,
    session_id: String,
    session_file: String,
    cwd: String,
    #[serde(default)]
    native_session_verified: Option<Value>,
    #[serde(default)]
    purge_receipt: Option<Value>,
    #[serde(default)]
    bootstrap_payload_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PiManagedGuardState {
    schema_version: i64,
    extension_version: String,
    host_instance_id: String,
    host_binding_generation: u64,
    run_id: String,
    bot_id: String,
    execution_epoch: i64,
    allowed_tools: Vec<String>,
    workspace_real: String,
    expires_at_epoch_ms: i64,
    guard_log_path: String,
    /// The LOOM claim the grant was issued under (empty for a Run bound to no LOOM Task). The
    /// acknowledgement must echo it byte for byte, or this Host is not the one Core fenced.
    claim_id: String,
    fence_generation: i64,
    lease_expires_at_epoch_ms: i64,
    /// P0 step 3: whether the grant refuses `write`/`edit` without a live claim. Echoed for the same
    /// reason as the triple: a Host that acknowledges a different requirement is not this Run's guard.
    requires_claim: bool,
    #[serde(default)]
    native_receipt: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PiManagedContextUsage {
    schema_version: i64,
    extension_version: String,
    host_instance_id: String,
    host_binding_generation: u64,
    agent_run_id: String,
    execution_epoch: i64,
    native_binding_id: String,
    native_binding_generation: i64,
    session_id: String,
    provider: String,
    model_id: String,
    used_tokens: Option<i64>,
    window_tokens: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PiRuntimeOwner {
    agent_run_id: String,
    execution_epoch: i64,
    native_prompt_id: String,
    delivery_id: String,
}

impl PiManagedContextUsage {
    fn matches(
        &self,
        host: &str,
        session: &str,
        binding: &PiHostBindingDocument,
        owner: &PiRuntimeOwner,
    ) -> bool {
        self.schema_version == 1
            && self.extension_version == PI_HOST_EXTENSION_VERSION
            && self.host_instance_id == host
            && self.host_binding_generation == binding.host_binding_generation
            && self.agent_run_id == binding.agent_run_id
            && self.agent_run_id == owner.agent_run_id
            && self.execution_epoch == binding.execution_epoch
            && self.execution_epoch == owner.execution_epoch
            && self.native_binding_id == binding.native_binding_id
            && self.native_binding_generation == binding.native_binding_generation
            && self.session_id == session
            && !self.provider.is_empty()
            && self.provider.len() <= 512
            && !self.model_id.is_empty()
            && self.model_id.len() <= 512
            && (self.used_tokens.is_some() || self.window_tokens.is_some())
            && self
                .window_tokens
                .is_none_or(|n| n >= 0 && n <= 9_007_199_254_740_991)
            && self
                .used_tokens
                .is_none_or(|n| n >= 0 && n <= 9_007_199_254_740_991)
    }

    fn into_incoming(
        self,
        host_instance_id: String,
        owner: PiRuntimeOwner,
        sequence: u64,
    ) -> PiIncoming {
        // Preserve the identity validated before any await. Re-reading the
        // live owner after validation can relabel an old status during handoff.
        PiIncoming::Message {
            host_instance_id,
            agent_run_id: self.agent_run_id,
            execution_epoch: self.execution_epoch,
            native_session_id: self.session_id,
            native_prompt_id: owner.native_prompt_id,
            delivery_id: owner.delivery_id,
            sequence,
            message: json!({"type":"loom.context_usage", "usedTokens":self.used_tokens,
                "windowTokens":self.window_tokens, "provider":self.provider, "modelId":self.model_id}),
        }
    }
}

// The stdout reader sees managed usage and native RPC boundaries in order, before
// loom.context_usage is consumed by monitoring. Never reuse samples across warm runs.
#[derive(Default)]
struct PiCompaction {
    owner: Option<PiRuntimeOwner>,
    window: Option<u64>,
    used: Option<u64>,
    pending: Option<(u64, Option<u64>)>,
}

fn compaction_phase(message: &Value) -> Option<RuntimeCompactionDisplayPhase> {
    match message["type"].as_str()? {
        "auto_compaction_start" | "compaction_start" => {
            Some(RuntimeCompactionDisplayPhase::Started)
        }
        "auto_compaction_end" | "compaction_end" => Some(RuntimeCompactionDisplayPhase::Completed),
        _ => None,
    }
}

impl PiCompaction {
    fn bind(&mut self, owner: &PiRuntimeOwner) {
        if self.owner.as_ref() != Some(owner) {
            *self = Self {
                owner: Some(owner.clone()),
                ..Self::default()
            };
        }
    }

    fn display(&mut self, owner: &PiRuntimeOwner, sequence: u64, message: &Value) -> Option<Value> {
        let phase = compaction_phase(message)?;
        if !crate::runtime::is_root_output(message) {
            return None;
        }
        self.bind(owner);
        let field = |key: &str| message.get(key).or_else(|| message["result"].get(key));
        let count = |key: &str| field(key)?.as_u64().filter(|n| *n <= 9_007_199_254_740_991);
        let completed = phase == RuntimeCompactionDisplayPhase::Completed;
        self.window = count("contextWindow").filter(|n| *n > 0).or(self.window);
        let used = self.used.take();
        let (id, before, after) = if completed {
            let pending = self.pending.take();
            if message["aborted"] == true
                || message["success"] == false
                || message.get("result").is_some_and(Value::is_null)
                || message["errorMessage"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty())
                || !(message["error"].is_null() || message["error"] == false)
            {
                return None;
            }
            // Only a sample between start and end can be the post-compaction count.
            let after = count("tokensAfter").or(pending.and(used));
            let (id, before) = pending.unwrap_or((sequence, None));
            (id, count("tokensBefore").or(before), after)
        } else {
            let before = count("tokensBefore").or(used);
            self.pending = Some((sequence, before));
            (sequence, before, None)
        };
        let current = if completed { after } else { before };
        let usage_percent = field("usagePercent")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .or_else(|| Some(current? as f64 * 100.0 / self.window? as f64));
        let mut event = RuntimeCompactionDisplayEvent::new(format!("pi-{id}"), "pi", phase)?;
        if completed {
            event.completion_evidence = Some(RuntimeCompactionCompletionEvidence::NativeTerminal);
        }
        event.tokens = Some(RuntimeCompactionTokenSnapshot {
            before,
            after,
            context_window: self.window,
            usage_percent,
            ..Default::default()
        });
        Some(event.payload())
    }
}

struct PendingPiCommand {
    command_type: String,
    sender: oneshot::Sender<Result<Value>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PiActivationFailureKind {
    ResumeContinuityLost,
    ActivationFailed,
    HostFailed,
    ConfigurationFailed,
}

#[derive(Debug)]
struct PiActivationFailure {
    kind: PiActivationFailureKind,
    message: String,
}

impl std::fmt::Display for PiActivationFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for PiActivationFailure {}

fn activation_failure(
    kind: PiActivationFailureKind,
    error: impl std::fmt::Display,
) -> anyhow::Error {
    anyhow::Error::new(PiActivationFailure {
        kind,
        message: error.to_string(),
    })
}

pub(crate) fn activation_failure_kind(error: &anyhow::Error) -> Option<PiActivationFailureKind> {
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<PiActivationFailure>())
        .map(|failure| failure.kind)
}

#[derive(Debug)]
struct PiRpcCommandRejected {
    command: String,
    message: String,
}

impl std::fmt::Display for PiRpcCommandRejected {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.command, self.message)
    }
}

impl std::error::Error for PiRpcCommandRejected {}

fn switch_target_is_explicitly_unavailable(error: &anyhow::Error) -> bool {
    error.downcast_ref::<loom_core::runtime::NativeSessionResumeFailure>()
        == Some(&loom_core::runtime::NativeSessionResumeFailure::Incompatible)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PiEpochDisposition {
    ReuseOrRetireSame,
    ReplaceOlder,
    RejectStale,
}

fn pi_epoch_disposition(existing: i64, requested: i64) -> PiEpochDisposition {
    match existing.cmp(&requested) {
        EpochOrdering::Equal => PiEpochDisposition::ReuseOrRetireSame,
        EpochOrdering::Less => PiEpochDisposition::ReplaceOlder,
        EpochOrdering::Greater => PiEpochDisposition::RejectStale,
    }
}

pub(crate) struct PiHost {
    credential_redactor: Option<loom_core::runtime_custom_api::CredentialRedactor>,
    host_instance_id: String,
    child: Mutex<RuntimeProcess>,
    stdin: Mutex<RuntimeStdin>,
    pending: Mutex<HashMap<String, PendingPiCommand>>,
    next_id: AtomicU64,
    owner: RwLock<Option<PiRuntimeOwner>>,
    incoming: mpsc::UnboundedSender<PiIncoming>,
    alive: AtomicBool,
    poisoned: AtomicBool,
    provider_registration_failed: AtomicBool,
    streaming: AtomicBool,
    retire_after_steer: AtomicBool,
    sequence: AtomicU64,
    executable_path: PathBuf,
    builtin_tools: Option<BuiltinToolProcessConfig>,
    config_root: PathBuf,
    pi_agent_dir: Option<PathBuf>,
    binding_path: PathBuf,
    binding_generation: AtomicU64,
    binding_document: RwLock<Option<PiHostBindingDocument>>,
    managed_session_state: RwLock<Option<PiManagedSessionState>>,
    /// Core-issued per-Run file grant. `None` = the unchanged legacy native policy (no guard).
    file_grant: Option<PiFileGrant>,
    purge_receipt_path: Option<PathBuf>,
    pi_hook: Option<StagedPiHook>,
    /// Binding-side guard acknowledgement published by the managed extension.
    guard_state: RwLock<Option<PiManagedGuardState>>,
    session_id: RwLock<String>,
    session_file: RwLock<PathBuf>,
    model_identity: RwLock<Option<(String, String, String)>>,
    cwd: PathBuf,
    remote_settings: Option<loom_protocol::run_bundle::PiRemoteSettingsV1>,
    /// The grant the Host currently runs under: starts as the frozen per-attempt grant and is
    /// updated after every ack-verified mid-turn refresh, so later re-issues patch from the live
    /// baseline instead of replaying stale immutable settings.
    active_grant: std::sync::Mutex<Option<loom_protocol::run_bundle::PiRemoteFileGrantV1>>,
    /// The resolved launch environment this Host was started with. A read-only subagent child is the
    /// same member and needs the same provider credentials, so it is re-applied (never widened) to
    /// the child command instead of inheriting ambient Core environment.
    launch_environment: Option<loom_core::member_environment::LaunchEnvironment>,
    /// The admitted private runtime root (`host-config/` lives below it). The subagent child gets
    /// its own private directory there; never a workspace path.
    private_runtime_dir: PathBuf,
    /// Per-parent-Run read-only subagent slots and the shared 120s dispatch window.
    subagents: Arc<SubagentGate>,
}

struct PiHostLaunch<'a> {
    environment: Option<&'a loom_core::member_environment::LaunchEnvironment>,
    executable: &'a Path,
    cwd: &'a Path,
    private_runtime_dir: &'a Path,
    session_dir: Option<&'a Path>,
    initial_session_file: Option<&'a Path>,
    initial_binding: &'a PiBindingSeed,
    agent_id: &'a str,
    incoming: mpsc::UnboundedSender<PiIncoming>,
    builtin_tools: Option<BuiltinToolProcessConfig>,
    mcp: Option<&'a PiMcpProjection>,
    /// `Some` only for an explicit guarded policy (`workspace_read_only` / `workspace_read_write`).
    file_grant: Option<&'a PiFileGrant>,
    /// Explicit Core-frozen Pi-only Persona intent; never inherited from Pi globals.
    pi_purge: Option<&'a PiPurgeSelection>,
    /// Explicit Core-frozen local Pi Hook rule snapshot; `None` keeps argv byte-identical.
    pi_hook: Option<&'a crate::local_hook::PiHookLaunch>,
    /// `true` only for `workspace_workflow`: the managed business tool needs the Core-injected CLI
    /// context, so a Host without it must fail closed instead of loading an unusable tool.
    require_builtin_tools: bool,
    /// The durable Camp attachment output root the managed bridge materializes into. `/` means the
    /// launching Core named none, and the bridge then declines to write rather than falling back to
    /// the retired run directory.
    attachment_output_root: Option<&'a Path>,
    /// The parent Run's shared subagent gate (adapter-owned, so a replacement Host keeps the window).
    subagents: Arc<SubagentGate>,
}

struct PiProbeRootCleanup(PathBuf);

impl Drop for PiProbeRootCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct ActivatedPiSession {
    session_id: String,
    session_file: PathBuf,
    model_fingerprint: String,
    model_supports_images: bool,
}

pub(crate) const PI_PROMPT_IMAGE_MAX_BYTES: usize = 20 * 1024 * 1024;
pub(crate) const PI_PROMPT_IMAGE_TOTAL_MAX_BYTES: usize = 80 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PiPromptImage {
    pub(crate) r#type: String,
    pub(crate) data: String,
    pub(crate) mime_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedPiPromptImage {
    pub(crate) wire: PiPromptImage,
    pub(crate) content_digest: String,
    pub(crate) byte_length: usize,
}

pub(crate) fn prepare_prompt_images(
    attachments: &[(PathBuf, Option<String>)],
) -> Result<Vec<PreparedPiPromptImage>> {
    let mut images = Vec::new();
    let mut total_bytes = 0usize;
    for (path, expected_digest) in attachments {
        let prepared = prepare_prompt_image(path, expected_digest.as_deref());
        let image = match prepared {
            Ok(Some(image)) => image,
            Ok(None) => continue,
            Err(_) if expected_digest.is_none() => continue,
            Err(error) => return Err(error),
        };
        let next_total = total_bytes.saturating_add(image.byte_length);
        if next_total > PI_PROMPT_IMAGE_TOTAL_MAX_BYTES {
            if expected_digest.is_none() {
                continue;
            }
            bail!("Pi prompt images exceed their aggregate limit");
        }
        total_bytes = next_total;
        images.push(image);
    }
    Ok(images)
}

// Inline image delivery is optional for mutable sources. Their exact paths are
// already in the input, so one missing or unreadable image cannot reject a Run.
fn prepare_prompt_image(
    path: &Path,
    expected_digest: Option<&str>,
) -> Result<Option<PreparedPiPromptImage>> {
    if !path.is_absolute() {
        bail!("Pi attachment path is not absolute");
    }
    let metadata = match if expected_digest.is_some() {
        std::fs::symlink_metadata(path)
    } else {
        std::fs::metadata(path)
    } {
        Ok(metadata) => metadata,
        Err(_) if expected_digest.is_none() => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| {
                format!("Pi attachment metadata is unavailable: {}", path.display())
            });
        }
    };
    if metadata.file_type().is_symlink() {
        bail!("Pi attachment is not a non-symlink regular file");
    }
    if metadata.is_dir() {
        return Ok(None);
    }
    if !metadata.is_file() {
        bail!("Pi attachment is not a non-symlink regular file");
    }
    let mut prefix = [0u8; 12];
    let mut file = File::open(path)
        .with_context(|| format!("Pi attachment cannot be opened: {}", path.display()))?;
    let prefix_len = file
        .read(&mut prefix)
        .context("Pi attachment MIME prefix cannot be read")?;
    let Some(mime_type) = sniff_pi_image_mime(&prefix[..prefix_len]) else {
        return Ok(None);
    };
    let byte_length =
        usize::try_from(metadata.len()).context("Pi prompt image size cannot be represented")?;
    if byte_length == 0 || byte_length > PI_PROMPT_IMAGE_MAX_BYTES {
        bail!("Pi prompt image exceeds its per-image limit");
    }
    let bytes = std::fs::read(path)
        .with_context(|| format!("Pi prompt image cannot be read: {}", path.display()))?;
    if bytes.len() != byte_length || sniff_pi_image_mime(&bytes) != Some(mime_type) {
        bail!("Pi prompt image changed during MIME validation");
    }
    let digest = sha256_bytes(&bytes);
    if expected_digest.is_some_and(|expected| expected != format!("sha256:{digest}")) {
        bail!("Pi prompt image bytes differ from the authorized attachment digest");
    }
    Ok(Some(PreparedPiPromptImage {
        wire: PiPromptImage {
            r#type: "image".to_string(),
            data: BASE64_STANDARD.encode(&bytes),
            mime_type: mime_type.to_string(),
        },
        content_digest: digest,
        byte_length,
    }))
}

fn sniff_pi_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn append_session_directory_argument(command: &mut Command, session_dir: Option<&Path>) {
    if let Some(session_dir) = session_dir {
        command.arg("--session-dir").arg(session_dir);
    }
}

fn append_initial_session_argument(command: &mut Command, session_file: Option<&Path>) {
    if let Some(session_file) = session_file {
        command.arg("--session").arg(session_file);
    }
}

fn pi_mcp_server_label(server_name: &str) -> String {
    let mut hash = 0x811c9dc5u32;
    for byte in server_name.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x01000193);
    }
    format!("{hash:08x}")
}

fn projected_computer_mcp_tools(document: &Value) -> Vec<String> {
    const COMPUTER_TOOLS: [&str; 5] = ["screenshot", "mouse_click", "key", "text", "wheel"];
    document
        .get("servers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|server| {
            server
                .get("env")
                .and_then(|env| env.get("LOOM_COMPUTER_AGENT_GRANT"))
                .is_some()
        })
        .filter_map(|server| server.get("name").and_then(Value::as_str))
        .flat_map(|name| {
            let label = pi_mcp_server_label(name);
            COMPUTER_TOOLS
                .into_iter()
                .map(move |tool| format!("mcp__{label}__{tool}"))
        })
        .collect()
}

fn append_host_arguments(
    command: &mut Command,
    extension_path: &Path,
    file_access: Option<(&Path, &str)>,
    purge_extension: Option<&Path>,
    hook_extension: Option<&Path>,
) {
    command.args(["--mode", "rpc"]);
    command.args(["--no-themes", "--approve", "--no-extensions", "--no-mcp"]);
    // Pi CLI semantics: `--no-extensions` disables user/project extension discovery while explicit
    // `--extension` paths still load; `--no-mcp` disables Pi's own built-in MCP configuration
    // discovery, so no ambient/configured MCP server can start. Only the managed
    // guard/host/question/purge/hook files below are admitted, and the managed MCP entry remains the
    // only MCP source: its frozen per-Run selection arrives through that extension, never through
    // Pi's built-in MCP loader. `--tools` carries the comma-joined tool list Core derived from the
    // frozen access mode, never a caller-composed list.
    if let Some((guard_path, tools)) = file_access {
        // The managed question tool has no filesystem or execution capability.
        command
            .args([
                "--tools",
                &format!("{tools},ask_user_question"),
                "--extension",
            ])
            .arg(guard_path);
    }
    command.args(["--extension"]).arg(extension_path);
    command
        .args(["--extension"])
        .arg(extension_path.with_file_name(QUESTION_EXTENSION_NAME));
    if let Some(path) = purge_extension {
        command.args(["--extension"]).arg(path);
    }
    if let Some(path) = hook_extension {
        command.args(["--extension"]).arg(path);
    }
}

pub(crate) fn configure_host_working_directory(command: &mut Command, cwd: &Path) -> Result<()> {
    #[cfg(windows)]
    let cwd = {
        // Pi encodes cwd into its native Session directory name, retaining the
        // '?' in a verbatim prefix. Only change the process-visible spelling;
        // Host/Fleet/Session identity continues to use the admitted canonical cwd.
        let visible = dunce::simplified(cwd);
        if matches!(
            visible.components().next(),
            Some(std::path::Component::Prefix(prefix)) if prefix.kind().is_verbatim()
        ) {
            bail!(
                "Pi working directory requires unsupported Windows verbatim syntax; use a shorter local directory without reserved names or trailing dots/spaces"
            );
        }
        visible
    };
    command.current_dir(cwd);
    Ok(())
}

impl PiHost {
    async fn spawn(launch: PiHostLaunch<'_>) -> Result<Arc<Self>> {
        loom_core::runtime_discovery::with_launch_environment(
            launch.environment.cloned(),
            Self::spawn_in_environment(launch),
        )
        .await
    }
    async fn spawn_in_environment(launch: PiHostLaunch<'_>) -> Result<Arc<Self>> {
        // Fail closed before touching the filesystem: the workflow policy's managed business tool needs
        // the Core-injected CLI context, so a Host that cannot carry it must not start at all.
        anyhow::ensure!(
            !launch.require_builtin_tools || launch.builtin_tools.is_some(),
            "workspace_workflow_requires_builtin_tool_cli"
        );
        create_private_directory(launch.private_runtime_dir)?;
        if let Some(session_dir) = launch.session_dir {
            create_private_directory(session_dir)?;
        }
        let host_instance_id = uuid::Uuid::new_v4().to_string();
        let config_root = launch
            .private_runtime_dir
            .join("host-config")
            .join(&host_instance_id);
        create_private_directory(&config_root)?;
        let extension_path = config_root.join("loom-pi-host.ts");
        write_private_file(&extension_path, MANAGED_HOST_EXTENSION.as_bytes())?;
        write_private_file(
            &config_root.join(QUESTION_EXTENSION_NAME),
            QUESTION_EXTENSION.as_bytes(),
        )?;
        // The managed Host extension imports the workflow bridge from this same private directory. It is
        // written for every policy (one extra small file) so the import can never be the reason a Host
        // fails to load; the bridge itself registers nothing unless the grant carries its tool.
        write_private_file(
            &config_root.join(super::MANAGED_WORKFLOW_TOOL_EXTENSION_NAME),
            super::MANAGED_WORKFLOW_TOOL_EXTENSION.as_bytes(),
        )?;
        // The managed share bridge is imported the same way and follows the same rule: written for
        // every policy, registering only when the grant carries `loom_share_page`.
        write_private_file(
            &config_root.join(super::MANAGED_SHARE_TOOL_EXTENSION_NAME),
            super::MANAGED_SHARE_TOOL_EXTENSION.as_bytes(),
        )?;
        // Public input shapes only; binding credentials never enter this document or model help.
        write_private_json(
            &config_root.join(super::MANAGED_WORKFLOW_CONTRACT_NAME),
            &super::managed_workflow_contract(),
        )?;
        let managed_mcp = match launch.mcp {
            Some(mcp) => {
                anyhow::ensure!(
                    super::managed_mcp_document_digest(&mcp.document)? == mcp.digest,
                    "Pi MCP document digest does not match frozen selection"
                );
                let (document_path, file_digest) =
                    write_pi_mcp_document(&config_root, &mcp.document, &mcp.digest)?;
                write_private_file(
                    &config_root.join("managed-mcp.bundle.mjs"),
                    super::MANAGED_MCP_EXTENSION.as_bytes(),
                )?;
                let entry = config_root.join("index.mjs");
                write_private_file(&entry, MANAGED_MCP_ENTRY.as_bytes())?;
                Some((document_path, file_digest, entry))
            }
            None => None,
        };
        let binding_path = config_root.join("binding.json");
        let initial_document = launch.initial_binding.document(&host_instance_id, 1);
        write_private_json(&binding_path, &initial_document)?;

        // Materialize the shared guard from its single canonical source and hand the guard the exact
        // Core-issued grant through a private file (never an environment-asserted identity).
        let file_access = match launch.file_grant {
            Some(grant) => {
                let guard_path = config_root.join(super::PI_FILE_GUARD_EXTENSION_NAME);
                write_private_file(
                    &guard_path,
                    super::PI_FILE_GUARD_EXTENSION_SOURCE.as_bytes(),
                )?;
                let guard_entry = config_root.join(QUESTION_GUARD_NAME);
                write_private_file(&guard_entry, QUESTION_GUARD.as_bytes())?;
                let grant_path = config_root.join(GUARD_GRANT_FILE_NAME);
                write_private_json(&grant_path, &grant.to_document()?)?;
                let mut tools = grant.allowed_tools.clone();
                if grant
                    .allowed_tools
                    .iter()
                    .any(|tool| tool == PI_LOOM_TOOL_NAME)
                {
                    if let Some(mcp) = launch.mcp {
                        tools.extend(projected_computer_mcp_tools(&mcp.document));
                    }
                }
                Some((guard_entry, tools.join(","), grant_path))
            }
            None => None,
        };
        let prepared_purge = stage_pi_purge(&launch, &config_root, file_access.is_some())?;
        let prepared_hook = stage_pi_hook(&launch, &config_root, file_access.is_some())?;
        let hook_extension_arg = prepared_hook
            .as_ref()
            .map(|h| PathBuf::from(node_path(&h.extension_path)));

        let mut command = Command::new(launch.executable);
        loom_core::runtime_discovery::configure_runtime_command(AdapterKind::Pi, &mut command);
        if let Some(environment) = launch.environment {
            environment.apply(&mut command)?;
        }
        // Bind the exact Pi agent root this child uses; probes read markers from this root only.
        let pi_agent_dir = crate::runtime_discovery::runtime_environment_variable(
            AdapterKind::Pi,
            "PI_CODING_AGENT_DIR",
        )
        .map(PathBuf::from);
        if let Some(config) = &launch.builtin_tools {
            config.configure_command(&mut command)?;
        }
        // The managed bridge writes readback copies here. It is the Run's existing
        // `attachmentOutputRoot`, never the process-private run directory.
        if let Some(output_root) = launch.attachment_output_root {
            command.env(LOOM_ATTACHMENT_OUTPUT_DIR_ENV, node_path(output_root));
        }
        let entry = managed_mcp
            .as_ref()
            .map_or(extension_path.as_path(), |(_, _, entry)| entry.as_path());
        append_host_arguments(
            &mut command,
            Path::new(&node_path(entry)),
            file_access
                .as_ref()
                .map(|(guard_path, tools, _)| (guard_path.as_path(), tools.as_str())),
            prepared_purge.as_ref().map(|p| p.adapter_path.as_path()),
            hook_extension_arg.as_deref(),
        );
        append_session_directory_argument(&mut command, launch.session_dir);
        append_initial_session_argument(&mut command, launch.initial_session_file);
        command
            .env("LOOM_PI_HOST_BINDING_FILE", node_path(&binding_path))
            .env("PI_TELEMETRY", "0");
        if let Some((_, _, grant_path)) = &file_access {
            command.env("LOOM_PI_FILE_GRANT_FILE", node_path(grant_path));
        }
        if let Some(purge) = &prepared_purge {
            command.env("LOOM_PI_PURGE_BINDING_FILE", node_path(&purge.binding_path));
        }
        if let Some(hook) = &prepared_hook {
            command
                .env("LOOM_PI_HOOK_SNAPSHOT", node_path(&hook.snapshot_path))
                .env("LOOM_PI_HOOK_SHA256", &hook.snapshot_sha256);
        }
        if let Some((document_path, digest, _)) = &managed_mcp {
            command.envs(pi_mcp_environment(
                &config_root,
                document_path,
                digest,
                launch.cwd,
            ));
        }
        configure_host_working_directory(&mut command, launch.cwd)?;
        let spec = ManagedProcessLaunchSpec::capture(
            &command,
            ManagedProcessPurpose::RuntimeHost,
            ManagedStdinPolicy::Piped,
            ManagedWindowsArgvDialect::MicrosoftCrt,
            "runtime-host:pi",
        )?;
        let mut child = RuntimeProcess::spawn(spec).context("failed to start Pi RPC Host")?;
        let stdin = child.take_stdin().context("Pi RPC stdin was unavailable")?;
        let stdout = child
            .take_stdout()
            .context("Pi RPC stdout was unavailable")?;
        let stderr = child
            .take_stderr()
            .context("Pi RPC stderr was unavailable")?;
        let host = Arc::new(Self {
            credential_redactor: launch.environment.map(|env| env.redactor()),
            host_instance_id,
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            owner: RwLock::new(None),
            incoming: launch.incoming.clone(),
            alive: AtomicBool::new(true),
            poisoned: AtomicBool::new(false),
            provider_registration_failed: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            retire_after_steer: AtomicBool::new(false),
            sequence: AtomicU64::new(0),
            executable_path: launch.executable.to_path_buf(),
            builtin_tools: launch.builtin_tools.clone(),
            config_root,
            pi_agent_dir,
            binding_path,
            binding_generation: AtomicU64::new(1),
            binding_document: RwLock::new(Some(initial_document)),
            managed_session_state: RwLock::new(None),
            file_grant: launch.file_grant.cloned(),
            purge_receipt_path: prepared_purge.map(|p| p.receipt_path),
            pi_hook: prepared_hook
                .zip(launch.pi_hook)
                .map(|(prepared, hook)| StagedPiHook {
                    agent_run_id: hook.agent_run_id.clone(),
                    execution_epoch: hook.execution_epoch,
                    snapshot_digest: hook.snapshot_digest.clone(),
                    receipts_path: prepared.receipts_path,
                }),
            guard_state: RwLock::new(None),
            session_id: RwLock::new(String::new()),
            session_file: RwLock::new(PathBuf::new()),
            model_identity: RwLock::new(None),
            cwd: launch.cwd.to_path_buf(),
            remote_settings: None,
            active_grant: std::sync::Mutex::new(None),
            launch_environment: launch.environment.cloned(),
            private_runtime_dir: launch.private_runtime_dir.to_path_buf(),
            subagents: launch.subagents.clone(),
        });
        PiHost::spawn_stdout_reader(host.clone(), stdout);
        PiHost::spawn_stderr_reader(host.clone(), stderr);
        if let Err(error) = host.command("get_state", json!({})).await {
            host.shutdown_and_reap().await;
            return Err(error.context("Pi get_state failed during Host startup"));
        }
        Ok(host)
    }

    async fn spawn_remote(
        remote: RemoteRuntimeLaunch,
        incoming: mpsc::UnboundedSender<PiIncoming>,
    ) -> Result<Arc<Self>> {
        let bundle = remote
            .frozen
            .bundle
            .as_ref()
            .context("remote_pi_bundle_required")?;
        let mut settings = loom_protocol::run_bundle::pi_remote_settings(bundle)?
            .context("remote_pi_settings_required")?;
        anyhow::ensure!(
            settings.binding.execution_epoch as u64 == remote.frozen.initial_owner.execution_epoch
                && settings.binding.agent_run_id == remote.frozen.initial_owner.agent_run_id,
            "remote_pi_owner_mismatch"
        );
        let mut child = remote.spawn(Vec::new(), Default::default()).await?;
        let relocated = (|| -> Result<String> {
            let materialization = child
                .bundle_materialization()
                .context("remote_pi_materialization_required")?;
            loom_protocol::run_bundle::relocate_skill_roots(
                &settings.binding.bootstrap,
                bundle.source_skill_root.as_deref(),
                &materialization.skill_root,
                bundle,
            )
            .map_err(anyhow::Error::msg)
        })();
        let relocated = match relocated {
            Ok(value) => value,
            Err(error) => {
                child.confirm_remote_cleanup(Duration::from_secs(5)).await?;
                return Err(error);
            }
        };
        settings.binding.bootstrap_payload_digest =
            format!("{:x}", Sha256::digest(relocated.as_bytes()));
        settings.binding.bootstrap = relocated;
        let streams = (child.take_stdin(), child.take_stdout(), child.take_stderr());
        let (Some(stdin), Some(stdout), Some(stderr)) = streams else {
            child.confirm_remote_cleanup(Duration::from_secs(5)).await?;
            bail!("remote_pi_streams_missing");
        };
        let document: PiHostBindingDocument =
            serde_json::from_value(serde_json::to_value(&settings.binding)?)?;
        let host = Arc::new(Self {
            credential_redactor: None,
            host_instance_id: document.host_instance_id.clone(),
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            owner: RwLock::new(None),
            incoming,
            alive: AtomicBool::new(true),
            poisoned: AtomicBool::new(false),
            provider_registration_failed: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            retire_after_steer: AtomicBool::new(false),
            sequence: AtomicU64::new(0),
            executable_path: PathBuf::from(&remote.frozen.target.program),
            builtin_tools: Some(remote.builtin.clone()),
            config_root: PathBuf::new(),
            pi_agent_dir: None,
            binding_path: PathBuf::new(),
            binding_generation: AtomicU64::new(1),
            binding_document: RwLock::new(Some(document)),
            managed_session_state: RwLock::new(None),
            file_grant: None,
            purge_receipt_path: None,
            pi_hook: None,
            guard_state: RwLock::new(None),
            session_id: RwLock::new(String::new()),
            session_file: RwLock::new(PathBuf::new()),
            model_identity: RwLock::new(None),
            cwd: PathBuf::from(&remote.frozen.target.workspace_root),
            active_grant: std::sync::Mutex::new(settings.file_grant.clone()),
            remote_settings: Some(settings),
            launch_environment: None,
            private_runtime_dir: PathBuf::new(),
            subagents: SubagentGate::new(),
        });
        PiHost::spawn_stdout_reader(host.clone(), stdout);
        PiHost::spawn_stderr_reader(host.clone(), stderr);
        Self::spawn_remote_liveness_watcher(&host);
        Ok(host)
    }

    fn spawn_stdout_reader(host: Arc<Self>, stdout: RuntimeStdout) {
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut compaction = PiCompaction::default();
            let mut protocol_started = false;
            let mut startup_prelude_lines = 0usize;
            let mut startup_prelude_bytes = 0usize;
            let mut consecutive_malformed = 0usize;
            let mut failure = None;
            loop {
                let record = match read_jsonl_record(&mut reader, PI_MAX_INBOUND_RECORD_BYTES).await
                {
                    Ok(Some(record)) => record,
                    Ok(None) => break,
                    Err(error) => {
                        failure = Some(
                            error
                                .downcast_ref::<PiTransportFailure>()
                                .copied()
                                .unwrap_or(PiTransportFailure::ReadFailed),
                        );
                        host.emit_diagnostic(
                            if protocol_started {
                                "running"
                            } else {
                                "startup"
                            },
                            &format!("Pi stdout framing error: {error:#}"),
                        )
                        .await;
                        host.poisoned.store(true, Ordering::Release);
                        break;
                    }
                };
                let message = match serde_json::from_slice::<Value>(&record) {
                    Ok(message) if message.is_object() => message,
                    _ => {
                        if !protocol_started {
                            startup_prelude_lines += 1;
                            startup_prelude_bytes =
                                startup_prelude_bytes.saturating_add(record.len());
                            host.emit_diagnostic(
                                "startup",
                                &format!("Pi stdout startup prelude: {} bytes", record.len()),
                            )
                            .await;
                            if startup_prelude_lines > 32 || startup_prelude_bytes > 64 * 1024 {
                                failure = Some(PiTransportFailure::ProtocolViolation);
                                host.poisoned.store(true, Ordering::Release);
                                break;
                            }
                        } else {
                            consecutive_malformed += 1;
                            host.emit_diagnostic(
                                "running",
                                &format!(
                                    "Pi stdout skipped malformed record: {} bytes",
                                    record.len()
                                ),
                            )
                            .await;
                            if consecutive_malformed >= 3 {
                                failure = Some(PiTransportFailure::ProtocolViolation);
                                host.poisoned.store(true, Ordering::Release);
                                break;
                            }
                        }
                        continue;
                    }
                };
                protocol_started = true;
                consecutive_malformed = 0;
                if message.get("type").and_then(Value::as_str) == Some("response") {
                    let Some(id) = message.get("id").and_then(value_id) else {
                        failure = Some(PiTransportFailure::ProtocolViolation);
                        host.emit_diagnostic("running", "Pi RPC response omitted its request id")
                            .await;
                        host.poisoned.store(true, Ordering::Release);
                        break;
                    };
                    let Some(pending) = host.pending.lock().await.remove(&id) else {
                        failure = Some(PiTransportFailure::ProtocolViolation);
                        host.emit_diagnostic(
                            "running",
                            "Pi RPC response did not match a pending request",
                        )
                        .await;
                        host.poisoned.store(true, Ordering::Release);
                        break;
                    };
                    if message.get("command").and_then(Value::as_str)
                        != Some(pending.command_type.as_str())
                    {
                        failure = Some(PiTransportFailure::ProtocolViolation);
                        let _ = pending
                            .sender
                            .send(Err(PiTransportFailure::ProtocolViolation.into()));
                        host.emit_diagnostic(
                            "running",
                            "Pi RPC response command identity mismatch",
                        )
                        .await;
                        host.poisoned.store(true, Ordering::Release);
                        break;
                    }
                    let response = if message.get("success").and_then(Value::as_bool) == Some(true)
                    {
                        Ok(message)
                    } else {
                        Err(anyhow::Error::new(PiRpcCommandRejected {
                            command: pending.command_type,
                            message: host
                                .redact_text(
                                    message
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .unwrap_or("Pi RPC command failed"),
                                )
                                .chars()
                                .take(2_000)
                                .collect(),
                        }))
                    };
                    let _ = pending.sender.send(response);
                    continue;
                }
                match message.get("type").and_then(Value::as_str) {
                    Some("agent_start") => host.streaming.store(true, Ordering::Release),
                    Some("agent_settled") => {
                        host.streaming.store(false, Ordering::Release);
                    }
                    _ => {}
                }
                host.route_message(message, &mut compaction).await;
            }
            host.alive.store(false, Ordering::Release);
            host.abort_subagents(SubagentAbortReason::ParentExited);
            for (_, pending) in host.pending.lock().await.drain() {
                let error = failure
                    .map(anyhow::Error::new)
                    .unwrap_or_else(|| anyhow::anyhow!("Pi RPC Host exited"));
                let _ = pending.sender.send(Err(error));
            }
            if let Some(owner) = host.owner.read().await.clone() {
                let _ = host.incoming.send(PiIncoming::Exited {
                    host_instance_id: host.host_instance_id.clone(),
                    agent_run_id: owner.agent_run_id,
                    execution_epoch: owner.execution_epoch,
                    failure,
                });
            }
        });
    }

    fn spawn_stderr_reader(host: Arc<Self>, stderr: RuntimeStderr) {
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            loop {
                match read_jsonl_record(&mut reader, 64 * 1024).await {
                    Ok(Some(record)) => {
                        host.emit_diagnostic(
                            if host.owner.read().await.is_some() {
                                "running"
                            } else {
                                "startup"
                            },
                            &format!("Pi stderr: {}", String::from_utf8_lossy(&record)),
                        )
                        .await;
                    }
                    Ok(None) => break,
                    Err(error) => {
                        host.emit_diagnostic(
                            "running",
                            &format!("Pi stderr framing error: {error:#}"),
                        )
                        .await;
                        break;
                    }
                }
            }
        });
    }

    async fn emit_diagnostic(&self, phase: &str, message: &str) {
        let owner = self.owner.read().await.clone();
        let _ = self.incoming.send(PiIncoming::Diagnostic {
            host_instance_id: self.host_instance_id.clone(),
            agent_run_id: owner.as_ref().map(|value| value.agent_run_id.clone()),
            execution_epoch: owner.as_ref().map(|value| value.execution_epoch),
            phase: phase.to_string(),
            message: redact_pi_diagnostic(&self.redact_text(message)),
        });
    }

    pub(crate) fn redact_text(&self, text: &str) -> String {
        self.credential_redactor
            .as_ref()
            .map_or_else(|| text.to_owned(), |redactor| redactor.text(text))
    }

    async fn route_message(&self, mut message: Value, compaction: &mut PiCompaction) {
        // Native RPC exposes extension registration failures separately from a
        // successful get_available_models response. Only this typed event is
        // catalog evidence; generic stderr and unrelated extension errors aren't.
        if message.get("type").and_then(Value::as_str) == Some("extension_error")
            && message.get("event").and_then(Value::as_str) == Some("register_provider")
            && message.get("error").and_then(Value::as_str).is_some()
        {
            self.provider_registration_failed
                .store(true, Ordering::Release);
        }
        if message.get("type").and_then(Value::as_str) == Some("extension_ui_request")
            && message.get("method").and_then(Value::as_str) == Some("setStatus")
            && message.get("statusKey").and_then(Value::as_str)
                == Some("loom-managed-context-usage")
        {
            let Some(binding) = self.binding_document.read().await.clone() else {
                return;
            };
            let Some(owner) = self.owner.read().await.clone() else {
                return;
            };
            let Some(text) = message
                .get("statusText")
                .and_then(Value::as_str)
                .filter(|s| s.len() <= 4096)
            else {
                return;
            };
            let Ok(value) = serde_json::from_str::<PiManagedContextUsage>(text) else {
                return;
            };
            if !value.matches(
                &self.host_instance_id,
                &self.session_id.read().await,
                &binding,
                &owner,
            ) {
                return;
            }
            if !self
                .model_identity
                .read()
                .await
                .as_ref()
                .is_some_and(|(provider, model, _)| {
                    value.provider == *provider && value.model_id == *model
                })
            {
                return;
            }
            compaction.bind(&owner);
            compaction.used = value.used_tokens.map(|n| n as u64);
            if let Some(window) = value.window_tokens.filter(|n| *n > 0) {
                compaction.window = Some(window as u64);
            }
            let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = self.incoming.send(value.into_incoming(
                self.host_instance_id.clone(),
                owner,
                sequence,
            ));
            return;
        }
        if message.get("type").and_then(Value::as_str) == Some("extension_ui_request")
            && message.get("method").and_then(Value::as_str) == Some("setStatus")
            && message.get("statusKey").and_then(Value::as_str) == Some("loom-managed-failure")
        {
            self.emit_diagnostic(
                "activation",
                message
                    .get("statusText")
                    .and_then(Value::as_str)
                    .unwrap_or("Pi managed extension reported a failure"),
            )
            .await;
            return;
        }
        if message.get("type").and_then(Value::as_str) == Some("extension_ui_request")
            && message.get("method").and_then(Value::as_str) == Some("setStatus")
            && message.get("statusKey").and_then(Value::as_str)
                == Some("loom-managed-session-state")
        {
            let result = self.capture_managed_session_state(&message).await;
            if result.is_err() {
                self.poisoned.store(true, Ordering::Release);
            }
            return;
        }
        if message.get("type").and_then(Value::as_str) == Some("extension_ui_request")
            && message.get("method").and_then(Value::as_str) == Some("setStatus")
            && message.get("statusKey").and_then(Value::as_str) == Some("loom-managed-guard-state")
        {
            let result = self.capture_managed_guard_state(&message).await;
            if result.is_err() {
                self.poisoned.store(true, Ordering::Release);
            }
            return;
        }
        let Some(owner) = self.owner.read().await.clone() else {
            return;
        };
        let native_session_id = self.session_id.read().await.clone();
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        if compaction_phase(&message).is_some() {
            let Some(display) = compaction.display(&owner, sequence, &message) else {
                return;
            };
            // Keep the native method, but never forward a summary or raw RPC payload.
            message = json!({"type": message["type"], "display": display});
        }
        let _ = self.incoming.send(PiIncoming::Message {
            host_instance_id: self.host_instance_id.clone(),
            agent_run_id: owner.agent_run_id,
            execution_epoch: owner.execution_epoch,
            native_session_id,
            native_prompt_id: owner.native_prompt_id,
            delivery_id: owner.delivery_id,
            sequence,
            message,
        });
    }

    async fn capture_managed_session_state(&self, message: &Value) -> Result<()> {
        let state: PiManagedSessionState = serde_json::from_str(
            message
                .get("statusText")
                .and_then(Value::as_str)
                .context("Pi managed Session state omitted statusText")?,
        )
        .context("Pi managed Session state is invalid")?;
        let binding = self
            .binding_document
            .read()
            .await
            .clone()
            .context("Pi managed Session state has no active binding")?;
        if state.schema_version != 3
            || state.extension_version != PI_HOST_EXTENSION_VERSION
            || state.host_instance_id != self.host_instance_id
            || state.host_binding_generation != binding.host_binding_generation
            || state.session_id.trim().is_empty()
            || (self.remote_settings.is_none()
                && (!Path::new(&state.session_file).is_absolute()
                    || !Path::new(&state.cwd).is_absolute()))
        {
            bail!("Pi managed Session state failed Host/Binding validation");
        }
        *self.managed_session_state.write().await = Some(state);
        Ok(())
    }

    pub(super) async fn command(&self, command_type: &str, fields: Value) -> Result<Value> {
        let receiver = self.submit_command(command_type, fields).await?;
        Self::command_response(command_type, receiver).await
    }

    async fn submit_command(
        &self,
        command_type: &str,
        fields: Value,
    ) -> Result<oneshot::Receiver<Result<Value>>> {
        if !self.is_alive() {
            bail!("Pi RPC Host is not alive");
        }
        let id = format!("loom-pi-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let mut command = fields.as_object().cloned().unwrap_or_default();
        command.insert("id".to_string(), Value::String(id.clone()));
        command.insert("type".to_string(), Value::String(command_type.to_string()));
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().await.insert(
            id.clone(),
            PendingPiCommand {
                command_type: command_type.to_string(),
                sender,
            },
        );
        if let Err(error) = self.send(Value::Object(command)).await {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        Ok(receiver)
    }

    async fn command_response(
        command_type: &str,
        receiver: oneshot::Receiver<Result<Value>>,
    ) -> Result<Value> {
        match timeout(PI_COMMAND_TIMEOUT, receiver).await {
            Ok(Ok(Ok(response))) => Ok(response),
            Ok(Ok(Err(error))) => Err(error),
            Ok(Err(_)) => bail!("Pi RPC response channel closed: {command_type}"),
            Err(_) => {
                // Keep the correlation entry as a tombstone. A caller (or an
                // outer cancellation deadline) may stop waiting before Pi
                // writes its normal response; the stdout reader must still
                // recognize and consume that late response without poisoning
                // the Host as an unmatched frame.
                bail!("Pi RPC command timed out: {command_type}")
            }
        }
    }

    async fn clear_steering_queue(&self) -> Result<()> {
        self.command("clear_queue", json!({})).await?;
        Ok(())
    }

    async fn send(&self, message: Value) -> Result<()> {
        let encoded = serde_json::to_vec(&message)?;
        if encoded.len() > PI_MAX_OUTBOUND_RECORD_BYTES {
            bail!("Pi RPC outbound record exceeds the safety limit");
        }
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&encoded).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn activate(
        &self,
        seed: &PiBindingSeed,
        locator_root: &Path,
        frozen_runtime: &FrozenAgentRuntimeConfig,
    ) -> Result<ActivatedPiSession> {
        if !self.is_quiescent().await {
            return Err(activation_failure(
                PiActivationFailureKind::ActivationFailed,
                "Pi Host is not quiescent for Session activation",
            ));
        }
        if self.remote_settings.is_some() {
            return self.activate_remote(seed, frozen_runtime).await;
        }
        let generation = self.binding_generation.fetch_add(1, Ordering::AcqRel) + 1;
        // A guarded Host is bound to exactly one Run: its guard, its grant file and its log were all
        // materialized at spawn. Re-activating it for a different Run would let that Run's tools run
        // under the previous grant, so this is refused outright instead of re-pointed.
        if let Some(grant) = self.file_grant.as_ref() {
            if grant.run_id != seed.agent_run_id || grant.execution_epoch != seed.execution_epoch {
                return Err(activation_failure(
                    PiActivationFailureKind::ActivationFailed,
                    "Pi Host file grant is bound to another AgentRun",
                ));
            }
        }
        if let Some(hook) = self.pi_hook.as_ref() {
            if hook.agent_run_id != seed.agent_run_id
                || hook.execution_epoch != seed.execution_epoch
            {
                return Err(activation_failure(
                    PiActivationFailureKind::ActivationFailed,
                    "Pi Host local hook is bound to another AgentRun",
                ));
            }
        }
        let document = seed.document(&self.host_instance_id, generation);
        write_private_json(&self.binding_path, &document).map_err(|error| {
            activation_failure(PiActivationFailureKind::ActivationFailed, error)
        })?;
        *self.binding_document.write().await = Some(document.clone());
        *self.managed_session_state.write().await = None;
        // The previous generation's guard ACK must never satisfy the next generation's gate.
        *self.guard_state.write().await = None;
        // Ignore the preflight Session's receipt: this Run needs a fresh
        // post-reset native extension activation before any model prompt.
        let purge_receipt_offset = self
            .purge_receipt_path
            .as_ref()
            .map(|path| std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0));
        let hook_receipt_offset = self.pi_hook.as_ref().map(|hook| {
            std::fs::metadata(&hook.receipts_path)
                .map(|meta| meta.len())
                .unwrap_or(0)
        });

        if let Some(expected_session_id) = seed.expected_native_session_id.as_deref() {
            let locator = read_session_locator(locator_root, expected_session_id, &self.cwd)
                .map_err(|error| {
                    activation_failure(
                        if switch_target_is_explicitly_unavailable(&error) {
                            PiActivationFailureKind::ResumeContinuityLost
                        } else {
                            PiActivationFailureKind::ActivationFailed
                        },
                        error,
                    )
                })?;
            let response = match self
                .command(
                    "switch_session",
                    json!({"sessionPath": locator.session_file}),
                )
                .await
            {
                Ok(response) => response,
                Err(error) if switch_target_is_explicitly_unavailable(&error) => {
                    return Err(activation_failure(
                        PiActivationFailureKind::ResumeContinuityLost,
                        error,
                    ));
                }
                Err(error) => {
                    return Err(activation_failure(
                        PiActivationFailureKind::ActivationFailed,
                        error,
                    ));
                }
            };
            ensure_session_replacement_succeeded(&response, "switch_session").map_err(|error| {
                activation_failure(PiActivationFailureKind::ActivationFailed, error)
            })?;
        } else {
            let response = self
                .command("new_session", json!({}))
                .await
                .map_err(|error| {
                    activation_failure(PiActivationFailureKind::ActivationFailed, error)
                })?;
            ensure_session_replacement_succeeded(&response, "new_session").map_err(|error| {
                activation_failure(PiActivationFailureKind::ActivationFailed, error)
            })?;
        }
        // A restored Session may have a different thinking level from the global
        // default. Pi's set_model resets it even when selecting the same model.
        // Read the activated Session, never the previous Host's cached identity.
        let activated_state = self
            .command("get_state", json!({}))
            .await
            .map_err(|error| {
                activation_failure(PiActivationFailureKind::ActivationFailed, error)
            })?;
        let exact_resume = seed.expected_native_session_id.is_some();
        let (activated_session_id, activated_session_file) = validate_host_session_state(
            &activated_state,
            seed.expected_native_session_id.as_deref(),
            locator_root,
            &self.cwd,
        )
        .map_err(|error| {
            activation_failure(
                if exact_resume && switch_target_is_explicitly_unavailable(&error) {
                    PiActivationFailureKind::ResumeContinuityLost
                } else {
                    PiActivationFailureKind::ActivationFailed
                },
                error,
            )
        })?;
        let managed_session_state = self
            .managed_session_state
            .read()
            .await
            .clone()
            .context("Pi managed Extension did not report Session state")
            .map_err(|error| {
                activation_failure(PiActivationFailureKind::ActivationFailed, error)
            })?;
        validate_managed_session_state(
            &managed_session_state,
            &document,
            &activated_session_id,
            &activated_session_file,
            &self.cwd,
        )
        .map_err(|error| activation_failure(PiActivationFailureKind::ActivationFailed, error))?;
        if let Some(offset) = purge_receipt_offset {
            self.await_purge_receipt(seed, offset)
                .await
                .map_err(|error| {
                    activation_failure(PiActivationFailureKind::ActivationFailed, error)
                })?;
        }
        if let Some(offset) = hook_receipt_offset {
            self.await_hook_ready(seed, &activated_session_id, offset)
                .await
                .map_err(|error| {
                    activation_failure(PiActivationFailureKind::ActivationFailed, error)
                })?;
        }
        let options = frozen_runtime.model.options.as_object().ok_or_else(|| {
            activation_failure(
                PiActivationFailureKind::ConfigurationFailed,
                "Pi model options must be an object",
            )
        })?;
        for (key, value) in options {
            if key != "thinking_level" || !value.is_string() {
                return Err(activation_failure(
                    PiActivationFailureKind::ConfigurationFailed,
                    format!("unsupported Pi model option: {key}"),
                ));
            }
        }
        let mut available_thinking_levels = None;
        let mut effective_model_id = frozen_runtime.model.model_id.clone();
        if frozen_runtime.model.model_id != PI_RUNTIME_DEFAULT_MODEL_ID {
            let available_models = self
                .command("get_available_models", json!({}))
                .await
                .map_err(|error| {
                    activation_failure(PiActivationFailureKind::ConfigurationFailed, error)
                })?;
            let (requested_provider, requested_model_id) =
                parse_explicit_model_id(&frozen_runtime.model.model_id).map_err(|error| {
                    activation_failure(PiActivationFailureKind::ConfigurationFailed, error)
                })?;
            let catalog_models = available_models
                .pointer("/data/models")
                .and_then(Value::as_array);
            let selected_model = catalog_models.into_iter().flatten().find(|model| {
                model.get("provider").and_then(Value::as_str) == Some(requested_provider.as_str())
                    && model.get("id").and_then(Value::as_str) == Some(requested_model_id.as_str())
            });
            let (provider, model_id, selected_model) = if let Some(model) = selected_model {
                (requested_provider, requested_model_id, model)
            } else if requested_provider == "loom" {
                let fallback = catalog_models.into_iter().flatten().find(|model| {
                    model.get("provider").and_then(Value::as_str)
                        == Some(loom_core::pi_provider_settings::PROVIDER_ID)
                        && model.get("id").and_then(Value::as_str)
                            == Some(loom_core::pi_provider_settings::DEFAULT_MODEL_ID)
                });
                let Some(fallback) = fallback else {
                    return Err(activation_failure(
                        PiActivationFailureKind::ConfigurationFailed,
                        format!(
                            "Pi explicit provider={requested_provider} model={requested_model_id} is unavailable"
                        ),
                    ));
                };
                // The managed `loom` provider catalog is owned by LOOM and may
                // legitimately rotate across package upgrades. An old saved member
                // selection falls back to the current managed model instead of
                // bricking the seeded 主助手. Foreign providers keep the strict
                // explicit-selection failure.
                effective_model_id = loom_core::pi_provider_settings::default_model_identity();
                (
                    loom_core::pi_provider_settings::PROVIDER_ID.to_string(),
                    loom_core::pi_provider_settings::DEFAULT_MODEL_ID.to_string(),
                    fallback,
                )
            } else {
                return Err(activation_failure(
                    PiActivationFailureKind::ConfigurationFailed,
                    format!(
                        "Pi explicit provider={requested_provider} model={requested_model_id} is unavailable"
                    ),
                ));
            };
            available_thinking_levels =
                crate::agent_runtime_adapter::pi_thinking_levels(selected_model);
            if !host_model_matches(&activated_state, &provider, &model_id) {
                self.command(
                    "set_model",
                    json!({"provider": provider, "modelId": model_id}),
                )
                .await
                .map_err(|error| {
                    activation_failure(PiActivationFailureKind::ConfigurationFailed, error)
                })?;
            }
        }
        if let Some(thinking_level) = frozen_runtime
            .model
            .options
            .get("thinking_level")
            .and_then(Value::as_str)
        {
            self.command("set_thinking_level", json!({"level": thinking_level}))
                .await
                .map_err(|error| {
                    activation_failure(
                        PiActivationFailureKind::ConfigurationFailed,
                        format!(
                            "Pi model {} rejected thinking_level={thinking_level}: {error:#}",
                            frozen_runtime.model.model_id
                        ),
                    )
                })?;
        }
        let state = self
            .command("get_state", json!({}))
            .await
            .map_err(|error| {
                activation_failure(PiActivationFailureKind::ActivationFailed, error)
            })?;
        let (session_id, session_file) = validate_host_session_state(
            &state,
            seed.expected_native_session_id.as_deref(),
            locator_root,
            &self.cwd,
        )
        .map_err(|error| activation_failure(PiActivationFailureKind::ActivationFailed, error))?;
        if session_id != activated_session_id || session_file != activated_session_file {
            return Err(activation_failure(
                PiActivationFailureKind::ActivationFailed,
                "Pi Session identity changed while applying model configuration",
            ));
        }
        let (provider, model_id, thinking_level, model_supports_images) =
            validate_host_model_state(&state, &effective_model_id).map_err(|error| {
                activation_failure(PiActivationFailureKind::ConfigurationFailed, error)
            })?;
        if let Some(requested) = options
            .get("thinking_level")
            .and_then(Value::as_str)
            .filter(|requested| *requested != thinking_level)
        {
            let available = available_thinking_levels
                .as_ref()
                .map(|levels| format!(", available={}", levels.join(",")))
                .unwrap_or_default();
            return Err(activation_failure(
                PiActivationFailureKind::ConfigurationFailed,
                format!(
                    "Pi provider={provider} model={model_id} did not apply thinking_level: requested={requested}, observed={thinking_level}{available}"
                ),
            ));
        }
        let managed_session_state = self
            .managed_session_state
            .read()
            .await
            .clone()
            .context("Pi managed Extension did not report Session state")
            .map_err(|error| {
                activation_failure(PiActivationFailureKind::ActivationFailed, error)
            })?;
        validate_managed_session_state(
            &managed_session_state,
            &document,
            &session_id,
            &session_file,
            &self.cwd,
        )
        .map_err(|error| activation_failure(PiActivationFailureKind::ActivationFailed, error))?;
        write_session_locator(
            locator_root,
            &session_id,
            &session_file,
            &self.cwd,
            seed.expected_native_session_id.is_some(),
        )
        .map_err(|error| activation_failure(PiActivationFailureKind::ActivationFailed, error))?;
        let model_fingerprint =
            short_digest(format!("{provider}\0{model_id}\0{thinking_level}").as_bytes());
        *self.session_id.write().await = session_id.clone();
        *self.session_file.write().await = session_file.clone();
        *self.model_identity.write().await = Some((provider, model_id, thinking_level));
        Ok(ActivatedPiSession {
            session_id,
            session_file,
            model_fingerprint,
            model_supports_images,
        })
    }

    async fn activate_remote(
        &self,
        seed: &PiBindingSeed,
        runtime: &FrozenAgentRuntimeConfig,
    ) -> Result<ActivatedPiSession> {
        let settings = self
            .remote_settings
            .as_ref()
            .context("remote_pi_settings_required")?;
        let binding = &settings.binding;
        anyhow::ensure!(
            binding.agent_run_id == seed.agent_run_id
                && binding.execution_epoch == seed.execution_epoch
                && binding.native_binding_id == seed.native_binding_id
                && binding.native_binding_generation == seed.native_binding_generation
                && binding.expected_native_session_id == seed.expected_native_session_id,
            "remote_pi_binding_mismatch"
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if self.managed_session_state.read().await.is_some()
                && (settings.file_grant.is_none() || self.guard_state.read().await.is_some())
            {
                break;
            }
            anyhow::ensure!(
                self.is_alive() && tokio::time::Instant::now() < deadline,
                "remote_pi_native_receipt_missing"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let state = self.command("get_state", json!({})).await?;
        let session = self
            .managed_session_state
            .read()
            .await
            .clone()
            .context("remote_pi_session_missing")?;
        let id = state
            .pointer("/data/sessionId")
            .and_then(Value::as_str)
            .context("remote_pi_session_missing")?;
        let file = state
            .pointer("/data/sessionFile")
            .and_then(Value::as_str)
            .context("remote_pi_session_file_missing")?;
        anyhow::ensure!(
            uuid::Uuid::parse_str(id)?.hyphenated().to_string() == id
                && binding
                    .expected_native_session_id
                    .as_deref()
                    .is_none_or(|expected| expected == id)
                && session.schema_version == 3
                && session.extension_version == PI_HOST_EXTENSION_VERSION
                && session.host_instance_id == self.host_instance_id
                && session.host_binding_generation == 1
                && session.session_id == id
                && session.session_file == file
                && session.cwd == self.cwd.to_string_lossy()
                && session.native_session_verified
                    == Some(json!({"sessionId":id,"cwd":session.cwd}))
                && session.bootstrap_payload_digest.as_deref()
                    == Some(binding.bootstrap_payload_digest.as_str()),
            "remote_pi_session_evidence_mismatch"
        );
        if let Some(grant) = &settings.file_grant {
            let observed = self
                .guard_state
                .read()
                .await
                .clone()
                .context("remote_pi_guard_missing")?;
            anyhow::ensure!(
                observed.schema_version == super::PI_MANAGED_GUARD_SCHEMA_VERSION
                    && observed.extension_version == PI_HOST_EXTENSION_VERSION
                    && observed.host_instance_id == self.host_instance_id
                    && observed.host_binding_generation == 1
                    && observed.run_id == grant.run_id
                    && observed.bot_id == grant.bot_id
                    && observed.execution_epoch == grant.execution_epoch
                    && observed.allowed_tools == grant.allowed_tools
                    && observed.workspace_real == session.cwd
                    && observed.expires_at_epoch_ms == grant.expires_at_epoch_ms
                    && observed.claim_id == grant.claim_id
                    && observed.fence_generation == grant.fence_generation
                    && observed.lease_expires_at_epoch_ms == grant.lease_expires_at_epoch_ms
                    && observed.requires_claim == grant.requires_claim
                    && now_epoch_ms() < grant.expires_at_epoch_ms,
                "remote_pi_guard_mismatch"
            );
            let receipt = observed
                .native_receipt
                .context("remote_pi_guard_receipt_missing")?;
            let ready = &receipt["guardReady"];
            anyhow::ensure!(
                ready["t"] == "guard_ready"
                    && ready["runId"] == grant.run_id
                    && ready["botId"] == grant.bot_id
                    && ready["workspaceReal"] == observed.workspace_real
                    && ready["expiresAtEpochMs"] == grant.expires_at_epoch_ms
                    && receipt["guardSelftest"]["t"] == "guard_selftest"
                    && receipt["guardSelftest"]["failures"] == 0,
                "remote_pi_guard_not_ready"
            );
        }
        if settings.pi_purge.is_some() {
            let receipt = session
                .purge_receipt
                .as_ref()
                .context("remote_pi_purge_receipt_missing")?;
            anyhow::ensure!(
                receipt["schema"] == "loom.pi-purge.receipt.v1"
                    && receipt["runtimeEvidence"] == "native_extension_local"
                    && receipt["hook"] == "session_start"
                    && receipt["runId"] == seed.agent_run_id
                    && receipt["botId"]
                        == settings
                            .file_grant
                            .as_ref()
                            .context("remote_pi_purge_grant_missing")?
                            .bot_id
                    && receipt["executionEpoch"] == seed.execution_epoch
                    && receipt["mode"] == "append"
                    && receipt["activated"] == true
                    && receipt["providerPromptSeen"] == false,
                "remote_pi_purge_refused"
            );
        }
        anyhow::ensure!(
            runtime
                .model
                .options
                .as_object()
                .is_some_and(|options| options.keys().all(|key| key == "thinking_level")),
            "remote_pi_model_options_invalid"
        );
        self.configure_remote_model(&state, runtime).await?;
        let final_state = self.command("get_state", json!({})).await?;
        anyhow::ensure!(
            final_state
                .pointer("/data/sessionId")
                .and_then(Value::as_str)
                == Some(id)
                && final_state
                    .pointer("/data/sessionFile")
                    .and_then(Value::as_str)
                    == Some(file),
            "remote_pi_session_changed"
        );
        let (provider, model, thinking, images) =
            validate_host_model_state(&final_state, &runtime.model.model_id)?;
        anyhow::ensure!(
            runtime
                .model
                .options
                .get("thinking_level")
                .and_then(Value::as_str)
                .is_none_or(|level| level == thinking),
            "remote_pi_thinking_mismatch"
        );
        *self.session_id.write().await = id.to_string();
        *self.session_file.write().await = PathBuf::from(file);
        *self.model_identity.write().await =
            Some((provider.clone(), model.clone(), thinking.clone()));
        Ok(ActivatedPiSession {
            session_id: id.to_string(),
            session_file: PathBuf::from(file),
            model_fingerprint: short_digest(format!("{provider}\0{model}\0{thinking}").as_bytes()),
            model_supports_images: images,
        })
    }

    async fn configure_remote_model(
        &self,
        state: &Value,
        runtime: &FrozenAgentRuntimeConfig,
    ) -> Result<()> {
        if runtime.model.model_id != PI_RUNTIME_DEFAULT_MODEL_ID {
            let (provider, model) = parse_explicit_model_id(&runtime.model.model_id)?;
            // set_model resets native thinking, even for the already selected model.
            if !host_model_matches(state, &provider, &model) {
                self.command("set_model", json!({"provider":provider,"modelId":model}))
                    .await?;
            }
        }
        if let Some(level) = runtime.model.options.get("thinking_level") {
            anyhow::ensure!(level.is_string(), "remote_pi_thinking_invalid");
            self.command("set_thinking_level", json!({"level":level}))
                .await?;
        }
        Ok(())
    }

    async fn await_purge_receipt(&self, seed: &PiBindingSeed, previous_size: u64) -> Result<()> {
        let path = self
            .purge_receipt_path
            .as_ref()
            .context("pi_purge_not_staged")?;
        let bot_id = &self
            .file_grant
            .as_ref()
            .context("pi_purge_file_grant_missing")?
            .bot_id;
        let until = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            if let Ok(metadata) = std::fs::symlink_metadata(path) {
                anyhow::ensure!(
                    metadata.is_file() && !metadata.file_type().is_symlink(),
                    "pi_purge_receipt_invalid_file"
                );
                anyhow::ensure!(metadata.len() <= 128 * 1024, "pi_purge_receipt_oversized");
                if metadata.len() > previous_size {
                    let content = std::fs::read(path)?;
                    let offset = usize::try_from(previous_size)?;
                    anyhow::ensure!(offset <= content.len(), "pi_purge_receipt_truncated");
                    for line in String::from_utf8_lossy(&content[offset..]).lines() {
                        let Ok(record) = serde_json::from_str::<Value>(line) else {
                            continue;
                        };
                        if record.get("hook").and_then(Value::as_str) != Some("session_start") {
                            continue;
                        }
                        anyhow::ensure!(
                            record.get("schema").and_then(Value::as_str)
                                == Some("loom.pi-purge.receipt.v1")
                                && record.get("runtimeEvidence").and_then(Value::as_str)
                                    == Some("native_extension_local")
                                && record.get("providerPromptSeen").and_then(Value::as_bool)
                                    == Some(false)
                                && record.get("runId").and_then(Value::as_str)
                                    == Some(seed.agent_run_id.as_str())
                                && record.get("botId").and_then(Value::as_str)
                                    == Some(bot_id.as_str())
                                && record.get("executionEpoch").and_then(Value::as_i64)
                                    == Some(seed.execution_epoch)
                                && record.get("mode").and_then(Value::as_str) == Some("append")
                                && record.get("activated").and_then(Value::as_bool) == Some(true),
                            "pi_purge_native_activation_refused"
                        );
                        return Ok(());
                    }
                }
            }
            if tokio::time::Instant::now() >= until {
                bail!("pi_purge_native_activation_receipt_missing");
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    async fn await_hook_ready(
        &self,
        seed: &PiBindingSeed,
        expected_session_id: &str,
        previous_size: u64,
    ) -> Result<()> {
        let hook = self.pi_hook.as_ref().context("pi_hook_not_staged")?;
        let until = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            if let Ok(metadata) = std::fs::symlink_metadata(&hook.receipts_path) {
                anyhow::ensure!(
                    metadata.is_file() && !metadata.file_type().is_symlink(),
                    "pi_hook_receipt_invalid_file"
                );
                anyhow::ensure!(
                    metadata.len() <= MAX_PI_HOOK_RECEIPTS_BYTES,
                    "pi_hook_receipt_oversized"
                );
                if metadata.len() > previous_size {
                    let content = std::fs::read(&hook.receipts_path)?;
                    let offset = usize::try_from(previous_size)?;
                    anyhow::ensure!(offset <= content.len(), "pi_hook_receipt_truncated");
                    for line in String::from_utf8_lossy(&content[offset..]).lines() {
                        let Ok(record) = serde_json::from_str::<Value>(line) else {
                            continue;
                        };
                        if record.get("kind").and_then(Value::as_str) != Some("ready") {
                            continue;
                        }
                        anyhow::ensure!(
                            record.get("sessionId").and_then(Value::as_str)
                                == Some(expected_session_id)
                                && record.get("agentRunId").and_then(Value::as_str)
                                    == Some(seed.agent_run_id.as_str())
                                && record.get("executionEpoch").and_then(Value::as_i64)
                                    == Some(seed.execution_epoch)
                                && record.get("snapshotDigest").and_then(Value::as_str)
                                    == Some(hook.snapshot_digest.as_str()),
                            "pi_hook_ready_receipt_mismatch"
                        );
                        return Ok(());
                    }
                }
            }
            if tokio::time::Instant::now() >= until {
                bail!("pi_hook_ready_receipt_missing");
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    fn drain_pi_hook_receipts(&self, expected_session_id: &str) -> Result<Vec<Value>> {
        let Some(hook) = self.pi_hook.as_ref() else {
            return Ok(Vec::new());
        };
        read_pi_hook_receipts(hook, expected_session_id)
    }

    async fn bind(&self, owner: PiRuntimeOwner) -> Result<()> {
        let mut current = self.owner.write().await;
        if current.is_some() {
            bail!("Pi Host already has an active AgentRun owner");
        }
        // The subagent window/slots/abort state belong to one parent Run. Rebinding resets them
        // only when the previous Run left nothing unsettled; otherwise the Host must be stopped.
        self.subagents
            .reset(&owner.agent_run_id, owner.execution_epoch)
            .context("Pi Host cannot be rebound with an unsettled read-only child")?;
        *current = Some(owner);
        Ok(())
    }

    async fn unbind_and_clear(&self, owner: &PiRuntimeOwner) -> Result<()> {
        // A released Host must never leave a read-only child behind, and the slot is only released
        // after the child's process tree is confirmed empty. Do this BEFORE taking the owner lock:
        // child teardown never reads it.
        self.abort_subagents(SubagentAbortReason::ParentExited);
        if !self.drain_subagents(SUBAGENT_STOP_BUDGET).await {
            bail!("Pi Host release could not confirm the read-only subagent teardown");
        }
        let mut current = self.owner.write().await;
        if current.as_ref().is_some_and(|current| current != owner) {
            bail!("Pi Host owner changed before cleanup");
        }
        let binding = self
            .binding_document
            .read()
            .await
            .clone()
            .context("Pi Host binding disappeared before cleanup")?;
        if binding.agent_run_id != owner.agent_run_id
            || binding.execution_epoch != owner.execution_epoch
        {
            bail!("Pi Host binding changed before cleanup");
        }
        if self.remote_settings.is_some() {
            // Receipt wait WITHOUT the child mutex (the future owns its control handles).
            let pending = self
                .child
                .lock()
                .await
                .confirm_remote_cleanup(Duration::from_secs(5));
            match pending.await {
                Ok(()) => {
                    // The Node receipt proves the remote tree stopped: the Host is DEAD, not
                    // merely poisoned. Every later RPC refuses on the same fact.
                    self.alive.store(false, Ordering::Release);
                }
                Err(error) => {
                    // Unknown outcome: never claim stopped. The transport may still work, so
                    // `alive` stays true; poison blocks new authorization/RPC use, and the
                    // binding/owner are RETAINED so the exit/cleanup path can still act on and
                    // re-confirm this Host.
                    self.poisoned.store(true, Ordering::Release);
                    return Err(error).context("remote Pi cleanup could not be confirmed");
                }
            }
        } else {
            std::fs::remove_file(&self.binding_path)
                .context("failed to clear the private Pi Host binding")?;
        }
        *self.binding_document.write().await = None;
        *current = None;
        Ok(())
    }

    async fn detach_and_flush_ingress(&self, owner: &PiRuntimeOwner) -> bool {
        let mut current = self.owner.write().await;
        if current.as_ref() != Some(owner) {
            return false;
        }
        *current = None;
        let (acknowledgement, receiver) = oneshot::channel();
        if self
            .incoming
            .send(PiIncoming::IngressFlushed { acknowledgement })
            .is_err()
        {
            return false;
        }
        drop(current);
        timeout(Duration::from_secs(2), receiver).await.is_ok()
    }

    pub(crate) fn host_instance_id(&self) -> &str {
        &self.host_instance_id
    }

    /// The frozen Session bootstrap this Host launched the current Run with, so a read-only
    /// subagent child inherits the SAME frozen Rules projection instead of re-reading the mutable
    /// member selection (which may already belong to the next Run).
    ///
    /// The caller names the Run/epoch it believes it is serving (`PiRuntime`'s own view), so this is
    /// deliberately not "whatever the Host owns right now": the frozen binding, the live owner and
    /// the request must all agree, and the bootstrap bytes must still hash to the digest the launch
    /// recorded.
    ///
    /// `Ok(None)` means only one thing: this Host carries no frozen binding document at all
    /// (released, or never activated), so there is nothing to inherit. Anything that cannot be
    /// proven — no live owner, another Host instance, another Run or epoch, a rewritten bootstrap —
    /// is an error, because a child that silently loses its inherited Rules is worse than no child.
    ///
    /// Both locks are taken as separate short reads, exactly like [`Self::route_message`]:
    /// `bind`/`release`/`cleanup_for_release` hold `owner` while they read the binding, so nesting
    /// these two in the opposite order would invert that order.
    pub(crate) async fn frozen_bootstrap(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Result<Option<String>> {
        let Some(binding) = self.binding_document.read().await.clone() else {
            return Ok(None);
        };
        let owner = self
            .owner
            .read()
            .await
            .clone()
            .context("Pi frozen bootstrap has no live AgentRun owner")?;
        anyhow::ensure!(
            binding.host_instance_id == self.host_instance_id,
            "Pi frozen bootstrap belongs to another Host instance"
        );
        anyhow::ensure!(
            binding.agent_run_id == owner.agent_run_id
                && binding.execution_epoch == owner.execution_epoch
                && binding.agent_run_id == agent_run_id
                && binding.execution_epoch == execution_epoch,
            "Pi frozen bootstrap belongs to another AgentRun"
        );
        // Same derivation the launch paths record (`bootstrap_payload_digest`), so a bootstrap
        // rewritten or relocated after the launch can never be inherited as if it were frozen.
        anyhow::ensure!(
            format!("{:x}", Sha256::digest(binding.bootstrap.as_bytes()))
                == binding.bootstrap_payload_digest,
            "Pi frozen bootstrap no longer matches its recorded digest"
        );
        Ok(Some(binding.bootstrap))
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        self.child.try_lock().ok().and_then(|child| child.id())
    }

    pub(crate) fn executable_path(&self) -> &Path {
        &self.executable_path
    }

    pub(crate) fn cwd(&self) -> &Path {
        &self.cwd
    }

    /// The provider/model/thinking identity the parent activated. A read-only child must select the
    /// SAME model explicitly; it cannot rely on Pi's default choice.
    pub(crate) async fn model_identity(&self) -> Option<(String, String, String)> {
        self.model_identity.read().await.clone()
    }

    pub(crate) fn private_runtime_dir(&self) -> &Path {
        &self.private_runtime_dir
    }

    pub(crate) fn launch_environment(
        &self,
    ) -> Option<&loom_core::member_environment::LaunchEnvironment> {
        self.launch_environment.as_ref()
    }

    pub(crate) fn subagent_gate(&self) -> &Arc<SubagentGate> {
        &self.subagents
    }

    pub(crate) fn abort_subagents(&self, reason: SubagentAbortReason) {
        self.subagents.abort(reason);
    }

    pub(crate) async fn drain_subagents(&self, budget: Duration) -> bool {
        self.subagents.wait_drained(budget).await
    }

    /// Clone-able handle of the existing Pi ingress channel; a Core-owned subagent audit is sent
    /// through it as [`PiIncoming::SubagentAudit`], never through a second channel or inbox.
    pub(crate) fn audit_sender(&self) -> mpsc::UnboundedSender<PiIncoming> {
        self.incoming.clone()
    }

    /// The guard grant this Host is running under *now*.
    ///
    /// The launch-time grant is only the baseline: `loom.claim` (and a takeover fence) re-issues
    /// `guard-grant.json` in place. A child derivation must read that same live document, because a
    /// read-only child is still the parent Run's authorization and can never be derived from a stale
    /// snapshot. A missing or identity-changed document is an error (fail closed).
    pub(crate) fn live_file_grant(&self) -> Result<Option<PiFileGrant>> {
        let Some(launch) = self.file_grant.as_ref() else {
            return Ok(None);
        };
        let path = self.config_root.join(GUARD_GRANT_FILE_NAME);
        let bytes = std::fs::read(&path).with_context(|| {
            format!(
                "Pi parent file grant document is unreadable: {}",
                path.display()
            )
        })?;
        let live = launch
            .live_document(&bytes)
            .context("Pi parent file grant document is not this Run's grant")?;
        Ok(Some(live))
    }

    pub(crate) fn builtin_tool_process_config(&self) -> Option<&BuiltinToolProcessConfig> {
        self.builtin_tools.as_ref()
    }

    pub(crate) fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !self.poisoned.load(Ordering::Acquire)
    }

    pub(crate) fn is_remote(&self) -> bool {
        self.remote_settings.is_some()
    }

    pub(crate) async fn is_quiescent(&self) -> bool {
        self.is_alive()
            && !self.streaming.load(Ordering::Acquire)
            && self.pending.lock().await.is_empty()
            && self.owner.read().await.is_none()
    }

    pub(crate) async fn force_reap_until(&self, deadline: tokio::time::Instant) -> bool {
        self.alive.store(false, Ordering::Release);
        self.abort_subagents(SubagentAbortReason::ParentExited);
        let Ok(mut child) = tokio::time::timeout_at(deadline, self.child.lock()).await else {
            return false;
        };
        let _ = child.force_terminate_tree();
        let reaped = matches!(
            tokio::time::timeout_at(deadline, child.wait()).await,
            Ok(Ok(_))
        );
        if self.remote_settings.is_some() {
            // A remote receipt can land after the stop budget: give it a 2s floor.
            let budget = deadline.saturating_duration_since(tokio::time::Instant::now());
            let receipt = child
                .confirm_remote_cleanup(budget.max(Duration::from_secs(2)))
                .await
                .is_ok();
            let drained = self
                .drain_subagents(deadline.saturating_duration_since(tokio::time::Instant::now()))
                .await;
            return receipt && drained;
        }
        let _ = std::fs::remove_dir_all(&self.config_root);
        let drained = self
            .drain_subagents(deadline.saturating_duration_since(tokio::time::Instant::now()))
            .await;
        reaped && drained
    }

    /// Deliver one claim patch through the existing native `prompt` RPC as an extension command.
    ///
    /// The managed extension registers the command at load time (guarded for APIs without
    /// `registerCommand`), so a `/` message is intercepted by the handler instead of being queued.
    /// Response contract per the installed Pi types: a prompt response carries `command` +
    /// `success` and NO data; newer builds add `data.disposition` — an existing disposition that is
    /// not `"handled"` proves the text was queued, never applied. The authoritative proof of an
    /// applied rewrite is the guard-ack readback, not this response.
    async fn deliver_remote_grant_refresh(&self, patch: &Value) -> Result<()> {
        let payload = serde_json::to_string(patch).context("remote grant refresh payload")?;
        anyhow::ensure!(
            !payload.contains('\n'),
            "remote grant refresh payload must be one line"
        );
        let response = self
            .command(
                "prompt",
                json!({"message": format!("/{} {}", LOOM_GRANT_REISSUE_COMMAND, payload)}),
            )
            .await?;
        anyhow::ensure!(
            response.get("command").and_then(Value::as_str) == Some("prompt"),
            "remote_pi_grant_refresh_response_invalid"
        );
        if let Some(disposition) = response
            .pointer("/data/disposition")
            .and_then(Value::as_str)
        {
            anyhow::ensure!(
                disposition == "handled",
                "remote_pi_grant_refresh_not_intercepted"
            );
        }
        Ok(())
    }

    /// Verified readback of the refreshed grant: the extension republishes the guard
    /// acknowledgement after the atomic rewrite, and this Host captures every
    /// `loom-managed-guard-state` status message mid-stream. Unverified within the budget answers
    /// `false` — the caller then fails closed to the between-turn replacement.
    async fn await_remote_grant_ack(&self, patch: &Value, budget: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + budget;
        loop {
            let verified = self.guard_state.read().await.as_ref().is_some_and(|state| {
                state.claim_id
                    == patch
                        .get("claimId")
                        .and_then(Value::as_str)
                        .unwrap_or("\u{0}")
                    && state.fence_generation
                        == patch
                            .get("fenceGeneration")
                            .and_then(Value::as_i64)
                            .unwrap_or(-1)
                    && state.lease_expires_at_epoch_ms
                        == patch
                            .get("leaseExpiresAtEpochMs")
                            .and_then(Value::as_i64)
                            .unwrap_or(-1)
                    && state.requires_claim
                        == patch
                            .get("requiresClaim")
                            .and_then(Value::as_bool)
                            .unwrap_or(!state.requires_claim)
            });
            if verified {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn active_remote_grant(&self) -> Option<loom_protocol::run_bundle::PiRemoteFileGrantV1> {
        self.active_grant
            .lock()
            .ok()
            .and_then(|active| active.clone())
    }

    fn set_active_remote_grant(&self, grant: loom_protocol::run_bundle::PiRemoteFileGrantV1) {
        if let Ok(mut active) = self.active_grant.lock() {
            *active = Some(grant);
        }
    }

    /// Explicitly stop a Host whose grant refresh ended unknown: no live poisoned process, no
    /// queued control prompt can ever be consumed. Bounded total stop (force + receipt confirm
    /// ≤5s, mutex-free), then the standard exit event settles the Run (forget + fleet release +
    /// reconcile) with a typed public failure. Abort capability is preserved: after this the
    /// Runtime is gone, so there is nothing left to abort.
    async fn fail_remote_grant_refresh(&self, detail: String) {
        self.poisoned.store(true, Ordering::Release);
        self.emit_diagnostic("grant-refresh", &detail).await;
        self.shutdown_and_reap_with_status().await;
        let owner = self.owner.read().await.clone();
        if let Some(owner) = owner {
            let _ = self.incoming.send(PiIncoming::Exited {
                host_instance_id: self.host_instance_id.clone(),
                agent_run_id: owner.agent_run_id,
                execution_epoch: owner.execution_epoch,
                failure: Some(PiTransportFailure::ReadFailed),
            });
        }
    }

    fn spawn_remote_liveness_watcher(host: &Arc<Self>) {
        let host = Arc::downgrade(host);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(REMOTE_LIVENESS_PROBE_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let Some(host) = host.upgrade() else {
                    return;
                };
                if !host.is_alive()
                    || host.poisoned.load(Ordering::Acquire)
                    || host.remote_settings.is_none()
                {
                    return;
                }
                let Some(owner) = host.owner.read().await.clone() else {
                    continue;
                };
                // Bounded, read-only health probe over the EXISTING native RPC. It is not an idle
                // timeout on the event stream (model work may stay silent for minutes); it asks
                // the CLI for state and fails only when the transport or the CLI cannot answer.
                // A dead Node fails the pipe write immediately, so the native wait terminates
                // promptly instead of blocking forever on a detached pipe.
                let probe = timeout(PI_COMMAND_TIMEOUT, host.command("get_state", json!({}))).await;
                if matches!(probe, Ok(Ok(_))) {
                    continue;
                }
                host.poisoned.store(true, Ordering::Release);
                host.abort_subagents(SubagentAbortReason::ParentExited);
                let _ = host.incoming.send(PiIncoming::Exited {
                    host_instance_id: host.host_instance_id.clone(),
                    agent_run_id: owner.agent_run_id,
                    execution_epoch: owner.execution_epoch,
                    failure: Some(PiTransportFailure::ReadFailed),
                });
                return;
            }
        });
    }

    async fn shutdown_and_reap_with_status(&self) -> bool {
        self.alive.store(false, Ordering::Release);
        self.abort_subagents(SubagentAbortReason::ParentExited);
        if self.remote_settings.is_some() {
            // Remote R08: the ≤5s cancel budget covers ONE bounded teardown — straight to force,
            // no staged graceful wait, and the receipt confirmation never holds the child mutex
            // (the future owns cloned control handles).
            let pending = {
                let mut child = self.child.lock().await;
                let _ = child.force_terminate_tree();
                child.confirm_remote_cleanup(Duration::from_secs(5))
            };
            let receipt = pending.await.is_ok();
            let drained = self.drain_subagents(SUBAGENT_STOP_BUDGET).await;
            return receipt && drained;
        }
        let reaped_gracefully = {
            let mut child = self.child.lock().await;
            let _ = child.request_graceful_termination();
            matches!(
                timeout(Duration::from_secs(3), child.wait()).await,
                Ok(Ok(_))
            )
        };
        {
            let mut child = self.child.lock().await;
            if !reaped_gracefully {
                let _ = child.force_terminate_tree();
                let _ = timeout(Duration::from_secs(1), child.wait()).await;
            }
            let _ = child.force_terminate_tree();
        }
        let _ = std::fs::remove_dir_all(&self.config_root);
        let drained = self.drain_subagents(SUBAGENT_STOP_BUDGET).await;
        reaped_gracefully && drained
    }

    pub(crate) async fn shutdown_and_reap(&self) {
        let _ = self.shutdown_and_reap_with_status().await;
    }

    async fn capture_managed_guard_state(&self, message: &Value) -> Result<()> {
        let text = message
            .get("statusText")
            .and_then(Value::as_str)
            .context("Pi managed guard state has no status text")?;
        let state: PiManagedGuardState =
            serde_json::from_str(text).context("Pi managed guard state is invalid")?;
        *self.guard_state.write().await = Some(state);
        Ok(())
    }

    /// Re-issue this Host's guard grant document for the claim the Run holds now (P0 step 3).
    ///
    /// A Run earns its write authorisation when its LOOM claim exists, and that claim can appear or
    /// advance *after* the Host started (r9: the Run starts, then claims six seconds later; a takeover
    /// hands out a new fence). The shared guard re-reads the document before every decision, so
    /// rewriting it here is what moves the authorisation — nothing in the launch path is re-run and the
    /// Host binding (and its acknowledgement) stays exactly as issued.
    ///
    /// `Ok(false)`: this Host has no guarded grant (legacy native policy), or the document already
    /// carries exactly this claim.
    pub(crate) fn reissue_guard_grant(
        &self,
        claim: Option<&LiveClaim>,
        requires_claim: bool,
        now_ms: i64,
    ) -> Result<bool> {
        let Some(grant) = self.file_grant.as_ref() else {
            return Ok(false);
        };
        Ok(
            reissue_guard_grant_file(&self.config_root, grant, claim, requires_claim, now_ms)?
                .is_some(),
        )
    }

    /// Whether an acknowledgement echoes a claim this Host could legitimately be holding.
    ///
    /// The ack is published on every `session_start`, and P0 step 3 re-issues the grant document after
    /// `loom.claim` (and again on a takeover with a new fence). So the ack may echo either the claim
    /// this Host was LAUNCHED with or the one currently on disk — both are this Run's guard, and nothing
    /// else is accepted. The live decision is never taken from the ack anyway: the shared guard
    /// re-reads the document before every tool call.
    fn acknowledges_claim_of(&self, state: &PiManagedGuardState, grant: &PiFileGrant) -> bool {
        let matches = |candidate: &PiFileGrant| {
            state.claim_id == candidate.claim_id
                && state.fence_generation == candidate.fence_generation
                && state.lease_expires_at_epoch_ms == candidate.lease_expires_at_epoch_ms
                && state.requires_claim == candidate.requires_claim
        };
        if matches(grant) {
            return true;
        }
        std::fs::read(self.config_root.join(GUARD_GRANT_FILE_NAME))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<PiFileGrant>(&bytes).ok())
            .is_some_and(|current| matches(&current))
    }

    /// Prove this Run is actually guarded before any prompt is sent.
    ///
    /// Two independent receipts are required: the managed extension's binding-side acknowledgement
    /// (generation/Run/tools/workspace/expiry), and the executed guard's OWN `guard_ready` +
    /// `guard_selftest(failures=0)` lines in its log file. A file merely existing is not evidence.
    ///
    /// The acknowledgement is the ack of the grant this Host is running under, and after P0 step 3
    /// that grant can legitimately move (Core re-issues it when `loom.claim` succeeds). See
    /// [`Self::acknowledges_claim_of`].
    async fn await_guard_ready(&self, grant: &PiFileGrant) -> Result<()> {
        let binding = self
            .binding_document
            .read()
            .await
            .clone()
            .context("Pi file grant requires an active Host binding")?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(state) = self.guard_state.read().await.clone() {
                if state.schema_version != super::PI_MANAGED_GUARD_SCHEMA_VERSION
                    || state.extension_version != super::PI_HOST_EXTENSION_VERSION
                    || state.host_instance_id != self.host_instance_id
                    || state.host_binding_generation != binding.host_binding_generation
                {
                    bail!("Pi managed guard state does not match the active Host binding");
                }
                if state.run_id != grant.run_id
                    || state.bot_id != grant.bot_id
                    || state.execution_epoch != grant.execution_epoch
                    || state.allowed_tools != grant.allowed_tools
                    || state.workspace_real != grant.workspace_real
                    || state.expires_at_epoch_ms != grant.expires_at_epoch_ms
                    || state.guard_log_path != grant.log_path
                {
                    bail!("Pi managed guard state is not bound to this Run's file grant");
                }
                if !self.acknowledges_claim_of(&state, grant) {
                    bail!("Pi managed guard state is not bound to this Run's file grant");
                }
                if grant.is_expired(super::now_epoch_ms()) {
                    bail!("Pi file grant expired before the prompt");
                }
                let log = std::fs::read_to_string(&grant.log_path)
                    .context("Pi file guard receipt is unreadable")?;
                let mut ready = false;
                let mut self_test_ok = false;
                for line in log.lines() {
                    let Ok(record) = serde_json::from_str::<Value>(line) else {
                        continue;
                    };
                    match record.get("t").and_then(Value::as_str) {
                        Some("guard_selftest") => {
                            self_test_ok =
                                record.get("failures").and_then(Value::as_u64) == Some(0);
                        }
                        Some("guard_ready") => {
                            ready = record.get("runId").and_then(Value::as_str)
                                == Some(grant.run_id.as_str())
                                && record.get("botId").and_then(Value::as_str)
                                    == Some(grant.bot_id.as_str())
                                && record.get("workspaceReal").and_then(Value::as_str)
                                    == Some(grant.workspace_real.as_str())
                                && record.get("expiresAtEpochMs").and_then(Value::as_i64)
                                    == Some(grant.expires_at_epoch_ms);
                        }
                        _ => {}
                    }
                }
                if !ready || !self_test_ok {
                    bail!("Pi file guard has not proven readiness for this Run");
                }
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                bail!("Pi file guard did not acknowledge readiness before the prompt");
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
}

/// Durable projection of one Pi dialog; the adapter owns exactly one of these.
///
/// It borrows the authority connection the Application already holds — never a second connection,
/// never a process global — so a pending question survives a Core restart while every write still
/// serialises with the single authority writer. Each method is one closed unit of synchronous
/// SQLite work: the only await inside is acquiring the mutex, and the guard is never held across an
/// await point.
///
/// The state machine is the local port of `reference/mikka-current/lib/factory/questions/store.ts`
/// (MIT): a question is created `open` with a deadline (`store.ts:472`), becomes `answered` with an
/// answer fingerprint (`store.ts:689`), and is otherwise only ever `expired` (deadline passed) or
/// `superseded` (its Host instance is gone or replaced). No status ever moves back except the one
/// explicit revert used when a recorded answer fails to reach the native session.
pub(crate) struct PiPendingQuestionStore {
    database: Arc<Mutex<crate::db::Database>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PiPendingQuestionStatus {
    Open,
    Answered,
    Expired,
    Superseded,
}

impl PiPendingQuestionStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Answered => "answered",
            Self::Expired => "expired",
            Self::Superseded => "superseded",
        }
    }

    fn parse(value: &str) -> Result<Self> {
        Ok(match value {
            "open" => Self::Open,
            "answered" => Self::Answered,
            "expired" => Self::Expired,
            "superseded" => Self::Superseded,
            other => bail!("unknown pi_pending_question status {other}"),
        })
    }
}

/// One decoded row: exactly what a projection or an answer decision needs.
#[derive(Debug, Clone)]
struct PiPendingQuestion {
    host_instance_id: String,
    id: String,
    agent_run_id: String,
    execution_epoch: i64,
    camp_id: String,
    request: super::ExtensionUiRequest,
    status: PiPendingQuestionStatus,
    revision: i64,
    expires_at_epoch_ms: Option<i64>,
    answer_fingerprint: Option<String>,
}

struct PiPendingQuestionRaw {
    host_instance_id: String,
    id: String,
    agent_run_id: String,
    execution_epoch: i64,
    camp_id: String,
    request_json: String,
    status: String,
    revision: i64,
    expires_at_epoch_ms: Option<i64>,
    answer_fingerprint: Option<String>,
}

const PI_PENDING_QUESTION_COLUMNS: &str = "host_instance_id,id,agent_run_id,execution_epoch,camp_id,request_json,status,revision,\
     expires_at_epoch_ms,answer_fingerprint";

fn pi_pending_question_raw(row: &rusqlite::Row<'_>) -> rusqlite::Result<PiPendingQuestionRaw> {
    Ok(PiPendingQuestionRaw {
        host_instance_id: row.get(0)?,
        id: row.get(1)?,
        agent_run_id: row.get(2)?,
        execution_epoch: row.get(3)?,
        camp_id: row.get(4)?,
        request_json: row.get(5)?,
        status: row.get(6)?,
        revision: row.get(7)?,
        expires_at_epoch_ms: row.get(8)?,
        answer_fingerprint: row.get(9)?,
    })
}

impl TryFrom<PiPendingQuestionRaw> for PiPendingQuestion {
    type Error = anyhow::Error;

    fn try_from(raw: PiPendingQuestionRaw) -> Result<Self> {
        Ok(Self {
            host_instance_id: raw.host_instance_id,
            id: raw.id,
            agent_run_id: raw.agent_run_id,
            execution_epoch: raw.execution_epoch,
            camp_id: raw.camp_id,
            request: serde_json::from_str(&raw.request_json)
                .context("pi_pending_question request_json is not a Pi dialog")?,
            status: PiPendingQuestionStatus::parse(&raw.status)?,
            revision: raw.revision,
            expires_at_epoch_ms: raw.expires_at_epoch_ms,
            answer_fingerprint: raw.answer_fingerprint,
        })
    }
}

/// Mikka's answer fingerprint (MIT `questions/contract.ts:17-32` + `questions/store.ts:628-637`):
/// sha256 over the canonical envelope, so transport key order can never change what counts as "the
/// same answer". An identical retry is a replay; anything else for an answered question is a
/// conflict, and neither ever reaches the native session twice.
fn pi_pending_answer_fingerprint(answer: &super::ExtensionUiAnswer) -> Result<String> {
    canonical_json_digest(&json!({
        "source": "human",
        "threadId": answer.thread_id,
        "agentRunId": answer.agent_run_id,
        "executionEpoch": answer.execution_epoch,
        "hostInstanceId": answer.host_instance_id,
        "requestId": answer.request_id,
        "value": answer.value,
        "confirmed": answer.confirmed,
        "cancelled": answer.cancelled,
    }))
}

fn pi_pending_timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The deadline a recorded question is born with.
///
/// The dialog's own native timeout wins; a dialog with none gets Mikka's own default
/// (`reference/mikka-current/lib/factory/questions/store.ts:472`: `now() + interval '24 hours'`).
/// Without a bounded default an orphan row of a vanished Host never expires, and the restart
/// projection would keep showing it as answerable-in-principle forever.
fn pi_pending_question_deadline(timeout_ms: Option<u64>, now_ms: i64) -> i64 {
    const DEFAULT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
    timeout_ms.map_or(now_ms.saturating_add(DEFAULT_TTL_MS), |ms| {
        now_ms.saturating_add(i64::try_from(ms).unwrap_or(i64::MAX))
    })
}

/// What one answer attempt may do, decided only from the durable row plus its signed fingerprint
/// (MIT `questions/store.ts:628-637`): an identical retry is a replay, a different answer for an
/// answered question is a conflict, a closed or past-deadline question is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PiPendingAnswerDecision {
    Replay,
    Accept,
    Expire,
    Refuse(&'static str),
}

fn pi_pending_answer_decision(
    status: PiPendingQuestionStatus,
    stored_fingerprint: Option<&str>,
    answer_fingerprint: &str,
    expires_at_epoch_ms: Option<i64>,
    now_ms: i64,
) -> PiPendingAnswerDecision {
    match status {
        PiPendingQuestionStatus::Answered => {
            if stored_fingerprint == Some(answer_fingerprint) {
                PiPendingAnswerDecision::Replay
            } else {
                PiPendingAnswerDecision::Refuse("Pi 该问题已由另一个回答终结，拒绝重放")
            }
        }
        PiPendingQuestionStatus::Expired => {
            PiPendingAnswerDecision::Refuse("Pi 该问题已过期，不能再作答")
        }
        PiPendingQuestionStatus::Superseded => {
            PiPendingAnswerDecision::Refuse("Pi Host 实例已重启或失效，该问题已作废，不能作答")
        }
        PiPendingQuestionStatus::Open => match expires_at_epoch_ms {
            Some(deadline) if deadline <= now_ms => PiPendingAnswerDecision::Expire,
            _ => PiPendingAnswerDecision::Accept,
        },
    }
}

/// How a still-`open` durable row is shown when no live Host can answer it: the effective status is
/// derived from the clock and the live-instance set at read time, exactly like Mikka's `currentView`
/// with `persist=false` (`store.ts:252-275`), so a GET never writes.
fn pi_pending_question_projection(
    expires_at_epoch_ms: Option<i64>,
    instance_live: bool,
    now_ms: i64,
) -> (&'static str, bool, &'static str) {
    if expires_at_epoch_ms.is_some_and(|deadline| deadline <= now_ms) {
        (
            "expired",
            !instance_live,
            "该 Pi 问题已过期，不能再作答；请在原始 Run 重新发起提问",
        )
    } else if !instance_live {
        (
            "invalidated",
            true,
            "Pi Host 实例已重启或失效，该问题不能作答；请在原始 Run 重新发起提问",
        )
    } else {
        (
            "invalidated",
            false,
            "Pi 会话已不再等待该问题，不能作答；请在原始 Run 重新发起提问",
        )
    }
}

impl PiPendingQuestionStore {
    pub(crate) fn new(database: Arc<Mutex<crate::db::Database>>) -> Self {
        Self { database }
    }

    /// Create the `open` row for one dialog and report whether it was actually created. Idempotent
    /// for the same Host instance and dialog id, so a repeated native request can never fork one
    /// question into two — and a caller that only ever retires a row it created itself can ask.
    async fn record_open(&self, question: &PiPendingQuestion) -> Result<bool> {
        let request_json = serde_json::to_string(&question.request)?;
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        let created = database.connection().execute(
            "INSERT INTO pi_pending_question(
                 host_instance_id,id,agent_run_id,execution_epoch,camp_id,request_json,
                 status,revision,expires_at_epoch_ms,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,'open',1,?7,?8,?8)
             ON CONFLICT(host_instance_id,id) DO NOTHING",
            rusqlite::params![
                question.host_instance_id,
                question.id,
                question.agent_run_id,
                question.execution_epoch,
                question.camp_id,
                request_json,
                question.expires_at_epoch_ms,
                timestamp,
            ],
        )?;
        Ok(created == 1)
    }

    async fn load(&self, host_instance_id: &str, id: &str) -> Result<Option<PiPendingQuestion>> {
        let database = self.database.lock().await;
        let raw = database
            .connection()
            .query_row(
                &format!(
                    "SELECT {PI_PENDING_QUESTION_COLUMNS} FROM pi_pending_question\n                     WHERE host_instance_id=?1 AND id=?2"
                ),
                rusqlite::params![host_instance_id, id],
                pi_pending_question_raw,
            )
            .optional()?;
        drop(database);
        raw.map(PiPendingQuestion::try_from).transpose()
    }

    /// Every still-`open` row a projection could show, newest first, mirroring the pending
    /// collection's newest-50 discipline (MIT `store.ts:44-46`).
    async fn open_rows(&self, camp_id: Option<&str>) -> Result<Vec<PiPendingQuestion>> {
        let database = self.database.lock().await;
        let mut statement = database.connection().prepare(&format!(
            "SELECT {PI_PENDING_QUESTION_COLUMNS} FROM pi_pending_question\n             WHERE status='open' AND (?1 IS NULL OR camp_id=?1)\n             ORDER BY created_at DESC, id DESC LIMIT 50"
        ))?;
        let rows = statement
            .query_map(rusqlite::params![camp_id], pi_pending_question_raw)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        drop(database);
        rows.into_iter().map(PiPendingQuestion::try_from).collect()
    }

    /// Claim `open -> answered`. `false` means another actor already settled it, which is exactly
    /// the race the single authority writer cannot lose.
    async fn settle_answer(
        &self,
        question: &PiPendingQuestion,
        answer_json: &str,
        fingerprint: &str,
    ) -> Result<bool> {
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        let changed = database.connection().execute(
            "UPDATE pi_pending_question
                 SET status='answered',answer_json=?3,answer_fingerprint=?4,answered_at=?5,
                     revision=revision+1,updated_at=?5
             WHERE host_instance_id=?1 AND id=?2 AND status='open'",
            rusqlite::params![
                question.host_instance_id,
                question.id,
                answer_json,
                fingerprint,
                timestamp,
            ],
        )?;
        Ok(changed == 1)
    }

    /// The one deliberate reverse edge: a claimed answer that never reached the native session goes
    /// back to `open` so the human can answer again instead of losing the question.
    async fn reopen(&self, question: &PiPendingQuestion) -> Result<()> {
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        database.connection().execute(
            "UPDATE pi_pending_question
                 SET status='open',answer_json=NULL,answer_fingerprint=NULL,answered_at=NULL,
                     revision=revision+1,updated_at=?3
             WHERE host_instance_id=?1 AND id=?2 AND status='answered'",
            rusqlite::params![question.host_instance_id, question.id, timestamp],
        )?;
        Ok(())
    }

    /// `open -> expired | superseded` for one dialog.
    async fn settle_terminal(
        &self,
        host_instance_id: &str,
        id: &str,
        status: PiPendingQuestionStatus,
    ) -> Result<bool> {
        anyhow::ensure!(
            matches!(
                status,
                PiPendingQuestionStatus::Expired | PiPendingQuestionStatus::Superseded
            ),
            "pi_pending_question terminal transition must be expired or superseded"
        );
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        let changed = database.connection().execute(
            "UPDATE pi_pending_question SET status=?3,revision=revision+1,updated_at=?4
             WHERE host_instance_id=?1 AND id=?2 AND status='open'",
            rusqlite::params![host_instance_id, id, status.as_str(), timestamp],
        )?;
        Ok(changed == 1)
    }

    /// The Host that held these dialogs is gone: they can no longer be answered, anywhere.
    async fn supersede_run(
        &self,
        host_instance_id: &str,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Result<usize> {
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        let changed = database.connection().execute(
            "UPDATE pi_pending_question SET status='superseded',revision=revision+1,updated_at=?4
             WHERE host_instance_id=?1 AND agent_run_id=?2 AND execution_epoch=?3
               AND status='open'",
            rusqlite::params![host_instance_id, agent_run_id, execution_epoch, timestamp],
        )?;
        Ok(changed)
    }

    /// A replacement Host instance took this Run/epoch over: every dialog the previous instance was
    /// waiting on is invalidated here, once, at the moment the old instance stops being the owner.
    async fn supersede_other_instances(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
        host_instance_id: &str,
    ) -> Result<usize> {
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        let changed = database.connection().execute(
            "UPDATE pi_pending_question SET status='superseded',revision=revision+1,updated_at=?4
             WHERE agent_run_id=?1 AND execution_epoch=?2 AND host_instance_id<>?3
               AND status='open'",
            rusqlite::params![agent_run_id, execution_epoch, host_instance_id, timestamp],
        )?;
        Ok(changed)
    }

    /// Deadline sweep, run only on write paths: reads never write.
    async fn expire_due(&self, now_ms: i64) -> Result<usize> {
        let timestamp = pi_pending_timestamp();
        let database = self.database.lock().await;
        let changed = database.connection().execute(
            "UPDATE pi_pending_question SET status='expired',revision=revision+1,updated_at=?1
             WHERE status='open' AND expires_at_epoch_ms IS NOT NULL
               AND expires_at_epoch_ms<=?2",
            rusqlite::params![timestamp, now_ms],
        )?;
        Ok(changed)
    }
}

pub struct PiRuntime {
    owner: PiRuntimeOwner,
    camp_id: String,
    host: Arc<PiHost>,
    model_supports_images: bool,
    final_message: RwLock<Option<String>>,
    final_stop_reason: RwLock<Option<String>>,
    active_tool_executions: Mutex<HashMap<String, Value>>,
    session_id: String,
    session_file: PathBuf,
    model_fingerprint: String,
    text_state: Mutex<super::PiTextState>,
    input_submission: Mutex<()>,
    stopping: AtomicBool,
    /// Durable side of every dialog this Run opens. `None` only for a Runtime with no authority
    /// handle (fixtures and the un-wired embedded adapter); production always carries one.
    pending_questions: Option<Arc<PiPendingQuestionStore>>,
    pending_ui: Mutex<HashMap<String, (super::ExtensionUiRequest, Option<tokio::time::Instant>)>>,
}

impl PiRuntime {
    pub(crate) fn redact_output(&self, value: &Value) -> Value {
        self.host
            .credential_redactor
            .as_ref()
            .map_or_else(|| value.clone(), |redactor| redactor.redacted_value(value))
    }

    /// Private reasoning is only stored through the display scrubber Core already owns.
    pub(crate) fn credential_redactor(
        &self,
    ) -> Option<&loom_core::runtime_custom_api::CredentialRedactor> {
        self.host.credential_redactor.as_ref()
    }

    fn from_host(
        owner: PiRuntimeOwner,
        camp_id: String,
        host: Arc<PiHost>,
        activation: ActivatedPiSession,
        pending_questions: Option<Arc<PiPendingQuestionStore>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            owner,
            camp_id,
            host,
            model_supports_images: activation.model_supports_images,
            final_message: RwLock::new(None),
            final_stop_reason: RwLock::new(None),
            active_tool_executions: Mutex::new(HashMap::new()),
            session_id: activation.session_id,
            session_file: activation.session_file,
            model_fingerprint: activation.model_fingerprint,
            text_state: Mutex::new(super::PiTextState::default()),
            input_submission: Mutex::new(()),
            stopping: AtomicBool::new(false),
            pending_questions,
            pending_ui: Mutex::new(HashMap::new()),
        })
    }

    pub(crate) async fn normalize_events(&self, message: &Value) -> Vec<(&'static str, Value)> {
        if compaction_phase(message).is_some() {
            return vec![(RUNTIME_COMPACTION_DISPLAY_EVENT, message["display"].clone())];
        }
        self.text_state.lock().await.normalize(message)
    }

    pub(crate) fn drain_pi_hook_receipts(&self) -> Result<Vec<Value>> {
        self.host.drain_pi_hook_receipts(&self.session_id)
    }

    pub(crate) async fn steer(&self, text: &str, images: &[PiPromptImage]) -> Result<String> {
        // Same reserved-command gate as start_prompt: steering input is a prompt too.
        anyhow::ensure!(
            !super::is_reserved_control_prompt(text),
            "pi_reserved_control_prompt_refused"
        );
        self.validate_images(images)?;
        let submission = self.input_submission.lock().await;
        // Keep the exact Host owner until its correlated RPC receipt resolves.
        let owner = self.host.owner.read().await;
        if owner.as_ref() != Some(&self.owner)
            || self.stopping.load(Ordering::Acquire)
            || !self.host.is_alive()
            || !self.host.streaming.load(Ordering::Acquire)
        {
            return Err(loom_core::steer::ActiveInputNotAccepted.into());
        }
        self.host.retire_after_steer.store(true, Ordering::Release);
        let mut fields = json!({"message":text});
        if !images.is_empty() {
            fields["images"] = serde_json::to_value(images)?;
        }
        // Stop waits for bytes to finish crossing stdin, never for model
        // consumption or a delayed RPC acknowledgement.
        let response = self.host.submit_command("steer", fields).await?;
        drop(submission);
        let response = PiHost::command_response("steer", response).await?;
        if response
            .pointer("/data/disposition")
            .and_then(Value::as_str)
            != Some("queued")
        {
            bail!("Pi did not confirm the steering queue disposition");
        }
        // The matching command ID and queued disposition prove Runtime receipt.
        // A user message_start is later consumption, not an admission gate.
        Ok(self.prompt_id().to_string())
    }

    pub(crate) fn validate_images(&self, images: &[PiPromptImage]) -> Result<()> {
        if !images.is_empty() && !self.model_supports_images {
            bail!("Pi selected model does not advertise image input support");
        }
        if !images.is_empty() {
            let mut total_bytes = 0usize;
            for image in images {
                if image.r#type != "image"
                    || !matches!(
                        image.mime_type.as_str(),
                        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                    )
                {
                    bail!("Pi prompt image has an invalid wire shape");
                }
                let byte_length = BASE64_STANDARD
                    .decode(&image.data)
                    .context("Pi prompt image data is not valid base64")?
                    .len();
                if byte_length == 0 || byte_length > PI_PROMPT_IMAGE_MAX_BYTES {
                    bail!("Pi prompt image exceeds its per-image limit");
                }
                total_bytes = total_bytes
                    .checked_add(byte_length)
                    .context("Pi prompt image total size overflow")?;
            }
            if total_bytes > PI_PROMPT_IMAGE_TOTAL_MAX_BYTES {
                bail!("Pi prompt images exceed their aggregate limit");
            }
        }
        Ok(())
    }

    pub async fn start_prompt(&self, message: &str, images: &[PiPromptImage]) -> Result<()> {
        // The managed extension's re-issue command is an ordinary native slash command: a business
        // message with that first token would be intercepted and could forge a claim lease. Only
        // the internal control path may send it.
        anyhow::ensure!(
            !super::is_reserved_control_prompt(message),
            "pi_reserved_control_prompt_refused"
        );
        *self.final_message.write().await = None;
        *self.final_stop_reason.write().await = None;
        self.active_tool_executions.lock().await.clear();
        self.validate_images(images)?;
        if let Some(settings) = &self.host.remote_settings {
            anyhow::ensure!(
                settings
                    .file_grant
                    .as_ref()
                    .is_none_or(|grant| now_epoch_ms() < grant.expires_at_epoch_ms),
                "remote_pi_grant_expired"
            );
        }
        if let Some(grant) = self.host.file_grant.as_ref() {
            self.host.await_guard_ready(grant).await?;
        }
        let mut fields = json!({"message":message});
        if !images.is_empty() {
            fields["images"] = serde_json::to_value(images)?;
        }
        let response = self.host.command("prompt", fields).await?;
        if response.get("command").and_then(Value::as_str) != Some("prompt") {
            bail!("Pi prompt response has the wrong command identity");
        }
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) async fn clear_queue(&self) -> Result<Value> {
        self.host.command("clear_queue", json!({})).await
    }

    #[allow(dead_code)]
    pub(crate) async fn set_steering_mode(&self, mode: &str) -> Result<()> {
        if !matches!(mode, "all" | "one-at-a-time") {
            bail!("Pi steering mode is invalid");
        }
        self.host
            .command("set_steering_mode", json!({"mode": mode}))
            .await?;
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) async fn set_follow_up_mode(&self, mode: &str) -> Result<()> {
        if !matches!(mode, "all" | "one-at-a-time") {
            bail!("Pi follow-up mode is invalid");
        }
        self.host
            .command("set_follow_up_mode", json!({"mode": mode}))
            .await?;
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) async fn get_messages(&self) -> Result<Value> {
        self.host.command("get_messages", json!({})).await
    }

    #[allow(dead_code)]
    pub(crate) async fn get_entries(&self, since: Option<&str>) -> Result<Value> {
        let fields = since.map_or_else(|| json!({}), |since| json!({"since": since}));
        self.host.command("get_entries", fields).await
    }

    #[allow(dead_code)]
    pub(crate) async fn get_session_stats(&self) -> Result<Value> {
        self.host.command("get_session_stats", json!({})).await
    }

    #[allow(dead_code)]
    pub(crate) async fn set_session_name(&self, name: &str) -> Result<()> {
        self.host
            .command("set_session_name", json!({"name": name}))
            .await?;
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) async fn compact(&self, custom_instructions: Option<&str>) -> Result<Value> {
        let fields = custom_instructions.map_or_else(
            || json!({}),
            |instructions| json!({"customInstructions": instructions}),
        );
        self.host.command("compact", fields).await
    }

    #[allow(dead_code)]
    pub(crate) async fn set_auto_compaction(&self, enabled: bool) -> Result<()> {
        self.host
            .command("set_auto_compaction", json!({"enabled": enabled}))
            .await?;
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) async fn export_html(&self, output_path: &Path) -> Result<Value> {
        if !output_path.is_absolute() {
            bail!("Pi export path must be absolute");
        }
        self.host
            .command(
                "export_html",
                json!({"outputPath": output_path.to_string_lossy()}),
            )
            .await
    }

    pub async fn cancel(&self) -> Result<()> {
        self.stopping.store(true, Ordering::Release);
        self.pending_ui.lock().await.clear();
        self.supersede_pending_questions().await;
        // Cancellation owns the read-only children too: abort first so their loop kills the real
        // process tree, then wait for confirmed teardown after the native abort below.
        self.host.abort_subagents(SubagentAbortReason::Cancelled);
        self.host.streaming.store(false, Ordering::Release);
        let _submission = self.input_submission.lock().await;
        // Pi abort may drain queued input. This path must remove it first;
        // waking the steer waiter alone does not establish native write order.
        if self.host.retire_after_steer.load(Ordering::Acquire) {
            self.host.clear_steering_queue().await?;
        }
        self.host.command("abort", json!({})).await?;
        if !self.host.drain_subagents(SUBAGENT_STOP_BUDGET).await {
            bail!("subagent_cleanup_unconfirmed");
        }
        Ok(())
    }

    pub(crate) async fn detach_and_flush_ingress(&self) -> bool {
        self.host.detach_and_flush_ingress(&self.owner).await
    }

    pub(crate) async fn request_ui(&self, message: &Value) -> Result<()> {
        let request = super::ExtensionUiRequest::parse(message)?;
        let deadline = request
            .timeout
            .and_then(|ms| tokio::time::Instant::now().checked_add(Duration::from_millis(ms)));
        // A duplicate id is a protocol violation, not a new question: the dialog that is already
        // waiting on the human stays untouched, in memory and in the durable row.
        if self.pending_ui.lock().await.contains_key(&request.id) {
            bail!("Pi dialog limit or duplicate id");
        }
        // Durable first, and only then the in-memory dialog: a question Core cannot record would be
        // lost by exactly the restart this table exists to survive, so it is refused here instead of
        // being handed to the human as if it could be answered.
        let mut created_row = false;
        if let Some(store) = self.pending_questions.as_ref() {
            let now_ms = now_epoch_ms();
            store.expire_due(now_ms).await?;
            created_row = store
                .record_open(&PiPendingQuestion {
                    host_instance_id: self.host_instance_id().to_string(),
                    id: request.id.clone(),
                    agent_run_id: self.owner.agent_run_id.clone(),
                    execution_epoch: self.owner.execution_epoch,
                    camp_id: self.camp_id.clone(),
                    request: request.clone(),
                    status: PiPendingQuestionStatus::Open,
                    revision: 1,
                    expires_at_epoch_ms: Some(pi_pending_question_deadline(
                        request.timeout,
                        now_ms,
                    )),
                    answer_fingerprint: None,
                })
                .await?;
            anyhow::ensure!(created_row, "Pi dialog limit or duplicate id");
        }
        // The memory lock is taken only after the store released the authority connection and is
        // never held across an await.
        let mut pending = self.pending_ui.lock().await;
        pending
            .retain(|_, (_, until)| until.is_none_or(|until| until > tokio::time::Instant::now()));
        if pending.len() >= 32 {
            // This dialog was just recorded but cannot be shown, so only ITS row is retired; no
            // dialog that is already waiting is ever settled by a capacity rejection.
            drop(pending);
            if created_row {
                if let Some(store) = self.pending_questions.as_ref() {
                    let _ = store
                        .settle_terminal(
                            self.host_instance_id(),
                            &request.id,
                            PiPendingQuestionStatus::Superseded,
                        )
                        .await;
                }
            }
            bail!("Pi dialog limit or duplicate id");
        }
        if pending.contains_key(&request.id) {
            // Lost a race for this id to a concurrent request: the winner owns the row.
            drop(pending);
            bail!("Pi dialog limit or duplicate id");
        }
        pending.insert(request.id.clone(), (request, deadline));
        Ok(())
    }

    pub(crate) async fn pending_ui(&self) -> Vec<Value> {
        if self.stopping.load(Ordering::Acquire) || !self.host.is_alive() {
            return Vec::new();
        }
        let mut pending = self.pending_ui.lock().await;
        pending
            .retain(|_, (_, until)| until.is_none_or(|until| until > tokio::time::Instant::now()));
        pending
            .values()
            .map(|(request, _)| json!({
                "threadId": self.camp_id, "agentRunId": self.owner.agent_run_id,
                "executionEpoch": self.owner.execution_epoch, "hostInstanceId": self.host_instance_id(),
                "status": "waiting_for_user", "request": request, "answerable": true,
            }))
            .collect()
    }

    /// Answers one pending dialog and returns the request that was answered, so the
    /// caller can inspect the dialog's composed message (the share tool's confirm
    /// marker lives there). Single-use: the pending entry is consumed.
    ///
    /// The durable row is the fence, not a mirror: `open -> answered` is claimed before the answer
    /// reaches the native session, so two competing answers cannot both be delivered, an identical
    /// retry is a replay, and any answer aimed at a Host instance that is already gone is refused
    /// instead of being replayed into its successor (MIT `questions/store.ts:628-637`).
    pub(crate) async fn answer_ui(
        &self,
        answer: &super::ExtensionUiAnswer,
    ) -> Result<super::ExtensionUiRequest> {
        anyhow::ensure!(
            self.belongs_to_camp(&answer.thread_id)
                && self.owner.agent_run_id == answer.agent_run_id
                && self.owner.execution_epoch == answer.execution_epoch
                && self.host_instance_id() == answer.host_instance_id,
            "Pi dialog route mismatch"
        );
        let fingerprint = pi_pending_answer_fingerprint(answer)?;
        // The durable row is the authority and is consulted FIRST, before any in-memory lookup: an
        // already-terminal question answers a byte-identical retry (`Replay`) and refuses anything
        // else, even though its in-memory dialog was consumed by the first answer.
        if let Some(store) = self.pending_questions.as_ref() {
            let host_instance_id = self.host_instance_id();
            if let Some(row) = store.load(host_instance_id, &answer.request_id).await? {
                anyhow::ensure!(
                    row.agent_run_id == answer.agent_run_id
                        && row.execution_epoch == answer.execution_epoch,
                    "Pi dialog belongs to another AgentRun"
                );
                match pi_pending_answer_decision(
                    row.status,
                    row.answer_fingerprint.as_deref(),
                    &fingerprint,
                    row.expires_at_epoch_ms,
                    now_epoch_ms(),
                ) {
                    PiPendingAnswerDecision::Replay => {
                        // Byte-identical retry: report the dialog as answered, write nothing to the
                        // native session a second time.
                        return Ok(row.request);
                    }
                    PiPendingAnswerDecision::Refuse(reason) => bail!(reason),
                    PiPendingAnswerDecision::Expire => {
                        store
                            .settle_terminal(
                                host_instance_id,
                                &answer.request_id,
                                PiPendingQuestionStatus::Expired,
                            )
                            .await?;
                        bail!("Pi 该问题已过期，不能再作答");
                    }
                    PiPendingAnswerDecision::Accept => {}
                }
                // Shape validation runs before the claim, so a malformed answer never consumes the
                // question; the request bytes are the recorded ones, not a memory copy.
                let response = row.request.response(answer)?;
                let answer_json = serde_json::to_string(&json!({
                    "requestId": answer.request_id,
                    "threadId": answer.thread_id,
                    "agentRunId": answer.agent_run_id,
                    "executionEpoch": answer.execution_epoch,
                    "hostInstanceId": answer.host_instance_id,
                    "value": answer.value,
                    "confirmed": answer.confirmed,
                    "cancelled": answer.cancelled,
                }))?;
                anyhow::ensure!(
                    store
                        .settle_answer(&row, &answer_json, &fingerprint)
                        .await?,
                    "Pi 该问题已由另一个回答终结，拒绝重放"
                );
                // One claim: the durable row is already `answered`, and this removes the in-memory
                // dialog exactly once. A failed native write puts both back.
                let claimed = self.pending_ui.lock().await.remove(&answer.request_id);
                if let Err(error) = self.respond(json!(row.request.id), response).await {
                    let _ = store.reopen(&row).await;
                    if let Some(claimed) = claimed {
                        self.pending_ui
                            .lock()
                            .await
                            .insert(answer.request_id.clone(), claimed);
                    }
                    return Err(error);
                }
                return Ok(row.request);
            }
        }
        // A dialog Core never recorded (fixture, or one created before this Host had a store) keeps
        // its previous in-memory semantics, with `remove` as the single claim.
        let Some((request, deadline)) = self.pending_ui.lock().await.remove(&answer.request_id)
        else {
            bail!("Pi dialog is no longer pending");
        };
        if deadline.is_some_and(|until| until <= tokio::time::Instant::now()) {
            self.pending_ui
                .lock()
                .await
                .insert(answer.request_id.clone(), (request, deadline));
            bail!("Pi dialog expired");
        }
        let response = match request.response(answer) {
            Ok(response) => response,
            Err(error) => {
                self.pending_ui
                    .lock()
                    .await
                    .insert(answer.request_id.clone(), (request, deadline));
                return Err(error);
            }
        };
        if let Err(error) = self.respond(json!(request.id), response).await {
            self.pending_ui
                .lock()
                .await
                .insert(answer.request_id.clone(), (request, deadline));
            return Err(error);
        }
        Ok(request)
    }

    pub async fn respond(&self, id: Value, response: Value) -> Result<()> {
        // Hold owner through the write so a warm Host cannot rebind between check and send.
        let owner = self.host.owner.read().await;
        anyhow::ensure!(
            owner.as_ref() == Some(&self.owner)
                && !self.stopping.load(Ordering::Acquire)
                && self.host.is_alive(),
            "Pi dialog owner is no longer active"
        );
        if response.get("type").and_then(Value::as_str) != Some("extension_ui_response")
            || response.get("id") != Some(&id)
        {
            bail!("Pi Extension response failed Native Request fencing");
        }
        self.host.send(response).await
    }

    pub async fn observe(&self, mut message: Value) -> Result<(Value, Option<CompletedAcpAction>)> {
        match message.get("type").and_then(Value::as_str) {
            Some("agent_end") => {
                self.pending_ui.lock().await.clear();
                self.supersede_pending_questions().await;
            }
            Some("message_end") => {
                let Some(assistant) = message
                    .get("message")
                    .filter(|value| value.get("role").and_then(Value::as_str) == Some("assistant"))
                else {
                    return Ok((message, None));
                };
                *self.final_stop_reason.write().await = assistant
                    .get("stopReason")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(text) = assistant_message_text(assistant) {
                    *self.final_message.write().await = Some(text);
                }
            }
            Some("tool_execution_start" | "tool_execution_update") => {
                if let Some(tool_call_id) = message.get("toolCallId").and_then(Value::as_str)
                    && (message.get("toolName").is_some() || message.get("args").is_some())
                {
                    let mut active = self.active_tool_executions.lock().await;
                    let mut observation = message.clone();
                    if let Some(previous) = active.get(tool_call_id) {
                        super::reconcile_terminal_tool_message(&mut observation, previous);
                    }
                    active.insert(tool_call_id.to_string(), observation);
                }
            }
            Some("tool_execution_end") => {
                let start =
                    if let Some(tool_call_id) = message.get("toolCallId").and_then(Value::as_str) {
                        self.active_tool_executions
                            .lock()
                            .await
                            .remove(tool_call_id)
                    } else {
                        None
                    };
                if let Some(start) = start.as_ref() {
                    super::reconcile_terminal_tool_message(&mut message, start);
                }
                let completion = completed_action(&message)?;
                return Ok((message, completion));
            }
            _ => {}
        }
        Ok((message, None))
    }

    pub async fn terminal(&self) -> (Option<String>, Option<String>) {
        (
            self.final_message
                .read()
                .await
                .as_ref()
                .map(|text| self.host.redact_text(text)),
            self.final_stop_reason.read().await.clone(),
        )
    }

    pub(crate) fn mark_failed_closed(&self) {
        self.host.poisoned.store(true, Ordering::Release);
    }

    pub(crate) fn thread_id(&self) -> &str {
        &self.camp_id
    }

    pub fn host_instance_id(&self) -> &str {
        self.host.host_instance_id()
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn model_fingerprint(&self) -> &str {
        &self.model_fingerprint
    }

    pub async fn observed_model_id(&self) -> Option<String> {
        let identity = self.host.model_identity.read().await;
        let (provider, model, _) = identity.as_ref()?;
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("provider", provider)
            .append_pair("id", model)
            .finish();
        Some(format!("pi://model?{query}"))
    }

    pub fn prompt_id(&self) -> &str {
        &self.owner.native_prompt_id
    }

    pub fn delivery_id(&self) -> &str {
        &self.owner.delivery_id
    }

    pub fn agent_run_epoch(&self) -> i64 {
        self.owner.execution_epoch
    }

    pub(crate) fn builtin_tool_process_config(&self) -> Option<&BuiltinToolProcessConfig> {
        self.host.builtin_tool_process_config()
    }

    pub(crate) fn host(&self) -> &Arc<PiHost> {
        &self.host
    }

    pub(crate) fn agent_run_id(&self) -> &str {
        &self.owner.agent_run_id
    }

    pub(crate) fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    /// Whether this Runtime is still the authenticated owner of its live Host. A read-only child is
    /// only ever dispatched from that exact binding; a fenced/stopped/poisoned Host refuses.
    pub(crate) async fn authorizes_subagent(&self) -> bool {
        self.host.is_alive()
            && !self.stopping.load(Ordering::Acquire)
            && self.host.owner.read().await.as_ref() == Some(&self.owner)
    }

    /// The single Core entry point for the read-only Pi subagent MVP.
    ///
    /// `call_id` is a Core-minted child call identity, `input` is the `loom.subagent.run` input
    /// object, `parent_deadline_epoch_ms` is the parent's own budget deadline (already min'd by the
    /// caller), and `frozen_selected_skills` is the JSON evidence Core already froze on this Run's
    /// `context_manifest`. The returned document is the contracted output; `Err` means no child ran.
    pub(crate) async fn run_subagent(
        &self,
        call_id: &str,
        input: Value,
        parent_deadline_epoch_ms: Option<i64>,
        frozen_selected_skills: Option<String>,
    ) -> Result<Value> {
        super::subagent::run(
            self,
            call_id,
            input,
            parent_deadline_epoch_ms,
            frozen_selected_skills,
        )
        .await
    }

    /// Revoke every in-flight read-only child of this parent Run and wait for confirmed teardown.
    /// `false` means the process tree could not be proven gone; the slot is never released in that
    /// case, so no further child can start under this Run.
    #[cfg(all(test, feature = "extended-tests", target_os = "linux"))]
    pub(crate) async fn revoke_subagents(&self) -> bool {
        self.host.abort_subagents(SubagentAbortReason::Revoked);
        self.host.drain_subagents(SUBAGENT_STOP_BUDGET).await
    }

    /// Re-issue the grant document the shared guard reads for this Run (P0 step 3).
    ///
    /// See [`PiHost::reissue_guard_grant`]. `Ok(false)` means nothing moved (no guarded grant, or the
    /// document already carries this claim), which is the common case for an ordinary chat Run.
    /// For a remote Host the return is the controlled-refresh answer instead: `Ok(false)` covers
    /// both "nothing moved" and "the mid-turn native refresh applied and was ack-verified";
    /// `Ok(true)` means the Host must be replaced at the next dispatch (moved-but-not-refreshable,
    /// or the refresh could not be verified — fail-closed, never a stale grant).
    pub(crate) async fn reissue_file_grant(
        &self,
        claim: Option<&LiveClaim>,
        requires_claim: bool,
        now_ms: i64,
    ) -> Result<bool> {
        if self.host.remote_settings.is_some() {
            // The baseline is the grant the Host currently runs under (ack-verified), not the
            // immutable bundle settings: after a verified refresh the next heartbeat must patch
            // from the refreshed lease, not replay a stale one.
            let baseline = self.host.active_remote_grant();
            if !super::remote_grant_moved(baseline.as_ref(), claim, requires_claim, now_ms) {
                return Ok(false);
            }
            // Controlled NATIVE refresh: the managed Host extension owns the grant file and a
            // `/loom_grant_reissue` command over the EXISTING prompt RPC. Pi intercepts `/`
            // commands in the prompt preflight, so delivery can never queue a business prompt,
            // and the rewrite lands mid-turn — the shared guard re-reads the file before every
            // tool decision.
            if let Some(refresh) = super::remote_grant_refresh_document(
                baseline.as_ref(),
                claim,
                requires_claim,
                now_ms,
            )? {
                // ONE total bounded budget for delivery + ACK: the extension command handler's
                // errors are SWALLOWED by the CLI (emitted as an extension error, still "handled"),
                // so the guard-ack readback is the ONLY authority that a rewrite happened. On
                // unknown/failed delivery there may be a queued control prompt: never consume it —
                // explicitly stop and confirm the remote tree within the same bounded budget and
                // settle the Run through the standard exit path (Exited with failure), then Err.
                let deadline = tokio::time::Instant::now() + REMOTE_GRANT_REFRESH_BUDGET;
                let outcome = tokio::time::timeout_at(deadline, async {
                    self.host
                        .deliver_remote_grant_refresh(&refresh.patch)
                        .await?;
                    Ok::<bool, anyhow::Error>(
                        self.host
                            .await_remote_grant_ack(&refresh.patch, REMOTE_GRANT_REFRESH_BUDGET)
                            .await,
                    )
                })
                .await;
                let detail = match outcome {
                    Ok(Ok(true)) => {
                        self.host.set_active_remote_grant(refresh.applied);
                        return Ok(false);
                    }
                    Ok(Err(error)) => format!("grant refresh delivery failed; remote tree stopped: {error:#}"),
                    Ok(Ok(false)) => "grant refresh unverified (ack missing); remote tree stopped to quarantine a possible queued control prompt".to_string(),
                    Err(_) => "grant refresh exceeded the bounded budget; remote tree stopped to quarantine a possible queued control prompt".to_string(),
                };
                self.host.fail_remote_grant_refresh(detail).await;
                bail!("remote_pi_grant_refresh_unverified");
            }
            // Moved but not refreshable in place (expired/absent grant): between-turn replacement.
            return Ok(true);
        }
        self.host.reissue_guard_grant(claim, requires_claim, now_ms)
    }

    fn belongs_to_camp(&self, camp_id: &str) -> bool {
        self.camp_id == camp_id
    }

    /// The exact identity a durable question is bound to: this Host instance, this Run, this epoch.
    fn pending_question_instance(&self) -> (String, String, i64) {
        (
            self.host_instance_id().to_string(),
            self.owner.agent_run_id.clone(),
            self.owner.execution_epoch,
        )
    }

    /// `open -> superseded` for every dialog this Run still holds: a question must never stay
    /// answerable through a Host that no longer waits on it (turn ended, run cancelled, Host
    /// released, or the Core that owned it is going away). A store failure is reported as a
    /// diagnostic instead of failing teardown, so it is visible and never silent.
    async fn supersede_pending_questions(&self) {
        let Some(store) = self.pending_questions.as_ref() else {
            return;
        };
        if let Err(error) = store
            .supersede_run(
                self.host_instance_id(),
                &self.owner.agent_run_id,
                self.owner.execution_epoch,
            )
            .await
        {
            let message = format!("{error:#}");
            self.host
                .emit_diagnostic("pending_question_supersede_failed", &message)
                .await;
        }
    }

    async fn cleanup_for_release(&self) -> Result<()> {
        self.stopping.store(true, Ordering::Release);
        self.pending_ui.lock().await.clear();
        self.supersede_pending_questions().await;
        let session_result = if self.host.remote_settings.is_some() {
            Ok(())
        } else {
            validate_native_session_file(&self.session_file, &self.session_id, &self.host.cwd, true)
        };
        if session_result.is_err() {
            self.mark_failed_closed();
        }
        let binding_result = self.host.unbind_and_clear(&self.owner).await;
        session_result?;
        binding_result
    }
}

/// The grant document the shared guard reads, inside the Host's private config root.
///
/// One file, one writer (`write_private_json` publishes atomically), and the guard re-reads it before
/// every tool decision — which is what makes a re-issue after `loom.claim` take effect in a Host that
/// is already running.
pub(crate) const GUARD_GRANT_FILE_NAME: &str = "guard-grant.json";
/// Re-issue the guard grant document for the claim the Run holds now (P0 step 3, producer side).
///
/// Only the claim triple and `requiresClaim` may move (see `PiFileGrant::reissued_for_claim`): the
/// Run/bot/epoch/workspace/tool/log/expiry identity is copied verbatim, so a re-issue can never
/// re-point the guard at another Run or another workspace. `Ok(None)` means there was nothing to
/// write — either the Run holds no guarded grant, or the document already says this.
pub(crate) fn reissue_guard_grant_file(
    config_root: &Path,
    grant: &PiFileGrant,
    claim: Option<&LiveClaim>,
    requires_claim: bool,
    now_ms: i64,
) -> Result<Option<PiFileGrant>> {
    let reissued = grant.reissued_for_claim(claim, requires_claim, now_ms)?;
    if reissued == *grant {
        return Ok(None);
    }
    write_private_json(
        &config_root.join(GUARD_GRANT_FILE_NAME),
        &reissued.to_document()?,
    )?;
    Ok(Some(reissued))
}

type PiRuntimeCreationKey = (String, i64);
type PiRuntimeCreationGate = Weak<Mutex<()>>;

/// The warm-Host reuse key of one guarded Run.
///
/// The frozen compatibility digest alone says nothing about the write authorisation: two launches of
/// the SAME Run under different claim fences hold different grants, so they must never share one
/// materialized grant document. The live Runtime map (`PiRpcRuntimeAdapter::active`) re-issues the
/// document instead of reusing a stale one (P0 step 3, see `reissue_guard_grant_file`); this key is
/// what keeps the fleet from treating two different fences as one compatible Host. An unbound Run keys
/// on `claim=none`, which keeps single-Run warm reuse working exactly as before.
fn guarded_compatibility_digest(base: &str, mode: PiFileAccessMode, grant: &PiFileGrant) -> String {
    let claim = grant.claim().map_or_else(
        || "none".to_string(),
        |(claim_id, fence_generation, _)| format!("{claim_id}:{fence_generation}"),
    );
    format!(
        "{base}#file-access={};run={};epoch={};claim={claim}",
        mode.as_str(),
        grant.run_id,
        grant.execution_epoch
    )
}

pub struct PiRpcRuntimeAdapter {
    active: Mutex<HashMap<String, Arc<PiRuntime>>>,
    runtime_creation: StdMutex<HashMap<PiRuntimeCreationKey, PiRuntimeCreationGate>>,
    /// One shared subagent window/slot gate per parent Run, keyed by (run id, execution epoch).
    /// It lives on the adapter (the existing runtime identity registry) so a replacement Host for
    /// the SAME Run keeps the SAME 120s window and the SAME durable abort; it is not a scheduler.
    subagent_gates: StdMutex<HashMap<(String, i64), Arc<SubagentGate>>>,
    incoming: mpsc::UnboundedSender<PiIncoming>,
    fleet: Arc<AgentRuntimeFleetManager>,
    private_runtime_dir: PathBuf,
    /// Durable pending-question projection. Unset only for an embedded adapter nobody wired to the
    /// authority; `OnceLock` keeps the read path lock-free and the wiring a single idempotent call.
    pending_questions: std::sync::OnceLock<Arc<PiPendingQuestionStore>>,
}

#[derive(Debug, Clone)]
pub struct PiMcpProjection {
    pub document: Value,
    pub digest: String,
}

// One explicitly loaded entry owns the platform host and the selected MCP tools.
const MANAGED_MCP_ENTRY: &str = "import host from \"./loom-pi-host.ts\";\nimport mcp from \"./managed-mcp.bundle.mjs\";\nexport default async function (pi) { host(pi); await mcp(pi); }\n";

pub struct PiAgentRunRuntimeRequest<'a> {
    pub agent_run_id: &'a str,
    pub execution_epoch: i64,
    pub camp_id: &'a str,
    pub agent_id: &'a str,
    pub cwd: &'a Path,
    pub frozen_runtime: &'a FrozenAgentRuntimeConfig,
    pub runtime_compatibility_digest: &'a str,
    pub native_session_id: Option<&'a str>,
    pub delivery_id: &'a str,
    pub native_prompt_id: &'a str,
    pub native_binding_id: &'a str,
    pub native_binding_generation: i64,
    pub bootstrap: &'a PreparedSessionBootstrap,
    pub builtin_tool_factory: &'a BuiltinToolProcessConfigFactory,
    pub mcp: Option<&'a PiMcpProjection>,
    /// The live LOOM claim the calling Core already read for exactly this Run (see
    /// `loom::live_claim_for_run`). `None` means the Run holds none right now, which is not the same as
    /// "no claim needed": in the r9 shape the Run starts before it claims. This module owns no
    /// database connection, so the claim is read by its owner and only carried here.
    pub live_claim: Option<&'a LiveClaim>,
    /// Whether this Run is bound to a LOOM Task (see `loom::loom_binding_for_run`), i.e. whether the
    /// grant must refuse `write`/`edit` until a live claim is presented (P0 step 3). `false` keeps
    /// ordinary chat Grants byte-identical to the pre-P0 behaviour.
    pub requires_claim: bool,
    /// This Run's durable Camp attachment output root (`attachment_authorization.output_root`).
    ///
    /// The managed workflow bridge writes its generated readback copies there instead of into the
    /// process-private `LOOM_RUN_TMP`, which is retired with the Run and would leave a group
    /// attachment's `sourcePath` dangling. It is handed to the Host as one environment value; it is
    /// not a new grant, a new record field or a wire change.
    pub attachment_output_root: &'a Path,
    pub(crate) pi_hook: Option<&'a crate::local_hook::PiHookLaunch>,
    pub(crate) remote_launch: Option<RemoteRuntimeLaunch>,
}

impl PiRpcRuntimeAdapter {
    fn subagent_gate_for(&self, run_id: &str, execution_epoch: i64) -> Arc<SubagentGate> {
        let mut gates = self
            .subagent_gates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            gates
                .entry((run_id.to_string(), execution_epoch))
                .or_insert_with(SubagentGate::new),
        )
    }

    fn release_subagent_gate(&self, run_id: &str, execution_epoch: i64) {
        let mut gates = self
            .subagent_gates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        gates.remove(&(run_id.to_string(), execution_epoch));
    }

    /// Invalidate every dialog recorded by a *previous* Host instance of this Run/epoch. This is the
    /// write-side twin of the restart projection: by the time a new instance owns the Run, no row of
    /// the old one may still look answerable.
    async fn supersede_other_instance_questions(&self, runtime: &PiRuntime) {
        let Some(store) = self.pending_questions.get() else {
            return;
        };
        let (host_instance_id, agent_run_id, execution_epoch) = runtime.pending_question_instance();
        if let Err(error) = store
            .supersede_other_instances(&agent_run_id, execution_epoch, &host_instance_id)
            .await
        {
            let message = format!("{error:#}");
            runtime
                .host
                .emit_diagnostic("pending_question_supersede_failed", &message)
                .await;
        }
    }

    pub fn deferred(
        data_dir: &Path,
        incoming: mpsc::UnboundedSender<PiIncoming>,
        fleet: Arc<AgentRuntimeFleetManager>,
    ) -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            runtime_creation: StdMutex::new(HashMap::new()),
            subagent_gates: StdMutex::new(HashMap::new()),
            incoming,
            fleet,
            private_runtime_dir: private_runtime_directory(data_dir),
            pending_questions: std::sync::OnceLock::new(),
        }
    }

    /// Hand this adapter the authority connection the Application already owns, so a pending Pi
    /// question outlives a Core restart. Takes the plain `Arc<Mutex<Database>>` rather than a private
    /// store type, so the owner can wire it without naming anything in this module. Idempotent: a
    /// second call can never replace the store the first one installed.
    pub fn attach_pending_questions(&self, database: Arc<Mutex<crate::db::Database>>) {
        let _ = self
            .pending_questions
            .set(Arc::new(PiPendingQuestionStore::new(database)));
    }

    pub fn initialize_storage(&self) -> Result<()> {
        create_private_directory(&self.private_runtime_dir)
    }

    pub async fn ensure_agent_run_runtime(
        &self,
        request: PiAgentRunRuntimeRequest<'_>,
    ) -> Result<Arc<PiRuntime>> {
        if request.frozen_runtime.adapter_kind != AdapterKind::Pi {
            bail!("Pi Runtime received a non-Pi AgentRun");
        }
        if request.remote_launch.is_some() {
            return self.ensure_remote_agent_run_runtime(request).await;
        }
        let creation_key = (request.agent_run_id.to_string(), request.execution_epoch);
        let creation_gate = {
            let mut gates = self
                .runtime_creation
                .lock()
                .map_err(|_| anyhow::anyhow!("Pi Runtime creation gate registry is poisoned"))?;
            gates.retain(|_, gate| gate.strong_count() > 0);
            if let Some(gate) = gates.get(&creation_key).and_then(Weak::upgrade) {
                gate
            } else {
                let gate = Arc::new(Mutex::new(()));
                gates.insert(creation_key.clone(), Arc::downgrade(&gate));
                gate
            }
        };
        let _creation = creation_gate.lock().await;
        if let Some(existing) = self.active.lock().await.get(request.agent_run_id).cloned() {
            let existing_epoch = existing.agent_run_epoch();
            match pi_epoch_disposition(existing_epoch, request.execution_epoch) {
                PiEpochDisposition::RejectStale => {
                    bail!(
                        "stale Pi Runtime execution epoch {} cannot affect active epoch {}",
                        request.execution_epoch,
                        existing_epoch
                    );
                }
                PiEpochDisposition::ReuseOrRetireSame if existing.host.is_alive() => {
                    // P0 step 3: a warm Host is only reusable if its write authorisation still says
                    // what THIS launch was asked to run under. The grant document is re-issued from
                    // the claim just read, so a Run that claimed after its first launch never keeps
                    // writing under the pre-claim grant — and the check is fail-closed: a re-issue
                    // that cannot be written refuses the launch instead of reusing a stale grant.
                    existing
                        .reissue_file_grant(
                            request.live_claim,
                            request.requires_claim,
                            now_epoch_ms(),
                        )
                        .await?;
                    return Ok(existing);
                }
                PiEpochDisposition::ReuseOrRetireSame | PiEpochDisposition::ReplaceOlder => {}
            }
            // Re-check the exact epoch while removing. Another creation gate
            // may have committed a newer Runtime after the snapshot above;
            // this request must never detach or stop that newer generation.
            if let Some(retired) = self
                .take_runtime(request.agent_run_id, existing_epoch)
                .await
            {
                let _ = retired.cleanup_for_release().await;
                self.fleet
                    .release(
                        request.agent_run_id,
                        existing_epoch,
                        FleetReleaseDisposition::Stop,
                    )
                    .await;
            }
        }
        let bootstrap_payload_digest =
            format!("{:x}", Sha256::digest(request.bootstrap.payload.as_bytes()));
        let seed = PiBindingSeed {
            agent_run_id: request.agent_run_id.to_string(),
            execution_epoch: request.execution_epoch,
            native_binding_id: request.native_binding_id.to_string(),
            native_binding_generation: request.native_binding_generation,
            expected_native_session_id: request.native_session_id.map(str::to_string),
            bootstrap: request.bootstrap.payload.clone(),
            bootstrap_payload_digest,
        };
        let locator_root =
            session_locator_root(&self.private_runtime_dir, request.camp_id, request.agent_id)?;
        let spawn_executable = PathBuf::from(&request.frozen_runtime.executable_path);
        let spawn_cwd = request.cwd.to_path_buf();
        let spawn_private_runtime_dir = self.private_runtime_dir.clone();
        let spawn_seed = seed.clone();
        let spawn_incoming = self.incoming.clone();
        let spawn_builtin_tool_factory = request.builtin_tool_factory.clone();
        let spawn_environment = request.frozen_runtime.environment.clone();
        let spawn_environment_source = loom_core::member_environment::launch_source();
        let spawn_mcp = request.mcp.cloned();
        let spawn_purge = request.frozen_runtime.pi_purge.clone();
        let spawn_pi_hook = request.pi_hook.cloned();
        let spawn_agent_id = request.agent_id.to_string();
        // The managed bridge's write root, owned by this closure like every other spawned value.
        let spawn_attachment_output_root = request.attachment_output_root.to_path_buf();
        // The policy comes from the frozen runtime permissions; the workspace is the canonical root Core
        // already chose for this AgentRun. Neither the prompt nor the environment may supply either.
        let file_access_mode = mode_from_permissions(&request.frozen_runtime.permissions.values)?;
        // The workflow policy adds a managed Core business tool that runs the bundled CLI. The managed
        // Host only gets the CLI context through `builtin_tools`, so the launch below asserts that
        // requirement instead of registering a tool that could never authenticate.
        let require_builtin_tools = file_access_mode == PiFileAccessMode::WorkspaceWorkflow;
        let guard_log_dir = self.private_runtime_dir.join("pi-file-guard").join(format!(
            "{}-{}",
            request.agent_run_id, request.execution_epoch
        ));
        if file_access_mode.guarded() {
            std::fs::create_dir_all(&guard_log_dir)
                .context("failed to create the Pi file-guard log directory")?;
        }
        let spawn_file_grant = PiFileGrant::for_run(
            file_access_mode,
            request.agent_run_id,
            request.agent_id,
            request.execution_epoch,
            request.cwd,
            &guard_log_dir.join("guard.jsonl"),
            now_epoch_ms(),
            request.live_claim,
            request.requires_claim,
        )?;
        // A guarded Run must never share a warm Host with another Run or with the native policy, so the
        // reuse key carries the access mode, the Run identity and the claim fence the grant was issued
        // under. Native Runs keep the digest verbatim, which leaves today's warm-reuse behaviour
        // byte-identical.
        let compatibility_digest = match spawn_file_grant.as_ref() {
            Some(grant) => guarded_compatibility_digest(
                request.runtime_compatibility_digest,
                file_access_mode,
                grant,
            ),
            None => request.runtime_compatibility_digest.to_string(),
        };
        let subagent_gate = self.subagent_gate_for(request.agent_run_id, request.execution_epoch);
        let lease = self
            .fleet
            .acquire(
                FleetAcquireRequest {
                    agent_run_id: request.agent_run_id.to_string(),
                    execution_epoch: request.execution_epoch,
                    adapter_kind: AdapterKind::Pi,
                    compatibility: RuntimeCompatibilityKey::member_session(
                        request.camp_id,
                        request.agent_id,
                        Some(request.native_binding_id),
                        &compatibility_digest,
                    ),
                },
                move || async move {
                    let spawn_environment = loom_core::member_environment::resolve_for_launch(
                        spawn_environment_source,
                        spawn_environment,
                    )
                    .await?;
                    let host = PiHost::spawn(PiHostLaunch {
                        environment: spawn_environment.as_ref(),
                        executable: &spawn_executable,
                        cwd: &spawn_cwd,
                        private_runtime_dir: &spawn_private_runtime_dir,
                        session_dir: None,
                        initial_session_file: None,
                        initial_binding: &spawn_seed,
                        agent_id: &spawn_agent_id,
                        incoming: spawn_incoming,
                        builtin_tools: Some(spawn_builtin_tool_factory.create()?),
                        // File-only policies still never install MCP. The workflow policy may carry
                        // Core's frozen per-Run projection; the shared guard admits exactly the server
                        // labels in that projection and continues to block undeclared extension tools.
                        mcp: if spawn_file_grant.as_ref().is_some_and(|grant| {
                            !grant
                                .allowed_tools
                                .iter()
                                .any(|tool| tool == PI_LOOM_TOOL_NAME)
                        }) {
                            None
                        } else {
                            spawn_mcp.as_ref()
                        },
                        file_grant: spawn_file_grant.as_ref(),
                        pi_purge: spawn_purge.as_ref(),
                        pi_hook: spawn_pi_hook.as_ref(),
                        require_builtin_tools,
                        subagents: subagent_gate,
                        attachment_output_root: Some(&spawn_attachment_output_root),
                    })
                    .await?;
                    Ok(RuntimeProcessHost::Pi(host))
                },
            )
            .await;
        let lease = lease
            .map_err(|error| activation_failure(PiActivationFailureKind::HostFailed, error))?;
        let host = lease
            .host
            .into_pi()
            .map_err(|error| activation_failure(PiActivationFailureKind::HostFailed, error))?;
        // Fleet may spawn or reuse a Host in a different task. Missing session parents
        // must be validated under that Host's original member overlay, not the caller's.
        let activation = match loom_core::runtime_discovery::with_launch_environment(
            host.launch_environment().cloned(),
            host.activate(&seed, &locator_root, request.frozen_runtime),
        )
        .await
        {
            Ok(activation) => activation,
            Err(error) => {
                self.fleet
                    .release(
                        request.agent_run_id,
                        request.execution_epoch,
                        FleetReleaseDisposition::Stop,
                    )
                    .await;
                return Err(error);
            }
        };
        let owner = PiRuntimeOwner {
            agent_run_id: request.agent_run_id.to_string(),
            execution_epoch: request.execution_epoch,
            native_prompt_id: request.native_prompt_id.to_string(),
            delivery_id: request.delivery_id.to_string(),
        };
        if let Err(error) = host.bind(owner.clone()).await {
            self.fleet
                .release(
                    request.agent_run_id,
                    request.execution_epoch,
                    FleetReleaseDisposition::Stop,
                )
                .await;
            return Err(activation_failure(
                PiActivationFailureKind::ActivationFailed,
                error,
            ));
        }
        let runtime = PiRuntime::from_host(
            owner,
            request.camp_id.to_string(),
            host,
            activation,
            self.pending_questions.get().cloned(),
        );
        let displaced = {
            let mut active = self.active.lock().await;
            if let Some(existing) = active.get(request.agent_run_id)
                && existing.agent_run_epoch() > request.execution_epoch
            {
                drop(active);
                let _ = runtime.cleanup_for_release().await;
                self.fleet
                    .release(
                        request.agent_run_id,
                        request.execution_epoch,
                        FleetReleaseDisposition::Stop,
                    )
                    .await;
                bail!("late Pi Runtime creation cannot replace a newer execution epoch");
            }
            active.insert(request.agent_run_id.to_string(), runtime.clone())
        };
        if let Some(displaced) = displaced
            && displaced.agent_run_epoch() != request.execution_epoch
        {
            let displaced_epoch = displaced.agent_run_epoch();
            let _ = displaced.cleanup_for_release().await;
            self.fleet
                .release(
                    request.agent_run_id,
                    displaced_epoch,
                    FleetReleaseDisposition::Stop,
                )
                .await;
        }
        // This instance is the Run's owner now: any dialog a previous instance was still waiting on
        // can never be answered through it.
        self.supersede_other_instance_questions(&runtime).await;
        Ok(runtime)
    }

    async fn ensure_remote_agent_run_runtime(
        &self,
        request: PiAgentRunRuntimeRequest<'_>,
    ) -> Result<Arc<PiRuntime>> {
        anyhow::ensure!(
            request.frozen_runtime.environment.is_none()
                && request.frozen_runtime.custom_api.is_none(),
            "remote_pi_A_environment_refused"
        );
        anyhow::ensure!(request.pi_hook.is_none(), "remote_pi_local_hook_refused");
        let remote = request
            .remote_launch
            .clone()
            .context("remote_pi_launch_required")?;
        let bundle = remote
            .frozen
            .bundle
            .as_ref()
            .context("remote_pi_bundle_required")?;
        let settings = loom_protocol::run_bundle::pi_remote_settings(bundle)?
            .context("remote_pi_settings_required")?;
        let creation_key = (request.agent_run_id.to_string(), request.execution_epoch);
        let gate = {
            let mut gates = self
                .runtime_creation
                .lock()
                .map_err(|_| anyhow::anyhow!("Pi creation gate poisoned"))?;
            gates.retain(|_, gate| gate.strong_count() > 0);
            let gate = gates
                .get(&creation_key)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| Arc::new(Mutex::new(())));
            gates.insert(creation_key, Arc::downgrade(&gate));
            gate
        };
        let _creation = gate.lock().await;
        if let Some(existing) = self.active.lock().await.get(request.agent_run_id).cloned() {
            anyhow::ensure!(
                existing.agent_run_epoch() == request.execution_epoch,
                "remote_pi_epoch_conflict"
            );
            if existing.host.is_alive() {
                let child = existing.host.child.lock().await;
                anyhow::ensure!(
                    child.remote_key() == Some(&remote.frozen.key),
                    "remote_pi_process_conflict"
                );
                drop(child);
                let original = existing
                    .host
                    .remote_settings
                    .as_ref()
                    .context("remote_pi_local_host_conflict")?;
                anyhow::ensure!(
                    original.binding.native_binding_id == settings.binding.native_binding_id
                        && original.binding.native_binding_generation
                            == settings.binding.native_binding_generation,
                    "remote_pi_native_binding_conflict"
                );
                // The launch caller already replaces the Host when the frozen grant moved, so a
                // moved grant here is a claim racing this exact window. Fail closed with an
                // explicit code instead of reusing a stale grant (or killing the Host).
                let moved = existing
                    .reissue_file_grant(request.live_claim, request.requires_claim, now_epoch_ms())
                    .await?;
                anyhow::ensure!(!moved, "remote_pi_grant_moved_requires_replacement");
                return Ok(existing);
            }
            bail!("remote_pi_dead_host_requires_explicit_recovery");
        }
        let seed = PiBindingSeed {
            agent_run_id: request.agent_run_id.to_string(),
            execution_epoch: request.execution_epoch,
            native_binding_id: request.native_binding_id.to_string(),
            native_binding_generation: request.native_binding_generation,
            expected_native_session_id: request.native_session_id.map(str::to_string),
            bootstrap: settings.binding.bootstrap.clone(),
            bootstrap_payload_digest: settings.binding.bootstrap_payload_digest.clone(),
        };
        let compatibility = format!(
            "{}:{}:{}",
            request.runtime_compatibility_digest, request.agent_run_id, request.execution_epoch
        );
        let incoming = self.incoming.clone();
        let lease = self
            .fleet
            .acquire(
                FleetAcquireRequest {
                    agent_run_id: request.agent_run_id.to_string(),
                    execution_epoch: request.execution_epoch,
                    adapter_kind: AdapterKind::Pi,
                    compatibility: RuntimeCompatibilityKey::member_session(
                        request.camp_id,
                        request.agent_id,
                        Some(request.native_binding_id),
                        &compatibility,
                    ),
                },
                move || async move {
                    Ok(RuntimeProcessHost::Pi(
                        PiHost::spawn_remote(remote, incoming).await?,
                    ))
                },
            )
            .await?;
        let host = lease.host.into_pi()?;
        let activation = match host.activate_remote(&seed, request.frozen_runtime).await {
            Ok(value) => value,
            Err(error) => {
                self.fleet
                    .release(
                        request.agent_run_id,
                        request.execution_epoch,
                        FleetReleaseDisposition::Stop,
                    )
                    .await;
                return Err(error);
            }
        };
        let owner = PiRuntimeOwner {
            agent_run_id: request.agent_run_id.to_string(),
            execution_epoch: request.execution_epoch,
            native_prompt_id: request.native_prompt_id.to_string(),
            delivery_id: request.delivery_id.to_string(),
        };
        if let Err(error) = host.bind(owner.clone()).await {
            self.fleet
                .release(
                    request.agent_run_id,
                    request.execution_epoch,
                    FleetReleaseDisposition::Stop,
                )
                .await;
            return Err(error);
        }
        let runtime = PiRuntime::from_host(
            owner,
            request.camp_id.to_string(),
            host,
            activation,
            self.pending_questions.get().cloned(),
        );
        self.active
            .lock()
            .await
            .insert(request.agent_run_id.to_string(), runtime.clone());
        self.supersede_other_instance_questions(&runtime).await;
        Ok(runtime)
    }

    pub async fn get_agent_run(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Option<Arc<PiRuntime>> {
        self.active
            .lock()
            .await
            .get(agent_run_id)
            .filter(|runtime| runtime.agent_run_epoch() == execution_epoch)
            .cloned()
    }

    /// P0 step 3 (consumer side): move a live guarded Run's write authorisation onto the claim it
    /// holds now, e.g. right after `loom.claim` succeeded.
    ///
    /// `Ok(false)` means this Run has no guarded Host to re-issue for (the legacy native policy, or a
    /// Host that is already gone). That is not an error: there is no grant document anybody reads.
    pub(crate) async fn reissue_file_grant(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
        claim: Option<&LiveClaim>,
        requires_claim: bool,
    ) -> Result<bool> {
        let Some(runtime) = self.get_agent_run(agent_run_id, execution_epoch).await else {
            return Ok(false);
        };
        runtime
            .reissue_file_grant(claim, requires_claim, now_epoch_ms())
            .await
    }

    pub(crate) async fn pending_ui(&self, thread_id: Option<&str>) -> Vec<Value> {
        let runtimes = self
            .active
            .lock()
            .await
            .values()
            .filter(|runtime| thread_id.is_none_or(|id| runtime.belongs_to_camp(id)))
            .cloned()
            .collect::<Vec<_>>();
        let mut result = Vec::new();
        let mut live_instances = Vec::new();
        for runtime in runtimes {
            live_instances.push(runtime.pending_question_instance());
            result.extend(runtime.pending_ui().await);
        }
        // Restart projection: a dialog whose Host instance is gone can no longer be answered, so it
        // is shown (with its exact request) as invalidated instead of silently vanishing. Reads
        // never write: the row keeps its `open` status and its deadline decides `expired`.
        if let Some(store) = self.pending_questions.get() {
            match store.open_rows(thread_id).await {
                Ok(rows) => {
                    let projected = result
                        .iter()
                        .filter_map(|question| {
                            Some((
                                question["hostInstanceId"].as_str()?.to_string(),
                                question["request"]["id"].as_str()?.to_string(),
                            ))
                        })
                        .collect::<Vec<_>>();
                    for row in rows {
                        if projected
                            .iter()
                            .any(|(host, id)| host == &row.host_instance_id && id == &row.id)
                        {
                            continue;
                        }
                        let instance_live = live_instances.contains(&(
                            row.host_instance_id.clone(),
                            row.agent_run_id.clone(),
                            row.execution_epoch,
                        ));
                        let (status, restarted, reason) = pi_pending_question_projection(
                            row.expires_at_epoch_ms,
                            instance_live,
                            now_epoch_ms(),
                        );
                        result.push(json!({
                            "threadId": row.camp_id,
                            "agentRunId": row.agent_run_id,
                            "executionEpoch": row.execution_epoch,
                            "hostInstanceId": row.host_instance_id,
                            "status": status,
                            "request": row.request,
                            "revision": row.revision,
                            "expiresAtEpochMs": row.expires_at_epoch_ms,
                            "restarted": restarted,
                            "answerable": false,
                            "reason": reason,
                        }));
                    }
                }
                Err(error) => {
                    // A read failure must not hide live dialogs; it is reported once per poll.
                    result.push(json!({
                        "status": "unreadable",
                        "answerable": false,
                        "reason": "Pi 待答问题投影读取失败",
                        "error": format!("{error:#}"),
                    }));
                }
            }
        }
        result.sort_by(|a, b| {
            a["request"]["id"]
                .as_str()
                .cmp(&b["request"]["id"].as_str())
        });
        result
    }

    pub async fn get_agent_run_on_host(
        &self,
        host_instance_id: &str,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Option<Arc<PiRuntime>> {
        self.active
            .lock()
            .await
            .get(agent_run_id)
            .filter(|runtime| {
                runtime.agent_run_epoch() == execution_epoch
                    && runtime.host_instance_id() == host_instance_id
            })
            .cloned()
    }

    pub async fn complete_agent_run(&self, agent_run_id: &str, execution_epoch: i64) {
        let runtime = self.take_runtime(agent_run_id, execution_epoch).await;
        let disposition = if let Some(runtime) = runtime {
            if runtime.cleanup_for_release().await.is_ok()
                && !runtime.host.retire_after_steer.load(Ordering::Acquire)
            {
                FleetReleaseDisposition::Reusable
            } else {
                FleetReleaseDisposition::Stop
            }
        } else {
            FleetReleaseDisposition::Stop
        };
        self.fleet
            .release(agent_run_id, execution_epoch, disposition)
            .await;
        self.release_subagent_gate(agent_run_id, execution_epoch);
    }

    pub async fn forget_agent_run(&self, agent_run_id: &str, execution_epoch: i64) {
        if let Some(runtime) = self.take_runtime(agent_run_id, execution_epoch).await {
            let _ = runtime.cleanup_for_release().await;
        }
        self.fleet
            .release(agent_run_id, execution_epoch, FleetReleaseDisposition::Stop)
            .await;
        self.release_subagent_gate(agent_run_id, execution_epoch);
    }

    async fn take_runtime(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Option<Arc<PiRuntime>> {
        let mut active = self.active.lock().await;
        active
            .get(agent_run_id)
            .is_some_and(|runtime| runtime.agent_run_epoch() == execution_epoch)
            .then(|| active.remove(agent_run_id))
            .flatten()
    }

    pub async fn forget_camp(&self, camp_id: &str) {
        let runtimes = {
            let mut active = self.active.lock().await;
            let ids = active
                .iter()
                .filter_map(|(id, runtime)| runtime.belongs_to_camp(camp_id).then_some(id.clone()))
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| active.remove(&id))
                .collect::<Vec<_>>()
        };
        for runtime in runtimes {
            let epoch = runtime.agent_run_epoch();
            let run_id = runtime.owner.agent_run_id.clone();
            let _ = runtime.cleanup_for_release().await;
            self.fleet
                .release(&run_id, epoch, FleetReleaseDisposition::Stop)
                .await;
        }
        self.fleet.invalidate_camp(camp_id).await;
        if let Ok(camp_scope) = scope_key("camp", camp_id) {
            let _ =
                std::fs::remove_dir_all(self.private_runtime_dir.join("sessions").join(camp_scope));
        }
    }

    pub async fn shutdown_all(&self) {
        let runtimes = self
            .active
            .lock()
            .await
            .drain()
            .map(|(_, value)| value)
            .collect::<Vec<_>>();
        for runtime in runtimes {
            let _ = runtime.cleanup_for_release().await;
        }
        self.subagent_gates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }
}

impl AgentRuntimeAdapter for PiRpcRuntimeAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Pi
    }

    fn skill_discovery(&self) -> SkillDiscoveryCapability {
        AgentRuntimeAdapterRegistry::default().skill_discovery(self.kind())
    }

    fn mcp_projection(&self) -> McpProjectionCapability {
        AgentRuntimeAdapterRegistry::default().mcp_projection(self.kind())
    }

    fn resolve_runtime(
        &self,
        input: AdapterRuntimeResolutionInput<'_>,
    ) -> Result<AdapterRuntimeProjection> {
        AgentRuntimeAdapterRegistry::default().resolve_runtime(self.kind(), input)
    }
}

pub(crate) struct PiMachineReadyProbe {
    pub model_fingerprint: String,
    pub capabilities: Vec<String>,
    pub raw_model_catalog: Value,
}

async fn spawn_probe_host(executable: &Path) -> Result<(Arc<PiHost>, PiProbeRootCleanup)> {
    let probe_root = std::env::temp_dir().join(format!("loom-pi-probe-{}", uuid::Uuid::new_v4()));
    let _probe_root_cleanup = PiProbeRootCleanup(probe_root.clone());
    let private_runtime_dir = probe_root.join("private");
    let session_dir = probe_root.join("sessions");
    create_private_directory(&private_runtime_dir)?;
    create_private_directory(&session_dir)?;
    let initial_session_file = session_dir.join("machine-ready-session.jsonl");
    write_private_file(&initial_session_file, b"")?;
    let bootstrap = "LOOM Pi no-Prompt Machine Ready probe.".to_string();
    let seed = PiBindingSeed {
        agent_run_id: uuid::Uuid::new_v4().to_string(),
        execution_epoch: 1,
        native_binding_id: uuid::Uuid::new_v4().to_string(),
        native_binding_generation: 1,
        expected_native_session_id: None,
        bootstrap_payload_digest: format!("{:x}", Sha256::digest(bootstrap.as_bytes())),
        bootstrap,
    };
    let (incoming, _receiver) = mpsc::unbounded_channel();
    let host = PiHost::spawn(PiHostLaunch {
        environment: None,
        executable,
        cwd: &probe_root,
        private_runtime_dir: &private_runtime_dir,
        session_dir: Some(&session_dir),
        initial_session_file: Some(&initial_session_file),
        initial_binding: &seed,
        agent_id: "pi-probe",
        incoming,
        builtin_tools: None,
        mcp: None,
        file_grant: None,
        pi_purge: None,
        pi_hook: None,
        require_builtin_tools: false,
        subagents: SubagentGate::new(),
        attachment_output_root: None,
    })
    .await?;
    Ok((host, _probe_root_cleanup))
}

pub(crate) async fn model_catalog_probe(executable: &Path) -> Result<Value> {
    let (host, _probe_root) = spawn_probe_host(executable).await?;
    let result = read_probe_model_catalog(&host).await;
    if !host.shutdown_and_reap_with_status().await {
        bail!("Pi catalog Host did not shutdown and reap within the grace period");
    }
    if host.provider_registration_failed.load(Ordering::Acquire) {
        bail!("Pi catalog observation included a native Provider registration failure");
    }
    result
}

fn probe_generated_thinking_markers(host: &PiHost) -> Value {
    host.pi_agent_dir
        .as_deref()
        .and_then(crate::pi_provider_settings::read_probe_generated_markers)
        .unwrap_or(Value::Null)
}

fn tag_generated_thinking_maps(catalog: &mut Value, markers: &Value) {
    let Some(models) = catalog.as_array_mut() else {
        return;
    };
    // Never trust an internal tag a native catalog entry supplied itself.
    for model in models.iter_mut() {
        if let Some(fields) = model.as_object_mut() {
            fields.remove("loomGeneratedThinkingMap");
        }
    }
    let Some(markers) = markers.as_object() else {
        return;
    };
    for model in models {
        let Some(fields) = model.as_object_mut() else {
            continue;
        };
        if fields.get("provider").and_then(Value::as_str)
            != Some(crate::pi_provider_settings::PROVIDER_ID)
        {
            continue;
        }
        let Some(id) = fields.get("id").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        if crate::pi_provider_settings::local_catalog_thinking_levels(&id).is_none() {
            continue;
        }
        let Some(marker) = markers.get(&id) else {
            continue;
        };
        if !crate::pi_provider_settings::is_product_thinking_marker(marker) {
            continue;
        }
        if marker.get("map") != fields.get("thinkingLevelMap") {
            continue;
        }
        if fields.get("api").and_then(Value::as_str)
            != Some(crate::pi_provider_settings::DEFAULT_API)
        {
            continue;
        }
        let Some(base) = fields.get("baseUrl").and_then(Value::as_str) else {
            continue;
        };
        if !crate::pi_provider_settings::is_managed_oct_endpoint(base) {
            continue;
        }
        fields.insert("loomGeneratedThinkingMap".into(), marker.clone());
    }
}

async fn read_probe_model_catalog(host: &PiHost) -> Result<Value> {
    let response = host.command("get_available_models", json!({})).await?;
    let mut catalog = response
        .pointer("/data/models")
        .cloned()
        .context("Pi probe model catalog is unavailable")?;
    let models = catalog
        .as_array()
        .context("Pi probe model catalog is malformed")?;
    if models.is_empty() {
        // A successful RPC response with zero native models is not a Ready
        // observation: Pi answers with an empty list when its own provider
        // configuration is unreachable, and the only selectable model would
        // then be a fabricated default. Name the Core-owned isolated probe
        // config root only; inherited user configuration and credential
        // values stay out of the diagnostic.
        bail!(
            "model_required: Pi reported an empty native model catalog (isolated probe config root {})",
            host.config_root.display()
        );
    }
    if models.iter().any(|model| {
        ["provider", "id"].iter().any(|key| {
            model
                .get(key)
                .and_then(Value::as_str)
                .is_none_or(|value| value.trim().is_empty())
        })
    }) {
        bail!("Pi probe model catalog contains an invalid entry");
    }
    let markers = probe_generated_thinking_markers(host);
    tag_generated_thinking_maps(&mut catalog, &markers);
    Ok(catalog)
}

pub(crate) async fn machine_ready_probe(executable: &Path) -> Result<PiMachineReadyProbe> {
    let (host, _probe_root_cleanup) = spawn_probe_host(executable).await?;
    let probe_root = &_probe_root_cleanup.0;
    let private_runtime_dir = probe_root.join("private");
    let session_dir = probe_root.join("sessions");
    let result = async {
        let raw_model_catalog = read_probe_model_catalog(&host).await?;
        let models = raw_model_catalog
            .as_array()
            .expect("catalog reader validated array");
        let state = host.command("get_state", json!({})).await?;
        let locator_root = private_runtime_dir.join("probe-locator");
        let (session_id, session_file, provider, model, thinking, _) = validate_host_state(
            &state,
            None,
            &locator_root,
            probe_root,
            PI_RUNTIME_DEFAULT_MODEL_ID,
        )?;
        let probe_binding = host
            .binding_document
            .read()
            .await
            .clone()
            .context("Pi probe Host binding disappeared")?;
        validate_managed_session_state(
            host.managed_session_state
                .read()
                .await
                .as_ref()
                .context("Pi probe managed Extension did not report Session state")?,
            &probe_binding,
            &session_id,
            &session_file,
            probe_root,
        )?;
        validate_probe_session_file_directory(&session_file, &session_dir)?;
        if !models.iter().any(|entry| {
            entry.get("provider").and_then(Value::as_str) == Some(provider.as_str())
                && entry.get("id").and_then(Value::as_str) == Some(model.as_str())
        }) {
            bail!("Pi current model is absent from the available model catalog");
        }

        Ok(PiMachineReadyProbe {
            model_fingerprint: short_digest(format!("{provider}\0{model}\0{thinking}").as_bytes()),
            raw_model_catalog,
            capabilities: vec![
                PI_PROTOCOL_VERSION.to_string(),
                "pi.rpc.host".to_string(),
                "pi.rpc.managed_extension".to_string(),
                "pi.rpc.get_state".to_string(),
                "model.dynamic_catalog".to_string(),
                "session.new".to_string(),
            ],
        })
    }
    .await;
    let reaped_gracefully = host.shutdown_and_reap_with_status().await;
    let cleanup = std::fs::remove_dir_all(probe_root)
        .context("failed to remove the private Pi probe Session/config root");
    match result {
        Ok(observation) => {
            if !reaped_gracefully {
                bail!("Pi probe Host did not shutdown and reap within the grace period");
            }
            cleanup?;
            Ok(observation)
        }
        Err(error) => {
            let _ = cleanup;
            Err(error)
        }
    }
}

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn ensure_session_replacement_succeeded(response: &Value, command: &str) -> Result<()> {
    if response.get("command").and_then(Value::as_str) != Some(command)
        || response.pointer("/data/cancelled").and_then(Value::as_bool) == Some(true)
    {
        bail!("Pi {command} did not establish the requested Session");
    }
    Ok(())
}

fn validate_probe_session_file_directory(session_file: &Path, session_dir: &Path) -> Result<()> {
    let observed = session_file
        .parent()
        .context("Pi probe Session file has no parent")?
        .canonicalize()
        .context("Pi probe Session directory is unavailable")?;
    let expected = session_dir
        .canonicalize()
        .context("Pi probe private Session directory is unavailable")?;
    if observed != expected {
        bail!("Pi probe Session escaped its private Session directory");
    }
    Ok(())
}

fn validate_managed_session_state(
    state: &PiManagedSessionState,
    binding: &PiHostBindingDocument,
    session_id: &str,
    session_file: &Path,
    cwd: &Path,
) -> Result<()> {
    if state.schema_version != 3
        || state.extension_version != PI_HOST_EXTENSION_VERSION
        || state.host_instance_id != binding.host_instance_id
        || state.host_binding_generation != binding.host_binding_generation
        || state.session_id != session_id
    {
        bail!("Pi managed Extension reported a different Session identity");
    }
    // Pi allocates the absolute Session filename before it materializes the JSONL file.
    // Compare canonical parent + filename during that pre-prompt state; once the file
    // exists, canonicalization additionally rejects a symlink replacement.
    let reported_file = canonical_or_future_session_path(Path::new(&state.session_file))
        .context("Pi managed Extension Session file cannot be resolved")?;
    let expected_file = canonical_or_future_session_path(session_file)
        .context("Pi get_state Session file cannot be resolved")?;
    let reported_cwd = Path::new(&state.cwd)
        .canonicalize()
        .context("Pi managed Extension cwd cannot be resolved")?;
    let expected_cwd = cwd
        .canonicalize()
        .context("Pi expected cwd cannot be resolved")?;
    if reported_file != expected_file || reported_cwd != expected_cwd {
        bail!("Pi managed Extension Session file or cwd differs from get_state");
    }
    Ok(())
}

fn canonical_or_future_session_path(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        bail!("Pi Session file path is not absolute");
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                bail!("Pi Session path is not a regular file");
            }
            path.canonicalize()
                .context("Pi Session file cannot be canonicalized")
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().context("Pi Session file has no parent")?;
            let filename = path
                .file_name()
                .context("Pi Session file has no filename")?;
            Ok(parent
                .canonicalize()
                .context("Pi Session file parent cannot be canonicalized")?
                .join(filename))
        }
        Err(error) => Err(error).context("Pi Session file metadata is unavailable"),
    }
}

fn validate_host_state(
    state: &Value,
    expected_session_id: Option<&str>,
    locator_root: &Path,
    cwd: &Path,
    frozen_model_id: &str,
) -> Result<(String, PathBuf, String, String, String, bool)> {
    let (session_id, session_file) =
        validate_host_session_state(state, expected_session_id, locator_root, cwd)?;
    let (provider, model_id, thinking, supports_images) =
        validate_host_model_state(state, frozen_model_id)?;
    Ok((
        session_id,
        session_file,
        provider,
        model_id,
        thinking,
        supports_images,
    ))
}

fn validate_host_session_state(
    state: &Value,
    expected_session_id: Option<&str>,
    locator_root: &Path,
    cwd: &Path,
) -> Result<(String, PathBuf)> {
    let data = state.get("data").context("Pi get_state omitted data")?;
    let session_id = data
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .context("Pi get_state omitted sessionId")?
        .to_string();
    let parsed_session_id =
        uuid::Uuid::parse_str(&session_id).context("Pi get_state sessionId is not a full UUID")?;
    if parsed_session_id.hyphenated().to_string() != session_id {
        bail!("Pi get_state sessionId is not a canonical full UUID");
    }
    if let Some(expected) = expected_session_id
        && session_id != expected
    {
        bail!("Pi returned a different Native Session identity");
    }
    let session_file = data
        .get("sessionFile")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .context("Pi get_state omitted sessionFile")?;
    validate_native_session_file(
        &session_file,
        &session_id,
        cwd,
        expected_session_id.is_some(),
    )?;
    if expected_session_id.is_some() {
        let locator = read_session_locator(locator_root, &session_id, cwd)?;
        if locator.session_file != session_file.to_string_lossy() {
            let expected = PathBuf::from(locator.session_file).canonicalize()?;
            let observed = session_file.canonicalize()?;
            if expected != observed {
                bail!("Pi resumed a different canonical Session file");
            }
        }
    }
    Ok((session_id, session_file))
}

fn host_model_matches(state: &Value, provider: &str, model: &str) -> bool {
    state
        .pointer("/data/model/provider")
        .and_then(Value::as_str)
        == Some(provider)
        && state.pointer("/data/model/id").and_then(Value::as_str) == Some(model)
}

fn validate_host_model_state(
    state: &Value,
    frozen_model_id: &str,
) -> Result<(String, String, String, bool)> {
    let data = state.get("data").context("Pi get_state omitted data")?;
    let provider = data
        .pointer("/model/provider")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .context("model_required: Pi has no selected provider/model")?
        .to_string();
    let model_id = data
        .pointer("/model/id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .context("model_required: Pi has no selected provider/model")?
        .to_string();
    if frozen_model_id != PI_RUNTIME_DEFAULT_MODEL_ID {
        let expected = parse_explicit_model_id(frozen_model_id)?;
        if expected != (provider.clone(), model_id.clone()) {
            bail!("Pi selected a different explicit provider/model");
        }
    }
    let thinking = data
        .get("thinkingLevel")
        .and_then(Value::as_str)
        .unwrap_or("off")
        .to_string();
    let supports_images = data
        .pointer("/model/input")
        .and_then(Value::as_array)
        .is_some_and(|inputs| inputs.iter().any(|input| input.as_str() == Some("image")));
    Ok((provider, model_id, thinking, supports_images))
}

fn parse_explicit_model_id(value: &str) -> Result<(String, String)> {
    let url = Url::parse(value).context("Pi explicit model identity is not a URL")?;
    if url.scheme() != "pi" || url.host_str() != Some("model") {
        bail!("Pi explicit model identity has the wrong scheme");
    }
    let pairs = url.query_pairs().collect::<HashMap<_, _>>();
    let provider = pairs
        .get("provider")
        .filter(|value| !value.trim().is_empty())
        .context("Pi explicit model identity omitted provider")?
        .to_string();
    let model = pairs
        .get("id")
        .filter(|value| !value.trim().is_empty())
        .context("Pi explicit model identity omitted id")?
        .to_string();
    Ok((provider, model))
}

fn private_runtime_directory(data_dir: &Path) -> PathBuf {
    // The old Windows root was created with inherited ACLs even when Pi was
    // unused. Its first private write always failed at directory fsync, so it
    // cannot contain a successfully admitted Windows Pi Session. Leave it intact
    // instead of silently repairing unknown objects into the private boundary.
    if cfg!(windows) {
        data_dir.join("runtime/pi-windows-private-v1")
    } else {
        data_dir.join("runtime/pi")
    }
}

fn session_locator_root(private_root: &Path, camp_id: &str, agent_id: &str) -> Result<PathBuf> {
    Ok(private_root
        .join("sessions")
        .join(scope_key("camp", camp_id)?)
        .join(scope_key("agent", agent_id)?))
}

fn scope_key(kind: &str, id: &str) -> Result<String> {
    canonical_json_digest(&json!({"kind": kind, "id": id}))
}

fn locator_path(root: &Path, session_id: &str) -> Result<PathBuf> {
    let id =
        uuid::Uuid::parse_str(session_id).context("Pi locator Session ID is not a full UUID")?;
    anyhow::ensure!(
        id.hyphenated().to_string() == session_id,
        "Pi locator Session ID is not canonical"
    );
    Ok(root.join(format!("{session_id}.json")))
}

fn read_session_locator(root: &Path, expected_id: &str, cwd: &Path) -> Result<PiSessionLocator> {
    let mut path = locator_path(root, expected_id)?;
    let metadata = match std::fs::symlink_metadata(&path) {
        // Older versions kept one locator per member. Only a matching exact ID
        // below can admit it; another Conversation's locator is never borrowed.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            path = root.join("locator.json");
            std::fs::symlink_metadata(&path)
        }
        result => result,
    }
    .map_err(|error| {
        let missing = error.kind() == std::io::ErrorKind::NotFound;
        let error = anyhow::Error::new(error).context("Pi exact-resume locator is unavailable");
        if missing {
            error.context(loom_core::runtime::NativeSessionResumeFailure::Incompatible)
        } else {
            error
        }
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        bail!("Pi exact-resume locator is not a regular file");
    }
    let locator: PiSessionLocator = serde_json::from_slice(&std::fs::read(&path)?)?;
    if locator.schema_version != 2 || locator.session_id != expected_id {
        bail!("Pi exact-resume locator failed Native Session identity validation");
    }
    validate_native_session_file(Path::new(&locator.session_file), expected_id, cwd, true)?;
    Ok(locator)
}

fn write_session_locator(
    root: &Path,
    id: &str,
    file: &Path,
    cwd: &Path,
    must_exist: bool,
) -> Result<()> {
    validate_native_session_file(file, id, cwd, must_exist)?;
    write_private_json(
        &locator_path(root, id)?,
        &PiSessionLocator {
            schema_version: 2,
            session_id: id.to_string(),
            session_file: file.to_string_lossy().to_string(),
        },
    )
}

/// Create a Pi Session parent that Pi has allocated but not yet materialized.
///
/// Pi 1.8.0 reports the absolute Session filename before the per-workspace directory exists.
/// Only `<PI_CODING_AGENT_DIR>/sessions/...` is creatable, and every existing component below
/// the agent directory must already be a real directory: a symlink can never redirect the
/// Session write. Each missing component is created private.
fn create_missing_pi_session_parent(parent: &Path) -> Result<()> {
    let agent_dir = crate::runtime_discovery::runtime_environment_variable(
        AdapterKind::Pi,
        "PI_CODING_AGENT_DIR",
    )
    .map(PathBuf::from)
    .context("Pi sessions directory is unavailable")?;
    let sessions_root = agent_dir.join("sessions");
    let normalized = |path: &Path| {
        path.is_absolute()
            && !path.components().any(|component| {
                matches!(
                    component,
                    std::path::Component::CurDir | std::path::Component::ParentDir
                )
            })
    };
    if !normalized(&sessions_root) || !normalized(parent) || !parent.starts_with(&sessions_root) {
        bail!("Pi Session file parent is outside the Pi sessions directory");
    }
    let relative = parent
        .strip_prefix(&agent_dir)
        .context("Pi Session file parent is outside the Pi sessions directory")?;
    let mut current = agent_dir;
    for component in relative.components() {
        let std::path::Component::Normal(name) = component else {
            bail!("Pi Session file parent is outside the Pi sessions directory");
        };
        current.push(name);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                bail!("Pi Session file parent is not a regular directory")
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                create_private_directory(&current)?;
                let metadata = std::fs::symlink_metadata(&current)
                    .context("Pi Session file parent is unavailable")?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    bail!("Pi Session file parent is not a regular directory");
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if metadata.uid() != unsafe { libc::geteuid() } {
                        bail!("Pi Session file parent is owned by another user");
                    }
                }
            }
            Err(error) => {
                return Err(
                    anyhow::Error::new(error).context("Pi Session file parent is unavailable")
                );
            }
        }
    }
    Ok(())
}

fn validate_native_session_file(path: &Path, id: &str, cwd: &Path, must_exist: bool) -> Result<()> {
    if !path.is_absolute() {
        bail!("Pi Session file path is not absolute");
    }
    let parent = path.parent().context("Pi Session file has no parent")?;
    let parent_metadata = match std::fs::symlink_metadata(parent) {
        Ok(metadata) => Ok(metadata),
        Err(error) if !must_exist && error.kind() == std::io::ErrorKind::NotFound => {
            create_missing_pi_session_parent(parent)?;
            std::fs::symlink_metadata(parent)
        }
        Err(error) => Err(error),
    }
    .map_err(|error| {
        if must_exist && error.kind() == std::io::ErrorKind::NotFound {
            anyhow::Error::new(error)
                .context(loom_core::runtime::NativeSessionResumeFailure::Incompatible)
        } else {
            anyhow::Error::new(error)
        }
    })
    .context("Pi Session file parent is unavailable")?;
    if parent_metadata.file_type().is_symlink() || !parent_metadata.is_dir() {
        bail!("Pi Session file parent is not a regular directory");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if parent_metadata.uid() != unsafe { libc::geteuid() } {
            bail!("Pi Session file parent is owned by another user");
        }
    }
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if !must_exist && error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(anyhow::Error::new(error)
                .context("Pi Session file is unavailable")
                .context(loom_core::runtime::NativeSessionResumeFailure::Incompatible));
        }
        Err(error) => return Err(error).context("Pi Session file is unavailable"),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        bail!("Pi Session path is not a regular file");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != unsafe { libc::geteuid() } {
            bail!("Pi Session file is owned by another user");
        }
    }
    let file = File::open(path)?;
    let mut reader = StdBufReader::new(file).take(64 * 1024);
    let header = loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            bail!("Pi Session has no parseable Session header within the scan limit");
        }
        let Ok(candidate) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if candidate.get("type").and_then(Value::as_str) == Some("session") {
            break candidate;
        }
    };
    if header.get("id").and_then(Value::as_str) != Some(id) {
        bail!("Pi Session header identity is invalid");
    }
    let header_cwd = header
        .get("cwd")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .context("Pi Session header omitted cwd")?;
    if header_cwd.canonicalize()? != cwd.canonicalize()? {
        bail!("Pi Session belongs to another Workspace");
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn create_private_directory(path: &Path) -> Result<()> {
    loom_core::platform::prepare_private_directory(path)?;
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn create_private_directory(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)
        .with_context(|| format!("failed to create private Pi directory {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub(crate) fn write_private_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    write_private_file(path, &bytes)
}

/// Path spelling a Node child (and the extension) can consume.
///
/// Windows `\\?\` verbatim prefixes are not part of the path a child process
/// should receive. Containment is *not* relaxed here: the extension still
/// re-resolves the document and refuses anything outside the private root.
pub(crate) fn node_path(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    if let Some(tail) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", tail)
    } else {
        text.strip_prefix(r"\\?\")
            .map(str::to_owned)
            .unwrap_or(text)
    }
}

/// Write the frozen MCP document exactly as Core serialized it.
///
/// Returns the absolute path and the digest of the **exact bytes written**, which
/// is what the extension recomputes over the file it read. Using this writer (and
/// `pi::managed_mcp_document_file` as the only serializer) removes the drift
/// between the digest Core stamps and the bytes the extension hashes.
pub(crate) fn write_pi_mcp_document(
    config_root: &Path,
    document: &Value,
    expected_digest: &str,
) -> Result<(PathBuf, String)> {
    let digest = super::managed_mcp_document_digest(document)?;
    anyhow::ensure!(
        digest == expected_digest,
        "Pi MCP frozen file digest changed before publication"
    );
    create_private_directory(config_root)?;
    let path = config_root.join("mcp.json");
    write_private_file(&path, &super::managed_mcp_document_bytes(document)?)?;
    Ok((path, digest))
}

/// The exact environment the managed extension reads, with Node-consumable spelling.
///
/// `LOOM_PI_MCP_ROOT` is the private config root and `LOOM_PI_MCP_FILE` is the
/// document inside it: the extension re-resolves both and refuses anything that
/// escapes the root, so stripping the Windows verbatim prefix does not relax
/// containment. The workspace is the prepared execution root, never a guess.
pub(crate) fn pi_mcp_environment(
    config_root: &Path,
    document_path: &Path,
    document_digest: &str,
    workspace_root: &Path,
) -> Vec<(&'static str, String)> {
    vec![
        ("LOOM_PI_MCP_FILE", node_path(document_path)),
        ("LOOM_PI_MCP_DIGEST", document_digest.to_string()),
        ("LOOM_PI_MCP_ROOT", node_path(config_root)),
        ("LOOM_PI_MCP_WORKSPACE", node_path(workspace_root)),
    ]
}

#[cfg(windows)]
pub(crate) fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    // Windows does not support Unix directory fsync. The shared primitive
    // flushes a private sibling and publishes via MOVEFILE_WRITE_THROUGH,
    // including replacement of resident Host binding/locator documents.
    loom_core::platform::atomic_write_private_bytes(path, bytes)
}

#[cfg(not(windows))]
pub(crate) fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("private Pi file has no parent")?;
    create_private_directory(parent)?;
    let temporary = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("pi"),
        uuid::Uuid::new_v4()
    ));
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temporary)?
    };
    #[cfg(not(unix))]
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)?;
    let result = (|| -> Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn short_digest(bytes: &[u8]) -> String {
    let digest = format!("{:x}", Sha256::digest(bytes));
    digest[..12].to_string()
}

fn redact_pi_diagnostic(message: &str) -> String {
    let truncated = message.chars().take(4_000).collect::<String>();
    let lowercase = truncated.to_ascii_lowercase();
    if [
        "api_key",
        "apikey",
        "authorization",
        "bearer ",
        "auth token",
    ]
    .iter()
    .any(|marker| lowercase.contains(marker))
    {
        "[redacted Pi diagnostic: sensitive marker detected]".to_string()
    } else {
        truncated
    }
}

#[cfg(test)]
mod compaction_tests {
    use super::*;

    fn owner(run: &str) -> PiRuntimeOwner {
        PiRuntimeOwner {
            agent_run_id: run.into(),
            execution_epoch: 1,
            native_prompt_id: "prompt".into(),
            delivery_id: "delivery".into(),
        }
    }

    #[test]
    fn native_compaction_pairs_boundaries_and_keeps_only_numeric_evidence() {
        let run = owner("one");
        let mut state = PiCompaction::default();
        state.bind(&run);
        state.used = Some(96_000);
        state.window = Some(128_000);
        let start = json!({"type":"auto_compaction_start"});
        let started = state.display(&run, 4, &start).unwrap();
        assert_eq!(started["phase"], "started");
        assert_eq!(started["tokens"]["before"], 96_000);
        assert_eq!(started["tokens"]["usagePercent"], 75.0);
        let end = json!({"type":"auto_compaction_end","result":{
            "tokensBefore":97000,"tokensAfter":32000,"summary":"private"
        }});
        let done = state.display(&run, 7, &end).unwrap();
        assert_eq!(done["compactionId"], started["compactionId"]);
        assert_eq!(done["phase"], "completed");
        assert_eq!(done["completionEvidence"], "native_terminal");
        assert_eq!(
            done["tokens"],
            json!({"before":97000,"after":32000,"contextWindow":128000,"usagePercent":25.0})
        );
        assert!(!done.to_string().contains("private"));
    }

    #[test]
    fn post_compaction_usage_must_be_new_and_from_this_run() {
        let mut state = PiCompaction::default();
        let run = owner("one");
        let start = json!({"type":"compaction_start","tokensBefore":8000,"contextWindow":10000});
        let end = json!({"type":"compaction_end","result":{}});
        state.display(&run, 1, &start).unwrap();
        state.used = Some(2_000);
        let done = state.display(&run, 2, &end).unwrap();
        assert_eq!(done["tokens"]["after"], 2_000);
        assert_eq!(done["tokens"]["usagePercent"], 20.0);
        state.display(&run, 3, &start).unwrap();
        let no_sample = state.display(&run, 4, &end).unwrap();
        assert!(no_sample["tokens"].get("after").is_none());
        state.display(&run, 5, &start).unwrap();
        let aborted = json!({"type":"compaction_end","aborted":true});
        assert!(state.display(&run, 6, &aborted).is_none());
        state.display(&run, 7, &start).unwrap();
        state.used = Some(3_000);
        let other = state.display(&owner("two"), 8, &end).unwrap();
        assert_eq!(other["tokens"], json!({}));
        let replay = json!({"type":"auto_compaction_start","replay":true});
        assert!(state.display(&run, 9, &replay).is_none());
    }
}

#[cfg(all(test, feature = "extended-tests"))]
mod tests {
    use super::*;
    use crate::remote_process::{RemoteHostScope, RemoteProcessKey, RemoteTerminationMode};

    // Owns Pi's actual private-file seam: the no-Prompt probe creates an empty
    // Session, while resident Hosts replace binding documents at the same path.
    // Pure Session validators and Unix-only fake Hosts do not exercise this I/O.
    #[test]
    fn private_files_support_empty_probe_sessions_and_atomic_binding_replacement() {
        let root = std::env::temp_dir().join(format!("loom-pi-private-{}", uuid::Uuid::new_v4()));
        let result = (|| -> Result<()> {
            #[cfg(windows)]
            {
                let legacy = root.join("runtime/pi");
                std::fs::create_dir_all(&legacy)?;
                std::fs::write(legacy.join("untouched"), b"legacy")?;
            }
            let private_root = private_runtime_directory(&root);
            let session = private_root
                .join("sessions")
                .join("machine-ready-session.jsonl");
            write_private_file(&session, b"")?;
            assert!(std::fs::read(&session)?.is_empty());
            let locator = private_root
                .join("sessions")
                .join("a".repeat(64))
                .join("b".repeat(64))
                .join("locator.json");
            write_private_json(&locator, &json!({"session": "exact"}))?;
            assert!(locator.is_file());
            let binding = private_root.join("host-config").join("binding.json");
            for generation in [1, 2] {
                write_private_json(&binding, &json!({"generation": generation}))?;
                let saved: Value = serde_json::from_slice(&std::fs::read(&binding)?)?;
                assert_eq!(saved["generation"], generation);
            }
            assert_eq!(std::fs::read_dir(binding.parent().unwrap())?.count(), 1);
            // A failed destination must stay a directory; genuine I/O failures
            // remain errors and the helper removes its uncommitted sibling.
            let occupied = private_root.join("occupied");
            create_private_directory(&occupied)?;
            assert!(write_private_file(&occupied, b"invalid").is_err());
            assert!(occupied.is_dir());
            assert_eq!(std::fs::read_dir(&private_root)?.count(), 3);
            #[cfg(windows)]
            assert_eq!(std::fs::read(root.join("runtime/pi/untouched"))?, b"legacy");
            Ok(())
        })();
        let _ = std::fs::remove_dir_all(&root);
        result.unwrap();
    }

    #[test]
    fn numeric_context_rejects_content_and_stale_run_host_session_or_binding() {
        let value = json!({"schemaVersion":1,"extensionVersion":PI_HOST_EXTENSION_VERSION,
            "hostInstanceId":"host","hostBindingGeneration":2,"agentRunId":"run","executionEpoch":3,
            "nativeBindingId":"binding","nativeBindingGeneration":4,"sessionId":"session",
            "provider":"provider","modelId":"model","usedTokens":32,"windowTokens":100});
        let binding = PiBindingSeed {
            agent_run_id: "run".into(),
            execution_epoch: 3,
            native_binding_id: "binding".into(),
            native_binding_generation: 4,
            expected_native_session_id: Some("session".into()),
            bootstrap: String::new(),
            bootstrap_payload_digest: String::new(),
        }
        .document("host", 2);
        let owner = PiRuntimeOwner {
            agent_run_id: "run".into(),
            execution_epoch: 3,
            native_prompt_id: "prompt".into(),
            delivery_id: "delivery".into(),
        };
        let parse = |v: Value| serde_json::from_value::<PiManagedContextUsage>(v).unwrap();
        assert!(parse(value.clone()).matches("host", "session", &binding, &owner));
        let packet = parse(value.clone()).into_incoming("host".into(), owner.clone(), 7);
        let successor = PiRuntimeOwner {
            agent_run_id: "next-run".into(),
            execution_epoch: 4,
            native_prompt_id: "next-prompt".into(),
            delivery_id: "next-delivery".into(),
        };
        let PiIncoming::Message {
            agent_run_id,
            execution_epoch,
            native_session_id,
            native_prompt_id,
            delivery_id,
            message,
            ..
        } = packet
        else {
            panic!("expected numeric packet")
        };
        assert_eq!(agent_run_id, owner.agent_run_id);
        assert_eq!(execution_epoch, owner.execution_epoch);
        assert_eq!(native_session_id, "session");
        assert_eq!(native_prompt_id, owner.native_prompt_id);
        assert_eq!(delivery_id, owner.delivery_id);
        assert_ne!(agent_run_id, successor.agent_run_id);
        assert_eq!(message["usedTokens"], 32);
        for (key, changed) in [
            ("agentRunId", json!("old-run")),
            ("executionEpoch", json!(2)),
            ("hostInstanceId", json!("old-host")),
            ("hostBindingGeneration", json!(1)),
            ("nativeBindingId", json!("old-binding")),
            ("nativeBindingGeneration", json!(3)),
            ("sessionId", json!("old-session")),
            ("usedTokens", json!(-1)),
            ("windowTokens", json!(-1)),
        ] {
            let mut altered = value.clone();
            altered[key] = changed;
            assert!(
                !parse(altered).matches("host", "session", &binding, &owner),
                "reject {key}"
            );
        }
        let mut unknown = value.clone();
        unknown["usedTokens"] = Value::Null;
        assert!(parse(unknown).matches("host", "session", &binding, &owner));
        let mut used_only = value.clone();
        used_only["windowTokens"] = json!(0);
        assert!(parse(used_only.clone()).matches("host", "session", &binding, &owner));
        used_only["windowTokens"] = Value::Null;
        assert!(parse(used_only.clone()).matches("host", "session", &binding, &owner));
        used_only["usedTokens"] = Value::Null;
        assert!(!parse(used_only).matches("host", "session", &binding, &owner));
        let mut overflow = value.clone();
        overflow["usedTokens"] = json!(101);
        assert!(
            parse(overflow).matches("host", "session", &binding, &owner),
            "projection preserves used and removes the inapplicable window"
        );
        let mut content = value;
        content["text"] = json!("PRIVATE_CANARY");
        assert!(serde_json::from_value::<PiManagedContextUsage>(content).is_err());
    }

    #[test]
    fn execution_epoch_fence_rejects_stale_before_runtime_retirement() {
        assert_eq!(
            pi_epoch_disposition(7, 7),
            PiEpochDisposition::ReuseOrRetireSame
        );
        assert_eq!(pi_epoch_disposition(6, 7), PiEpochDisposition::ReplaceOlder);
        assert_eq!(pi_epoch_disposition(8, 7), PiEpochDisposition::RejectStale);
    }

    #[test]
    fn exact_resume_fallback_accepts_only_explicit_unavailable_switch_targets() {
        for message in [
            "session file not found",
            "target does not exist",
            "cannot read session",
            "session is unreadable",
        ] {
            let error = anyhow::Error::new(PiRpcCommandRejected {
                command: "switch_session".to_string(),
                message: message.to_string(),
            });
            assert!(
                !switch_target_is_explicitly_unavailable(&error),
                "diagnostic text is not a restore result"
            );
        }
        for error in [
            anyhow::Error::new(PiRpcCommandRejected {
                command: "switch_session".to_string(),
                message: "internal RPC failure".to_string(),
            }),
            anyhow::Error::new(PiRpcCommandRejected {
                command: "get_available_models".to_string(),
                message: "model catalog not found".to_string(),
            }),
            anyhow::anyhow!("Pi RPC command timed out: switch_session"),
        ] {
            assert!(!switch_target_is_explicitly_unavailable(&error));
        }
    }

    #[test]
    fn activation_failure_taxonomy_is_stable_through_context() {
        for kind in [
            PiActivationFailureKind::ResumeContinuityLost,
            PiActivationFailureKind::ActivationFailed,
            PiActivationFailureKind::HostFailed,
            PiActivationFailureKind::ConfigurationFailed,
        ] {
            let error = activation_failure(kind, "controlled failure").context("outer context");
            assert_eq!(activation_failure_kind(&error), Some(kind));
        }
        assert_eq!(
            activation_failure_kind(&anyhow::anyhow!("unclassified")),
            None
        );
    }

    #[cfg(unix)]
    fn write_pi_host_fixture(root: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let executable = root.join("pi");
        std::fs::write(
            &executable,
            r###"#!/bin/sh
set -eu
fixture_dir=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")" && pwd)
request_log="$fixture_dir/requests.jsonl"
event_log="$fixture_dir/events.jsonl"
shutdown_marker="$fixture_dir/shutdown"
probe_root_log="$fixture_dir/probe-root"
printf '%s\n' "$PWD" > "$probe_root_log"
session_dir="$PWD/sessions"
/bin/mkdir -p "$session_dir"
session_number=1
provider=minimax
model_id=MiniMax-M3
thinking_level=high
session_id="00000000-0000-4000-8000-000000000001"
session_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--session" ]; then
    session_file="$2"
    shift 2
  else
    shift
  fi
done
if [ -z "$session_file" ]; then
  printf '%s\n' 'controlled Pi Host requires --session' >&2
  exit 1
fi
initial_session_file="$session_file"

write_session() {
  printf '{"type":"session","id":"%s","cwd":"%s"}\n' "$session_id" "$PWD" > "$session_file"
}

emit_managed_session_state() {
  host_instance_id=$(/usr/bin/sed -n 's/.*"hostInstanceId":"\([^"]*\)".*/\1/p' "$LOOM_PI_HOST_BINDING_FILE")
  host_binding_generation=$(/usr/bin/sed -n 's/.*"hostBindingGeneration":\([0-9][0-9]*\).*/\1/p' "$LOOM_PI_HOST_BINDING_FILE")
  event=$(printf '{"type":"extension_ui_request","method":"setStatus","statusKey":"loom-managed-session-state","statusText":"{\\"schemaVersion\\":3,\\"extensionVersion\\":\\"loom-pi-host-v13\\",\\"hostInstanceId\\":\\"%s\\",\\"hostBindingGeneration\\":%s,\\"sessionId\\":\\"%s\\",\\"sessionFile\\":\\"%s\\",\\"cwd\\":\\"%s\\"}"}' "$host_instance_id" "$host_binding_generation" "$session_id" "$session_file" "$PWD")
  printf '%s\n' "$event" >> "$event_log"
  printf '%s\n' "$event"
}

write_session
trap 'printf stopped > "$shutdown_marker"; exit 0' TERM INT

while IFS= read -r request; do
  printf '%s\n' "$request" >> "$request_log"
  request_id=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  request_type=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"type":"\([^"]*\)".*/\1/p')
  case "$request_type" in
    get_state)
      emit_managed_session_state
      printf '{"type":"response","id":"%s","success":true,"command":"get_state","data":{"sessionId":"%s","sessionFile":"%s","model":{"provider":"%s","id":"%s"},"thinkingLevel":"%s"}}\n' "$request_id" "$session_id" "$session_file" "$provider" "$model_id" "$thinking_level"
      ;;
    get_available_models)
      if [ -f "$fixture_dir/provider-error" ]; then
        printf '%s\n' '{"type":"extension_error","extensionPath":"fixture.ts","event":"register_provider","error":"invalid provider configuration"}'
      fi
      if [ -f "$fixture_dir/stderr-only" ]; then
        printf '%s\n' 'provider warning text without structured evidence' >&2
      fi
      if [ -f "$fixture_dir/catalog-empty" ]; then
        printf '{"type":"response","id":"%s","success":true,"command":"get_available_models","data":{"models":[]}}\n' "$request_id"
      else
        printf '{"type":"response","id":"%s","success":true,"command":"get_available_models","data":{"models":[{"provider":"minimax","id":"MiniMax-M3","name":"MiniMax M3"},{"provider":"other","id":"MiniMax-M3"},{"provider":"minimax","id":"next"},{"provider":"loom","id":"deepseek-v4.1-flash","name":"DeepSeek","api":"openai-completions","baseUrl":"https://oct.agent-ai.vip/v1","reasoning":true,"thinkingLevelMap":{"max":"max"}}]}}\n' "$request_id"
      fi
      ;;
    new_session)
      session_number=$((session_number + 1))
      session_id=$(printf '00000000-0000-4000-8000-%012d' "$session_number")
      session_file="$session_dir/$session_id.jsonl"
      write_session
      emit_managed_session_state
      printf '{"type":"response","id":"%s","success":true,"command":"new_session","data":{"cancelled":false}}\n' "$request_id"
      ;;
    switch_session)
      provider=minimax
      model_id=MiniMax-M3
      thinking_level=high
      session_id="00000000-0000-4000-8000-000000000001"
      session_file="$initial_session_file"
      emit_managed_session_state
      printf '{"type":"response","id":"%s","success":true,"command":"switch_session","data":{"cancelled":false}}\n' "$request_id"
      ;;
    set_model)
      provider=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"provider":"\([^"]*\)".*/\1/p')
      model_id=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"modelId":"\([^"]*\)".*/\1/p')
      thinking_level=medium
      printf '{"type":"response","id":"%s","success":true,"command":"set_model","data":{}}\n' "$request_id"
      ;;
    set_thinking_level)
      thinking_level=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"level":"\([^"]*\)".*/\1/p')
      case "$model_id:$thinking_level" in
        deepseek-v4.1-flash:max) ;;
        deepseek-v4.1-flash:xhigh) thinking_level=high ;;
        *:max) thinking_level=high ;;
      esac
      printf '{"type":"response","id":"%s","success":true,"command":"set_thinking_level","data":{"level":"%s"}}\n' "$request_id" "$thinking_level"
      ;;
    emit_record)
      /bin/cat "$fixture_dir/record.jsonl"
      printf '{"type":"response","id":"%s","success":true,"command":"emit_record","data":{}}\n' "$request_id"
      ;;
    close_stdout)
      exit 0
      ;;
    reject_command)
      printf '{"type":"response","id":"%s","success":false,"command":"reject_command","error":"fixture rejection"}\n' "$request_id"
      ;;
    prompt)
      event='{"type":"agent_settled"}'
      printf '%s\n' "$event" >> "$event_log"
      printf '%s\n' "$event"
      printf '{"type":"response","id":"%s","success":false,"error":"machine Ready probe sent a model Prompt"}\n' "$request_id"
      ;;
    *)
      printf '{"type":"response","id":"%s","success":false,"error":"unexpected readiness command: %s"}\n' "$request_id" "$request_type"
      ;;
  esac
done
"###,
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();

        executable
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn machine_ready_probe_never_sends_a_prompt_or_waits_for_agent_events() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-machine-ready-fixture-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let executable = write_pi_host_fixture(&root);

        let observation = machine_ready_probe(&executable)
            .await
            .expect("the no-Prompt Machine Ready exchange should succeed");
        let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
        let command_types = requests
            .lines()
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["type"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            command_types,
            ["get_state", "get_available_models", "get_state",]
        );
        assert!(
            !observation
                .capabilities
                .contains(&"conversation.exact_resume".to_string())
        );
        assert!(!requests.contains("\"type\":\"prompt\""));

        let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
        for forbidden in [
            "\"type\":\"agent_start\"",
            "\"type\":\"message_update\"",
            "\"type\":\"message_end\"",
            "\"type\":\"agent_settled\"",
        ] {
            assert!(
                !events.contains(forbidden),
                "Machine Ready must not depend on {forbidden}"
            );
        }
        assert!(observation.raw_model_catalog.is_array());
        assert!(
            observation
                .capabilities
                .contains(&"pi.rpc.get_state".to_string())
        );
        assert!(root.join("shutdown").is_file());
        let probe_root = PathBuf::from(
            std::fs::read_to_string(root.join("probe-root"))
                .unwrap()
                .trim(),
        );
        assert!(
            !probe_root.exists(),
            "the private probe Session/config root must be removed"
        );

        // Compare scopes at the same managed-host boundary: catalog refresh must
        // not repeat the full replacement/resume behavioral checks above.
        let catalog = model_catalog_probe(&executable).await.unwrap();
        assert_eq!(catalog, observation.raw_model_catalog);
        let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
        let catalog_commands = requests
            .lines()
            .skip(command_types.len())
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["type"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect::<Vec<_>>();
        assert_eq!(catalog_commands, ["get_state", "get_available_models"]);
        let catalog_root = PathBuf::from(
            std::fs::read_to_string(root.join("probe-root"))
                .unwrap()
                .trim(),
        );
        assert!(
            !catalog_root.exists(),
            "catalog-only private root must also be cleaned"
        );

        // Native RPC's register_provider event is observable even when the
        // catalog response succeeds. No completeness field is added to the RPC.
        std::fs::write(root.join("provider-error"), "").unwrap();
        assert!(
            model_catalog_probe(&executable)
                .await
                .unwrap_err()
                .to_string()
                .contains("registration failure")
        );
        std::fs::remove_file(root.join("provider-error")).unwrap();
        // Internal ModelRuntime.getError() has no RPC representation. A valid
        // partial-looking list, with only arbitrary stderr, remains an observation.
        std::fs::write(root.join("stderr-only"), "").unwrap();
        assert_eq!(model_catalog_probe(&executable).await.unwrap(), catalog);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn empty_native_model_catalog_is_rejected_without_a_false_ready() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-empty-catalog-fixture-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let executable = write_pi_host_fixture(&root);
        std::fs::write(root.join("catalog-empty"), "").unwrap();

        let catalog_error = model_catalog_probe(&executable)
            .await
            .expect_err("an empty native catalog is not a Ready observation")
            .to_string();
        assert!(
            catalog_error.contains("model_required"),
            "the empty catalog keeps its own error class: {catalog_error}"
        );
        // The diagnostic names the Core-owned isolated probe root, so an empty
        // catalog is attributable without reading inherited user configuration.
        assert!(
            catalog_error.contains("loom-pi-probe-"),
            "the diagnostic names the isolated probe root: {catalog_error}"
        );
        assert!(
            !catalog_error.contains("/.pi/") && !catalog_error.contains("\\.pi\\"),
            "the diagnostic never points at a user Pi configuration: {catalog_error}"
        );

        let ready_error = match machine_ready_probe(&executable).await {
            Ok(_) => panic!("Machine Ready must not accept an empty catalog"),
            Err(error) => error.to_string(),
        };
        assert!(
            ready_error.contains("model_required"),
            "Machine Ready rejects the same observation: {ready_error}"
        );

        // Removing the marker restores the existing non-empty observation.
        std::fs::remove_file(root.join("catalog-empty")).unwrap();
        let catalog = model_catalog_probe(&executable)
            .await
            .expect("a non-empty native catalog remains a valid observation");
        assert!(!catalog.as_array().unwrap().is_empty());

        std::fs::remove_dir_all(root).unwrap();
    }

    // Activation owns restored native state and side-effectful RPC order, which
    // pure model validators and the no-Session catalog probe cannot demonstrate.
    #[cfg(unix)]
    #[tokio::test]
    async fn activation_preserves_same_model_thinking_and_strictly_verifies_overrides() {
        let root =
            std::env::temp_dir().join(format!("loom-pi-activation-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let executable = write_pi_host_fixture(&root);
        let (host, _probe_root) = spawn_probe_host(&executable).await.unwrap();
        let state = host.command("get_state", json!({})).await.unwrap();
        let session_id = state["data"]["sessionId"].as_str().unwrap();
        let session_file = PathBuf::from(state["data"]["sessionFile"].as_str().unwrap());
        let locators = root.join("locators");
        write_session_locator(&locators, session_id, &session_file, &host.cwd, false).unwrap();
        let seed = PiBindingSeed {
            agent_run_id: "run".into(),
            execution_epoch: 1,
            native_binding_id: "binding".into(),
            native_binding_generation: 1,
            expected_native_session_id: Some(session_id.into()),
            bootstrap: "fixture".into(),
            bootstrap_payload_digest: "fixture".into(),
        };
        for (restore, provider, model, requested, observed, switches) in [
            (true, "minimax", "MiniMax-M3", None, "high", 0),
            (true, "minimax", "MiniMax-M3", Some("low"), "low", 0),
            (true, "minimax", "next", None, "medium", 1),
            (true, "other", "MiniMax-M3", None, "medium", 1),
            (true, "minimax", "next", Some("low"), "low", 1),
            (true, "minimax", "MiniMax-M3", Some("max"), "high", 0),
            (false, "minimax", "MiniMax-M3", None, "high", 0),
        ] {
            let frozen: FrozenAgentRuntimeConfig = serde_json::from_value(json!({
                "adapterKind":"pi", "installationId":"fixture", "installationGeneration":1,
                "searchEnvironmentGeneration":0, "executablePath":executable, "authScope":"default",
                "reportedVersion":null, "executableFingerprint":"fixture", "capabilities":[],
                "protocolVersion":"pi-rpc", "model": {"source":"explicit",
                    "modelId":format!("pi://model?provider={provider}&id={model}"),
                    "options":requested.map(|value| json!({"thinking_level":value})).unwrap_or(json!({}))},
                "permissions":{"adapterKind":"pi","schemaVersion":1,"values":{}},
                "nativeSessionCompatibilityKey":null,"bindingCompatibilityDigest":"fixture",
                "hostConfigDigest":"fixture","configDigest":"fixture"
            })).unwrap();
            std::fs::write(root.join("requests.jsonl"), "").unwrap();
            // Deliberately poison only the old cached identity; activation must
            // decide from the restored native Session's state instead.
            *host.model_identity.write().await =
                Some((provider.into(), model.into(), "off".into()));
            let activation_seed = PiBindingSeed {
                expected_native_session_id: restore.then(|| session_id.to_string()),
                ..seed.clone()
            };
            let result = host.activate(&activation_seed, &locators, &frozen).await;
            if requested == Some("max") {
                let error = result.err().expect("clamped override must fail");
                assert_eq!(
                    activation_failure_kind(&error),
                    Some(PiActivationFailureKind::ConfigurationFailed)
                );
                assert!(error.to_string().contains("requested=max, observed=high"));
            } else {
                result.unwrap();
                assert_eq!(
                    host.model_identity.read().await.as_ref().unwrap().2,
                    observed
                );
            }
            let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
            let commands = requests
                .lines()
                .map(|line| {
                    serde_json::from_str::<Value>(line).unwrap()["type"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                })
                .collect::<Vec<_>>();
            assert_eq!(
                &commands[..3],
                [
                    if restore {
                        "switch_session"
                    } else {
                        "new_session"
                    },
                    "get_state",
                    "get_available_models"
                ]
            );
            assert_eq!(
                commands
                    .iter()
                    .filter(|command| *command == "set_model")
                    .count(),
                switches
            );
            assert_eq!(
                commands
                    .iter()
                    .filter(|command| *command == "set_thinking_level")
                    .count(),
                usize::from(requested.is_some())
            );
            assert_eq!(commands.last().unwrap(), "get_state");
            assert_eq!(
                commands
                    .iter()
                    .filter(|command| *command == "new_session")
                    .count(),
                usize::from(!restore)
            );
            assert!(!commands.iter().any(|command| command == "prompt"));

            // Exercise the remote consumer's exact model-RPC seam against the same
            // native fixture, not a cached identity or only a pure predicate.
            host.command("switch_session", json!({"sessionPath":session_file}))
                .await
                .unwrap();
            let restored = host.command("get_state", json!({})).await.unwrap();
            std::fs::write(root.join("requests.jsonl"), "").unwrap();
            host.configure_remote_model(&restored, &frozen)
                .await
                .unwrap();
            let remote_state = host.command("get_state", json!({})).await.unwrap();
            assert_eq!(remote_state["data"]["thinkingLevel"], observed);
            let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
            let commands = requests
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .map(|message| message["type"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>();
            assert_eq!(
                commands
                    .iter()
                    .filter(|command| *command == "set_model")
                    .count(),
                switches
            );
            assert_eq!(
                commands
                    .iter()
                    .filter(|command| *command == "set_thinking_level")
                    .count(),
                usize::from(requested.is_some())
            );
        }
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    // Upgrade acceptance seam: an old database may carry the previous managed
    // `loom` model while the new package catalog contains the current managed
    // model. Activation owns the real RPC sequence needed to prove the member
    // can still reach a model instead of stopping at the catalog boundary.
    #[cfg(unix)]
    #[tokio::test]
    async fn activation_falls_back_to_current_managed_loom_model_after_catalog_rotation() {
        let root =
            std::env::temp_dir().join(format!("loom-pi-catalog-rotation-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let executable = write_pi_host_fixture(&root);
        let (host, _probe_root) = spawn_probe_host(&executable).await.unwrap();
        let state = host.command("get_state", json!({})).await.unwrap();
        let session_id = state["data"]["sessionId"].as_str().unwrap();
        let session_file = PathBuf::from(state["data"]["sessionFile"].as_str().unwrap());
        let locators = root.join("locators");
        write_session_locator(&locators, session_id, &session_file, &host.cwd, false).unwrap();
        let frozen: FrozenAgentRuntimeConfig = serde_json::from_value(json!({
            "adapterKind":"pi", "installationId":"fixture", "installationGeneration":1,
            "searchEnvironmentGeneration":0, "executablePath":executable, "authScope":"default",
            "reportedVersion":null, "executableFingerprint":"fixture", "capabilities":[],
            "protocolVersion":"pi-rpc",
            "model": {"source":"explicit",
                "modelId":"pi://model?provider=loom&id=glm-5.3", "options":{}},
            "permissions":{"adapterKind":"pi","schemaVersion":1,"values":{}},
            "nativeSessionCompatibilityKey":null,"bindingCompatibilityDigest":"fixture",
            "hostConfigDigest":"fixture","configDigest":"fixture"
        }))
        .unwrap();
        let seed = PiBindingSeed {
            agent_run_id: "run".into(),
            execution_epoch: 1,
            native_binding_id: "binding".into(),
            native_binding_generation: 1,
            expected_native_session_id: Some(session_id.into()),
            bootstrap: "fixture".into(),
            bootstrap_payload_digest: "fixture".into(),
        };
        std::fs::write(root.join("requests.jsonl"), "").unwrap();
        host.activate(&seed, &locators, &frozen).await.unwrap();
        assert_eq!(
            host.model_identity.read().await.as_ref().unwrap(),
            &(
                "loom".to_string(),
                "deepseek-v4.1-flash".to_string(),
                "medium".to_string()
            )
        );
        let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
        assert!(requests.contains("\"modelId\":\"deepseek-v4.1-flash\""));
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    // Pi applies `max` only when the selected model's thinkingLevelMap declares it. The
    // managed OCT catalog entry does; an unmapped xhigh is clamped by Pi and must fail
    // instead of silently downgrading, while old off/minimal selections keep working.
    #[cfg(unix)]
    #[tokio::test]
    async fn activation_applies_managed_max_and_rejects_unmapped_xhigh_without_downgrade() {
        let root =
            std::env::temp_dir().join(format!("loom-pi-thinking-map-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let executable = write_pi_host_fixture(&root);
        let (host, _probe_root) = spawn_probe_host(&executable).await.unwrap();
        let state = host.command("get_state", json!({})).await.unwrap();
        let session_id = state["data"]["sessionId"].as_str().unwrap();
        let session_file = PathBuf::from(state["data"]["sessionFile"].as_str().unwrap());
        let locators = root.join("locators");
        write_session_locator(&locators, session_id, &session_file, &host.cwd, false).unwrap();
        let seed = PiBindingSeed {
            agent_run_id: "run".into(),
            execution_epoch: 1,
            native_binding_id: "binding".into(),
            native_binding_generation: 1,
            expected_native_session_id: Some(session_id.into()),
            bootstrap: "fixture".into(),
            bootstrap_payload_digest: "fixture".into(),
        };
        let frozen_for = |requested: Option<&str>| -> FrozenAgentRuntimeConfig {
            serde_json::from_value(json!({
                "adapterKind":"pi", "installationId":"fixture", "installationGeneration":1,
                "searchEnvironmentGeneration":0, "executablePath":executable, "authScope":"default",
                "reportedVersion":null, "executableFingerprint":"fixture", "capabilities":[],
                "protocolVersion":"pi-rpc",
                "model": {"source":"explicit",
                    "modelId":"pi://model?provider=loom&id=deepseek-v4.1-flash",
                    "options":requested.map(|value| json!({"thinking_level":value})).unwrap_or(json!({}))},
                "permissions":{"adapterKind":"pi","schemaVersion":1,"values":{}},
                "nativeSessionCompatibilityKey":null,"bindingCompatibilityDigest":"fixture",
                "hostConfigDigest":"fixture","configDigest":"fixture"
            }))
            .unwrap()
        };
        for (requested, observed) in [
            (Some("max"), "max"),
            (Some("off"), "off"),
            (Some("minimal"), "minimal"),
            (Some("medium"), "medium"),
            (None, "medium"),
        ] {
            let frozen = frozen_for(requested);
            std::fs::write(root.join("requests.jsonl"), "").unwrap();
            *host.model_identity.write().await =
                Some(("loom".into(), "deepseek-v4.1-flash".into(), "off".into()));
            host.activate(&seed, &locators, &frozen).await.unwrap();
            assert_eq!(
                host.model_identity.read().await.as_ref().unwrap(),
                &(
                    "loom".to_string(),
                    "deepseek-v4.1-flash".to_string(),
                    observed.to_string()
                )
            );
            let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
            let commands = requests
                .lines()
                .map(|line| {
                    serde_json::from_str::<Value>(line).unwrap()["type"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                })
                .collect::<Vec<_>>();
            assert_eq!(
                commands
                    .iter()
                    .filter(|command| *command == "set_thinking_level")
                    .count(),
                usize::from(requested.is_some()),
                "{requested:?}"
            );
            if let Some(requested) = requested {
                assert!(
                    requests.contains(&format!("\"level\":\"{requested}\"")),
                    "{requested}"
                );
            }
            assert_eq!(commands.last().unwrap(), "get_state");
        }
        // Pi clamps xhigh to high because the managed map does not declare xhigh; activation
        // must reject the mismatch and report the observed value instead of claiming success.
        let frozen = frozen_for(Some("xhigh"));
        std::fs::write(root.join("requests.jsonl"), "").unwrap();
        let error = host
            .activate(&seed, &locators, &frozen)
            .await
            .err()
            .expect("xhigh override must fail");
        assert_eq!(
            activation_failure_kind(&error),
            Some(PiActivationFailureKind::ConfigurationFailed)
        );
        let message = error.to_string();
        assert!(
            message.contains("requested=xhigh, observed=high"),
            "{message}"
        );
        assert!(
            message.contains("available=off,minimal,low,medium,high,max"),
            "{message}"
        );
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn active_input_receipts_and_late_abort_keep_exact_rpc_correlation() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!(
            "loom-pi-abort-correlation-fixture-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let executable = root.join("pi");
        std::fs::write(
            &executable,
            r###"#!/bin/sh
set -eu
fixture_dir=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")" && pwd)
request_log="$fixture_dir/requests.jsonl"
trap 'exit 0' TERM INT
queued_probe=''
delayed_id=''
while IFS= read -r request; do
  printf '%s\n' "$request" >> "$request_log"
  request_id=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
  request_type=$(printf '%s\n' "$request" | /usr/bin/sed -n 's/.*"type":"\([^"]*\)".*/\1/p')
  case "$request_type" in
    get_state)
      printf '{"type":"response","id":"%s","success":true,"command":"get_state","data":{}}\n' "$request_id"
      ;;
    extension_ui_response)
      ;;
    steer)
      case "$request" in *STOP_PROBE*) queued_probe=STOP_PROBE; delayed_id=$request_id; continue ;; esac
      printf '{"type":"response","id":"%s","success":true,"command":"steer","data":{"disposition":"queued"}}\n' "$request_id"
      ;;
    clear_queue)
      removed=${queued_probe:-unconsumed}
      queued_probe=''
      printf '{"type":"response","id":"%s","success":true,"command":"clear_queue","data":{"steering":["%s"],"followUp":[]}}\n' "$request_id" "$removed"
      if [ -n "$delayed_id" ]; then
        printf '{"type":"response","id":"%s","success":true,"command":"steer","data":{"disposition":"queued"}}\n' "$delayed_id"
        delayed_id=''
      fi
      ;;
    abort)
      printf '%s' "$queued_probe" > "$fixture_dir/queued-at-abort"
      /bin/sleep 0.15
      printf '{"type":"response","id":"%s","success":true,"command":"abort","data":{}}\n' "$request_id"
      ;;
    *)
      printf '{"type":"response","id":"%s","success":false,"command":"%s","error":"unexpected command"}\n' "$request_id" "$request_type"
      ;;
  esac
done
"###,
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let bootstrap = "managed bootstrap".to_string();
        let seed = PiBindingSeed {
            agent_run_id: "run-abort".to_string(),
            execution_epoch: 1,
            native_binding_id: "binding-abort".to_string(),
            native_binding_generation: 1,
            expected_native_session_id: None,
            bootstrap_payload_digest: format!("{:x}", Sha256::digest(bootstrap.as_bytes())),
            bootstrap,
        };
        let (incoming, _receiver) = mpsc::unbounded_channel();
        let host = PiHost::spawn(PiHostLaunch {
            environment: None,
            executable: &executable,
            cwd: &root,
            private_runtime_dir: &root.join("private"),
            session_dir: None,
            initial_session_file: None,
            initial_binding: &seed,
            agent_id: "pi-abort-test",
            incoming,
            builtin_tools: None,
            mcp: None,
            file_grant: None,
            pi_purge: None,
            pi_hook: None,
            require_builtin_tools: false,
            subagents: SubagentGate::new(),
            attachment_output_root: None,
        })
        .await
        .unwrap();
        let mut runtime = PiRuntime::from_host(
            PiRuntimeOwner {
                agent_run_id: "run-abort".to_string(),
                execution_epoch: 1,
                native_prompt_id: "prompt-abort".to_string(),
                delivery_id: "delivery-abort".to_string(),
            },
            "camp-abort".to_string(),
            host.clone(),
            ActivatedPiSession {
                session_id: "session-abort".to_string(),
                session_file: root.join("session.jsonl"),
                model_fingerprint: "model-abort".to_string(),
                model_supports_images: false,
            },
            None,
        );

        host.bind(runtime.owner.clone()).await.unwrap();
        // Extend this pipe owner: exact dialog bytes and the Host/Run fence cannot be
        // proven by the response constructor alone. get_state drains the fake stdin log.
        let request = json!({"type":"extension_ui_request", "id":"question-1",
            "method":"select", "title":"Pick one", "options":["A","B"]});
        runtime.request_ui(&request).await.unwrap();
        assert_eq!(runtime.pending_ui().await.len(), 1);
        let mut answer: super::super::ExtensionUiAnswer = serde_json::from_value(json!({
            "threadId":"camp-abort", "agentRunId":"run-abort", "executionEpoch":1,
            "hostInstanceId":host.host_instance_id(), "requestId":"question-1", "value":"B"
        }))
        .unwrap();
        answer.execution_epoch = 2;
        assert!(runtime.answer_ui(&answer).await.is_err());
        answer.execution_epoch = 1;
        answer.thread_id = "other-thread".into();
        assert!(runtime.answer_ui(&answer).await.is_err());
        answer.thread_id = "camp-abort".into();
        answer.host_instance_id = "other-host".into();
        assert!(runtime.answer_ui(&answer).await.is_err());
        answer.host_instance_id = host.host_instance_id().into();
        let original_owner = runtime.owner.clone();
        *host.owner.write().await = Some(PiRuntimeOwner {
            agent_run_id: "other-run".into(),
            ..original_owner.clone()
        });
        assert!(runtime.answer_ui(&answer).await.is_err());
        *host.owner.write().await = Some(original_owner);
        runtime.answer_ui(&answer).await.unwrap();
        assert!(runtime.answer_ui(&answer).await.is_err());
        assert!(runtime.pending_ui().await.is_empty());
        host.command("get_state", json!({})).await.unwrap();
        let logged: Vec<Value> = std::fs::read_to_string(root.join("requests.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(
            logged
                .iter()
                .filter(|row| row["type"] == "extension_ui_response")
                .collect::<Vec<_>>(),
            vec![&json!({"type":"extension_ui_response", "id":"question-1", "value":"B"})]
        );
        let mut timed = request.clone();
        timed["timeout"] = json!(0);
        runtime.request_ui(&timed).await.unwrap();
        assert!(runtime.answer_ui(&answer).await.is_err());
        assert!(runtime.pending_ui().await.is_empty());
        runtime.request_ui(&request).await.unwrap();
        answer.value = None;
        answer.cancelled = Some(true);
        runtime.answer_ui(&answer).await.unwrap();
        host.command("get_state", json!({})).await.unwrap();
        let logged = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
        assert!(logged.lines().any(|line| serde_json::from_str::<Value>(line).unwrap()
            == json!({"type":"extension_ui_response", "id":"question-1", "cancelled":true})));
        assert!(runtime.pending_ui().await.is_empty());
        assert!(
            runtime
                .steer("idle", &[])
                .await
                .unwrap_err()
                .is::<loom_core::steer::ActiveInputNotAccepted>()
        );
        host.streaming.store(true, Ordering::Release);
        let images = [PiPromptImage {
            r#type: "image".to_string(),
            mime_type: "image/png".to_string(),
            data: BASE64_STANDARD.encode(b"exact authorized image bytes"),
        }];
        assert!(
            runtime
                .steer("STEER", &images)
                .await
                .unwrap_err()
                .to_string()
                .contains("image input support")
        );
        Arc::get_mut(&mut runtime).unwrap().model_supports_images = true;
        let mut malformed = images[0].clone();
        malformed.data = "not base64!".to_string();
        assert!(runtime.steer("STEER", &[malformed]).await.is_err());
        assert_eq!(
            runtime.steer("STEER", &images).await.unwrap(),
            "prompt-abort"
        );
        assert_eq!(
            runtime.steer("unconsumed", &[]).await.unwrap(),
            "prompt-abort"
        );
        // Hold the native write after admission, then cancel before releasing
        // it. The fake withholds the steer ACK until clear_queue: stop cannot
        // depend on either that ACK or the steer task winning the schedule.
        host.streaming.store(true, Ordering::Release);
        let locked_stdin = host.stdin.lock().await;
        let steering = runtime.steer("STOP_PROBE", &[]);
        tokio::pin!(steering);
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(steering.as_mut(), cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        let cancelling = runtime.cancel();
        tokio::pin!(cancelling);
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(cancelling.as_mut(), cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        assert!(!host.streaming.load(Ordering::Acquire));
        assert!(
            !std::fs::read_to_string(root.join("requests.jsonl"))
                .unwrap()
                .contains("STOP_PROBE")
        );
        drop(locked_stdin);
        let (steered, cancelled) = timeout(Duration::from_secs(2), async {
            tokio::join!(steering, cancelling)
        })
        .await
        .expect("cancel must not wait for the delayed steer ACK");
        // Even a late queue ACK means received, not consumed; cancel still
        // removes it before abort and never starts a successor.
        assert_eq!(steered.unwrap(), "prompt-abort");
        cancelled.unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("queued-at-abort")).unwrap(),
            "",
            "abort must see an empty native queue"
        );
        // Native agent_start can race with cancellation too. It must not reopen
        // this Runtime's input admission, even if streaming becomes true again.
        host.streaming.store(true, Ordering::Release);
        assert!(
            runtime
                .steer("AFTER_STOP", &[])
                .await
                .unwrap_err()
                .is::<loom_core::steer::ActiveInputNotAccepted>()
        );
        assert!(host.retire_after_steer.load(Ordering::Acquire));
        assert!(
            timeout(Duration::from_millis(20), runtime.cancel())
                .await
                .is_err(),
            "the outer cancellation deadline should be allowed to stop waiting"
        );
        tokio::time::sleep(Duration::from_millis(220)).await;
        assert!(
            host.is_alive(),
            "a late abort response must not poison the Host"
        );
        host.command("get_state", json!({})).await.unwrap();
        assert!(host.pending.lock().await.is_empty());

        let requests = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
        let first_steer = requests
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|request| request["type"] == "steer")
            .unwrap();
        assert_eq!(
            first_steer["images"],
            serde_json::to_value(&images).unwrap()
        );
        let commands = requests
            .lines()
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["type"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            commands,
            [
                "get_state",
                "extension_ui_response",
                "get_state",
                "extension_ui_response",
                "get_state",
                "steer",
                "steer",
                "steer",
                "clear_queue",
                "abort",
                "clear_queue",
                "abort",
                "get_state"
            ]
        );
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the pipe/Host boundary: the parser alone cannot prove that a large
    // valid frame keeps the Host alive or that a terminal cause reaches its owner.
    #[cfg(unix)]
    #[tokio::test]
    async fn inbound_image_frames_preserve_host_health_and_typed_loss() {
        for exit_case in ["oversize", "protocol", "eof"] {
            let root = std::env::temp_dir().join(format!("loom-pi-frame-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let executable = write_pi_host_fixture(&root);
            let seed = PiBindingSeed {
                agent_run_id: "run-frame".into(),
                execution_epoch: 7,
                native_binding_id: "binding-frame".into(),
                native_binding_generation: 1,
                expected_native_session_id: None,
                bootstrap: String::new(),
                bootstrap_payload_digest: format!("{:x}", Sha256::digest(b"")),
            };
            let (incoming, mut receiver) = mpsc::unbounded_channel();
            let host = PiHost::spawn(PiHostLaunch {
                environment: None,
                executable: &executable,
                cwd: &root,
                private_runtime_dir: &root.join("private"),
                session_dir: None,
                initial_session_file: Some(&root.join("session.jsonl")),
                initial_binding: &seed,
                agent_id: "pi-frame-test",
                incoming,
                builtin_tools: None,
                mcp: None,
                file_grant: None,
                pi_purge: None,
                pi_hook: None,
                require_builtin_tools: false,
                subagents: SubagentGate::new(),
                attachment_output_root: None,
            })
            .await
            .unwrap();
            host.bind(PiRuntimeOwner {
                agent_run_id: "run-frame".into(),
                execution_epoch: 7,
                native_prompt_id: "prompt-frame".into(),
                delivery_id: "delivery-frame".into(),
            })
            .await
            .unwrap();

            if exit_case == "oversize" {
                let rejected = host.command("reject_command", json!({})).await.unwrap_err();
                assert!(rejected.downcast_ref::<PiRpcCommandRejected>().is_some());
                assert!(rejected.downcast_ref::<PiTransportFailure>().is_none());
                assert!(host.is_alive());
                // Pi 1.1 read repeats base64 in content and structuredContent.
                let data = "A".repeat(2_481_132);
                let frame = json!({"type":"tool_execution_end", "toolName":"read", "isError":false,
                    "result":{"content":[{"type":"image","data":data}],
                    "structuredContent":{"type":"image","data":data}}});
                let mut encoded = serde_json::to_vec(&frame).unwrap();
                encoded.push(b'\n');
                assert!(encoded.len() > 4 * 1024 * 1024);
                std::fs::write(root.join("record.jsonl"), &encoded).unwrap();
                host.command("emit_record", json!({})).await.unwrap();
                let event = timeout(Duration::from_secs(5), receiver.recv())
                    .await
                    .unwrap()
                    .unwrap();
                let PiIncoming::Message { message, .. } = event else {
                    panic!("expected the complete image result");
                };
                assert_eq!(message, frame);
                assert!(host.is_alive());
                // Outbound retains its independent 4 MiB budget.
                assert!(
                    host.send(json!({"message":"x".repeat(PI_MAX_OUTBOUND_RECORD_BYTES)}))
                        .await
                        .is_err()
                );
                assert!(host.is_alive());
                let file = File::create(root.join("record.jsonl")).unwrap();
                file.set_len((PI_MAX_INBOUND_RECORD_BYTES + 1) as u64)
                    .unwrap();
            } else if exit_case == "protocol" {
                std::fs::write(
                    root.join("record.jsonl"),
                    b"private-payload-marker\ninvalid\ninvalid\n",
                )
                .unwrap();
            }
            let error = host
                .command(
                    if exit_case == "eof" {
                        "close_stdout"
                    } else {
                        "emit_record"
                    },
                    json!({}),
                )
                .await
                .unwrap_err();
            if exit_case != "eof" {
                assert!(error.downcast_ref::<PiTransportFailure>().is_some());
            }
            let failure = timeout(Duration::from_secs(5), async {
                loop {
                    match receiver.recv().await.unwrap() {
                        PiIncoming::Exited {
                            host_instance_id,
                            agent_run_id,
                            execution_epoch,
                            failure,
                        } => {
                            assert_eq!(host_instance_id, host.host_instance_id());
                            assert_eq!(agent_run_id, "run-frame");
                            assert_eq!(execution_epoch, 7);
                            break failure;
                        }
                        PiIncoming::Diagnostic { message, .. } => {
                            assert!(!message.contains("private-payload-marker"))
                        }
                        _ => {}
                    }
                }
            })
            .await
            .unwrap();
            match exit_case {
                "oversize" => assert!(matches!(
                    failure,
                    Some(PiTransportFailure::FrameTooLarge {
                        limit_bytes: PI_MAX_INBOUND_RECORD_BYTES,
                        ..
                    })
                )),
                "protocol" => assert_eq!(failure, Some(PiTransportFailure::ProtocolViolation)),
                _ => assert_eq!(failure, None),
            }
            assert!(!host.is_alive());
            host.shutdown_and_reap().await;
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn host_launch_adds_probe_session_arguments_only_when_explicitly_requested() {
        let session_dir = std::env::temp_dir().join("loom-pi-probe-session-argument");
        let session_file = session_dir.join("machine-ready-session.jsonl");
        let mut production = Command::new("pi");
        append_session_directory_argument(&mut production, None);
        append_initial_session_argument(&mut production, None);
        assert!(production.as_std().get_args().next().is_none());

        let mut probe = Command::new("pi");
        append_session_directory_argument(&mut probe, Some(&session_dir));
        append_initial_session_argument(&mut probe, Some(&session_file));
        assert_eq!(
            probe
                .as_std()
                .get_args()
                .map(|argument| argument.to_os_string())
                .collect::<Vec<_>>(),
            vec![
                "--session-dir".into(),
                session_dir.into_os_string(),
                "--session".into(),
                session_file.into_os_string(),
            ]
        );
    }

    #[test]
    fn production_host_launch_preserves_pi_native_resources() {
        let extension = Path::new("/private/loom-pi-host-v13.ts");
        let mut production = Command::new("pi");
        append_host_arguments(&mut production, extension, None, None, None);
        let production_args = production
            .as_std()
            .get_args()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            production_args,
            [
                "--mode",
                "rpc",
                "--no-themes",
                "--approve",
                "--no-extensions",
                "--no-mcp",
                "--extension",
                "/private/loom-pi-host-v13.ts",
                "--extension",
                "/private/ask-user-question.mjs",
            ]
        );
        for forbidden in [
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-builtin-tools",
            "--no-approve",
        ] {
            assert!(!production_args.iter().any(|argument| argument == forbidden));
        }
    }

    #[test]
    fn guarded_host_launch_adds_only_the_granted_tools_and_the_managed_guard() {
        let extension = Path::new("/private/loom-pi-host-v13.ts");
        let guard = Path::new("/private/loom-pi-file-guard.ts");
        // One table over the exact frozen tool sets Core can emit; the joined spelling is what the
        // Host receives, so it is asserted verbatim. The workflow set adds exactly the two managed
        // business tools and still carries the three native file tools.
        for tools in [
            "read",
            "read,write,edit",
            "read,write,edit,loom_loom,loom_share_page",
        ] {
            let mut production = Command::new("pi");
            append_host_arguments(&mut production, extension, Some((guard, tools)), None, None);
            let production_args = production
                .as_std()
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            assert_eq!(
                production_args,
                [
                    "--mode",
                    "rpc",
                    "--no-themes",
                    "--approve",
                    "--no-extensions",
                    "--no-mcp",
                    "--tools",
                    &format!("{tools},ask_user_question"),
                    "--extension",
                    "/private/loom-pi-file-guard.ts",
                    "--extension",
                    "/private/loom-pi-host-v13.ts",
                    "--extension",
                    "/private/ask-user-question.mjs",
                ]
            );
            // Exactly one `--tools` flag, and no isolation switch is dropped by the guard slice.
            assert_eq!(
                production_args
                    .iter()
                    .filter(|argument| *argument == "--tools")
                    .count(),
                1
            );
            for forbidden in [
                "--no-skills",
                "--no-context-files",
                "--no-prompt-templates",
                "--no-builtin-tools",
                "--no-approve",
                "--no-builtin-read",
            ] {
                assert!(!production_args.iter().any(|argument| argument == forbidden));
            }
        }
    }

    #[test]
    fn pi_hook_extension_is_appended_only_when_staged_and_requires_file_grant() {
        let extension = Path::new("/private/loom-pi-host-v13.ts");
        let guard = Path::new("/private/loom-pi-file-guard.ts");
        let hook_ext = Path::new("/private/pi-hook/managed-pi-hook.ts");
        let mut command = Command::new("pi");
        append_host_arguments(
            &mut command,
            extension,
            Some((guard, "read,write,edit")),
            None,
            Some(hook_ext),
        );
        let args = command
            .as_std()
            .get_args()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            args.last_chunk::<2>().unwrap().as_slice(),
            ["--extension", "/private/pi-hook/managed-pi-hook.ts"]
        );

        let root =
            std::env::temp_dir().join(format!("loom-pi-hook-stage-test-{}", uuid::Uuid::new_v4()));
        let workspace = root.join("workspace");
        let config_root = root.join("host-config");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&config_root).unwrap();
        let hook_launch = crate::local_hook::PiHookLaunch {
            schema_version: 1,
            agent_run_id: "run-pi-hook-1".into(),
            execution_epoch: 2,
            snapshot_digest: "a".repeat(64),
            hook_id: "hook-pi-1".into(),
            workspace_root: workspace.to_string_lossy().into_owned(),
            rules: vec![crate::local_hook::PiRule {
                event: "PreToolUse".into(),
                action: "deny_tool".into(),
                tool_name: Some("bash".into()),
                path_prefix: None,
            }],
        };
        let seed = PiBindingSeed {
            agent_run_id: "run-pi-hook-1".into(),
            execution_epoch: 2,
            native_binding_id: "binding-1".into(),
            native_binding_generation: 1,
            expected_native_session_id: None,
            bootstrap: "bootstrap".into(),
            bootstrap_payload_digest: "b".repeat(64),
        };
        let (incoming, _receiver) = mpsc::unbounded_channel();
        let launch = PiHostLaunch {
            environment: None,
            executable: Path::new("pi"),
            cwd: &workspace,
            private_runtime_dir: &root,
            session_dir: None,
            initial_session_file: None,
            initial_binding: &seed,
            agent_id: "agent-1",
            incoming,
            builtin_tools: None,
            mcp: None,
            file_grant: None,
            pi_purge: None,
            pi_hook: Some(&hook_launch),
            require_builtin_tools: false,
            attachment_output_root: None,
            subagents: SubagentGate::new(),
        };
        assert!(stage_pi_hook(&launch, &config_root, false).is_err());
        let prepared = stage_pi_hook(&launch, &config_root, true).unwrap().unwrap();
        assert!(prepared.extension_path.is_file());
        let snapshot_bytes = std::fs::read(&prepared.snapshot_path).unwrap();
        assert_eq!(
            prepared.snapshot_sha256,
            format!("{:x}", Sha256::digest(&snapshot_bytes))
        );
        let staged = StagedPiHook {
            agent_run_id: hook_launch.agent_run_id.clone(),
            execution_epoch: hook_launch.execution_epoch,
            snapshot_digest: hook_launch.snapshot_digest.clone(),
            receipts_path: prepared.receipts_path.clone(),
        };
        assert!(
            read_pi_hook_receipts(&staged, "session-1")
                .unwrap()
                .is_empty()
        );
        let ready_line = json!({
            "kind": "ready",
            "sessionId": "session-1",
            "agentRunId": "run-pi-hook-1",
            "executionEpoch": 2,
            "snapshotDigest": "a".repeat(64),
        });
        let receipt_line = json!({
            "schemaVersion": 1,
            "agentRunId": "run-pi-hook-1",
            "executionEpoch": 2,
            "snapshotDigest": "a".repeat(64),
            "hookId": "hook-pi-1",
            "sessionId": "session-1",
            "seq": 1,
            "turn": 0,
            "handlerId": "pi-1",
            "point": "PreToolUse",
            "kind": "invoked",
            "toolName": "bash",
        });
        std::fs::write(
            &staged.receipts_path,
            format!("{ready_line}\n{receipt_line}\n"),
        )
        .unwrap();
        let drained = read_pi_hook_receipts(&staged, "session-1").unwrap();
        assert_eq!(drained, vec![receipt_line]);
        assert!(read_pi_hook_receipts(&staged, "session-other").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn guarded_host_reuse_key_carries_the_claim_fence_it_was_issued_under() {
        let workspace =
            std::env::temp_dir().join(format!("loom-pi-host-claim-key-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&workspace).unwrap();
        let now = now_epoch_ms();
        let build = |claim: Option<&LiveClaim>| {
            PiFileGrant::for_run(
                PiFileAccessMode::WorkspaceWorkflow,
                "run-1",
                "bot-1",
                3,
                &workspace,
                &workspace.join("guard.jsonl"),
                now,
                claim,
                claim.is_some(),
            )
            .unwrap()
            .unwrap()
        };
        // An unbound Run keys exactly once, so its warm Host is still reused.
        let unbound = build(None);
        assert_eq!(
            guarded_compatibility_digest("base", PiFileAccessMode::WorkspaceWorkflow, &unbound),
            "base#file-access=workspace_workflow;run=run-1;epoch=3;claim=none"
        );
        // Two fences of the same Run hold different grants and must never share one warm Host.
        let first = build(Some(&LiveClaim {
            claim_id: "claim-1".to_string(),
            agent_run_id: "run-1".to_string(),
            fence_generation: 1,
            lease_expires_at: chrono::DateTime::from_timestamp_millis(now + 90_000)
                .unwrap()
                .to_rfc3339(),
        }));
        let second = build(Some(&LiveClaim {
            claim_id: "claim-2".to_string(),
            agent_run_id: "run-1".to_string(),
            fence_generation: 2,
            lease_expires_at: chrono::DateTime::from_timestamp_millis(now + 90_000)
                .unwrap()
                .to_rfc3339(),
        }));
        let first_key =
            guarded_compatibility_digest("base", PiFileAccessMode::WorkspaceWorkflow, &first);
        let second_key =
            guarded_compatibility_digest("base", PiFileAccessMode::WorkspaceWorkflow, &second);
        assert_eq!(
            first_key,
            "base#file-access=workspace_workflow;run=run-1;epoch=3;claim=claim-1:1"
        );
        assert_ne!(
            first_key, second_key,
            "assertion two claim fences of one Run never share a warm Host"
        );
        std::fs::remove_dir_all(&workspace).ok();
    }

    #[cfg(windows)]
    #[test]
    fn host_cwd_uses_safe_dos_spelling_and_rejects_extended_only_paths() {
        let long_path = format!(r"\\?\C:\{}\project", "segment\\".repeat(40));
        let cases = [
            (r"C:\work\project", Some(r"C:\work\project")),
            (r"\\?\C:\work\project", Some(r"C:\work\project")),
            (r"\\?\C:\用户\项目 空格", Some(r"C:\用户\项目 空格")),
            (r"\\?\C:\work\trailing.", None),
            (r"\\?\C:\work\trailing ", None),
            (r"\\?\C:\work\NUL", None),
            (r"\\?\UNC\server\share\project", None),
            (r"\\?\Volume{fixture}\project", None),
            (long_path.as_str(), None),
        ];
        for (cwd, expected) in cases {
            let mut command = Command::new(std::env::current_exe().unwrap());
            let result = configure_host_working_directory(&mut command, Path::new(cwd));
            match expected {
                Some(expected) => {
                    result.unwrap();
                    assert_eq!(
                        command.as_std().get_current_dir(),
                        Some(Path::new(expected))
                    );
                }
                None => {
                    let error = result.expect_err(cwd);
                    assert!(error.to_string().contains("Pi working directory"));
                    assert!(command.as_std().get_current_dir().is_none());
                }
            }
        }
    }

    // This explicit smoke owns native EXE + ManagedProcess + Pi's default
    // Session-directory creation. The deterministic command test above cannot
    // prove how an upstream binary interprets the captured Windows cwd.
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires native Pi via LOOM_PI_STARTUP_SMOKE_EXE and an isolated LOOM_PI_STARTUP_SMOKE_ROOT/PI_CODING_AGENT_DIR"]
    async fn native_pi_host_starts_with_canonical_workspace() -> Result<()> {
        let executable = PathBuf::from(std::env::var("LOOM_PI_STARTUP_SMOKE_EXE")?);
        let root = PathBuf::from(std::env::var("LOOM_PI_STARTUP_SMOKE_ROOT")?);
        let agent_dir = PathBuf::from(std::env::var("PI_CODING_AGENT_DIR")?);
        anyhow::ensure!(root.is_absolute() && agent_dir == root.join("agent"));
        anyhow::ensure!(executable.extension().is_some_and(|ext| ext == "exe"));
        std::fs::create_dir_all(&agent_dir)?;
        for workspace_name in ["quick-chat", "中文项目 空格"] {
            let workspace = root.join(workspace_name);
            std::fs::create_dir_all(&workspace)?;
            let canonical = workspace.canonicalize()?;
            let bootstrap = "Pi cwd no-Prompt smoke".to_string();
            let seed = PiBindingSeed {
                agent_run_id: uuid::Uuid::new_v4().to_string(),
                execution_epoch: 1,
                native_binding_id: uuid::Uuid::new_v4().to_string(),
                native_binding_generation: 1,
                expected_native_session_id: None,
                bootstrap_payload_digest: format!("{:x}", Sha256::digest(bootstrap.as_bytes())),
                bootstrap,
            };
            let (incoming, _receiver) = mpsc::unbounded_channel();
            let host = PiHost::spawn(PiHostLaunch {
                environment: None,
                executable: &executable,
                cwd: &canonical,
                private_runtime_dir: &private_runtime_directory(&root),
                session_dir: None,
                initial_session_file: None,
                initial_binding: &seed,
                agent_id: "pi-cwd-test",
                incoming,
                builtin_tools: None,
                mcp: None,
                file_grant: None,
                pi_purge: None,
                pi_hook: None,
                require_builtin_tools: false,
                subagents: SubagentGate::new(),
                attachment_output_root: None,
            })
            .await?;
            let state = host.command("get_state", json!({})).await;
            let reaped = host.shutdown_and_reap_with_status().await;
            let state = state?;
            anyhow::ensure!(reaped, "Pi Host was not reaped");
            assert_eq!(host.cwd, canonical);
            let session_file = PathBuf::from(state["data"]["sessionFile"].as_str().unwrap());
            assert!(session_file.starts_with(agent_dir.join("sessions")));
            assert!(!session_file.to_string_lossy().contains('?'));
        }
        Ok(())
    }

    #[test]
    fn prompt_images_keep_authorized_order_mime_and_exact_bytes() {
        let root =
            std::env::temp_dir().join(format!("loom-pi-prompt-images-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let png = root.join("one.bin");
        let text = root.join("notes.txt");
        let gif = root.join("two.bin");
        let png_bytes = b"\x89PNG\r\n\x1a\nfixture";
        let gif_bytes = b"GIF89afixture";
        std::fs::write(&png, png_bytes).unwrap();
        std::fs::write(&text, b"ordinary file").unwrap();
        std::fs::write(&gif, gif_bytes).unwrap();
        let images = prepare_prompt_images(&[
            (png, Some(format!("sha256:{}", sha256_bytes(png_bytes)))),
            (
                text,
                Some(format!("sha256:{}", sha256_bytes(b"ordinary file"))),
            ),
            (root.join("missing.png"), None),
            (gif, None),
        ])
        .unwrap();
        assert_eq!(images.len(), 2);
        assert_eq!(images[0].wire.mime_type, "image/png");
        assert_eq!(images[1].wire.mime_type, "image/gif");
        assert_eq!(
            BASE64_STANDARD.decode(&images[0].wire.data).unwrap(),
            png_bytes
        );
        assert_eq!(
            BASE64_STANDARD.decode(&images[1].wire.data).unwrap(),
            gif_bytes
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn session_header_scan_and_missing_exact_target_are_classified_without_text_guessing() {
        let root =
            std::env::temp_dir().join(format!("loom-pi-session-scan-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let id = "00000000-0000-4000-8000-000000000077";
        let session = root.join("session.jsonl");
        std::fs::write(
            &session,
            format!(
                "not-json\n{{\"type\":\"future_record\"}}\n{}\n",
                serde_json::to_string(&json!({"type":"session", "id":id, "cwd":root})).unwrap()
            ),
        )
        .unwrap();
        validate_native_session_file(&session, id, &root, true).unwrap();
        let locator_root = root.join("locator");
        std::fs::create_dir_all(&locator_root).unwrap();
        write_private_json(
            &locator_root.join("locator.json"),
            &PiSessionLocator {
                schema_version: 2,
                session_id: id.into(),
                session_file: session.to_string_lossy().into_owned(),
            },
        )
        .unwrap();
        assert_eq!(
            read_session_locator(&locator_root, id, &root)
                .unwrap()
                .session_id,
            id
        );
        let other_id = "00000000-0000-4000-8000-000000000088";
        let wrong_legacy = read_session_locator(&locator_root, other_id, &root).unwrap_err();
        assert!(
            !switch_target_is_explicitly_unavailable(&wrong_legacy),
            "another Conversation's legacy locator does not prove this target is missing"
        );
        assert!(locator_path(&locator_root, "../locator").is_err());
        write_session_locator(&locator_root, id, &session, &root, true).unwrap();
        std::fs::write(
            locator_root.join("locator.json"),
            "unreadable legacy locator",
        )
        .unwrap();
        assert_eq!(
            read_session_locator(&locator_root, id, &root)
                .unwrap()
                .session_id,
            id,
            "the scoped locator takes precedence over legacy data"
        );
        std::fs::remove_file(&session).unwrap();
        assert!(switch_target_is_explicitly_unavailable(
            &read_session_locator(&locator_root, id, &root).unwrap_err()
        ));
        let absent_parent = root.join("removed-directory").join("session.jsonl");
        write_private_json(
            &locator_path(&locator_root, id).unwrap(),
            &PiSessionLocator {
                schema_version: 2,
                session_id: id.into(),
                session_file: absent_parent.to_string_lossy().into_owned(),
            },
        )
        .unwrap();
        assert!(switch_target_is_explicitly_unavailable(
            &read_session_locator(&locator_root, id, &root).unwrap_err()
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    fn pi_agent_environment(agent_dir: &Path) -> crate::member_environment::LaunchEnvironment {
        crate::member_environment::LaunchEnvironment {
            values: Some(std::collections::BTreeMap::from([(
                "PI_CODING_AGENT_DIR".to_string(),
                agent_dir.to_string_lossy().into_owned(),
            )])),
            overlay: None,
        }
    }

    #[tokio::test]
    async fn a_missing_session_parent_is_created_privately_before_a_new_session_validates() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-missing-session-parent-{}",
            uuid::Uuid::new_v4()
        ));
        let agent_dir = root.join("agent");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let sessions = agent_dir.join("sessions");
        let parent = sessions.join("workspace-key").join("nested");
        let session = parent.join("session.jsonl");
        crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &session,
                    "00000000-0000-4000-8000-000000000001",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap();
        assert!(parent.is_dir());
        assert!(!session.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for created in [&sessions, &parent] {
                assert_eq!(
                    std::fs::metadata(created).unwrap().permissions().mode() & 0o777,
                    0o700,
                    "{}",
                    created.display()
                );
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a6_f06_3() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-missing-session-parent-{}",
            uuid::Uuid::new_v4()
        ));
        let agent_dir = root.join("agent");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let sessions = agent_dir.join("sessions");
        let parent = sessions.join("工作区").join("nested");
        let session = parent.join("session.jsonl");
        crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &session,
                    "00000000-0000-4000-8000-000000000001",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap();
        assert!(parent.is_dir());
        assert!(!session.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for created in [&sessions, &parent] {
                assert_eq!(
                    std::fs::metadata(created).unwrap().permissions().mode() & 0o777,
                    0o700,
                    "{}",
                    created.display()
                );
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a6_f06_0() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-missing-session-parent-{}",
            uuid::Uuid::new_v4()
        ));
        let agent_dir = root.join("agent");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let sessions = agent_dir.join("sessions");
        let parent = sessions.join("w").join("nested");
        let session = parent.join("session.jsonl");
        crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &session,
                    "00000000-0000-4000-8000-000000000001",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap();
        assert!(parent.is_dir());
        assert!(!session.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for created in [&sessions, &parent] {
                assert_eq!(
                    std::fs::metadata(created).unwrap().permissions().mode() & 0o777,
                    0o700,
                    "{}",
                    created.display()
                );
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a6_f06_2() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-missing-session-parent-{}",
            uuid::Uuid::new_v4()
        ));
        let agent_dir = root.join("agent");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let sessions = agent_dir.join("sessions");
        let parent = sessions.join("workspace.42").join("nested");
        let session = parent.join("session.jsonl");
        crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &session,
                    "00000000-0000-4000-8000-000000000001",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap();
        assert!(parent.is_dir());
        assert!(!session.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for created in [&sessions, &parent] {
                assert_eq!(
                    std::fs::metadata(created).unwrap().permissions().mode() & 0o777,
                    0o700,
                    "{}",
                    created.display()
                );
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a6_f06_1() {
        let root = std::env::temp_dir().join(format!(
            "loom-pi-missing-session-parent-{}",
            uuid::Uuid::new_v4()
        ));
        let agent_dir = root.join("agent");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let sessions = agent_dir.join("sessions");
        let parent = sessions.join("work-A").join("nested");
        let session = parent.join("session.jsonl");
        crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &session,
                    "00000000-0000-4000-8000-000000000001",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap();
        assert!(parent.is_dir());
        assert!(!session.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for created in [&sessions, &parent] {
                assert_eq!(
                    std::fs::metadata(created).unwrap().permissions().mode() & 0o777,
                    0o700,
                    "{}",
                    created.display()
                );
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_symlinked_session_parent_is_refused_instead_of_created() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!(
            "loom-pi-symlinked-session-parent-{}",
            uuid::Uuid::new_v4()
        ));
        let agent_dir = root.join("agent");
        let sessions = agent_dir.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let target = root.join("target");
        std::fs::create_dir_all(&target).unwrap();
        let linked = sessions.join("linked-workspace");
        symlink(&target, &linked).unwrap();
        let error = crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &linked.join("session.jsonl"),
                    "00000000-0000-4000-8000-000000000002",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap_err();
        assert!(
            error.to_string().contains("not a regular directory"),
            "{error}"
        );
        assert!(!target.join("session.jsonl").exists());
        // A symlinked intermediate directory cannot hide a missing leaf parent either.
        let alias = sessions.join("alias");
        symlink(&target, &alias).unwrap();
        let error = crate::runtime_discovery::with_launch_environment(
            Some(pi_agent_environment(&agent_dir)),
            async {
                validate_native_session_file(
                    &alias.join("nested").join("session.jsonl"),
                    "00000000-0000-4000-8000-000000000003",
                    &root,
                    false,
                )
            },
        )
        .await
        .unwrap_err();
        assert!(
            error.to_string().contains("not a regular directory"),
            "{error}"
        );
        assert!(!target.join("nested").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn managed_session_path_comparison_accepts_a_future_regular_file() {
        let root =
            std::env::temp_dir().join(format!("loom-pi-future-session-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let future = root.join("session.jsonl");

        assert_eq!(
            canonical_or_future_session_path(&future).unwrap(),
            root.canonicalize().unwrap().join("session.jsonl")
        );

        std::fs::write(&future, b"session").unwrap();
        assert_eq!(
            canonical_or_future_session_path(&future).unwrap(),
            future.canonicalize().unwrap()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_pi_model_identity_round_trips_reserved_characters() {
        let value = "pi://model?provider=openai-codex&id=gpt-5.6%2Fspecial";
        assert_eq!(
            parse_explicit_model_id(value).unwrap(),
            ("openai-codex".to_string(), "gpt-5.6/special".to_string())
        );
    }

    #[tokio::test]
    #[ignore = "requires a qualified local Pi installation and native configuration"]
    async fn real_pi_machine_ready_smoke() {
        let executable = std::env::var_os("LOOM_REAL_PI_EXECUTABLE")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/opt/homebrew/bin/pi"));
        let observation = machine_ready_probe(&executable).await.unwrap();
        assert!(
            observation
                .capabilities
                .iter()
                .any(|capability| capability == "pi.rpc.get_state")
        );
        assert!(
            !observation
                .capabilities
                .iter()
                .any(|capability| capability == "pi.rpc.prompt")
        );
        assert!(observation.raw_model_catalog.is_array());
    }

    // ---------------------------------------------------------------------------
    // Remote lifecycle over a fake launcher/control: actual behavior, not source
    // string assertions. The stub answers real receipts so the ≤5s cancel path,
    // receipt requirements and the bounded grant-refresh failure settle are proven
    // end to end at the RuntimeProcess seam both remote adapters share.
    // ---------------------------------------------------------------------------

    // Deliberate stub semantics: `cached_state` reports Running (a live pipe) while `wait_exit`
    // is unavailable — the remote fast teardown never waits on exit, and the test helper starts no
    // watcher except the dedicated probe-failure test, so nothing consumes `wait_exit`.
    struct StubControl {
        key: RemoteProcessKey,
        scope: RemoteHostScope,
        tree_stopped: bool,
        stops: std::sync::Mutex<Vec<RemoteTerminationMode>>,
        terminations: std::sync::Mutex<Vec<RemoteTerminationMode>>,
        /// The ACTUAL receipts returned to the caller (cloned), so tests assert receipt content,
        /// not just call counts.
        receipts: std::sync::Mutex<Vec<crate::remote_process::RemoteTerminationReceipt>>,
    }

    impl StubControl {
        fn stop_modes(&self) -> Vec<RemoteTerminationMode> {
            self.stops.lock().unwrap().clone()
        }

        fn termination_modes(&self) -> Vec<RemoteTerminationMode> {
            self.terminations.lock().unwrap().clone()
        }

        fn receipts(&self) -> Vec<crate::remote_process::RemoteTerminationReceipt> {
            self.receipts.lock().unwrap().clone()
        }
    }

    impl crate::remote_process::RemoteProcessControl for StubControl {
        fn key(&self) -> &RemoteProcessKey {
            &self.key
        }
        fn host_scope(&self) -> &RemoteHostScope {
            &self.scope
        }
        fn cached_state(&self) -> crate::remote_process::RemoteProcessState {
            crate::remote_process::RemoteProcessState::Running
        }
        fn wait_exit(
            &self,
        ) -> crate::remote_process::RemoteFuture<'_, crate::remote_process::RemoteExitReceipt>
        {
            Box::pin(async move { Err(crate::remote_process::RemoteProcessError::Unavailable) })
        }
        fn bind_owner(
            &self,
            owner: Option<crate::remote_process::AgentRunOwner>,
            _builtin_tasks_enabled: bool,
        ) -> crate::remote_process::RemoteFuture<'_, crate::remote_process::RemoteOwnerReceipt>
        {
            let receipt = crate::remote_process::RemoteOwnerReceipt {
                key: self.key.clone(),
                binding_seq: 1,
                owner,
                builtin_tasks_enabled: false,
                input_boundary_written: false,
            };
            Box::pin(async move { Ok(receipt) })
        }
        fn request_stop(
            &self,
            mode: RemoteTerminationMode,
        ) -> Result<(), crate::remote_process::RemoteProcessError> {
            self.stops.lock().unwrap().push(mode);
            Ok(())
        }
        fn terminate(
            &self,
            mode: RemoteTerminationMode,
            _budget: Duration,
        ) -> crate::remote_process::RemoteFuture<'_, crate::remote_process::RemoteTerminationReceipt>
        {
            self.terminations.lock().unwrap().push(mode);
            let receipt = crate::remote_process::RemoteTerminationReceipt {
                key: self.key.clone(),
                leader_exited: true,
                tree_stopped: self.tree_stopped,
            };
            self.receipts.lock().unwrap().push(receipt.clone());
            Box::pin(async move { Ok(receipt) })
        }
    }

    /// A remote PiHost over duplex pipes with a stub process control. Starts the real stdout/stderr
    /// reader tasks (so RPC responses actually correlate), and returns the B-side halves so a test
    /// can answer the native RPC like the real CLI would. The B stderr writer is returned so the
    /// stderr reader never sees a premature EOF.
    #[allow(clippy::type_complexity)]
    fn remote_test_host(
        tree_stopped: bool,
        agent_run_id: &str,
    ) -> (
        Arc<PiHost>,
        mpsc::UnboundedReceiver<PiIncoming>,
        Arc<StubControl>,
        Box<dyn tokio::io::AsyncRead + Unpin + Send>,
        Box<dyn tokio::io::AsyncWrite + Unpin + Send>,
        Box<dyn tokio::io::AsyncWrite + Unpin + Send>,
    ) {
        let key = RemoteProcessKey {
            node_id: "node-1".into(),
            process_id: "proc-1".into(),
            process_epoch: 1,
        };
        let scope = RemoteHostScope {
            member_id: "member-1".into(),
            logical_session_id: "conv-1".into(),
            workspace_id: "ws-1".into(),
        };
        let (a_stdin, b_stdin) = tokio::io::duplex(4096);
        let (b_stdout, a_stdout) = tokio::io::duplex(4096);
        let (b_stderr, a_stderr) = tokio::io::duplex(4096);
        let control = Arc::new(StubControl {
            key: key.clone(),
            scope: scope.clone(),
            tree_stopped,
            stops: std::sync::Mutex::new(Vec::new()),
            terminations: std::sync::Mutex::new(Vec::new()),
            receipts: std::sync::Mutex::new(Vec::new()),
        });
        let mut process = crate::remote_process::RemoteProcess::new(
            key,
            scope,
            Box::new(a_stdin),
            Box::new(a_stdout),
            Box::new(a_stderr),
            control.clone(),
        )
        .unwrap();
        let stdin = process.take_stdin().unwrap();
        let stdout = process.take_stdout().unwrap();
        let stderr = process.take_stderr().unwrap();
        let (incoming, receiver) = mpsc::unbounded_channel();
        let settings: loom_protocol::run_bundle::PiRemoteSettingsV1 =
            serde_json::from_value(json!({
                "schemaVersion": 1,
                "adapterKind": "pi",
                "binding": {
                    "schemaVersion": 3,
                    "extensionVersion": PI_HOST_EXTENSION_VERSION,
                    "hostInstanceId": "host-remote-test",
                    "hostBindingGeneration": 1,
                    "agentRunId": agent_run_id,
                    "executionEpoch": 4,
                    "nativeBindingId": "binding-1",
                    "nativeBindingGeneration": 1,
                    "expectedNativeSessionId": null,
                    "bootstrap": "b",
                    "bootstrapPayloadDigest": "0"
                },
                "fileGrant": {
                    "schema": crate::pi::file_grant::PI_FILE_GRANT_SCHEMA,
                    "runId": agent_run_id,
                    "botId": "bot-1",
                    "executionEpoch": 4,
                    "allowedTools": ["read", "write", "edit"],
                    "expiresAtEpochMs": now_epoch_ms() + 600_000i64,
                    "claimId": "",
                    "fenceGeneration": 0,
                    "leaseExpiresAtEpochMs": 0,
                    "requiresClaim": true
                },
                "piPurge": null
            }))
            .unwrap();
        let host = Arc::new(PiHost {
            credential_redactor: None,
            host_instance_id: "host-remote-test".to_string(),
            child: Mutex::new(RuntimeProcess::Remote(process)),
            stdin: Mutex::new(stdin),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            owner: RwLock::new(Some(PiRuntimeOwner {
                agent_run_id: agent_run_id.to_string(),
                execution_epoch: 4,
                native_prompt_id: "prompt-1".to_string(),
                delivery_id: "delivery-1".to_string(),
            })),
            incoming,
            alive: AtomicBool::new(true),
            poisoned: AtomicBool::new(false),
            provider_registration_failed: AtomicBool::new(false),
            streaming: AtomicBool::new(false),
            retire_after_steer: AtomicBool::new(false),
            sequence: AtomicU64::new(0),
            executable_path: PathBuf::from("pi"),
            builtin_tools: None,
            config_root: PathBuf::new(),
            pi_agent_dir: None,
            binding_path: PathBuf::new(),
            binding_generation: AtomicU64::new(1),
            binding_document: RwLock::new(Some(PiHostBindingDocument {
                schema_version: 3,
                extension_version: PI_HOST_EXTENSION_VERSION.into(),
                host_instance_id: "host-remote-test".into(),
                host_binding_generation: 1,
                agent_run_id: agent_run_id.to_string(),
                execution_epoch: 4,
                native_binding_id: "binding-1".into(),
                native_binding_generation: 1,
                expected_native_session_id: None,
                bootstrap: "b".into(),
                bootstrap_payload_digest: "0".repeat(64),
            })),
            managed_session_state: RwLock::new(None),
            file_grant: None,
            purge_receipt_path: None,
            pi_hook: None,
            guard_state: RwLock::new(None),
            session_id: RwLock::new(String::new()),
            session_file: RwLock::new(PathBuf::new()),
            model_identity: RwLock::new(None),
            cwd: PathBuf::from("/ws"),
            active_grant: std::sync::Mutex::new(settings.file_grant.clone()),
            remote_settings: Some(settings),
            launch_environment: None,
            private_runtime_dir: PathBuf::new(),
            subagents: SubagentGate::new(),
        });
        // The real reader tasks must run: without them the responder's replies are never
        // correlated and every RPC would wait out the 45s command timeout.
        PiHost::spawn_stdout_reader(host.clone(), stdout);
        PiHost::spawn_stderr_reader(host.clone(), stderr);
        (
            host,
            receiver,
            control,
            Box::new(b_stdin),
            Box::new(b_stdout),
            Box::new(b_stderr),
        )
    }

    /// Answers every native RPC request like the CLI would. `mode` selects success replies
    /// (`Answer::Ok`) or an immediate native failure (`Answer::Err`) — the latter drives the
    /// liveness-probe failure path. BufReader lines need the BufRead trait, imported test-locally.
    fn spawn_rpc_responder(
        reader: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
        writer: Box<dyn tokio::io::AsyncWrite + Unpin + Send>,
        answer_ok: bool,
    ) {
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};
            let mut reader = BufReader::new(reader);
            let mut writer = writer;
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    return;
                }
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(id) = value.get("id").cloned() else {
                    continue;
                };
                let command = value
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let payload = if answer_ok {
                    json!({"type":"response","id":id,"success":true,"command":command,"data":{}})
                } else {
                    json!({"type":"response","id":id,"success":false,"command":command,"error":"native command rejected"})
                };
                if writer
                    .write_all(format!("{payload}\n").as_bytes())
                    .await
                    .is_err()
                {
                    return;
                }
            }
        });
    }

    fn remote_test_runtime(host: &Arc<PiHost>, agent_run_id: &str) -> Arc<PiRuntime> {
        PiRuntime::from_host(
            PiRuntimeOwner {
                agent_run_id: agent_run_id.to_string(),
                execution_epoch: 4,
                native_prompt_id: "prompt-1".to_string(),
                delivery_id: "delivery-1".to_string(),
            },
            "camp-1".to_string(),
            host.clone(),
            ActivatedPiSession {
                session_id: "session-1".to_string(),
                session_file: PathBuf::from("session-1.jsonl"),
                model_fingerprint: "fp".to_string(),
                model_supports_images: false,
            },
            None,
        )
    }

    fn future_claim(agent_run_id: &str, claim_id: &str, fence_generation: i64) -> LiveClaim {
        LiveClaim {
            claim_id: claim_id.to_string(),
            agent_run_id: agent_run_id.to_string(),
            fence_generation,
            lease_expires_at: chrono::DateTime::from_timestamp_millis(now_epoch_ms() + 90_000i64)
                .unwrap()
                .to_rfc3339(),
        }
    }

    /// An unverified refresh (response ok, ack never arrives) must NOT leave a live poisoned
    /// process: the remote tree is stopped with a real receipt inside the bounded budget and the
    /// exit event settles the Run with a typed failure.
    #[tokio::test]
    async fn remote_grant_refresh_unverified_stops_the_host_settles_exited_and_errors() {
        let (host, mut receiver, control, b_stdin, b_stdout, _b_stderr) =
            remote_test_host(true, "run-refresh");
        spawn_rpc_responder(b_stdin, b_stdout, true);
        let runtime = remote_test_runtime(&host, "run-refresh");
        let claim = future_claim("run-refresh", "claim-2", 3);
        let started = std::time::Instant::now();
        let result = runtime
            .reissue_file_grant(Some(&claim), true, now_epoch_ms())
            .await;
        let elapsed = started.elapsed();
        let error = result.unwrap_err();
        assert!(format!("{error:#}").contains("remote_pi_grant_refresh_unverified"));
        // Explicit stop, not a live poisoned process: receipt-confirmed force teardown.
        assert!(!host.is_alive());
        assert!(host.poisoned.load(Ordering::Acquire));
        assert_eq!(control.stop_modes(), vec![RemoteTerminationMode::Force]);
        assert_eq!(
            control.termination_modes(),
            vec![RemoteTerminationMode::Force]
        );
        // Stable matching: diagnostics are noise; anything else must not appear. The wait is
        // bounded: a missing exit event fails the test instead of hanging the suite.
        let exit = tokio::time::timeout(Duration::from_secs(10), async {
            let mut exit = None;
            while let Some(event) = receiver.recv().await {
                match event {
                    PiIncoming::Exited {
                        agent_run_id,
                        failure,
                        ..
                    } => {
                        exit = Some((agent_run_id, failure));
                        break;
                    }
                    PiIncoming::Diagnostic { .. } => continue,
                    PiIncoming::SubagentAudit { .. } => continue,
                    PiIncoming::Message { .. } | PiIncoming::IngressFlushed { .. } => {
                        panic!("unexpected runtime event during settle")
                    }
                }
            }
            exit
        })
        .await
        .expect("the exit event must arrive within the bounded wait");
        let (agent_run_id, failure) = exit.expect("the exit event must settle the run");
        assert_eq!(agent_run_id, "run-refresh");
        assert!(failure.is_some());
        assert!(
            elapsed < Duration::from_secs(6),
            "unverified refresh must settle inside the bounded budget, took {elapsed:?}"
        );
    }

    /// Cancel = abort RPC + receipt-confirmed cleanup, measured with the timer started BEFORE the
    /// cancel and the whole sequence under the 5s budget, so a stuck abort reply fails the test
    /// instead of hiding a 45s command wait behind a late timer.
    #[tokio::test]
    async fn remote_cancel_aborts_then_settles_with_the_node_tree_receipt() {
        let (host, mut receiver, control, b_stdin, b_stdout, _b_stderr) =
            remote_test_host(true, "run-cancel");
        spawn_rpc_responder(b_stdin, b_stdout, true);
        let runtime = remote_test_runtime(&host, "run-cancel");
        let started = std::time::Instant::now();
        let settled = tokio::time::timeout(Duration::from_secs(5), async {
            runtime.cancel().await?;
            runtime.cleanup_for_release().await
        })
        .await;
        assert!(
            settled.is_ok(),
            "cancel + cleanup must settle inside the 5s budget"
        );
        settled.unwrap().unwrap();
        // The Host is dead because the CONFIRMED Node receipt says the tree stopped — the
        // recorded receipt content is the evidence, not a call count.
        assert!(!host.is_alive());
        let receipt = control
            .receipts()
            .pop()
            .expect("the terminate receipt must be recorded");
        assert!(receipt.leader_exited && receipt.tree_stopped);
        assert_eq!(
            control.termination_modes(),
            vec![RemoteTerminationMode::Force]
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "abort RPC plus receipt-confirmed cleanup stays inside the ≤5s budget"
        );
        // Cancel itself must not emit lifecycle events: the settle comes from explicit cleanup.
        while let Ok(event) = receiver.try_recv() {
            match event {
                PiIncoming::Diagnostic { .. } => continue,
                PiIncoming::SubagentAudit { .. } => continue,
                PiIncoming::Message { .. }
                | PiIncoming::IngressFlushed { .. }
                | PiIncoming::Exited { .. } => {
                    panic!("cancel itself must not emit lifecycle events")
                }
            }
        }
    }

    /// A missing tree receipt is CleanupUnconfirmed: never a fabricated success. The Host stays
    /// alive (unknown ≠ stopped), is poisoned against new use, and RETAINS its binding/owner so
    /// the exit/cleanup path can still re-confirm it.
    #[tokio::test]
    async fn remote_cleanup_without_tree_receipt_never_claims_success() {
        let (host, _receiver, control, _b_stdin, _b_stdout, _b_stderr) =
            remote_test_host(false, "run-unconfirmed");
        let runtime = remote_test_runtime(&host, "run-unconfirmed");
        let result = runtime.cleanup_for_release().await;
        assert!(result.is_err());
        assert_eq!(
            control.termination_modes(),
            vec![RemoteTerminationMode::Force]
        );
        let receipt = control
            .receipts()
            .pop()
            .expect("the terminate receipt must be recorded");
        assert!(
            !receipt.tree_stopped,
            "the stub answered a non-stopped tree"
        );
        // Unknown is not dead: alive flag stays true (not stopped), while poison marks
        // the host unavailable for reuse and retains ownership/binding.
        assert!(host.alive.load(Ordering::Acquire));
        assert!(!host.is_alive());
        assert!(host.poisoned.load(Ordering::Acquire));
        assert!(host.owner.read().await.is_some());
        assert!(host.binding_document.read().await.is_some());
    }

    /// The frozen Rules/Skills bootstrap a read-only subagent child inherits must belong to THIS
    /// Host, THIS Run and THIS epoch, and its bytes must still hash to the recorded digest. A
    /// missing binding is `None`; every unprovable combination is an error, so the child is refused
    /// instead of silently losing its inherited Rules.
    #[tokio::test]
    async fn frozen_bootstrap_is_bound_to_this_host_run_epoch_and_digest() {
        let (host, _receiver, _control, _b_stdin, _b_stdout, _b_stderr) =
            remote_test_host(true, "run-bootstrap");
        // The fixture records an unverifiable digest: unverified bytes are never inherited.
        assert!(host.frozen_bootstrap("run-bootstrap", 4).await.is_err());
        {
            let mut binding = host.binding_document.write().await;
            binding.as_mut().unwrap().bootstrap_payload_digest =
                format!("{:x}", Sha256::digest(b"b"));
        }
        assert_eq!(
            host.frozen_bootstrap("run-bootstrap", 4)
                .await
                .unwrap()
                .as_deref(),
            Some("b")
        );
        // A caller serving another Run/epoch never receives this Run's frozen projection.
        assert!(host.frozen_bootstrap("run-other", 4).await.is_err());
        assert!(host.frozen_bootstrap("run-bootstrap", 5).await.is_err());
        // Another Host instance never inherits this Run's projection either.
        {
            let mut binding = host.binding_document.write().await;
            binding.as_mut().unwrap().host_instance_id = "other-host".into();
        }
        assert!(host.frozen_bootstrap("run-bootstrap", 4).await.is_err());
        {
            let mut binding = host.binding_document.write().await;
            binding.as_mut().unwrap().host_instance_id = host.host_instance_id().into();
        }
        assert_eq!(
            host.frozen_bootstrap("run-bootstrap", 4)
                .await
                .unwrap()
                .as_deref(),
            Some("b")
        );
        // A binding the Host can no longer corroborate against a live owner is refused too.
        *host.owner.write().await = None;
        assert!(host.frozen_bootstrap("run-bootstrap", 4).await.is_err());
        *host.owner.write().await = Some(PiRuntimeOwner {
            agent_run_id: "run-bootstrap".into(),
            execution_epoch: 4,
            native_prompt_id: "prompt-1".into(),
            delivery_id: "delivery-1".into(),
        });
        // A released binding is the one case with nothing to inherit at all.
        *host.binding_document.write().await = None;
        assert!(
            host.frozen_bootstrap("run-bootstrap", 4)
                .await
                .unwrap()
                .is_none()
        );
    }

    fn pending_question_fixture(
        host_instance_id: &str,
        id: &str,
        camp_id: &str,
        agent_run_id: &str,
        execution_epoch: i64,
        expires_at_epoch_ms: Option<i64>,
    ) -> PiPendingQuestion {
        PiPendingQuestion {
            host_instance_id: host_instance_id.into(),
            id: id.into(),
            agent_run_id: agent_run_id.into(),
            execution_epoch,
            camp_id: camp_id.into(),
            request: super::super::ExtensionUiRequest {
                id: id.into(),
                method: "select".into(),
                title: "Pick one".into(),
                options: vec!["A".into(), "B".into()],
                message: None,
                placeholder: None,
                prefill: None,
                timeout: None,
            },
            status: PiPendingQuestionStatus::Open,
            revision: 1,
            expires_at_epoch_ms,
            answer_fingerprint: None,
        }
    }

    /// A pending dialog survives the Core that asked it: the row is the authority for what may still
    /// be answered, `open` only ever moves to `answered` / `expired` / `superseded`, and the DDL
    /// itself refuses any other status or an answered row without a fingerprint.
    #[tokio::test]
    async fn pending_question_rows_are_durable_and_only_open_moves_forward() {
        let directory =
            std::env::temp_dir().join(format!("loom-pi-question-{}", uuid::Uuid::new_v4()));
        crate::platform::private_storage::prepare_private_directory(&directory).unwrap();
        let result = async {
            let database = crate::test_support::fresh_schema_database_fast_at(&directory);
            let store = PiPendingQuestionStore::new(Arc::new(Mutex::new(database)));
            let question = pending_question_fixture(
                "host-1",
                "question-1",
                "camp-1",
                "run-1",
                2,
                Some(now_epoch_ms() + 60_000),
            );
            store.record_open(&question).await.unwrap();
            // A repeated native request for the same dialog id never forks one question into two.
            store.record_open(&question).await.unwrap();
            let loaded = store.load("host-1", "question-1").await.unwrap().unwrap();
            assert_eq!(loaded.status, PiPendingQuestionStatus::Open);
            assert_eq!(loaded.revision, 1);
            assert_eq!(
                loaded.request.options,
                vec!["A".to_string(), "B".to_string()]
            );
            assert_eq!(loaded.agent_run_id, "run-1");
            assert_eq!(loaded.execution_epoch, 2);
            assert_eq!(store.open_rows(None).await.unwrap().len(), 1);
            assert!(
                store
                    .open_rows(Some("camp-other"))
                    .await
                    .unwrap()
                    .is_empty()
            );

            // `open -> answered` is a compare-and-set: the loser of a race is refused.
            assert!(
                store
                    .settle_answer(&loaded, "{\"value\":\"B\"}", &"a".repeat(64))
                    .await
                    .unwrap()
            );
            assert!(
                !store
                    .settle_answer(&loaded, "{\"value\":\"A\"}", &"b".repeat(64))
                    .await
                    .unwrap()
            );
            let answered = store.load("host-1", "question-1").await.unwrap().unwrap();
            assert_eq!(answered.status, PiPendingQuestionStatus::Answered);
            assert_eq!(answered.answer_fingerprint, Some("a".repeat(64)));
            assert_eq!(answered.revision, 2);
            assert!(store.open_rows(None).await.unwrap().is_empty());

            // An answer that never reached the native session gives the question back.
            store.reopen(&answered).await.unwrap();
            let reopened = store.load("host-1", "question-1").await.unwrap().unwrap();
            assert_eq!(reopened.status, PiPendingQuestionStatus::Open);
            assert_eq!(reopened.answer_fingerprint, None);
            assert_eq!(reopened.revision, 3);

            // Deadline sweep and the Host that went away are the only two terminal write edges.
            store.expire_due(now_epoch_ms() + 120_000).await.unwrap();
            let expired = store.load("host-1", "question-1").await.unwrap().unwrap();
            assert_eq!(expired.status, PiPendingQuestionStatus::Expired);
            assert_eq!(expired.revision, 4);

            let second =
                pending_question_fixture("host-1", "question-2", "camp-1", "run-1", 2, None);
            store.record_open(&second).await.unwrap();
            assert_eq!(store.supersede_run("host-1", "run-1", 2).await.unwrap(), 1);
            let superseded = store.load("host-1", "question-2").await.unwrap().unwrap();
            assert_eq!(superseded.status, PiPendingQuestionStatus::Superseded);

            // The single-baseline DDL owns the enum: nothing else can be written by accident.
            let connection = std::sync::Arc::clone(&store.database);
            let database = connection.lock().await;
            assert!(
                database
                    .connection()
                    .execute(
                        "UPDATE pi_pending_question SET status='cancelled' WHERE id='question-2'",
                        [],
                    )
                    .is_err(),
                "only open/answered/expired/superseded may exist"
            );
            drop(database);
            Ok::<_, anyhow::Error>(())
        }
        .await;
        let _ = std::fs::remove_dir_all(&directory);
        result.unwrap();
    }

    /// A restart is exactly this: the same authority, a new Host instance. The old question is still
    /// there to show, and because a new instance now owns the Run it can never be answered again.
    #[tokio::test]
    async fn restarted_host_instance_restores_the_question_but_refuses_the_answer() {
        let directory =
            std::env::temp_dir().join(format!("loom-pi-question-restart-{}", uuid::Uuid::new_v4()));
        crate::platform::private_storage::prepare_private_directory(&directory).unwrap();
        let result = async {
            let database = crate::test_support::fresh_schema_database_fast_at(&directory);
            let store = Arc::new(PiPendingQuestionStore::new(Arc::new(Mutex::new(database))));
            let question =
                pending_question_fixture("host-1", "question-1", "camp-1", "run-1", 2, None);
            store.record_open(&question).await.unwrap();

            // Restart: the row is still the projection, and no live instance owns it.
            let restored = store.open_rows(Some("camp-1")).await.unwrap();
            assert_eq!(restored.len(), 1);
            assert_eq!(restored[0].id, "question-1");
            assert_eq!(
                pi_pending_question_projection(
                    restored[0].expires_at_epoch_ms,
                    false,
                    now_epoch_ms()
                ),
                (
                    "invalidated",
                    true,
                    "Pi Host 实例已重启或失效，该问题不能作答；请在原始 Run 重新发起提问",
                )
            );
            // An answer aimed at the dead instance is refused, not replayed into the new one.
            assert_eq!(
                pi_pending_answer_decision(
                    restored[0].status,
                    restored[0].answer_fingerprint.as_deref(),
                    &"c".repeat(64),
                    restored[0].expires_at_epoch_ms,
                    now_epoch_ms(),
                ),
                PiPendingAnswerDecision::Accept,
                "while the old instance is the owner the answer is still valid"
            );
            assert_eq!(
                store
                    .supersede_other_instances("run-1", 2, "host-2")
                    .await
                    .unwrap(),
                1
            );
            let after_restart = store.load("host-1", "question-1").await.unwrap().unwrap();
            assert_eq!(after_restart.status, PiPendingQuestionStatus::Superseded);
            assert_eq!(
                pi_pending_answer_decision(
                    after_restart.status,
                    after_restart.answer_fingerprint.as_deref(),
                    &"c".repeat(64),
                    after_restart.expires_at_epoch_ms,
                    now_epoch_ms(),
                ),
                PiPendingAnswerDecision::Refuse("Pi Host 实例已重启或失效，该问题已作废，不能作答")
            );
            assert!(store.open_rows(None).await.unwrap().is_empty());
            Ok::<_, anyhow::Error>(())
        }
        .await;
        let _ = std::fs::remove_dir_all(&directory);
        result.unwrap();
    }

    /// The answer fingerprint is what makes a retry a replay and a different answer a conflict, and
    /// the TTL is the deadline that turns a forgotten question into `expired`.
    #[test]
    fn answer_decision_replays_only_identical_fingerprints_and_expires_on_deadline() {
        let fingerprint = "d".repeat(64);
        let now = 1_000i64;
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Open,
                None,
                &fingerprint,
                None,
                now
            ),
            PiPendingAnswerDecision::Accept
        );
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Open,
                None,
                &fingerprint,
                Some(now + 1),
                now
            ),
            PiPendingAnswerDecision::Accept
        );
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Open,
                None,
                &fingerprint,
                Some(now),
                now
            ),
            PiPendingAnswerDecision::Expire
        );
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Answered,
                Some(&fingerprint),
                &fingerprint,
                None,
                now
            ),
            PiPendingAnswerDecision::Replay
        );
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Answered,
                Some(&"e".repeat(64)),
                &fingerprint,
                None,
                now
            ),
            PiPendingAnswerDecision::Refuse("Pi 该问题已由另一个回答终结，拒绝重放")
        );
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Expired,
                None,
                &fingerprint,
                Some(now),
                now
            ),
            PiPendingAnswerDecision::Refuse("Pi 该问题已过期，不能再作答")
        );
        assert_eq!(
            pi_pending_answer_decision(
                PiPendingQuestionStatus::Superseded,
                None,
                &fingerprint,
                None,
                now
            ),
            PiPendingAnswerDecision::Refuse("Pi Host 实例已重启或失效，该问题已作废，不能作答")
        );
    }

    /// The projection a restarted Core shows: a live instance that merely stopped waiting and a dead
    /// instance are both unanswerable, but only the dead one is reported as restarted.
    #[test]
    fn pending_question_projection_distinguishes_restarted_from_merely_stale() {
        let now = 1_000i64;
        assert_eq!(
            pi_pending_question_projection(Some(now + 1), true, now),
            (
                "invalidated",
                false,
                "Pi 会话已不再等待该问题，不能作答；请在原始 Run 重新发起提问",
            )
        );
        assert_eq!(
            pi_pending_question_projection(None, false, now).0,
            "invalidated"
        );
        assert!(pi_pending_question_projection(None, false, now).1);
        let expired = pi_pending_question_projection(Some(now), false, now);
        assert_eq!(expired.0, "expired");
        assert!(
            expired.1,
            "an expired question on a dead instance restarted too"
        );
    }

    /// The remote liveness watcher against a CLI that fails every command natively: one failed
    /// get_state probe must poison the Host and emit the typed exit event. The interval's first
    /// tick fires immediately, so no cadence/clock parameterization is needed for this test.
    #[tokio::test]
    async fn remote_liveness_probe_failure_emits_exited() {
        let (host, mut receiver, _control, b_stdin, b_stdout, _b_stderr) =
            remote_test_host(true, "run-probe");
        spawn_rpc_responder(b_stdin, b_stdout, false);
        PiHost::spawn_remote_liveness_watcher(&host);
        let exit = tokio::time::timeout(Duration::from_secs(10), async {
            let mut exit = None;
            while let Some(event) = receiver.recv().await {
                match event {
                    PiIncoming::Exited {
                        agent_run_id,
                        failure,
                        ..
                    } => {
                        exit = Some((agent_run_id, failure));
                        break;
                    }
                    PiIncoming::Diagnostic { .. } => continue,
                    PiIncoming::SubagentAudit { .. } => continue,
                    PiIncoming::Message { .. } | PiIncoming::IngressFlushed { .. } => {
                        panic!("unexpected runtime event during probe failure")
                    }
                }
            }
            exit
        })
        .await
        .expect("the exit event must arrive within the bounded wait");
        let (agent_run_id, failure) = exit.expect("probe failure must settle the run");
        assert_eq!(agent_run_id, "run-probe");
        assert!(failure.is_some());
        assert!(host.poisoned.load(Ordering::Acquire));
    }

    // -----------------------------------------------------------------------
    // Wave 2 (2A): the worktree-write subagent driven through the production seam
    // (`PiRuntime::run_subagent` -> `pi::subagent::run`) against a real Git repository and a
    // real `--no-session` child process. The child is a shell fixture that proves only the
    // SEAM state Core verifies (this child's `guard_ready`/`guard_selftest`, its three-tool
    // argv and grant, the read/write/edit it did inside its own tree, and a live descendant
    // while it waits); the guard's own path rules are covered by the guard's tests.
    // Linux-only: the teardown assertions rely on the Linux descendant capture and
    // process-group proof `pi::subagent::child_tree_alive` uses.
    // -----------------------------------------------------------------------
    #[cfg(target_os = "linux")]
    struct SubagentSeamFixture {
        base: PathBuf,
        repo: PathBuf,
        private: PathBuf,
        executable: PathBuf,
        git: PathBuf,
    }

    /// A real repository with one commit (the parent Run's checkout), a Core-owned
    /// private root BESIDE it, and the fake `pi` executable that serves both roles:
    /// the parent RPC Host and the one-shot writing child (`--no-session`).
    #[cfg(target_os = "linux")]
    fn subagent_seam_fixture(name: &str) -> SubagentSeamFixture {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!(
            "loom-pi-subagent-seam-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let repo = base.join("app");
        let private = base.join("private");
        std::fs::create_dir_all(&repo).unwrap();
        create_private_directory(&private).unwrap();
        let git = crate::runtime_discovery::resolve_active_command_path("git")
            .expect("a real child-worktree seam test requires Git on the captured PATH");
        let executable = base.join("pi");
        std::fs::write(
            &executable,
            r###"#!/bin/sh
set -eu
fixture_dir=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")" && pwd)
records="$fixture_dir/child-records.jsonl"
trap 'exit 0' TERM INT
child=0
tools=''
previous=''
for argument in "$@"; do
  if [ "$argument" = "--no-session" ]; then child=1; fi
  if [ "$previous" = "--tools" ]; then tools="$argument"; fi
  previous="$argument"
done
if [ "$child" = "0" ]; then
  while IFS= read -r request; do
    printf '{"type":"response","id":"%s","success":true,"command":"get_state","data":{}}\n' \
      "$(printf '%s' "$request" | /usr/bin/sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
  done
  exit 0
fi
document=$(/bin/cat "$LOOM_PI_FILE_GRANT_FILE")
run_id=$(printf '%s' "$document" | /usr/bin/sed -n 's/.*"runId": *"\([^"]*\)".*/\1/p')
log_path=$(printf '%s' "$document" | /usr/bin/sed -n 's/.*"logPath": *"\([^"]*\)".*/\1/p')
expires=$(printf '%s' "$document" | /usr/bin/sed -n 's/.*"expiresAtEpochMs": *\([0-9][0-9]*\).*/\1/p')
grant_tools=$(printf '%s' "$document" | /usr/bin/sed -n 's/.*"allowedTools": *\(\[[^]]*\]\).*/\1/p')
workspace=$(pwd -P)
printf '{"t":"guard_selftest","failures":0}\n{"t":"guard_ready","runId":"%s","workspaceReal":"%s","expiresAtEpochMs":%s,"allowedTools":%s}\n' \
  "$run_id" "$workspace" "$expires" "$grant_tools" >> "$log_path"
printf '{"event":"spawn","runId":"%s","tools":"%s","grantTools":%s,"workspace":"%s"}\n' \
  "$run_id" "$tools" "$grant_tools" "$workspace" >> "$records"
if [ -f "$fixture_dir/child-stall" ]; then
  /bin/sleep 120 &
  printf '{"event":"waiting","runId":"%s","descendant":%s}\n' "$run_id" "$!" >> "$records"
  while IFS= read -r ignored; do :; done
  exit 0
fi
while IFS= read -r request; do
  case "$request" in
    *'"type":"prompt"'*)
      /bin/cat ./notes.md > /dev/null
      printf 'child %s\n' "$run_id" > ./shared.txt
      printf 'edited by %s\n' "$run_id" >> ./notes.md
      printf '{"event":"touched","runId":"%s"}\n' "$run_id" >> "$records"
      printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"child %s finished"}],"stopReason":"stop"}}\n' "$run_id"
      printf '{"type":"agent_settled"}\n'
      ;;
  esac
done
"###,
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let fixture = SubagentSeamFixture {
            base,
            repo,
            private,
            executable,
            git,
        };
        fixture.git(&["init", "-b", "main"]);
        fixture.git(&["config", "user.name", "Subagent Seam Test"]);
        fixture.git(&["config", "user.email", "subagent@example.invalid"]);
        fixture.git(&["config", "core.autocrlf", "false"]);
        std::fs::write(fixture.repo.join("shared.txt"), "parent\n").unwrap();
        std::fs::write(fixture.repo.join("notes.md"), "base notes\n").unwrap();
        fixture.git(&["add", "."]);
        fixture.git(&["commit", "-m", "base"]);
        fixture
    }

    #[cfg(target_os = "linux")]
    impl SubagentSeamFixture {
        fn git(&self, args: &[&str]) -> String {
            let output = std::process::Command::new(&self.git)
                .args(args)
                .current_dir(&self.repo)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).into_owned()
        }

        fn stall(&self) {
            std::fs::write(self.base.join("child-stall"), b"").unwrap();
        }

        fn record(&self, call_id: &str, event: &str) -> Option<Value> {
            let text = std::fs::read_to_string(self.base.join("child-records.jsonl")).ok()?;
            text.lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|record| record["runId"] == call_id && record["event"] == event)
        }

        async fn await_record(&self, call_id: &str, event: &str) -> Value {
            for _ in 0..600 {
                if let Some(record) = self.record(call_id, event) {
                    return record;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("the fake Pi child never recorded {event} for {call_id}")
        }
    }

    #[cfg(target_os = "linux")]
    fn subagent_seam_claim(run_id: &str, claim_id: &str, fence_generation: i64) -> LiveClaim {
        LiveClaim {
            claim_id: claim_id.to_string(),
            agent_run_id: run_id.to_string(),
            fence_generation,
            lease_expires_at: chrono::DateTime::from_timestamp_millis(now_epoch_ms() + 300_000)
                .unwrap()
                .to_rfc3339(),
        }
    }

    /// The production launch shape the adapter uses for a guarded Run, minus the pieces this
    /// seam never consults (activation RPC order, the managed CLI bridge): one real `PiHost`
    /// holding the frozen `workspace_workflow` grant, bound to one owner, with the model
    /// identity a child inherits verbatim.
    #[cfg(target_os = "linux")]
    async fn spawn_subagent_seam_host(
        fixture: &SubagentSeamFixture,
        run_id: &str,
        execution_epoch: i64,
        claim: &LiveClaim,
    ) -> (
        Arc<PiHost>,
        mpsc::UnboundedReceiver<PiIncoming>,
        PiFileGrant,
        PiRuntimeOwner,
    ) {
        let guard_root = fixture
            .private
            .join("pi-file-guard")
            .join(format!("{run_id}-{execution_epoch}"));
        create_private_directory(&guard_root).unwrap();
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            run_id,
            "bot-subagent",
            execution_epoch,
            &fixture.repo,
            &guard_root.join("guard.jsonl"),
            now_epoch_ms(),
            Some(claim),
            true,
        )
        .unwrap()
        .expect("workspace_workflow is a guarded policy");
        let bootstrap = "subagent seam".to_string();
        let seed = PiBindingSeed {
            agent_run_id: run_id.to_string(),
            execution_epoch,
            native_binding_id: "binding-1".to_string(),
            native_binding_generation: 1,
            expected_native_session_id: None,
            bootstrap_payload_digest: format!("{:x}", Sha256::digest(bootstrap.as_bytes())),
            bootstrap,
        };
        let (incoming, receiver) = mpsc::unbounded_channel();
        let host = PiHost::spawn(PiHostLaunch {
            environment: None,
            executable: &fixture.executable,
            cwd: &fixture.repo,
            private_runtime_dir: &fixture.private,
            session_dir: None,
            initial_session_file: None,
            initial_binding: &seed,
            agent_id: "bot-subagent",
            incoming,
            builtin_tools: None,
            mcp: None,
            file_grant: Some(&grant),
            pi_purge: None,
            pi_hook: None,
            require_builtin_tools: false,
            subagents: SubagentGate::new(),
            attachment_output_root: None,
        })
        .await
        .expect("the seam Host must start");
        let owner = PiRuntimeOwner {
            agent_run_id: run_id.to_string(),
            execution_epoch,
            native_prompt_id: "prompt-1".to_string(),
            delivery_id: "delivery-1".to_string(),
        };
        host.bind(owner.clone())
            .await
            .expect("the seam Host must bind its Run");
        *host.model_identity.write().await = Some((
            "fixture".to_string(),
            "fixture-model".to_string(),
            "high".to_string(),
        ));
        (host, receiver, grant, owner)
    }

    #[cfg(target_os = "linux")]
    fn subagent_seam_runtime(host: &Arc<PiHost>, owner: PiRuntimeOwner) -> Arc<PiRuntime> {
        PiRuntime::from_host(
            owner,
            "camp-subagent".to_string(),
            Arc::clone(host),
            ActivatedPiSession {
                session_id: "session-subagent".to_string(),
                session_file: PathBuf::from("/nonexistent/subagent-seam-session.jsonl"),
                model_fingerprint: "fixture".to_string(),
                model_supports_images: false,
            },
            None,
        )
    }

    #[cfg(target_os = "linux")]
    fn terminal_audits(receiver: &mut mpsc::UnboundedReceiver<PiIncoming>) -> Vec<Value> {
        std::iter::from_fn(|| receiver.try_recv().ok())
            .filter_map(|event| match event {
                PiIncoming::SubagentAudit {
                    event_type,
                    payload,
                    ..
                } if event_type == "loom.subagent.terminal" => Some(payload),
                _ => None,
            })
            .collect()
    }

    #[cfg(target_os = "linux")]
    fn terminal_audit(terminals: &[Value], call_id: &str) -> Value {
        terminals
            .iter()
            .find(|payload| payload["childCallId"] == call_id)
            .unwrap_or_else(|| panic!("no terminal audit for {call_id}"))
            .clone()
    }

    #[cfg(target_os = "linux")]
    fn process_is_gone(pid: i32) -> bool {
        // SAFETY: signal 0 only probes the existence of a pid this fixture's own child created.
        if unsafe { libc::kill(pid, 0) } != 0 {
            return true;
        }
        // A reaped-but-unwaited pid still answers signal 0; a zombie is gone for this probe.
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|stat| {
                stat.rsplit(')')
                    .next()
                    .is_some_and(|rest| rest.trim_start().starts_with('Z'))
            })
            .unwrap_or(true)
    }

    /// Dispatch one writing child that stops BEFORE it touches its worktree, and wait until it is
    /// provably running (guard acknowledged, descendant spawned).
    #[cfg(target_os = "linux")]
    async fn dispatch_stalled_child(
        fixture: &SubagentSeamFixture,
        runtime: &Arc<PiRuntime>,
        call_id: &'static str,
    ) -> (tokio::task::JoinHandle<Result<Value>>, i32) {
        fixture.stall();
        let child = tokio::spawn({
            let runtime = Arc::clone(runtime);
            async move {
                runtime
                    .run_subagent(
                        call_id,
                        json!({"mode": "worktree_write", "task": "wait for review"}),
                        None,
                        None,
                    )
                    .await
            }
        });
        let waiting = fixture.await_record(call_id, "waiting").await;
        let descendant = i32::try_from(waiting["descendant"].as_u64().unwrap()).unwrap();
        (child, descendant)
    }

    #[cfg(target_os = "linux")]
    async fn settled_child(child: tokio::task::JoinHandle<Result<Value>>) -> Value {
        tokio::time::timeout(Duration::from_secs(30), child)
            .await
            .expect("the dispatch must settle on its own authority")
            .expect("the dispatch task must not panic")
            .unwrap()
    }

    /// The writing child owns its own worktree: it reads, writes and edits there, its settlement is
    /// RETAINED for the parent's review, and the parent checkout keeps exactly its own bytes.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn worktree_write_child_edits_only_its_own_worktree() {
        let fixture = subagent_seam_fixture("write");
        let run_id = "run-seam-write";
        let claim = subagent_seam_claim(run_id, "claim-seam-1", 3);
        let (host, mut incoming, _grant, owner) =
            spawn_subagent_seam_host(&fixture, run_id, 7, &claim).await;
        let runtime = subagent_seam_runtime(&host, owner);
        let call_id = "call-seam-write";
        let output = runtime
            .run_subagent(
                call_id,
                json!({"mode": "worktree_write", "task": "add a shared note"}),
                None,
                None,
            )
            .await
            .expect("a live claimed parent dispatches a writing child");
        assert_eq!(output["childCallId"], call_id);
        assert_eq!(output["status"], "completed");
        assert!(!output["summary"].as_str().unwrap_or_default().is_empty());

        let audit = terminal_audit(&terminal_audits(&mut incoming), call_id);
        assert_eq!(audit["cleanupConfirmed"].as_bool(), Some(true));
        let workspace = &audit["childWorkspace"];
        assert_eq!(workspace["mode"], "worktree_write");
        assert_eq!(workspace["childCallId"], call_id);
        // A child that changed its tree is retained for review, never merged or discarded.
        assert_eq!(workspace["cleanupStatus"], "retained");
        let changed = workspace["changedFiles"].as_array().unwrap();
        for expected in ["shared.txt", "notes.md"] {
            assert!(
                changed.iter().any(|file| file.as_str() == Some(expected)),
                "{expected} must be in the child's own changed-file evidence: {changed:?}"
            );
        }
        let worktree = PathBuf::from(workspace["worktreePath"].as_str().unwrap());
        assert_ne!(worktree, dunce::canonicalize(&fixture.repo).unwrap());
        // The three native file tools really ran, inside the granted worktree only.
        assert_eq!(
            std::fs::read_to_string(worktree.join("shared.txt")).unwrap(),
            format!("child {call_id}\n")
        );
        assert!(
            std::fs::read_to_string(worktree.join("notes.md"))
                .unwrap()
                .contains(&format!("edited by {call_id}"))
        );
        assert_eq!(
            std::fs::read_to_string(fixture.repo.join("shared.txt")).unwrap(),
            "parent\n"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.repo.join("notes.md")).unwrap(),
            "base notes\n"
        );
        assert_eq!(fixture.git(&["status", "--porcelain"]).trim(), "");
        // Launch identity: exactly Pi's three file tools, derived from the same grant.
        let spawn = fixture
            .record(call_id, "spawn")
            .expect("the child recorded its launch");
        assert_eq!(spawn["tools"], "read,write,edit");
        assert_eq!(spawn["grantTools"], json!(["read", "write", "edit"]));
        // The retained tree is the parent's to review; drop it so the fixture root can go.
        fixture.git(&["worktree", "remove", "--force", worktree.to_str().unwrap()]);
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(&fixture.base).ok();
    }

    /// `revoke_subagents` owns BOTH modes: the waiting child's real process tree (root plus its own
    /// descendant) is reaped, its still-clean worktree is removed, the slot is released confirmed, and
    /// the Run stays fail-closed for the rest of its life.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn revoking_the_parent_run_reaps_the_waiting_write_child_tree() {
        let fixture = subagent_seam_fixture("revoke");
        let run_id = "run-seam-revoke";
        let claim = subagent_seam_claim(run_id, "claim-seam-1", 3);
        let (host, mut incoming, _grant, owner) =
            spawn_subagent_seam_host(&fixture, run_id, 7, &claim).await;
        let runtime = subagent_seam_runtime(&host, owner);
        let call_id = "call-seam-revoke";
        let (child, descendant) = dispatch_stalled_child(&fixture, &runtime, call_id).await;
        assert!(
            !process_is_gone(descendant),
            "the child's own descendant must still be live before revocation"
        );
        assert!(
            runtime.revoke_subagents().await,
            "revocation must confirm the whole child tree stopped"
        );
        let output = settled_child(child).await;
        assert_eq!(output["childCallId"], call_id);
        assert_eq!(output["status"], "cancelled");
        let audit = terminal_audit(&terminal_audits(&mut incoming), call_id);
        assert_eq!(audit["reason"], "revoked");
        assert_eq!(audit["cleanupConfirmed"].as_bool(), Some(true));
        // The waiting child never wrote, so the settlement REMOVES its worktree instead of retaining it.
        let workspace = &audit["childWorkspace"];
        assert_eq!(workspace["cleanupStatus"], "removed");
        let worktree = PathBuf::from(workspace["worktreePath"].as_str().unwrap());
        assert!(!worktree.exists(), "the clean child worktree must be gone");
        assert!(
            process_is_gone(descendant),
            "the descendant must die with the tree"
        );
        let listed = fixture.git(&["worktree", "list", "--porcelain"]);
        assert!(!listed.contains(worktree.to_str().unwrap()), "{listed}");
        // The drained slot is a CLOSED slot: this Run can never start another child.
        let refused = runtime
            .run_subagent(
                "call-seam-after",
                json!({"mode": "worktree_write", "task": "again"}),
                None,
                None,
            )
            .await
            .expect_err("a revoked Run must refuse every further child")
            .to_string();
        assert!(refused.contains("subagent_rejected:aborted"), "{refused}");
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(&fixture.base).ok();
    }

    /// The live grant document is the authority, not a Core signal: moving the parent's claim to a
    /// takeover fence revokes the waiting child with no `abort_subagents` call anywhere.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn moving_the_live_parent_grant_revokes_the_write_child() {
        let fixture = subagent_seam_fixture("grant-moved");
        let run_id = "run-seam-grant";
        let claim = subagent_seam_claim(run_id, "claim-seam-1", 3);
        let (host, mut incoming, grant, owner) =
            spawn_subagent_seam_host(&fixture, run_id, 7, &claim).await;
        let runtime = subagent_seam_runtime(&host, owner);
        let call_id = "call-seam-grant";
        let (child, descendant) = dispatch_stalled_child(&fixture, &runtime, call_id).await;
        let takeover = subagent_seam_claim(run_id, "claim-seam-2", 4);
        let reissued = reissue_guard_grant_file(
            &host.config_root,
            &grant,
            Some(&takeover),
            true,
            now_epoch_ms(),
        )
        .expect("the moved claim re-issues the guard document")
        .expect("a moved claim is a different document");
        assert_eq!(reissued.claim_id, "claim-seam-2");
        let output = settled_child(child).await;
        assert_eq!(output["status"], "cancelled");
        let audit = terminal_audit(&terminal_audits(&mut incoming), call_id);
        assert_eq!(audit["reason"], "revoked");
        assert_eq!(audit["cleanupConfirmed"].as_bool(), Some(true));
        let workspace = &audit["childWorkspace"];
        assert_eq!(workspace["cleanupStatus"], "removed");
        assert!(!PathBuf::from(workspace["worktreePath"].as_str().unwrap()).exists());
        assert!(
            process_is_gone(descendant),
            "the descendant must die with the tree"
        );
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(&fixture.base).ok();
    }

    /// Two writing children share ONE filename and both slots: each keeps its own worktree and its own
    /// bytes, and neither can reach the parent checkout.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_writing_children_use_one_filename_without_sharing_a_tree() {
        let fixture = subagent_seam_fixture("two-writers");
        let run_id = "run-seam-two";
        let claim = subagent_seam_claim(run_id, "claim-seam-1", 3);
        let (host, mut incoming, _grant, owner) =
            spawn_subagent_seam_host(&fixture, run_id, 7, &claim).await;
        let runtime = subagent_seam_runtime(&host, owner);
        let input = json!({"mode": "worktree_write", "task": "write the shared note"});
        let (first, second) = tokio::join!(
            runtime.run_subagent("call-seam-a", input.clone(), None, None),
            runtime.run_subagent("call-seam-b", input, None, None)
        );
        assert_eq!(first.unwrap()["status"], "completed");
        assert_eq!(second.unwrap()["status"], "completed");
        let terminals = terminal_audits(&mut incoming);
        let worktrees = ["call-seam-a", "call-seam-b"].map(|call_id| {
            let workspace = terminal_audit(&terminals, call_id)["childWorkspace"].clone();
            assert_eq!(workspace["cleanupStatus"], "retained");
            PathBuf::from(workspace["worktreePath"].as_str().unwrap())
        });
        assert_ne!(worktrees[0], worktrees[1]);
        for (index, call_id) in ["call-seam-a", "call-seam-b"].into_iter().enumerate() {
            assert_eq!(
                std::fs::read_to_string(worktrees[index].join("shared.txt")).unwrap(),
                format!("child {call_id}\n")
            );
        }
        assert_eq!(
            std::fs::read_to_string(fixture.repo.join("shared.txt")).unwrap(),
            "parent\n"
        );
        assert_eq!(fixture.git(&["status", "--porcelain"]).trim(), "");
        for worktree in &worktrees {
            fixture.git(&["worktree", "remove", "--force", worktree.to_str().unwrap()]);
        }
        host.shutdown_and_reap().await;
        std::fs::remove_dir_all(&fixture.base).ok();
    }
}
