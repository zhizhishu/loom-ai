//! DeepSeek Harness's official ACP profile plus a scoped system-prompt section.
//! Transport, process ownership, approvals and LRU remain in the shared ACP host.
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tokio::process::Command;

use crate::{
    agent_profile::{AdapterKind, DshModelSource, FrozenAgentRuntimeConfig},
    command::canonical_json_digest,
    managed_process::ManagedProcessLaunchSpec,
};

pub const MINIMUM_VERSION: &str = "0.2.0-rc.2";

pub(crate) use loom_protocol::run_bundle::DshRemoteSettingsV1;

pub(crate) fn attach_remote_settings(
    bundle: &mut loom_protocol::run_bundle::RunBundleV1,
    credential: &crate::team_tool::BuiltinToolBindingCredential,
    runtime: &FrozenAgentRuntimeConfig,
    epoch: i64,
) -> Result<()> {
    use loom_protocol::run_bundle::{self, BundleArtifact};
    anyhow::ensure!(
        runtime.adapter_kind == AdapterKind::DeepseekHarness,
        "remote_dsh_adapter"
    );
    let bootstrap = bundle
        .files
        .iter()
        .find(|file| file.artifact == BundleArtifact::BootstrapPrompt)
        .context("remote_dsh_bootstrap_missing")?;
    let settings = DshRemoteSettingsV1 {
        schema_version: 1,
        adapter_kind: "deepseek-harness".into(),
        agent_run_id: bundle.run_id.clone(),
        execution_epoch: epoch,
        native_binding_id: credential.native_binding_id.clone(),
        native_binding_generation: credential.native_binding_generation,
        expected_native_session_id: credential.native_session_id.clone(),
        bootstrap_payload_digest: format!(
            "{:x}",
            Sha256::digest(run_bundle::decode_file(bootstrap)?)
        ),
        permissions: serde_json::from_value(runtime.permissions.values.clone())?,
        model: serde_json::from_value(
            json!({"source":runtime.model.source,"modelId":runtime.model.model_id,"options":runtime.model.options,"dshSource":runtime.model.dsh_source}),
        )?,
        local_hook: None,
    };
    loom_protocol::run_bundle::attach_dsh_remote_settings(bundle, &settings)?;
    Ok(())
}

pub(crate) fn remote_settings(
    bundle: &loom_protocol::run_bundle::RunBundleV1,
) -> Result<DshRemoteSettingsV1> {
    loom_protocol::run_bundle::dsh_remote_settings(bundle)?.context("remote_dsh_settings_missing")
}

pub(crate) fn validate_remote_receipt(
    receipt: &Value,
    settings: &DshRemoteSettingsV1,
) -> Result<()> {
    anyhow::ensure!(
        receipt["schemaVersion"] == 1
            && receipt["agentRunId"] == settings.agent_run_id
            && receipt["executionEpoch"] == settings.execution_epoch
            && receipt["nativeBindingId"] == settings.native_binding_id
            && receipt["nativeBindingGeneration"] == settings.native_binding_generation
            && receipt["bootstrapPayloadDigest"] == settings.bootstrap_payload_digest,
        "remote_dsh_receipt_mismatch"
    );
    Ok(())
}

pub(crate) fn enrich_remote_message(
    settings: &DshRemoteSettingsV1,
    message: &mut Value,
) -> Result<()> {
    if message["method"] != "session/update" {
        return Ok(());
    }
    let params = message
        .get_mut("params")
        .context("remote_dsh_params_missing")?;
    let session = params["sessionId"]
        .as_str()
        .context("remote_dsh_session_missing")?
        .to_string();
    let update = &mut params["update"];
    if !matches!(
        update["sessionUpdate"].as_str(),
        Some("tool_call" | "tool_call_update" | "usage_update")
    ) {
        return Ok(());
    }
    validate_remote_receipt(&update["_meta"]["loomDsh"], settings)?;
    anyhow::ensure!(
        update["_meta"]["loomDsh"]["sessionId"] == session,
        "remote_dsh_update_session_mismatch"
    );
    if update["sessionUpdate"] == "tool_call" {
        if let Some(kind) = tool_kind(update["title"].as_str().unwrap_or_default()) {
            update["kind"] = json!(kind);
        }
    } else if update["sessionUpdate"] == "tool_call_update"
        && matches!(update["status"].as_str(), Some("completed" | "failed"))
    {
        let observation = update["_meta"]["loomDshObservation"].clone();
        apply_tool_observation(&session, update, &observation)?;
    } else if update["sessionUpdate"] == "usage_update" {
        let rows = update["_meta"]["dshUsage"]
            .as_array()
            .context("remote_dsh_usage_missing")?;
        anyhow::ensure!(
            rows.len() <= 1024
                && rows.iter().all(|row| row["schemaVersion"] == 1
                    && row["sessionId"] == session
                    && row["seq"].is_u64()
                    && row["turn"].is_u64()),
            "remote_dsh_usage_invalid"
        );
    }
    Ok(())
}
/// The private Hook executor keeps its own upstream dependency closure. It is
/// not the embedded DSH runtime version and must not follow it: the main
/// Runtime contract is [`MINIMUM_VERSION`], while this pin only admits the
/// legacy command envelope described at [`configure_local_hooks`].
const LOCAL_HOOK_DSH_VERSION: &str = "0.1.5-rc.2";
pub const BOOTSTRAP_REVISION: &str = "dsh-local-hook-private-executor-v9";
/// The chain the native ACP adapter reports once it has re-verified the pinned
/// executor. Readiness is never accepted for a chain this Host did not admit.
const LOCAL_HOOK_CHAIN: &str = "private-pinned";
const BOOTSTRAP_PLUGIN: &str = include_str!("dsh/bootstrap.mjs");
const MODEL_PLUGIN: &str = include_str!("dsh/models.mjs");
const LOCAL_HOOK_PLUGIN: &str = include_str!("dsh/local-hooks.mjs");
const LOCAL_HOOK_CLIENT: &str = include_str!("dsh/local-hook-executor.mjs");
const LOCAL_HOOK_EXECUTOR: &str = include_str!("../../../resources/dsh-hook-executor/executor.mjs");
const LOCAL_HOOK_VERIFY: &str = include_str!("../../../resources/dsh-hook-executor/verify.mjs");
const LOCAL_HOOK_PACKAGE: &str = include_str!("../../../resources/dsh-hook-executor/package.json");
const LOCAL_HOOK_LOCK: &str =
    include_str!("../../../resources/dsh-hook-executor/package-lock.json");

const MAX_OBSERVED_FILE_CONTENT_BYTES: usize = 2 * 1024 * 1024;

/// The native `skill-filesystem` entry this Host patches. DSH discovers
/// `customSkillDirs[]` roots, reading `<root>/<name>/SKILL.md`, and replaces a
/// patched `config` wholesale, so the entry is addressed by its own id here.
const SKILL_FILESYSTEM_ID: &str = "skill-filesystem";
/// A Run's frozen Skill copy is published by the Context service as
/// `<dataDir>/runtime/skills/<runId>` with this manifest written last.
const SKILL_MATERIAL_ROOT: [&str; 2] = ["runtime", "skills"];
const SKILL_MATERIAL_CONTENT_DIR: &str = "skills";
const SKILL_MATERIAL_MANIFEST: &str = "manifest.json";
const SKILL_MATERIAL_SCHEMA_VERSION: u32 = 1;
const MAX_SKILL_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;

pub fn supported_version(version: Option<&str>) -> bool {
    let Some(version) = version.map(str::trim) else {
        return false;
    };
    let version = version.strip_prefix('v').unwrap_or(version);
    let version = version.split_once('+').map_or(version, |(core, _)| core);
    let (core, suffix) = version.split_once('-').unwrap_or((version, ""));
    let numbers = core
        .split('.')
        .map(str::parse::<u64>)
        .collect::<std::result::Result<Vec<_>, _>>();
    let Ok(numbers) = numbers else {
        return false;
    };
    if numbers.len() != 3 {
        return false;
    }
    let numbers = [numbers[0], numbers[1], numbers[2]];
    numbers > [0, 2, 0]
        || (numbers == [0, 2, 0]
            && (suffix.is_empty()
                || suffix
                    .strip_prefix("rc.")
                    .and_then(|v| v.parse::<u64>().ok())
                    .is_some_and(|v| v >= 2)))
}

/// Observe only this Runtime's native configuration. Values never enter argv,
/// prompts or diagnostics; changes invalidate process and Native Binding reuse.
pub fn native_configuration_digest(cwd: &Path) -> Result<String> {
    configuration_digest(&native_home()?, cwd)
}

fn native_home() -> Result<std::path::PathBuf> {
    crate::runtime_discovery::runtime_environment_variable(AdapterKind::DeepseekHarness, "DSH_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            crate::runtime_discovery::runtime_home_directory(AdapterKind::DeepseekHarness)
                .map(|p| p.join(".dsh"))
        })
        .context("DeepSeek Harness native Home is unavailable")
}

fn configuration_digest(home: &Path, cwd: &Path) -> Result<String> {
    configuration_digest_for_workdir(home, Some(cwd))
}

fn configuration_digest_for_workdir(home: &Path, cwd: Option<&Path>) -> Result<String> {
    let mut entries = Vec::new();
    let mut paths = vec![
        home.join("settings.yaml"),
        home.join(".credentials.yaml"),
        home.join(".env"),
        home.join("cordis.patch.yml"),
        home.join("profiles/acp/package.json"),
        home.join("profiles/acp/cordis.yml"),
        home.join("profiles/acp/cordis.patch.yml"),
        home.join("profiles/web/package.json"),
        home.join("profiles/web/cordis.patch.yml"),
    ];
    if let Some(cwd) = cwd {
        paths.push(cwd.join(".env"));
    }
    for path in paths {
        let digest = match fs::read(&path) {
            Ok(bytes) => Some(if path == home.join("profiles/web/cordis.patch.yml") {
                web_model_digest(&bytes)?
            } else {
                format!("{:x}", Sha256::digest(bytes))
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) if path.starts_with(home.join("profiles/web")) => Some("unreadable".to_string()),
            Err(_) => bail!("dsh_native_configuration_unreadable"),
        };
        entries.push((path, digest));
    }
    canonical_json_digest(&json!({"revision": BOOTSTRAP_REVISION, "home": home, "files": entries}))
}

/// Capability probes always have an empty, isolated working directory. Reuse
/// the native digest without including that randomly named directory. This is
/// local observation only; it neither starts DSH nor changes Host reuse rules.
pub fn model_options_context(executable: &Path) -> Result<String> {
    // Probe canonicalization adds a Windows verbatim prefix that catalog
    // commits remove. Both observations must identify the same executable.
    let executable = crate::runtime_discovery::runtime_visible_path(executable.canonicalize()?);
    let mut command = Command::new(&executable);
    crate::runtime_discovery::configure_runtime_command(AdapterKind::DeepseekHarness, &mut command);
    let mut environment =
        crate::runtime_discovery::runtime_environment(AdapterKind::DeepseekHarness);
    for (name, value) in command.as_std().get_envs() {
        if let Some(value) = value {
            environment.insert(
                name.to_string_lossy().into_owned(),
                value.to_string_lossy().into_owned(),
            );
        }
    }
    let identity = crate::agent_runtime_adapter::observe_executable_file_identity(&executable)?;
    canonical_json_digest(&json!({
        "configuration": configuration_digest_for_workdir(&native_home()?, None)?,
        "executable": executable,
        "identity": [identity.byte_size.to_string(), identity.modified_at_unix_nanos.to_string(), identity.file_id.unwrap_or_default()],
        "environment": environment,
    }))
}

fn web_model_digest(bytes: &[u8]) -> Result<String> {
    // Native Loader still parses/evaluates configuration. This projection only
    // keeps unrelated Web UI edits out of the existing Host reuse fence.
    let Ok(Value::Array(patches)) = serde_yaml::from_slice::<Value>(bytes) else {
        return Ok(format!("{:x}", Sha256::digest(bytes)));
    };
    let relevant: Vec<_> = patches
        .into_iter()
        .filter(|patch| {
            patch["id"]
                .as_str()
                .is_none_or(|id| matches!(id, "llm-pi-ai" | "llm-deepseek"))
        })
        .collect();
    canonical_json_digest(&json!(relevant))
}

fn model_preparation_patch(root: &Path) -> Result<Value> {
    fs::create_dir_all(root)?;
    private_directory(root)?;
    let plugin = root.join("models.mjs");
    fs::write(&plugin, MODEL_PLUGIN)?;
    private_file(&plugin)?;
    Ok(
        json!({"insert":[{"id":"loom-model-configuration","name":plugin,
        "config":{"resultPath":root.join("models.result.json")}}]}),
    )
}

/// The exact same model preparation as execution, without a Run, Bootstrap,
/// task credentials, permission changes, or Web application startup.
pub fn configure_probe(command: &mut Command, root: &Path) -> Result<()> {
    let patch = json!([model_preparation_patch(root)?]);
    let path = root.join("models.patch.json");
    fs::write(&path, serde_json::to_vec(&patch)?)?;
    private_file(&path)?;
    command.args(["--profile", "acp", "--patch"]).arg(path);
    Ok(())
}

pub async fn await_model_preparation(root: &Path) -> Result<Value> {
    let path = root.join("models.result.json");
    tokio::time::timeout(std::time::Duration::from_secs(25), async {
        loop {
            match fs::read(&path) {
                Ok(bytes) => {
                    let result: Value = serde_json::from_slice(&bytes)
                        .map_err(|_| anyhow::anyhow!("dsh_model_preparation_invalid"))?;
                    if result["schemaVersion"] != 1
                        || !matches!(result["status"].as_str(), Some("ready" | "native_only"))
                    {
                        bail!("dsh_model_preparation_failed");
                    }
                    return Ok(result);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => bail!("dsh_model_preparation_unreadable"),
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .context("dsh_model_preparation_timed_out")?
}

pub fn model_inputs_unchanged(result: &Value) -> bool {
    result["inputs"].as_array().is_none_or(|inputs| {
        inputs.iter().all(|input| {
            let Some(path) = input["path"].as_str() else {
                return false;
            };
            match fs::read(path) {
                Ok(bytes) => {
                    input["digest"].as_str()
                        == Some(format!("{:x}", Sha256::digest(bytes)).as_str())
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    input["digest"].is_null()
                }
                Err(_) => input["digest"] == "unreadable",
            }
        })
    })
}

pub fn annotate_session(session: &mut Value, preparation: &Value) {
    // Private result contains only identities, hashes and fixed diagnostic codes.
    session["_meta"]["loomDshModels"] = preparation.clone();
}

pub fn model_provider(model: &str) -> Option<String> {
    let identity: Vec<String> = serde_json::from_str(model).ok()?;
    (identity.len() == 2).then(|| identity[0].clone())
}

pub fn model_source(result: &Value, model: &str) -> DshModelSource {
    if model_provider(model).is_some_and(|provider| {
        result["webProviders"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == &provider))
    }) {
        DshModelSource::Web
    } else {
        DshModelSource::Native
    }
}

pub fn selected_route_available(
    result: &Value,
    model: &str,
    selected: Option<DshModelSource>,
) -> bool {
    // Selections predating Web supplementation retain native semantics. New Web
    // selections carry their source through the existing member/frozen JSON.
    // A failed supplement says nothing about unrelated native plugin routes.
    let selected = selected.unwrap_or(DshModelSource::Native);
    model_source(result, model) == selected
        && (selected != DshModelSource::Web
            || model_provider(model).is_some_and(|provider| {
                !result["rejectedProviders"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|id| id == &provider))
            }))
}

pub fn preparation_diagnostic(result: &Value) -> Option<&'static str> {
    let diagnostics = result["diagnostics"].as_array()?;
    if diagnostics
        .iter()
        .any(|row| row["code"] == "native_model_compatibility_unavailable")
    {
        return Some("DSH 模型兼容修正暂不可用，已保留原生配置。");
    }
    if diagnostics.iter().any(|row| {
        row["code"].as_str().is_some_and(|code| {
            code.starts_with("native_model_import") || code == "native_initialization_failed"
        })
    }) {
        Some("DSH 原生配置迁移未完整完成；已保留备份，请检查 DSH 配置。")
    } else if diagnostics
        .iter()
        .any(|row| row["code"] != "native_provider_preferred")
    {
        Some("部分 DSH Web 模型配置无法复用，已保留原生 ACP 配置。")
    } else if !diagnostics.is_empty() {
        Some("同名 Provider 保留原生 ACP 配置。")
    } else {
        None
    }
}

/// One Run's frozen Skill tree as its native provider must read it.
///
/// The root and the identity digest both come from the manifest the Context
/// service already verified and published for this Run. A Run that selected no
/// imported source owns no directory, and that absence is carried explicitly as
/// an empty root list rather than as an unspecified field: a Host is never left
/// free to inherit a directory from an earlier Run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FrozenSkillRoots {
    schema_version: u32,
    custom_skill_dirs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity_digest: Option<String>,
}

impl FrozenSkillRoots {
    /// The state of a Run that selected no imported Skill source.
    fn unselected() -> Self {
        Self {
            schema_version: SKILL_MATERIAL_SCHEMA_VERSION,
            custom_skill_dirs: Vec::new(),
            identity_digest: None,
        }
    }

    pub fn identity_digest(&self) -> Option<&str> {
        self.identity_digest.as_deref()
    }

    /// The per-Run payload the Core hands its own Host spawn. It travels with the
    /// compatibility digest, so a changed selection acquires a new Host instead
    /// of silently reusing the previous Run's provider configuration.
    pub fn encode(&self) -> Result<String> {
        Ok(serde_json::to_string(self)?)
    }

    pub fn decode(payload: &str) -> Result<Self> {
        let roots: Self = serde_json::from_str(payload).context("dsh_skill_roots_invalid")?;
        roots.validate()?;
        Ok(roots)
    }

    fn validate(&self) -> Result<()> {
        anyhow::ensure!(
            self.schema_version == SKILL_MATERIAL_SCHEMA_VERSION,
            "dsh_skill_roots_invalid"
        );
        anyhow::ensure!(self.custom_skill_dirs.len() <= 1, "dsh_skill_roots_invalid");
        for root in &self.custom_skill_dirs {
            anyhow::ensure!(Path::new(root).is_absolute(), "dsh_skill_roots_invalid");
        }
        match self.identity_digest.as_deref() {
            None => anyhow::ensure!(self.custom_skill_dirs.is_empty(), "dsh_skill_roots_invalid"),
            Some(digest) => anyhow::ensure!(
                !self.custom_skill_dirs.is_empty()
                    && digest.len() == 64
                    && digest.chars().all(|character| character.is_ascii_hexdigit()
                        && !character.is_ascii_uppercase()),
                "dsh_skill_roots_invalid"
            ),
        }
        Ok(())
    }
}

/// Reads the manifest of one Run's published Skill material. The bytes are owned
/// and re-verified by the Context service on every claim and replay; this reads
/// that same manifest so the native provider points at exactly one Run's own
/// tree, and refuses the Host when the tree does not describe this Run.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillMaterialManifest {
    schema_version: u32,
    run_id: String,
    member_id: String,
    imports: Vec<Value>,
    files: Vec<Value>,
    identity_digest: String,
}

pub fn resolve_frozen_skill_roots(
    data_dir: &Path,
    run_id: &str,
    member_id: &str,
) -> Result<FrozenSkillRoots> {
    anyhow::ensure!(
        !run_id.is_empty()
            && run_id.len() <= 64
            && run_id
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '-'),
        "dsh_skill_material_run_invalid"
    );
    let run_root = SKILL_MATERIAL_ROOT
        .iter()
        .fold(data_dir.to_path_buf(), |path, part| path.join(part))
        .join(run_id);
    let metadata = match fs::symlink_metadata(&run_root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(FrozenSkillRoots::unselected());
        }
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink(),
        "dsh_skill_material_root_invalid"
    );
    let content = run_root.join(SKILL_MATERIAL_CONTENT_DIR);
    let content_metadata = fs::symlink_metadata(&content)?;
    anyhow::ensure!(
        content_metadata.is_dir() && !content_metadata.file_type().is_symlink(),
        "dsh_skill_material_content_invalid"
    );
    let manifest_path = run_root.join(SKILL_MATERIAL_MANIFEST);
    let manifest_metadata =
        fs::symlink_metadata(&manifest_path).context("dsh_skill_material_manifest_missing")?;
    anyhow::ensure!(
        manifest_metadata.is_file()
            && !manifest_metadata.file_type().is_symlink()
            && manifest_metadata.len() <= MAX_SKILL_MANIFEST_BYTES,
        "dsh_skill_material_manifest_invalid"
    );
    let manifest: SkillMaterialManifest = serde_json::from_slice(&fs::read(&manifest_path)?)
        .context("dsh_skill_material_manifest_invalid")?;
    anyhow::ensure!(
        manifest.schema_version == SKILL_MATERIAL_SCHEMA_VERSION
            && manifest.run_id == run_id
            && manifest.member_id == member_id
            && !manifest.imports.is_empty()
            && !manifest.files.is_empty(),
        "dsh_skill_material_manifest_invalid"
    );
    let roots = FrozenSkillRoots {
        schema_version: SKILL_MATERIAL_SCHEMA_VERSION,
        custom_skill_dirs: vec![
            dunce::simplified(&content)
                .to_str()
                .context("dsh_skill_material_root_not_utf8")?
                .to_string(),
        ],
        identity_digest: Some(manifest.identity_digest),
    };
    roots.validate()?;
    Ok(roots)
}

/// Points the existing native `skill-filesystem` entry at this Run's verified
/// frozen tree. DSH replaces a patched `config` wholesale, so the empty state is
/// written out as an empty `customSkillDirs` instead of being left unmentioned.
/// This only ever re-points the provider; it registers no Skill of its own.
pub fn configure_skill_roots(root: &Path, bootstrap: Option<&str>) -> Result<()> {
    let payload = bootstrap.context("dsh_skill_roots_missing")?;
    let roots = FrozenSkillRoots::decode(payload)?;
    let path = root.join("loom.patch.json");
    let mut patches: Value = serde_json::from_slice(&fs::read(&path)?)?;
    let patches = patches.as_array_mut().context("dsh_skill_patch_invalid")?;
    anyhow::ensure!(
        !patches
            .iter()
            .any(|patch| patch["id"] == SKILL_FILESYSTEM_ID),
        "dsh_skill_duplicate_configuration"
    );
    let config = if roots.custom_skill_dirs.is_empty() {
        json!({ "customSkillDirs": [] })
    } else {
        // A Run's frozen tree is the only directory this Host may discover: the
        // native project, user and bundled roots would let the same model read a
        // different copy of a Skill this Run never froze.
        json!({
            "customSkillDirs": roots.custom_skill_dirs,
            "includeDefaultRoots": false,
            "watch": false
        })
    };
    patches.push(json!({ "id": SKILL_FILESYSTEM_ID, "config": config }));
    fs::write(&path, serde_json::to_vec(&patches)?)?;
    private_file(&path)?;
    Ok(())
}

/// The private patch this Host's native provider loads.
const HOST_PATCH_FILE: &str = "loom.patch.json";
/// The only transport the managed cospan relay is allowed to speak.
pub const COSPAN_TRANSPORT: &str = "cospan-dsh-native-stdio:v1";
/// cospan distribution layout: `<dist>/bin/cospan.mjs` and its sibling relay.
const COSPAN_DISTRIBUTION_ENTRY: &str = "bin/cospan.mjs";
const COSPAN_RELAY_SCRIPT: &str = "src/dsh-native-stdio.mjs";
/// The portable launcher name inside a verified embedded bundle.
const EMBEDDED_DSH_LAUNCHER: &str = "dsh";

fn frozen_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn staged_sha256(path: &Path) -> Result<String> {
    use std::io::Read;
    let mut file = fs::File::open(path)
        .with_context(|| format!("unreadable relay identity: {}", path.display()))?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

/// Linux execve relay for the embedded DSH ACP Host.
///
/// `cospan` starts Node with the frozen argv below, re-verifies every identity
/// itself, and only then replaces itself with the bundle's own Node and native
/// entry. Core keeps the ACP stdio transport, process group, RPC admission,
/// approvals and Session ownership: this adds no scheduler, grant or prompt
/// wrapper, and a PATH or shebang `dsh` can never stand in for the bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DshStdioRelay {
    node: PathBuf,
    script: PathBuf,
    bundle_root: PathBuf,
    manifest_sha256: String,
    launcher_sha256: String,
    node_sha256: String,
    entry_sha256: String,
}

impl DshStdioRelay {
    pub(crate) fn prepare(
        config: &loom_core::cospan_adapter::CospanRuntimeConfig,
        runtime: &FrozenAgentRuntimeConfig,
        workspace: &Path,
    ) -> Result<Self> {
        anyhow::ensure!(
            cfg!(target_os = "linux") && runtime.adapter_kind == AdapterKind::DeepseekHarness,
            "cospan_dsh_native_stdio_unavailable"
        );
        Self::admit(config, runtime, workspace)
    }

    /// Path and bundle admission without the platform gate, so every refusal is
    /// observable on any host that runs the tests.
    fn admit(
        config: &loom_core::cospan_adapter::CospanRuntimeConfig,
        runtime: &FrozenAgentRuntimeConfig,
        workspace: &Path,
    ) -> Result<Self> {
        anyhow::ensure!(
            runtime.adapter_kind == AdapterKind::DeepseekHarness,
            "cospan_dsh_native_stdio_unavailable"
        );
        let workspace_root = workspace.canonicalize()?;
        let trusted = |file: &Path| -> Result<PathBuf> {
            anyhow::ensure!(file.is_absolute(), "relative relay path");
            let path = file.canonicalize()?;
            anyhow::ensure!(
                path.is_file() && !path.starts_with(&workspace_root),
                "relay path inside workspace or not a file"
            );
            Ok(path)
        };
        let node = trusted(&config.node)?;
        let entry = trusted(&config.entry)?;
        anyhow::ensure!(
            entry.ends_with(COSPAN_DISTRIBUTION_ENTRY),
            "invalid cospan distribution layout"
        );
        let dist = entry
            .parent()
            .and_then(Path::parent)
            .context("invalid cospan distribution")?;
        let script_path = dist.join(COSPAN_RELAY_SCRIPT);
        let script = trusted(&script_path)?;
        anyhow::ensure!(script == script_path, "redirected cospan relay script");
        let fingerprint = runtime
            .executable_fingerprint
            .strip_prefix("sha256:")
            .context("unsupported frozen executable fingerprint")?;
        anyhow::ensure!(frozen_sha256(fingerprint), "invalid executable fingerprint");
        let launcher = trusted(Path::new(&runtime.executable_path))?;
        anyhow::ensure!(
            launcher.file_name() == Some(std::ffi::OsStr::new(EMBEDDED_DSH_LAUNCHER)),
            "cospan dsh relay requires the verified embedded launcher"
        );
        let candidate = launcher
            .parent()
            .context("cospan dsh relay requires the verified embedded bundle")?;
        // A PATH or shebang `dsh` carries no verified manifest. Refuse it here
        // instead of handing an unverified native Host to the relay.
        anyhow::ensure!(
            candidate
                .join(crate::embedded_dsh::EMBEDDED_DSH_MANIFEST_FILE)
                .is_file(),
            "cospan dsh relay requires a verified embedded DSH bundle"
        );
        let bundle = crate::embedded_dsh::verify_embedded_dsh(candidate)
            .context("cospan dsh relay requires a verified embedded DSH bundle")?;
        anyhow::ensure!(
            bundle.launcher == launcher,
            "dsh_launcher_identity_mismatch"
        );
        anyhow::ensure!(
            bundle
                .entry
                .ends_with(crate::embedded_dsh::EMBEDDED_DSH_ENTRY),
            "dsh_entry_identity_mismatch"
        );
        let manifest_sha256 = staged_sha256(
            &bundle
                .root
                .join(crate::embedded_dsh::EMBEDDED_DSH_MANIFEST_FILE),
        )?;
        let launcher_sha256 = staged_sha256(&bundle.launcher)?;
        anyhow::ensure!(
            launcher_sha256 == fingerprint,
            "dsh_launcher_identity_mismatch"
        );
        let node_sha256 = staged_sha256(&bundle.node)?;
        let entry_sha256 = staged_sha256(&bundle.entry)?;
        Ok(Self {
            node,
            script,
            bundle_root: bundle.root,
            manifest_sha256,
            launcher_sha256,
            node_sha256,
            entry_sha256,
        })
    }

    pub(crate) fn node(&self) -> &Path {
        &self.node
    }

    pub(crate) fn compatibility(&self, native: &str) -> Result<String> {
        canonical_json_digest(&json!({
            "transport": COSPAN_TRANSPORT,
            "node": self.node,
            "script": self.script,
            "native": native,
            "bundle_root": self.bundle_root,
            "manifest_sha256": self.manifest_sha256,
            "launcher_sha256": self.launcher_sha256,
            "node_sha256": self.node_sha256,
            "entry_sha256": self.entry_sha256,
        }))
    }

    /// The single frozen argv the relay accepts. `--profile acp --patch` belongs
    /// to the bundle launcher, so Node never receives a duplicated copy.
    pub(crate) fn configure_command(
        &self,
        command: &mut Command,
        patch_path: &Path,
        patch_sha256: &str,
    ) -> Result<()> {
        anyhow::ensure!(
            patch_path.is_absolute() && frozen_sha256(patch_sha256),
            "cospan dsh relay patch identity invalid"
        );
        command
            .arg(&self.script)
            .arg("dsh")
            .arg(&self.bundle_root)
            .arg(&self.manifest_sha256)
            .arg(&self.launcher_sha256)
            .arg(&self.node_sha256)
            .arg(&self.entry_sha256)
            .arg(patch_path)
            .arg(patch_sha256);
        Ok(())
    }

    pub(crate) fn validate_environment(spec: &ManagedProcessLaunchSpec) -> Result<()> {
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

/// The finalized private Host patch: canonical path plus the digest of the exact
/// bytes the native provider reads. Skill roots and local Hooks rewrite the same
/// file after it is first written, so the relay identity is taken last.
pub(crate) fn host_patch_identity(root: &Path) -> Result<(PathBuf, String)> {
    let path = root.join(HOST_PATCH_FILE);
    let metadata = fs::symlink_metadata(&path).context("dsh_host_patch_missing")?;
    anyhow::ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "dsh_host_patch_invalid"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        anyhow::ensure!(
            metadata.permissions().mode() & 0o077 == 0,
            "dsh_host_patch_not_private"
        );
    }
    let bytes = fs::read(&path)?;
    Ok((
        path.canonicalize()?,
        format!("{:x}", Sha256::digest(&bytes)),
    ))
}

/// Writes the patch this Run's native provider must load. Callers that need the
/// final bytes (a managed relay) read [`host_patch_identity`] afterwards.
pub(crate) fn prepare_host_patch(
    root: &Path,
    cwd: &Path,
    permissions: &Value,
    mcp_server_names: &[String],
) -> Result<PathBuf> {
    let sandbox = permissions
        .get("sandbox_mode")
        .and_then(Value::as_str)
        .context("DSH sandbox_mode missing")?;
    let approval = permissions
        .get("approval_policy")
        .and_then(Value::as_str)
        .context("DSH approval_policy missing")?;
    if !matches!(
        sandbox,
        "read-only" | "workspace-write" | "danger-full-access"
    ) || !matches!(approval, "ask" | "never")
    {
        bail!("DSH permission configuration invalid");
    }
    let binding_root = root.join("bindings");
    fs::create_dir_all(&binding_root)?;
    private_directory(&binding_root)?;
    let observation_root = root.join("observations");
    fs::create_dir_all(&observation_root)?;
    private_directory(&observation_root)?;
    let plugin_path = root.join("bootstrap.mjs");
    fs::write(&plugin_path, BOOTSTRAP_PLUGIN)?;
    private_file(&plugin_path)?;
    let mut patch = json!([
        {"id":"sandbox-policy","config":{"mode":sandbox,"workspaceRoot":cwd}},
        {"id":"approval","config":{"policy":approval}},
        // The interactive preset service seeds native settings over the two
        // independent knobs, and rejects valid pairs absent from its preset
        // table. ACP has no permission-mode control; this Host's frozen knobs
        // own the policy. Preserve the native settings file untouched.
        {"id":"permission","disabled":true},
        // DSH's ACP app may accept stdio before sibling Loader entries finish.
        // The bootstrap publishes this service only after configured native MCP
        // clients complete their official entry lifecycle.
        {"id":"acp","inject":["acpAppStartup","loomDshReady"]},
        {"insert":[{"id":"loom-bootstrap","name":plugin_path,"config":{"bindingRoot":binding_root,"observationRoot":observation_root,"mcpServerNames":mcp_server_names}}]}
    ]);
    // Model overrides are applied only in memory after native initialization.
    // A CLI llm-pi-ai override here can be absorbed into DSH's Profile import.
    patch
        .as_array_mut()
        .unwrap()
        .push(model_preparation_patch(root)?);
    let patch_path = root.join(HOST_PATCH_FILE);
    fs::write(&patch_path, serde_json::to_vec(&patch)?)?;
    private_file(&patch_path)?;
    Ok(patch_path)
}

pub fn configure_host(
    command: &mut Command,
    root: &Path,
    cwd: &Path,
    permissions: &Value,
    mcp_server_names: &[String],
) -> Result<()> {
    let patch_path = prepare_host_patch(root, cwd, permissions, mcp_server_names)?;
    command
        .args(["--profile", "acp", "--patch"])
        .arg(patch_path);
    Ok(())
}

/// Supplement ACP only with an exact, one-shot observation from the official
/// tools/result seam. Missing or mismatched evidence fails the Host rather than
/// reporting an unobserved successful shell exit. No result-text parsing.
pub fn enrich_message(root: &Path, message: &mut Value) -> Result<()> {
    if message["method"] != "session/update" {
        return Ok(());
    }
    let Some(params) = message.get_mut("params") else {
        return Ok(());
    };
    let session_id = params["sessionId"]
        .as_str()
        .context("dsh_session_id_missing")?
        .to_string();
    let update = &mut params["update"];
    append_hook_observations(root, &session_id, update)?;
    if update["sessionUpdate"] == "usage_update" {
        let prefix = format!("{:x}.usage-", Sha256::digest(session_id.as_bytes()));
        let mut observations = Vec::new();
        let mut files = Vec::new();
        for entry in fs::read_dir(root.join("observations"))? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with(&prefix) || !name.ends_with(".json") {
                continue;
            }
            if observations.len() >= 1024 {
                bail!("dsh_usage_observation_budget_exceeded");
            }
            let observation: Value = serde_json::from_slice(&fs::read(entry.path())?)?;
            if observation["schemaVersion"] != 1
                || observation["sessionId"] != session_id
                || !observation["seq"].is_u64()
                || !observation["turn"].is_u64()
            {
                bail!("dsh_usage_observation_mismatch");
            }
            observations.push(observation);
            files.push(entry.path());
        }
        observations.sort_by_key(|value| value["seq"].as_u64());
        update["_meta"]["dshUsage"] = json!(observations);
        for file in files {
            fs::remove_file(file)?;
        }
        return Ok(());
    }
    if update["sessionUpdate"] == "tool_call" {
        if let Some(kind) = tool_kind(update["title"].as_str().unwrap_or_default()) {
            update["kind"] = json!(kind);
        }
        return Ok(());
    }
    if update["sessionUpdate"] != "tool_call_update"
        || !matches!(update["status"].as_str(), Some("completed" | "failed"))
    {
        return Ok(());
    }
    let call_id = update["toolCallId"]
        .as_str()
        .context("dsh_tool_call_id_missing")?;
    let key = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&json!([session_id, call_id]))?)
    );
    let path = root.join("observations").join(format!("{key}.json"));
    let observation: Value =
        serde_json::from_slice(&fs::read(&path).context("dsh_tool_observation_missing")?)?;
    if observation["schemaVersion"] != 1
        || observation["sessionId"] != session_id
        || observation["callId"] != call_id
        || !observation["isError"].is_boolean()
    {
        bail!("dsh_tool_observation_mismatch");
    }
    apply_tool_observation(&session_id, update, &observation)?;
    fs::remove_file(path)?;
    Ok(())
}

fn apply_tool_observation(session_id: &str, update: &mut Value, observation: &Value) -> Result<()> {
    anyhow::ensure!(
        observation["schemaVersion"] == 1
            && observation["sessionId"] == session_id
            && observation["callId"] == update["toolCallId"]
            && observation["isError"].is_boolean(),
        "dsh_tool_observation_mismatch"
    );
    let tool = observation["tool"]
        .as_str()
        .context("dsh_tool_name_missing")?;
    if let Some(kind) = tool_kind(tool) {
        update["kind"] = json!(kind);
    }
    if let Some(path) = observation["path"].as_str() {
        update["locations"] = json!([{"path":path}]);
    }
    append_observed_file_diff(update, &observation, tool);
    if matches!(tool, "bash" | "pwsh") {
        update["rawOutput"] = json!({
            "exitCode": observation["exitCode"], "signal": observation["signal"],
            "timedOut": observation["timedOut"], "aborted": observation["aborted"]
        });
        if observation["isError"] == true
            || observation["timedOut"] == true
            || observation["aborted"] == true
            || observation["signal"].is_string()
            || observation["exitCode"]
                .as_i64()
                .is_some_and(|code| code != 0)
        {
            update["status"] = json!("failed");
        }
    }
    Ok(())
}

/// Selects the local Hook path this Run's native ACP Host loads.
///
/// `localHook` is the native ACP path: the adapter runs inside the Host, owns
/// the root-Session/turn fence and appends the native `hook/invoked` and
/// `hook/result` receipts, so it is configured whenever a Hook is selected and
/// stays the default. `localHookExecutor` is the pinned private command
/// envelope that the DSH 0.2 main contract has not replaced yet; it is admitted
/// with the checks below, and the patch carrying both halves is written last,
/// so a refused admission never leaves a half-configured Hook behind.
pub(crate) fn configure_local_hooks(
    root: &Path,
    launch: &crate::local_hook::LocalHookLaunch,
) -> Result<()> {
    anyhow::ensure!(
        launch.schema_version == 1 && launch.execution_epoch >= 0,
        "local_hook_launch_invalid"
    );
    let path = root.join("loom.patch.json");
    let mut patches: Value = serde_json::from_slice(&fs::read(&path)?)?;
    let bootstrap = patches
        .as_array_mut()
        .context("local_hook_patch_invalid")?
        .iter_mut()
        .filter_map(|p| p.get_mut("insert").and_then(Value::as_array_mut))
        .flat_map(|v| v.iter_mut())
        .find(|p| p["id"] == "loom-bootstrap")
        .context("local_hook_bootstrap_missing")?;
    anyhow::ensure!(
        bootstrap["config"].get("localHook").is_none(),
        "local_hook_duplicate_configuration"
    );
    bootstrap["config"]["localHook"] = serde_json::to_value(launch)?;
    for (name, source) in [
        ("local-hooks.mjs", LOCAL_HOOK_PLUGIN),
        ("local-hook-executor.mjs", LOCAL_HOOK_CLIENT),
    ] {
        let plugin = root.join(name);
        fs::write(&plugin, source)?;
        private_file(&plugin)?;
    }
    let marker = root.join("local-hook-launch.json");
    let launch_bytes = serde_json::to_vec(launch)?;
    fs::write(&marker, &launch_bytes)?;
    private_file(&marker)?;
    let executor = local_hook_executor_configuration(&marker, &launch_bytes)?;
    bootstrap["config"]["localHookExecutor"] = executor.clone();
    let executor_marker = root.join("local-hook-executor.json");
    fs::write(&executor_marker, serde_json::to_vec(&executor)?)?;
    private_file(&executor_marker)?;
    fs::write(&path, serde_json::to_vec(&patches)?)?;
    private_file(&path)?;
    Ok(())
}

fn local_hook_executor_configuration(launch_path: &Path, launch_bytes: &[u8]) -> Result<Value> {
    anyhow::ensure!(cfg!(windows), "local_hook_executor_platform_unsupported");
    let configured_pi = std::env::var_os(crate::embedded_pi::EMBEDDED_PI_ROOT_ENV)
        .map(std::path::PathBuf::from)
        .context("local_hook_bundled_node_unavailable")?;
    anyhow::ensure!(
        configured_pi.is_absolute(),
        "local_hook_bundled_node_unavailable"
    );
    let pi = crate::embedded_pi::embedded_pi_bundle(&configured_pi)
        .context("local_hook_bundled_node_unverified")?;
    // The installed kit keeps both closures under the same runtime directory.
    // The Node binary is admitted by Pi's existing complete bundle verifier.
    let root = configured_pi
        .parent()
        .context("local_hook_bundle_missing")?
        .join("dsh-hook-executor")
        .canonicalize()
        .context("local_hook_bundle_missing")?;
    for (name, expected) in [
        ("executor.mjs", LOCAL_HOOK_EXECUTOR),
        ("verify.mjs", LOCAL_HOOK_VERIFY),
        ("package.json", LOCAL_HOOK_PACKAGE),
        ("package-lock.json", LOCAL_HOOK_LOCK),
    ] {
        let path = root.join(name);
        let meta = fs::symlink_metadata(&path).context("local_hook_bundle_file_missing")?;
        anyhow::ensure!(
            meta.is_file() && !meta.file_type().is_symlink(),
            "local_hook_bundle_file_invalid"
        );
        anyhow::ensure!(
            fs::read(path)? == expected.as_bytes(),
            "local_hook_bundle_source_mismatch"
        );
    }
    let manifest_path = root.join("hook-executor-bundle.json");
    let metadata =
        fs::symlink_metadata(&manifest_path).context("local_hook_bundle_manifest_missing")?;
    anyhow::ensure!(
        metadata.is_file()
            && !metadata.file_type().is_symlink()
            && metadata.len() <= 2 * 1024 * 1024,
        "local_hook_bundle_manifest_invalid"
    );
    let bytes = fs::read(manifest_path)?;
    let manifest: Value = serde_json::from_slice(&bytes)?;
    let candidate_path = configured_pi
        .parent()
        .and_then(Path::parent)
        .context("local_hook_candidate_manifest_missing")?
        .join("candidate-manifest.json");
    let candidate_metadata =
        fs::symlink_metadata(&candidate_path).context("local_hook_candidate_manifest_missing")?;
    anyhow::ensure!(
        candidate_metadata.is_file()
            && !candidate_metadata.file_type().is_symlink()
            && candidate_metadata.len() <= 8 * 1024 * 1024,
        "local_hook_candidate_manifest_invalid"
    );
    let candidate: Value = serde_json::from_slice(&fs::read(candidate_path)?)?;
    let expected = &candidate["dshHookExecutor"];
    let manifest_digest = format!("{:x}", Sha256::digest(&bytes));
    anyhow::ensure!(
        expected["dshVersion"] == LOCAL_HOOK_DSH_VERSION
            && expected["manifestSha256"] == manifest_digest
            && candidate["files"]["runtime/dsh-hook-executor/hook-executor-bundle.json"]
                == manifest_digest
            && expected["treeSha256"] == manifest["treeSha256"]
            && expected["lockSha256"] == manifest["lockSha256"]
            && expected["packageCount"].as_u64()
                == manifest["packages"]
                    .as_array()
                    .map(|items| items.len() as u64),
        "local_hook_candidate_bundle_mismatch"
    );
    anyhow::ensure!(
        manifest["schemaVersion"] == 1
            && manifest["kind"] == "loom-local-hook-executor"
            && manifest["platform"] == "win32"
            && manifest["arch"] == "x64"
            && manifest["dshVersion"] == LOCAL_HOOK_DSH_VERSION
            && manifest["closureComplete"] == true
            && manifest["entry"] == "executor.mjs",
        "local_hook_bundle_manifest_invalid"
    );
    // Node cannot load a module through a verbatim (\\?\) path: it re-prefixes
    // the argument and reports MODULE_NOT_FOUND with empty stdout, which reaches
    // the Host as `local_hook_executor_result_missing`. Both handed-over paths
    // are therefore the plain native form; the admitted identity above stays
    // canonicalized.
    let executor_root = dunce::simplified(&root).to_path_buf();
    let executor_launch = dunce::simplified(&launch_path.canonicalize()?).to_path_buf();
    Ok(json!({
        "schemaVersion":1, "node":pi.node, "root":executor_root,
        "manifestDigest":manifest_digest,
        "launchPath":executor_launch,
        "launchDigest":format!("{:x}",Sha256::digest(launch_bytes))
    }))
}

pub(crate) async fn await_local_hook_preparation(root: &Path) -> Result<()> {
    let marker = root.join("local-hook-launch.json");
    if !marker.exists() {
        return Ok(());
    }
    let launch: crate::local_hook::LocalHookLaunch = serde_json::from_slice(&fs::read(marker)?)?;
    let executor: Value =
        serde_json::from_slice(&fs::read(root.join("local-hook-executor.json"))?)?;
    tokio::time::timeout(std::time::Duration::from_secs(25), async {
        loop {
            match fs::read(root.join("observations/local-hook-ready.json")) {
                Ok(bytes) => {
                    let ready: Value = serde_json::from_slice(&bytes)?;
                    anyhow::ensure!(
                        ready["schemaVersion"] == 1
                            && ready["status"] == "ready"
                            && ready["agentRunId"] == launch.agent_run_id
                            && ready["executionEpoch"] == launch.execution_epoch
                            && ready["snapshotDigest"] == launch.snapshot_digest
                            && ready["sandboxMode"] == launch.sandbox_mode
                            && ready["chain"] == LOCAL_HOOK_CHAIN
                            && ready["manifestDigest"] == executor["manifestDigest"],
                        "local_hook_preparation_mismatch"
                    );
                    return Ok(());
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => bail!("local_hook_preparation_unreadable"),
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .context("local_hook_preparation_timed_out")?
}
fn append_hook_observations(root: &Path, session_id: &str, update: &mut Value) -> Result<()> {
    let prefix = format!("{:x}.hook-", Sha256::digest(session_id.as_bytes()));
    let mut rows = Vec::new();
    let mut files = Vec::new();
    for entry in fs::read_dir(root.join("observations"))? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(&prefix) || !name.ends_with(".json") {
            continue;
        }
        anyhow::ensure!(
            rows.len() < 256 && entry.file_type()?.is_file() && entry.metadata()?.len() <= 16384,
            "local_hook_observation_budget"
        );
        let row: crate::local_hook::HookObservation =
            serde_json::from_slice(&fs::read(entry.path())?)?;
        anyhow::ensure!(
            row.session_id == session_id && row.schema_version == 1,
            "local_hook_observation_mismatch"
        );
        rows.push(row);
        files.push(entry.path());
    }
    if !rows.is_empty() {
        rows.sort_by_key(|r| r.seq);
        update["_meta"]["dshHooks"] = serde_json::to_value(rows)?;
        for file in files {
            fs::remove_file(file)?;
        }
    }
    Ok(())
}

pub fn tool_kind(name: &str) -> Option<&'static str> {
    match name {
        "bash" | "pwsh" => Some("execute"),
        "read" | "read_image" => Some("read"),
        "write" => Some("write"),
        "edit" => Some("edit"),
        "glob" | "grep" => Some("file_search"),
        "web_search" => Some("web_search"),
        "web_fetch" => Some("fetch"),
        "skill" => Some("tool"),
        _ => None,
    }
}

fn append_observed_file_diff(update: &mut Value, observation: &Value, tool: &str) {
    if !matches!(tool, "write" | "edit") {
        return;
    }
    let Some(path) = observation["path"].as_str() else {
        return;
    };
    // An explicit null is DSH's complete pre-state for a newly created file.
    // Absence and malformed values remain path-only; edit never accepts null.
    let before = match (tool, observation.get("before")) {
        ("write", Some(Value::Null)) => None,
        ("write" | "edit", Some(Value::String(before))) => Some(before.as_str()),
        _ => return,
    };
    let Some(after) = observation.get("after").and_then(Value::as_str) else {
        return;
    };
    if before.is_some_and(|before| before == after)
        || before.is_some_and(|before| before.len() > MAX_OBSERVED_FILE_CONTENT_BYTES)
        || after.len() > MAX_OBSERVED_FILE_CONTENT_BYTES
    {
        return;
    }
    let block = json!({"type":"diff","path":path,"oldText":before,"newText":after});
    match update.get_mut("content") {
        Some(Value::Array(blocks)) => {
            if !blocks.contains(&block) {
                blocks.push(block);
            }
        }
        Some(Value::Null) => update["content"] = json!([block]),
        None => {
            if let Some(update) = update.as_object_mut() {
                update.insert("content".to_string(), json!([block]));
            }
        }
        Some(_) => {}
    }
}

pub fn resolve_mcp_command(server: &mut Value, cwd: &Path) -> Result<()> {
    let Some(command) = server["command"].as_str() else {
        return Ok(());
    };
    let entry = Path::new(command);
    if entry.is_absolute() {
        return Ok(());
    }
    if entry.components().count() != 1 {
        server["command"] = json!(cwd.join(entry));
        return Ok(());
    }
    let mut runtime = Command::new("dsh");
    crate::runtime_discovery::configure_runtime_command(AdapterKind::DeepseekHarness, &mut runtime);
    let path = server["env"]
        .as_array()
        .and_then(|entries| entries.iter().find(|e| e["name"] == "PATH"))
        .and_then(|entry| entry["value"].as_str())
        .map(std::ffi::OsString::from)
        .or_else(|| {
            runtime
                .as_std()
                .get_envs()
                .find(|(key, _)| *key == "PATH")
                .and_then(|(_, value)| value.map(std::ffi::OsString::from))
        })
        .or_else(|| std::env::var_os("PATH"))
        .context("dsh_mcp_path_unavailable")?;
    for directory in std::env::split_paths(&path) {
        let candidate = if directory.is_absolute() {
            directory.join(entry)
        } else {
            cwd.join(directory).join(entry)
        };
        if candidate.is_file() && {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                candidate.metadata()?.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            {
                true
            }
        } {
            server["command"] = json!(candidate);
            return Ok(());
        }
    }
    bail!("dsh_mcp_command_unresolved");
}

pub fn bind_bootstrap(root: &Path, session_id: &str, bootstrap: &str) -> Result<()> {
    if session_id.is_empty()
        || session_id.len() > 128
        || !session_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || bootstrap.trim().is_empty()
    {
        bail!("dsh_bootstrap_binding_invalid");
    }
    let directory = root.join("bindings");
    let path = directory.join(format!("{session_id}.json"));
    let payload = serde_json::to_vec(
        &json!({"schemaVersion":1,"sessionId":session_id,"bootstrap":bootstrap,"sha256":format!("{:x}",Sha256::digest(bootstrap.as_bytes()))}),
    )?;
    // An existing binding owns immutable bytes for its Native Session. A later
    // member identity edit must not hot-rewrite that Session's self identity.
    if path.exists() {
        return Ok(());
    }
    let temporary = directory.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temporary, payload)?;
    private_file(&temporary)?;
    fs::rename(&temporary, &path)?;
    Ok(())
}

fn private_directory(path: &Path) -> Result<()> {
    #[cfg(not(unix))]
    let _ = path;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
fn private_file(path: &Path) -> Result<()> {
    #[cfg(not(unix))]
    let _ = path;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_observation_reuses_native_exit_facts_and_rejects_wrong_scope() {
        let settings: DshRemoteSettingsV1 = serde_json::from_value(json!({"schemaVersion":1,
            "adapterKind":"deepseek-harness","agentRunId":"run","executionEpoch":1,
            "nativeBindingId":"binding","nativeBindingGeneration":1,"expectedNativeSessionId":null,
            "bootstrapPayloadDigest":"digest","permissions":{"sandbox_mode":"workspace-write","approval_policy":"never"},
            "model":{"source":"runtime_default","modelId":"deepseek-harness://runtime-default","options":{},"dshSource":null},"localHook":null})).unwrap();
        let receipt = json!({"schemaVersion":1,"agentRunId":"run","executionEpoch":1,
            "nativeBindingId":"binding","nativeBindingGeneration":1,"bootstrapPayloadDigest":"digest","sessionId":"session"});
        let mut message = json!({"method":"session/update","params":{"sessionId":"session","update":{
            "sessionUpdate":"tool_call_update","toolCallId":"call","status":"completed","_meta":{
                "loomDsh":receipt,"loomDshObservation":{"schemaVersion":1,"sessionId":"session","callId":"call",
                    "tool":"bash","isError":false,"exitCode":7,"signal":null,"timedOut":false,"aborted":false}}}}});
        enrich_remote_message(&settings, &mut message).unwrap();
        assert_eq!(message["params"]["update"]["status"], "failed");
        assert_eq!(message["params"]["update"]["rawOutput"]["exitCode"], 7);
        message["params"]["update"]["_meta"]["loomDsh"]["executionEpoch"] = json!(2);
        assert!(enrich_remote_message(&settings, &mut message).is_err());
    }

    #[tokio::test]
    async fn dsh_native_configuration_fences_profile_and_credentials() {
        let root = std::env::temp_dir().join(format!("loom-dsh-config-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("profiles/acp")).unwrap();
        fs::create_dir_all(root.join("profiles/web")).unwrap();
        let mut previous = configuration_digest(&root, &root).unwrap();
        // The old digest omitted the profile composition: changing its model
        // route could silently reuse a Host with the previous configuration.
        for (path, contents) in [
            ("profiles/acp/cordis.yml", "fixture-profile-route"),
            (".credentials.yaml", "fixture-private-key"),
            ("settings.yaml", "fixture-provider-settings"),
            (
                "profiles/web/cordis.patch.yml",
                r#"[{"id":"llm-pi-ai","config":{"providers":{"web":{"api":"openai-responses"}}}}]"#,
            ),
        ] {
            fs::write(root.join(path), contents).unwrap();
            let next = configuration_digest(&root, &root).unwrap();
            assert_ne!(previous, next, "{path} must fence native configuration");
            assert_eq!(next, configuration_digest(&root, &root).unwrap());
            assert!(!next.contains(contents));
            previous = next;
        }
        let web = root.join("profiles/web/cordis.patch.yml");
        fs::write(&web, r#"[{"id":"web-ui","config":{"theme":"dark"}},{"id":"llm-pi-ai","config":{"providers":{"web":{"api":"openai-responses"}}}}]"#).unwrap();
        assert_eq!(previous, configuration_digest(&root, &root).unwrap());
        let bytes = fs::read(&web).unwrap();
        let preparation = json!({"schemaVersion":1,"status":"ready","inputs":[{"path":web,"digest":format!("{:x}",Sha256::digest(&bytes))}]});
        assert!(model_inputs_unchanged(&preparation));
        fs::write(
            root.join("models.result.json"),
            serde_json::to_vec(&preparation).unwrap(),
        )
        .unwrap();
        fs::write(
            &web,
            String::from_utf8(bytes).unwrap().replace("dark", "light"),
        )
        .unwrap();
        assert_eq!(previous, configuration_digest(&root, &root).unwrap());
        assert!(
            !model_inputs_unchanged(&preparation),
            "publication must discard an obsolete probe"
        );
        assert_eq!(
            await_model_preparation(&root).await.unwrap(),
            preparation,
            "a compatible prepared Host reads its result without rechecking raw inputs"
        );
        fs::write(&web, "[]").unwrap();
        assert!(!model_inputs_unchanged(&preparation));
        assert_ne!(previous, configuration_digest(&root, &root).unwrap());
        fs::remove_file(root.join("settings.yaml")).unwrap();
        fs::create_dir(root.join("settings.yaml")).unwrap();
        assert!(configuration_digest(&root, &root).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn dsh_model_options_context_normalizes_paths_and_preserves_invalidation() {
        use crate::runtime_discovery::{
            RuntimeSearchEnvironment, runtime_visible_path, with_runtime_configuration,
        };
        use crate::runtime_startup::{RuntimeEnvironmentVariable, RuntimeStartupConfiguration};

        let root = std::env::temp_dir().join(format!("loom-dsh-context-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let executable = root.join("dsh.cmd");
        fs::write(&executable, "fixture-executable").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let canonical = executable.canonicalize().unwrap();
        let visible = runtime_visible_path(canonical.clone());
        #[cfg(windows)]
        assert_ne!(canonical, visible, "exercise both Windows path spellings");
        let kind = AdapterKind::DeepseekHarness;
        let configuration = RuntimeStartupConfiguration {
            environment: vec![RuntimeEnvironmentVariable {
                name: "DSH_HOME".to_string(),
                value: root.to_string_lossy().into_owned(),
            }],
            ..Default::default()
        };
        let search = RuntimeSearchEnvironment::for_test_paths(1, vec![])
            .with_startup_configuration(kind, configuration.clone());
        let original = with_runtime_configuration(kind, &search, async {
            let original = model_options_context(&visible).unwrap();
            assert_eq!(original, model_options_context(&canonical).unwrap());
            fs::write(root.join("settings.yaml"), "fixture-model-configuration").unwrap();
            let configured = model_options_context(&visible).unwrap();
            assert_ne!(
                original, configured,
                "model configuration still invalidates"
            );
            assert_eq!(configured, model_options_context(&canonical).unwrap());
            fs::write(&executable, "changed-fixture-executable-with-new-size").unwrap();
            let replaced = model_options_context(&visible).unwrap();
            assert_ne!(
                configured, replaced,
                "executable identity still invalidates"
            );
            assert_eq!(replaced, model_options_context(&canonical).unwrap());
            replaced
        })
        .await;
        let mut changed_environment = configuration;
        changed_environment
            .environment
            .push(RuntimeEnvironmentVariable {
                name: "LOOM_DSH_CONTEXT_FIXTURE".to_string(),
                value: "changed".to_string(),
            });
        let changed_search = search.with_startup_configuration(kind, changed_environment);
        with_runtime_configuration(kind, &changed_search, async {
            assert_ne!(original, model_options_context(&visible).unwrap());
            assert_eq!(
                model_options_context(&visible).unwrap(),
                model_options_context(&canonical).unwrap()
            );
        })
        .await;
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn dsh_version_requires_the_embedded_runtime_release() {
        for value in [
            None,
            Some("0.1.0-rc.5"),
            Some("0.1.5-rc.2"),
            Some("0.1.5"),
            Some("0.1.9"),
            Some("0.2.0-rc.1"),
            Some("0.2.0-beta.8"),
            Some("0.0.1"),
            Some("invalid"),
        ] {
            assert!(!supported_version(value), "{value:?}");
        }
        for value in [
            "0.2.0-rc.2",
            "0.2.0-rc.10",
            "0.2.0-rc.2+build.1",
            "0.2.0",
            "0.2.1",
            "0.3.0-beta.1",
        ] {
            assert!(supported_version(Some(value)), "{value}");
        }
    }

    #[test]
    fn dsh_observation_is_exact_consumed_once_and_never_infers_exit_from_text() {
        let root =
            std::env::temp_dir().join(format!("loom-dsh-observation-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("observations")).unwrap();
        let key = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!(["session-a", "call-a"])).unwrap())
        );
        let file = root.join("observations").join(format!("{key}.json"));
        let mut message = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-a","status":"completed","content":[{"type":"content","content":{"type":"text","text":"[exit code: 0]"}}]}}});
        fs::write(&file,serde_json::to_vec(&json!({"schemaVersion":1,"sessionId":"session-b","callId":"call-a","tool":"bash","isError":false,"exitCode":7})).unwrap()).unwrap();
        assert!(enrich_message(&root, &mut message).is_err());
        assert!(file.exists());
        fs::write(&file,serde_json::to_vec(&json!({"schemaVersion":1,"sessionId":"session-a","callId":"call-a","tool":"bash","isError":false,"exitCode":7})).unwrap()).unwrap();
        enrich_message(&root, &mut message).unwrap();
        assert_eq!(message["params"]["update"]["status"], "failed");
        assert_eq!(message["params"]["update"]["kind"], "execute");
        assert_eq!(message["params"]["update"]["rawOutput"]["exitCode"], 7);
        assert!(!file.exists());
        assert!(enrich_message(&root, &mut message).is_err());
        let mut unknown = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"tool_call","title":"unknown_tool","kind":"other"}}});
        enrich_message(&root, &mut unknown).unwrap();
        assert_eq!(unknown["params"]["update"]["kind"], "other");
        let prefix = format!("{:x}.usage-12.json", Sha256::digest(b"session-a"));
        fs::write(root.join("observations").join(prefix), serde_json::to_vec(&json!({"schemaVersion":1,"sessionId":"session-a","seq":12,"turn":1,"usage":{"inputTokens":20,"cacheReadTokens":80,"outputTokens":3}})).unwrap()).unwrap();
        let mut usage = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"usage_update","used":100,"size":1000}}});
        enrich_message(&root, &mut usage).unwrap();
        assert_eq!(
            usage.pointer("/params/update/_meta/dshUsage/0/usage/inputTokens"),
            Some(&json!(20))
        );
        enrich_message(&root, &mut usage).unwrap();
        assert_eq!(
            usage.pointer("/params/update/_meta/dshUsage"),
            Some(&json!([]))
        );

        let write_key = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!(["session-a", "call-write"])).unwrap())
        );
        let write_file = root.join("observations").join(format!("{write_key}.json"));
        fs::write(
            &write_file,
            serde_json::to_vec(&json!({
                "schemaVersion":1,"sessionId":"session-a","callId":"call-write",
                "tool":"edit","isError":false,"path":"/workspace/example.txt",
                "before":"old\n","after":"new\n"
            }))
            .unwrap(),
        )
        .unwrap();
        let mut write = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-write","status":"completed","content":[]}}});
        enrich_message(&root, &mut write).unwrap();
        assert_eq!(
            write.pointer("/params/update/content/0"),
            Some(
                &json!({"type":"diff","path":"/workspace/example.txt","oldText":"old\n","newText":"new\n"})
            )
        );
        assert_eq!(
            write.pointer("/params/update/locations/0/path"),
            Some(&json!("/workspace/example.txt"))
        );

        let create_key = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!(["session-a", "call-create"])).unwrap())
        );
        fs::write(
            root.join("observations").join(format!("{create_key}.json")),
            serde_json::to_vec(&json!({
                "schemaVersion":1,"sessionId":"session-a","callId":"call-create",
                "tool":"write","isError":false,"path":"/workspace/created.txt",
                "before":null,"after":"created\n"
            }))
            .unwrap(),
        )
        .unwrap();
        let mut create = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-create","status":"completed","content":[]}}});
        enrich_message(&root, &mut create).unwrap();
        assert_eq!(
            create.pointer("/params/update/content/0"),
            Some(
                &json!({"type":"diff","path":"/workspace/created.txt","oldText":null,"newText":"created\n"})
            )
        );
        assert_eq!(
            create.pointer("/params/update/locations/0/path"),
            Some(&json!("/workspace/created.txt"))
        );

        for (call_id, tool, observation) in [
            (
                "call-write-missing-before",
                "write",
                json!({"path":"/workspace/missing-before.txt","after":"created\n"}),
            ),
            (
                "call-write-missing-after",
                "write",
                json!({"path":"/workspace/missing-after.txt","before":null}),
            ),
            (
                "call-write-malformed-before",
                "write",
                json!({"path":"/workspace/malformed-before.txt","before":0,"after":"created\n"}),
            ),
            (
                "call-edit-null-before",
                "edit",
                json!({"path":"/workspace/invalid-edit.txt","before":null,"after":"changed\n"}),
            ),
            (
                "call-edit-malformed-after",
                "edit",
                json!({"path":"/workspace/malformed-edit.txt","before":"old\n","after":null}),
            ),
        ] {
            let key = format!(
                "{:x}",
                Sha256::digest(serde_json::to_vec(&json!(["session-a", call_id])).unwrap())
            );
            let mut status = json!({
                "schemaVersion":1,"sessionId":"session-a","callId":call_id,
                "tool":tool,"isError":false
            });
            status.as_object_mut().unwrap().extend(
                observation
                    .as_object()
                    .unwrap()
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone())),
            );
            fs::write(
                root.join("observations").join(format!("{key}.json")),
                serde_json::to_vec(&status).unwrap(),
            )
            .unwrap();
            let mut fallback = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"tool_call_update","toolCallId":call_id,"status":"completed","content":[]}}});
            enrich_message(&root, &mut fallback).unwrap();
            assert_eq!(fallback.pointer("/params/update/content"), Some(&json!([])));
            assert_eq!(
                fallback.pointer("/params/update/locations/0/path"),
                observation.get("path")
            );
        }

        let fallback_key = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!(["session-a", "call-fallback"])).unwrap())
        );
        fs::write(
            root.join("observations")
                .join(format!("{fallback_key}.json")),
            serde_json::to_vec(&json!({
                "schemaVersion":1,"sessionId":"session-a","callId":"call-fallback",
                "tool":"write","isError":false,"path":"/workspace/large.txt",
                "before":"","after":"x".repeat(MAX_OBSERVED_FILE_CONTENT_BYTES + 1)
            }))
            .unwrap(),
        )
        .unwrap();
        let mut fallback = json!({"method":"session/update","params":{"sessionId":"session-a","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-fallback","status":"completed","content":[]}}});
        enrich_message(&root, &mut fallback).unwrap();
        assert_eq!(fallback.pointer("/params/update/content"), Some(&json!([])));
        assert_eq!(
            fallback.pointer("/params/update/locations/0/path"),
            Some(&json!("/workspace/large.txt"))
        );
        for (tool, kind) in [
            ("bash", Some("execute")),
            ("read_image", Some("read")),
            ("glob", Some("file_search")),
            ("grep", Some("file_search")),
            ("web_search", Some("web_search")),
            ("web_fetch", Some("fetch")),
            ("skill", Some("tool")),
            ("unknown", None),
        ] {
            assert_eq!(tool_kind(tool), kind, "{tool}");
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn responses_tool_defaults_preserve_native_overrides_and_private_settings() {
        // The same native ID is usable as a native choice, never as a failed Web choice.
        for preparation in [
            json!({"rejectedProviders":["web"]}),
            json!({"webUnavailable":true,"webProviders":["known-web"]}),
        ] {
            for provider in ["native", "web", "other-plugin", "builtin"] {
                let id = json!([provider, "same-model"]).to_string();
                assert!(selected_route_available(
                    &preparation,
                    &id,
                    Some(DshModelSource::Native)
                ));
                assert!(selected_route_available(&preparation, &id, None));
                assert!(!selected_route_available(
                    &preparation,
                    &id,
                    Some(DshModelSource::Web)
                ));
            }
        }
        let available = json!({"webProviders":["web"]});
        assert!(selected_route_available(
            &available,
            r#"["web","same-model"]"#,
            Some(DshModelSource::Web)
        ));
        assert!(!selected_route_available(
            &available,
            r#"["web","same-model"]"#,
            Some(DshModelSource::Native)
        ));
        let root =
            std::env::temp_dir().join(format!("loom-dsh-responses-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("settings.yaml");
        let settings = json!({
            "llm-pi-ai":{"providers":{
                "gateway":{"api":"openai-responses","baseURL":"https://private.invalid/v1",
                    "headers":{"Authorization":"private-test-credential"},
                    "models":[{"id":"model","compat":{"supportsStrictMode":false}}]},
                "explicit-off":{"api":"openai-responses","compat":{"supportsStrictMode":false}},
                "explicit-on":{"api":"openai-responses","compat":{"supportsStrictMode":true}},
                "invalid-null":{"api":"openai-responses","compat":{"supportsStrictMode":null}},
                "completions":{"api":"openai-completions"},
                "anthropic":{"api":"anthropic-messages"},
                "native-default":{}
            }},
            "unrelated":{"credential":"another-private-test-value"}
        });
        let original = serde_yaml::to_string(&settings).unwrap();
        fs::write(&path, &original).unwrap();
        let mut command = Command::new("dsh");
        configure_host(
            &mut command,
            &root,
            &root,
            &json!({"sandbox_mode":"workspace-write","approval_policy":"ask"}),
            &[],
        )
        .unwrap();
        let patch = fs::read_to_string(root.join("loom.patch.json")).unwrap();
        assert!(!patch.contains("private-test"));
        assert!(!patch.contains("private.invalid"));
        assert!(!patch.contains("\"models\""));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        let rows: Value = serde_json::from_str(&patch).unwrap();
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .all(|row| row["id"] != "llm-pi-ai")
        );
        assert_eq!(rows[5]["insert"][0]["id"], "loom-model-configuration");
        let mut probe = Command::new("dsh");
        configure_probe(&mut probe, &root).unwrap();
        let probe_patch: Value =
            serde_json::from_slice(&fs::read(root.join("models.patch.json")).unwrap()).unwrap();
        assert_eq!(probe_patch[0], rows[5]);
        // Compatibility field precedence is owned by dsh-host.test.mjs, where
        // the in-process transformation now runs. The command never reads keys.
        fs::write(&path, "credential: [private-test-credential").unwrap();
        configure_probe(&mut probe, &root).unwrap();
        assert!(
            !fs::read_to_string(root.join("models.patch.json"))
                .unwrap()
                .contains("private-test")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn frozen_permissions_preserve_native_values_without_rewriting_native_home() {
        let root =
            std::env::temp_dir().join(format!("loom-dsh-permissions-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        for sandbox in ["read-only", "workspace-write", "danger-full-access"] {
            for approval in ["ask", "never"] {
                let mut command = Command::new("dsh");
                configure_host(
                    &mut command,
                    &root,
                    &root,
                    &json!({"sandbox_mode":sandbox,"approval_policy":approval}),
                    &[],
                )
                .unwrap();
                let patch: Value =
                    serde_json::from_slice(&fs::read(root.join("loom.patch.json")).unwrap())
                        .unwrap();
                assert_eq!(patch[0]["config"]["mode"], sandbox);
                assert_eq!(patch[1]["config"]["policy"], approval);
                assert_eq!(patch[2], json!({"id":"permission","disabled":true}));
                assert_eq!(
                    patch[3],
                    json!({"id":"acp","inject":["acpAppStartup","loomDshReady"]})
                );
                assert!(patch[4]["insert"][0]["config"].get("readOnly").is_none());
                assert!(
                    patch[4]["insert"][0]["config"]
                        .get("approvalPolicy")
                        .is_none()
                );
                assert!(
                    command
                        .as_std()
                        .get_envs()
                        .all(|(key, _)| key != "DSH_HOME")
                );
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    /// A frozen DSH Runtime whose launcher is `executable` under `fingerprint`.
    fn cospan_dsh_runtime(executable: &Path, fingerprint: &str) -> FrozenAgentRuntimeConfig {
        FrozenAgentRuntimeConfig {
            pi_purge: None,
            environment: None,
            custom_api: None,
            camp_fast: None,
            adapter_kind: AdapterKind::DeepseekHarness,
            installation_id: "cospan-dsh-installation".to_string(),
            installation_generation: 1,
            search_environment_generation: 1,
            executable_path: executable.to_string_lossy().into_owned(),
            auth_scope: "local_user".to_string(),
            reported_version: Some(MINIMUM_VERSION.to_string()),
            executable_fingerprint: fingerprint.to_string(),
            capabilities: Vec::new(),
            protocol_version: "acp-v1".to_string(),
            model: crate::agent_profile::ResolvedModelSelection {
                source: "runtime_default".to_string(),
                model_id: "default".to_string(),
                options: json!({}),
                dsh_source: None,
            },
            permissions: crate::agent_profile::AdapterPermissionConfig {
                adapter_kind: AdapterKind::DeepseekHarness,
                schema_version: 1,
                values: json!({"sandbox_mode":"workspace-write","approval_policy":"ask"}),
            },
            native_session_compatibility_key: None,
            binding_compatibility_digest: None,
            host_config_digest: None,
            config_digest: "sha256:cospan-frozen".to_string(),
        }
    }

    /// A cospan distribution and Node runtime beside an isolated workspace.
    fn cospan_distribution(root: &Path) -> loom_core::cospan_adapter::CospanRuntimeConfig {
        let dist = root.join("cospan");
        fs::create_dir_all(dist.join("bin")).unwrap();
        fs::create_dir_all(dist.join("src")).unwrap();
        fs::write(dist.join(COSPAN_DISTRIBUTION_ENTRY), "// cospan entry\n").unwrap();
        fs::write(dist.join(COSPAN_RELAY_SCRIPT), "// frozen relay\n").unwrap();
        let node = root.join("node");
        fs::write(&node, "fixture-node-runtime").unwrap();
        let tool_dirs = root.join("tools");
        fs::create_dir_all(&tool_dirs).unwrap();
        loom_core::cospan_adapter::CospanRuntimeConfig {
            transport: loom_core::cospan_adapter::CospanTransport::TransparentStdioRelay,
            node,
            entry: dist.join(COSPAN_DISTRIBUTION_ENTRY),
            tool_dirs: vec![tool_dirs],
            private_parent: root.join("private"),
        }
    }

    #[test]
    fn cospan_dsh_relay_rejects_unverified_path_launcher() {
        let root =
            std::env::temp_dir().join(format!("loom-cospan-dsh-launcher-{}", uuid::Uuid::new_v4()));
        let workspace = root.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let config = cospan_distribution(&root);
        // A plain `dsh` script on a PATH-like directory is not a bundle: its
        // directory carries no verified runtime manifest.
        let path_bin = root.join("path-bin");
        fs::create_dir_all(&path_bin).unwrap();
        let plain = path_bin.join(EMBEDDED_DSH_LAUNCHER);
        fs::write(&plain, "#!/bin/sh\nexit 0\n").unwrap();
        let plain_sha256 = format!("{:x}", Sha256::digest(fs::read(&plain).unwrap()));
        let runtime = cospan_dsh_runtime(&plain, &format!("sha256:{plain_sha256}"));
        let error = DshStdioRelay::admit(&config, &runtime, &workspace)
            .unwrap_err()
            .to_string();
        assert!(error.contains("verified embedded DSH bundle"), "{error}");
        // The same transport is refused for a Runtime it does not serve.
        let mut other = runtime.clone();
        other.adapter_kind = AdapterKind::CodexCli;
        let error = DshStdioRelay::admit(&config, &other, &workspace)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("cospan_dsh_native_stdio_unavailable"),
            "{error}"
        );
        // The platform gate is explicit: never a silent fallback to native DSH.
        if !cfg!(target_os = "linux") {
            let error = DshStdioRelay::prepare(&config, &runtime, &workspace)
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("cospan_dsh_native_stdio_unavailable"),
                "{error}"
            );
        }
        // Positive control: only the verified bundle closure is admitted, and
        // every frozen digest is read from the bundle rather than from a path.
        #[cfg(unix)]
        {
            let bundle_root = root.join("bundle");
            fs::create_dir_all(&bundle_root).unwrap();
            let launcher = crate::embedded_dsh::write_verified_test_bundle(&bundle_root);
            let launcher_sha256 = format!("{:x}", Sha256::digest(fs::read(&launcher).unwrap()));
            let verified = cospan_dsh_runtime(&launcher, &format!("sha256:{launcher_sha256}"));
            let relay = DshStdioRelay::admit(&config, &verified, &workspace).unwrap();
            assert_eq!(relay.bundle_root, bundle_root.canonicalize().unwrap());
            assert_eq!(relay.launcher_sha256, launcher_sha256);
            for (frozen, portable) in [
                (
                    &relay.manifest_sha256,
                    crate::embedded_dsh::EMBEDDED_DSH_MANIFEST_FILE,
                ),
                (&relay.entry_sha256, crate::embedded_dsh::EMBEDDED_DSH_ENTRY),
            ] {
                let bytes = fs::read(bundle_root.join(portable)).unwrap();
                assert_eq!(
                    *frozen,
                    format!("{:x}", Sha256::digest(&bytes)),
                    "{portable}"
                );
            }
            let node = fs::read(bundle_root.join("node").join("node")).unwrap();
            assert_eq!(relay.node_sha256, format!("{:x}", Sha256::digest(&node)));
            // A launcher whose bytes disagree with the frozen fingerprint is refused.
            let stale = cospan_dsh_runtime(&launcher, &format!("sha256:{}", "0".repeat(64)));
            let error = DshStdioRelay::admit(&config, &stale, &workspace)
                .unwrap_err()
                .to_string();
            assert!(error.contains("dsh_launcher_identity_mismatch"), "{error}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cospan_dsh_relay_validates_environment_and_compatibility_digest() {
        use crate::managed_process::{
            ManagedProcessPurpose, ManagedStdinPolicy, ManagedWindowsArgvDialect,
        };
        let relay = DshStdioRelay {
            node: "/trusted/node".into(),
            script: "/trusted/cospan/src/dsh-native-stdio.mjs".into(),
            bundle_root: "/trusted/bundle".into(),
            manifest_sha256: "a".repeat(64),
            launcher_sha256: "b".repeat(64),
            node_sha256: "c".repeat(64),
            entry_sha256: "d".repeat(64),
        };
        let native = "frozen-acp-host-digest";
        let compatibility = relay.compatibility(native).unwrap();
        assert_ne!(compatibility, native);
        assert_eq!(compatibility, relay.compatibility(native).unwrap());
        // Every frozen identity fences warm-Host reuse; a changed bundle is a
        // different transport and must never inherit the previous Host.
        for change in 0..4 {
            let mut different = relay.clone();
            match change {
                0 => different.manifest_sha256 = "e".repeat(64),
                1 => different.launcher_sha256 = "e".repeat(64),
                2 => different.node_sha256 = "e".repeat(64),
                _ => different.entry_sha256 = "e".repeat(64),
            }
            assert_ne!(
                compatibility,
                different.compatibility(native).unwrap(),
                "{change}"
            );
        }
        let patch_sha256 = "f".repeat(64);
        // `temp_dir` is absolute on every host, so the frozen argv contract is
        // checked with a real private patch path rather than a POSIX literal.
        let patch_path = std::env::temp_dir().join(HOST_PATCH_FILE);
        let expected_patch = patch_path.to_string_lossy().into_owned();
        let mut command = Command::new(std::env::current_exe().unwrap());
        relay
            .configure_command(&mut command, &patch_path, &patch_sha256)
            .unwrap();
        let arguments = command
            .as_std()
            .get_args()
            .map(|value| value.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            arguments,
            [
                "/trusted/cospan/src/dsh-native-stdio.mjs".to_string(),
                "dsh".to_string(),
                "/trusted/bundle".to_string(),
                "a".repeat(64),
                "b".repeat(64),
                "c".repeat(64),
                "d".repeat(64),
                expected_patch.clone(),
                patch_sha256.clone(),
            ]
        );
        // The relay never accepts a patch identity it cannot freeze exactly.
        let executable = std::env::current_exe().unwrap();
        assert!(
            relay
                .configure_command(
                    &mut Command::new(&executable),
                    Path::new("loom.patch.json"),
                    &patch_sha256
                )
                .is_err()
        );
        assert!(
            relay
                .configure_command(
                    &mut Command::new(&executable),
                    &patch_path,
                    &patch_sha256.to_ascii_uppercase()
                )
                .is_err()
        );
        let captured = |command: &Command| {
            ManagedProcessLaunchSpec::capture(
                command,
                ManagedProcessPurpose::RuntimeHost,
                ManagedStdinPolicy::Piped,
                ManagedWindowsArgvDialect::MicrosoftCrt,
                "runtime-host:deepseek-harness",
            )
            .unwrap()
        };
        // Clear ambient overrides so the passing case is the relay's own rule.
        let scrub = |command: &mut Command| {
            for (name, _) in std::env::vars_os() {
                let upper = name.to_string_lossy().to_ascii_uppercase();
                if ["NODE_", "LD_", "DYLD_", "OPENSSL_", "UV_", "MALLOC_"]
                    .iter()
                    .any(|prefix| upper.starts_with(prefix))
                    || matches!(
                        upper.as_str(),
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
                    )
                {
                    command.env_remove(&name);
                }
            }
        };
        let mut clean = Command::new(&executable);
        scrub(&mut clean);
        DshStdioRelay::validate_environment(&captured(&clean)).unwrap();
        // Node startup and native loader overrides are refused on the exact env
        // the Core is about to hand the relay.
        for (name, value) in [
            ("NODE_OPTIONS", "--require=/tmp/blocked.mjs"),
            ("NODE_PATH", "/tmp/blocked"),
            ("LD_PRELOAD", "/tmp/blocked.so"),
            ("GCONV_PATH", "/tmp/blocked"),
        ] {
            let mut blocked = Command::new(&executable);
            scrub(&mut blocked);
            blocked.env(name, value);
            let error = DshStdioRelay::validate_environment(&captured(&blocked))
                .unwrap_err()
                .to_string();
            assert!(error.contains("loader"), "{name}: {error}");
        }
    }

    /// One frozen local Hook launch exactly as Core hands it to this Host.
    fn local_hook_launch(root: &Path) -> crate::local_hook::LocalHookLaunch {
        crate::local_hook::LocalHookLaunch {
            schema_version: 1,
            agent_run_id: "run-hook".to_string(),
            execution_epoch: 1,
            snapshot_digest: "a".repeat(64),
            hook_id: "reviewed-hook".to_string(),
            workspace_root: root.canonicalize().unwrap().to_string_lossy().into_owned(),
            sandbox_mode: "workspace-write".to_string(),
            model: "reviewed-model".to_string(),
            settings: json!({"hooks":{"PostToolUse":[{"matcher":"^read$","hooks":[
                {"type":"command","command":"reviewed command","timeout":1}]}]}}),
        }
    }

    /// The `loom-bootstrap` configuration this Host's private patch carries.
    fn host_bootstrap_config(patch: &Value) -> Value {
        let bootstrap = patch
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|row| row.get("insert").and_then(Value::as_array))
            .flat_map(|rows| rows.iter())
            .find(|row| row["id"] == "loom-bootstrap")
            .expect("loom-bootstrap insert");
        bootstrap["config"].clone()
    }

    /// One native `hook/invoked` or `hook/result` receipt as the adapter writes it.
    fn local_hook_observation(
        seq: i64,
        kind: &str,
        session: &str,
    ) -> crate::local_hook::HookObservation {
        crate::local_hook::HookObservation {
            schema_version: 1,
            agent_run_id: "run-hook".to_string(),
            execution_epoch: 1,
            snapshot_digest: "a".repeat(64),
            hook_id: "reviewed-hook".to_string(),
            session_id: session.to_string(),
            seq,
            turn: 1,
            handler_id: format!("loom:{}:{seq}", "a".repeat(16)),
            point: "PostToolUse".to_string(),
            kind: kind.to_string(),
            exit_code: Some(0),
            decision: Some("pass".to_string()),
            duration_ms: Some(1.5),
            stderr_digest: Some(format!("sha256:{}", "b".repeat(64))),
            sandbox_enforcement: Some("partial".to_string()),
            sandbox_denied: Some(false),
            aborted: Some(false),
            timed_out: Some(false),
        }
    }

    #[test]
    fn private_hook_executor_closure_is_independent_of_the_native_runtime_contract() {
        // The main Runtime contract and the legacy command envelope are frozen
        // separately: a 0.1.5 executor closure is never read as a 0.2 Host.
        assert_eq!(MINIMUM_VERSION, "0.2.0-rc.2");
        assert_ne!(LOCAL_HOOK_DSH_VERSION, MINIMUM_VERSION);
        assert!(!supported_version(Some(LOCAL_HOOK_DSH_VERSION)));
        assert!(supported_version(Some(MINIMUM_VERSION)));
    }

    #[test]
    fn local_hook_switch_configures_the_native_acp_path_with_the_admitted_executor() {
        // The adapter runs inside the native ACP Host (`localHook`) and is the
        // default whenever a Hook is selected; the pinned private envelope is
        // the second half of the same switch. Both are committed together and
        // every legacy admission check stays in force.
        let root =
            std::env::temp_dir().join(format!("loom-dsh-hook-switch-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        configure_host(
            &mut Command::new("dsh"),
            &root,
            &root,
            &json!({"sandbox_mode":"workspace-write","approval_policy":"ask"}),
            &[],
        )
        .unwrap();
        let launch = local_hook_launch(&root);
        let bytes = fs::read(root.join(HOST_PATCH_FILE)).unwrap();
        let patch: Value = serde_json::from_slice(&bytes).unwrap();
        // A Run that selected no Hook carries neither half.
        assert!(host_bootstrap_config(&patch).get("localHook").is_none());
        assert!(
            host_bootstrap_config(&patch)
                .get("localHookExecutor")
                .is_none()
        );
        // A malformed frozen launch never reaches the patch.
        let before = bytes;
        for (schema_version, execution_epoch) in [(2, 1), (1, -1)] {
            let mut invalid = local_hook_launch(&root);
            invalid.schema_version = schema_version;
            invalid.execution_epoch = execution_epoch;
            let error = configure_local_hooks(&root, &invalid)
                .unwrap_err()
                .to_string();
            assert!(error.contains("local_hook_launch_invalid"), "{error}");
            assert_eq!(fs::read(root.join(HOST_PATCH_FILE)).unwrap(), before);
        }
        match configure_local_hooks(&root, &launch) {
            Ok(()) => {
                let bytes = fs::read(root.join(HOST_PATCH_FILE)).unwrap();
                let patch: Value = serde_json::from_slice(&bytes).unwrap();
                let config = host_bootstrap_config(&patch);
                assert_eq!(
                    config["localHook"]["snapshotDigest"],
                    launch.snapshot_digest
                );
                assert_eq!(config["localHook"]["agentRunId"], launch.agent_run_id);
                assert_eq!(config["localHook"]["sandboxMode"], launch.sandbox_mode);
                // The native adapter is staged beside the patch that loads it.
                let adapter = fs::read(root.join("local-hooks.mjs")).unwrap();
                assert_eq!(adapter.as_slice(), LOCAL_HOOK_PLUGIN.as_bytes());
                let executor = &config["localHookExecutor"];
                assert_eq!(executor["schemaVersion"], 1);
                for key in ["node", "root", "launchPath"] {
                    assert!(
                        Path::new(executor[key].as_str().unwrap()).is_absolute(),
                        "{key}"
                    );
                }
                for key in ["manifestDigest", "launchDigest"] {
                    let digest = executor[key].as_str().unwrap();
                    assert_eq!(digest.len(), 64, "{key}");
                    assert!(
                        digest
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()),
                        "{key}"
                    );
                }
                // Both handed-over markers are exactly the admitted contract.
                let marker = root.join("local-hook-executor.json");
                let written: Value = serde_json::from_slice(&fs::read(&marker).unwrap()).unwrap();
                assert_eq!(written, *executor);
                let marker = root.join("local-hook-launch.json");
                let written: Value = serde_json::from_slice(&fs::read(&marker).unwrap()).unwrap();
                assert_eq!(written, serde_json::to_value(&launch).unwrap());
            }
            Err(error) => {
                // An unadmitted private envelope fails the Host; it is never
                // dropped in favour of an unverified chain, and no half-written
                // switch reaches the patch.
                assert_eq!(fs::read(root.join(HOST_PATCH_FILE)).unwrap(), before);
                assert_eq!(host_bootstrap_config(&patch).get("localHook"), None);
                if cfg!(not(windows)) {
                    assert!(
                        error
                            .to_string()
                            .contains("local_hook_executor_platform_unsupported"),
                        "{error}"
                    );
                }
            }
        }
        // Only the Host's own bootstrap insert can receive the switch.
        fs::write(root.join(HOST_PATCH_FILE), b"[]").unwrap();
        let error = configure_local_hooks(&root, &launch)
            .unwrap_err()
            .to_string();
        assert!(error.contains("local_hook_bootstrap_missing"), "{error}");
        // A second switch for the same Host is an error, not last-wins.
        let duplicate = json!([{"insert":[{"id":"loom-bootstrap","name":"bootstrap.mjs",
            "config":{"localHook":{}}}]}]);
        fs::write(
            root.join(HOST_PATCH_FILE),
            serde_json::to_vec(&duplicate).unwrap(),
        )
        .unwrap();
        let error = configure_local_hooks(&root, &launch)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("local_hook_duplicate_configuration"),
            "{error}"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn local_hook_preparation_admits_only_the_pinned_chain_and_its_exact_facts() {
        let root =
            std::env::temp_dir().join(format!("loom-dsh-hook-ready-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("observations")).unwrap();
        // A Run that selected no Hook owns no marker and never waits.
        assert!(await_local_hook_preparation(&root).await.is_ok());
        let launch = local_hook_launch(&root);
        let executor = json!({"schemaVersion":1,"node":"/trusted/node",
            "root":"/trusted/hook-executor","manifestDigest":"b".repeat(64),
            "launchPath":"/trusted/local-hook-launch.json","launchDigest":"c".repeat(64)});
        fs::write(
            root.join("local-hook-launch.json"),
            serde_json::to_vec(&launch).unwrap(),
        )
        .unwrap();
        fs::write(
            root.join("local-hook-executor.json"),
            serde_json::to_vec(&executor).unwrap(),
        )
        .unwrap();
        // The native ACP app may accept stdio before this adapter is ready, and
        // the Host is never handed over without the receipt.
        let pending = tokio::time::timeout(
            std::time::Duration::from_millis(150),
            await_local_hook_preparation(&root),
        );
        assert!(pending.await.is_err(), "readiness is a startup gate");
        let ready = json!({"schemaVersion":1,"status":"ready",
            "agentRunId":launch.agent_run_id.clone(),
            "executionEpoch":launch.execution_epoch,
            "snapshotDigest":launch.snapshot_digest.clone(),
            "sandboxMode":launch.sandbox_mode.clone(),
            "chain":LOCAL_HOOK_CHAIN,
            "manifestDigest":executor["manifestDigest"].clone()});
        let ready_path = root.join("observations/local-hook-ready.json");
        let write =
            |ready: &Value| fs::write(&ready_path, serde_json::to_vec(ready).unwrap()).unwrap();
        // Every field is a fence: another Run, epoch, frozen snapshot, policy,
        // chain or executor bundle is a refusal, never a ready Host.
        for (field, value) in [
            ("schemaVersion", json!(2)),
            ("status", json!("pending")),
            ("agentRunId", json!("another-run")),
            ("executionEpoch", json!(2)),
            ("snapshotDigest", json!("d".repeat(64))),
            ("sandboxMode", json!("read-only")),
            ("chain", json!("native-acp")),
            ("manifestDigest", json!("e".repeat(64))),
        ] {
            let mut changed = ready.clone();
            changed[field] = value;
            write(&changed);
            let error = await_local_hook_preparation(&root)
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("local_hook_preparation_mismatch"),
                "{field}: {error}"
            );
        }
        write(&ready);
        await_local_hook_preparation(&root).await.unwrap();
        // An unreadable receipt is a refusal, not a ready Host.
        fs::write(root.join("observations/local-hook-ready.json"), b"not-json").unwrap();
        assert!(await_local_hook_preparation(&root).await.is_err());
        fs::remove_file(root.join("observations/local-hook-ready.json")).unwrap();
        fs::create_dir(root.join("observations/local-hook-ready.json")).unwrap();
        let error = await_local_hook_preparation(&root)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("local_hook_preparation_unreadable"),
            "{error}"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_hook_receipts_are_fenced_bounded_sorted_and_consumed_once() {
        // The native ACP adapter writes one `<sha256(session)>.hook-<seq>.json`
        // receipt per native hook/invoked and hook/result event. Core consumes
        // each receipt once, orders it by the native sequence, and never reads
        // another Session's receipts or the sibling tool-observation channel.
        let root =
            std::env::temp_dir().join(format!("loom-dsh-hook-receipts-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("observations")).unwrap();
        let prefix = format!("{:x}.hook-", Sha256::digest(b"session-a"));
        let receipt = |seq: i64| {
            root.join("observations")
                .join(format!("{prefix}{seq}.json"))
        };
        let write = |seq: i64, kind: &str, session: &str| {
            fs::write(
                receipt(seq),
                serde_json::to_vec(&local_hook_observation(seq, kind, session)).unwrap(),
            )
            .unwrap()
        };
        // `tools/result` observations share the directory and stay untouched.
        let tool_name = format!(
            "{:x}.json",
            Sha256::digest(serde_json::to_vec(&json!(["session-a", "call-a"])).unwrap())
        );
        let tool = root.join("observations").join(tool_name);
        fs::write(&tool, b"{\"schemaVersion\":1}").unwrap();
        write(2, "result", "session-a");
        write(1, "invoked", "session-a");
        let message = || {
            json!({"method":"session/update","params":{"sessionId":"session-a",
                "update":{"sessionUpdate":"agent_message_chunk",
                    "content":{"type":"text","text":"native"}}}})
        };
        let mut enriched = message();
        enrich_message(&root, &mut enriched).unwrap();
        let rows = enriched
            .pointer("/params/update/_meta/dshHooks")
            .unwrap()
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(
            rows.iter()
                .map(|row| row["seq"].as_i64())
                .collect::<Vec<_>>(),
            [Some(1), Some(2)]
        );
        assert_eq!(rows[0]["kind"], "invoked");
        assert_eq!(rows[1]["kind"], "result");
        for row in &rows {
            assert_eq!(row["agentRunId"], "run-hook");
            assert_eq!(row["executionEpoch"], 1);
            assert_eq!(row["snapshotDigest"], "a".repeat(64));
            assert_eq!(row["hookId"], "reviewed-hook");
            assert_eq!(row["point"], "PostToolUse");
            assert_eq!(row["sessionId"], "session-a");
        }
        // The reviewed command and its stderr text never travel in a receipt.
        assert!(
            !serde_json::to_string(&enriched)
                .unwrap()
                .contains("reviewed command")
        );
        assert!(!receipt(1).exists());
        assert!(!receipt(2).exists());
        assert!(tool.exists(), "tool observations are a separate channel");
        // Each receipt is consumed exactly once.
        let mut again = message();
        enrich_message(&root, &mut again).unwrap();
        assert!(again.pointer("/params/update/_meta/dshHooks").is_none());
        // A child Session never consumes the root Session's receipts.
        write(3, "invoked", "session-a");
        let mut child = json!({"method":"session/update","params":{"sessionId":"child",
            "update":{"sessionUpdate":"agent_message_chunk"}}});
        enrich_message(&root, &mut child).unwrap();
        assert!(child.pointer("/params/update/_meta/dshHooks").is_none());
        assert!(receipt(3).exists());
        // A receipt bound to another Session is a refusal and stays unread.
        write(4, "result", "session-b");
        let error = enrich_message(&root, &mut message())
            .unwrap_err()
            .to_string();
        assert!(error.contains("local_hook_observation_mismatch"), "{error}");
        assert!(receipt(4).exists());
        fs::remove_file(receipt(3)).unwrap();
        fs::remove_file(receipt(4)).unwrap();
        // Oversized receipts are refused before their fields are trusted.
        let mut oversized = local_hook_observation(5, "result", "session-a");
        oversized.handler_id = "h".repeat(20_000);
        fs::write(receipt(5), serde_json::to_vec(&oversized).unwrap()).unwrap();
        let error = enrich_message(&root, &mut message())
            .unwrap_err()
            .to_string();
        assert!(error.contains("local_hook_observation_budget"), "{error}");
        assert!(receipt(5).exists());
        fs::remove_file(receipt(5)).unwrap();
        // The row budget mirrors the 256-event native receipt budget: exactly
        // 256 receipts are admitted, and one more valid receipt is refused.
        for seq in 1_000..1_256 {
            write(seq, "invoked", "session-a");
        }
        let mut full = message();
        enrich_message(&root, &mut full).unwrap();
        let rows = full
            .pointer("/params/update/_meta/dshHooks")
            .and_then(Value::as_array)
            .unwrap();
        assert_eq!(rows.len(), 256);
        assert!((1_000..1_256).all(|seq| !receipt(seq).exists()));
        for seq in 1_000..1_257 {
            write(seq, "invoked", "session-a");
        }
        let error = enrich_message(&root, &mut message())
            .unwrap_err()
            .to_string();
        assert!(error.contains("local_hook_observation_budget"), "{error}");
        fs::remove_dir_all(root).unwrap();
    }
}
