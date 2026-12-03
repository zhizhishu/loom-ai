//! Node-side admission and private materialization of a frozen member bundle.
//! Native flags are derived here; the wire never supplies flags or absolute destinations.
use std::{
    collections::BTreeSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use loom_protocol::run_bundle::{
    ADAPTER_CLAUDE_CODE, ADAPTER_CODEX_CLI, BundleArtifact, BundleExpectation, RunBundleV1,
    canonical_adapter_kind, decode_file, validate,
};
use serde_json::Value;

pub(crate) struct PreparedRunBundle {
    root: PathBuf,
    args: Vec<String>,
    environment: Vec<(String, String)>,
}

impl PreparedRunBundle {
    pub(crate) fn args(&self) -> &[String] {
        &self.args
    }

    pub(crate) fn environment(&self) -> &[(String, String)] {
        &self.environment
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn skill_root(&self) -> Result<String, &'static str> {
        native_path(&self.root.join("skills"))
    }
}

impl Drop for PreparedRunBundle {
    fn drop(&mut self) {
        // Only this fresh UUID-named owner directory is ours. Refuse a replaced
        // symlink/reparse path rather than following it during cleanup.
        if owned_directory(&self.root).is_ok() {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

/// Pure checks happen before filesystem work or process registration.
pub(crate) fn admit(
    bundle: &RunBundleV1,
    run_id: &str,
    attempt: u32,
    adapter_kind: &str,
    args: &[String],
) -> Result<(), &'static str> {
    // Legacy Start never carries a credential reference: only the typed pipe
    // path resolves one. Refuse the newer shape instead of ignoring it.
    if bundle.version != loom_protocol::run_bundle::RUN_BUNDLE_VERSION {
        return Err(loom_protocol::run_bundle::BundleReject::Version.code());
    }
    admit_internal(bundle, run_id, attempt, adapter_kind, args, None)
}

fn admit_internal(
    bundle: &RunBundleV1, run_id: &str, attempt: u32, adapter_kind: &str,
    args: &[String], hook_grant: Option<&loom_protocol::command_hooks::CodexHookGrantV1>,
) -> Result<(), &'static str> {
    validate(
        bundle,
        &BundleExpectation {
            run_id,
            attempt,
            adapter_kind,
        },
    )
    .map_err(|error| error.code())?;
    let runtime = canonical_adapter_kind(adapter_kind).ok_or("bundle_adapter")?;
    // A capability-bundle dialect is not native launch support. Keep Pi/DSH
    // closed until their own materialization exists; never use Codex's fallback.
    if !matches!(runtime, ADAPTER_CODEX_CLI | ADAPTER_CLAUDE_CODE) {
        return Err("bundle_runtime_unsupported");
    }
    validate_base_args(runtime, args)?;
    if runtime == ADAPTER_CODEX_CLI
        && bundle
            .files
            .iter()
            .any(|file| file.artifact == BundleArtifact::RuntimeSettings)
    {
        // Legacy Start never carries a grant. Only v2 typed pipe admission can
        // materialize reviewed definitions; the A native driver still must obtain
        // standard thread-local native trust for the exact metadata hash.
        hook_grant.ok_or("bundle_hooks_trust_required")?.validate(bundle)?;
    } else if hook_grant.is_some() {
        return Err("bundle_hook_grant_unexpected");
    }
    for file in &bundle.files {
        if matches!(
            file.artifact,
            BundleArtifact::McpConfig | BundleArtifact::RuntimeSettings
        ) {
            let bytes = decode_file(file).map_err(|error| error.code())?;
            let value: Value =
                serde_json::from_slice(&bytes).map_err(|_| "bundle_native_config")?;
            let object = value.as_object().ok_or("bundle_native_config")?;
            let key = match file.artifact {
                BundleArtifact::RuntimeSettings => "hooks",
                _ if runtime == ADAPTER_CODEX_CLI => "mcp_servers",
                _ => "mcpServers",
            };
            if file.artifact == BundleArtifact::RuntimeSettings && runtime == ADAPTER_CLAUDE_CODE {
                if object.is_empty()
                    || object.keys().any(|name| name != "hooks" && name != "env")
                    || object.get("hooks").is_some_and(|value| !value.is_object())
                {
                    return Err("bundle_native_config");
                }
                if let Some(env) = object.get("env") {
                    let expected = serde_json::json!({
                        "CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1",
                        "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS":"1"
                    });
                    if env != &expected {
                        return Err("bundle_native_config");
                    }
                }
            } else if object.len() != 1 || !object.get(key).is_some_and(Value::is_object) {
                return Err("bundle_native_config");
            }
        }
    }
    Ok(())
}

pub(crate) fn materialize(
    data_dir: &Path,
    bundle: &RunBundleV1,
    run_id: &str,
    attempt: u32,
    adapter_kind: &str,
    base_args: &[String],
) -> Result<PreparedRunBundle, &'static str> {
    materialize_internal(
        data_dir,
        bundle,
        run_id,
        attempt,
        adapter_kind,
        base_args,
        CodexMcpMode::LaunchOverride,
        None,
    )
}

#[derive(Clone, Copy)]
enum CodexMcpMode {
    LaunchOverride,
    ThreadConfiguration,
}

#[allow(clippy::too_many_arguments)]
fn materialize_internal(
    data_dir: &Path,
    bundle: &RunBundleV1,
    run_id: &str,
    attempt: u32,
    adapter_kind: &str,
    base_args: &[String],
    codex_mcp_mode: CodexMcpMode,
    hook_grant: Option<&loom_protocol::command_hooks::CodexHookGrantV1>,
) -> Result<PreparedRunBundle, &'static str> {
    admit_internal(bundle, run_id, attempt, adapter_kind, base_args, hook_grant)?;
    let codex_hooks = if hook_grant.is_some() {
        Some(loom_protocol::command_hooks::settings(bundle)?
            .ok_or("bundle_hook_settings_required")?.1)
    } else { None };
    let parent = data_dir
        .canonicalize()
        .map_err(|_| "bundle_private_storage")?;
    let root = parent.join(format!(
        "bundle-{run_id}-{attempt}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let root = create_private_directory(&root)?;
    let mut prepared = PreparedRunBundle {
        root,
        args: Vec::new(),
        environment: Vec::new(),
    };
    let skill_root = native_path(&prepared.root.join("skills"))?;
    let runtime = canonical_adapter_kind(adapter_kind).ok_or("bundle_adapter")?;
    let mut instructions = None;
    let mut mcp = None;
    let mut settings = None;
    for file in &bundle.files {
        let mut bytes = decode_file(file).map_err(|error| error.code())?;
        if file.artifact == BundleArtifact::BootstrapPrompt {
            let text = std::str::from_utf8(&bytes).map_err(|_| "bundle_content")?;
            bytes = relocate_skill_roots(
                text,
                bundle.source_skill_root.as_deref(),
                &skill_root,
                bundle,
            )?
            .into_bytes();
            instructions = Some(String::from_utf8(bytes.clone()).map_err(|_| "bundle_content")?);
        }
        let path = prepared.root.join(&file.path);
        private_parents(&prepared.root, path.parent().ok_or("bundle_path")?)?;
        let mut output = loom_private_storage::create_private_new_file(&path)
            .map_err(|_| "bundle_private_storage")?;
        output
            .write_all(&bytes)
            .map_err(|_| "bundle_private_storage")?;
        output.sync_all().map_err(|_| "bundle_private_storage")?;
        if file.artifact == BundleArtifact::McpConfig {
            mcp =
                Some(serde_json::from_slice::<Value>(&bytes).map_err(|_| "bundle_native_config")?);
        } else if file.artifact == BundleArtifact::RuntimeSettings {
            settings = Some(path);
        }
    }
    let instructions = instructions.ok_or("bundle_missing_bootstrap")?;
    let mut native = Vec::new();
    if runtime == ADAPTER_CLAUDE_CODE {
        native.extend([
            "--append-system-prompt-file".to_string(),
            native_path(&prepared.root.join("bootstrap.txt"))?,
        ]);
        if mcp.is_some() {
            native.extend([
                "--mcp-config".to_string(),
                native_path(&prepared.root.join("mcp.json"))?,
            ]);
        }
        if let Some(path) = settings {
            native.extend(["--settings".to_string(), native_path(&path)?]);
        }
    } else {
        native.extend([
            "-c".to_string(),
            format!(
                "developer_instructions={}",
                toml_expression(&Value::String(instructions))?
            ),
        ]);
        // Persistent app-server Hosts first read actual native configuration.
        // Their selected external MCP is applied by the existing thread config
        // projection; a launch override would falsely appear as native-owned.
        if let Some(mcp) = mcp.filter(|_| matches!(codex_mcp_mode, CodexMcpMode::LaunchOverride)) {
            native.extend([
                "-c".to_string(),
                format!("mcp_servers={}", toml_expression(&mcp["mcp_servers"])?),
            ]);
        }
        if let Some(settings) = codex_hooks {
            // Keys were checked by command_hooks::parse before any filesystem write.
            // No hooks.state, profile, feature or managed-policy switch is introduced.
            for (event, groups) in settings["hooks"].as_object().ok_or("bundle_hook_events_object")? {
                native.extend(["-c".to_string(),
                    format!("hooks.{event}={}", toml_expression(groups)?)]);
            }
        }
    }
    // Prefix native global overrides before the verb/task; an argument after
    // "--" or a positional task must never swallow the bundle's own flags.
    native.extend_from_slice(base_args);
    #[cfg(windows)]
    if native
        .iter()
        .map(|arg| arg.encode_utf16().count() + 3)
        .sum::<usize>()
        > 28_000
    {
        return Err("bundle_native_args_too_large");
    }
    #[cfg(not(windows))]
    if native.iter().any(|arg| arg.len() > 120 * 1024) {
        return Err("bundle_native_args_too_large");
    }
    prepared.args = native;
    Ok(prepared)
}

/// Trusted persistent Host projection. File arguments are typed references into
/// this immutable packet, never A's private absolute paths. The legacy Start
/// validator remains closed to arbitrary caller -c or native config flags.
pub(crate) fn materialize_pipe(
    data_dir: &Path,
    launch: &loom_protocol::process_pipe::ProcessOpenV1,
) -> Result<PreparedRunBundle, &'static str> {
    materialize_pipe_with_dsh(data_dir, launch, None)
}

pub(crate) fn materialize_pipe_with_dsh(
    data_dir: &Path,
    launch: &loom_protocol::process_pipe::ProcessOpenV1,
    dsh_modules: Option<&crate::installation_catalog::DshNativeModules>,
) -> Result<PreparedRunBundle, &'static str> {
    use loom_protocol::process_pipe::ProcessArgument;
    launch.validate()?;
    let bundle = launch.bundle.as_ref().ok_or("pipe_bundle_required")?;
    let runtime = canonical_adapter_kind(&launch.adapter_kind).ok_or("bundle_adapter")?;
    if runtime == loom_protocol::run_bundle::ADAPTER_PI {
        return materialize_pi(data_dir, launch, bundle);
    }
    if runtime == loom_protocol::run_bundle::ADAPTER_DEEPSEEK_HARNESS {
        if loom_protocol::run_bundle::dsh_remote_settings(bundle).map_err(|error| error.code())?.is_none() {
            return Err("bundle_runtime_unsupported");
        }
        return materialize_dsh(data_dir, launch, bundle, dsh_modules.ok_or("dsh_native_modules_required")?);
    }
    let mut base = Vec::new();
    let mut controlled = Vec::new();
    let mut bound = BTreeSet::new();
    let mut index = 0;
    while index < launch.args.len() {
        let ProcessArgument::Literal { value } = &launch.args[index] else {
            return Err("pipe_material_argument");
        };
        let file_artifact = match value.as_str() {
            "--append-system-prompt-file" if runtime == ADAPTER_CLAUDE_CODE => {
                Some(BundleArtifact::BootstrapPrompt)
            }
            "--settings" if runtime == ADAPTER_CLAUDE_CODE => Some(BundleArtifact::RuntimeSettings),
            "--mcp-config" if runtime == ADAPTER_CLAUDE_CODE => Some(BundleArtifact::McpConfig),
            _ => None,
        };
        if let Some(artifact) = file_artifact {
            let Some(ProcessArgument::MaterializedFile { path }) = launch.args.get(index + 1)
            else {
                return Err("pipe_material_argument");
            };
            if !bundle
                .files
                .iter()
                .any(|file| file.artifact == artifact && &file.path == path)
                || !bound.insert(artifact)
            {
                return Err("pipe_material_argument");
            }
            index += 2;
            continue;
        }
        if runtime == ADAPTER_CODEX_CLI && value == "-c" {
            let Some(ProcessArgument::Literal {
                value: configuration,
            }) = launch.args.get(index + 1)
            else {
                return Err("pipe_native_config");
            };
            if !matches!(
                configuration.as_str(),
                "allow_login_shell=false"
                    | "features.shell_snapshot=false"
                    | "features.memories=false"
                    | "memories.generate_memories=false"
                    | "memories.use_memories=false"
            ) || controlled
                .chunks(2)
                .any(|pair: &[String]| pair.get(1) == Some(configuration))
            {
                return Err("pipe_native_config");
            }
            controlled.extend(["-c".to_string(), configuration.clone()]);
            index += 2;
            continue;
        }
        let flag = value.split('=').next().unwrap_or(value);
        if matches!(flag, "--add-dir" | "--cd" | "-C" | "--cwd" | "--directory")
            || flag.starts_with("-C")
        {
            return Err("pipe_workspace_argument");
        }
        base.push(value.clone());
        index += 1;
    }
    validate_base_args(runtime, &base)?;
    let mut prepared = materialize_internal(
        data_dir,
        bundle,
        &launch.owner.agent_run_id,
        bundle.attempt,
        &launch.adapter_kind,
        &base,
        CodexMcpMode::ThreadConfiguration,
        launch.codex_hook_grant.as_ref(),
    )?;
    controlled.extend(std::mem::take(&mut prepared.args));
    prepared.args = controlled;
    // Recheck after trusted policy flags are restored.
    #[cfg(windows)]
    if prepared
        .args
        .iter()
        .map(|arg| arg.encode_utf16().count() + 3)
        .sum::<usize>()
        > 28_000
    {
        return Err("bundle_native_args_too_large");
    }
    Ok(prepared)
}

fn materialize_pi(
    data_dir: &Path,
    launch: &loom_protocol::process_pipe::ProcessOpenV1,
    bundle: &RunBundleV1,
) -> Result<PreparedRunBundle, &'static str> {
    use sha2::{Digest, Sha256};
    use std::io::{BufRead, BufReader, Read};
    let mut settings = loom_protocol::run_bundle::pi_remote_settings(bundle)
        .map_err(|error| error.code())?.ok_or("bundle_runtime_unsupported")?;
    if u64::try_from(settings.binding.execution_epoch).ok() != Some(launch.owner.execution_epoch)
        || !launch.args.is_empty() || !launch.environment.is_empty() || launch.codex_hook_grant.is_some()
    { return Err("pi_launch_settings_scope"); }
    // These modes require live B-native consumers which must not be simulated.
    if settings.pi_purge.is_some() { return Err("pi_purge_remote_unsupported"); }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "pi_clock")?.as_millis();
    if let Some(grant) = &settings.file_grant {
        if grant.requires_claim || !grant.claim_id.is_empty() {
            return Err("pi_dynamic_grant_remote_unsupported");
        }
        if grant.allowed_tools.iter().any(|tool| tool == "rovai_loom") {
            return Err("pi_workflow_grant_remote_unsupported");
        }
        if grant.expires_at_epoch_ms as u128 <= now { return Err("pi_file_grant_expired"); }
        if bundle.files.iter().any(|file| file.artifact == BundleArtifact::McpConfig) {
            return Err("pi_guarded_mcp_remote_unsupported");
        }
    }
    let parent = data_dir.canonicalize().map_err(|_| "bundle_private_storage")?;
    let cwd = Path::new(&launch.cwd).canonicalize().map_err(|_| "pi_workspace")?;
    let session_parent = parent.join("pi-sessions");
    private_parents(&parent, &session_parent).map_err(|_| "pi_session_storage")?;
    if session_parent.canonicalize().map_err(|_| "pi_session_storage")? != session_parent {
        return Err("pi_session_storage");
    }
    let scope = serde_json::to_vec(&(&launch.session.member_id,
        &launch.session.logical_session_id, &launch.session.workspace_id)).map_err(|_| "pi_session_scope")?;
    let sessions = session_parent.join(format!("{:x}", Sha256::digest(scope)));
    private_parents(&parent, &sessions).map_err(|_| "pi_session_storage")?;
    if sessions.canonicalize().map_err(|_| "pi_session_storage")? != sessions {
        return Err("pi_session_storage");
    }
    let mut resume = None;
    if let Some(expected) = &settings.binding.expected_native_session_id {
        let mut scanned = 0;
        for entry in fs::read_dir(&sessions).map_err(|_| "pi_session_storage")? {
            scanned += 1;
            if scanned > 4096 { return Err("pi_session_scan_limit"); }
            let entry = entry.map_err(|_| "pi_session_storage")?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") { continue; }
            let file = loom_private_storage::open_private_read_file(&path).map_err(|_| "pi_session_file")?;
            let mut reader = BufReader::new(file).take(64 * 1024);
            let mut line = String::new();
            reader.read_line(&mut line).map_err(|_| "pi_session_header")?;
            // Fresh unflushed files may be empty. Never search later records or
            // accept a truncated header as proof of exact native continuation.
            if line.is_empty() { continue; }
            if !line.ends_with('\n') { return Err("pi_session_header"); }
            let header: Value = serde_json::from_str(&line).map_err(|_| "pi_session_header")?;
            if header["type"] != "session" { return Err("pi_session_header"); }
            if header["id"].as_str() == Some(expected) {
                let root = header["cwd"].as_str().ok_or("pi_session_header")?;
                if !Path::new(root).is_absolute()
                    || Path::new(root).canonicalize().map_err(|_| "pi_session_workspace")? != cwd
                    || resume.is_some()
                { return Err("pi_session_workspace"); }
                resume = Some(path.clone());
            }
        }
        if resume.is_none() { return Err("pi_exact_session_unavailable"); }
    }
    let root = create_private_directory(&parent.join(format!("bundle-{}-{}-{}",
        bundle.run_id, bundle.attempt, uuid::Uuid::new_v4().simple())))?;
    let mut prepared = PreparedRunBundle { root, args: Vec::new(), environment: Vec::new() };
    for file in &bundle.files {
        let mut bytes = decode_file(file).map_err(|error| error.code())?;
        if file.artifact == BundleArtifact::BootstrapPrompt {
            let text = std::str::from_utf8(&bytes).map_err(|_| "bundle_content")?;
            settings.binding.bootstrap = relocate_skill_roots(text, bundle.source_skill_root.as_deref(),
                &prepared.skill_root()?, bundle)?;
            settings.binding.bootstrap_payload_digest = format!("{:x}", Sha256::digest(settings.binding.bootstrap.as_bytes()));
            bytes = settings.binding.bootstrap.as_bytes().to_vec();
        }
        let path = prepared.root.join(&file.path);
        private_parents(&prepared.root, path.parent().ok_or("bundle_path")?)?;
        write_pi_file(&path, &bytes)?;
    }
    for (name, source) in [
        ("rovai-pi-host.ts", include_str!("../../loom-core/src/pi/managed-host.ts")),
        ("managed-workflow-tool.ts", include_str!("../../loom-core/src/pi/managed-workflow-tool.ts")),
        ("ask-user-question.mjs", include_str!("../../loom-core/src/pi/adapted/ask-user-question.mjs")),
    ] { write_pi_file(&prepared.root.join(name), source.as_bytes())?; }
    let binding_path = prepared.root.join("binding.json");
    write_pi_file(&binding_path, &serde_json::to_vec(&settings.binding).map_err(|_| "pi_binding")?)?;
    prepared.environment.push(("ROVAI_PI_HOST_BINDING_FILE".into(), native_path(&binding_path)?));
    prepared.environment.push(("PI_TELEMETRY".into(), "0".into()));
    prepared.environment.push(("ROVAI_PI_REMOTE_HOST".into(), "1".into()));
    prepared.args.extend(["--mode".into(), "rpc".into(), "--no-themes".into(),
        "--approve".into(), "--no-extensions".into(), "--session-dir".into(), native_path(&sessions)?]);
    let session_file = match resume {
        Some(path) => path,
        None => {
            // An explicit empty native session prevents Pi's ambient latest-session
            // discovery from borrowing another conversation on a fresh Run.
            let path = sessions.join(format!("{}.jsonl", uuid::Uuid::new_v4()));
            write_pi_file(&path, b"")?;
            path
        }
    };
    prepared.args.extend(["--session".into(), native_path(&session_file)?]);
    if let Some(grant) = settings.file_grant {
        let mut document = serde_json::to_value(&grant).map_err(|_| "pi_file_grant")?;
        document["workspaceReal"] = Value::String(native_path(&cwd)?);
        document["logPath"] = Value::String(native_path(&prepared.root.join("guard.jsonl"))?);
        let grant_path = prepared.root.join("file-grant.json");
        write_pi_file(&grant_path, &serde_json::to_vec(&document).map_err(|_| "pi_file_grant")?)?;
        write_pi_file(&prepared.root.join("rovai-pi-file-guard.ts"), include_str!("../../../scripts/loom-v2-runtime-file-guard.ts").as_bytes())?;
        write_pi_file(&prepared.root.join("question-guard.mjs"), include_str!("../../loom-core/src/pi/question-guard.mjs").as_bytes())?;
        prepared.args.extend(["--tools".into(), format!("{},ask_user_question", grant.allowed_tools.join(",")),
            "--extension".into(), native_path(&prepared.root.join("question-guard.mjs"))?]);
        prepared.environment.push(("ROVAI_PI_FILE_GRANT_FILE".into(), native_path(&grant_path)?));
    }
    let mut entry = "rovai-pi-host.ts";
    if let Some(mcp) = bundle.files.iter().find(|file| file.artifact == BundleArtifact::McpConfig) {
        write_pi_file(&prepared.root.join("managed-mcp.bundle.mjs"), include_str!("../../loom-core/src/pi/managed-mcp.bundle.mjs").as_bytes())?;
        write_pi_file(&prepared.root.join("index.mjs"), b"import host from './rovai-pi-host.ts';\nimport mcp from './managed-mcp.bundle.mjs';\nexport default async function(pi) { host(pi); await mcp(pi); }\n")?;
        let bytes = decode_file(mcp).map_err(|error| error.code())?;
        prepared.environment.extend([
            ("ROVAI_PI_MCP_ROOT".into(), native_path(&prepared.root)?),
            ("ROVAI_PI_MCP_FILE".into(), native_path(&prepared.root.join("mcp.json"))?),
            ("ROVAI_PI_MCP_DIGEST".into(), format!("sha256:{:x}", Sha256::digest(bytes))),
            ("ROVAI_PI_MCP_WORKSPACE".into(), native_path(&cwd)?),
        ]);
        entry = "index.mjs";
    }
    prepared.args.extend(["--extension".into(), native_path(&prepared.root.join(entry))?,
        "--extension".into(), native_path(&prepared.root.join("ask-user-question.mjs"))?]);
    #[cfg(windows)]
    if prepared.args.iter().map(|arg| arg.encode_utf16().count() + 3).sum::<usize>() > 28_000 {
        return Err("bundle_native_args_too_large");
    }
    Ok(prepared)
}

fn materialize_dsh(
    data_dir: &Path,
    launch: &loom_protocol::process_pipe::ProcessOpenV1,
    bundle: &RunBundleV1,
    modules: &crate::installation_catalog::DshNativeModules,
) -> Result<PreparedRunBundle, &'static str> {
    use serde_json::json;
    use sha2::{Digest, Sha256};
    let settings = loom_protocol::run_bundle::dsh_remote_settings(bundle)
        .map_err(|error| error.code())?.ok_or("bundle_runtime_unsupported")?;
    if u64::try_from(settings.execution_epoch).ok() != Some(launch.owner.execution_epoch)
        || !launch.args.is_empty() || !launch.environment.is_empty() || launch.codex_hook_grant.is_some() {
        return Err("dsh_launch_settings_scope");
    }
    if bundle.files.iter().any(|file| file.artifact == BundleArtifact::McpConfig) {
        return Err("dsh_remote_mcp_unsupported");
    }
    modules.validate()?;
    let parent = data_dir.canonicalize().map_err(|_| "bundle_private_storage")?;
    let cwd = Path::new(&launch.cwd).canonicalize().map_err(|_| "dsh_workspace")?;
    let root = create_private_directory(&parent.join(format!("bundle-{}-{}-{}",
        bundle.run_id, bundle.attempt, uuid::Uuid::new_v4().simple())))?;
    let mut prepared = PreparedRunBundle { root, args:Vec::new(), environment:Vec::new() };
    let mut bootstrap = None;
    for file in &bundle.files {
        let mut bytes = decode_file(file).map_err(|error| error.code())?;
        if file.artifact == BundleArtifact::BootstrapPrompt {
            let text = std::str::from_utf8(&bytes).map_err(|_| "bundle_content")?;
            let relocated = relocate_skill_roots(text, bundle.source_skill_root.as_deref(), &prepared.skill_root()?, bundle)?;
            bytes = relocated.as_bytes().to_vec(); bootstrap = Some(relocated);
        }
        let path = prepared.root.join(&file.path);
        private_parents(&prepared.root, path.parent().ok_or("bundle_path")?)?;
        write_pi_file(&path, &bytes)?;
    }
    let bootstrap = bootstrap.ok_or("bundle_missing_bootstrap")?;
    private_parents(&prepared.root, &prepared.root.join("skills"))?;
    let binding_root = create_private_directory(&prepared.root.join("bindings"))?;
    let observation_root = create_private_directory(&prepared.root.join("observations"))?;
    for (name, source) in [
        ("bootstrap.mjs", include_str!("../../loom-core/src/dsh/bootstrap.mjs")),
        ("models.mjs", include_str!("../../loom-core/src/dsh/models.mjs")),
        ("remote-acp.mjs", include_str!("../../loom-core/src/dsh/remote-acp.mjs")),
    ] { write_pi_file(&prepared.root.join(name), source.as_bytes())?; }
    // Reuse the existing Host's native patch entries and model-preparation
    // plugin. Disable native ACP without replacing its config; the inserted
    // wrapper reads that entry on B. Never await Loader inside apply().
    let patch = json!([
        {"id":"sandbox-policy","config":{"mode":settings.permissions.sandbox_mode,"workspaceRoot":native_path(&cwd)?}},
        {"id":"approval","config":{"policy":settings.permissions.approval_policy}},
        {"id":"permission","disabled":true},
        {"id":"acp","disabled":true},
        {"insert":[{"id":"loom-remote-acp","name":native_path(&prepared.root.join("remote-acp.mjs"))?,
         "inject":["acpAppStartup","rovaiDshReady"],
         "config":{
            "schemaVersion":1,"adapterKind":"deepseek-harness","agentRunId":settings.agent_run_id,
            "executionEpoch":settings.execution_epoch,"nativeBindingId":settings.native_binding_id,
            "nativeBindingGeneration":settings.native_binding_generation,
            "expectedNativeSessionId":settings.expected_native_session_id,
            "bootstrap":bootstrap,"bootstrapPayloadDigest":format!("{:x}", Sha256::digest(bootstrap.as_bytes())),
            "workspaceRoot":native_path(&cwd)?,"bindingRoot":native_path(&binding_root)?,
            "observationRoot":native_path(&observation_root)?,
            "modelResultPath":native_path(&prepared.root.join("models.result.json"))?,
            "officialModulePath":native_path(&modules.official)?,"sdkModulePath":native_path(&modules.sdk)?,
            "nativeConfigEntryId":"acp","localHook":null}}]},
        {"insert":[{"id":"rovai-bootstrap","name":native_path(&prepared.root.join("bootstrap.mjs"))?,
            "config":{"bindingRoot":native_path(&binding_root)?,"observationRoot":native_path(&observation_root)?,"mcpServerNames":[]}}]},
        {"insert":[{"id":"rovai-model-configuration","name":native_path(&prepared.root.join("models.mjs"))?,
            "config":{"resultPath":native_path(&prepared.root.join("models.result.json"))?}}]},
        {"id":"skill-filesystem","config":{"customSkillDirs":[prepared.skill_root()?],"includeDefaultRoots":false,"watch":false}}
    ]);
    let patch_path = prepared.root.join("rovai.patch.json");
    write_pi_file(&patch_path, &serde_json::to_vec(&patch).map_err(|_| "dsh_patch")?)?;
    prepared.args = vec!["--profile".into(), "acp".into(), "--patch".into(), native_path(&patch_path)?];
    #[cfg(windows)]
    if prepared.args.iter().map(|arg| arg.encode_utf16().count() + 3).sum::<usize>() > 28_000 {
        return Err("bundle_native_args_too_large");
    }
    modules.validate()?;
    Ok(prepared)
}

fn write_pi_file(path: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    let mut file = loom_private_storage::create_private_new_file(path).map_err(|_| "bundle_private_storage")?;
    file.write_all(bytes).map_err(|_| "bundle_private_storage")?;
    file.sync_all().map_err(|_| "bundle_private_storage")
}

fn validate_base_args(runtime: &str, args: &[String]) -> Result<(), &'static str> {
    for arg in args {
        let flag = arg.split('=').next().unwrap_or(arg);
        let collision = if runtime == ADAPTER_CLAUDE_CODE {
            matches!(
                flag,
                "--system-prompt"
                    | "--system-prompt-file"
                    | "--append-system-prompt"
                    | "--append-system-prompt-file"
                    | "--mcp-config"
                    | "--settings"
                    | "--setting-sources"
                    | "--plugin-dir"
                    | "--strict-mcp-config"
            )
        } else {
            matches!(
                flag,
                "-c" | "--config" | "-p" | "--profile" | "--dangerously-bypass-hook-trust"
            ) || (flag.starts_with("-c") && flag != "--cd")
        };
        if collision {
            return Err("bundle_native_arg_conflict");
        }
    }
    Ok(())
}

pub(crate) use loom_protocol::run_bundle::relocate_skill_roots;

/// JSON strings use the same escaped basic-string spelling as TOML. Construct
/// inline tables explicitly so config overrides are one expression, not a TOML
/// document whose newlines could escape the intended setting.
fn toml_expression(value: &Value) -> Result<String, &'static str> {
    match value {
        Value::String(value) => serde_json::to_string(value).map_err(|_| "bundle_native_config"),
        Value::Bool(value) => Ok(value.to_string()),
        Value::Number(value) => Ok(value.to_string()),
        Value::Array(values) => {
            let parts = values
                .iter()
                .map(toml_expression)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(format!("[{}]", parts.join(", ")))
        }
        Value::Object(values) => {
            let mut entries = values.iter().collect::<Vec<_>>();
            entries.sort_by(|left, right| left.0.cmp(right.0));
            let parts = entries
                .into_iter()
                .map(|(key, value)| {
                    Ok(format!(
                        "{} = {}",
                        serde_json::to_string(key).map_err(|_| "bundle_native_config")?,
                        toml_expression(value)?
                    ))
                })
                .collect::<Result<Vec<_>, &'static str>>()?;
            Ok(format!("{{ {} }}", parts.join(", ")))
        }
        Value::Null => Err("bundle_native_config"),
    }
}

pub(crate) fn native_path(path: &Path) -> Result<String, &'static str> {
    // This is only a CLI-visible spelling. Admission, ACLs and identity checks
    // keep their canonical paths. Never reinterpret arbitrary device names.
    #[cfg(windows)]
    let visible = {
        use std::path::{Component, Prefix};
        let mut components = path.components();
        let Some(Component::Prefix(prefix)) = components.next() else {
            return Err("bundle_path");
        };
        let mut visible = match prefix.kind() {
            Prefix::VerbatimDisk(drive) => PathBuf::from(format!("{}:", char::from(drive))),
            Prefix::VerbatimUNC(server, share) => {
                let mut prefix = std::ffi::OsString::from(r"\\");
                prefix.push(server);
                prefix.push(r"\");
                prefix.push(share);
                PathBuf::from(prefix)
            }
            Prefix::Disk(_) | Prefix::UNC(_, _) => {
                return path.to_str().map(str::to_string).ok_or("bundle_path");
            }
            Prefix::DeviceNS(_) | Prefix::Verbatim(_) => return Err("bundle_path"),
        };
        for component in components {
            visible.push(component.as_os_str());
        }
        visible
    };
    #[cfg(not(windows))]
    let visible = path.to_path_buf();
    visible.to_str().map(str::to_string).ok_or("bundle_path")
}

fn create_private_directory(path: &Path) -> Result<PathBuf, &'static str> {
    #[cfg(windows)]
    {
        loom_private_storage::create_private_directory(path).map_err(|_| "bundle_private_storage")
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|_| "bundle_private_storage")?;
        owned_directory(path)?;
        path.canonicalize().map_err(|_| "bundle_private_storage")
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err("bundle_platform_unsupported")
    }
}

fn owned_directory(path: &Path) -> Result<(), &'static str> {
    #[cfg(windows)]
    {
        loom_private_storage::admit_private_directory(path)
            .map_err(|_| "bundle_private_storage")?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = fs::symlink_metadata(path).map_err(|_| "bundle_private_storage")?;
        if !metadata.is_dir()
            || metadata.file_type().is_symlink()
            || metadata.permissions().mode() & 0o077 != 0
        {
            return Err("bundle_private_storage");
        }
    }
    #[cfg(not(any(unix, windows)))]
    return Err("bundle_platform_unsupported");
    Ok(())
}

fn private_parents(root: &Path, parent: &Path) -> Result<(), &'static str> {
    let relative = parent.strip_prefix(root).map_err(|_| "bundle_path")?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err("bundle_path");
        }
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(_) => owned_directory(&current)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                create_private_directory(&current)?;
            }
            Err(_) => return Err("bundle_private_storage"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {

    #[cfg(windows)]
    #[test]
    fn native_windows_path_spelling_preserves_drive_unc_and_refuses_devices() {
        use std::path::Path;
        assert_eq!(
            super::native_path(Path::new(r"\\?\C:\fixture path\tmp")).unwrap(),
            r"C:\fixture path\tmp"
        );
        assert_eq!(
            super::native_path(Path::new(r"\\?\UNC\server\share\fixture path\tmp")).unwrap(),
            r"\\server\share\fixture path\tmp"
        );
        assert_eq!(
            super::native_path(Path::new(r"C:\fixture\tmp")).unwrap(),
            r"C:\fixture\tmp"
        );
        assert_eq!(
            super::native_path(Path::new(r"\\server\share\tmp")).unwrap(),
            r"\\server\share\tmp"
        );
        for value in [
            r"\\.\pipe\fixture",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\tmp",
            r"\\?\Volume{fixture}\tmp",
        ] {
            assert_eq!(super::native_path(Path::new(value)), Err("bundle_path"));
        }
    }
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use loom_protocol::run_bundle::{
        BundleFile, RUN_BUNDLE_VERSION, bundle_digest, bundle_id_for, canonical_path,
    };

    fn fixture(runtime: &str) -> RunBundleV1 {
        let content = b"[SESSION_CHARTER]\nfixture\n[/SESSION_CHARTER]";
        let mut bundle = RunBundleV1 {
            version: RUN_BUNDLE_VERSION,
            bundle_id: bundle_id_for("run_bundle_fixture", 1),
            run_id: "run_bundle_fixture".into(),
            attempt: 1,
            agent_id: "member_fixture".into(),
            adapter_kind: runtime.into(),
            selection_revision: "fixture-revision".into(),
            source_skill_root: None,
            digest: String::new(),
            files: vec![BundleFile {
                artifact: BundleArtifact::BootstrapPrompt,
                label: "bootstrap".into(),
                path: canonical_path(BundleArtifact::BootstrapPrompt, "bootstrap").unwrap(),
                bytes: content.len(),
                content: STANDARD.encode(content),
            }],
        };
        bundle.digest = bundle_digest(&bundle).unwrap();
        bundle
    }

    #[test]
    fn pi_and_dsh_cannot_materialize_through_codex_fallback_on_either_path() {
        use loom_protocol::{
            process_pipe::{
                AgentRunOwner, PROCESS_PIPE_VERSION, ProcessOpenV1, ProcessSessionOwner,
                RemoteProcessKey,
            },
            run_bundle::{ADAPTER_DEEPSEEK_HARNESS, ADAPTER_PI},
        };
        let parent = std::env::temp_dir()
            .join(format!("loom-unsupported-bundle-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&parent).unwrap();
        let missing = parent.join("missing-storage");
        for adapter in [ADAPTER_PI, ADAPTER_DEEPSEEK_HARNESS] {
            let bundle = fixture(adapter);
            // This is a valid pure capability bundle, not an invalid-wire refusal.
            validate(
                &bundle,
                &BundleExpectation {
                    run_id: &bundle.run_id,
                    attempt: bundle.attempt,
                    adapter_kind: adapter,
                },
            )
            .unwrap();
            assert_eq!(
                admit(&bundle, &bundle.run_id, bundle.attempt, adapter, &[]),
                Err("bundle_runtime_unsupported")
            );
            let launch = ProcessOpenV1 {
                version: PROCESS_PIPE_VERSION,
                key: RemoteProcessKey {
                    node_id: "node_fixture".into(),
                    process_id: "process_fixture".into(),
                    process_epoch: 1,
                },
                session: ProcessSessionOwner {
                    member_id: bundle.agent_id.clone(),
                    logical_session_id: "session_fixture".into(),
                    workspace_id: "workspace_fixture".into(),
                    controller_id: "controller_fixture".into(),
                },
                owner: AgentRunOwner {
                    agent_run_id: bundle.run_id.clone(),
                    execution_epoch: 1,
                },
                builtin_tasks_enabled: false,
                adapter_kind: adapter.into(),
                catalog_generation: 1,
                program_identity: format!("sha256:{}", "1".repeat(64)),
                program: "fixture-native-program".into(),
                cwd: "fixture-prepared-workspace".into(),
                args: Vec::new(),
                environment: Vec::new(),
                bundle: Some(bundle.clone()),
                codex_hook_grant: None,
            };
            launch.validate().unwrap();
            for storage in [&parent, &missing] {
                // No PreparedRunBundle (and thus no Codex -c args) is returned.
                // Missing storage also proves refusal precedes canonicalization.
                assert_eq!(
                    materialize(
                        storage,
                        &bundle,
                        &bundle.run_id,
                        bundle.attempt,
                        adapter,
                        &[],
                    )
                    .err(),
                    Some("bundle_runtime_unsupported")
                );
                assert_eq!(
                    materialize_pipe(storage, &launch).err(),
                    Some("bundle_runtime_unsupported")
                );
                assert!(!missing.exists());
                assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
            }
        }
        fs::remove_dir(parent).unwrap();
    }

    #[test]
    fn pi_materializer_owns_binding_paths_sessions_and_refuses_incomplete_features() {
        use loom_protocol::{process_pipe::*, run_bundle::*};
        use sha2::{Digest, Sha256};
        let parent = std::env::temp_dir().join(format!("loom-pi-materials-{}", uuid::Uuid::new_v4()));
        loom_private_storage::prepare_private_directory(&parent).unwrap();
        let workspace = parent.join("workspace");
        fs::create_dir(&workspace).unwrap();
        let mut bundle = fixture(ADAPTER_PI);
        let bootstrap = String::from_utf8(decode_file(&bundle.files[0]).unwrap()).unwrap();
        let settings = PiRemoteSettingsV1 {
            schema_version: 1, adapter_kind: ADAPTER_PI.into(),
            binding: PiRemoteBindingV1 {
                schema_version: 3, extension_version: "rovai-pi-host-v12".into(),
                host_instance_id: "host_fixture".into(), host_binding_generation: 1,
                agent_run_id: bundle.run_id.clone(), execution_epoch: 7,
                native_binding_id: "binding_fixture".into(), native_binding_generation: 1,
                expected_native_session_id: None,
                bootstrap_payload_digest: format!("{:x}", Sha256::digest(bootstrap.as_bytes())), bootstrap,
            }, file_grant: None, pi_purge: None,
        };
        attach_pi_remote_settings(&mut bundle, &settings).unwrap();
        let mut launch = ProcessOpenV1 {
            version: PROCESS_PIPE_VERSION,
            key: RemoteProcessKey { node_id:"node_fixture".into(), process_id:"process_fixture".into(), process_epoch:1 },
            session: ProcessSessionOwner { member_id:bundle.agent_id.clone(), logical_session_id:"conversation_fixture".into(),
                workspace_id:"workspace_fixture".into(), controller_id:"controller_fixture".into() },
            owner: AgentRunOwner { agent_run_id:bundle.run_id.clone(), execution_epoch:7 },
            builtin_tasks_enabled:false, adapter_kind:ADAPTER_PI.into(), catalog_generation:1,
            program_identity:format!("sha256:{}", "1".repeat(64)), program:"pi".into(),
            cwd:workspace.to_string_lossy().into_owned(), args:Vec::new(), environment:Vec::new(),
            bundle:Some(bundle.clone()), codex_hook_grant:None,
        };
        let prepared = materialize_pipe(&parent, &launch).unwrap();
        assert!(!prepared.args().iter().any(|arg| arg == "-c"));
        assert_eq!(prepared.args()[0], "--mode");
        assert_eq!(prepared.args()[1], "rpc");
        let session_index = prepared.args().iter().position(|arg| arg == "--session-dir").unwrap();
        let sessions = PathBuf::from(&prepared.args()[session_index + 1]);
        let binding: Value = serde_json::from_slice(&fs::read(prepared.root().join("binding.json")).unwrap()).unwrap();
        assert_eq!(binding["bootstrapPayloadDigest"].as_str(), Some(settings.binding.bootstrap_payload_digest.as_str()));
        assert!(prepared.environment().iter().any(|(key, path)| key == "ROVAI_PI_HOST_BINDING_FILE"
            && Path::new(path).starts_with(prepared.root())));
        let root = prepared.root().to_path_buf();
        drop(prepared);
        assert!(!root.exists()); assert!(sessions.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            let outside = parent.join("outside-sessions");
            fs::create_dir(&outside).unwrap();
            fs::set_permissions(&outside, fs::Permissions::from_mode(0o755)).unwrap();
            let saved = sessions.with_extension("saved");
            fs::rename(&sessions, &saved).unwrap();
            symlink(&outside, &sessions).unwrap();
            assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_session_storage"));
            assert_eq!(fs::metadata(&outside).unwrap().permissions().mode() & 0o777, 0o755);
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
            fs::remove_file(&sessions).unwrap();
            fs::rename(&saved, &sessions).unwrap();
            let session_parent = parent.join("pi-sessions");
            let saved_parent = parent.join("pi-sessions-saved");
            fs::rename(&session_parent, &saved_parent).unwrap();
            symlink(&outside, &session_parent).unwrap();
            assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_session_storage"));
            assert_eq!(fs::metadata(&outside).unwrap().permissions().mode() & 0o777, 0o755);
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
            fs::remove_file(&session_parent).unwrap();
            fs::rename(&saved_parent, &session_parent).unwrap();
        }
        let mut resume_settings = settings.clone();
        resume_settings.binding.expected_native_session_id = Some("native_session".into());
        let mut resume_bundle = fixture(ADAPTER_PI);
        attach_pi_remote_settings(&mut resume_bundle, &resume_settings).unwrap();
        launch.bundle = Some(resume_bundle);
        assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_exact_session_unavailable"));
        let session_file = sessions.join("native.jsonl");
        let header = format!("{}\n", serde_json::json!({
            "type":"session","id":"native_session","cwd":workspace.to_string_lossy(),
        }));
        for invalid in [header.trim_end().to_string(), format!("not-json\n{header}"),
            format!("{{\"type\":\"message\"}}\n{header}")]
        {
            loom_private_storage::atomic_write_private_bytes(&session_file, invalid.as_bytes()).unwrap();
            assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_session_header"));
        }
        loom_private_storage::atomic_write_private_bytes(&session_file, header.as_bytes()).unwrap();
        let resumed = materialize_pipe(&parent, &launch).unwrap();
        assert!(resumed.args().iter().any(|arg| arg == "--session"));
        drop(resumed);
        launch.owner.execution_epoch = 8;
        assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_launch_settings_scope"));
        launch.owner.execution_epoch = 7;
        launch.args.push(ProcessArgument::Literal { value:"--extension=/a/private.ts".into() });
        assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_launch_settings_scope"));
        launch.args.clear();
        let mut purge = settings;
        purge.file_grant = Some(PiRemoteFileGrantV1 {
            schema:"loom.runtime.file-guard.v1".into(), run_id:bundle.run_id.clone(), bot_id:bundle.agent_id.clone(),
            execution_epoch:7, allowed_tools:vec!["read".into()], expires_at_epoch_ms:(1_i64 << 53) - 1,
            claim_id:String::new(), fence_generation:0, lease_expires_at_epoch_ms:0, requires_claim:false,
        });
        let mut guarded = fixture(ADAPTER_PI);
        attach_pi_remote_settings(&mut guarded, &purge).unwrap(); launch.bundle = Some(guarded);
        let prepared = materialize_pipe(&parent, &launch).unwrap();
        let grant: Value = serde_json::from_slice(&fs::read(prepared.root().join("file-grant.json")).unwrap()).unwrap();
        assert!(grant["workspaceReal"].as_str().is_some_and(|path| Path::new(path).is_absolute()));
        assert!(Path::new(grant["logPath"].as_str().unwrap()).starts_with(prepared.root())); drop(prepared);
        purge.file_grant.as_mut().unwrap().requires_claim = true;
        let mut dynamic = fixture(ADAPTER_PI);
        attach_pi_remote_settings(&mut dynamic, &purge).unwrap(); launch.bundle = Some(dynamic);
        assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_dynamic_grant_remote_unsupported"));
        purge.file_grant.as_mut().unwrap().requires_claim = false;
        purge.pi_purge = Some(PiRemotePurgeV1 {
            mode:"append".into(), persona:"persona".into(),
            persona_sha256:format!("{:x}", Sha256::digest(b"persona")),
        });
        let mut unsupported = fixture(ADAPTER_PI);
        attach_pi_remote_settings(&mut unsupported, &purge).unwrap(); launch.bundle = Some(unsupported);
        assert_eq!(materialize_pipe(&parent, &launch).err(), Some("pi_purge_remote_unsupported"));
        let mut indexed = fixture(ADAPTER_PI);
        let text = "[ROVAI_ADDITIONAL_SKILLS]\nCurrent for this run; replaces any earlier Rovai Additional Skills.\n{\"root\":\"/a/skills\",\"skills\":[{\"name\":\"fixture\",\"desc\":\"fixture\"}]}\n[/ROVAI_ADDITIONAL_SKILLS]";
        indexed.source_skill_root = Some("/a/skills".into());
        indexed.files[0].bytes = text.len(); indexed.files[0].content = STANDARD.encode(text);
        indexed.files.push(BundleFile { artifact:BundleArtifact::SkillFile,
            label:"fixture/SKILL.md".into(), path:"skills/fixture/SKILL.md".into(),
            bytes:7, content:STANDARD.encode(b"fixture") });
        indexed.digest = bundle_digest(&indexed).unwrap();
        let mut relocated = purge;
        relocated.file_grant = None; relocated.pi_purge = None;
        relocated.binding.expected_native_session_id = None;
        relocated.binding.bootstrap = text.into();
        relocated.binding.bootstrap_payload_digest = format!("{:x}", Sha256::digest(text.as_bytes()));
        attach_pi_remote_settings(&mut indexed, &relocated).unwrap(); launch.bundle = Some(indexed);
        let prepared = materialize_pipe(&parent, &launch).unwrap();
        let binding: Value = serde_json::from_slice(&fs::read(prepared.root().join("binding.json")).unwrap()).unwrap();
        let body = binding["bootstrap"].as_str().unwrap();
        assert!(!body.contains("/a/skills"));
        assert_eq!(binding["bootstrapPayloadDigest"].as_str(), Some(format!("{:x}", Sha256::digest(body.as_bytes())).as_str()));
        drop(prepared);
        assert!(!fs::read_dir(&parent).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().starts_with("bundle-")));
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn dsh_materializer_consumes_settings_and_verified_modules_without_codex_fallback() {
        use loom_protocol::{process_pipe::*, run_bundle::*};
        use sha2::{Digest, Sha256};
        let parent = std::env::temp_dir().join(format!("loom-dsh-materials-{}", uuid::Uuid::new_v4()));
        loom_private_storage::prepare_private_directory(&parent).unwrap();
        let workspace = parent.join("workspace"); fs::create_dir(&workspace).unwrap();
        let mut bundle = fixture(ADAPTER_DEEPSEEK_HARNESS);
        let bootstrap = decode_file(&bundle.files[0]).unwrap();
        let settings = DshRemoteSettingsV1 {
            schema_version:1, adapter_kind:ADAPTER_DEEPSEEK_HARNESS.into(), agent_run_id:bundle.run_id.clone(), execution_epoch:7,
            native_binding_id:"binding_fixture".into(), native_binding_generation:1, expected_native_session_id:None,
            bootstrap_payload_digest:format!("{:x}", Sha256::digest(&bootstrap)),
            permissions:DshRemotePermissionsV1 { sandbox_mode:"workspace-write".into(), approval_policy:"ask".into() },
            model:DshRemoteModelV1 { source:"runtime_default".into(), model_id:"deepseek-harness://runtime-default".into(),
                options:serde_json::json!({}), dsh_source:None }, local_hook:None,
        };
        attach_dsh_remote_settings(&mut bundle, &settings).unwrap();
        let mut launch = ProcessOpenV1 {
            version:PROCESS_PIPE_VERSION, key:RemoteProcessKey { node_id:"node_fixture".into(), process_id:"process_fixture".into(), process_epoch:1 },
            session:ProcessSessionOwner { member_id:bundle.agent_id.clone(), logical_session_id:"conversation_fixture".into(),
                workspace_id:"workspace_fixture".into(), controller_id:"controller_fixture".into() },
            owner:AgentRunOwner { agent_run_id:bundle.run_id.clone(), execution_epoch:7 }, builtin_tasks_enabled:false,
            adapter_kind:ADAPTER_DEEPSEEK_HARNESS.into(), catalog_generation:1, program_identity:format!("sha256:{}", "1".repeat(64)),
            program:"dsh".into(), cwd:workspace.to_string_lossy().into_owned(), args:Vec::new(), environment:Vec::new(),
            bundle:Some(bundle), codex_hook_grant:None,
        };
        assert_eq!(materialize_pipe(&parent, &launch).err(), Some("dsh_native_modules_required"));
        let module_root = parent.canonicalize().unwrap();
        for (name, entry) in [("@deepseek-ai/dsh-acp", "lib/index.js"), ("@agentclientprotocol/sdk", "dist/esm/acp.js")] {
            let package = module_root.join("node_modules").join(name);
            let file = package.join(entry); fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, b"// official module fixture").unwrap();
            fs::write(package.join("package.json"), serde_json::json!({"name":name}).to_string()).unwrap();
        }
        let modules = crate::installation_catalog::DshNativeModules {
            official:module_root.join("node_modules/@deepseek-ai/dsh-acp/lib/index.js"),
            sdk:module_root.join("node_modules/@agentclientprotocol/sdk/dist/esm/acp.js"), root:module_root,
        };
        let prepared = materialize_pipe_with_dsh(&parent, &launch, Some(&modules)).unwrap();
        assert_eq!(prepared.args()[0], "--profile"); assert_eq!(prepared.args()[1], "acp");
        assert!(!prepared.args().iter().any(|arg| arg == "-c"));
        let patch:Value = serde_json::from_slice(&fs::read(prepared.root().join("rovai.patch.json")).unwrap()).unwrap();
        let rows = patch.as_array().unwrap();
        let native = rows.iter().find(|row| row["id"] == "acp").unwrap();
        assert_eq!(native, &serde_json::json!({"id":"acp","disabled":true}));
        let active = rows.iter().filter_map(|row| row["insert"].as_array())
            .flatten().filter(|row| row["id"] == "loom-remote-acp").collect::<Vec<_>>();
        assert_eq!(active.len(), 1);
        let acp = active[0];
        assert_eq!(acp["config"]["nativeConfigEntryId"], "acp");
        assert!(acp["config"].get("nativeConfig").is_none());
        assert_eq!(acp["inject"], serde_json::json!(["acpAppStartup","rovaiDshReady"]));
        assert_eq!(acp["config"]["bootstrapPayloadDigest"].as_str(), Some(settings.bootstrap_payload_digest.as_str()));
        assert_eq!(acp["config"]["localHook"], Value::Null);
        assert!(Path::new(acp["config"]["bindingRoot"].as_str().unwrap()).starts_with(prepared.root()));
        assert!(fs::read_to_string(prepared.root().join("remote-acp.mjs")).unwrap().contains("createRemoteAcpStream"));
        let root = prepared.root().to_path_buf(); drop(prepared); assert!(!root.exists());
        let mut selected = launch.bundle.clone().unwrap();
        let bytes = br#"[{"name":"docs","command":"docs-mcp","args":[],"env":[]}]"#;
        selected.files.push(BundleFile { artifact:BundleArtifact::McpConfig, label:LABEL_MCP.into(),
            path:"mcp.json".into(), bytes:bytes.len(), content:STANDARD.encode(bytes) });
        selected.files.sort_by_key(|file| (file.artifact.rank(), file.label.clone()));
        selected.digest = bundle_digest(&selected).unwrap();
        let original = launch.bundle.replace(selected);
        assert_eq!(materialize_pipe_with_dsh(&parent, &launch, Some(&modules)).err(), Some("dsh_remote_mcp_unsupported"));
        launch.bundle = original;
        launch.owner.execution_epoch = 8;
        assert_eq!(materialize_pipe_with_dsh(&parent, &launch, Some(&modules)).err(), Some("dsh_launch_settings_scope"));
        launch.owner.execution_epoch = 7;
        fs::write(parent.join("node_modules/@deepseek-ai/dsh-acp/package.json"), b"{\"name\":\"unofficial\"}").unwrap();
        assert_eq!(materialize_pipe_with_dsh(&parent, &launch, Some(&modules)).err(), Some("dsh_native_module_package"));
        assert!(!fs::read_dir(&parent).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().starts_with("bundle-")));
        fs::remove_dir_all(parent).unwrap();
    }

    // Independent owner: actual node-side private creation, publication and
    // failure/drop cleanup. Pure protocol/builder tests cannot observe an ACL.
    // Regression input: a valid fixture plus a later failed write.
    // Lowest-cost command: cargo test -p loom-node --lib run_bundle::tests::
    #[test]
    fn private_bundle_materialization_cleans_its_own_directory_on_success_and_failure() {
        let parent =
            std::env::temp_dir().join(format!("loom-bundle-owner-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&parent).unwrap();
        let sibling = parent.join("unrelated");
        fs::write(&sibling, b"keep").unwrap();
        let bundle = fixture(ADAPTER_CLAUDE_CODE);
        let args = vec!["-p".to_string(), "fixture task".to_string()];
        let prepared = materialize(
            &parent,
            &bundle,
            &bundle.run_id,
            1,
            ADAPTER_CLAUDE_CODE,
            &args,
        )
        .unwrap();
        let owned = prepared.root().to_path_buf();
        assert_eq!(&prepared.args()[0], "--append-system-prompt-file");
        assert_eq!(&prepared.args()[2..], args.as_slice());
        let input = owned.join("bootstrap.txt");
        let bytes = fs::read(&input).unwrap();
        assert_eq!(bytes, decode_file(&bundle.files[0]).unwrap());
        drop(loom_private_storage::open_private_read_file(&input).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&owned).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(&input).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        #[cfg(windows)]
        loom_private_storage::admit_private_directory(&owned).unwrap();
        drop(prepared);
        assert!(!owned.exists());
        assert_eq!(fs::read(&sibling).unwrap(), b"keep");

        let mut invalid = bundle.clone();
        invalid.digest.push('0');
        assert!(
            materialize(
                &parent,
                &invalid,
                &bundle.run_id,
                1,
                ADAPTER_CLAUDE_CODE,
                &args
            )
            .is_err()
        );
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);

        // Protocol-valid packet, but no matching structured Skill index. This
        // fails after creating the private directory and must clean it too.
        let mut invalid_index = bundle.clone();
        invalid_index.source_skill_root = Some("C:/frozen/skills".into());
        invalid_index.files.push(BundleFile {
            artifact: BundleArtifact::SkillFile,
            label: "fixture/SKILL.md".into(),
            path: "skills/fixture/SKILL.md".into(),
            bytes: 7,
            content: STANDARD.encode(b"fixture"),
        });
        invalid_index.digest = bundle_digest(&invalid_index).unwrap();
        assert_eq!(
            materialize(
                &parent,
                &invalid_index,
                &bundle.run_id,
                1,
                ADAPTER_CLAUDE_CODE,
                &args
            )
            .err(),
            Some("bundle_skill_index")
        );
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);

        // Positive relocation preserves renderer key order, whitespace and an
        // unrelated occurrence of the A root in a rule.
        let original = "[SESSION_CHARTER]\nfixture\n[/SESSION_CHARTER]\n\n[ROVAI_ADDITIONAL_SKILLS]\nCurrent for this run; replaces any earlier Rovai Additional Skills.\n{\"root\":\"C:/frozen/skills\",\"skills\":[{\"name\":\"fixture\",\"desc\":\"unchanged description\"}]}\n[/ROVAI_ADDITIONAL_SKILLS]\n\n  Rule keeps C:/frozen/skills literally.  ";
        let mut indexed = invalid_index;
        indexed.files[0].bytes = original.len();
        indexed.files[0].content = STANDARD.encode(original);
        indexed.digest = bundle_digest(&indexed).unwrap();
        let prepared = materialize(
            &parent,
            &indexed,
            &indexed.run_id,
            1,
            ADAPTER_CLAUDE_CODE,
            &args,
        )
        .unwrap();
        let destination = native_path(&prepared.root().join("skills")).unwrap();
        let expected = original.replacen(
            "\"root\":\"C:/frozen/skills\"",
            &format!("\"root\":{}", serde_json::to_string(&destination).unwrap()),
            1,
        );
        assert_eq!(
            fs::read_to_string(prepared.root().join("bootstrap.txt")).unwrap(),
            expected
        );
        let selected_file = prepared.root().join("skills/fixture/SKILL.md");
        assert_eq!(fs::read(&selected_file).unwrap(), b"fixture");
        drop(loom_private_storage::open_private_read_file(&selected_file).unwrap());
        drop(prepared);
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        fs::remove_dir_all(parent).unwrap();
    }

    // Independent owner: native argument placement/escaping and runtime trust
    // refusal. Protocol validity does not imply native settings are applied.
    #[test]
    fn native_arguments_cannot_override_the_bundle_or_silently_skip_untrusted_hooks() {
        for args in [
            vec!["--settings=x".into()],
            vec!["--append-system-prompt".into(), "override".into()],
        ] {
            let bundle = fixture(ADAPTER_CLAUDE_CODE);
            assert_eq!(
                admit(&bundle, &bundle.run_id, 1, ADAPTER_CLAUDE_CODE, &args),
                Err("bundle_native_arg_conflict")
            );
        }
        let mut bundle = fixture(ADAPTER_CODEX_CLI);
        let settings =
            br#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo fixture"}]}]}}"#;
        bundle.files.push(BundleFile {
            artifact: BundleArtifact::RuntimeSettings,
            label: "settings".into(),
            path: "settings.json".into(),
            bytes: settings.len(),
            content: STANDARD.encode(settings),
        });
        bundle.digest = bundle_digest(&bundle).unwrap();
        assert_eq!(
            admit(
                &bundle,
                &bundle.run_id,
                1,
                ADAPTER_CODEX_CLI,
                &["exec".into()]
            ),
            Err("bundle_hooks_trust_required")
        );
        // The same immutable MCP bytes have two native injection owners:
        // legacy Start uses CLI config; a persistent app-server uses native
        // thread configuration after its honest native config/read snapshot.
        let parent = std::env::temp_dir().join(format!("loom-mcp-mode-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&parent).unwrap();
        let mut selected = fixture(ADAPTER_CODEX_CLI);
        let mcp = br#"{"mcp_servers":{"selected":{"url":"http://127.0.0.1:23456/mcp"}}}"#;
        selected.files.push(BundleFile {
            artifact: BundleArtifact::McpConfig,
            label: "mcp".into(),
            path: "mcp.json".into(),
            bytes: mcp.len(),
            content: STANDARD.encode(mcp),
        });
        selected.digest = bundle_digest(&selected).unwrap();
        let legacy = materialize(
            &parent,
            &selected,
            &selected.run_id,
            1,
            ADAPTER_CODEX_CLI,
            &["exec".into()],
        )
        .unwrap();
        assert!(
            legacy
                .args()
                .windows(2)
                .any(|pair| pair[0] == "-c" && pair[1].starts_with("mcp_servers="))
        );
        use loom_protocol::process_pipe::{
            AgentRunOwner, PROCESS_PIPE_VERSION, ProcessArgument, ProcessOpenV1,
            ProcessSessionOwner, RemoteProcessKey,
        };
        let mut launch = ProcessOpenV1 {
            codex_hook_grant: None,
            version: PROCESS_PIPE_VERSION,
            key: RemoteProcessKey {
                node_id: "node_fixture".into(),
                process_id: "process_fixture".into(),
                process_epoch: 1,
            },
            session: ProcessSessionOwner {
                member_id: selected.agent_id.clone(),
                logical_session_id: "session_fixture".into(),
                workspace_id: "workspace_fixture".into(),
                controller_id: "controller_fixture".into(),
            },
            owner: AgentRunOwner {
                agent_run_id: selected.run_id.clone(),
                execution_epoch: 1,
            },
            builtin_tasks_enabled: true,
            adapter_kind: ADAPTER_CODEX_CLI.into(),
            catalog_generation: 1,
            program_identity: format!("sha256:{}", "1".repeat(64)),
            program: "fixture-native-program".into(),
            cwd: "fixture-prepared-workspace".into(),
            args: [
                "-c",
                "features.shell_snapshot=false",
                "-c",
                "features.memories=false",
                "app-server",
            ]
            .into_iter()
                .map(|value| ProcessArgument::Literal {
                    value: value.into(),
                })
                .collect(),
            environment: Vec::new(),
            bundle: Some(selected.clone()),
        };
        let persistent = materialize_pipe(&parent, &launch).unwrap();
        assert!(
            !persistent
                .args()
                .iter()
                .any(|arg| arg.starts_with("mcp_servers="))
        );
        assert!(
            persistent
                .args()
                .iter()
                .any(|arg| arg.starts_with("developer_instructions="))
        );
        assert!(
            persistent
                .args()
                .iter()
                .any(|arg| arg == "features.shell_snapshot=false")
        );
        assert!(
            persistent
                .args()
                .iter()
                .any(|arg| arg == "features.memories=false")
        );
        assert_eq!(fs::read(legacy.root().join("mcp.json")).unwrap(), mcp);
        assert_eq!(fs::read(persistent.root().join("mcp.json")).unwrap(), mcp);
        // Preserve the legacy refusal above; the new path needs both a v2
        // envelope and the exact immutable settings grant before writing files.
        let no_hook_wire = serde_json::to_value(&launch).unwrap();
        assert_eq!(no_hook_wire["version"], 1);
        assert!(no_hook_wire.get("codexHookGrant").is_none());
        let mut reviewed = launch.clone();
        reviewed.bundle = Some(bundle.clone());
        reviewed.codex_hook_grant = Some(loom_protocol::command_hooks::CodexHookGrantV1 {
            version: loom_protocol::command_hooks::CODEX_HOOK_GRANT_VERSION,
            settings_digest: loom_protocol::command_hooks::digest(settings),
            review_digest: format!("sha256:{}", "c".repeat(64)),
        });
        assert_eq!(reviewed.validate(), Err("pipe_hook_grant_version"));
        reviewed.version = loom_protocol::command_hooks::CODEX_HOOK_PIPE_VERSION;
        reviewed.validate().unwrap();
        let original_args = reviewed.args.clone();
        let prepared = materialize_pipe(&parent, &reviewed).unwrap();
        let flags = prepared.args().windows(2).filter(|pair| pair[0] == "-c")
            .map(|pair| pair[1].as_str()).collect::<Vec<_>>();
        assert_eq!(flags.iter().filter(|flag| flag.starts_with("hooks.Stop=")).count(),1);
        assert!(!flags.iter().any(|flag| flag.starts_with("hooks.state")
            || flag.starts_with("features.hooks") || flag.starts_with("profile")
            || flag.contains("bypass-hook-trust")));
        assert_eq!(fs::read(prepared.root().join("settings.json")).unwrap(), settings);
        drop(prepared);
        let before = fs::read_dir(&parent).unwrap().count();
        let mut mismatch = reviewed.clone();
        mismatch.codex_hook_grant.as_mut().unwrap().settings_digest = format!("sha256:{}","0".repeat(64));
        assert_eq!(materialize_pipe(&parent,&mismatch).err(),Some("bundle_hook_grant_settings"));
        let mut missing = reviewed.clone();
        missing.codex_hook_grant = None;
        assert_eq!(materialize_pipe(&parent,&missing).err(),Some("pipe_hook_grant_version"));
        for value in ["hooks.state={}", "features.hooks=true"] {
            reviewed.args = vec![
                ProcessArgument::Literal{value:"-c".into()}, ProcessArgument::Literal{value:value.into()},
                ProcessArgument::Literal{value:"app-server".into()},
            ];
            assert_eq!(materialize_pipe(&parent,&reviewed).err(),Some("pipe_native_config"));
        }
        reviewed.args = vec![
            ProcessArgument::Literal{value:"--dangerously-bypass-hook-trust".into()},
            ProcessArgument::Literal{value:"app-server".into()},
        ];
        assert_eq!(materialize_pipe(&parent,&reviewed).err(),Some("bundle_native_arg_conflict"));
        reviewed.args = original_args;
        let forbidden=br#"{"hooks":{"state":{"arbitrary":{"trusted_hash":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}}}"#;
        let changed_bundle=reviewed.bundle.as_mut().unwrap();
        let file=changed_bundle.files.iter_mut().find(|file| file.artifact==BundleArtifact::RuntimeSettings).unwrap();
        file.content=STANDARD.encode(forbidden);file.bytes=forbidden.len();
        changed_bundle.digest=bundle_digest(changed_bundle).unwrap();
        reviewed.codex_hook_grant.as_mut().unwrap().settings_digest=loom_protocol::command_hooks::digest(forbidden);
        assert!(materialize_pipe(&parent,&reviewed).is_err());
        assert_eq!(fs::read_dir(&parent).unwrap().count(),before);
        launch.args = ["-c", "mcp_servers={}", "app-server"]
            .into_iter()
            .map(|value| ProcessArgument::Literal {
                value: value.into(),
            })
            .collect();
        assert_eq!(
            materialize_pipe(&parent, &launch).err(),
            Some("pipe_native_config")
        );
        drop(persistent);
        drop(legacy);
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
        fs::remove_dir(parent).unwrap();

        assert_eq!(
            toml_expression(&serde_json::json!({"quoted.name": ["a\nb", "\"quoted\""]})).unwrap(),
            r#"{ "quoted.name" = ["a\nb", "\"quoted\""] }"#
        );
    }
}
