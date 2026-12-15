//! Explicit local command Hooks. Only Core authority and immutable Run snapshots grant execution.
//! This does not register native Skills or change a user's global Runtime configuration.
use crate::{
    agent_profile::{AdapterKind, FrozenAgentRuntimeConfig},
    command::canonical_json_digest,
    member_capability::{FrozenHookReview, ProjectedCapability},
    runtime::AgentRunWorkspace,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const SCHEMA_SQL: &str = r#"
CREATE TABLE agent_run_local_hook (
    agent_run_id TEXT PRIMARY KEY REFERENCES agent_run(id) ON DELETE CASCADE,
    snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
    snapshot_digest TEXT NOT NULL CHECK(length(snapshot_digest)=64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*'),
    created_at TEXT NOT NULL
);
CREATE TABLE agent_run_local_hook_event (
    agent_run_id TEXT NOT NULL REFERENCES agent_run_local_hook(agent_run_id) ON DELETE CASCADE,
    execution_epoch INTEGER NOT NULL CHECK(execution_epoch>=0),
    native_session_id TEXT NOT NULL,
    native_turn INTEGER NOT NULL CHECK(native_turn>=0),
    sequence INTEGER NOT NULL CHECK(sequence>=0),
    hook_id TEXT NOT NULL,
    handler_id TEXT NOT NULL,
    event_kind TEXT NOT NULL CHECK(event_kind IN ('invoked','result')),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object'),
    created_at TEXT NOT NULL,
    PRIMARY KEY(agent_run_id,execution_epoch,native_session_id,sequence)
);
"#;

pub(crate) fn schema_matches(connection: &Connection) -> rusqlite::Result<bool> {
    let compact = |sql: &str| {
        sql.chars()
            .filter(|c| !c.is_whitespace() && *c != ';')
            .collect::<String>()
    };
    for expected in SCHEMA_SQL
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let name = expected
            .split_whitespace()
            .nth(2)
            .expect("static table name");
        let actual: Option<String> = connection
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?1",
                [name],
                |r| r.get(0),
            )
            .optional()?;
        if !actual.is_some_and(|sql| compact(&sql) == compact(expected)) {
            return Ok(false);
        }
    }
    Ok(true)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum LocalWorkspaceAuthority {
    Camp {
        #[serde(rename = "campId")]
        camp_id: String,
    },
    Mission {
        #[serde(rename = "missionId")]
        mission_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "workspaceGeneration")]
        workspace_generation: i64,
        #[serde(rename = "workspaceTokenDigest")]
        workspace_token_digest: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LocalHookScope {
    pub scope_kind: LocalScopeKind,
    pub member_id: String,
    pub camp_id: String,
    pub execution_host_id: String,
    pub workspace_root: String,
    pub workspace_authority: LocalWorkspaceAuthority,
    pub adapter_kind: AdapterKind,
    pub permissions_digest: String,
    pub permissions: crate::agent_profile::AdapterPermissionConfig,
}
// AdapterPermissionConfig contains only an enum, integer and serde_json::Value,
// whose equality is reflexive; its upstream public derive currently omits Eq.
impl Eq for LocalHookScope {}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LocalScopeKind {
    Local,
}

fn canonical_root(value: &str) -> Result<String> {
    let path = std::path::Path::new(value);
    ensure!(
        path.is_absolute() && path.is_dir(),
        "local_hook_workspace_unavailable"
    );
    let canonical = crate::runtime_discovery::runtime_visible_path(path.canonicalize()?);
    Ok(canonical.to_string_lossy().into_owned())
}
fn permission_digest(value: &Value) -> Result<String> {
    Ok(format!("sha256:{}", canonical_json_digest(value)?))
}

/// The caller supplies only a real Camp identity. Paths, Host identity, workspace
/// generation and permission bytes come from existing Core authority.
pub(crate) fn current_scope(
    connection: &Connection,
    member_id: &str,
    camp_id: &str,
) -> Result<LocalHookScope> {
    ensure!(
        !camp_id.trim().is_empty() && camp_id.len() <= 128,
        "local_hook_camp_required"
    );
    ensure!(
        crate::remote_execution::load_member_target(connection, member_id)?
            .selection
            .is_none(),
        "local_hook_remote_target_selected"
    );
    let (project_path, host_id): (String, String) = connection
        .query_row(
            "SELECT c.project_path,h.id FROM camp c
         JOIN camp_member m ON m.camp_id=c.id AND m.agent_id=?2
         JOIN mission_execution_host h ON h.singleton=1
         WHERE c.id=?1 AND m.status='active' AND m.leave_requested_at IS NULL",
            params![camp_id, member_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("local_hook_camp_membership_required")?;
    let (adapter, permissions): (Option<String>, Option<String>) = connection.query_row(
        "SELECT selected_runtime_adapter_kind,default_permission_config_json
         FROM agent_profile WHERE id=?1 AND removed_at IS NULL",
        [member_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    // Two local Runtimes execute reviewed Hooks: DSH through the Codex command
    // dialect, Pi through its frozen rule file. Every other Runtime stays
    // unsupported, so no option appears where nothing could enforce it.
    let adapter_kind = match adapter.as_deref() {
        Some("deepseek-harness") => AdapterKind::DeepseekHarness,
        Some("pi") => AdapterKind::Pi,
        _ => bail!("local_hook_runtime_unsupported"),
    };
    let permissions: Value =
        serde_json::from_str(&permissions.context("local_hook_permissions_required")?)?;
    ensure!(
        permissions["adapterKind"].as_str() == adapter.as_deref()
            && permissions["schemaVersion"] == 1,
        "local_hook_permissions_invalid"
    );
    if adapter_kind == AdapterKind::Pi {
        // The managed Pi Host only loads the guard that reads the frozen rules
        // under a guarded workspace policy; the legacy native policy is never
        // upgraded into one to keep a reviewed deny.
        ensure!(
            crate::pi::mode_from_permissions(&permissions["values"])?.guarded(),
            "local_hook_sandbox_required"
        );
    } else {
        ensure!(
            matches!(
                permissions["values"]["sandbox_mode"].as_str(),
                Some("read-only" | "workspace-write")
            ),
            "local_hook_sandbox_required"
        );
        ensure!(
            matches!(
                permissions["values"]["approval_policy"].as_str(),
                Some("ask" | "never")
            ),
            "local_hook_permissions_invalid"
        );
    }
    let mission: Option<String> = connection
        .query_row("SELECT id FROM mission WHERE camp_id=?1", [camp_id], |r| {
            r.get(0)
        })
        .optional()?;
    let (root, workspace_authority) =
        if let Some(mission_id) = mission {
            let (id,root,generation,token): (String,String,i64,String) = connection.query_row(
            "SELECT id,working_directory,generation,preparation_token FROM mission_workspace
             WHERE mission_id=?1 AND camp_id=?2 AND execution_host_id=?3 AND state='ready'
             ORDER BY created_at,id LIMIT 1",
            params![mission_id,camp_id,host_id], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
        ).optional()?.context("local_hook_workspace_not_ready")?;
            (
                root,
                LocalWorkspaceAuthority::Mission {
                    mission_id,
                    workspace_id: id,
                    workspace_generation: generation,
                    workspace_token_digest: loom_protocol::command_hooks::digest(token.as_bytes()),
                },
            )
        } else {
            (
                project_path,
                LocalWorkspaceAuthority::Camp {
                    camp_id: camp_id.to_owned(),
                },
            )
        };
    Ok(LocalHookScope {
        scope_kind: LocalScopeKind::Local,
        member_id: member_id.to_owned(),
        camp_id: camp_id.to_owned(),
        execution_host_id: host_id,
        workspace_root: canonical_root(&root)?,
        workspace_authority,
        adapter_kind,
        permissions_digest: permission_digest(&permissions)?,
        permissions: serde_json::from_value(permissions)?,
    })
}

/// The first local contract is one synchronous PostToolUse command. Unknown or
/// silently-skipped native fields are errors, never a successful empty Hook.
pub(crate) fn settings(hooks: &[ProjectedCapability]) -> Result<Value> {
    ensure!(hooks.len() == 1, "local_hook_exactly_one_required");
    let value: Value = serde_json::from_str(&hooks[0].body).context("local_hook_settings_json")?;
    let commands =
        loom_protocol::command_hooks::parse(&value, true).map_err(|code| anyhow::anyhow!(code))?;
    ensure!(
        commands.len() == 1 && commands[0].event == "PostToolUse",
        "local_hook_event_unsupported"
    );
    let hook = &commands[0];
    let seconds = hook
        .timeout
        .as_ref()
        .and_then(|n| n.as_f64())
        .context("local_hook_timeout_required")?;
    ensure!(
        seconds > 0.0 && seconds <= 5.0,
        "local_hook_timeout_exceeded"
    );
    // Native matchers are regexes. Keep the first contract exact and bounded:
    // one native tool name; no wildcard, backtracking or unreviewed expansion.
    let matcher = hook
        .matcher
        .as_deref()
        .context("local_hook_matcher_required")?;
    ensure!(
        !matcher.is_empty()
            && matcher.len() <= 128
            && matcher
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')),
        "local_hook_matcher_invalid"
    );
    let command = hook.effective_command(cfg!(windows));
    // The public body stays the reviewed Codex dialect; native config selects
    // only the platform's reviewed command and makes exact matching explicit.
    Ok(
        json!({"hooks":{"PostToolUse":[{"matcher":format!("^{matcher}$"),
        "hooks":[{"type":"command","command":command,"timeout":seconds}]}]}}),
    )
}

/// The four Pi callbacks the frozen rules may name. `PreToolUse` is the only
/// denying one; the other three exist to record an occurrence, never to decide.
pub(crate) const PI_HOOK_EVENTS: [&str; 4] = ["PreToolUse", "PostToolUse", "SessionStart", "Stop"];
const PI_ACTION_DENY_TOOL: &str = "deny_tool";
const PI_ACTION_AUDIT_LOG: &str = "audit_log";
/// The only tool names a PostToolUse receipt may carry. Anything else is
/// redacted to `other` by the host, so an unredacted native name is invalid here.
const PI_REDACTED_TOOL_NAMES: [&str; 8] = [
    "read", "write", "edit", "bash", "grep", "find", "ls", "other",
];

/// One reviewed Pi rule. `deny_tool` names the exact native tool to refuse and
/// may bound it to one normalized workspace-relative prefix; the audit actions
/// carry no target at all.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PiRule {
    pub event: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_prefix: Option<String>,
}

fn valid_pi_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// A prefix is already normalized for direct comparison: workspace-relative, no
/// root, drive, backslash, empty/`.`/`..` segment and no trailing separator.
fn normalized_path_prefix(prefix: &str) -> bool {
    !prefix.is_empty()
        // The Pi bridge trims before matching. Never let that change a reviewed path.
        && prefix.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') == prefix
        && prefix.len() <= 256
        && !prefix.bytes().any(|b| matches!(b, b'\\' | b':' | 0))
        && !prefix.chars().any(char::is_control)
        && prefix
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

/// Pi's reviewed body is one object `{"rules":[...]}` holding one to four rules
/// with distinct events. Unknown keys, a second body shape, a duplicated event
/// or an action on the wrong callback are errors, never a silently empty rule
/// set that would claim a Hook exists while enforcing nothing.
pub(crate) fn pi_rules(hooks: &[ProjectedCapability]) -> Result<Vec<PiRule>> {
    ensure!(hooks.len() == 1, "local_hook_exactly_one_required");
    let value: Value = serde_json::from_str(&hooks[0].body).context("local_hook_settings_json")?;
    let object = value.as_object().context("local_hook_settings_object")?;
    ensure!(
        object.len() == 1 && object.contains_key("rules"),
        "local_hook_settings_keys"
    );
    let entries = object["rules"]
        .as_array()
        .context("local_hook_rules_required")?;
    ensure!(
        (1..=PI_HOOK_EVENTS.len()).contains(&entries.len()),
        "local_hook_rules_count"
    );
    let mut rules: Vec<PiRule> = Vec::with_capacity(entries.len());
    for entry in entries {
        let rule: PiRule =
            serde_json::from_value(entry.clone()).context("local_hook_rule_invalid")?;
        ensure!(
            PI_HOOK_EVENTS.contains(&rule.event.as_str()),
            "local_hook_event_unsupported"
        );
        ensure!(
            !rules.iter().any(|prior| prior.event == rule.event),
            "local_hook_event_duplicate"
        );
        match (rule.event.as_str(), rule.action.as_str()) {
            ("PreToolUse", PI_ACTION_DENY_TOOL) => {
                let tool = rule
                    .tool_name
                    .as_deref()
                    .context("local_hook_matcher_required")?;
                ensure!(valid_pi_tool_name(tool), "local_hook_matcher_invalid");
                if let Some(prefix) = rule.path_prefix.as_deref() {
                    ensure!(
                        normalized_path_prefix(prefix),
                        "local_hook_path_prefix_invalid"
                    );
                }
            }
            ("PreToolUse", _) => bail!("local_hook_action_invalid"),
            (_, PI_ACTION_AUDIT_LOG) => ensure!(
                rule.tool_name.is_none() && rule.path_prefix.is_none(),
                "local_hook_rule_invalid"
            ),
            (_, _) => bail!("local_hook_action_invalid"),
        }
        rules.push(rule);
    }
    Ok(rules)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FrozenLocalHooks {
    pub version: u32,
    pub agent_run_id: String,
    pub scope: LocalHookScope,
    pub hooks: Vec<ProjectedCapability>,
    pub reviews: Vec<FrozenHookReview>,
}
impl FrozenLocalHooks {
    pub(crate) fn digest(&self) -> Result<String> {
        canonical_json_digest(&serde_json::to_value(self)?)
    }
    pub(crate) fn validate(&self) -> Result<()> {
        ensure!(
            self.version == 1 && !self.agent_run_id.is_empty(),
            "local_hook_snapshot_invalid"
        );
        crate::member_capability::validate_frozen_hook_reviews(&self.reviews, &self.hooks)?;
        crate::member_capability::validate_frozen_local_hook_scope(&self.reviews, &self.scope)?;
        match self.scope.adapter_kind {
            AdapterKind::Pi => {
                pi_rules(&self.hooks)?;
            }
            AdapterKind::DeepseekHarness => {
                settings(&self.hooks)?;
            }
            _ => bail!("local_hook_runtime_unsupported"),
        }
        Ok(())
    }
}

pub(crate) fn capture(
    connection: &Connection,
    run_id: &str,
    camp_id: &str,
    member_id: &str,
    workspace: &AgentRunWorkspace,
    runtime: &FrozenAgentRuntimeConfig,
) -> Result<Option<FrozenLocalHooks>> {
    ensure!(
        !connection.is_autocommit(),
        "local_hook_transaction_required"
    );
    let mut stmt = connection.prepare(
        "SELECT i.body FROM member_capability_choice c
         JOIN member_capability_item i ON i.item_id=c.item_key AND i.kind='hook'
         WHERE c.agent_id=?1 AND c.kind='hook' AND c.selected=1",
    )?;
    let bodies = stmt
        .query_map([member_id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    if bodies.is_empty() {
        return Ok(None);
    }
    // A saved Hook choice survives switching a member between DSH and Pi, so a
    // retained hook for the other dialect must not hijack or fail ordinary Runs.
    let foreign_dialect = match runtime.adapter_kind {
        AdapterKind::Pi => bodies.iter().all(|body| {
            serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|value| {
                    value
                        .as_object()
                        .map(|obj| obj.contains_key("hooks") && !obj.contains_key("rules"))
                })
                .unwrap_or(false)
        }),
        AdapterKind::DeepseekHarness => bodies.iter().all(|body| {
            serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|value| {
                    value
                        .as_object()
                        .map(|obj| obj.contains_key("rules") && !obj.contains_key("hooks"))
                })
                .unwrap_or(false)
        }),
        _ => false,
    };
    if foreign_dialect {
        return Ok(None);
    }
    let scope = current_scope(connection, member_id, camp_id)?;
    ensure!(
        runtime.adapter_kind == scope.adapter_kind
            && canonical_root(&workspace.execution_root)? == scope.workspace_root
            && permission_digest(&serde_json::to_value(&runtime.permissions)?)?
                == scope.permissions_digest,
        "local_hook_scope_changed"
    );
    let (hooks, reviews) =
        crate::member_capability::freeze_local_hooks(connection, member_id, &scope)?;
    let frozen = FrozenLocalHooks {
        version: 1,
        agent_run_id: run_id.to_owned(),
        scope,
        hooks,
        reviews,
    };
    frozen.validate()?;
    Ok(Some(frozen))
}
pub(crate) fn persist(connection: &Connection, frozen: &FrozenLocalHooks, now: &str) -> Result<()> {
    ensure!(
        !connection.is_autocommit(),
        "local_hook_transaction_required"
    );
    frozen.validate()?;
    connection.execute(
        "INSERT INTO agent_run_local_hook(agent_run_id,snapshot_json,snapshot_digest,created_at)
        VALUES(?1,?2,?3,?4)",
        params![
            frozen.agent_run_id,
            serde_json::to_string(frozen)?,
            frozen.digest()?,
            now
        ],
    )?;
    Ok(())
}
/// No current selection/definition lookup: queued Runs keep their reviewed bytes.
pub(crate) fn load(connection: &Connection, run_id: &str) -> Result<Option<FrozenLocalHooks>> {
    let row: Option<(String, String)> = connection
        .query_row(
            "SELECT snapshot_json,snapshot_digest FROM agent_run_local_hook WHERE agent_run_id=?1",
            [run_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((body, digest)) = row else {
        return Ok(None);
    };
    let frozen: FrozenLocalHooks = serde_json::from_str(&body)?;
    ensure!(
        frozen.agent_run_id == run_id && frozen.digest()? == digest,
        "local_hook_snapshot_mismatch"
    );
    frozen.validate()?;
    Ok(Some(frozen))
}
pub(crate) fn revalidate_launch(
    connection: &Connection,
    frozen: &FrozenLocalHooks,
    workspace: &AgentRunWorkspace,
    runtime: &FrozenAgentRuntimeConfig,
) -> Result<()> {
    frozen.validate()?;
    ensure!(
        current_scope(connection, &frozen.scope.member_id, &frozen.scope.camp_id)? == frozen.scope
            && canonical_root(&workspace.execution_root)? == frozen.scope.workspace_root
            && permission_digest(&serde_json::to_value(&runtime.permissions)?)?
                == frozen.scope.permissions_digest,
        "local_hook_scope_changed"
    );
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LocalHookLaunch {
    pub schema_version: u32,
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub snapshot_digest: String,
    pub hook_id: String,
    pub workspace_root: String,
    pub sandbox_mode: String,
    pub model: String,
    pub settings: Value,
}
pub(crate) fn prepare_launch(
    connection: &Connection,
    run_id: &str,
    epoch: i64,
    workspace: &AgentRunWorkspace,
    runtime: &FrozenAgentRuntimeConfig,
) -> Result<Option<LocalHookLaunch>> {
    let Some(frozen) = load(connection, run_id)? else {
        return Ok(None);
    };
    // A Pi snapshot must never be turned into a Codex command document.
    ensure!(
        frozen.scope.adapter_kind == AdapterKind::DeepseekHarness,
        "local_hook_runtime_unsupported"
    );
    revalidate_launch(connection, &frozen, workspace, runtime)?;
    ensure!(epoch >= 0, "local_hook_epoch_invalid");
    Ok(Some(LocalHookLaunch {
        schema_version: 1,
        agent_run_id: run_id.to_owned(),
        execution_epoch: epoch,
        snapshot_digest: frozen.digest()?,
        hook_id: frozen.hooks[0].id.clone(),
        workspace_root: frozen.scope.workspace_root,
        sandbox_mode: runtime.permissions.values["sandbox_mode"]
            .as_str()
            .context("local_hook_sandbox_required")?
            .to_owned(),
        model: runtime.model.model_id.clone(),
        settings: settings(&frozen.hooks)?,
    }))
}
/// Pi's launch document: the rule file the managed Host writes into its own
/// private directory. It carries no command, sandbox flag or model, so nothing
/// here can widen the frozen review.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PiHookLaunch {
    pub schema_version: u32,
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub snapshot_digest: String,
    pub hook_id: String,
    pub workspace_root: String,
    pub rules: Vec<PiRule>,
}
pub(crate) fn prepare_pi_launch(
    connection: &Connection,
    run_id: &str,
    epoch: i64,
    workspace: &AgentRunWorkspace,
    runtime: &FrozenAgentRuntimeConfig,
) -> Result<Option<PiHookLaunch>> {
    let Some(frozen) = load(connection, run_id)? else {
        return Ok(None);
    };
    ensure!(
        frozen.scope.adapter_kind == AdapterKind::Pi,
        "local_hook_runtime_unsupported"
    );
    revalidate_launch(connection, &frozen, workspace, runtime)?;
    ensure!(epoch >= 0, "local_hook_epoch_invalid");
    Ok(Some(PiHookLaunch {
        schema_version: 1,
        agent_run_id: run_id.to_owned(),
        execution_epoch: epoch,
        snapshot_digest: frozen.digest()?,
        hook_id: frozen.hooks[0].id.clone(),
        workspace_root: frozen.scope.workspace_root,
        rules: pi_rules(&frozen.hooks)?,
    }))
}
pub(crate) fn compatibility(
    digest: Option<String>,
    launch: Option<&LocalHookLaunch>,
) -> Result<Option<String>> {
    let Some(launch) = launch else {
        return Ok(digest);
    };
    Ok(Some(canonical_json_digest(
        &json!({"runtime":digest.context("local_hook_host_digest_missing")?,
        "localHook":launch.snapshot_digest,"runId":launch.agent_run_id,"executionEpoch":launch.execution_epoch}),
    )?))
}
pub(crate) fn pi_compatibility(
    digest: Option<String>,
    launch: Option<&PiHookLaunch>,
) -> Result<Option<String>> {
    let Some(launch) = launch else {
        return Ok(digest);
    };
    Ok(Some(canonical_json_digest(
        &json!({"runtime":digest.context("local_hook_host_digest_missing")?,
        "localHook":launch.snapshot_digest,"runId":launch.agent_run_id,"executionEpoch":launch.execution_epoch}),
    )?))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HookObservation {
    pub schema_version: u32,
    pub agent_run_id: String,
    pub execution_epoch: i64,
    pub snapshot_digest: String,
    pub hook_id: String,
    pub session_id: String,
    pub seq: i64,
    pub turn: i64,
    pub handler_id: String,
    pub point: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stderr_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_enforcement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_denied: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aborted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}
pub(crate) fn record_observations(
    connection: &Connection,
    run_id: &str,
    epoch: i64,
    session_id: &str,
    items: &Value,
) -> Result<()> {
    let values = items.as_array().context("local_hook_events_invalid")?;
    ensure!(values.len() <= 256, "local_hook_events_budget");
    if values.is_empty() {
        return Ok(());
    }
    let frozen = load(connection, run_id)?.context("local_hook_unselected_event")?;
    let current: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_run r JOIN conversation c ON c.id=r.conversation_id
        WHERE r.id=?1 AND r.execution_epoch=?2 AND r.status IN ('running','waiting')
        AND r.runtime_adapter_kind=?4 AND c.native_session_id=?3)",
        params![
            run_id,
            epoch,
            session_id,
            frozen.scope.adapter_kind.as_str()
        ],
        |r| r.get(0),
    )?;
    ensure!(current, "local_hook_stale_event");
    let tx = connection.unchecked_transaction()?;
    if frozen.scope.adapter_kind == AdapterKind::Pi {
        record_pi_observations(&tx, &frozen, run_id, epoch, session_id, values)?;
        tx.commit()?;
        return Ok(());
    }
    for value in values {
        let event: HookObservation = serde_json::from_value(value.clone())?;
        ensure!(
            event.schema_version == 1
                && event.agent_run_id == run_id
                && event.execution_epoch == epoch
                && event.session_id == session_id
                && event.snapshot_digest == frozen.digest()?
                && event.hook_id == frozen.hooks[0].id
                && event.point == "PostToolUse"
                && event.seq >= 0
                && event.turn >= 0
                && !event.handler_id.is_empty()
                && event.handler_id.len() <= 160
                && matches!(event.kind.as_str(), "invoked" | "result"),
            "local_hook_event_scope_mismatch"
        );
        ensure!(
            event
                .duration_ms
                .is_none_or(|ms| ms.is_finite() && ms >= 0.0 && ms <= 60000.0)
                && event.decision.as_ref().is_none_or(|s| matches!(
                    s.as_str(),
                    "pass" | "approve" | "allow" | "block" | "deny" | "ask" | "stop"
                ))
                && event
                    .sandbox_enforcement
                    .as_ref()
                    .is_none_or(|s| matches!(s.as_str(), "full" | "partial"))
                && event
                    .stderr_digest
                    .as_ref()
                    .is_none_or(|s| loom_protocol::command_hooks::valid_digest(s)),
            "local_hook_event_payload_invalid"
        );
        let canonical = serde_json::to_string(&event)?;
        let prior: Option<String> = tx
            .query_row(
                "SELECT payload_json FROM agent_run_local_hook_event
            WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3 AND sequence=?4",
                params![run_id, epoch, session_id, event.seq],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(prior) = prior {
            ensure!(prior == canonical, "local_hook_event_replay_mismatch");
            continue;
        }
        if event.kind == "result" {
            let (invoked, completed): (i64, i64) = tx.query_row(
                "SELECT COUNT(CASE WHEN event_kind='invoked' AND sequence<?7 THEN 1 END),
                    COUNT(CASE WHEN event_kind='result' THEN 1 END)
                 FROM agent_run_local_hook_event WHERE agent_run_id=?1 AND execution_epoch=?2
                 AND native_session_id=?3 AND native_turn=?4 AND handler_id=?5 AND hook_id=?6",
                params![
                    run_id,
                    epoch,
                    session_id,
                    event.turn,
                    event.handler_id,
                    event.hook_id,
                    event.seq
                ],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ensure!(
                invoked == 1 && completed == 0,
                "local_hook_result_without_unpaired_invocation"
            );
            ensure!(
                event.decision.is_some() && event.duration_ms.is_some(),
                "local_hook_result_incomplete"
            );
        } else {
            let used: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_run_local_hook_event
                 WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3
                 AND native_turn=?4 AND handler_id=?5 AND hook_id=?6)",
                params![
                    run_id,
                    epoch,
                    session_id,
                    event.turn,
                    event.handler_id,
                    event.hook_id
                ],
                |r| r.get(0),
            )?;
            ensure!(!used, "local_hook_invocation_reused");
            ensure!(
                event.exit_code.is_none()
                    && event.decision.is_none()
                    && event.duration_ms.is_none()
                    && event.sandbox_enforcement.is_none()
                    && event.stderr_digest.is_none()
                    && event.sandbox_denied.is_none()
                    && event.aborted.is_none()
                    && event.timed_out.is_none(),
                "local_hook_invocation_payload_invalid"
            );
        }
        tx.execute("INSERT INTO agent_run_local_hook_event(agent_run_id,execution_epoch,native_session_id,native_turn,
            sequence,hook_id,handler_id,event_kind,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,datetime('now'))",
            params![run_id,epoch,session_id,event.turn,event.seq,event.hook_id,event.handler_id,event.kind,canonical])?;
    }
    tx.commit()?;
    Ok(())
}
/// One Pi receipt row. The wire is closed: identity, the frozen callback it
/// names and, for the two tool callbacks, the tool name. A result row adds only
/// its fixed duration, decision, status and summary — never tool input/output.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PiReceipt {
    schema_version: u32,
    agent_run_id: String,
    execution_epoch: i64,
    snapshot_digest: String,
    hook_id: String,
    session_id: String,
    seq: i64,
    turn: i64,
    handler_id: String,
    point: String,
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
}

/// One row is admitted only when it names the frozen Run, epoch, Session, Hook
/// and a frozen callback, and carries exactly what its kind may carry. A denial
/// is representable only when the frozen rule denies that exact tool.
fn validate_pi_receipt(
    receipt: &PiReceipt,
    rules: &[PiRule],
    hook_id: &str,
    run_id: &str,
    epoch: i64,
    session_id: &str,
    snapshot_digest: &str,
) -> Result<()> {
    ensure!(
        receipt.schema_version == 1
            && receipt.agent_run_id == run_id
            && receipt.execution_epoch == epoch
            && receipt.snapshot_digest == snapshot_digest
            && receipt.hook_id == hook_id
            && receipt.session_id == session_id
            && receipt.turn == 0
            && receipt.seq >= 1
            && matches!(receipt.kind.as_str(), "invoked" | "result"),
        "local_hook_event_scope_mismatch"
    );
    let rule = rules
        .iter()
        .find(|rule| rule.event == receipt.point)
        .context("local_hook_event_not_frozen")?;
    match receipt.kind.as_str() {
        "invoked" => ensure!(
            receipt.handler_id == format!("pi-{}", receipt.seq)
                && receipt.duration_ms.is_none()
                && receipt.decision.is_none()
                && receipt.status.is_none()
                && receipt.summary.is_none(),
            "local_hook_invocation_payload_invalid"
        ),
        _ => {
            ensure!(
                receipt.duration_ms == Some(0.0)
                    && receipt.handler_id == format!("pi-{}", receipt.seq - 1),
                "local_hook_result_incomplete"
            );
            let status = receipt
                .status
                .as_deref()
                .context("local_hook_result_incomplete")?;
            ensure!(
                matches!(status, "denied" | "ok" | "error"),
                "local_hook_event_payload_invalid"
            );
            match receipt.decision.as_deref() {
                Some("denied") => ensure!(
                    status == "denied" && receipt.summary.as_deref() == Some(status),
                    "local_hook_event_payload_invalid"
                ),
                Some("pass") => ensure!(
                    matches!(status, "ok" | "error"),
                    "local_hook_event_payload_invalid"
                ),
                _ => bail!("local_hook_event_payload_invalid"),
            }
            let summary = receipt
                .summary
                .as_deref()
                .context("local_hook_result_incomplete")?;
            if receipt.point == "PostToolUse" {
                let parts = summary
                    .strip_prefix(status)
                    .and_then(|rest| rest.strip_prefix(":parts="))
                    .context("local_hook_event_payload_invalid")?;
                ensure!(
                    matches!(
                        parts,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "8+"
                    ),
                    "local_hook_event_payload_invalid"
                );
            } else {
                ensure!(summary == status, "local_hook_event_payload_invalid");
            }
        }
    }
    match receipt.point.as_str() {
        "PreToolUse" | "PostToolUse" => {
            let tool = receipt
                .tool_name
                .as_deref()
                .context("local_hook_event_payload_invalid")?;
            if receipt.point == "PostToolUse" {
                ensure!(
                    PI_REDACTED_TOOL_NAMES.contains(&tool),
                    "local_hook_event_payload_invalid"
                );
            } else {
                ensure!(valid_pi_tool_name(tool), "local_hook_event_payload_invalid");
            }
        }
        _ => ensure!(
            receipt.tool_name.is_none(),
            "local_hook_event_payload_invalid"
        ),
    }
    if receipt.kind == "result" && receipt.decision.as_deref() == Some("denied") {
        ensure!(
            receipt.point == "PreToolUse"
                && rule.action == PI_ACTION_DENY_TOOL
                && rule.tool_name.as_deref() == receipt.tool_name.as_deref(),
            "local_hook_decision_not_frozen"
        );
    }
    Ok(())
}

/// Pi receipts arrive once per Session in one contiguous sequence, one invoked
/// row followed by its result. A gap, a reused sequence, a second result for one
/// invocation or a mismatched pair aborts the whole batch.
fn record_pi_observations(
    connection: &Connection,
    frozen: &FrozenLocalHooks,
    run_id: &str,
    epoch: i64,
    session_id: &str,
    values: &[Value],
) -> Result<()> {
    let rules = pi_rules(&frozen.hooks)?;
    let digest = frozen.digest()?;
    let hook_id = &frozen.hooks[0].id;
    let mut expected: i64 = connection.query_row(
        "SELECT COALESCE(MAX(sequence),0) FROM agent_run_local_hook_event
         WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3",
        params![run_id, epoch, session_id],
        |r| r.get::<_, i64>(0),
    )? + 1;
    for value in values {
        let receipt: PiReceipt = serde_json::from_value(value.clone())?;
        validate_pi_receipt(
            &receipt, &rules, hook_id, run_id, epoch, session_id, &digest,
        )?;
        let canonical = serde_json::to_string(&receipt)?;
        let prior: Option<String> = connection
            .query_row(
                "SELECT payload_json FROM agent_run_local_hook_event
            WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3 AND sequence=?4",
                params![run_id, epoch, session_id, receipt.seq],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(prior) = prior {
            ensure!(prior == canonical, "local_hook_event_replay_mismatch");
            continue;
        }
        ensure!(receipt.seq == expected, "local_hook_sequence_gap");
        if receipt.kind == "result" {
            let invoked: Option<String> = connection
                .query_row(
                    "SELECT payload_json FROM agent_run_local_hook_event
                     WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3
                     AND sequence=?4 AND event_kind='invoked' AND handler_id=?5",
                    params![
                        run_id,
                        epoch,
                        session_id,
                        receipt.seq - 1,
                        receipt.handler_id
                    ],
                    |r| r.get(0),
                )
                .optional()?;
            let invoked: PiReceipt = serde_json::from_str(
                &invoked.context("local_hook_result_without_unpaired_invocation")?,
            )?;
            ensure!(
                invoked.point == receipt.point && invoked.tool_name == receipt.tool_name,
                "local_hook_result_without_unpaired_invocation"
            );
            let completed: bool = connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_run_local_hook_event
                 WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3
                 AND handler_id=?4 AND event_kind='result')",
                params![run_id, epoch, session_id, receipt.handler_id],
                |r| r.get(0),
            )?;
            ensure!(!completed, "local_hook_result_without_unpaired_invocation");
        }
        connection.execute(
            "INSERT INTO agent_run_local_hook_event(agent_run_id,execution_epoch,native_session_id,native_turn,
            sequence,hook_id,handler_id,event_kind,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,datetime('now'))",
            params![
                run_id,
                epoch,
                session_id,
                receipt.turn,
                receipt.seq,
                receipt.hook_id,
                receipt.handler_id,
                receipt.kind,
                canonical
            ],
        )?;
        expected = receipt.seq + 1;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HookRunParams {
    pub agent_run_id: String,
}
pub(crate) fn run_view(connection: &Connection, run_id: &str) -> Result<Value> {
    let frozen = load(connection, run_id)?;
    let (epoch, session): (i64, Option<String>) = connection.query_row(
        "SELECT r.execution_epoch,c.native_session_id FROM agent_run r
         LEFT JOIN conversation c ON c.id=r.conversation_id WHERE r.id=?1",
        [run_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    // A retried Run must not inherit successful evidence from its earlier
    // execution epoch or a replaced native Session.
    let mut statement = connection.prepare(
        "SELECT payload_json FROM agent_run_local_hook_event
        WHERE agent_run_id=?1 AND execution_epoch=?2 AND native_session_id=?3 ORDER BY sequence",
    )?;
    let rows = statement
        .query_map(params![run_id, epoch, session], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    let pi = frozen
        .as_ref()
        .is_some_and(|frozen| frozen.scope.adapter_kind == AdapterKind::Pi);
    let (events, status) = if pi {
        let receipts = rows
            .iter()
            .map(|row| serde_json::from_str::<PiReceipt>(row))
            .collect::<serde_json::Result<Vec<_>>>()?;
        let results: Vec<_> = receipts.iter().filter(|e| e.kind == "result").collect();
        // A denial or an errored audit row is the Run's visible Hook failure; an
        // invocation still waiting for its result is not observed evidence.
        let status = if results.iter().any(|e| {
            e.decision.as_deref() == Some("denied") || e.status.as_deref() == Some("error")
        }) {
            "failed"
        } else if !results.is_empty()
            && receipts.iter().filter(|e| e.kind == "invoked").count() == results.len()
        {
            "observed"
        } else {
            "not_observed"
        };
        (serde_json::to_value(receipts)?, status)
    } else {
        let events = rows
            .iter()
            .map(|row| serde_json::from_str::<HookObservation>(row))
            .collect::<serde_json::Result<Vec<_>>>()?;
        let results: Vec<_> = events.iter().filter(|e| e.kind == "result").collect();
        let status = if frozen.is_none() {
            "not_selected"
        } else if results.iter().any(|e| {
            e.exit_code != Some(0)
                || e.sandbox_enforcement.is_none()
                || e.sandbox_denied != Some(false)
                || e.aborted != Some(false)
                || e.timed_out != Some(false)
                || !matches!(e.decision.as_deref(), Some("pass" | "approve" | "allow"))
        }) {
            "failed"
        } else if !results.is_empty()
            && events.iter().filter(|e| e.kind == "invoked").count() == results.len()
        {
            "observed"
        } else {
            "not_observed"
        };
        (serde_json::to_value(events)?, status)
    };
    Ok(
        json!({"agentRunId":run_id,"executionEpoch":epoch,"nativeSessionId":session,"status":status,"snapshotDigest":frozen.as_ref().map(FrozenLocalHooks::digest).transpose()?,
        "scope":frozen.as_ref().map(|f|&f.scope),
        "hooks":frozen.as_ref().map(|f|f.hooks.iter().map(|h|json!({"id":h.id,"name":h.name})).collect::<Vec<_>>()).unwrap_or_default(),
        "events":events}),
    )
}

// Reused by the existing exact-review owner. The frozen selection comes from
// real Core review/scope construction; only the native Run transport is seeded.
#[cfg(test)]
pub(crate) fn assert_receipt_pairing_and_run_fence(frozen: &FrozenLocalHooks) {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
        CREATE TABLE conversation(id TEXT PRIMARY KEY,native_session_id TEXT);
        CREATE TABLE agent_run(id TEXT PRIMARY KEY,conversation_id TEXT REFERENCES conversation(id),
            execution_epoch INTEGER,status TEXT,runtime_adapter_kind TEXT);
        INSERT INTO conversation VALUES('conversation','native-one');",
    )
    .unwrap();
    db.execute(
        "INSERT INTO agent_run VALUES(?1,'conversation',0,'running','deepseek-harness')",
        [&frozen.agent_run_id],
    )
    .unwrap();
    db.execute("INSERT INTO agent_run VALUES('unselected-run','conversation',0,'running','deepseek-harness')", []).unwrap();
    db.execute_batch(SCHEMA_SQL).unwrap();
    let tx = db.unchecked_transaction().unwrap();
    persist(&tx, frozen, "fixture").unwrap();
    tx.commit().unwrap();
    let run = &frozen.agent_run_id;
    let event = |kind: &str, seq: i64, handler: &str| {
        let mut value = json!({"schemaVersion":1,"agentRunId":run,"executionEpoch":0,
            "snapshotDigest":frozen.digest().unwrap(),"hookId":frozen.hooks[0].id,
            "sessionId":"native-one","seq":seq,"turn":1,"handlerId":handler,
            "point":"PostToolUse","kind":kind});
        if kind == "result" {
            value["exitCode"] = json!(0);
            value["decision"] = json!("pass");
            value["durationMs"] = json!(1);
            value["sandboxEnforcement"] = json!("partial");
            value["sandboxDenied"] = json!(false);
            value["aborted"] = json!(false);
            value["timedOut"] = json!(false);
        }
        value
    };
    let good = json!([event("invoked", 1, "a"), event("result", 2, "a")]);
    record_observations(&db, run, 0, "native-one", &good).unwrap();
    record_observations(&db, run, 0, "native-one", &good).unwrap();
    assert_eq!(run_view(&db, run).unwrap()["status"], "observed");
    let before = db.total_changes();
    // Two results cannot spend the same invocation and then borrow a later
    // unrelated invocation merely to make the total event counts match.
    assert!(
        record_observations(
            &db,
            run,
            0,
            "native-one",
            &json!([event("result", 3, "a"), event("invoked", 4, "b")])
        )
        .is_err()
    );
    assert_eq!(db.total_changes(), before);
    assert_eq!(
        run_view(&db, run).unwrap()["events"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(
        record_observations(
            &db,
            run,
            0,
            "native-one",
            &json!([event("invoked", 3, "a")])
        )
        .is_err()
    );
    let mut changed = good.clone();
    changed[1]["decision"] = json!("block");
    assert!(record_observations(&db, run, 0, "native-one", &changed).is_err());
    assert!(record_observations(&db, "unselected-run", 0, "native-one", &good).is_err());
    assert_eq!(
        run_view(&db, "unselected-run").unwrap()["status"],
        "not_selected"
    );
    assert!(record_observations(&db, run, 0, "native-other", &good).is_err());
    db.execute("UPDATE agent_run SET execution_epoch=1 WHERE id=?1", [run])
        .unwrap();
    assert_eq!(run_view(&db, run).unwrap()["status"], "not_observed");
    assert!(record_observations(&db, run, 0, "native-one", &good).is_err());
    let mut current = good.clone();
    for row in current.as_array_mut().unwrap() {
        row["executionEpoch"] = json!(1);
    }
    record_observations(&db, run, 1, "native-one", &current).unwrap();
    assert_eq!(run_view(&db, run).unwrap()["status"], "observed");
    db.execute(
        "UPDATE conversation SET native_session_id='native-two' WHERE id='conversation'",
        [],
    )
    .unwrap();
    assert_eq!(run_view(&db, run).unwrap()["status"], "not_observed");
    assert!(record_observations(&db, run, 1, "native-one", &current).is_err());
}

// A Pi frozen selection likewise comes only from real Core review. This seeds the
// native Run transport: contiguity, pairing, frozen callbacks, denial
// admissibility, replay and whole-batch rollback.
#[cfg(test)]
pub(crate) fn assert_pi_receipt_fence(frozen: &FrozenLocalHooks) {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
        CREATE TABLE conversation(id TEXT PRIMARY KEY,native_session_id TEXT);
        CREATE TABLE agent_run(id TEXT PRIMARY KEY,conversation_id TEXT REFERENCES conversation(id),
            execution_epoch INTEGER,status TEXT,runtime_adapter_kind TEXT);
        INSERT INTO conversation VALUES('conversation','session-1');",
    )
    .unwrap();
    db.execute(
        "INSERT INTO agent_run VALUES(?1,'conversation',0,'running','pi')",
        [&frozen.agent_run_id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO agent_run VALUES('pi-unselected','conversation',0,'running','pi')",
        [],
    )
    .unwrap();
    db.execute_batch(SCHEMA_SQL).unwrap();
    let tx = db.unchecked_transaction().unwrap();
    persist(&tx, frozen, "fixture").unwrap();
    tx.commit().unwrap();
    let run = &frozen.agent_run_id;
    let digest = frozen.digest().unwrap();
    let hook_id = &frozen.hooks[0].id;
    let invoked = |point: &str, seq: i64, tool: Option<&str>| {
        let mut value = json!({"schemaVersion":1,"agentRunId":run,"executionEpoch":0,
            "snapshotDigest":digest,"hookId":hook_id,"sessionId":"session-1","seq":seq,
            "turn":0,"handlerId":format!("pi-{seq}"),"point":point,"kind":"invoked"});
        if let Some(tool) = tool {
            value["toolName"] = json!(tool);
        }
        value
    };
    let result = |point: &str, seq: i64, tool: Option<&str>, status: &str, summary: &str| {
        let mut value = json!({"schemaVersion":1,"agentRunId":run,"executionEpoch":0,
            "snapshotDigest":digest,"hookId":hook_id,"sessionId":"session-1","seq":seq,
            "turn":0,"handlerId":format!("pi-{}", seq - 1),"point":point,"kind":"result",
            "durationMs":0,"decision":if status == "denied" { "denied" } else { "pass" },
            "status":status,"summary":summary});
        if let Some(tool) = tool {
            value["toolName"] = json!(tool);
        }
        value
    };
    let ok_summary = |point: &str| {
        if point == "PostToolUse" {
            "ok:parts=1"
        } else {
            "ok"
        }
    };
    let error_summary = |point: &str| {
        if point == "PostToolUse" {
            "error:parts=0"
        } else {
            "error"
        }
    };
    let rules = pi_rules(&frozen.hooks).unwrap();
    let mut good = Vec::new();
    let mut seq = 0;
    for rule in &rules {
        let tool = match rule.event.as_str() {
            "PostToolUse" => Some("read"),
            "PreToolUse" => rule.tool_name.as_deref(),
            _ => None,
        };
        seq += 1;
        good.push(invoked(&rule.event, seq, tool));
        seq += 1;
        good.push(result(
            &rule.event,
            seq,
            tool,
            "ok",
            ok_summary(&rule.event),
        ));
    }
    record_observations(&db, run, 0, "session-1", &json!(good.clone())).unwrap();
    assert_eq!(run_view(&db, run).unwrap()["status"], "observed");
    // A replayed batch is the same evidence, never a second invocation.
    record_observations(&db, run, 0, "session-1", &json!(good.clone())).unwrap();
    assert_eq!(
        run_view(&db, run).unwrap()["events"]
            .as_array()
            .unwrap()
            .len(),
        good.len()
    );

    // Stale identity: epoch, Session, Run and snapshot digest all fence the batch.
    let before = db.total_changes();
    let mut stale = good.clone();
    stale[0]["executionEpoch"] = json!(1);
    assert!(record_observations(&db, run, 1, "session-1", &json!(stale)).is_err());
    assert!(record_observations(&db, run, 0, "session-2", &json!(good.clone())).is_err());
    let mut wrong_digest = good.clone();
    wrong_digest[0]["snapshotDigest"] = json!("0".repeat(64));
    assert!(record_observations(&db, run, 0, "session-1", &json!(wrong_digest)).is_err());
    assert!(record_observations(&db, "pi-unselected", 0, "session-1", &json!(good)).is_err());
    assert_eq!(db.total_changes(), before);

    let point = rules[0].event.clone();
    let tool = match point.as_str() {
        "PostToolUse" => Some("read".to_string()),
        "PreToolUse" => rules[0].tool_name.clone(),
        _ => None,
    };
    let mut next = seq + 1;
    // A gap, an unpaired result and a pair that names different callbacks all
    // abort the batch without leaving a partial row behind.
    let event_count = |conn: &Connection| -> i64 {
        conn.query_row("SELECT COUNT(*) FROM agent_run_local_hook_event", [], |r| {
            r.get(0)
        })
        .unwrap()
    };
    let before = event_count(&db);
    let gap = json!(vec![
        invoked(&point, next + 1, tool.as_deref()),
        result(&point, next + 2, tool.as_deref(), "ok", ok_summary(&point)),
    ]);
    assert!(record_observations(&db, run, 0, "session-1", &gap).is_err());
    let unpaired = json!(vec![result(
        &point,
        next,
        tool.as_deref(),
        "ok",
        ok_summary(&point)
    )]);
    assert!(record_observations(&db, run, 0, "session-1", &unpaired).is_err());
    if rules.len() > 1 {
        let other = rules[1].event.clone();
        let other_tool = match other.as_str() {
            "PostToolUse" => Some("read"),
            "PreToolUse" => rules[1].tool_name.as_deref(),
            _ => None,
        };
        let mixed = json!(vec![
            invoked(&point, next, tool.as_deref()),
            result(&other, next + 1, other_tool, "ok", ok_summary(&other)),
        ]);
        assert!(record_observations(&db, run, 0, "session-1", &mixed).is_err());
    }
    assert_eq!(event_count(&db), before);
    record_observations(
        &db,
        run,
        0,
        "session-1",
        &json!(vec![
            invoked(&point, next, tool.as_deref()),
            result(&point, next + 1, tool.as_deref(), "ok", ok_summary(&point)),
        ]),
    )
    .unwrap();
    next += 2;

    // An errored audit row is a visible Hook failure, never silent evidence.
    record_observations(
        &db,
        run,
        0,
        "session-1",
        &json!(vec![
            invoked(&point, next, tool.as_deref()),
            result(
                &point,
                next + 1,
                tool.as_deref(),
                "error",
                error_summary(&point)
            ),
        ]),
    )
    .unwrap();
    assert_eq!(run_view(&db, run).unwrap()["status"], "failed");
    next += 2;

    // A denial is representable only through a frozen deny_tool rule and the
    // exact tool it names; an identical batch naming another tool is refused.
    if let Some(rule) = rules.iter().find(|rule| rule.action == PI_ACTION_DENY_TOOL) {
        let denied_tool = rule.tool_name.clone().unwrap();
        let other_tool = if denied_tool == "bash" {
            "grep"
        } else {
            "bash"
        };
        let before = event_count(&db);
        let forged = json!(vec![
            invoked(&rule.event, next, Some(other_tool)),
            result(&rule.event, next + 1, Some(other_tool), "denied", "denied"),
        ]);
        assert!(record_observations(&db, run, 0, "session-1", &forged).is_err());
        assert_eq!(event_count(&db), before);
        record_observations(
            &db,
            run,
            0,
            "session-1",
            &json!(vec![
                invoked(&rule.event, next, Some(denied_tool.as_str())),
                result(
                    &rule.event,
                    next + 1,
                    Some(denied_tool.as_str()),
                    "denied",
                    "denied"
                ),
            ]),
        )
        .unwrap();
        assert_eq!(run_view(&db, run).unwrap()["status"], "failed");
    }
}

#[cfg(test)]
mod pi_contract_tests {
    use super::*;

    fn catalog(body: Value) -> Vec<ProjectedCapability> {
        vec![ProjectedCapability {
            id: "hook-pi-audit".into(),
            name: "Pi audit".into(),
            body: body.to_string(),
            origin: "explicit".into(),
        }]
    }

    #[test]
    fn reviewed_rules_keep_only_the_four_frozen_callbacks() {
        let rules = pi_rules(&catalog(json!({"rules":[
            {"event":"PreToolUse","action":"deny_tool","toolName":"bash",
             "pathPrefix":"crates/loom-core"},
            {"event":"PostToolUse","action":"audit_log"},
            {"event":"SessionStart","action":"audit_log"},
            {"event":"Stop","action":"audit_log"}]})))
        .unwrap();
        assert_eq!(rules.len(), 4);
        assert_eq!(rules[0].tool_name.as_deref(), Some("bash"));
        assert_eq!(rules[0].path_prefix.as_deref(), Some("crates/loom-core"));
        // The frozen document keeps the reviewed spelling, so the Host and the
        // receipt validator compare the same bytes.
        assert_eq!(
            serde_json::to_value(&rules[1]).unwrap(),
            json!({"event":"PostToolUse","action":"audit_log"})
        );
    }

    #[test]
    fn widening_or_unnormalized_rules_are_rejected() {
        for body in [
            json!({"rules":[]}),
            json!({"rules":[
                {"event":"PreToolUse","action":"deny_tool","toolName":"bash"},
                {"event":"PostToolUse","action":"audit_log"},
                {"event":"SessionStart","action":"audit_log"},
                {"event":"Stop","action":"audit_log"},
                {"event":"Stop","action":"audit_log"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"audit_log"}]}),
            json!({"rules":[{"event":"PostToolUse","action":"deny_tool","toolName":"bash"}]}),
            json!({"rules":[{"event":"Stop","action":"audit_log","toolName":"bash"}]}),
            json!({"rules":[{"event":"SessionStart","action":"audit_log","pathPrefix":"src"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"bash x"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"bash","pathPrefix":"../etc"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"bash","pathPrefix":"/abs"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"bash","pathPrefix":"src/./x"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"bash","pathPrefix":"src/"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"read","pathPrefix":" src"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"read","pathPrefix":"src "}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"read","pathPrefix":"\u{feff}src"}]}),
            json!({"rules":[{"event":"PreToolUse","action":"deny_tool","toolName":"bash","pathPrefix":"src\\x"}]}),
            json!({"rules":[{"event":"SessionEnd","action":"audit_log"}]}),
            json!({"rules":[{"event":"PostToolUse","action":"audit_log","extra":true}]}),
            json!({"hooks":{"PostToolUse":[]}}),
            json!({"rules":[{"event":"PostToolUse","action":"audit_log"}],"extra":1}),
        ] {
            assert!(pi_rules(&catalog(body.clone())).is_err(), "{body}");
        }
    }

    fn receipt(point: &str, kind: &str, seq: i64) -> PiReceipt {
        PiReceipt {
            schema_version: 1,
            agent_run_id: "run-pi".into(),
            execution_epoch: 2,
            snapshot_digest: "a".repeat(64),
            hook_id: "hook-pi-audit".into(),
            session_id: "session-1".into(),
            seq,
            turn: 0,
            handler_id: if kind == "result" {
                format!("pi-{}", seq - 1)
            } else {
                format!("pi-{seq}")
            },
            point: point.into(),
            kind: kind.into(),
            tool_name: None,
            duration_ms: None,
            decision: None,
            status: None,
            summary: None,
        }
    }

    fn validate(receipt: &PiReceipt, rules: &[PiRule]) -> Result<()> {
        validate_pi_receipt(
            receipt,
            rules,
            "hook-pi-audit",
            "run-pi",
            2,
            "session-1",
            &"a".repeat(64),
        )
    }

    fn two_rules() -> Vec<PiRule> {
        pi_rules(&catalog(json!({"rules":[
            {"event":"PreToolUse","action":"deny_tool","toolName":"bash"},
            {"event":"SessionStart","action":"audit_log"}]})))
        .unwrap()
    }

    #[test]
    fn receipts_carry_only_the_fields_their_kind_allows() {
        let rules = two_rules();
        let mut invoked = receipt("PreToolUse", "invoked", 1);
        invoked.tool_name = Some("bash".into());
        validate(&invoked, &rules).unwrap();
        let mut result = receipt("PreToolUse", "result", 2);
        result.tool_name = Some("bash".into());
        result.duration_ms = Some(0.0);
        result.decision = Some("denied".into());
        result.status = Some("denied".into());
        result.summary = Some("denied".into());
        validate(&result, &rules).unwrap();
        // An invoked row never carries an outcome, and a result never omits it.
        let mut with_outcome = invoked.clone();
        with_outcome.status = Some("ok".into());
        assert!(validate(&with_outcome, &rules).is_err());
        let mut without_outcome = result.clone();
        without_outcome.summary = None;
        assert!(validate(&without_outcome, &rules).is_err());
        // A denial only exists for the tool the frozen rule names.
        let mut other_tool = result.clone();
        other_tool.tool_name = Some("grep".into());
        assert!(validate(&other_tool, &rules).is_err());
        // The two audit callbacks carry no tool name at all.
        let mut session = receipt("SessionStart", "result", 2);
        session.duration_ms = Some(0.0);
        session.decision = Some("pass".into());
        session.status = Some("ok".into());
        session.summary = Some("ok".into());
        validate(&session, &rules).unwrap();
        session.tool_name = Some("read".into());
        assert!(validate(&session, &rules).is_err());
        // PostToolUse names a redacted tool and counts parts; nothing else fits.
        let post = [{
            let mut rule = rules[0].clone();
            rule.event = "PostToolUse".into();
            rule.action = PI_ACTION_AUDIT_LOG.into();
            rule.tool_name = None;
            rule
        }];
        let mut redacted = receipt("PostToolUse", "result", 2);
        redacted.tool_name = Some("read".into());
        redacted.duration_ms = Some(0.0);
        redacted.decision = Some("pass".into());
        redacted.status = Some("ok".into());
        redacted.summary = Some("ok:parts=8+".into());
        validate(&redacted, &post).unwrap();
        let mut unredacted = redacted.clone();
        unredacted.tool_name = Some("native_tool".into());
        assert!(validate(&unredacted, &post).is_err());
        let mut wrong_summary = redacted.clone();
        wrong_summary.summary = Some("ok:parts=9".into());
        assert!(validate(&wrong_summary, &post).is_err());
        // Identity, turn and sequence are part of the fence.
        for stale in [
            {
                let mut value = redacted.clone();
                value.execution_epoch = 3;
                value
            },
            {
                let mut value = redacted.clone();
                value.session_id = "session-2".into();
                value
            },
            {
                let mut value = redacted.clone();
                value.turn = 1;
                value
            },
            {
                let mut value = redacted.clone();
                value.snapshot_digest = "b".repeat(64);
                value
            },
            {
                let mut value = redacted.clone();
                value.handler_id = "pi-9".into();
                value
            },
        ] {
            assert!(validate(&stale, &post).is_err());
        }
        // An unlisted callback can never be invented.
        let mut invented = redacted.clone();
        invented.point = "SessionEnd".into();
        assert!(validate(&invented, &post).is_err());
    }
}
