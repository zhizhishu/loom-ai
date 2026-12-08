use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, bail};
use loom_core::{
    action::{
        ActionResultOutcome, CanonicalActionInput, RuntimeActionRequestBinding,
        RuntimePermissionOption,
    },
    agent_profile::{AdapterKind, FrozenAgentRuntimeConfig},
    agent_runtime_adapter::{
        AdapterRuntimeProjection, AdapterRuntimeResolutionInput, AgentRuntimeAdapter,
        AgentRuntimeAdapterRegistry, McpProjectionCapability, SkillDiscoveryCapability,
    },
    builtin_tool_transport::BUILTIN_TOOL_CONTRACT_VERSION,
    command::canonical_json_digest,
    managed_process::{
        ManagedProcessLaunchSpec, ManagedProcessPurpose, ManagedStdinPolicy,
        ManagedWindowsArgvDialect,
    },
    mcp::McpServerDefinition,
    runtime_compaction_display::{
        RUNTIME_COMPACTION_DISPLAY_EVENT, RuntimeCompactionCompletionEvidence,
        RuntimeCompactionDisplayEvent, RuntimeCompactionDisplayPhase,
    },
    runtime_search_operation,
    storage_layout::ThreadOutputDirectory,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{Mutex, RwLock, mpsc, oneshot},
    time::timeout,
};

use crate::{
    builtin_tool_runtime::{BuiltinToolProcessConfig, BuiltinToolProcessConfigFactory},
    remote_process::{
        FrozenRemoteTarget, NonSecretEnvironment, RemoteArgument, RemoteBundleMaterialization,
        RemoteHostScope,
    },
    runtime_fleet::{
        AgentRuntimeFleetManager, FleetAcquireRequest, FleetReleaseDisposition,
        FleetReleaseOutcome, RuntimeCompatibilityKey, RuntimeProcessHost,
    },
    runtime_process::{
        RemoteRuntimeLaunch, RuntimeProcess, RuntimeStderr, RuntimeStdin, RuntimeStdout,
    },
};

#[path = "codex_hook_trust.rs"]
mod hook_trust;

#[derive(Debug)]
pub enum CodexIncoming {
    Message {
        host_instance_id: String,
        agent_run_id: String,
        execution_epoch: i64,
        message: Value,
    },
    Stderr {
        host_instance_id: String,
        agent_run_id: String,
        execution_epoch: i64,
        text: String,
    },
    Exited {
        host_instance_id: String,
        agent_run_id: String,
        execution_epoch: i64,
    },
    IngressBarrier {
        completion: oneshot::Sender<()>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum CodexRuntimeOwner {
    AgentRun {
        agent_run_id: String,
        execution_epoch: i64,
    },
}

impl CodexRuntimeOwner {
    fn message(&self, host_instance_id: &str, message: Value) -> CodexIncoming {
        match self {
            Self::AgentRun {
                agent_run_id,
                execution_epoch,
            } => CodexIncoming::Message {
                host_instance_id: host_instance_id.to_string(),
                agent_run_id: agent_run_id.clone(),
                execution_epoch: *execution_epoch,
                message,
            },
        }
    }

    fn stderr(&self, host_instance_id: &str, text: String) -> CodexIncoming {
        match self {
            Self::AgentRun {
                agent_run_id,
                execution_epoch,
            } => CodexIncoming::Stderr {
                host_instance_id: host_instance_id.to_string(),
                agent_run_id: agent_run_id.clone(),
                execution_epoch: *execution_epoch,
                text,
            },
        }
    }

    fn exited(&self, host_instance_id: &str) -> CodexIncoming {
        match self {
            Self::AgentRun {
                agent_run_id,
                execution_epoch,
            } => CodexIncoming::Exited {
                host_instance_id: host_instance_id.to_string(),
                agent_run_id: agent_run_id.clone(),
                execution_epoch: *execution_epoch,
            },
        }
    }

    fn agent_run_epoch(&self) -> Option<i64> {
        match self {
            Self::AgentRun {
                execution_epoch, ..
            } => Some(*execution_epoch),
        }
    }
}

/// A remote Host retains only the materialized source whose immutable
/// compatibility identity was admitted at launch. Per-Run bootstrap text and
/// tool authority are refreshed before the next native thread/turn request.
struct CodexRemoteHostIdentity {
    target: FrozenRemoteTarget,
    scope: RemoteHostScope,
    compatibility_digest: String,
    materialization: RemoteBundleMaterialization,
}

pub(crate) struct CodexHost {
    stdio_relay: Option<CodexStdioRelay>,
    initialized: tokio::sync::OnceCell<()>,
    credential_redactor: Option<loom_core::runtime_custom_api::CredentialRedactor>,
    host_instance_id: String,
    child: Mutex<RuntimeProcess>,
    stdin: Mutex<RuntimeStdin>,
    pending: Mutex<HashMap<u64, PendingRpc>>,
    next_id: AtomicU64,
    routes: CodexThreadRoutes,
    ingress_fence: Mutex<()>,
    incoming: mpsc::UnboundedSender<CodexIncoming>,
    alive: AtomicBool,
    /// Bounded, already-redacted tail of this child's own stderr. It is retained
    /// because `initialize` is the only request sent before any thread route
    /// exists, so the owner fan-out has nobody to deliver the child's only
    /// explanation to during the handshake.
    startup_stderr: Mutex<Vec<String>>,
    /// Joined once, bounded, when `initialize` fails: a fast stdout EOF must not
    /// replace the child's error line with an empty tail. Taking it only detaches
    /// an unconfirmed reader; it never blocks or prolongs startup.
    stderr_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    executable_path: PathBuf,
    #[cfg(windows)]
    windows_job_name: Option<String>,
    builtin_tools: Option<BuiltinToolProcessConfig>,
    remote: Option<CodexRemoteHostIdentity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodexIngressDisposition {
    Forward,
    DropCurrentDelta,
    DropRejectedDelta,
}

#[derive(Debug, Clone)]
struct CodexThreadRoute {
    owner: CodexRuntimeOwner,
    active_turn_id: Option<String>,
}

impl CodexThreadRoute {
    fn owner_for_message(&self, message_turn_id: Option<&str>) -> Option<CodexRuntimeOwner> {
        if message_turn_id.is_some() && self.active_turn_id.as_deref() != message_turn_id {
            None
        } else {
            Some(self.owner.clone())
        }
    }
}

#[derive(Default)]
struct CodexThreadRoutes {
    inner: RwLock<HashMap<String, CodexThreadRoute>>,
}

impl CodexThreadRoutes {
    async fn bind_thread(&self, thread_id: &str, owner: &CodexRuntimeOwner) -> Result<()> {
        let mut routes = self.inner.write().await;
        if let Some(existing) = routes.get(thread_id)
            && &existing.owner != owner
        {
            bail!("Codex Native Thread is already bound to another logical runtime");
        }
        routes.insert(
            thread_id.to_string(),
            CodexThreadRoute {
                owner: owner.clone(),
                active_turn_id: None,
            },
        );
        Ok(())
    }

    async fn activate_turn(
        &self,
        thread_id: &str,
        owner: &CodexRuntimeOwner,
        turn_id: &str,
    ) -> Result<()> {
        let mut routes = self.inner.write().await;
        let route = routes
            .get_mut(thread_id)
            .context("Codex Native Thread has no logical runtime binding")?;
        if &route.owner != owner
            || route
                .active_turn_id
                .as_deref()
                .is_some_and(|active| active != turn_id)
        {
            bail!("Codex Native Turn failed Host/Thread/Run fencing");
        }
        route.active_turn_id = Some(turn_id.to_string());
        Ok(())
    }

    async fn deactivate_turn(
        &self,
        thread_id: &str,
        owner: &CodexRuntimeOwner,
        completed_turn_id: Option<&str>,
    ) {
        let mut routes = self.inner.write().await;
        let Some(route) = routes.get_mut(thread_id) else {
            return;
        };
        if &route.owner == owner
            && (completed_turn_id.is_none() || route.active_turn_id.as_deref() == completed_turn_id)
        {
            route.active_turn_id = None;
        }
    }

    async fn active_turn(&self, thread_id: &str, owner: &CodexRuntimeOwner) -> Option<String> {
        self.inner
            .read()
            .await
            .get(thread_id)
            .filter(|route| &route.owner == owner)
            .and_then(|route| route.active_turn_id.clone())
    }

    async fn unbind_thread(&self, thread_id: &str, owner: &CodexRuntimeOwner) {
        let mut routes = self.inner.write().await;
        if routes.get(thread_id).map(|route| &route.owner) == Some(owner) {
            routes.remove(thread_id);
        }
    }

    async fn owners(&self) -> HashSet<CodexRuntimeOwner> {
        self.inner
            .read()
            .await
            .values()
            .map(|route| route.owner.clone())
            .collect()
    }

    async fn is_empty(&self) -> bool {
        self.inner.read().await.is_empty()
    }

    async fn ingress_route(
        &self,
        message: &Value,
    ) -> (CodexIngressDisposition, Option<CodexRuntimeOwner>) {
        let routes = self.inner.read().await;
        let disposition = codex_ingress_disposition(message, &routes);
        if disposition != CodexIngressDisposition::Forward {
            return (disposition, None);
        }
        let thread_id = message
            .pointer("/params/threadId")
            .and_then(Value::as_str)
            .or_else(|| message.pointer("/params/thread/id").and_then(Value::as_str));
        let turn_id = message
            .pointer("/params/turnId")
            .and_then(Value::as_str)
            .or_else(|| message.pointer("/params/turn/id").and_then(Value::as_str));
        let owner = thread_id
            .and_then(|thread_id| routes.get(thread_id))
            .and_then(|route| route.owner_for_message(turn_id));
        (disposition, owner)
    }
}

fn codex_ingress_disposition(
    message: &Value,
    routes: &HashMap<String, CodexThreadRoute>,
) -> CodexIngressDisposition {
    if message.get("id").is_some() {
        return CodexIngressDisposition::Forward;
    }
    match message.get("method").and_then(Value::as_str) {
        Some("command/exec/outputDelta") => CodexIngressDisposition::DropRejectedDelta,
        Some("item/commandExecution/outputDelta") => {
            let Some(thread_id) = message.pointer("/params/threadId").and_then(Value::as_str)
            else {
                return CodexIngressDisposition::DropRejectedDelta;
            };
            let Some(turn_id) = message.pointer("/params/turnId").and_then(Value::as_str) else {
                return CodexIngressDisposition::DropRejectedDelta;
            };
            if !message
                .pointer("/params/itemId")
                .and_then(Value::as_str)
                .is_some_and(|item_id| !item_id.trim().is_empty())
            {
                return CodexIngressDisposition::DropRejectedDelta;
            }
            if routes
                .get(thread_id)
                .is_some_and(|route| route.active_turn_id.as_deref() == Some(turn_id))
            {
                CodexIngressDisposition::DropCurrentDelta
            } else {
                CodexIngressDisposition::DropRejectedDelta
            }
        }
        _ => CodexIngressDisposition::Forward,
    }
}

async fn route_codex_stdout_ingress(
    host_instance_id: &str,
    routes: &CodexThreadRoutes,
    incoming: &mpsc::UnboundedSender<CodexIncoming>,
    message: Value,
) -> (CodexIngressDisposition, Option<Value>) {
    let request_id = message.get("id").cloned();
    let (disposition, owner) = routes.ingress_route(&message).await;
    match disposition {
        CodexIngressDisposition::DropCurrentDelta | CodexIngressDisposition::DropRejectedDelta => {
            (disposition, None)
        }
        CodexIngressDisposition::Forward => {
            if let Some(owner) = owner {
                let _ = incoming.send(owner.message(host_instance_id, message));
                (disposition, None)
            } else {
                (disposition, request_id)
            }
        }
    }
}

// Native protocol parsing stays unchanged; remote framing cannot retain an
// unbounded line across otherwise bounded pipe frames.
const MAX_REMOTE_CODEX_LINE_BYTES: usize = 8 * 1024 * 1024;

/// Handshake diagnostics only. Bounded on both axes so a noisy child can never
/// grow a Core error message or a retained buffer without limit.
const STARTUP_STDERR_LINES: usize = 4;
const STARTUP_STDERR_LINE_BYTES: usize = 300;
const STARTUP_STDERR_SETTLE: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteCodexLineFailure {
    OverBudget,
    InvalidUtf8,
}
impl std::fmt::Display for RemoteCodexLineFailure {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str(match self {
            Self::OverBudget => "Codex remote protocol line exceeds 8 MiB",
            Self::InvalidUtf8 => "Codex remote protocol is not UTF-8",
        })
    }
}
impl std::error::Error for RemoteCodexLineFailure {}

/// Drop the remainder of one oversized diagnostic line without retaining it.
/// stdout remains strict: it cannot skip a corrupt native protocol message.
async fn discard_remote_codex_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<bool> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(false);
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        reader.consume(count);
        if newline.is_some() {
            return Ok(true);
        }
    }
}

async fn read_codex_protocol_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    remote: bool,
) -> std::io::Result<Option<String>> {
    if !remote {
        return reader.lines().next_line().await;
    }
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if bytes.is_empty() {
                return Ok(None);
            }
            break;
        }
        let count = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(available.len(), |index| index + 1);
        if bytes.len().saturating_add(count) > MAX_REMOTE_CODEX_LINE_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                RemoteCodexLineFailure::OverBudget,
            ));
        }
        let complete = available[count - 1] == b'\n';
        bytes.extend_from_slice(&available[..count]);
        reader.consume(count);
        if complete {
            break;
        }
    }
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
    }
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    String::from_utf8(bytes).map(Some).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            RemoteCodexLineFailure::InvalidUtf8,
        )
    })
}

/// One retained stderr line, capped without splitting a codepoint. The marker
/// keeps a truncated line honest instead of looking like a complete message.
fn bounded_startup_line(text: &str) -> String {
    if text.len() <= STARTUP_STDERR_LINE_BYTES {
        return text.to_owned();
    }
    let mut end = STARTUP_STDERR_LINE_BYTES - 1;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut bounded = text[..end].to_owned();
    bounded.push('~');
    bounded
}

struct PendingRpc {
    sender: oneshot::Sender<std::result::Result<Value, CodexRpcFailure>>,
    turn_activation: Option<(String, CodexRuntimeOwner)>,
}

#[derive(Debug, Clone)]
enum CodexRpcFailure {
    Native { code: Option<i64>, message: String },
    Transport(String),
}

// Shared by the real Host and its temporary no-input capability check.
pub(crate) fn authentication_available_from_account(account: &Value) -> bool {
    account.get("account").is_some_and(Value::is_object)
        || account.get("requiresOpenaiAuth").and_then(Value::as_bool) == Some(false)
}

/// Linux execve relay: Core still owns the app-server's stdio, process group, RPC
/// admission, provider session and turn. No new scheduler, grant or prompt wrapper.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CodexStdioRelay {
    node: PathBuf,
    script: PathBuf,
    executable: PathBuf,
    digest: String,
}

impl CodexStdioRelay {
    pub(crate) fn prepare(
        config: &loom_core::cospan_adapter::CospanRuntimeConfig,
        runtime: &FrozenAgentRuntimeConfig,
        workspace: &Path,
    ) -> Result<Self> {
        anyhow::ensure!(
            cfg!(target_os = "linux") && runtime.adapter_kind == AdapterKind::CodexCli,
            "cospan_native_stdio_unavailable"
        );
        let root = workspace.canonicalize()?;
        let trusted = |file: &Path| -> Result<PathBuf> {
            anyhow::ensure!(file.is_absolute(), "relative relay path");
            let path = file.canonicalize()?;
            anyhow::ensure!(
                path.is_file() && !path.starts_with(&root),
                "relay path inside workspace or not a file"
            );
            Ok(path)
        };
        let entry = trusted(&config.entry)?;
        anyhow::ensure!(
            entry.ends_with("bin/cospan.mjs"),
            "invalid cospan distribution layout"
        );
        let dist = entry
            .parent()
            .and_then(Path::parent)
            .context("invalid cospan distribution")?;
        let script_path = dist.join("src/native-stdio.mjs");
        let script = trusted(&script_path)?;
        anyhow::ensure!(script == script_path, "redirected cospan relay script");
        let digest = runtime
            .executable_fingerprint
            .strip_prefix("sha256:")
            .context("unsupported frozen executable fingerprint")?;
        anyhow::ensure!(
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "invalid executable fingerprint"
        );
        Ok(Self {
            node: trusted(&config.node)?,
            script,
            executable: trusted(Path::new(&runtime.executable_path))?,
            digest: digest.into(),
        })
    }

    pub(crate) fn compatibility(&self, native: &str) -> Result<String> {
        canonical_json_digest(
            &json!({"transport":"cospan-native-stdio:v1","node":self.node,"script":self.script,"native":native,"executable":self.executable,"digest":self.digest}),
        )
    }

    fn configure(&self, command: &mut Command) {
        command
            .arg(&self.script)
            .arg("codex")
            .arg(&self.executable)
            .arg(&self.digest)
            .arg("builtin");
    }

    fn validate_environment(spec: &ManagedProcessLaunchSpec) -> Result<()> {
        for key in spec.environment().keys() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            // Refuse instead of deleting or exposing the value. Inspect the final
            // captured env after the member overlay and the Core-owned lease paths.
            anyhow::ensure!(
                !["NODE_", "LD_", "DYLD_", "OPENSSL_", "UV_", "MALLOC_"]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
                    && !matches!(
                        name.as_str(),
                        "GLIBC_TUNABLES"
                            | "GCONV_PATH"
                            | "ICU_DATA"
                            | "SSLKEYLOGFILE"
                            | "TZDIR"
                            | "LOCPATH"
                            | "GETCONF_DIR"
                            | "HOSTALIASES"
                            | "RESOLV_HOST_CONF"
                            | "NLSPATH"
                    ),
                "cospan relay refuses native loader or Node startup overrides"
            );
        }
        Ok(())
    }
}

impl CodexHost {
    async fn spawn_uninitialized(
        codex_path: &Path,
        cwd: &Path,
        incoming: mpsc::UnboundedSender<CodexIncoming>,
        builtin_tools: Option<BuiltinToolProcessConfig>,
        custom_api: Option<loom_core::runtime_custom_api::CustomApiSnapshot>,
        environment: Option<loom_core::member_environment::LaunchEnvironment>,
        relay: Option<CodexStdioRelay>,
    ) -> Result<Arc<Self>> {
        loom_core::runtime_discovery::with_launch_environment(
            environment.clone(),
            Self::spawn_in_environment(
                codex_path,
                cwd,
                incoming,
                builtin_tools,
                custom_api,
                environment,
                relay,
            ),
        )
        .await
    }

    async fn spawn_in_environment(
        codex_path: &Path,
        cwd: &Path,
        incoming: mpsc::UnboundedSender<CodexIncoming>,
        builtin_tools: Option<BuiltinToolProcessConfig>,
        custom_api: Option<loom_core::runtime_custom_api::CustomApiSnapshot>,
        environment: Option<loom_core::member_environment::LaunchEnvironment>,
        relay: Option<CodexStdioRelay>,
    ) -> Result<Arc<Self>> {
        let mut command = Command::new(relay.as_ref().map_or(codex_path, |r| r.node.as_path()));
        loom_core::runtime_discovery::configure_runtime_command(
            loom_core::agent_profile::AdapterKind::CodexCli,
            &mut command,
        );
        if let Some(environment) = &environment {
            environment.apply(&mut command)?;
        }
        if let Some(api) = &custom_api {
            api.assert_current()?;
        }
        if let Some(config) = &builtin_tools {
            config.configure_command(&mut command)?;
            // Keep the Host's Run-bound CLI PATH. A second login initialization
            // can put a different installed loom ahead of this process's CLI.
            if relay.is_none() {
                command.args(["-c", "allow_login_shell=false"]);
            }
        }
        if let Some(relay) = &relay {
            anyhow::ensure!(
                builtin_tools.is_some(),
                "managed Codex host requires leased built-ins"
            );
            relay.configure(&mut command);
        } else {
            command.args([
                "-c",
                "features.shell_snapshot=false",
                "-c",
                "features.memories=false",
                "-c",
                "memories.generate_memories=false",
                "-c",
                "memories.use_memories=false",
                "app-server",
                "--listen",
                "stdio://",
            ]);
        }
        command.current_dir(cwd);
        let spec = ManagedProcessLaunchSpec::capture(
            &command,
            ManagedProcessPurpose::RuntimeHost,
            ManagedStdinPolicy::Piped,
            ManagedWindowsArgvDialect::MicrosoftCrt,
            "runtime-host:codex-cli",
        )?;
        if relay.is_some() {
            CodexStdioRelay::validate_environment(&spec)?;
        }
        let child = RuntimeProcess::spawn(spec)
            .with_context(|| format!("failed to start {} app-server", codex_path.display()))?;
        let redactor = environment
            .as_ref()
            .map(|env| env.redactor())
            .unwrap_or_else(|| {
                loom_core::runtime_custom_api::CredentialRedactor::from_values(vec![])
            })
            .extend(
                custom_api
                    .as_ref()
                    .and_then(|api| api.redactor().ok())
                    .unwrap_or_else(|| {
                        loom_core::runtime_custom_api::CredentialRedactor::from_values(vec![])
                    }),
            );
        Self::from_process(
            child,
            codex_path.to_path_buf(),
            incoming,
            builtin_tools,
            Some(redactor),
            None,
            relay,
        )
        .await
    }

    async fn spawn_remote(
        remote: RemoteRuntimeLaunch,
        builtin_tools: BuiltinToolProcessConfig,
        compatibility_digest: String,
        incoming: mpsc::UnboundedSender<CodexIncoming>,
    ) -> Result<Arc<Self>> {
        anyhow::ensure!(
            builtin_tools.remote_process_key() == Some(&remote.frozen.key),
            "remote_codex_builtin_scope"
        );
        let arguments = [
            "-c",
            "allow_login_shell=false",
            "-c",
            "features.shell_snapshot=false",
            "-c",
            "features.memories=false",
            "-c",
            "memories.generate_memories=false",
            "-c",
            "memories.use_memories=false",
            "app-server",
            "--listen",
            "stdio://",
        ]
        .into_iter()
        .map(|value| RemoteArgument::Literal {
            value: value.to_string(),
        })
        .collect();
        // B owns native provider credentials and environment. This branch never
        // resolves A's environment, configures a local Command or probes B paths.
        let child = remote
            .spawn(arguments, NonSecretEnvironment::default())
            .await?;
        let materialization = child
            .bundle_materialization()
            .context("remote_codex_materialization_required")?
            .clone();
        let identity = CodexRemoteHostIdentity {
            target: remote.frozen.target.clone(),
            scope: remote.frozen.host_scope.clone(),
            compatibility_digest,
            materialization,
        };
        Self::from_process(
            child,
            PathBuf::from(&remote.frozen.target.program),
            incoming,
            Some(builtin_tools),
            None,
            Some(identity),
            None,
        )
        .await
    }

    async fn from_process(
        mut child: RuntimeProcess,
        executable_path: PathBuf,
        incoming: mpsc::UnboundedSender<CodexIncoming>,
        builtin_tools: Option<BuiltinToolProcessConfig>,
        credential_redactor: Option<loom_core::runtime_custom_api::CredentialRedactor>,
        remote: Option<CodexRemoteHostIdentity>,
        stdio_relay: Option<CodexStdioRelay>,
    ) -> Result<Arc<Self>> {
        let streams = (child.take_stdin(), child.take_stdout(), child.take_stderr());
        let (Some(stdin), Some(stdout), Some(stderr)) = streams else {
            let cleanup = child.confirm_remote_cleanup(Duration::from_secs(4));
            let _ = child.force_terminate_tree();
            drop(child);
            let _ = cleanup.await;
            bail!("Codex app-server streams were unavailable");
        };
        let host = Arc::new(Self {
            stdio_relay,
            initialized: tokio::sync::OnceCell::new(),
            credential_redactor,
            host_instance_id: uuid::Uuid::new_v4().to_string(),
            #[cfg(windows)]
            windows_job_name: child.windows_job_name().map(str::to_owned),
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            routes: CodexThreadRoutes::default(),
            ingress_fence: Mutex::new(()),
            incoming,
            alive: AtomicBool::new(true),
            startup_stderr: Mutex::new(Vec::new()),
            stderr_task: Mutex::new(None),
            executable_path,
            builtin_tools,
            remote,
        });
        Self::spawn_stdout_reader(host.clone(), stdout);
        let stderr_task = Self::spawn_stderr_reader(host.clone(), stderr);
        *host.stderr_task.lock().await = Some(stderr_task);
        Ok(host)
    }

    fn validate_remote_identity(
        &self,
        remote: &RemoteRuntimeLaunch,
        compatibility_digest: &str,
    ) -> Result<()> {
        let identity = self.remote.as_ref().context("remote_codex_host_required")?;
        anyhow::ensure!(
            identity.target == remote.frozen.target
                && identity.scope == remote.frozen.host_scope
                && identity.compatibility_digest == compatibility_digest,
            "remote_codex_host_source_mismatch"
        );
        Ok(())
    }

    pub(crate) fn is_remote(&self) -> bool {
        self.remote.is_some()
    }

    async fn clear_remote_owner(&self) -> Result<()> {
        let pending = { self.child.lock().await.bind_remote_owner(None, false) };
        pending.await
    }

    async fn initialize(&self) -> Result<()> {
        self.initialized.get_or_try_init(|| async {
            if let Err(error) = self.rpc("initialize", json!({
                "clientInfo": {"name": "loom", "title": "LOOM", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true}
            })).await {
                // Only this request is sent before any thread route exists, so it
                // is the only failure whose stderr fan-out had no owner. The
                // original chain stays intact; the bounded retained tail is
                // appended to this message only, never to other RPC failures.
                let suffix = self.startup_stderr_suffix().await;
                return Err(error.context(format!("Codex app-server initialize failed{suffix}")));
            }
            self.notify("initialized", json!({})).await
                .context("Codex app-server initialized notification failed")?;
            Ok::<_, anyhow::Error>(())
        }).await?;
        Ok(())
    }

    fn spawn_stdout_reader(host: Arc<Self>, stdout: RuntimeStdout) {
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            loop {
                match read_codex_protocol_line(&mut reader, host.is_remote()).await {
                    Ok(Some(line)) if !line.trim().is_empty() => {
                        let message = match serde_json::from_str::<Value>(&line) {
                            Ok(message) => message,
                            Err(error) => {
                                host.broadcast_stderr(format!(
                                    "invalid app-server JSON: {error}: {line}"
                                ))
                                .await;
                                continue;
                            }
                        };
                        // Keep routing and queue insertion atomic with cancellation's
                        // unbind + ingress barrier. Otherwise cancellation could enqueue
                        // its barrier after routing selected an owner but before this
                        // message reached Core's Evidence queue.
                        let _ingress_fence = host.ingress_fence.lock().await;
                        let is_response = message.get("method").is_none()
                            && message.get("id").and_then(Value::as_u64).is_some();
                        if is_response {
                            let id = message["id"].as_u64().expect("checked above");
                            if let Some(pending) = host.pending.lock().await.remove(&id) {
                                let mut response = if let Some(error) = message.get("error") {
                                    Err(CodexRpcFailure::Native {
                                        code: error.get("code").and_then(Value::as_i64),
                                        message: host.redact_text(
                                            error
                                                .get("message")
                                                .and_then(Value::as_str)
                                                .unwrap_or("Codex request failed"),
                                        ),
                                    })
                                } else {
                                    Ok(message.get("result").cloned().unwrap_or(Value::Null))
                                };
                                if let (Ok(result), Some((thread_id, owner))) =
                                    (response.clone(), pending.turn_activation)
                                {
                                    response =
                                        match result.pointer("/turn/id").and_then(Value::as_str) {
                                            Some(turn_id) => host
                                                .activate_turn(&thread_id, &owner, turn_id)
                                                .await
                                                .map(|_| result)
                                                .map_err(|error| {
                                                    CodexRpcFailure::Transport(error.to_string())
                                                }),
                                            None => Err(CodexRpcFailure::Transport(
                                                "Codex turn response did not include turn.id"
                                                    .to_string(),
                                            )),
                                        };
                                }
                                let _ = pending.sender.send(response);
                            }
                            continue;
                        }
                        let (disposition, unrouted_request_id) = route_codex_stdout_ingress(
                            &host.host_instance_id,
                            &host.routes,
                            &host.incoming,
                            message,
                        )
                        .await;
                        match disposition {
                            CodexIngressDisposition::DropCurrentDelta
                            | CodexIngressDisposition::DropRejectedDelta => continue,
                            CodexIngressDisposition::Forward => {}
                        }
                        if let Some(id) = unrouted_request_id {
                            let _ = host
                                .send(json!({
                                    "id": id,
                                    "error": {
                                        "code": -32601,
                                        "message": "LOOM has no active Native Thread binding for this request"
                                    }
                                }))
                                .await;
                        }
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(error) => {
                        host.broadcast_stderr(format!("app-server stdout failed: {error}"))
                            .await;
                        break;
                    }
                }
            }
            host.alive.store(false, Ordering::Release);
            for (_, pending) in host.pending.lock().await.drain() {
                let _ = pending.sender.send(Err(CodexRpcFailure::Transport(
                    "Codex app-server exited".to_string(),
                )));
            }
            let owners = host.owners().await;
            for owner in owners {
                let _ = host.incoming.send(owner.exited(&host.host_instance_id));
            }
        });
    }

    fn spawn_stderr_reader(host: Arc<Self>, stderr: RuntimeStderr) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            loop {
                match read_codex_protocol_line(&mut reader, host.is_remote()).await {
                    Ok(Some(line)) => {
                        if !line.trim().is_empty() {
                            host.observe_stderr(line).await;
                        }
                    }
                    Ok(None) => break,
                    Err(error) if host.is_remote() => {
                        let failure = error
                            .get_ref()
                            .and_then(|inner| inner.downcast_ref::<RemoteCodexLineFailure>())
                            .copied();
                        match failure {
                            Some(RemoteCodexLineFailure::OverBudget) => {
                                host.broadcast_stderr(
                                    "A remote Codex stderr line exceeded 8 MiB and was omitted."
                                        .into(),
                                )
                                .await;
                                if !discard_remote_codex_line(&mut reader)
                                    .await
                                    .unwrap_or(false)
                                {
                                    break;
                                }
                            }
                            Some(RemoteCodexLineFailure::InvalidUtf8) => {
                                host.broadcast_stderr(
                                    "A remote Codex stderr line was not UTF-8 and was omitted."
                                        .into(),
                                )
                                .await;
                            }
                            None => {
                                host.broadcast_stderr(format!(
                                    "Remote Codex stderr transport failed: {}",
                                    error.kind()
                                ))
                                .await;
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    }

    async fn bind_thread(&self, thread_id: &str, owner: &CodexRuntimeOwner) -> Result<()> {
        self.routes.bind_thread(thread_id, owner).await
    }

    async fn activate_turn(
        &self,
        thread_id: &str,
        owner: &CodexRuntimeOwner,
        turn_id: &str,
    ) -> Result<()> {
        self.routes.activate_turn(thread_id, owner, turn_id).await
    }

    async fn deactivate_turn(
        &self,
        thread_id: &str,
        owner: &CodexRuntimeOwner,
        completed_turn_id: Option<&str>,
    ) {
        self.routes
            .deactivate_turn(thread_id, owner, completed_turn_id)
            .await;
    }

    async fn active_turn(&self, thread_id: &str, owner: &CodexRuntimeOwner) -> Option<String> {
        self.routes.active_turn(thread_id, owner).await
    }

    async fn unbind_thread(&self, thread_id: &str, owner: &CodexRuntimeOwner) {
        self.routes.unbind_thread(thread_id, owner).await;
    }

    async fn unbind_thread_and_flush_ingress(
        &self,
        thread_id: Option<&str>,
        owner: &CodexRuntimeOwner,
    ) -> bool {
        let completion = {
            let _ingress_fence = self.ingress_fence.lock().await;
            if let Some(thread_id) = thread_id {
                self.routes.unbind_thread(thread_id, owner).await;
            }
            let (completion, flushed) = oneshot::channel();
            if self
                .incoming
                .send(CodexIncoming::IngressBarrier { completion })
                .is_err()
            {
                return false;
            }
            flushed
        };
        completion.await.is_ok()
    }

    async fn owners(&self) -> HashSet<CodexRuntimeOwner> {
        self.routes.owners().await
    }

    async fn broadcast_stderr(&self, text: String) {
        let text = self.redact_text(&text);
        for owner in self.owners().await {
            let _ = self
                .incoming
                .send(owner.stderr(&self.host_instance_id, text.clone()));
        }
    }

    /// Retain the same line the fan-out delivers, redacted at capture time and
    /// bounded, so a later `initialize` failure can report it.
    async fn observe_stderr(&self, line: String) {
        let retained = bounded_startup_line(&self.redact_text(&line));
        {
            let mut tail = self.startup_stderr.lock().await;
            if tail.len() >= STARTUP_STDERR_LINES {
                tail.remove(0);
            }
            tail.push(retained);
        }
        self.broadcast_stderr(line).await;
    }

    async fn settle_startup_stderr(&self) {
        let task = self.stderr_task.lock().await.take();
        if let Some(mut task) = task {
            let _ = timeout(STARTUP_STDERR_SETTLE, &mut task).await;
        }
    }

    async fn startup_stderr_suffix(&self) -> String {
        self.settle_startup_stderr().await;
        let tail = self.startup_stderr.lock().await;
        if tail.is_empty() {
            return String::new();
        }
        format!("; child stderr: {}", tail.join(" | "))
    }

    fn redact_text(&self, text: &str) -> String {
        self.credential_redactor
            .as_ref()
            .map_or_else(|| text.to_owned(), |redactor| redactor.text(text))
    }

    pub(crate) fn host_instance_id(&self) -> &str {
        &self.host_instance_id
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        self.child.try_lock().ok().and_then(|child| child.id())
    }

    pub(crate) fn executable_path(&self) -> &Path {
        &self.executable_path
    }

    #[cfg(windows)]
    pub(crate) fn windows_job_name(&self) -> Option<&str> {
        self.windows_job_name.as_deref()
    }

    pub(crate) fn builtin_tool_process_config(&self) -> Option<&BuiltinToolProcessConfig> {
        self.builtin_tools.as_ref()
    }

    pub(crate) fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    pub(crate) async fn is_quiescent(&self) -> bool {
        self.is_alive() && self.pending.lock().await.is_empty() && self.routes.is_empty().await
    }

    #[allow(clippy::needless_bool)]
    pub(crate) async fn force_reap_until(&self, deadline: tokio::time::Instant) -> bool {
        self.alive.store(false, Ordering::Release);
        let Ok(mut child) = tokio::time::timeout_at(deadline, self.child.lock()).await else {
            return false;
        };
        if child.is_remote() {
            let pending = child.confirm_remote_cleanup(
                deadline.saturating_duration_since(tokio::time::Instant::now()),
            );
            drop(child);
            return matches!(tokio::time::timeout_at(deadline, pending).await, Ok(Ok(())));
        }
        // Keep the local OS future typed as ManagedProcess. Borrowing the
        // entire RuntimeProcess enum here would require its remote single-owner
        // IO to be Sync, even though the remote branch already returned.
        let child = match &mut *child {
            RuntimeProcess::Local(child) => child,
            RuntimeProcess::Remote(_) => return false,
        };
        let _ = child.force_terminate_tree();
        if !matches!(
            tokio::time::timeout_at(deadline, child.wait()).await,
            Ok(Ok(_))
        ) {
            return false;
        }
        #[cfg(windows)]
        {
            let mut query_failure_logged = false;
            tokio::time::timeout_at(deadline, async {
                loop {
                    match child.tree_is_empty() {
                        Ok(true) => return true,
                        Ok(false) => {}
                        Err(error) if !query_failure_logged => {
                            eprintln!("Codex Job accounting query failed; retrying: {error}");
                            query_failure_logged = true;
                        }
                        Err(_) => {}
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap_or(false)
        }
        #[cfg(not(windows))]
        {
            true
        }
    }

    pub(crate) async fn shutdown_and_reap(&self) {
        self.alive.store(false, Ordering::Release);
        let mut child = self.child.lock().await;
        if child.is_remote() {
            let pending = child.confirm_remote_cleanup(Duration::from_secs(4));
            drop(child);
            let _ = pending.await;
            return;
        }
        let _ = child.request_graceful_termination();
        if timeout(Duration::from_secs(3), child.wait()).await.is_err() {
            let _ = child.force_terminate_tree();
            let _ = timeout(Duration::from_secs(1), child.wait()).await;
        }
        let _ = child.force_terminate_tree();
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value> {
        self.rpc_inner(method, params, None).await
    }

    async fn rpc_start_turn(
        &self,
        thread_id: &str,
        owner: &CodexRuntimeOwner,
        params: Value,
    ) -> Result<Value> {
        self.rpc_inner(
            "turn/start",
            params,
            Some((thread_id.to_string(), owner.clone())),
        )
        .await
    }

    async fn rpc_inner(
        &self,
        method: &str,
        params: Value,
        turn_activation: Option<(String, CodexRuntimeOwner)>,
    ) -> Result<Value> {
        if !self.is_alive() {
            bail!("Codex app-server Host is not alive");
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().await.insert(
            id,
            PendingRpc {
                sender,
                turn_activation,
            },
        );
        if let Err(error) = self
            .send(json!({"method": method, "id": id, "params": params}))
            .await
        {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        let response = timeout(Duration::from_secs(45), receiver)
            .await
            .with_context(|| format!("Codex request timed out: {method}"))?
            .with_context(|| format!("Codex response channel closed: {method}"))?;
        response.map_err(|failure| match failure {
            CodexRpcFailure::Native { code, message } => CodexResponseError {
                method: method.to_owned(),
                code,
                message,
            }
            .into(),
            CodexRpcFailure::Transport(message) => anyhow::anyhow!(message),
        })
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.send(json!({"method": method, "params": params})).await
    }

    async fn send(&self, message: Value) -> Result<()> {
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(serde_json::to_string(&message)?.as_bytes())
            .await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await?;
        Ok(())
    }
}

#[derive(Debug)]
pub(crate) struct CodexResponseError {
    method: String,
    code: Option<i64>,
    message: String,
}

impl CodexResponseError {
    pub(crate) fn input_was_not_accepted(&self) -> bool {
        // Target/method/parameter rejection is positive non-delivery evidence.
        // Internal errors, missing codes and transport loss remain ambiguous.
        self.method == "turn/steer" && matches!(self.code, Some(-32600 | -32601 | -32602))
    }
}

impl std::fmt::Display for CodexResponseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.method, self.message)
    }
}
impl std::error::Error for CodexResponseError {}

pub struct CodexRuntime {
    owner: CodexRuntimeOwner,
    camp_id: Option<String>,
    host: Arc<CodexHost>,
    thread_id: RwLock<Option<String>>,
    observed_model_id: RwLock<Option<String>>,
    native_fast_default: RwLock<Option<bool>>,
    action_items: Mutex<HashMap<String, Value>>,
    streamed_agent_text: Mutex<String>,
    completed_agent_message: RwLock<Option<String>>,
    latest_turn_diff: RwLock<Option<CodexTurnDiffSnapshot>>,
}

#[derive(Debug, Clone)]
struct CodexTurnDiffSnapshot {
    turn_id: String,
    diff: String,
}

pub(crate) use loom_core::agent_runtime_adapter::LiveModelValidationError as CodexLiveModelValidationError;

struct CodexThreadStartOptions<'a> {
    developer_instructions: Option<&'a str>,
    sandbox: &'a str,
    approval_policy: &'a str,
    model: Option<&'a str>,
    config: Option<Value>,
    runtime_workspace_roots: Option<Vec<String>>,
    ephemeral: bool,
}

pub struct CodexAgentThreadOptions<'a> {
    pub existing_thread_id: Option<&'a str>,
    pub developer_instructions: Option<&'a str>,
    pub sandbox_mode: &'a str,
    pub approval_policy: &'a str,
    pub model: Option<&'a str>,
    pub attachment_access_root: &'a Path,
    pub external_mcp_servers: &'a BTreeMap<String, McpServerDefinition>,
}

pub(crate) struct CodexRemoteAgentThreadOptions<'a> {
    pub existing_thread_id: Option<&'a str>,
    pub sandbox_mode: &'a str,
    pub approval_policy: &'a str,
    pub model: Option<&'a str>,
    pub external_mcp_servers: &'a BTreeMap<String, McpServerDefinition>,
}

impl CodexRuntime {
    pub(crate) async fn bind_remote_owner(
        &self,
        remote: &RemoteRuntimeLaunch,
        compatibility_digest: &str,
    ) -> Result<()> {
        self.host
            .validate_remote_identity(remote, compatibility_digest)?;
        let CodexRuntimeOwner::AgentRun {
            agent_run_id,
            execution_epoch,
        } = &self.owner;
        anyhow::ensure!(
            remote.frozen.initial_owner.agent_run_id == *agent_run_id
                && i64::try_from(remote.frozen.initial_owner.execution_epoch).ok()
                    == Some(*execution_epoch)
                && self
                    .host
                    .builtin_tool_process_config()
                    .and_then(|config| config.remote_process_key())
                    == Some(&remote.frozen.key),
            "remote_codex_owner_scope"
        );
        let pending = {
            let child = self.host.child.lock().await;
            anyhow::ensure!(
                child.remote_key() == Some(&remote.frozen.key),
                "remote_codex_process_scope"
            );
            child.bind_remote_owner(
                Some(remote.frozen.initial_owner.clone()),
                self.host
                    .builtin_tool_process_config()
                    .context("remote_codex_builtin_required")?
                    .tasks_enabled(),
            )
        };
        pending.await
    }

    pub(crate) fn remote_bundle_materialization(&self) -> Option<&RemoteBundleMaterialization> {
        self.host
            .remote
            .as_ref()
            .map(|identity| &identity.materialization)
    }

    pub(crate) async fn start_or_resume_remote_agent_thread(
        &self,
        remote: &RemoteRuntimeLaunch,
        compatibility_digest: &str,
        options: CodexRemoteAgentThreadOptions<'_>,
    ) -> Result<String> {
        self.host
            .validate_remote_identity(remote, compatibility_digest)?;
        let CodexRuntimeOwner::AgentRun {
            agent_run_id,
            execution_epoch,
        } = &self.owner;
        anyhow::ensure!(
            remote.frozen.initial_owner.agent_run_id == *agent_run_id
                && i64::try_from(remote.frozen.initial_owner.execution_epoch).ok()
                    == Some(*execution_epoch)
                && self
                    .host
                    .builtin_tool_process_config()
                    .and_then(|config| config.remote_process_key())
                    == Some(&remote.frozen.key),
            "remote_codex_thread_owner_scope"
        );
        {
            let child = self.host.child.lock().await;
            let receipt = match &*child {
                RuntimeProcess::Remote(process) => process.owner_receipt()?,
                RuntimeProcess::Local(_) => None,
            }
            .context("remote_codex_thread_owner_unbound")?;
            anyhow::ensure!(
                receipt.owner.as_ref() == Some(&remote.frozen.initial_owner)
                    && receipt.builtin_tasks_enabled
                        == self
                            .host
                            .builtin_tool_process_config()
                            .context("remote_codex_builtin_required")?
                            .tasks_enabled()
                    && receipt.input_boundary_written,
                "remote_codex_thread_owner_unbound"
            );
        }
        let bundle = remote
            .frozen
            .bundle
            .as_ref()
            .context("remote_codex_bundle_required")?;
        let bootstrap = bundle
            .files
            .iter()
            .find(|file| {
                file.artifact == loom_protocol::run_bundle::BundleArtifact::BootstrapPrompt
            })
            .context("remote_codex_bootstrap_required")?;
        let bytes = loom_protocol::run_bundle::decode_file(bootstrap)
            .map_err(|_| anyhow::anyhow!("remote_codex_bootstrap_invalid"))?;
        let frozen_text = std::str::from_utf8(&bytes).context("remote_codex_bootstrap_invalid")?;
        // On a warm Host only the identical source identity can reuse its
        // already-verified files. A new Run's complete frozen instructions are
        // sent on thread/start or thread/resume; an old receipt is not relabeled
        // as proof that a different bundle ID was newly materialized.
        let materialized = self
            .remote_bundle_materialization()
            .context("remote_codex_materialization_required")?;
        let instructions = loom_protocol::run_bundle::relocate_skill_roots(
            frozen_text,
            bundle.source_skill_root.as_deref(),
            &materialized.skill_root,
            bundle,
        )
        .map_err(|_| anyhow::anyhow!("remote_codex_skill_relocation_failed"))?;
        let cwd = Path::new(&remote.frozen.target.workspace_root);
        let mut start = CodexThreadStartOptions {
            developer_instructions: Some(&instructions),
            sandbox: options.sandbox_mode,
            approval_policy: options.approval_policy,
            model: options.model.filter(|model| *model != "default"),
            config: if options.external_mcp_servers.is_empty() {
                None
            } else {
                // Remote only: the frozen definition's whole-value reference is
                // rewritten into the native passthrough forms above.
                Some(codex_remote_mcp_session_config(
                    options.external_mcp_servers,
                )?)
            },
            runtime_workspace_roots: Some(vec![remote.frozen.target.workspace_root.clone()]),
            ephemeral: false,
        };
        let Some(grant) = remote.frozen.codex_hook_grant.as_ref() else {
            // The no-hook RPC sequence and serialized native request are unchanged.
            return self
                .start_or_resume_thread_with_config(cwd, options.existing_thread_id, start)
                .await;
        };
        let result = async {
            let config = self
                .rpc(
                    "config/read",
                    json!({
                        "cwd": remote.frozen.target.workspace_root, "includeLayers": true,
                    }),
                )
                .await
                .map_err(|_| anyhow::anyhow!("codex_hook_config_unavailable"))?;
            let listed = self
                .rpc(
                    "hooks/list",
                    json!({
                        "cwds": [remote.frozen.target.workspace_root],
                    }),
                )
                .await
                .map_err(|_| anyhow::anyhow!("codex_hook_list_unavailable"))?;
            let trust = hook_trust::NativeHookTrust::prepare(
                bundle,
                grant,
                &remote.frozen.target.workspace_root,
                &remote.frozen.target.program,
                &config,
                &listed,
            )?;
            start.config = Some(trust.merge_thread_config(start.config.take())?);
            self.start_or_resume_thread_verified(
                cwd,
                options.existing_thread_id,
                start,
                Some(&trust),
            )
            .await
        }
        .await;
        if result.is_err() {
            // A failed native trust/policy proof must not return this Host to the
            // warm pool. A timeout retains the transport's existing unknown
            // cleanup evidence; it is never reported as a positive tree receipt.
            self.host.alive.store(false, Ordering::Release);
            if !self
                .host
                .force_reap_until(tokio::time::Instant::now() + Duration::from_secs(4))
                .await
            {
                return result.context("codex_hook_cleanup_unknown");
            }
        }
        result
    }

    pub(crate) fn redact_output(&self, value: &Value) -> Value {
        self.host
            .credential_redactor
            .as_ref()
            .map_or_else(|| value.clone(), |redactor| redactor.redacted_value(value))
    }

    pub(crate) fn redact_text(&self, text: &str) -> String {
        self.host.redact_text(text)
    }

    /// Private reasoning is only stored through the display scrubber this Host owns.
    pub(crate) fn credential_redactor(
        &self,
    ) -> Option<&loom_core::runtime_custom_api::CredentialRedactor> {
        self.host.credential_redactor.as_ref()
    }

    fn from_host(
        owner: CodexRuntimeOwner,
        camp_id: Option<String>,
        host: Arc<CodexHost>,
    ) -> Arc<Self> {
        Arc::new(Self {
            owner,
            camp_id,
            host,
            thread_id: RwLock::new(None),
            observed_model_id: RwLock::new(None),
            native_fast_default: RwLock::new(None),
            action_items: Mutex::new(HashMap::new()),
            streamed_agent_text: Mutex::new(String::new()),
            completed_agent_message: RwLock::new(None),
            latest_turn_diff: RwLock::new(None),
        })
    }

    pub async fn start_or_resume_agent_thread(
        &self,
        cwd: &Path,
        options: CodexAgentThreadOptions<'_>,
    ) -> Result<String> {
        let run_tmp = self
            .host
            .builtin_tool_process_config()
            .context("Codex Runtime has no Built-in Tool Run tmp")?
            .run_tmp();
        self.start_or_resume_thread_with_config(
            cwd,
            options.existing_thread_id,
            CodexThreadStartOptions {
                developer_instructions: options.developer_instructions,
                sandbox: options.sandbox_mode,
                approval_policy: options.approval_policy,
                model: options.model.filter(|model| *model != "default"),
                config: if options.external_mcp_servers.is_empty() {
                    None
                } else {
                    Some(codex_mcp_session_config(options.external_mcp_servers)?)
                },
                runtime_workspace_roots: Some(agent_runtime_workspace_roots(
                    cwd,
                    options.attachment_access_root,
                    run_tmp,
                )),
                ephemeral: false,
            },
        )
        .await
    }

    pub async fn discover_native_mcp_server_names(
        &self,
        cwd: &Path,
    ) -> Result<std::collections::BTreeSet<String>> {
        let response = self
            .rpc(
                "config/read",
                json!({
                    "cwd": cwd.to_string_lossy(),
                    "includeLayers": true,
                }),
            )
            .await?;
        native_mcp_server_names_from_config_read(&response)
    }

    pub async fn authentication_available(&self) -> Result<bool> {
        let account = self
            .rpc("account/read", json!({"refreshToken": false}))
            .await?;
        Ok(authentication_available_from_account(&account))
    }

    pub async fn validate_explicit_model(&self, model_id: &str, options: &Value) -> Result<()> {
        let mut cursor: Option<String> = None;
        let mut pages = 0_u8;
        loop {
            let response = self
                .rpc(
                    "model/list",
                    json!({
                        "cursor": cursor,
                        "includeHidden": true,
                        "limit": 100,
                    }),
                )
                .await
                .map_err(|error| {
                    anyhow::Error::new(CodexLiveModelValidationError {
                        code: "runtime_model_catalog_unavailable",
                        model_id: model_id.to_string(),
                        detail: error.to_string(),
                    })
                })?;
            let models = response
                .get("data")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    anyhow::Error::new(CodexLiveModelValidationError {
                        code: "runtime_model_catalog_unavailable",
                        model_id: model_id.to_string(),
                        detail: "model/list did not return data".to_string(),
                    })
                })?;
            if models.iter().any(|model| {
                model.get("id").and_then(Value::as_str) == Some(model_id)
                    && !model
                        .get("hidden")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
            }) {
                let catalog = loom_core::agent_runtime_adapter::codex_models(&response)?;
                loom_core::agent_runtime_adapter::validate_live_model_selection(
                    &catalog, model_id, options,
                )?;
                return Ok(());
            }
            cursor = response
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_string);
            if cursor.is_none() {
                return Err(anyhow::Error::new(CodexLiveModelValidationError {
                    code: "runtime_model_unavailable",
                    model_id: model_id.to_string(),
                    detail: "the real Codex host did not advertise the saved model".to_string(),
                }));
            }
            pages = pages.saturating_add(1);
            if pages >= 100 {
                return Err(anyhow::Error::new(CodexLiveModelValidationError {
                    code: "runtime_model_catalog_unavailable",
                    model_id: model_id.to_string(),
                    detail: "model/list exceeded the pagination safety limit".to_string(),
                }));
            }
        }
    }

    async fn start_or_resume_thread_with_config(
        &self,
        cwd: &Path,
        existing_thread_id: Option<&str>,
        options: CodexThreadStartOptions<'_>,
    ) -> Result<String> {
        self.start_or_resume_thread_verified(cwd, existing_thread_id, options, None)
            .await
    }

    async fn start_or_resume_thread_verified(
        &self,
        cwd: &Path,
        existing_thread_id: Option<&str>,
        options: CodexThreadStartOptions<'_>,
        trust: Option<&hook_trust::NativeHookTrust>,
    ) -> Result<String> {
        let requested_sandbox = options.sandbox.to_string();
        let (method, request) = thread_start_or_resume_request(cwd, existing_thread_id, options)?;
        let verification_request = trust.map(|_| request.clone());
        let result = self.rpc(method, request).await?;
        // The native Host reports the policy it actually applies. A requested
        // sandbox it did not adopt fails here, before this Run binds the Thread
        // or sends any input: otherwise Core keeps reporting a write-capable Run
        // while the native sandbox denies every write.
        verify_effective_sandbox(&requested_sandbox, &result)?;
        let observed_model_id = runtime_model_id_from_thread_response(&result);
        let thread_id = result
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .context("Codex thread response did not include thread.id")?
            .to_string();
        if existing_thread_id.is_some_and(|expected| expected != thread_id) {
            bail!("Codex resumed a different Native Thread than requested");
        }
        if let Some(trust) = trust {
            trust.verify_launch_response(
                verification_request
                    .as_ref()
                    .context("codex_hook_launch_contract_missing")?,
                &result,
            )?;
            let scoped = self
                .rpc("hooks/list", json!({"threadId": thread_id}))
                .await
                .map_err(|_| anyhow::anyhow!("codex_hook_thread_list_unavailable"))?;
            trust.verify_thread_hooks(&scoped)?;
            let global_config = self
                .rpc(
                    "config/read",
                    json!({
                        "cwd": cwd.to_string_lossy(), "includeLayers": true,
                    }),
                )
                .await
                .map_err(|_| anyhow::anyhow!("codex_hook_config_unavailable"))?;
            let global_hooks = self
                .rpc("hooks/list", json!({"cwds": [cwd.to_string_lossy()]}))
                .await
                .map_err(|_| anyhow::anyhow!("codex_hook_list_unavailable"))?;
            trust.verify_global_unchanged(&global_config, &global_hooks)?;
        }
        self.host.bind_thread(&thread_id, &self.owner).await?;
        *self.thread_id.write().await = Some(thread_id.clone());
        *self.observed_model_id.write().await = observed_model_id;
        *self.native_fast_default.write().await = result
            .get("serviceTier")
            .and_then(Value::as_str)
            .and_then(loom_core::camp_fast::ObservedFastState::from_tier)
            .and_then(loom_core::camp_fast::ObservedFastState::fast_default);

        Ok(thread_id)
    }

    pub async fn start_turn_with_config(
        &self,
        text: &str,
        model: Option<&str>,
        reasoning_effort: Option<&str>,
        service_tier_for_turn: Option<&str>,
    ) -> Result<String> {
        self.streamed_agent_text.lock().await.clear();
        *self.completed_agent_message.write().await = None;
        *self.latest_turn_diff.write().await = None;
        let thread_id = self
            .thread_id()
            .await
            .context("Codex thread is not ready")?;
        let request = turn_start_request(
            &thread_id,
            text,
            model,
            reasoning_effort,
            service_tier_for_turn,
        );
        let result = self
            .host
            .rpc_start_turn(&thread_id, &self.owner, request)
            .await?;
        let turn_id = result
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .context("Codex turn response did not include turn.id")?
            .to_string();
        Ok(turn_id)
    }

    /// Native expectedTurnId fences the end race without starting another turn.
    pub async fn steer(&self, expected_turn_id: &str, text: &str) -> Result<String> {
        let thread_id = self
            .thread_id()
            .await
            .context("Codex thread is not ready")?;
        let result = self
            .rpc(
                "turn/steer",
                json!({
                    "threadId": thread_id, "expectedTurnId": expected_turn_id,
                    "input": [{"type":"text","text":text,"text_elements":[]}],
                }),
            )
            .await?;
        let turn_id = result
            .get("turnId")
            .and_then(Value::as_str)
            .context("Codex steer response omitted turnId")?;
        anyhow::ensure!(
            turn_id == expected_turn_id,
            "Codex steer acknowledged a different turn"
        );
        Ok(turn_id.to_owned())
    }

    /// Positive native evidence only; absence never proves non-delivery.
    pub async fn contains_steered_input(
        &self,
        expected_turn_id: &str,
        payload: &str,
    ) -> Result<bool> {
        let thread_id = self
            .thread_id()
            .await
            .context("Codex thread is not ready")?;
        let response = self
            .rpc(
                "thread/read",
                json!({"threadId":thread_id,"includeTurns":true}),
            )
            .await?;
        Ok(response
            .pointer("/thread/turns")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|turn| turn.get("id").and_then(Value::as_str) == Some(expected_turn_id))
            .flat_map(|turn| {
                turn.get("items")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            })
            .filter(|item| item.get("type").and_then(Value::as_str) == Some("userMessage"))
            .flat_map(|item| {
                item.get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            })
            .any(|part| {
                part.get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text == payload || text.ends_with(&format!("\n{payload}")))
            }))
    }

    pub async fn interrupt(&self) -> Result<()> {
        let thread_id = self
            .thread_id()
            .await
            .context("Codex thread is not ready")?;
        let turn_id = self
            .turn_id()
            .await
            .context("there is no active Codex turn")?;
        self.rpc(
            "turn/interrupt",
            json!({"threadId": thread_id, "turnId": turn_id}),
        )
        .await?;
        Ok(())
    }

    pub async fn clear_turn(&self, completed_turn_id: Option<&str>) {
        if let Some(thread_id) = self.thread_id().await {
            self.host
                .deactivate_turn(&thread_id, &self.owner, completed_turn_id)
                .await;
        }
    }

    pub async fn respond(&self, id: Value, result: Value) -> Result<()> {
        self.send(json!({"id": id, "result": result})).await
    }

    pub async fn respond_error(&self, id: Value, message: &str) -> Result<()> {
        self.send(json!({
            "id": id,
            "error": {"code": -32601, "message": message}
        }))
        .await
    }

    pub async fn thread_id(&self) -> Option<String> {
        self.thread_id.read().await.clone()
    }

    pub async fn observed_model_id(&self) -> Option<String> {
        self.observed_model_id.read().await.clone()
    }

    pub async fn native_fast_default(&self) -> Option<bool> {
        *self.native_fast_default.read().await
    }

    pub async fn turn_id(&self) -> Option<String> {
        let thread_id = self.thread_id().await?;
        self.host.active_turn(&thread_id, &self.owner).await
    }

    pub async fn observe_agent_message(&self, method: &str, params: &Value) {
        match method {
            "item/started" => {
                if let Some(item) = params.get("item")
                    && let Some(item_id) = item.get("id").and_then(Value::as_str)
                    && matches!(
                        item.get("type").and_then(Value::as_str),
                        Some("commandExecution" | "fileChange")
                    )
                {
                    self.action_items
                        .lock()
                        .await
                        .insert(item_id.to_string(), item.clone());
                }
            }
            "item/agentMessage/delta" => {
                if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                    self.streamed_agent_text.lock().await.push_str(delta);
                }
            }
            "item/completed" => {
                if params.pointer("/item/type").and_then(Value::as_str) == Some("agentMessage") {
                    if let Some(text) = params.pointer("/item/text").and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        *self.completed_agent_message.write().await = Some(text.to_string());
                    }
                } else if let Some(item_id) = params.pointer("/item/id").and_then(Value::as_str) {
                    self.action_items.lock().await.remove(item_id);
                }
            }
            "turn/diff/updated" => {
                let Some(turn_id) = params.get("turnId").and_then(Value::as_str) else {
                    return;
                };
                let Some(diff) = params.get("diff").and_then(Value::as_str) else {
                    return;
                };
                if self.turn_id().await.as_deref() == Some(turn_id) {
                    *self.latest_turn_diff.write().await = Some(CodexTurnDiffSnapshot {
                        turn_id: turn_id.to_string(),
                        diff: diff.to_string(),
                    });
                }
            }
            _ => {}
        }
    }

    pub async fn take_turn_diff(&self, completed_turn_id: &str) -> Option<String> {
        let mut snapshot = self.latest_turn_diff.write().await;
        if snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.turn_id == completed_turn_id)
        {
            snapshot.take().map(|snapshot| snapshot.diff)
        } else {
            None
        }
    }

    pub async fn action_item(&self, item_id: &str) -> Option<Value> {
        self.action_items.lock().await.get(item_id).cloned()
    }

    pub async fn open_action_items(&self) -> Vec<Value> {
        let mut items = self
            .action_items
            .lock()
            .await
            .values()
            .cloned()
            .collect::<Vec<_>>();
        items.sort_by(|left, right| {
            left.get("id")
                .and_then(Value::as_str)
                .cmp(&right.get("id").and_then(Value::as_str))
        });
        items
    }

    pub async fn final_agent_message(&self) -> Option<String> {
        if let Some(message) = self.completed_agent_message.read().await.clone() {
            return Some(self.redact_text(&message));
        }
        let streamed = self.streamed_agent_text.lock().await.trim().to_string();
        (!streamed.is_empty()).then(|| self.redact_text(&streamed))
    }

    pub fn agent_run_epoch(&self) -> Option<i64> {
        self.owner.agent_run_epoch()
    }

    pub(crate) async fn detach(&self) {
        if let Some(thread_id) = self.thread_id().await {
            self.host.unbind_thread(&thread_id, &self.owner).await;
        }
    }

    pub(crate) async fn detach_and_flush_ingress(&self) -> bool {
        let thread_id = self.thread_id().await;
        self.host
            .unbind_thread_and_flush_ingress(thread_id.as_deref(), &self.owner)
            .await
    }

    pub fn host_instance_id(&self) -> &str {
        &self.host.host_instance_id
    }

    pub(crate) fn builtin_tool_process_config(&self) -> Option<&BuiltinToolProcessConfig> {
        self.host.builtin_tool_process_config()
    }

    #[cfg(all(test, feature = "extended-tests"))]
    pub async fn process_id(&self) -> Option<u32> {
        self.host.child.lock().await.id()
    }

    pub fn camp_id(&self) -> Option<&str> {
        self.camp_id.as_deref()
    }

    fn belongs_to_camp(&self, camp_id: &str) -> bool {
        self.camp_id.as_deref() == Some(camp_id)
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value> {
        self.host.rpc(method, params).await
    }

    async fn send(&self, message: Value) -> Result<()> {
        self.host.send(message).await
    }
}

fn agent_runtime_workspace_roots(
    execution_root: &Path,
    attachment_access_root: &Path,
    run_tmp: &Path,
) -> Vec<String> {
    [execution_root, attachment_access_root, run_tmp]
        .into_iter()
        .map(|root| root.to_string_lossy().into_owned())
        .collect()
}

/// Map a requested native sandbox mode to the policy type the Thread response
/// must echo. `sandbox` is a required field of the pinned v2 `thread/start` and
/// `thread/resume` responses.
fn expected_sandbox_policy_type(requested: &str) -> Result<&'static str> {
    match requested {
        "read-only" => Ok("readOnly"),
        "workspace-write" => Ok("workspaceWrite"),
        "danger-full-access" => Ok("dangerFullAccess"),
        _ => bail!("codex_native_sandbox_mode_invalid"),
    }
}

/// Fail unless the native Thread response echoes the requested sandbox policy.
/// The diagnostic carries only the two mode names: no paths, credentials, or
/// resolved native policy documents.
fn verify_effective_sandbox(requested: &str, response: &Value) -> Result<()> {
    let expected = expected_sandbox_policy_type(requested)?;
    let effective = match response.pointer("/sandbox/type").and_then(Value::as_str) {
        Some("readOnly") => "readOnly",
        Some("workspaceWrite") => "workspaceWrite",
        Some("dangerFullAccess") => "dangerFullAccess",
        Some("externalSandbox") => "externalSandbox",
        _ => "unknown",
    };
    anyhow::ensure!(
        effective == expected,
        "codex_native_sandbox_mismatch: requested {requested}, effective {effective}"
    );
    Ok(())
}

// The policy readback matrix is pure and security-critical, so it belongs to the
// default cheap test suite, not the extended native-process fixture group.
#[cfg(test)]
mod native_policy_tests {
    use super::verify_effective_sandbox;
    use serde_json::json;

    #[cfg(target_os = "linux")]
    #[test]
    fn cospan_stdio_host_identity_and_startup_environment() {
        use super::*;
        let relay = CodexStdioRelay {
            node: "/trusted/node".into(),
            script: "/trusted/native-stdio.mjs".into(),
            executable: "/trusted/codex".into(),
            digest: "a".repeat(64),
        };
        let native = "frozen-native-identity";
        assert_ne!(relay.compatibility(native).unwrap(), native);
        let mut different = relay.clone();
        different.digest = "b".repeat(64);
        assert_ne!(
            relay.compatibility(native).unwrap(),
            different.compatibility(native).unwrap()
        );
        let mut command = Command::new(std::env::current_exe().unwrap());
        relay.configure(&mut command);
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|s| s.to_str().unwrap())
            .collect();
        assert_eq!(
            args,
            [
                "/trusted/native-stdio.mjs",
                "codex",
                "/trusted/codex",
                relay.digest.as_str(),
                "builtin"
            ]
        );
        command.env("NODE_OPTIONS", "blocked-test-value");
        let spec = ManagedProcessLaunchSpec::capture(
            &command,
            ManagedProcessPurpose::RuntimeHost,
            ManagedStdinPolicy::Piped,
            ManagedWindowsArgvDialect::MicrosoftCrt,
            "test",
        )
        .unwrap();
        let error = CodexStdioRelay::validate_environment(&spec)
            .unwrap_err()
            .to_string();
        assert!(!error.contains("blocked-test-value"));
    }

    #[test]
    fn effective_sandbox_readback_matches_the_requested_mode_or_fails_closed() {
        // `None` accepts; otherwise the diagnostic code the case must raise.
        let cases = [
            ("read-only", json!({"sandbox": {"type": "readOnly"}}), None),
            (
                "workspace-write",
                json!({"sandbox": {"type": "workspaceWrite"}}),
                None,
            ),
            (
                "danger-full-access",
                json!({"sandbox": {"type": "dangerFullAccess"}}),
                None,
            ),
            // The observed native Host kept its read-only policy.
            (
                "workspace-write",
                json!({"sandbox": {"type": "readOnly"}}),
                Some("codex_native_sandbox_mismatch"),
            ),
            (
                "read-only",
                json!({"thread": {"id": "thread-1"}}),
                Some("codex_native_sandbox_mismatch"),
            ),
            (
                "read-only",
                json!({"sandbox": null}),
                Some("codex_native_sandbox_mismatch"),
            ),
            (
                "read-only",
                json!({"sandbox": {"type": 7}}),
                Some("codex_native_sandbox_mismatch"),
            ),
            (
                "read_write",
                json!({"sandbox": {"type": "readOnly"}}),
                Some("codex_native_sandbox_mode_invalid"),
            ),
        ];
        for (requested, response, expected) in cases {
            match expected {
                None => verify_effective_sandbox(requested, &response).unwrap(),
                Some(code) => {
                    let error = verify_effective_sandbox(requested, &response)
                        .unwrap_err()
                        .to_string();
                    assert!(error.contains(code), "{requested}: {error}");
                    assert!(
                        !error.contains('/'),
                        "the diagnostic must not carry a path: {error}"
                    );
                }
            }
        }
        let mismatch =
            verify_effective_sandbox("workspace-write", &json!({"sandbox": {"type": "readOnly"}}))
                .unwrap_err()
                .to_string();
        assert!(mismatch.contains("requested workspace-write"), "{mismatch}");
        assert!(mismatch.contains("effective readOnly"), "{mismatch}");
        let missing = verify_effective_sandbox("read-only", &json!({"thread": {"id": "thread-1"}}))
            .unwrap_err()
            .to_string();
        assert!(missing.contains("effective unknown"), "{missing}");
    }
}

fn runtime_model_id_from_thread_response(response: &Value) -> Option<String> {
    response
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model_id| !model_id.is_empty())
        .map(str::to_string)
}

fn thread_start_or_resume_request(
    cwd: &Path,
    existing_thread_id: Option<&str>,
    options: CodexThreadStartOptions<'_>,
) -> Result<(&'static str, Value)> {
    let mut request = json!({
        "cwd": cwd.to_string_lossy(),
        "approvalPolicy": options.approval_policy,
        "approvalsReviewer": "user",
        "sandbox": options.sandbox,
    });
    if let Some(developer_instructions) = options.developer_instructions {
        request
            .as_object_mut()
            .expect("thread request is an object")
            .insert(
                "developerInstructions".to_string(),
                Value::String(developer_instructions.to_string()),
            );
    }
    if let Some(model) = options.model {
        request
            .as_object_mut()
            .expect("thread request is an object")
            .insert("model".to_string(), Value::String(model.to_string()));
    }
    if let Some(config) = options.config {
        request
            .as_object_mut()
            .expect("thread request is an object")
            .insert("config".to_string(), config);
    }
    if let Some(runtime_workspace_roots) = options.runtime_workspace_roots {
        request
            .as_object_mut()
            .expect("thread request is an object")
            .insert(
                "runtimeWorkspaceRoots".to_string(),
                serde_json::to_value(runtime_workspace_roots)?,
            );
    }
    if options.ephemeral {
        request
            .as_object_mut()
            .expect("thread request is an object")
            .insert("ephemeral".to_string(), Value::Bool(true));
    }
    if let Some(thread_id) = existing_thread_id {
        request
            .as_object_mut()
            .expect("thread request is an object")
            .insert("threadId".to_string(), Value::String(thread_id.to_string()));
        Ok(("thread/resume", request))
    } else {
        Ok(("thread/start", request))
    }
}

pub(crate) fn codex_mcp_session_config(
    external_mcp_servers: &BTreeMap<String, McpServerDefinition>,
) -> Result<Value> {
    let mut servers = serde_json::Map::new();
    for (name, definition) in external_mcp_servers {
        if name.trim().is_empty() || name.contains('\0') {
            bail!("invalid Codex MCP server name");
        }
        let value = match definition {
            McpServerDefinition::Stdio {
                command,
                args,
                cwd,
                env,
            } => {
                let mut value = json!({
                    "command": command,
                    "args": args,
                    "env": env,
                    "enabled": true,
                });
                // Native Codex treats an explicit null cwd as an invalid path.
                // Absence inherits the native thread workspace; an explicit cwd
                // remains the caller's already validated directory.
                if let Some(cwd) = cwd {
                    value["cwd"] = json!(cwd);
                }
                value
            }
            McpServerDefinition::StreamableHttp { url, headers } => json!({
                "url": url,
                "http_headers": headers,
                "enabled": true,
            }),
        };
        servers.insert(name.clone(), value);
    }
    Ok(json!({"mcp_servers": servers}))
}

/// Remote Codex session config. This is the only dialect that carries a
/// credential by name: a stdio `env` entry whose value is exactly `${KEY}` and
/// whose key is that same `KEY` becomes a native `env_vars` passthrough, and a
/// whole-value `${REF}` header becomes an `env_http_headers` entry. Codex resolves
/// both from the process environment the node prepares, so the wire never
/// carries a value. An empty value stays the literal empty value it was.
/// The local `codex_mcp_session_config` stays as it is: it is not a reference
/// dialect.
pub(crate) fn codex_remote_mcp_session_config(
    external_mcp_servers: &BTreeMap<String, McpServerDefinition>,
) -> Result<Value> {
    // A reference-free selection keeps the established document byte for byte;
    // the reference dialect below is only reached when a server carries one.
    if !crate::remote_run_bundle::selected_mcp_has_references(external_mcp_servers) {
        return codex_mcp_session_config(external_mcp_servers);
    }
    let mut servers = serde_json::Map::new();
    for (name, definition) in external_mcp_servers {
        if name.trim().is_empty() || name.contains('\0') {
            bail!("invalid Codex MCP server name");
        }
        let value = match definition {
            McpServerDefinition::Stdio {
                command,
                args,
                cwd,
                env,
            } => {
                let mut literal = serde_json::Map::new();
                let mut env_vars = Vec::new();
                for (key, value) in env {
                    match reference_variable(value) {
                        // Native `env_vars` only passes a name through, so the
                        // key and the referenced name must be the same name.
                        Some(variable) if variable == key => env_vars.push(json!(key)),
                        Some(_) => bail!("invalid Codex MCP env reference"),
                        // No value reaches the wire in this dialect: only the
                        // empty value keeps its place.
                        None if value.is_empty() => {
                            literal.insert(key.clone(), json!(value));
                        }
                        None => bail!("invalid Codex MCP env reference"),
                    }
                }
                let mut value = json!({
                    "command": command,
                    "args": args,
                    "enabled": true,
                });
                if let Some(cwd) = cwd {
                    value["cwd"] = json!(cwd);
                }
                if !literal.is_empty() {
                    value["env"] = Value::Object(literal);
                }
                if !env_vars.is_empty() {
                    value["env_vars"] = Value::Array(env_vars);
                }
                value
            }
            McpServerDefinition::StreamableHttp { url, headers } => {
                let mut literal = serde_json::Map::new();
                let mut references = serde_json::Map::new();
                for (header, value) in headers {
                    match reference_variable(value) {
                        Some(variable) => {
                            references.insert(header.clone(), json!(variable));
                        }
                        None if value.is_empty() => {
                            literal.insert(header.clone(), json!(value));
                        }
                        None => bail!("invalid Codex MCP header reference"),
                    }
                }
                let mut value = json!({"url": url, "enabled": true});
                if !literal.is_empty() {
                    value["http_headers"] = Value::Object(literal);
                }
                if !references.is_empty() {
                    value["env_http_headers"] = Value::Object(references);
                }
                value
            }
        };
        servers.insert(name.clone(), value);
    }
    Ok(json!({"mcp_servers": servers}))
}

/// A whole `${NAME}` value, or nothing. Any other text is not a reference.
fn reference_variable(value: &str) -> Option<&str> {
    let name = value.strip_prefix("${")?.strip_suffix('}')?;
    loom_protocol::run_bundle::valid_mcp_reference_name(name).then_some(name)
}

fn native_mcp_server_names_from_config_read(
    response: &Value,
) -> Result<std::collections::BTreeSet<String>> {
    let mut names = std::collections::BTreeSet::new();
    let mut recognized_shape = false;
    if let Some(config) = response.get("config").and_then(Value::as_object) {
        recognized_shape = true;
        names.extend(
            config
                .get("mcp_servers")
                .or_else(|| config.get("mcpServers"))
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|servers| servers.keys().cloned()),
        );
    }
    if let Some(layers) = response.get("layers").and_then(Value::as_array) {
        recognized_shape = true;
        for layer in layers {
            if let Some(servers) = layer
                .get("config")
                .and_then(Value::as_object)
                .and_then(|config| {
                    config
                        .get("mcp_servers")
                        .or_else(|| config.get("mcpServers"))
                })
                .and_then(Value::as_object)
            {
                names.extend(servers.keys().cloned());
            }
        }
    }
    if let Some(origins) = response.get("origins").and_then(Value::as_object) {
        recognized_shape = true;
        for key in origins.keys() {
            let Some(remainder) = key
                .strip_prefix("mcp_servers.")
                .or_else(|| key.strip_prefix("mcpServers."))
            else {
                continue;
            };
            if let Some(name) = remainder.split('.').next().filter(|name| !name.is_empty()) {
                names.insert(name.to_string());
            }
        }
    }
    if !recognized_shape {
        anyhow::bail!("Codex config/read omitted effective config and layers");
    }
    Ok(names)
}

pub struct CodexCliRuntimeAdapter {
    agent_run_runtimes: Mutex<HashMap<String, Arc<CodexRuntime>>>,
    runtime_creation: Mutex<()>,
    incoming: mpsc::UnboundedSender<CodexIncoming>,
    fleet: Arc<AgentRuntimeFleetManager>,
}

pub struct CodexAgentRunRuntimeRequest<'a> {
    pub agent_run_id: &'a str,
    pub execution_epoch: i64,
    pub camp_id: &'a str,
    pub agent_id: &'a str,
    pub native_binding_id: &'a str,
    pub cwd: &'a Path,
    pub frozen_runtime: &'a FrozenAgentRuntimeConfig,
    pub runtime_compatibility_digest: &'a str,
    pub builtin_tool_factory: Option<&'a BuiltinToolProcessConfigFactory>,
    pub(crate) remote_launch: Option<RemoteRuntimeLaunch>,
    pub remote_builtin_tools: Option<BuiltinToolProcessConfig>,
}

impl AgentRuntimeAdapter for CodexCliRuntimeAdapter {
    fn kind(&self) -> AdapterKind {
        AdapterKind::CodexCli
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

/// The disabled Core installation is a Node-scoped URI, never the executable
/// path on B. Match its frozen authority to the separately scoped launch target.
pub(crate) fn remote_runtime_matches_target(
    frozen_runtime: &FrozenAgentRuntimeConfig,
    target: &FrozenRemoteTarget,
) -> bool {
    let expected_executable = format!("loom-remote://{}/codex-cli", target.node_id);
    let expected_auth_scope = format!("remote_node:{}", target.node_id);
    let expected_session_key = format!(
        "remote:{}:codex-cli:{}:{}:{}",
        target.node_id,
        target.program_identity,
        target.node_generation,
        target.configuration_digest
    );
    frozen_runtime.adapter_kind == AdapterKind::CodexCli
        && target.adapter_kind == "codex-cli"
        && frozen_runtime.environment.is_none()
        && frozen_runtime.custom_api.is_none()
        && frozen_runtime.search_environment_generation == 0
        && frozen_runtime.executable_path == expected_executable
        && frozen_runtime.auth_scope == expected_auth_scope
        && u64::try_from(frozen_runtime.installation_generation).ok()
            == Some(target.node_generation)
        && frozen_runtime.executable_fingerprint == target.program_identity
        && frozen_runtime.native_session_compatibility_key.as_deref()
            == Some(expected_session_key.as_str())
}

impl CodexCliRuntimeAdapter {
    pub fn new(
        incoming: mpsc::UnboundedSender<CodexIncoming>,
        fleet: Arc<AgentRuntimeFleetManager>,
    ) -> Self {
        Self {
            agent_run_runtimes: Mutex::new(HashMap::new()),
            runtime_creation: Mutex::new(()),
            incoming,
            fleet,
        }
    }

    // Only the run-runtime fixtures build a Codex run runtime directly; production
    // reaches it through `ensure_agent_run_runtime_with_relay`.
    #[cfg(test)]
    pub async fn ensure_agent_run_runtime(
        &self,
        request: CodexAgentRunRuntimeRequest<'_>,
    ) -> Result<Arc<CodexRuntime>> {
        self.ensure_agent_run_runtime_with_relay(request, None)
            .await
    }

    pub(crate) async fn ensure_agent_run_runtime_with_relay(
        &self,
        request: CodexAgentRunRuntimeRequest<'_>,
        relay: Option<CodexStdioRelay>,
    ) -> Result<Arc<CodexRuntime>> {
        anyhow::ensure!(
            relay.is_none() || request.remote_launch.is_none(),
            "managed relay is local only"
        );
        let CodexAgentRunRuntimeRequest {
            agent_run_id,
            execution_epoch,
            camp_id,
            agent_id,
            native_binding_id,
            cwd,
            frozen_runtime,
            runtime_compatibility_digest,
            builtin_tool_factory,
            remote_launch,
            remote_builtin_tools,
        } = request;
        if frozen_runtime.adapter_kind != AdapterKind::CodexCli {
            bail!("Codex Runtime received a non-Codex AgentRun");
        }
        if let Some(remote) = &remote_launch {
            remote.frozen.validate()?;
            anyhow::ensure!(
                remote_runtime_matches_target(frozen_runtime, &remote.frozen.target)
                    && builtin_tool_factory.is_none()
                    && remote.frozen.initial_owner.agent_run_id == agent_run_id
                    && i64::try_from(remote.frozen.initial_owner.execution_epoch).ok()
                        == Some(execution_epoch)
                    && remote.frozen.host_scope.member_id == agent_id
                    && remote.frozen.target.adapter_kind == "codex-cli"
                    && remote.frozen.target.workspace_root == cwd.to_string_lossy()
                    && !runtime_compatibility_digest.trim().is_empty()
                    && remote_builtin_tools
                        .as_ref()
                        .and_then(|config| config.remote_process_key())
                        == Some(&remote.frozen.key),
                "remote_codex_launch_scope"
            );
        } else {
            anyhow::ensure!(
                remote_builtin_tools.is_none() && builtin_tool_factory.is_some(),
                "local_codex_launch_scope"
            );
        }
        let _creation = self.runtime_creation.lock().await;
        let existing = self
            .agent_run_runtimes
            .lock()
            .await
            .get(agent_run_id)
            .cloned();
        if let Some(runtime) = existing {
            if runtime.agent_run_epoch() == Some(execution_epoch) && runtime.host.is_alive() {
                match &remote_launch {
                    Some(remote) => runtime
                        .host
                        .validate_remote_identity(remote, runtime_compatibility_digest)?,
                    None => anyhow::ensure!(
                        !runtime.host.is_remote() && runtime.host.stdio_relay == relay,
                        "local_codex_transport_identity_mismatch"
                    ),
                }
                return Ok(runtime);
            }
            let old_epoch = runtime.agent_run_epoch().unwrap_or(execution_epoch);
            runtime.detach().await;
            self.agent_run_runtimes.lock().await.remove(agent_run_id);
            self.fleet
                .release(agent_run_id, old_epoch, FleetReleaseDisposition::Stop)
                .await;
        }
        let spawn_executable = PathBuf::from(&frozen_runtime.executable_path);
        let spawn_cwd = cwd.to_path_buf();
        let spawn_incoming = self.incoming.clone();
        let spawn_builtin_tool_factory = builtin_tool_factory.cloned();
        let spawn_runtime = frozen_runtime.clone();
        // Capture the task-local source handle before Fleet starts its own
        // task. Values remain resolved at actual local launch time. A remote
        // request must not inspect A's environment source at all.
        let spawn_environment_source = if remote_launch.is_none() {
            loom_core::member_environment::launch_source()
        } else {
            None
        };
        let spawn_remote = remote_launch.clone();
        let spawn_compatibility_digest = runtime_compatibility_digest.to_string();
        let compatibility = RuntimeCompatibilityKey::member_session(
            camp_id,
            agent_id,
            Some(native_binding_id),
            runtime_compatibility_digest,
        );
        // A different Codex Host can keep the same thread's native writer lock
        // even while idle. Reap it before a replacement attempts thread/resume.
        self.fleet
            .retire_incompatible_hosts(AdapterKind::CodexCli, &compatibility)
            .await?;
        let fleet_lease = self
            .fleet
            .acquire(
                FleetAcquireRequest {
                    agent_run_id: agent_run_id.to_string(),
                    execution_epoch,
                    adapter_kind: AdapterKind::CodexCli,
                    compatibility,
                },
                move || async move {
                    let host = if let Some(remote) = spawn_remote {
                        CodexHost::spawn_remote(
                            remote,
                            remote_builtin_tools.context("remote_codex_builtin_required")?,
                            spawn_compatibility_digest,
                            spawn_incoming,
                        )
                        .await?
                    } else {
                        let spawn_environment = loom_core::member_environment::resolve_for_launch(
                            spawn_environment_source,
                            spawn_runtime.environment.clone(),
                        )
                        .await?;
                        let mut spawn_custom_api = spawn_runtime.custom_api.clone();
                        if spawn_environment
                            .as_ref()
                            .is_some_and(|env| env.has_overlay())
                        {
                            spawn_custom_api = None;
                        }
                        CodexHost::spawn_uninitialized(
                            &spawn_executable,
                            &spawn_cwd,
                            spawn_incoming,
                            Some(
                                spawn_builtin_tool_factory
                                    .context("local_codex_builtin_factory_required")?
                                    .create()?,
                            ),
                            spawn_custom_api,
                            spawn_environment,
                            relay,
                        )
                        .await?
                    };
                    Ok(RuntimeProcessHost::Codex(host))
                },
            )
            .await?;
        let _process_id = &fleet_lease.process_id;
        let _residency = fleet_lease.residency;
        let host = fleet_lease.host.into_codex()?;
        let initialized = async {
            match &remote_launch {
                Some(remote) => {
                    host.validate_remote_identity(remote, runtime_compatibility_digest)?
                }
                None => anyhow::ensure!(!host.is_remote(), "local_codex_remote_host"),
            }
            host.initialize().await
        }
        .await;
        if let Err(error) = initialized {
            self.fleet
                .release(agent_run_id, execution_epoch, FleetReleaseDisposition::Stop)
                .await;
            return Err(error);
        }
        let runtime = CodexRuntime::from_host(
            CodexRuntimeOwner::AgentRun {
                agent_run_id: agent_run_id.to_string(),
                execution_epoch,
            },
            Some(camp_id.to_string()),
            host,
        );
        self.agent_run_runtimes
            .lock()
            .await
            .insert(agent_run_id.to_string(), runtime.clone());
        Ok(runtime)
    }

    pub async fn get_agent_run(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Option<Arc<CodexRuntime>> {
        self.agent_run_runtimes
            .lock()
            .await
            .get(agent_run_id)
            .filter(|runtime| runtime.agent_run_epoch() == Some(execution_epoch))
            .cloned()
    }

    pub async fn get_agent_run_on_host(
        &self,
        host_instance_id: &str,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> Option<Arc<CodexRuntime>> {
        self.agent_run_runtimes
            .lock()
            .await
            .get(agent_run_id)
            .filter(|runtime| {
                runtime.agent_run_epoch() == Some(execution_epoch)
                    && runtime.host_instance_id() == host_instance_id
            })
            .cloned()
    }

    pub async fn forget_agent_run(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
    ) -> FleetReleaseOutcome {
        self.complete_agent_run(agent_run_id, execution_epoch, FleetReleaseDisposition::Stop)
            .await
    }

    /// Only a fenced native terminal may request reuse. Cleanup callers must
    /// explicitly choose Stop; business delivery success is not native success.
    pub async fn complete_agent_run(
        &self,
        agent_run_id: &str,
        execution_epoch: i64,
        mut disposition: FleetReleaseDisposition,
    ) -> FleetReleaseOutcome {
        let runtime = {
            let mut runtimes = self.agent_run_runtimes.lock().await;
            if runtimes
                .get(agent_run_id)
                .is_some_and(|runtime| runtime.agent_run_epoch() == Some(execution_epoch))
            {
                runtimes.remove(agent_run_id)
            } else {
                None
            }
        };
        if let Some(runtime) = runtime {
            runtime.detach().await;
            // A native terminal and the existing Core lease revocation remain
            // prerequisites. An unconfirmed Node ownership clear cannot enter
            // the reusable pool.
            if matches!(disposition, FleetReleaseDisposition::Reusable)
                && runtime.host.clear_remote_owner().await.is_err()
            {
                disposition = FleetReleaseDisposition::Stop;
            }
        }
        self.fleet
            .release_with_outcome(agent_run_id, execution_epoch, disposition)
            .await
    }

    pub async fn forget_camp(&self, camp_id: &str) {
        let runtimes = {
            let mut active = self.agent_run_runtimes.lock().await;
            let ids = active
                .iter()
                .filter_map(|(agent_run_id, runtime)| {
                    runtime
                        .belongs_to_camp(camp_id)
                        .then_some(agent_run_id.clone())
                })
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|agent_run_id| active.remove(&agent_run_id))
                .collect::<Vec<_>>()
        };
        for runtime in runtimes {
            runtime.detach().await;
        }
        self.fleet.invalidate_camp(camp_id).await;
    }

    pub async fn shutdown_all(&self) {
        let agent_runtimes = self
            .agent_run_runtimes
            .lock()
            .await
            .drain()
            .map(|(_, runtime)| runtime)
            .collect::<Vec<_>>();
        for runtime in agent_runtimes {
            runtime.detach().await;
        }
    }
}

pub(crate) fn runtime_compatibility_digest(
    frozen_runtime: &FrozenAgentRuntimeConfig,
    cwd: &Path,
    attachment_authorization: &ThreadOutputDirectory,
) -> Result<String> {
    let cwd = cwd
        .canonicalize()
        .with_context(|| format!("failed to resolve execution root {}", cwd.display()))?;
    canonical_json_digest(&json!({
        "schemaVersion": 3,
        // Retire Hosts launched without this policy, without rotating the
        // independent Native Session binding or discarding its history.
        "nativeAutoMemoryPolicy": "disabled-v1",
        "nativeShellSnapshotPolicy": "disabled-v1",
        "adapterKind": frozen_runtime.adapter_kind,
        // The full Run digest includes model, reasoning and Fast audit data.
        // Codex receives those on thread/turn requests, not Host startup.
        "hostConfigDigest": frozen_runtime.host_config_digest,
        "executionRoot": cwd,
        "builtinToolContractVersion": BUILTIN_TOOL_CONTRACT_VERSION,
        "attachmentOutputRoot": attachment_authorization.output_root,
    }))
}

fn turn_start_request(
    thread_id: &str,
    text: &str,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    service_tier_for_turn: Option<&str>,
) -> Value {
    let mut request = json!({
        "threadId": thread_id,
        "clientUserMessageId": uuid::Uuid::new_v4().to_string(),
        "input": [{"type": "text", "text": text}],
        "summary": "auto"
    });
    if let Some(tier) = service_tier_for_turn {
        request["serviceTierForTurn"] = json!(tier);
    }
    if let Some(model) = model {
        request
            .as_object_mut()
            .expect("turn request is an object")
            .insert("model".to_string(), Value::String(model.to_string()));
    }
    if let Some(reasoning_effort) = reasoning_effort {
        request
            .as_object_mut()
            .expect("turn request is an object")
            .insert(
                "effort".to_string(),
                Value::String(reasoning_effort.to_string()),
            );
    }
    request
}

#[derive(Debug, Clone)]
pub struct InterceptedActionRequest {
    pub action_id: String,
    pub native_action_id: String,
    pub input: CanonicalActionInput,
    pub runtime_request: RuntimeActionRequestBinding,
    pub reason: Option<String>,
}

pub struct InterceptedActionContext<'a> {
    pub agent_run_id: &'a str,
    pub execution_epoch: i64,
    pub expected_thread_id: &'a str,
    pub expected_turn_id: &'a str,
    pub execution_root: &'a Path,
}

pub fn intercepted_action_request(
    context: &InterceptedActionContext<'_>,
    native_method: &str,
    native_request_id: Value,
    params: &Value,
    prior_item: Option<&Value>,
) -> Result<InterceptedActionRequest> {
    if !is_approval_method(native_method) {
        bail!("unsupported intercepted Action request: {native_method}");
    }
    let current_protocol = native_method.starts_with("item/");
    let thread_id = params
        .get("threadId")
        .or_else(|| params.get("conversationId"))
        .and_then(Value::as_str)
        .or((!current_protocol).then_some(context.expected_thread_id))
        .context("Runtime approval request has no Native Thread ID")?;
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .or((!current_protocol).then_some(context.expected_turn_id))
        .context("Runtime approval request has no Native Turn ID")?;
    if thread_id != context.expected_thread_id || turn_id != context.expected_turn_id {
        bail!("Runtime approval request is outside the active Native Thread or Turn");
    }
    let native_item_id = params
        .get("itemId")
        .or_else(|| params.get("callId"))
        .and_then(Value::as_str)
        .context("Runtime approval request has no stable Item ID")?
        .to_string();
    let native_action_id = params
        .get("approvalId")
        .and_then(Value::as_str)
        .unwrap_or(&native_item_id)
        .to_string();
    let request_digest = canonical_json_digest(&json!({
        "nativeMethod": native_method,
        "params": params,
        "priorItem": prior_item,
    }))?;
    let root = context.execution_root.to_string_lossy().to_string();
    let input = match native_method {
        "item/commandExecution/requestApproval" => {
            if let Some(network) = params
                .get("networkApprovalContext")
                .and_then(Value::as_object)
            {
                let host = network
                    .get("host")
                    .and_then(Value::as_str)
                    .context("Network approval has no host")?;
                let protocol = network
                    .get("protocol")
                    .and_then(Value::as_str)
                    .context("Network approval has no protocol")?;
                CanonicalActionInput::NetworkAccess {
                    protocol: protocol.to_string(),
                    host: host.to_string(),
                    port: network
                        .get("port")
                        .and_then(Value::as_u64)
                        .and_then(|port| u16::try_from(port).ok()),
                }
            } else {
                let command = params
                    .get("command")
                    .and_then(Value::as_str)
                    .or_else(|| prior_item?.get("command").and_then(Value::as_str))
                    .context("Command approval has no command in the request or preceding item")?;
                if command.trim().is_empty() {
                    bail!("Command approval command is empty");
                }
                CanonicalActionInput::ShellCommand {
                    argv: vec![
                        "/bin/zsh".to_string(),
                        "-lc".to_string(),
                        command.to_string(),
                    ],
                    cwd: params
                        .get("cwd")
                        .and_then(Value::as_str)
                        .unwrap_or(&root)
                        .to_string(),
                    environment_refs: params
                        .get("environmentId")
                        .and_then(Value::as_str)
                        .map(|value| vec![value.to_string()])
                        .unwrap_or_default(),
                    command_transport: None,
                }
            }
        }
        "execCommandApproval" => {
            let argv = params
                .get("command")
                .and_then(Value::as_array)
                .context("Legacy command approval has no argv")?
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_string)
                        .context("Legacy command argv contains a non-string value")
                })
                .collect::<Result<Vec<_>>>()?;
            CanonicalActionInput::ShellCommand {
                argv,
                cwd: params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(&root)
                    .to_string(),
                environment_refs: Vec::new(),
                command_transport: None,
            }
        }
        "item/fileChange/requestApproval" | "applyPatchApproval" => {
            CanonicalActionInput::FileWrite {
                path: params
                    .get("grantRoot")
                    .and_then(Value::as_str)
                    .unwrap_or(&root)
                    .to_string(),
                operation: "patch".to_string(),
                content_digest: request_digest.clone(),
            }
        }
        "item/permissions/requestApproval" => CanonicalActionInput::RuntimePermissionGrant {
            cwd: params
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or(&root)
                .to_string(),
            permissions: params
                .get("permissions")
                .cloned()
                .filter(Value::is_object)
                .context("Runtime permission approval has no permission profile")?,
            request_digest: request_digest.clone(),
        },
        value => bail!("unsupported intercepted Action method: {value}"),
    };
    let action_id_digest = canonical_json_digest(&json!({
        "agentRunId": context.agent_run_id,
        "executionEpoch": context.execution_epoch,
        "nativeMethod": native_method,
        "nativeActionId": native_action_id,
        "nativeRequestId": native_request_id,
    }))?;
    // Keep the complete Runtime request private to Core so the frozen request
    // digest and the eventual native response are bound to the exact shape
    // received from Codex. The public Approval read model exposes only the
    // canonical action summary and safe option metadata.
    let response_context = params.clone();
    let options = approval_options(native_method, &response_context)?;
    Ok(InterceptedActionRequest {
        action_id: format!("action-{action_id_digest}"),
        native_action_id,
        input,
        runtime_request: RuntimeActionRequestBinding {
            native_method: native_method.to_string(),
            native_request_id,
            native_item_id,
            native_thread_id: thread_id.to_string(),
            native_turn_id: turn_id.to_string(),
            response_context,
            options,
        },
        reason: params
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

fn approval_options(method: &str, request: &Value) -> Result<Vec<RuntimePermissionOption>> {
    let decisions = if method == "item/permissions/requestApproval" {
        &[
            (
                "decline",
                "deny",
                "Deny",
                "拒绝当前权限请求，不向 Runtime 授予所申请权限。",
                false,
            ),
            (
                "accept",
                "allow_once",
                "Allow once",
                "仅允许当前请求；后续请求仍可能再次询问。",
                true,
            ),
            (
                "acceptForSession",
                "allow_session",
                "Allow for this session",
                "允许当前 Native Session 内使用该权限，不修改 Agent 的长期配置。",
                true,
            ),
        ][..]
    } else {
        &[
            (
                "cancel",
                "cancel",
                "Cancel",
                "取消当前请求，不执行该操作。",
                false,
            ),
            (
                "decline",
                "deny",
                "Deny",
                "拒绝当前操作；Agent 可继续采用其他方式。",
                false,
            ),
            (
                "accept",
                "allow_once",
                "Allow once",
                "仅允许当前操作；后续相同操作仍可能再次询问。",
                true,
            ),
            (
                "acceptForSession",
                "allow_session",
                "Allow for this session",
                "允许当前 Native Session 内的同类操作，不修改 Agent 的长期配置。",
                true,
            ),
        ][..]
    };
    decisions
        .iter()
        .map(|(option_id, kind, label, consequence, allows_action)| {
            RuntimePermissionOption::from_native(
                *option_id,
                *kind,
                *label,
                *consequence,
                approval_result(method, request, option_id)?,
                *allows_action,
            )
        })
        .collect()
}

pub fn approval_result(method: &str, request: &Value, decision: &str) -> Result<Value> {
    match method {
        "item/commandExecution/requestApproval" | "execCommandApproval" => Ok(json!({
            "decision": match decision {
                "accept" => "accept",
                "acceptForSession" => "acceptForSession",
                "decline" => "decline",
                "cancel" => "cancel",
                value => bail!("unsupported command approval decision: {value}"),
            }
        })),
        "item/fileChange/requestApproval" | "applyPatchApproval" => Ok(json!({
            "decision": match decision {
                "accept" => "accept",
                "acceptForSession" => "acceptForSession",
                "decline" => "decline",
                "cancel" => "cancel",
                value => bail!("unsupported file approval decision: {value}"),
            }
        })),
        "item/permissions/requestApproval" => {
            let permissions = if matches!(decision, "accept" | "acceptForSession") {
                request
                    .get("permissions")
                    .cloned()
                    .unwrap_or_else(|| json!({}))
            } else {
                json!({})
            };
            Ok(json!({
                "permissions": permissions,
                "scope": if decision == "acceptForSession" { "session" } else { "turn" },
                "strictAutoReview": true
            }))
        }
        value => bail!("unsupported approval method: {value}"),
    }
}

pub fn is_approval_method(method: &str) -> bool {
    matches!(
        method,
        "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/permissions/requestApproval"
            | "execCommandApproval"
            | "applyPatchApproval"
    )
}

#[derive(Debug, Clone)]
pub struct CompletedInterceptedAction {
    pub native_item_id: String,
    pub outcome: ActionResultOutcome,
    pub result_code: String,
    pub result_summary: String,
    pub result_data: Value,
    pub effect_disposition: String,
}

pub fn completed_intercepted_action(
    params: &Value,
    expected_thread_id: &str,
    expected_turn_id: &str,
) -> Result<Option<CompletedInterceptedAction>> {
    let thread_id = params
        .get("threadId")
        .and_then(Value::as_str)
        .context("item/completed did not include threadId")?;
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .context("item/completed did not include turnId")?;
    if thread_id != expected_thread_id || turn_id != expected_turn_id {
        bail!("completed Runtime item is outside the active Native Thread or Turn");
    }
    let item = params
        .get("item")
        .and_then(Value::as_object)
        .context("item/completed did not include an item")?;
    let item_type = item
        .get("type")
        .and_then(Value::as_str)
        .context("completed Runtime item has no type")?;
    if !matches!(item_type, "commandExecution" | "fileChange") {
        return Ok(None);
    }
    let native_item_id = item
        .get("id")
        .and_then(Value::as_str)
        .context("completed Runtime Action has no Item ID")?
        .to_string();
    let status = item
        .get("status")
        .and_then(Value::as_str)
        .context("completed Runtime Action has no status")?;
    let exit_code = item.get("exitCode").and_then(Value::as_i64);
    let output_digest = item
        .get("aggregatedOutput")
        .and_then(Value::as_str)
        .map(|output| canonical_json_digest(&Value::String(output.to_string())))
        .transpose()?;
    let changes_digest = item.get("changes").map(canonical_json_digest).transpose()?;
    let (outcome, result_code, result_summary, effect_disposition) =
        match (item_type, status, exit_code) {
            ("commandExecution", "completed", Some(0)) => (
                ActionResultOutcome::Succeeded,
                "command_exit_0",
                "Command completed successfully",
                "complete",
            ),
            ("commandExecution", "completed", Some(code)) => (
                ActionResultOutcome::Failed,
                "command_exit_nonzero",
                if code == 1 {
                    "Command exited with code 1"
                } else {
                    "Command exited with a non-zero status"
                },
                "unknown",
            ),
            ("commandExecution", "completed", None) => (
                ActionResultOutcome::Unknown,
                "command_exit_unknown",
                "Command completed without an exit code",
                "unknown",
            ),
            ("commandExecution", "failed", _) => (
                ActionResultOutcome::Failed,
                "command_failed",
                "Command execution failed",
                "unknown",
            ),
            ("commandExecution", "declined", _) => (
                ActionResultOutcome::Failed,
                "command_declined",
                "Command execution was declined by the Runtime",
                "none",
            ),
            ("fileChange", "completed", _) => (
                ActionResultOutcome::Succeeded,
                "file_change_completed",
                "File change completed successfully",
                "complete",
            ),
            ("fileChange", "failed", _) => (
                ActionResultOutcome::Failed,
                "file_change_failed",
                "File change failed",
                "partial",
            ),
            ("fileChange", "declined", _) => (
                ActionResultOutcome::Failed,
                "file_change_declined",
                "File change was declined by the Runtime",
                "none",
            ),
            (_, "inProgress", _) => (
                ActionResultOutcome::Unknown,
                "runtime_item_incomplete",
                "Runtime completed an item notification with an in-progress status",
                "unknown",
            ),
            _ => bail!("unsupported completed Runtime Action status: {item_type}/{status}"),
        };
    Ok(Some(CompletedInterceptedAction {
        native_item_id,
        outcome,
        result_code: result_code.to_string(),
        result_summary: result_summary.to_string(),
        result_data: json!({
            "nativeItemType": item_type,
            "nativeStatus": status,
            "exitCode": exit_code,
            "durationMs": item.get("durationMs").cloned().unwrap_or(Value::Null),
            "outputDigest": output_digest,
            "changesDigest": changes_digest,
        }),
        effect_disposition: effect_disposition.to_string(),
    }))
}

pub fn normalize_event(method: &str, params: &Value) -> (&'static str, Value) {
    if let Some(compaction) = normalize_context_compaction_event(method, params) {
        return compaction;
    }
    match method {
        "item/agentMessage/delta" => ("agent.text.delta", params.clone()),
        "item/reasoning/summaryTextDelta" => ("agent.reasoning.summary.delta", params.clone()),
        // Classify raw reasoning as private so an unfamiliar notification cannot
        // escape via the generic public runtime.native branch.
        "item/reasoning/textDelta" => ("agent.thought.delta", params.clone()),
        "turn/plan/updated" => ("runtime.plan", params.clone()),
        "item/plan/delta" => ("runtime.plan.delta", params.clone()),
        "item/commandExecution/outputDelta" | "command/exec/outputDelta" => {
            ("command.output.delta", params.clone())
        }
        "item/fileChange/patchUpdated" => ("file.change.updated", params.clone()),
        "turn/started" => ("turn.state", json!({"status": "running", "native": params})),
        "turn/completed" => (
            "turn.state",
            json!({"status": "completed", "native": params}),
        ),
        "thread/status/changed" => ("runtime.state", params.clone()),
        "error" => ("error", params.clone()),
        "item/started" => (
            "activity.started",
            activity_payload_with_search_candidate("item/started", params.clone()),
        ),
        "item/completed" => (
            "activity.completed",
            activity_payload_with_search_candidate(
                "item/completed",
                completed_activity_payload(params),
            ),
        ),
        _ => (
            "runtime.native",
            json!({"method": method, "params": params}),
        ),
    }
}

fn normalize_context_compaction_event(
    method: &str,
    params: &Value,
) -> Option<(&'static str, Value)> {
    if !matches!(method, "item/started" | "item/completed")
        || params.pointer("/item/type").and_then(Value::as_str) != Some("contextCompaction")
    {
        return None;
    }
    let Some(compaction_id) = params
        .pointer("/item/id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|compaction_id| !compaction_id.is_empty())
    else {
        return Some((
            "runtime.native",
            json!({"method": method, "params": params}),
        ));
    };
    let phase = if method == "item/completed" {
        RuntimeCompactionDisplayPhase::Completed
    } else {
        RuntimeCompactionDisplayPhase::Started
    };
    let mut event =
        RuntimeCompactionDisplayEvent::new(compaction_id, AdapterKind::CodexCli.as_str(), phase)
            .expect("validated Codex contextCompaction identity");
    if phase == RuntimeCompactionDisplayPhase::Completed {
        event.completion_evidence = Some(RuntimeCompactionCompletionEvidence::NativeTerminal);
    }
    Some((RUNTIME_COMPACTION_DISPLAY_EVENT, event.payload()))
}

fn activity_payload_with_search_candidate(method: &str, mut payload: Value) -> Value {
    let candidate =
        runtime_search_operation::codex_web_search_candidate(method, payload.get("item"));
    runtime_search_operation::insert_candidate(&mut payload, candidate);
    payload
}

fn completed_activity_payload(params: &Value) -> Value {
    let mut payload = params.clone();
    let Some(item) = params.get("item") else {
        return payload;
    };
    if item.get("type").and_then(Value::as_str) != Some("fileChange")
        || item.get("status").and_then(Value::as_str) != Some("completed")
    {
        return payload;
    }
    let Some(changes) = item.get("changes").and_then(Value::as_array) else {
        return payload;
    };
    if changes.is_empty() {
        return payload;
    }
    payload["runtimeDiff"] = json!({
        "adapterKind": "codex-cli",
        "protocolFamily": "codex-app-server",
        "sourceEventKind": "item/completed.fileChange.completed",
        "semanticKind": "codex_file_change_snapshot",
        "entries": changes,
    });
    payload
}

pub struct CompletedTurn {
    pub turn_id: String,
    pub status: String,
    pub final_agent_message: Option<String>,
    pub error: Option<Value>,
}

impl CompletedTurn {
    pub(crate) fn release_disposition(&self) -> FleetReleaseDisposition {
        if self.status == "completed" {
            FleetReleaseDisposition::Reusable
        } else {
            FleetReleaseDisposition::Stop
        }
    }
}

pub fn completed_turn(params: &Value) -> Result<CompletedTurn> {
    let turn = params
        .get("turn")
        .and_then(Value::as_object)
        .context("turn/completed did not include turn")?;
    let turn_id = turn
        .get("id")
        .and_then(Value::as_str)
        .context("turn/completed did not include turn.id")?
        .to_string();
    let status = turn
        .get("status")
        .and_then(Value::as_str)
        .context("turn/completed did not include turn.status")?
        .to_string();
    if !matches!(
        status.as_str(),
        "completed" | "failed" | "cancelled" | "interrupted"
    ) {
        bail!("turn/completed did not contain a trusted terminal status");
    }
    let final_agent_message = turn
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("agentMessage"))
        .filter_map(|item| item.get("text").and_then(Value::as_str))
        .rfind(|text| !text.trim().is_empty())
        .map(str::to_string);
    let error = turn.get("error").filter(|value| !value.is_null()).cloned();
    Ok(CompletedTurn {
        turn_id,
        status,
        final_agent_message,
        error,
    })
}

#[cfg(all(test, feature = "extended-tests"))]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn make_test_executable(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;

        std::fs::write(path, body).unwrap();
        let mut permissions = std::fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(path, permissions).unwrap();
    }

    fn bootstrap_thread_options<'a>(bootstrap: &'a str) -> CodexThreadStartOptions<'a> {
        CodexThreadStartOptions {
            developer_instructions: Some(bootstrap),
            sandbox: "workspace-write",
            approval_policy: "never",
            model: Some("test-model"),
            config: None,
            runtime_workspace_roots: None,
            ephemeral: false,
        }
    }

    fn process_compatibility_runtime(executable: &Path) -> FrozenAgentRuntimeConfig {
        FrozenAgentRuntimeConfig {
            pi_purge: None,
            environment: None,
            custom_api: None,
            camp_fast: None,
            adapter_kind: AdapterKind::CodexCli,
            installation_id: "codex-test".to_string(),
            installation_generation: 1,
            search_environment_generation: 1,
            executable_path: executable.to_string_lossy().to_string(),
            auth_scope: "local_user".to_string(),
            reported_version: Some("test".to_string()),
            executable_fingerprint: "sha256:codex-test".to_string(),
            capabilities: vec!["codex.app_server_v2".to_string()],
            protocol_version: "codex-app-server-v2".to_string(),
            model: loom_core::agent_profile::ResolvedModelSelection {
                dsh_source: None,
                source: "explicit".to_string(),
                model_id: "gpt-test".to_string(),
                options: json!({"reasoning_effort": "medium"}),
            },
            permissions: loom_core::agent_profile::AdapterPermissionConfig {
                adapter_kind: AdapterKind::CodexCli,
                schema_version: 1,
                values: json!({}),
            },
            native_session_compatibility_key: Some("codex-cli:app-server-v2".to_string()),
            binding_compatibility_digest: Some("sha256:binding".to_string()),
            host_config_digest: Some("sha256:host-v1".to_string()),
            config_digest: "sha256:run-v1".to_string(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_local_changes_reuse_codex_host_and_host_change_reaps_old_writer() {
        let root = std::env::temp_dir().join(format!(
            "loom-codex-process-compatibility-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let executable = root.join("codex");
        make_test_executable(
            &executable,
            "#!/bin/sh\n[ -f \"$LOOM_CLI_CONTEXT\" ] && [ -d \"$LOOM_RUN_TMP\" ] || exit 1\nIFS= read -r initialize || exit 1\nprintf '%s\\n' '{\"id\":1,\"result\":{}}'\nIFS= read -r initialized || exit 1\nwhile IFS= read -r ignored; do :; done\n",
        );
        let attachment_authorization = ThreadOutputDirectory {
            camp_id: "camp-process-compatibility".to_string(),
            output_root: root.join("attachments"),
        };
        std::fs::create_dir_all(&attachment_authorization.output_root).unwrap();
        let frozen = process_compatibility_runtime(&executable);
        let first_digest =
            runtime_compatibility_digest(&frozen, &root, &attachment_authorization).unwrap();
        let legacy_digest = canonical_json_digest(&json!({
            "schemaVersion": 3,
            "adapterKind": frozen.adapter_kind,
            "hostConfigDigest": frozen.host_config_digest,
            "executionRoot": root.canonicalize().unwrap(),
            "builtinToolContractVersion": BUILTIN_TOOL_CONTRACT_VERSION,
            "attachmentOutputRoot": attachment_authorization.output_root,
        }))
        .unwrap();
        assert_ne!(
            first_digest, legacy_digest,
            "pre-policy Hosts cannot be reused"
        );
        let mut next = frozen.clone();
        next.model.model_id = "gpt-next".to_string();
        next.model.options = json!({"reasoning_effort": "high", "serviceTier": "default"});
        next.config_digest = "sha256:run-v2".to_string();
        next.installation_generation += 1;
        next.search_environment_generation += 1;
        next.capabilities.push("turn.fast".to_string());
        next.native_session_compatibility_key = Some("codex-cli:next-session".to_string());
        next.binding_compatibility_digest = Some("sha256:next-binding".to_string());
        let next_digest =
            runtime_compatibility_digest(&next, &root, &attachment_authorization).unwrap();
        assert_eq!(first_digest, next_digest);

        let fleet = Arc::new(AgentRuntimeFleetManager::new(Default::default()));
        let (incoming, _receiver) = mpsc::unbounded_channel();
        let adapter = CodexCliRuntimeAdapter::new(incoming, fleet.clone());
        let endpoint = loom_core::builtin_tool_transport::LocalIpcEndpoint::UnixSocket {
            path: root.join("builtin.sock").to_string_lossy().into_owned(),
        };
        let builtin_tools = BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &root);
        assert!(!root.join("builtin-tools").exists());
        let legacy = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "legacy-run",
                execution_epoch: 1,
                camp_id: "camp-process-compatibility",
                agent_id: "agent-1",
                native_binding_id: "fixture-binding",
                cwd: &root,
                frozen_runtime: &frozen,
                runtime_compatibility_digest: &legacy_digest,
                builtin_tool_factory: Some(&builtin_tools),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        adapter
            .complete_agent_run("legacy-run", 1, FleetReleaseDisposition::Reusable)
            .await;
        let first = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "run-1",
                execution_epoch: 1,
                camp_id: "camp-process-compatibility",
                agent_id: "agent-1",
                native_binding_id: "fixture-binding",
                cwd: &root,
                frozen_runtime: &frozen,
                runtime_compatibility_digest: &first_digest,
                builtin_tool_factory: Some(&builtin_tools),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        let first_host_id = first.host_instance_id().to_string();
        let first_tools = first.builtin_tool_process_config().unwrap();
        assert_ne!(
            first_tools.context_path(),
            legacy.builtin_tool_process_config().unwrap().context_path(),
            "a replacement process owns a fresh context"
        );
        assert_ne!(first_host_id, legacy.host_instance_id());
        assert!(
            !legacy.host.is_alive(),
            "legacy Host must be reaped before replacement"
        );
        adapter
            .complete_agent_run("run-1", 1, FleetReleaseDisposition::Reusable)
            .await;
        // Any attempt to prepare a candidate context must fail, even if it
        // would be dropped immediately. Reuse needs no new private root.
        let blocked_root = root.join("blocked-runtime-root");
        std::fs::write(&blocked_root, "not a directory").unwrap();
        let warm_factory =
            BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &blocked_root);
        let second = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "run-2",
                execution_epoch: 1,
                camp_id: "camp-process-compatibility",
                agent_id: "agent-1",
                native_binding_id: "fixture-binding",
                cwd: &root,
                frozen_runtime: &next,
                runtime_compatibility_digest: &next_digest,
                builtin_tool_factory: Some(&warm_factory),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        assert_eq!(second.host_instance_id(), first_host_id);
        assert_eq!(
            second.builtin_tool_process_config().unwrap().context_path(),
            first_tools.context_path(),
            "warm reuse keeps the existing process context"
        );
        adapter
            .complete_agent_run("run-2", 1, FleetReleaseDisposition::Reusable)
            .await;

        next.host_config_digest = Some("sha256:host-v2".to_string());
        let replacement_digest =
            runtime_compatibility_digest(&next, &root, &attachment_authorization).unwrap();
        assert_ne!(replacement_digest, first_digest);
        let replacement = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "run-3",
                execution_epoch: 1,
                camp_id: "camp-process-compatibility",
                agent_id: "agent-1",
                native_binding_id: "fixture-binding",
                cwd: &root,
                frozen_runtime: &next,
                runtime_compatibility_digest: &replacement_digest,
                builtin_tool_factory: Some(&builtin_tools),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        assert_ne!(replacement.host_instance_id(), first_host_id);
        assert_ne!(
            replacement
                .builtin_tool_process_config()
                .unwrap()
                .context_path(),
            first_tools.context_path(),
            "cold replacement creates a new context before CLI startup"
        );
        assert!(
            !first.host.is_alive(),
            "old writer must be reaped before replacement"
        );
        adapter
            .complete_agent_run("run-3", 1, FleetReleaseDisposition::Reusable)
            .await;
        fleet.shutdown_all().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    // Owns the process/credential/session seam. All credentials and protocol
    // messages are fixtures; no installed Runtime or account is accessed.
    #[cfg(unix)]
    #[tokio::test]
    async fn failed_warm_host_is_reaped_and_cold_resume_reads_updated_credentials_without_replay() {
        for (status, update_before_failure) in [
            ("failed", true),
            ("failed", false),
            ("cancelled", false),
            ("interrupted", false),
            ("unknown_error", false),
        ] {
            let root =
                std::env::temp_dir().join(format!("loom-codex-recovery-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join("credentials"), "fixture-v1").unwrap();
            let executable = root.join("codex");
            make_test_executable(&executable, &r#"#!/usr/bin/python3
import json, os, sys
root = os.path.dirname(__file__)
assert sys.argv[1:] == ['-c', 'allow_login_shell=false', '-c', 'features.shell_snapshot=false', '-c', 'features.memories=false', '-c', 'memories.generate_memories=false', '-c', 'memories.use_memories=false', 'app-server', '--listen', 'stdio://']
credential = open(os.path.join(root, 'credentials')).read()
turn = 0
sandbox_types = {'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess'}
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    if 'id' not in req: continue
    result = {}
    if method in ('thread/start', 'thread/resume'):
        thread = req['params'].get('threadId', 'native-fixture')
        if os.path.exists(os.path.join(root, 'wrong-thread')): thread = 'wrong-thread'
        requested = req['params'].get('sandbox') or 'workspace-write'
        result = {'thread': {'id': thread}, 'sandbox': {'type': sandbox_types[requested]}}
        with open(os.path.join(root, 'sessions'), 'a') as f: f.write(method + ':' + thread + '\n')
    if method == 'turn/start':
        turn += 1
        result = {'turn': {'id': 'turn-' + str(turn)}}
        with open(os.path.join(root, 'inputs'), 'a') as f: f.write(json.dumps(req['params']['input']) + '\n')
    print(json.dumps({'id': req['id'], 'result': result}), flush=True)
    if method == 'turn/start':
        for retry in [True, False]:
            print(json.dumps({'method':'error', 'params':{'threadId':'native-fixture', 'turnId':result['turn']['id'], 'willRetry':retry, 'error':{'message':'unauthorized'}}}), flush=True)
        failed = credential == 'fixture-v1' and turn == 2
        status = '__STATUS__' if failed else 'completed'
        error = {'message':'opaque', 'codexErrorInfo':'unauthorized'} if status != 'unknown_error' else {'message':'unclassified'}
        if status == 'unknown_error': status = 'failed'
        print(json.dumps({'method':'turn/completed', 'params':{'threadId':'native-fixture', 'turn':{'id':result['turn']['id'], 'status':status, 'error':error if failed else None, 'items':[] if failed else [{'type':'agentMessage','text':'tool 401; quote unauthorized'}]}}}), flush=True)
"#.replace("__STATUS__", status));
            let fleet = Arc::new(AgentRuntimeFleetManager::new(Default::default()));
            let (incoming, mut receiver) = mpsc::unbounded_channel();
            let adapter = CodexCliRuntimeAdapter::new(incoming, fleet.clone());
            let frozen = process_compatibility_runtime(&executable);
            let endpoint = loom_core::builtin_tool_transport::LocalIpcEndpoint::UnixSocket {
                path: root.join("builtin.sock").to_string_lossy().into_owned(),
            };
            let tools = BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &root);
            let mut hosts = Vec::new();
            for round in 1..=3 {
                if (round == 2 && update_before_failure) || (round == 3 && !update_before_failure) {
                    std::fs::write(root.join("credentials"), "fixture-v2").unwrap();
                }
                let run = format!("run-{round}");
                let runtime = adapter
                    .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                        agent_run_id: &run,
                        execution_epoch: 1,
                        camp_id: "camp-fixture",
                        agent_id: "agent-fixture",
                        native_binding_id: "fixture-binding",
                        cwd: &root,
                        frozen_runtime: &frozen,
                        runtime_compatibility_digest: "stable",
                        builtin_tool_factory: Some(&tools),
                        remote_launch: None,
                        remote_builtin_tools: None,
                    })
                    .await
                    .unwrap();
                hosts.push(runtime.host_instance_id().to_string());
                let thread = runtime
                    .start_or_resume_thread_with_config(
                        &root,
                        (round > 1).then_some("native-fixture"),
                        CodexThreadStartOptions {
                            developer_instructions: None,
                            sandbox: "workspace-write",
                            approval_policy: "on-request",
                            model: None,
                            config: None,
                            runtime_workspace_roots: None,
                            ephemeral: false,
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(thread, "native-fixture");
                runtime
                    .start_turn_with_config(&format!("input-{round}"), None, None, None)
                    .await
                    .unwrap();
                let mut retries = 0;
                let completed = tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        if let CodexIncoming::Message { message, .. } =
                            receiver.recv().await.unwrap()
                        {
                            if message["method"] == "error" {
                                retries += 1;
                                assert!(runtime.host.is_alive());
                                continue;
                            }
                            if message["method"] == "turn/completed" {
                                break completed_turn(&message["params"]).unwrap();
                            }
                        }
                    }
                })
                .await
                .unwrap();
                assert_eq!(retries, 2, "willRetry=false is not a terminal");
                let disposition = completed.release_disposition();
                assert_eq!(
                    disposition,
                    if round == 2 {
                        FleetReleaseDisposition::Stop
                    } else {
                        FleetReleaseDisposition::Reusable
                    }
                );
                runtime.clear_turn(Some(&completed.turn_id)).await;
                assert_eq!(
                    adapter.complete_agent_run(&run, 1, disposition).await,
                    if round == 2 {
                        FleetReleaseOutcome::Reaped
                    } else {
                        FleetReleaseOutcome::Reusable
                    }
                );
                if round == 2 {
                    assert!(!runtime.host.is_alive());
                    // A late success cannot reverse the decision.
                    assert_eq!(
                        adapter
                            .complete_agent_run(&run, 1, FleetReleaseDisposition::Reusable)
                            .await,
                        FleetReleaseOutcome::Reaped
                    );
                }
                if round == 3 {
                    assert_eq!(
                        adapter
                            .complete_agent_run("run-2", 0, FleetReleaseDisposition::Stop)
                            .await,
                        FleetReleaseOutcome::NoMatchingLease
                    );
                    assert!(runtime.host.is_alive());
                }
            }
            assert_eq!(hosts[0], hosts[1]);
            assert_ne!(hosts[1], hosts[2]);
            assert_eq!(
                std::fs::read_to_string(root.join("sessions")).unwrap(),
                "thread/start:native-fixture\nthread/resume:native-fixture\nthread/resume:native-fixture\n"
            );
            let inputs = std::fs::read_to_string(root.join("inputs")).unwrap();
            assert_eq!(inputs.lines().count(), 3);
            for round in 1..=3 {
                assert_eq!(inputs.matches(&format!("input-{round}")).count(), 1);
            }
            // Reject a provider that silently starts a different thread.
            std::fs::write(root.join("wrong-thread"), "fixture").unwrap();
            let runtime = adapter
                .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                    agent_run_id: "run-4",
                    execution_epoch: 1,
                    camp_id: "camp-fixture",
                    agent_id: "agent-fixture",
                    native_binding_id: "fixture-binding",
                    cwd: &root,
                    frozen_runtime: &frozen,
                    runtime_compatibility_digest: "stable",
                    builtin_tool_factory: Some(&tools),
                    remote_launch: None,
                    remote_builtin_tools: None,
                })
                .await
                .unwrap();
            assert!(
                runtime
                    .start_or_resume_thread_with_config(
                        &root,
                        Some("native-fixture"),
                        CodexThreadStartOptions {
                            developer_instructions: None,
                            sandbox: "workspace-write",
                            approval_policy: "on-request",
                            model: None,
                            config: None,
                            runtime_workspace_roots: None,
                            ephemeral: false,
                        }
                    )
                    .await
                    .is_err()
            );
            assert_eq!(
                std::fs::read_to_string(root.join("inputs")).unwrap(),
                inputs
            );
            assert_eq!(
                adapter.forget_agent_run("run-4", 1).await,
                FleetReleaseOutcome::Reaped
            );
            fleet.shutdown_all().await;
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    // Fleet/source seam: a healthy Warm Host must not even decrypt the latest
    // member configuration. A replacement loads it only when Fleet creates it.
    #[cfg(unix)]
    #[tokio::test]
    async fn warm_host_ignores_unreadable_environment_and_new_process_loads_latest() {
        use loom_core::member_environment::{
            EnvironmentEdit, LaunchEnvironmentSource, prepare, with_launch_source,
        };
        async fn save(source: &LaunchEnvironmentSource, revision: i64, value: &str) {
            let database = source.database.lock().await;
            prepare(
                database.connection(),
                &source.member_id,
                source.kind,
                &loom_core::agent_profile::ModelSelection::RuntimeDefault,
                EnvironmentEdit {
                    inherit_common: None,
                    expected_revision: revision,
                    json: json!({"LAUNCH_VALUE":value}).to_string(),
                },
            )
            .unwrap()
            .commit(database.connection())
            .unwrap();
        }
        let (database, root) = crate::test_support::seeded_runtime_database_fast();
        let executable = root.join("codex");
        make_test_executable(
            &executable,
            "#!/bin/sh\nprintf '%s\\n' \"$LAUNCH_VALUE\" >> \"$0.env\"\nIFS= read -r initialize || exit 1\nprintf '%s\\n' '{\"id\":1,\"result\":{}}'\nIFS= read -r initialized || exit 1\nwhile IFS= read -r ignored; do :; done\n",
        );
        let source = LaunchEnvironmentSource {
            database: Arc::new(Mutex::new(database)),
            member_id: "agent_1".into(),
            kind: AdapterKind::CodexCli,
        };
        let fleet = Arc::new(AgentRuntimeFleetManager::new(Default::default()));
        let (incoming, _receiver) = mpsc::unbounded_channel();
        let adapter = CodexCliRuntimeAdapter::new(incoming, fleet.clone());
        let frozen = process_compatibility_runtime(&executable);
        let endpoint = loom_core::builtin_tool_transport::LocalIpcEndpoint::UnixSocket {
            path: root.join("builtin.sock").to_string_lossy().into_owned(),
        };
        let builtin_tools = BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &root);
        let request = |run, camp| CodexAgentRunRuntimeRequest {
            agent_run_id: run,
            execution_epoch: 1,
            camp_id: camp,
            agent_id: "agent_1",
            native_binding_id: "binding-a",
            cwd: &root,
            frozen_runtime: &frozen,
            runtime_compatibility_digest: "unchanged",
            builtin_tool_factory: Some(&builtin_tools),
            remote_launch: None,
            remote_builtin_tools: None,
        };
        save(&source, 0, "A").await;
        let first = with_launch_source(
            source.clone(),
            adapter.ensure_agent_run_runtime(request("run-a", "camp-a")),
        )
        .await
        .unwrap();
        adapter
            .complete_agent_run("run-a", 1, FleetReleaseDisposition::Reusable)
            .await;
        save(&source, 1, "B").await;
        let ciphertext: Vec<u8> = {
            let database = source.database.lock().await;
            let bytes = database.connection().query_row("SELECT ciphertext FROM member_runtime_environment WHERE member_id='agent_1' AND revision=2", [], |r| r.get(0)).unwrap();
            database.connection().execute("UPDATE member_runtime_environment SET ciphertext=x'00' WHERE member_id='agent_1' AND revision=2", []).unwrap();
            bytes
        };
        let warm = with_launch_source(
            source.clone(),
            adapter.ensure_agent_run_runtime(request("run-warm", "camp-a")),
        )
        .await
        .unwrap();
        assert_eq!(warm.host_instance_id(), first.host_instance_id());
        assert_eq!(
            std::fs::read_to_string(root.join("codex.env")).unwrap(),
            "A\n"
        );
        adapter
            .complete_agent_run("run-warm", 1, FleetReleaseDisposition::Reusable)
            .await;
        let failed = with_launch_source(
            source.clone(),
            adapter.ensure_agent_run_runtime(request("run-fail", "camp-cold")),
        )
        .await;
        assert!(failed.is_err());
        assert!(first.host.is_alive());
        let other = LaunchEnvironmentSource {
            member_id: "agent_2".into(),
            ..source.clone()
        };
        let healthy = with_launch_source(
            other,
            adapter.ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_id: "agent_2",
                ..request("run-other", "camp-other")
            }),
        )
        .await
        .unwrap();
        assert!(healthy.host.is_alive());
        adapter
            .complete_agent_run("run-other", 1, FleetReleaseDisposition::Stop)
            .await;
        source.database.lock().await.connection().execute("UPDATE member_runtime_environment SET ciphertext=?1 WHERE member_id='agent_1' AND revision=2", [ciphertext]).unwrap();
        // Creating a future/claiming intent does not capture values. Saving
        // after that point but before process creation must be observed.
        let pending = with_launch_source(
            source.clone(),
            adapter.ensure_agent_run_runtime(request("run-next", "camp-a")),
        );
        save(&source, 2, "C").await;
        fleet.invalidate_member("agent_1").await;
        let next = pending.await.unwrap();
        assert_ne!(next.host_instance_id(), first.host_instance_id());
        assert_eq!(
            std::fs::read_to_string(root.join("codex.env")).unwrap(),
            "A\n\nC\n"
        );
        adapter
            .complete_agent_run("run-next", 1, FleetReleaseDisposition::Stop)
            .await;
        fleet.shutdown_all().await;
        drop(source);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_closed_native_terminal_statuses_choose_release() {
        for (status, disposition) in [
            ("completed", FleetReleaseDisposition::Reusable),
            ("failed", FleetReleaseDisposition::Stop),
            ("cancelled", FleetReleaseDisposition::Stop),
            ("interrupted", FleetReleaseDisposition::Stop),
        ] {
            for items in [
                json!([]),
                json!([{"type":"agentMessage","text":"unauthorized"}]),
                json!([{"type":"commandExecution","aggregatedOutput":"401"}]),
            ] {
                let completed =
                    completed_turn(&json!({"turn":{"id":"t", "status":status, "items":items}}))
                        .unwrap();
                assert_eq!(completed.release_disposition(), disposition);
            }
        }
        for status in ["inProgress", "unknown", ""] {
            assert!(
                completed_turn(&json!({"turn":{"id":"t", "status":status}, "willRetry":false}))
                    .is_err()
            );
        }
    }

    #[test]
    fn only_completed_file_change_items_create_runtime_diff_candidates() {
        let completed = completed_activity_payload(&json!({
            "item": {
                "id": "change-1",
                "type": "fileChange",
                "status": "completed",
                "changes": [{
                    "path": "src/app.ts",
                    "kind": {"type": "update"},
                    "diff": "@@ -1 +1 @@\n-old\n+new\n"
                }]
            }
        }));
        assert_eq!(
            completed.pointer("/runtimeDiff/sourceEventKind"),
            Some(&json!("item/completed.fileChange.completed"))
        );
        assert_eq!(
            completed.pointer("/runtimeDiff/entries/0/path"),
            Some(&json!("src/app.ts"))
        );

        for payload in [
            json!({"item": {"type": "fileChange", "status": "inProgress", "changes": [{"path": "src/app.ts", "diff": "+partial"}]}}),
            json!({"item": {"type": "commandExecution", "status": "completed", "changes": [{"path": "src/app.ts", "diff": "+guessed"}]}}),
            json!({"item": {"type": "fileChange", "status": "completed", "changes": []}}),
        ] {
            assert!(
                completed_activity_payload(&payload)
                    .get("runtimeDiff")
                    .is_none()
            );
        }
    }

    #[test]
    fn start_and_resume_requests_both_include_developer_instructions() {
        let (start_method, start) = thread_start_or_resume_request(
            Path::new("/tmp/loom-codex-test"),
            None,
            bootstrap_thread_options("bootstrap-start"),
        )
        .unwrap();
        assert_eq!(start_method, "thread/start");
        assert_eq!(start["developerInstructions"], "bootstrap-start");
        assert!(start.get("threadId").is_none());

        let (resume_method, resume) = thread_start_or_resume_request(
            Path::new("/tmp/loom-codex-test"),
            Some("thread-existing"),
            bootstrap_thread_options("bootstrap-latest"),
        )
        .unwrap();
        assert_eq!(resume_method, "thread/resume");
        assert_eq!(resume["threadId"], "thread-existing");
        assert_eq!(resume["developerInstructions"], "bootstrap-latest");
        for existing in [None, Some("thread-existing")] {
            for with_mcp in [false, true] {
                let config = with_mcp.then(|| {
                    codex_mcp_session_config(&BTreeMap::from([(
                        "loom_docs".into(),
                        McpServerDefinition::StreamableHttp {
                            url: "https://example.test/mcp".into(),
                            headers: BTreeMap::new(),
                        },
                    )]))
                    .unwrap()
                });
                let mut options = bootstrap_thread_options("bootstrap");
                options.config = config.clone();
                let (_, request) = thread_start_or_resume_request(
                    Path::new("/tmp/loom-codex-test"),
                    existing,
                    options,
                )
                .unwrap();
                assert_eq!(request.get("config"), config.as_ref());
                assert!(request.pointer("/config/features").is_none());
                assert!(request.pointer("/config/memories").is_none());
                assert!(request.get("ephemeral").is_none());
            }
        }
    }

    #[test]
    fn agent_workspace_roots_include_execution_attachment_and_run_tmp() {
        assert_eq!(
            agent_runtime_workspace_roots(
                Path::new("/tmp/loom-workspace"),
                Path::new("/tmp/loom-attachments"),
                Path::new("/tmp/loom-run-tmp"),
            ),
            vec![
                "/tmp/loom-workspace".to_string(),
                "/tmp/loom-attachments".to_string(),
                "/tmp/loom-run-tmp".to_string(),
            ]
        );
    }

    #[test]
    fn thread_response_exposes_only_a_nonempty_runtime_model() {
        assert_eq!(
            runtime_model_id_from_thread_response(&json!({
                "thread": {"id": "thread-1"},
                "model": "gpt-5.6"
            })),
            Some("gpt-5.6".to_string())
        );
        assert_eq!(
            runtime_model_id_from_thread_response(&json!({
                "thread": {"id": "thread-1"},
                "model": "  "
            })),
            None
        );
        assert_eq!(
            runtime_model_id_from_thread_response(&json!({"thread": {"id": "thread-1"}})),
            None
        );
    }

    #[test]
    fn config_read_discovery_collects_effective_layered_and_origin_native_names() {
        let effective = json!({
            "config": {
                "mcp_servers": {
                    "docs": {"command": "node"},
                    "remote": {"url": "https://example.test/mcp"}
                }
            }
        });
        assert_eq!(
            native_mcp_server_names_from_config_read(&effective).unwrap(),
            ["docs".to_string(), "remote".to_string()]
                .into_iter()
                .collect()
        );

        let layered = json!({
            "layers": [
                {"disabledReason": null, "config": {"mcp_servers": {"native": {}}}},
                {"disabledReason": "project trust pending", "config": {"mcp_servers": {"reserved": {}}}}
            ]
        });
        assert_eq!(
            native_mcp_server_names_from_config_read(&layered).unwrap(),
            ["native".to_string(), "reserved".to_string()]
                .into_iter()
                .collect()
        );

        let effective_omits_mcp_but_layer_preserves_it = json!({
            "config": {"model": "gpt-5.6-sol"},
            "layers": [
                {"disabledReason": null, "config": {"mcpServers": {"project_docs": {}}}}
            ]
        });
        assert_eq!(
            native_mcp_server_names_from_config_read(&effective_omits_mcp_but_layer_preserves_it)
                .unwrap(),
            ["project_docs".to_string()].into_iter().collect()
        );

        let origins_preserve_omitted_mcp = json!({
            "config": {"model": "gpt-5.6-sol"},
            "origins": {
                "mcp_servers.project_docs.command": {"name": {"type": "project"}},
                "mcpServers.remote.url": {"name": {"type": "user"}}
            }
        });
        assert_eq!(
            native_mcp_server_names_from_config_read(&origins_preserve_omitted_mcp).unwrap(),
            ["project_docs".to_string(), "remote".to_string()]
                .into_iter()
                .collect()
        );
    }

    #[test]
    fn session_config_contains_only_finalized_additive_servers() {
        let config = codex_mcp_session_config(&BTreeMap::from([(
            "loom_docs".to_string(),
            McpServerDefinition::StreamableHttp {
                url: "https://example.test/mcp".to_string(),
                headers: BTreeMap::new(),
            },
        )]))
        .unwrap();
        assert_eq!(
            config.pointer("/mcp_servers/loom_docs/url"),
            Some(&json!("https://example.test/mcp"))
        );
        // Real native Codex accepts an omitted cwd and an explicit directory,
        // but fails MCP startup for JSON null (Windows os error 123).
        for cwd in [None, Some("B:/prepared/mcp")] {
            let config = codex_mcp_session_config(&BTreeMap::from([(
                "stdio_probe".to_string(),
                McpServerDefinition::Stdio {
                    command: "fixture-mcp".into(),
                    args: vec!["--stdio".into()],
                    cwd: cwd.map(Into::into),
                    env: BTreeMap::new(),
                },
            )]))
            .unwrap();
            let server = &config["mcp_servers"]["stdio_probe"];
            assert_eq!(server["command"], "fixture-mcp");
            assert_eq!(server["args"], json!(["--stdio"]));
            assert_eq!(server["enabled"], true);
            match cwd {
                None => assert!(server.get("cwd").is_none()),
                Some(directory) => assert_eq!(server["cwd"], directory),
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_host_validates_before_input_and_executes_in_the_same_process() {
        for scenario in [
            "default",
            "explicit",
            "missing",
            "invalid_option",
            "unknown_option",
            "auth_required",
            "init_failure",
            "memory_rejected",
            "fast_rejected",
            "sandbox_mismatch",
        ] {
            let root = std::env::temp_dir()
                .join(format!("loom-codex-live-launch-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let executable = root.join("codex");
            make_test_executable(&executable, &r#"#!/usr/bin/python3
import json, os, sys, time
root = os.path.dirname(__file__)
scenario = '__SCENARIO__'
with open(os.path.join(root, 'starts'), 'a') as log: log.write('start\n')
open(os.path.join(root, 'requests'), 'a').close()
assert sys.argv[1:] == ['-c', 'allow_login_shell=false', '-c', 'features.shell_snapshot=false', '-c', 'features.memories=false', '-c', 'memories.generate_memories=false', '-c', 'memories.use_memories=false', 'app-server', '--listen', 'stdio://']
if scenario == 'memory_rejected':
    print('memory configuration rejected', file=sys.stderr, flush=True)
    sys.exit(2)
if '--version' in sys.argv or 'generate-json-schema' in sys.argv:
    time.sleep(30)
    sys.exit(1)
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    with open(os.path.join(root, 'requests'), 'a') as log: log.write(method + '\n')
    if 'id' not in request: continue
    response = {'id': request['id'], 'result': {}}
    if method == 'initialize' and scenario == 'init_failure':
        response = {'id': request['id'], 'error': {'code': -32600, 'message': 'protocol incompatible'}}
    elif method == 'account/read':
        response['result'] = {'account': None, 'requiresOpenaiAuth': scenario == 'auth_required'}
    elif method == 'model/list':
        response['result'] = {'data': [{'id': 'selected', 'supportedReasoningEfforts': [{'reasoningEffort': 'low'}]}]}
    elif method in ('thread/start', 'thread/resume'):
        requested = request['params'].get('sandbox') or 'workspace-write'
        response['result'] = {'thread': {'id': 'thread-fixture'}, 'sandbox': {'type': {'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess'}[requested]}}
        if scenario == 'default':
            response['result']['serviceTier'] = 'priority' if method == 'thread/start' else 'default'
        if scenario == 'sandbox_mismatch':
            response['result']['sandbox'] = {'type': 'readOnly'}
    elif method == 'turn/start':
        with open(os.path.join(root, 'turns'), 'a') as log: log.write(json.dumps(request['params']) + '\n')
        if scenario == 'fast_rejected':
            response = {'id': request['id'], 'error': {'code': -32602, 'message': 'serviceTierForTurn was rejected'}}
        else:
            response['result'] = {'turn': {'id': 'turn-fixture'}}
    elif method == 'turn/steer':
        marker = request['params']['input'][0]['text']
        if marker == 'transport-lost': sys.exit(0)
        if marker in ('rejected', 'internal-error'):
            response = {'id': request['id'], 'error': {'code': -32600 if marker == 'rejected' else -32603, 'message': marker}}
        else:
            response['result'] = {'turnId': request['params']['expectedTurnId']}
    elif method == 'thread/read':
        response['result'] = {'thread': {'turns': [{'id':'turn-fixture','items':[{'type':'userMessage','content':[{'type':'text','text':'accepted-input'}]}]}]}}
    print(json.dumps(response), flush=True)
"#.replace("__SCENARIO__", scenario));
            // Default launches must also work after discarding the entire Host,
            // without a version check or historical protocol evidence.
            let attempts = if scenario == "default" { 3 } else { 1 };
            for attempt in 0..attempts {
                let (incoming, _receiver) = mpsc::unbounded_channel();
                let fleet = Arc::new(AgentRuntimeFleetManager::new(Default::default()));
                let adapter = CodexCliRuntimeAdapter::new(incoming, fleet.clone());
                let frozen = process_compatibility_runtime(&executable);
                let endpoint = loom_core::builtin_tool_transport::LocalIpcEndpoint::UnixSocket {
                    path: root.join("builtin.sock").to_string_lossy().into_owned(),
                };
                let tools = BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &root);
                let result = adapter
                    .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                        agent_run_id: "launch-fixture",
                        execution_epoch: 1,
                        camp_id: "camp-fixture",
                        agent_id: "agent-fixture",
                        native_binding_id: "fixture-binding",
                        cwd: &root,
                        frozen_runtime: &frozen,
                        runtime_compatibility_digest: "launch-fixture",
                        builtin_tool_factory: Some(&tools),
                        remote_launch: None,
                        remote_builtin_tools: None,
                    })
                    .await;
                if matches!(scenario, "init_failure" | "memory_rejected") {
                    // `CodexRuntime` is not `Debug`, so the `Ok` payload cannot be
                    // formatted by `unwrap_err`; only the error is needed here.
                    let Err(error) = result else {
                        panic!("{scenario}: expected initialize failure");
                    };
                    // The chain keeps the native/transport reason, and the child's
                    // own pre-route stderr line is no longer dropped: the bounded
                    // settle is deterministic, never a sleep race with stdout EOF.
                    let chain = format!("{error:#}");
                    assert!(
                        chain.contains("Codex app-server initialize failed"),
                        "{scenario}: {chain}"
                    );
                    match scenario {
                        "memory_rejected" => assert!(
                            chain.contains("memory configuration rejected"),
                            "{scenario}: {chain}"
                        ),
                        _ => assert!(
                            chain.contains("protocol incompatible"),
                            "{scenario}: {chain}"
                        ),
                    }
                } else {
                    let runtime = result.unwrap();
                    let authenticated = runtime.authentication_available().await.unwrap();
                    assert_eq!(authenticated, scenario != "auth_required");
                    let options = match scenario {
                        "invalid_option" => json!({"reasoning_effort":"high"}),
                        "unknown_option" => json!({"unadvertised":"low"}),
                        _ => json!({"reasoning_effort":"low"}),
                    };
                    let validation =
                        if authenticated && !matches!(scenario, "default" | "fast_rejected") {
                            runtime
                                .validate_explicit_model(
                                    if scenario == "missing" {
                                        "gone"
                                    } else {
                                        "selected"
                                    },
                                    &options,
                                )
                                .await
                        } else {
                            Ok(())
                        };
                    let expected_error = match scenario {
                        "missing" => Some("runtime_model_unavailable"),
                        "invalid_option" => Some("runtime_model_option_invalid"),
                        "unknown_option" => Some("runtime_model_option_unknown"),
                        _ => None,
                    };
                    assert_eq!(
                        validation
                            .as_ref()
                            .err()
                            .and_then(|error| error.downcast_ref::<CodexLiveModelValidationError>())
                            .map(|error| error.code),
                        expected_error
                    );
                    if scenario == "sandbox_mismatch" {
                        let error = runtime
                            .start_or_resume_thread_with_config(
                                &root,
                                None,
                                CodexThreadStartOptions {
                                    developer_instructions: None,
                                    sandbox: "workspace-write",
                                    approval_policy: "on-request",
                                    model: None,
                                    config: None,
                                    runtime_workspace_roots: None,
                                    ephemeral: true,
                                },
                            )
                            .await
                            .unwrap_err()
                            .to_string();
                        assert!(error.contains("codex_native_sandbox_mismatch"), "{error}");
                        assert!(error.contains("requested workspace-write"), "{error}");
                        assert!(error.contains("effective readOnly"), "{error}");
                        assert!(
                            runtime.thread_id().await.is_none(),
                            "a native policy mismatch must reject before binding the Thread"
                        );
                        assert!(
                            !root.join("turns").exists(),
                            "a native policy mismatch must reject before any prompt"
                        );
                    } else if authenticated && validation.is_ok() {
                        runtime
                            .start_or_resume_thread_with_config(
                                &root,
                                (attempt == 1).then_some("thread-fixture"),
                                CodexThreadStartOptions {
                                    developer_instructions: None,
                                    sandbox: "workspace-write",
                                    approval_policy: "on-request",
                                    model: None,
                                    config: None,
                                    runtime_workspace_roots: None,
                                    ephemeral: true,
                                },
                            )
                            .await
                            .unwrap();
                        assert_eq!(
                            runtime.native_fast_default().await,
                            (scenario == "default").then_some(attempt != 1),
                            "start/resume baseline arrives before the single task input"
                        );
                        assert!(!root.join("turns").exists() || attempt > 0);
                        let turn = runtime
                            .start_turn_with_config(
                                "task-body",
                                None,
                                None,
                                if scenario == "fast_rejected" {
                                    Some("default")
                                } else {
                                    [None, Some("priority"), Some("default")][attempt]
                                },
                            )
                            .await;
                        if scenario == "fast_rejected" {
                            assert!(
                                turn.unwrap_err()
                                    .to_string()
                                    .contains("serviceTierForTurn was rejected")
                            );
                        } else {
                            turn.unwrap();
                            if scenario == "default" && attempt == 0 {
                                assert_eq!(
                                    runtime
                                        .steer("turn-fixture", "accepted-input")
                                        .await
                                        .unwrap(),
                                    "turn-fixture"
                                );
                                assert!(
                                    runtime
                                        .contains_steered_input("turn-fixture", "accepted-input")
                                        .await
                                        .unwrap()
                                );
                                assert!(
                                    !runtime
                                        .contains_steered_input("other-turn", "accepted-input")
                                        .await
                                        .unwrap()
                                );
                                for (marker, rejected) in
                                    [("rejected", true), ("internal-error", false)]
                                {
                                    let error =
                                        runtime.steer("turn-fixture", marker).await.unwrap_err();
                                    assert_eq!(
                                        error
                                            .downcast_ref::<CodexResponseError>()
                                            .unwrap()
                                            .input_was_not_accepted(),
                                        rejected
                                    );
                                }
                                let lost = runtime
                                    .steer("turn-fixture", "transport-lost")
                                    .await
                                    .unwrap_err();
                                assert!(
                                    lost.downcast_ref::<CodexResponseError>().is_none(),
                                    "Host exit cannot authorize replay"
                                );
                            }
                        }
                    }
                }
                assert_eq!(
                    adapter.forget_agent_run("launch-fixture", 1).await,
                    FleetReleaseOutcome::Reaped,
                    "initialization/validation failures must retain a managed Host until confirmed reap"
                );
                fleet.acknowledge_cleanup("launch-fixture", 1).await;
                fleet.shutdown_all().await;
            }
            if scenario == "default" {
                let turns = std::fs::read_to_string(root.join("turns")).unwrap();
                for (line, expected) in turns.lines().zip([None, Some("priority"), Some("default")])
                {
                    let params: Value = serde_json::from_str(line).unwrap();
                    assert_eq!(
                        params.get("serviceTierForTurn").and_then(Value::as_str),
                        expected
                    );
                    assert!(params.get("serviceTier").is_none());
                }
                assert_eq!(
                    turns.lines().count(),
                    3,
                    "one start per Host, no replay for missing optional feedback"
                );
            }
            if scenario == "fast_rejected" {
                let turns = std::fs::read_to_string(root.join("turns")).unwrap();
                assert_eq!(turns.lines().count(), 1, "never replay ambiguous input");
                let params: Value = serde_json::from_str(turns.lines().next().unwrap()).unwrap();
                assert_eq!(params["serviceTierForTurn"], "default");
                assert!(params.get("serviceTier").is_none());
            }
            let requests = std::fs::read_to_string(root.join("requests")).unwrap();
            assert_eq!(
                std::fs::read_to_string(root.join("starts"))
                    .unwrap()
                    .lines()
                    .count(),
                attempts
            );
            assert_eq!(
                requests
                    .lines()
                    .filter(|method| *method == "turn/start")
                    .count(),
                attempts
                    * usize::from(matches!(scenario, "default" | "explicit" | "fast_rejected"))
            );
            if matches!(scenario, "default" | "fast_rejected") {
                assert!(!requests.contains("model/list"));
                assert!(!requests.contains("config/read"));
                assert_eq!(
                    requests
                        .lines()
                        .filter(|method| *method == "account/read")
                        .count(),
                    attempts,
                    "only existing Host authentication, no extra Fast account check"
                );
            }
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    #[ignore = "manual local Runtime smoke"]
    async fn agent_runs_use_distinct_processes_and_native_home_sessions() {
        let executable = crate::health::find_codex().expect("Codex CLI must be installed");
        let directory = std::env::temp_dir().join(format!(
            "loom-codex-agent-run-process-smoke-{}",
            uuid::Uuid::new_v4()
        ));
        let workspace = directory.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(
            workspace.join("AGENTS.md"),
            "# Native Home smoke instruction\n",
        )
        .unwrap();
        let runtime_config = FrozenAgentRuntimeConfig {
            pi_purge: None,
            environment: None,
            custom_api: None,
            camp_fast: None,
            adapter_kind: AdapterKind::CodexCli,
            installation_id: "smoke".to_string(),
            installation_generation: 1,
            search_environment_generation: 1,
            executable_path: executable.to_string_lossy().to_string(),
            auth_scope: "local_user".to_string(),
            reported_version: Some("smoke".to_string()),
            executable_fingerprint: loom_core::agent_runtime_adapter::executable_fingerprint(
                &executable,
            )
            .unwrap(),
            capabilities: vec!["codex.app_server_v2".to_string()],
            protocol_version: "codex-app-server-v2".to_string(),
            model: loom_core::agent_profile::ResolvedModelSelection {
                dsh_source: None,
                source: "runtime_default".to_string(),
                model_id: "default".to_string(),
                options: json!({}),
            },
            permissions: loom_core::agent_profile::AdapterPermissionConfig {
                adapter_kind: AdapterKind::CodexCli,
                schema_version: 1,
                values: json!({}),
            },
            native_session_compatibility_key: Some("codex-cli:app-server-v2".to_string()),
            binding_compatibility_digest: Some("smoke-binding".to_string()),
            host_config_digest: Some("smoke-host".to_string()),
            config_digest: "smoke-config".to_string(),
        };
        let fleet = Arc::new(AgentRuntimeFleetManager::new(Default::default()));
        let (incoming, mut receiver) = mpsc::unbounded_channel();
        let adapter = CodexCliRuntimeAdapter::new(incoming, fleet);
        let endpoint = loom_core::builtin_tool_transport::LocalIpcEndpoint::UnixSocket {
            path: directory
                .join("builtin.sock")
                .to_string_lossy()
                .into_owned(),
        };
        let first_builtin_tools =
            BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &directory);
        let first = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "run-1",
                execution_epoch: 1,
                camp_id: "camp-1",
                agent_id: "agent-1",
                native_binding_id: "fixture-binding",
                cwd: &workspace,
                frozen_runtime: &runtime_config,
                runtime_compatibility_digest: "test-digest-agent-1",
                builtin_tool_factory: Some(&first_builtin_tools),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        let second_builtin_tools =
            BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &directory);
        let second = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "run-2",
                execution_epoch: 1,
                camp_id: "camp-1",
                agent_id: "agent-2",
                native_binding_id: "fixture-binding",
                cwd: &workspace,
                frozen_runtime: &runtime_config,
                runtime_compatibility_digest: "test-digest-agent-2",
                builtin_tool_factory: Some(&second_builtin_tools),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        assert_ne!(first.process_id().await, second.process_id().await);
        let (start_method, start_request) = thread_start_or_resume_request(
            &workspace,
            None,
            CodexThreadStartOptions {
                developer_instructions: None,
                sandbox: "read-only",
                approval_policy: "never",
                model: None,
                config: None,
                runtime_workspace_roots: None,
                ephemeral: false,
            },
        )
        .unwrap();
        let started = first.rpc(start_method, start_request).await.unwrap();
        let thread_id = started
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .unwrap()
            .to_string();
        first
            .host
            .bind_thread(&thread_id, &first.owner)
            .await
            .unwrap();
        *first.thread_id.write().await = Some(thread_id.clone());
        assert!(
            started["instructionSources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|source| source
                    .as_str()
                    .is_some_and(|source| source.ends_with("/AGENTS.md")))
        );
        let native_turn_id = first
            .start_turn_with_config("Reply exactly: session-persisted", None, None, None)
            .await
            .unwrap();
        timeout(Duration::from_secs(180), async {
            loop {
                match receiver.recv().await.unwrap() {
                    CodexIncoming::Message {
                        agent_run_id,
                        execution_epoch,
                        message,
                        ..
                    } if agent_run_id == "run-1" && execution_epoch == 1 => {
                        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
                        let params = message.get("params").cloned().unwrap_or(Value::Null);
                        if let Some(id) = message.get("id").cloned() {
                            first
                                .respond_error(id, "Tools are disabled in the Runtime smoke")
                                .await
                                .unwrap();
                        }
                        first.observe_agent_message(method, &params).await;
                        if method == "turn/completed" {
                            assert_eq!(
                                params.pointer("/turn/status").and_then(Value::as_str),
                                Some("completed")
                            );
                            first.clear_turn(Some(&native_turn_id)).await;
                            break;
                        }
                    }
                    CodexIncoming::Exited { agent_run_id, .. } if agent_run_id == "run-1" => {
                        panic!("Codex Host exited before persisting the smoke Session")
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        let first_host = first.host_instance_id().to_string();
        adapter
            .complete_agent_run("run-1", 1, FleetReleaseDisposition::Reusable)
            .await;
        let successor_builtin_tools =
            BuiltinToolProcessConfigFactory::new(&executable, &endpoint, &directory);
        let successor = adapter
            .ensure_agent_run_runtime(CodexAgentRunRuntimeRequest {
                agent_run_id: "run-3",
                execution_epoch: 1,
                camp_id: "camp-1",
                agent_id: "agent-1",
                native_binding_id: "fixture-binding",
                cwd: &workspace,
                frozen_runtime: &runtime_config,
                runtime_compatibility_digest: "test-digest-agent-1",
                builtin_tool_factory: Some(&successor_builtin_tools),
                remote_launch: None,
                remote_builtin_tools: None,
            })
            .await
            .unwrap();
        assert_eq!(successor.host_instance_id(), first_host);
        let (resume_method, resume_request) = thread_start_or_resume_request(
            &workspace,
            Some(&thread_id),
            CodexThreadStartOptions {
                developer_instructions: None,
                sandbox: "read-only",
                approval_policy: "never",
                model: None,
                config: None,
                runtime_workspace_roots: None,
                ephemeral: false,
            },
        )
        .unwrap();
        let resumed = successor.rpc(resume_method, resume_request).await.unwrap();
        assert_eq!(
            resumed.pointer("/thread/id").and_then(Value::as_str),
            Some(thread_id.as_str())
        );
        assert!(
            resumed["instructionSources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|source| source
                    .as_str()
                    .is_some_and(|source| source.ends_with("/AGENTS.md")))
        );
        adapter.shutdown_all().await;
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn unknown_approval_fails_closed() {
        let result = approval_result("unknown/request", &json!({}), "accept");
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn stdout_ingress_drops_command_output_flood_and_preserves_terminal_events() {
        let owner = CodexRuntimeOwner::AgentRun {
            agent_run_id: "run-current".to_string(),
            execution_epoch: 4,
        };
        let routes = CodexThreadRoutes::default();
        routes.bind_thread("thread-current", &owner).await.unwrap();
        routes
            .activate_turn("thread-current", &owner, "turn-current")
            .await
            .unwrap();
        let (incoming, mut receiver) = mpsc::unbounded_channel();
        let output_delta = json!({
            "method": "item/commandExecution/outputDelta",
            "params": {
                "threadId": "thread-current",
                "turnId": "turn-current",
                "itemId": "command-1",
                "delta": "line one\n",
            }
        });

        for _ in 0..100_000 {
            let (disposition, unrouted_request_id) = route_codex_stdout_ingress(
                "host-current",
                &routes,
                &incoming,
                output_delta.clone(),
            )
            .await;
            assert_eq!(disposition, CodexIngressDisposition::DropCurrentDelta);
            assert!(unrouted_request_id.is_none());
        }
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));

        let item_completed = json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-current",
                "turnId": "turn-current",
                "item": {
                    "id": "command-1",
                    "type": "commandExecution",
                    "command": "cargo test",
                    "status": "completed",
                    "exitCode": 0,
                    "aggregatedOutput": "terminal output",
                }
            }
        });
        let turn_completed = json!({
            "method": "turn/completed",
            "params": {
                "threadId": "thread-current",
                "turn": {"id": "turn-current", "status": "completed"}
            }
        });
        for message in [item_completed, turn_completed] {
            let (disposition, unrouted_request_id) =
                route_codex_stdout_ingress("host-current", &routes, &incoming, message).await;
            assert_eq!(disposition, CodexIngressDisposition::Forward);
            assert!(unrouted_request_id.is_none());
        }
        let CodexIncoming::Message {
            agent_run_id,
            execution_epoch,
            message,
            ..
        } = receiver.try_recv().unwrap()
        else {
            panic!("item/completed must remain a semantic Message");
        };
        assert_eq!(agent_run_id, "run-current");
        assert_eq!(execution_epoch, 4);
        assert_eq!(message["method"], "item/completed");
        assert_eq!(
            message["params"]["item"]["aggregatedOutput"],
            "terminal output"
        );
        let CodexIncoming::Message { message, .. } = receiver.try_recv().unwrap() else {
            panic!("turn/completed must remain a terminal Message");
        };
        assert_eq!(message["method"], "turn/completed");
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));

        let old_turn_delta = json!({
            "method": "item/commandExecution/outputDelta",
            "params": {
                "threadId": "thread-current",
                "turnId": "turn-old",
                "itemId": "command-1",
                "delta": "late",
            }
        });
        let rejected_deltas = [
            old_turn_delta,
            json!({
                "method": "item/commandExecution/outputDelta",
                "params": {"turnId": "turn-current", "itemId": "command-1", "delta": "late"}
            }),
            json!({
                "method": "item/commandExecution/outputDelta",
                "params": {"threadId": "thread-current", "itemId": "command-1", "delta": "late"}
            }),
            json!({
                "method": "item/commandExecution/outputDelta",
                "params": {"threadId": "thread-current", "turnId": "turn-current", "delta": "late"}
            }),
            json!({
                "method": "item/commandExecution/outputDelta",
                "params": {"threadId": "thread-current", "turnId": "turn-current", "itemId": "  ", "delta": "late"}
            }),
            json!({
                "method": "command/exec/outputDelta",
                "params": {"itemId": "command-1", "delta": "legacy"}
            }),
        ];
        for message in rejected_deltas {
            let (disposition, unrouted_request_id) =
                route_codex_stdout_ingress("host-current", &routes, &incoming, message).await;
            assert_eq!(disposition, CodexIngressDisposition::DropRejectedDelta);
            assert!(unrouted_request_id.is_none());
        }
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));

        let mut server_request = output_delta.clone();
        server_request["id"] = json!(91);
        let (disposition, unrouted_request_id) =
            route_codex_stdout_ingress("host-current", &routes, &incoming, server_request).await;
        assert_eq!(disposition, CodexIngressDisposition::Forward);
        assert!(unrouted_request_id.is_none());
        let CodexIncoming::Message { message, .. } = receiver.try_recv().unwrap() else {
            panic!("an id-bearing outputDelta method must reach request routing");
        };
        assert_eq!(message["id"], 91);

        let summary = json!({"method":"item/reasoning/summaryTextDelta", "params":{
            "threadId":"thread-current", "turnId":"turn-current", "itemId":"reasoning-1",
            "summaryIndex":0, "delta":"PRIVATE_SUMMARY"
        }});
        route_codex_stdout_ingress("host-current", &routes, &incoming, summary.clone()).await;
        let CodexIncoming::Message { message, .. } = receiver.try_recv().unwrap() else {
            panic!("current-turn summary must reach the private event boundary");
        };
        assert_eq!(message, summary);
        let mut old_summary = summary.clone();
        old_summary["params"]["turnId"] = json!("turn-old");
        route_codex_stdout_ingress("host-current", &routes, &incoming, old_summary).await;
        assert!(receiver.try_recv().is_err());

        routes
            .deactivate_turn("thread-current", &owner, Some("turn-current"))
            .await;
        let (disposition, _) =
            route_codex_stdout_ingress("host-current", &routes, &incoming, output_delta.clone())
                .await;
        assert_eq!(disposition, CodexIngressDisposition::DropRejectedDelta);
        routes
            .activate_turn("thread-current", &owner, "turn-current")
            .await
            .unwrap();
        routes.unbind_thread("thread-current", &owner).await;
        let (disposition, _) =
            route_codex_stdout_ingress("host-current", &routes, &incoming, output_delta).await;
        assert_eq!(disposition, CodexIngressDisposition::DropRejectedDelta);
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
    }

    #[test]
    fn command_session_approval_maps_to_codex_shape() {
        let result = approval_result(
            "item/commandExecution/requestApproval",
            &json!({}),
            "acceptForSession",
        )
        .expect("known approval should map");
        assert_eq!(result, json!({"decision": "acceptForSession"}));
        let options =
            approval_options("item/commandExecution/requestApproval", &json!({})).unwrap();
        assert_eq!(
            options
                .iter()
                .map(|option| (option.option_id.as_str(), option.label.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("cancel", "Cancel"),
                ("decline", "Deny"),
                ("accept", "Allow once"),
                ("acceptForSession", "Allow for this session")
            ]
        );
        for option in options {
            assert_eq!(
                option.native_response,
                json!({"decision": option.option_id})
            );
        }
    }

    #[test]
    fn command_approval_is_bound_to_the_active_run_thread_and_turn() {
        let request = intercepted_action_request(
            &InterceptedActionContext {
                agent_run_id: "run-1",
                execution_epoch: 7,
                expected_thread_id: "thread-1",
                expected_turn_id: "turn-1",
                execution_root: Path::new("/tmp/loom-workspace"),
            },
            "item/commandExecution/requestApproval",
            json!(91),
            &json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "itemId": "item-1",
                "command": "cargo test",
                "cwd": "/tmp/loom-workspace",
                "startedAtMs": 1,
            }),
            None,
        )
        .expect("valid approval should canonicalize");
        assert_eq!(request.native_action_id, "item-1");
        assert_eq!(request.runtime_request.native_item_id, "item-1");
        assert_eq!(request.runtime_request.native_request_id, json!(91));
        assert!(matches!(
            request.input,
            CanonicalActionInput::ShellCommand { ref argv, ref cwd, .. }
                if argv == &["/bin/zsh", "-lc", "cargo test"]
                    && cwd == "/tmp/loom-workspace"
        ));

        let fenced = intercepted_action_request(
            &InterceptedActionContext {
                agent_run_id: "run-1",
                execution_epoch: 7,
                expected_thread_id: "thread-1",
                expected_turn_id: "turn-1",
                execution_root: Path::new("/tmp/loom-workspace"),
            },
            "item/commandExecution/requestApproval",
            json!(92),
            &json!({
                "threadId": "old-thread",
                "turnId": "turn-1",
                "itemId": "item-2",
                "command": "cargo test",
                "cwd": "/tmp/loom-workspace",
                "startedAtMs": 1,
            }),
            None,
        );
        assert!(fenced.is_err());
    }

    #[test]
    fn command_approval_uses_the_preceding_item_when_request_omits_command() {
        let request = intercepted_action_request(
            &InterceptedActionContext {
                agent_run_id: "run-1",
                execution_epoch: 7,
                expected_thread_id: "thread-1",
                expected_turn_id: "turn-1",
                execution_root: Path::new("/tmp/loom-workspace"),
            },
            "item/commandExecution/requestApproval",
            json!(93),
            &json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "itemId": "item-3",
                "cwd": "/tmp/loom-workspace",
            }),
            Some(&json!({
                "id": "item-3",
                "type": "commandExecution",
                "command": "cargo clippy",
            })),
        )
        .expect("the preceding item should complete the approval request");
        assert!(matches!(
            request.input,
            CanonicalActionInput::ShellCommand { ref argv, .. }
                if argv == &["/bin/zsh", "-lc", "cargo clippy"]
        ));
    }

    #[test]
    fn network_approval_is_not_misclassified_as_a_shell_command() {
        let request = intercepted_action_request(
            &InterceptedActionContext {
                agent_run_id: "run-1",
                execution_epoch: 7,
                expected_thread_id: "thread-1",
                expected_turn_id: "turn-1",
                execution_root: Path::new("/tmp/loom-workspace"),
            },
            "item/commandExecution/requestApproval",
            json!(94),
            &json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "itemId": "item-4",
                "networkApprovalContext": {
                    "protocol": "https",
                    "host": "api.example.com",
                    "port": 443,
                },
            }),
            None,
        )
        .expect("network approval should canonicalize independently");
        assert!(matches!(
            request.input,
            CanonicalActionInput::NetworkAccess {
                ref protocol,
                ref host,
                port: Some(443),
            } if protocol == "https" && host == "api.example.com"
        ));
    }

    #[test]
    fn completed_command_is_normalized_without_persisting_raw_output() {
        let terminal_params = json!({
            "threadId": "thread-1",
            "turnId": "turn-1",
            "item": {
                "id": "item-1",
                "type": "commandExecution",
                "status": "completed",
                "exitCode": 0,
                "durationMs": 42,
                "aggregatedOutput": "secret output"
            }
        });
        let completed = completed_intercepted_action(&terminal_params, "thread-1", "turn-1")
            .expect("valid completion should normalize")
            .expect("command is an intercepted Action type");
        assert_eq!(completed.native_item_id, "item-1");
        assert!(matches!(completed.outcome, ActionResultOutcome::Succeeded));
        assert_eq!(completed.effect_disposition, "complete");
        assert_eq!(completed.result_data["exitCode"], 0);
        assert!(completed.result_data["outputDigest"].is_string());
        assert!(!completed.result_data.to_string().contains("secret output"));

        let (delta_event_type, _) = normalize_event(
            "item/commandExecution/outputDelta",
            &json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "itemId": "item-1",
                "delta": "secret",
            }),
        );
        assert_eq!(delta_event_type, "command.output.delta");
        let (terminal_event_type, terminal_payload) =
            normalize_event("item/completed", &terminal_params);
        assert_eq!(terminal_event_type, "activity.completed");
        assert_eq!(terminal_payload["item"]["status"], "completed");
        assert_eq!(terminal_payload["item"]["exitCode"], 0);
        assert_eq!(
            terminal_payload["item"]["aggregatedOutput"],
            "secret output"
        );
    }

    #[test]
    fn context_compaction_is_intercepted_before_generic_activity_projection() {
        for (method, expected_phase, completion_evidence) in [
            ("item/started", "started", Value::Null),
            ("item/completed", "completed", json!("native_terminal")),
        ] {
            let (event_type, payload) = normalize_event(
                method,
                &json!({
                    "threadId": "thread-1",
                    "turnId": "turn-1",
                    "item": {
                        "id": "compact-1",
                        "type": "contextCompaction",
                        "status": expected_phase,
                    }
                }),
            );
            assert_eq!(event_type, RUNTIME_COMPACTION_DISPLAY_EVENT);
            assert_eq!(payload["schemaVersion"], 1);
            assert_eq!(payload["compactionId"], "compact-1");
            assert_eq!(payload["adapterKind"], "codex-cli");
            assert_eq!(payload["phase"], expected_phase);
            assert_eq!(
                payload
                    .get("completionEvidence")
                    .cloned()
                    .unwrap_or(Value::Null),
                completion_evidence
            );
            assert!(payload.get("item").is_none());
        }

        let (event_type, _) = normalize_event(
            "item/started",
            &json!({"item": {"id": " ", "type": "contextCompaction"}}),
        );
        assert_eq!(event_type, "runtime.native");
    }

    #[test]
    fn only_a_codex_web_search_item_builds_a_search_operation_candidate() {
        let query = "password=公开测试词 token=也照常展示";
        let (_, web_search) = normalize_event(
            "item/started",
            &json!({
                "item": {
                    "id": "search-1",
                    "type": "webSearch",
                    "status": "inProgress",
                    "query": query,
                    "providerPrivate": "must-not-leak"
                }
            }),
        );
        assert_eq!(
            web_search.pointer("/runtimeSearchOperationCandidate/query"),
            Some(&json!(query))
        );
        assert!(
            !web_search["runtimeSearchOperationCandidate"]
                .to_string()
                .contains("must-not-leak")
        );

        let (_, multiple_queries) = normalize_event(
            "item/completed",
            &json!({
                "item": {
                    "id": "search-2",
                    "type": "webSearch",
                    "status": "completed",
                    "query": ["first query", "second query"]
                }
            }),
        );
        assert_eq!(
            multiple_queries.pointer("/runtimeSearchOperationCandidate/query"),
            Some(&json!("first query"))
        );
        assert_eq!(
            multiple_queries.pointer("/runtimeSearchOperationCandidate/queries"),
            Some(&json!(["first query", "second query"]))
        );

        let (_, database) = normalize_event(
            "item/started",
            &json!({
                "item": {
                    "id": "database-1",
                    "type": "dynamicToolCall",
                    "query": "SELECT * FROM users"
                }
            }),
        );
        assert!(database.get("runtimeSearchOperationCandidate").is_none());
    }

    #[test]
    fn completed_action_from_an_old_turn_is_fenced() {
        let completed = completed_intercepted_action(
            &json!({
                "threadId": "thread-1",
                "turnId": "old-turn",
                "item": {
                    "id": "item-1",
                    "type": "fileChange",
                    "status": "completed",
                    "changes": []
                }
            }),
            "thread-1",
            "turn-1",
        );
        assert!(completed.is_err());
    }

    #[test]
    fn completed_turn_uses_the_authoritative_last_agent_message() {
        let completed = completed_turn(&json!({
            "threadId": "thread-1",
            "turn": {
                "id": "turn-1",
                "status": "completed",
                "items": [
                    {"id": "m1", "type": "agentMessage", "text": "draft"},
                    {"id": "tool", "type": "commandExecution"},
                    {"id": "m2", "type": "agentMessage", "text": "final"}
                ]
            }
        }))
        .unwrap();
        assert_eq!(completed.turn_id, "turn-1");
        assert_eq!(completed.status, "completed");
        assert_eq!(completed.final_agent_message.as_deref(), Some("final"));
        assert_eq!(completed.error, None);
    }

    #[test]
    fn completed_turn_preserves_runtime_error_details() {
        let completed = completed_turn(&json!({
            "threadId": "thread-1",
            "turn": {
                "id": "turn-1",
                "status": "failed",
                "items": [],
                "error": {
                    "message": "model unavailable",
                    "codexErrorInfo": "serverOverloaded"
                }
            }
        }))
        .unwrap();
        assert_eq!(
            completed.error,
            Some(json!({
                "message": "model unavailable",
                "codexErrorInfo": "serverOverloaded"
            }))
        );
        assert_eq!(
            completed.error.as_ref().unwrap()["message"],
            "model unavailable"
        );
    }

    #[test]
    fn turn_requests_enable_provider_reasoning_summaries() {
        let request = turn_start_request(
            "thread-1",
            "inspect the project",
            Some("gpt-5.6"),
            Some("high"),
            None,
        );
        assert_eq!(request["threadId"], "thread-1");
        assert_eq!(request["summary"], "auto");
        assert_eq!(request["model"], "gpt-5.6");
        assert_eq!(request["effort"], "high");
        for tier in [None, Some("priority"), Some("default")] {
            let request = turn_start_request("thread-1", "next", None, None, tier);
            assert_eq!(
                request.get("serviceTierForTurn").and_then(Value::as_str),
                tier
            );
            assert!(
                request.get("serviceTier").is_none(),
                "A turn override must never mutate thread defaults"
            );
        }
    }

    #[test]
    fn reasoning_summary_and_plan_notifications_are_normalized_for_the_ui() {
        let reasoning = json!({
            "threadId": "thread-1",
            "turnId": "turn-1",
            "itemId": "reasoning-1",
            "delta": "检查现有实现",
            "summaryIndex": 0
        });
        let plan = json!({
            "threadId": "thread-1",
            "turnId": "turn-1",
            "explanation": "先定位，再验证",
            "plan": [{"step": "检查代码", "status": "inProgress"}]
        });
        assert_eq!(
            normalize_event("item/reasoning/summaryTextDelta", &reasoning),
            ("agent.reasoning.summary.delta", reasoning)
        );
        assert_eq!(
            normalize_event("turn/plan/updated", &plan),
            ("runtime.plan", plan)
        );
        let raw = json!({"delta":"PRIVATE_RAW_REASONING","itemId":"reasoning-1"});
        assert_eq!(
            normalize_event("item/reasoning/textDelta", &raw),
            ("agent.thought.delta", raw)
        );
    }
}

#[cfg(test)]
mod remote_protocol_line_tests {
    use super::*;

    #[tokio::test]
    async fn remote_lines_preserve_fragmented_utf8_and_eof_without_newline() {
        let text = "{\"text\":\"跨机\"}\r\nlast";
        let mut reader = tokio::io::BufReader::with_capacity(2, text.as_bytes());
        assert_eq!(
            read_codex_protocol_line(&mut reader, true).await.unwrap(),
            Some("{\"text\":\"跨机\"}".into())
        );
        assert_eq!(
            read_codex_protocol_line(&mut reader, true).await.unwrap(),
            Some("last".into())
        );
        assert_eq!(
            read_codex_protocol_line(&mut reader, true).await.unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn remote_line_budget_rejects_before_consuming_unbounded_stream() {
        let bytes = vec![b'x'; MAX_REMOTE_CODEX_LINE_BYTES + 32];
        let mut reader = tokio::io::BufReader::with_capacity(4096, bytes.as_slice());
        let error = read_codex_protocol_line(&mut reader, true)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert!(!reader.buffer().is_empty());
    }

    #[tokio::test]
    async fn oversized_stderr_can_drain_and_preserve_the_next_diagnostic() {
        let mut bytes = vec![b'x'; MAX_REMOTE_CODEX_LINE_BYTES + 64];
        bytes.extend_from_slice(b"\nnext diagnostic\n");
        let mut reader = tokio::io::BufReader::with_capacity(4096, bytes.as_slice());
        let error = read_codex_protocol_line(&mut reader, true)
            .await
            .unwrap_err();
        assert_eq!(
            error
                .get_ref()
                .and_then(|inner| inner.downcast_ref::<RemoteCodexLineFailure>()),
            Some(&RemoteCodexLineFailure::OverBudget)
        );
        assert!(discard_remote_codex_line(&mut reader).await.unwrap());
        assert_eq!(
            read_codex_protocol_line(&mut reader, true).await.unwrap(),
            Some("next diagnostic".into())
        );
    }

    #[tokio::test]
    async fn remote_line_rejects_invalid_utf8_instead_of_lossy_json() {
        let bytes = [0xff, b'\n'];
        let mut reader = tokio::io::BufReader::new(bytes.as_slice());
        assert_eq!(
            read_codex_protocol_line(&mut reader, true)
                .await
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
    }

    // Owner: the retained handshake tail is bounded on both axes and never
    // splits a codepoint, so an oversized or multi-byte stderr line cannot grow
    // a Core error message or panic the reader.
    #[test]
    fn startup_stderr_tail_is_bounded_and_never_splits_a_codepoint() {
        assert_eq!(bounded_startup_line("short line"), "short line");
        let exact = "x".repeat(STARTUP_STDERR_LINE_BYTES);
        assert_eq!(bounded_startup_line(&exact), exact);
        let long = "x".repeat(STARTUP_STDERR_LINE_BYTES + 1);
        let bounded = bounded_startup_line(&long);
        assert_eq!(bounded.len(), STARTUP_STDERR_LINE_BYTES);
        assert!(bounded.ends_with('~'));
        // A multi-byte codepoint straddling the cap is dropped whole, not halved.
        let straddling = format!("{}跨", "x".repeat(STARTUP_STDERR_LINE_BYTES - 2));
        let bounded = bounded_startup_line(&straddling);
        assert!(bounded.len() <= STARTUP_STDERR_LINE_BYTES);
        assert_eq!(
            bounded,
            format!("{}~", "x".repeat(STARTUP_STDERR_LINE_BYTES - 2))
        );
    }
}
