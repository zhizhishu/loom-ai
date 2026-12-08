// LOOM V2 — production Pi file-access grant (typed, per-Run, Core-owned).
//
// Why this module exists:
// - `FrozenAgentRuntimeConfig.permissions` is the only frozen place a member's Pi file policy can be
//   expressed (`AdapterPermissionConfig.values`, agent_profile.rs:450-454). Pi had no permission
//   vocabulary at all (`pi_permission_options()` returned an empty vec), so Pi Runs inherited Pi's
//   native tools with no workspace boundary.
// - This module is the *typed* side of that policy: it turns the frozen `loom_file_access` value into
//   an explicit grant bound to one AgentRun (run/bot/epoch), the canonical cwd Core already chose, and
//   a bounded expiry. It does NOT implement a second path-safety algorithm: every path decision stays
//   in the shared guard (`scripts/loom-v2-runtime-file-guard.ts`, embedded by `pi.rs`), which is the
//   single source of truth for absolute/`..`/UNC/ADS/symlink/junction/hardlink/sensitive-file rules.
//
// Modes:
// - `native` (EXPLICIT only): unchanged legacy behaviour. No guard is loaded, no `--tools`
//   allowlist is applied. This is honest: Pi keeps its native tool permissions with NO workspace
//   boundary, and the UI descriptor says exactly that. A member must ask for it by name; absence
//   no longer selects it (see `mode_from_permissions`).
// - `workspace_read_only`: conservative, explicitly chosen. The grant allows only the native `read`
//   tool, inside the canonical cwd, and the guard refuses `bash`/`write`/`edit`/every undeclared
//   extension tool (including MCP). Nothing is migrated or enabled implicitly.
// - `workspace_read_write`: the same boundary, widened to Pi's three native file tools
//   `read`/`write`/`edit`. `bash` and every extension/MCP tool stay outside the grant; the tool set is
//   derived here from the frozen mode, never from the caller.
// - `workspace_workflow`: the same three native file tools plus exactly one managed Core business
//   tool (`loom_loom`) that reaches only the managed operation set Core already ships. The
//   additional tool can never be composed by a caller: the tool NAME is frozen here, the closed
//   operation set is `builtin_tool_transport::MANAGED_WORKFLOW_OPERATIONS` (with
//   `team_tool_catalog` as the only schema owner), and the shared guard re-checks every operation
//   name for a workflow parent. The managed Host extension holds no copy of that set: Core
//   materializes this grant's tool list, the operation list and each operation's fixed CLI words
//   beside the binding, and the bridge derives its projection from them. A Run without this frozen
//   mode neither loads nor may call it. `bash`, arbitrary CLI, MCP and every other tool stay outside.
//
// Claim binding (P0 step 2): a write authorisation is issued for the exact LOOM claim the Run holds.
// The grant therefore always carries the three claim fields — `claimId`, `fenceGeneration` and
// `leaseExpiresAtEpochMs` — filled from `loom::live_claim_for_run` when the Run is bound to a LOOM
// Task, and left empty (`""`/`0`/`0`) when it is not. An unbound Run (ordinary chat, non-dispatch
// work) keeps exactly today's behaviour; a claim that already lapsed is never presented as live.
// This module only CARRIES that identity: the guard-side refusal of an unclaimable write is a
// separate decision and is not taken here.
//
// Claim requirement (P0 step 3): carrying a claim is not the same as needing one. `requiresClaim`
// states whether this Run must present a LIVE claim before every `write`/`edit`, and it is decided by
// the Run's LOOM *binding*, not by the claim row: in the r9 shape the Run starts first and claims
// seconds later, so the grant Core issues at launch has `requiresClaim:true` and an empty triple and
// the shared guard refuses every write until the claim exists. An ordinary chat Run carries
// `requiresClaim:false` and keeps the unchanged pre-P0 behaviour. A non-empty triple always implies
// the requirement (the flag is derived as an OR), so no caller can switch the gate off while
// presenting a claim.
//
// Worktree write child (Wave 2): a `loom.subagent.run` child that may WRITE is not a second
// authorisation, and never a wider one. `worktree_write_child` derives it from the parent grant
// through `read_only_child` — same Run/bot/epoch binding, bounded child call id, absolute log, an
// expiry that may only narrow — and changes exactly two things: the guard's workspace becomes the
// canonical root of the INDEPENDENT Git worktree Core created and verified for this dispatch, and the
// tool set becomes Pi's three native file tools (`read`/`write`/`edit`, the shared guard's second
// exact grant set), never `bash` and never an extension/MCP tool. It is issued only under a complete,
// still-live parent claim, and the child's expiry is capped by that claim's lease so the child can
// never outlive the authorisation it inherits. Revocation is not decided here: the dispatching runtime
// re-reads the live parent grant on its own bounded loop, exactly as it does for a read-only child.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::loom::LiveClaim;

/// Permission key inside `AdapterPermissionConfig.values`.
pub(crate) const PI_FILE_ACCESS_KEY: &str = "loom_file_access";
pub(crate) const PI_FILE_ACCESS_NATIVE: &str = "native";
pub(crate) const PI_FILE_ACCESS_WORKSPACE_READ_ONLY: &str = "workspace_read_only";
pub(crate) const PI_FILE_ACCESS_WORKSPACE_READ_WRITE: &str = "workspace_read_write";
pub(crate) const PI_FILE_ACCESS_WORKSPACE_WORKFLOW: &str = "workspace_workflow";

/// The one managed Core business tool the workflow policy adds. It is a Core-owned, typed bridge to
/// the managed operation set — never `bash`, never an arbitrary command, never MCP.
pub(crate) const PI_LOOM_TOOL_NAME: &str = "loom_loom";
/// The managed share tool the workflow policy also carries: "generate a single-file web page and
/// share it". Every call ends in a real user confirmation through the existing extension-UI
/// channel; Core mints the link only after that answer (S3's `share_tool.rs`).
pub(crate) const PI_SHARE_PAGE_TOOL_NAME: &str = "loom_share_page";

/// Must match `RUNTIME_GUARD_SCHEMA` in scripts/loom-v2-runtime-execution.mjs.
pub(crate) const PI_FILE_GRANT_SCHEMA: &str = "loom.runtime.file-guard.v1";
/// The only tool the read-only policy ever grants. `bash`/`write`/`edit` and every extension/MCP tool
/// stay outside the grant by construction.
pub(crate) const PI_FILE_GRANT_READ_ONLY_TOOLS: [&str; 1] = ["read"];
/// The exact tool set of the read-write policy: Pi's three native file tools, in a fixed order. `bash`
/// and every extension/MCP tool stay outside the grant by construction — this is not a tool framework,
/// it is the same closed list the shared guard already validates.
pub(crate) const PI_FILE_GRANT_READ_WRITE_TOOLS: [&str; 3] = ["read", "write", "edit"];
/// The exact tool set of the workflow policy: the same three native file tools plus the two managed
/// Core business tools, in a fixed order. Nothing else is representable — the caller can never
/// widen it.
pub(crate) const PI_FILE_GRANT_WORKFLOW_TOOLS: [&str; 5] = [
    "read",
    "write",
    "edit",
    PI_LOOM_TOOL_NAME,
    PI_SHARE_PAGE_TOOL_NAME,
];
/// `native` gets no grant at all, so it never has a tool list.
pub(crate) const PI_FILE_GRANT_NO_TOOLS: [&str; 0] = [];
/// A grant is scoped to one Run; twelve hours is far beyond any accepted Run and still bounded.
pub(crate) const PI_FILE_GRANT_TTL_MS: i64 = 12 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PiFileAccessMode {
    Native,
    WorkspaceReadOnly,
    WorkspaceReadWrite,
    WorkspaceWorkflow,
}

impl PiFileAccessMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Native => PI_FILE_ACCESS_NATIVE,
            Self::WorkspaceReadOnly => PI_FILE_ACCESS_WORKSPACE_READ_ONLY,
            Self::WorkspaceReadWrite => PI_FILE_ACCESS_WORKSPACE_READ_WRITE,
            Self::WorkspaceWorkflow => PI_FILE_ACCESS_WORKSPACE_WORKFLOW,
        }
    }

    pub(crate) fn guarded(self) -> bool {
        !matches!(self, Self::Native)
    }

    /// The exact tool set this frozen mode grants. `native` grants nothing here because it gets no grant
    /// at all; the caller can never widen or narrow this list.
    pub(crate) fn granted_tools(self) -> &'static [&'static str] {
        match self {
            Self::Native => &PI_FILE_GRANT_NO_TOOLS,
            Self::WorkspaceReadOnly => &PI_FILE_GRANT_READ_ONLY_TOOLS,
            Self::WorkspaceReadWrite => &PI_FILE_GRANT_READ_WRITE_TOOLS,
            Self::WorkspaceWorkflow => &PI_FILE_GRANT_WORKFLOW_TOOLS,
        }
    }
}

/// Read the frozen permission policy.
///
/// Absent → `workspace_read_write`: a Pi Run without an explicit policy is still bounded to its
/// canonical workspace with the native `read`/`write`/`edit` tools. `native` is only reachable when
/// a member writes it explicitly; it is never inherited from a missing key.
///
/// Strictness: the `loom_file_access` value is either a mode string or an object with exactly one
/// `mode` key. Any unknown key or unknown mode is an error — a typo must never silently fall back to
/// the unguarded policy.
pub(crate) fn mode_from_permissions(values: &Value) -> Result<PiFileAccessMode> {
    let Some(raw) = values.get(PI_FILE_ACCESS_KEY) else {
        return Ok(PiFileAccessMode::WorkspaceReadWrite);
    };
    let mode = match raw {
        Value::String(mode) => mode.as_str(),
        Value::Object(map) => {
            if let Some(unknown) = map.keys().find(|key| key.as_str() != "mode") {
                bail!("Pi permission {PI_FILE_ACCESS_KEY} has an unknown key: {unknown}");
            }
            match map.get("mode") {
                Some(Value::String(mode)) => mode.as_str(),
                Some(_) => bail!("Pi permission {PI_FILE_ACCESS_KEY}.mode must be a string"),
                None => bail!("Pi permission {PI_FILE_ACCESS_KEY}.mode is missing"),
            }
        }
        _ => bail!("Pi permission {PI_FILE_ACCESS_KEY} must be a mode string or an object"),
    };
    match mode {
        PI_FILE_ACCESS_NATIVE => Ok(PiFileAccessMode::Native),
        PI_FILE_ACCESS_WORKSPACE_READ_ONLY => Ok(PiFileAccessMode::WorkspaceReadOnly),
        PI_FILE_ACCESS_WORKSPACE_READ_WRITE => Ok(PiFileAccessMode::WorkspaceReadWrite),
        PI_FILE_ACCESS_WORKSPACE_WORKFLOW => Ok(PiFileAccessMode::WorkspaceWorkflow),
        other => bail!("Pi permission {PI_FILE_ACCESS_KEY} has an unsupported mode: {other}"),
    }
}

/// The Core-owned grant document written next to `binding.json` in the private Host root.
///
/// Keys are camelCase and match the guard's `loadGrant()` validation exactly; a mismatch there makes
/// the guard refuse every tool call, which is the intended fail-closed direction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PiFileGrant {
    pub schema: String,
    pub run_id: String,
    pub bot_id: String,
    pub execution_epoch: i64,
    pub workspace_real: String,
    pub allowed_tools: Vec<String>,
    pub expires_at_epoch_ms: i64,
    pub log_path: String,
    /// The LOOM claim this Run held when the grant was issued. Empty for a Run that is not bound to
    /// a LOOM Task; never a placeholder for a claim somebody else must have taken.
    pub claim_id: String,
    /// The fence generation of `claim_id`. `0` exactly when `claim_id` is empty.
    pub fence_generation: i64,
    /// The claim lease expiry in epoch milliseconds. `0` exactly when `claim_id` is empty.
    pub lease_expires_at_epoch_ms: i64,
    /// Whether this Run must present a live claim before every `write`/`edit`.
    ///
    /// `true` for a Run bound to a LOOM Task, including the window between the Run starting and its
    /// `loom.claim` (the claim triple above is still empty there); `false` for ordinary chat, which
    /// keeps exactly today's behaviour. `false` with a non-empty triple is not representable: a claim
    /// always implies the requirement.
    pub requires_claim: bool,
}

impl PiFileGrant {
    /// Build the grant for one Run. `Ok(None)` means the member chose the legacy native policy.
    ///
    /// `workspace` is the canonical execution root Core already selected for this AgentRun; a model,
    /// prompt or environment value can never supply it.
    /// `claim` is the live claim `loom::live_claim_for_run` reported for exactly this Run, or `None`
    /// when the Run holds none. It is read by the caller that owns the database connection: this
    /// module never opens one, so the grant can never disagree with the claim it was built from.
    /// `requires_claim` is that same read's LOOM-binding answer (`loom::loom_binding_for_run`): it is
    /// `true` before the claim exists, which is what makes a pre-claim write impossible instead of
    /// merely unlikely. A claim handed in without the flag still yields `requires_claim: true`.
    pub(crate) fn for_run(
        mode: PiFileAccessMode,
        run_id: &str,
        bot_id: &str,
        execution_epoch: i64,
        workspace: &Path,
        log_path: &Path,
        now_ms: i64,
        claim: Option<&LiveClaim>,
        requires_claim: bool,
    ) -> Result<Option<Self>> {
        if !mode.guarded() {
            return Ok(None);
        }
        if run_id.trim().is_empty() {
            bail!("Pi file grant requires a non-empty AgentRun id");
        }
        if bot_id.trim().is_empty() {
            bail!("Pi file grant requires a non-empty Agent id");
        }
        if execution_epoch < 1 {
            bail!("Pi file grant requires a positive execution epoch");
        }
        let workspace_real = dunce::canonicalize(workspace).with_context(|| {
            format!(
                "Pi file grant workspace is unresolvable: {}",
                workspace.display()
            )
        })?;
        if !workspace_real.is_absolute() {
            bail!("Pi file grant workspace must be absolute");
        }
        if !workspace_real.is_dir() {
            bail!("Pi file grant workspace must be a directory");
        }
        let expires_at_epoch_ms = now_ms
            .checked_add(PI_FILE_GRANT_TTL_MS)
            .context("Pi file grant expiry overflowed")?;
        let claim = grant_claim_fields(claim, run_id, now_ms)?;
        Ok(Some(Self {
            schema: PI_FILE_GRANT_SCHEMA.to_string(),
            run_id: run_id.to_string(),
            bot_id: bot_id.to_string(),
            execution_epoch,
            workspace_real: workspace_real.to_string_lossy().into_owned(),
            allowed_tools: mode
                .granted_tools()
                .iter()
                .map(|tool| (*tool).to_string())
                .collect(),
            expires_at_epoch_ms,
            log_path: log_path.to_string_lossy().into_owned(),
            claim_id: claim.map_or_else(String::new, |(claim_id, _, _)| claim_id.to_string()),
            fence_generation: claim.map_or(0, |(_, fence_generation, _)| fence_generation),
            lease_expires_at_epoch_ms: claim.map_or(0, |(_, _, lease)| lease),
            requires_claim: requires_claim || claim.is_some(),
        }))
    }

    /// Re-issue this grant for the claim the Run holds *now* (P0 step 3).
    ///
    /// The shared guard re-reads the grant document before every decision, so this is the whole of
    /// "Core re-issues the authorisation after `loom.claim`": only the claim triple and
    /// `requiresClaim` move. The Run/bot/epoch/workspace/tool/log/expiry identity is copied
    /// verbatim, so a re-issue can never re-point the guard at another Run or another workspace.
    ///
    /// A lease that already lapsed is never carried (the triple empties) but the requirement stays
    /// `true` — the fail-closed direction: the guard then refuses a write with `claim_missing`
    /// instead of silently falling back to pre-claim behaviour. `requires_claim` is monotone: it can
    /// be switched on by a binding or by the claim itself, never off.
    pub(crate) fn reissued_for_claim(
        &self,
        claim: Option<&LiveClaim>,
        requires_claim: bool,
        now_ms: i64,
    ) -> Result<Self> {
        let fields = grant_claim_fields(claim, &self.run_id, now_ms)?;
        let mut reissued = self.clone();
        reissued.requires_claim = self.requires_claim || requires_claim || fields.is_some();
        reissued.claim_id =
            fields.map_or_else(String::new, |(claim_id, _, _)| claim_id.to_string());
        reissued.fence_generation = fields.map_or(0, |(_, fence_generation, _)| fence_generation);
        reissued.lease_expires_at_epoch_ms = fields.map_or(0, |(_, _, lease)| lease);
        Ok(reissued)
    }

    /// Expired grants must never be presented to a Host.
    pub(crate) fn is_expired(&self, now_ms: i64) -> bool {
        now_ms >= self.expires_at_epoch_ms
    }

    /// The claim triple this grant presents, or `None` for a Run that holds no LOOM claim. An empty
    /// `claim_id` is the single source of truth: the fence and the lease are then `0` by construction.
    #[allow(clippy::unnecessary_lazy_evaluations)]
    pub(crate) fn claim(&self) -> Option<(&str, i64, i64)> {
        (!self.claim_id.is_empty()).then(|| {
            (
                self.claim_id.as_str(),
                self.fence_generation,
                self.lease_expires_at_epoch_ms,
            )
        })
    }

    /// Bind the grant to the exact Run/bot/epoch it was issued for.
    #[cfg(test)]
    pub(crate) fn binds(&self, run_id: &str, bot_id: &str, execution_epoch: i64) -> bool {
        self.run_id == run_id && self.bot_id == bot_id && self.execution_epoch == execution_epoch
    }

    /// Everything a re-issued grant must keep byte-identical (the shared guard's
    /// `sameGrantIdentity`). Only the claim triple and `requiresClaim` may move.
    pub(crate) fn same_identity(&self, other: &Self) -> bool {
        self.schema == other.schema
            && self.run_id == other.run_id
            && self.bot_id == other.bot_id
            && self.execution_epoch == other.execution_epoch
            && self.workspace_real == other.workspace_real
            && self.allowed_tools == other.allowed_tools
            && self.log_path == other.log_path
            && self.expires_at_epoch_ms == other.expires_at_epoch_ms
    }

    /// Parse the live grant document the shared guard reads, refusing anything that is not the
    /// launch identity this Host was issued. The guard re-reads the same file before every tool
    /// decision, so a re-issue may move only the claim triple and `requiresClaim` (see
    /// [`Self::reissued_for_claim`]); every other field is compared verbatim here.
    pub(crate) fn live_document(&self, bytes: &[u8]) -> Result<Self> {
        anyhow::ensure!(!bytes.is_empty(), "Pi file grant document is empty");
        anyhow::ensure!(
            bytes.len() <= 64 * 1024,
            "Pi file grant document exceeds its size bound"
        );
        let live: Self =
            serde_json::from_slice(bytes).context("Pi file grant document is unparsable")?;
        anyhow::ensure!(
            self.same_identity(&live),
            "Pi file grant document identity changed"
        );
        Ok(live)
    }

    /// Derive the one read-only child grant a Pi subagent may run under.
    ///
    /// The child is never a new authorization: it inherits the parent's Run/bot/epoch binding,
    /// canonical workspace, guard log identity and claim triple, and the tool set is narrowed to the
    /// single native `read` tool. The expiry may only narrow the parent's, and the child call id must
    /// identify this dispatch (never reuse the parent's Run id).
    pub(crate) fn read_only_child(
        &self,
        child_call_id: &str,
        expires_at_epoch_ms: i64,
        log_path: &Path,
    ) -> Result<Self> {
        let trimmed = child_call_id.trim();
        anyhow::ensure!(
            !trimmed.is_empty(),
            "Pi subagent requires a non-empty child call id"
        );
        anyhow::ensure!(
            trimmed == child_call_id && child_call_id.len() <= 128,
            "Pi subagent child call id is not a bounded identity"
        );
        anyhow::ensure!(
            !child_call_id.chars().any(char::is_control),
            "Pi subagent child call id contains control characters"
        );
        anyhow::ensure!(
            child_call_id != self.run_id,
            "Pi subagent child call id must not reuse the parent Run id"
        );
        anyhow::ensure!(
            self.allowed_tools.iter().any(|tool| tool == "read"),
            "Pi subagent parent grant does not include read"
        );
        anyhow::ensure!(
            expires_at_epoch_ms > 0 && expires_at_epoch_ms <= self.expires_at_epoch_ms,
            "Pi subagent expiry may only narrow the parent grant"
        );
        anyhow::ensure!(
            log_path.is_absolute(),
            "Pi subagent guard log must be absolute"
        );
        Ok(Self {
            schema: self.schema.clone(),
            run_id: child_call_id.to_string(),
            bot_id: self.bot_id.clone(),
            execution_epoch: self.execution_epoch,
            workspace_real: self.workspace_real.clone(),
            allowed_tools: PI_FILE_GRANT_READ_ONLY_TOOLS
                .iter()
                .map(|tool| (*tool).to_string())
                .collect(),
            expires_at_epoch_ms,
            log_path: log_path.to_string_lossy().into_owned(),
            claim_id: self.claim_id.clone(),
            fence_generation: self.fence_generation,
            lease_expires_at_epoch_ms: self.lease_expires_at_epoch_ms,
            requires_claim: self.requires_claim,
        })
    }

    /// Derive the one read-WRITE child grant a Pi subagent may run under inside an INDEPENDENT Git
    /// worktree (Wave 2).
    ///
    /// The derivation IS [`Self::read_only_child`]: the bounded child call id, the refusal to reuse
    /// the parent Run id, the absolute guard log, the parent's Run/bot/epoch/claim identity and an
    /// expiry that may only narrow are not restated here, so there is one child identity rule in the
    /// crate and this method cannot drift from it. What a write child changes is exactly:
    ///
    /// - `workspaceReal` becomes the CANONICAL root of the worktree Core created and verified for this
    ///   dispatch. It must be DISJOINT from the parent workspace — not the parent root itself, not a
    ///   directory below it, not a directory that contains it. Core's own Mission worktrees are
    ///   siblings of the repository root (`<repo parent>/<repo>-mission-NNN`), so an independent root
    ///   is the shape production already produces; anything else is a wiring bug that fails closed
    ///   instead of handing a child the parent's tree (or a directory that contains the parent).
    /// - the tool set becomes Pi's three native file tools, compared in order by the shared guard's
    ///   exact `GRANT_TOOL_SETS`. `bash`, arbitrary CLI and every extension/MCP tool stay outside by
    ///   construction: the list is a constant here, never an argument, and the parent must already
    ///   hold all three, so a child can never widen what its parent holds.
    ///
    /// Hard precondition: the parent must REQUIRE a claim and present a COMPLETE, still-live one
    /// (`claimId`, `fenceGeneration >= 1`, a lease in the future). A pre-claim parent in the r9 shape
    /// has an empty triple, so no write child is issued for it. The child's expiry is additionally
    /// capped by that lease, so the child can never outlive the authorisation it inherits.
    ///
    /// Revocation is deliberately NOT decided here: the dispatching runtime already re-reads the live
    /// parent grant on its own bounded loop and stops the child when it changes.
    ///
    /// The write-child dispatch is wired by `super::subagent` in the same wave; until that call site
    /// lands, the unit tests below are the only callers.
    pub(crate) fn worktree_write_child(
        &self,
        child_call_id: &str,
        expires_at_epoch_ms: i64,
        log_path: &Path,
        worktree: &Path,
    ) -> Result<Self> {
        let mut child = self.read_only_child(child_call_id, expires_at_epoch_ms, log_path)?;

        // The child may only hold what the parent already holds, and only the frozen three-tool set.
        for tool in PI_FILE_GRANT_READ_WRITE_TOOLS {
            anyhow::ensure!(
                self.allowed_tools.iter().any(|granted| granted == tool),
                "Pi worktree child parent grant does not include {tool}"
            );
        }

        // A write child is only ever issued under a complete, live claim. An ungated parent, the empty
        // triple of a pre-claim Run, a zero fence, or a lease that already lapsed is not one.
        anyhow::ensure!(
            self.requires_claim,
            "Pi worktree child requires a parent that is gated on a claim"
        );
        let Some((_, fence_generation, lease_expires_at_epoch_ms)) = self.claim() else {
            bail!("Pi worktree child requires a complete parent claim and fence");
        };
        anyhow::ensure!(
            fence_generation >= 1 && lease_expires_at_epoch_ms >= 1,
            "Pi worktree child requires a complete parent claim and fence"
        );
        anyhow::ensure!(
            lease_expires_at_epoch_ms > now_epoch_ms(),
            "Pi worktree child parent claim lease already lapsed"
        );
        anyhow::ensure!(
            expires_at_epoch_ms <= lease_expires_at_epoch_ms,
            "Pi worktree child expiry may not outlive the parent claim lease"
        );

        // The root the shared guard binds this child to, canonicalized HERE and immediately before the
        // grant is written: a symlink, junction or `..` in the caller's path can never re-point the
        // guard at another directory.
        let parent_real =
            dunce::canonicalize(Path::new(&self.workspace_real)).with_context(|| {
                format!(
                    "Pi worktree child parent workspace is unresolvable: {}",
                    self.workspace_real
                )
            })?;
        let worktree_real = dunce::canonicalize(worktree).with_context(|| {
            format!(
                "Pi worktree child root is unresolvable: {}",
                worktree.display()
            )
        })?;
        anyhow::ensure!(
            worktree_real.is_absolute(),
            "Pi worktree child root must be absolute"
        );
        anyhow::ensure!(
            worktree_real.is_dir(),
            "Pi worktree child root must be a directory"
        );
        let worktree_key = workspace_key(&worktree_real);
        let parent_key = workspace_key(&parent_real);
        anyhow::ensure!(
            !nested_or_equal(&parent_key, &worktree_key)
                && !nested_or_equal(&worktree_key, &parent_key),
            "Pi worktree child root must be a worktree independent of the parent workspace"
        );

        // The child's own decision log stays outside the tree the child may write: otherwise the model
        // could read (or overwrite) the evidence this dispatch is judged by.
        let log_directory = log_path
            .parent()
            .context("Pi worktree child guard log has no directory")?;
        let log_directory_real = dunce::canonicalize(log_directory).with_context(|| {
            format!(
                "Pi worktree child guard log directory is unresolvable: {}",
                log_directory.display()
            )
        })?;
        anyhow::ensure!(
            !nested_or_equal(&worktree_key, &workspace_key(&log_directory_real)),
            "Pi worktree child guard log must live outside the worktree"
        );

        child.workspace_real = worktree_real.to_string_lossy().into_owned();
        child.allowed_tools = PI_FILE_GRANT_READ_WRITE_TOOLS
            .iter()
            .map(|tool| (*tool).to_string())
            .collect();
        child.requires_claim = true;
        Ok(child)
    }

    pub(crate) fn to_document(&self) -> Result<Value> {
        serde_json::to_value(self).context("Pi file grant is not serializable")
    }
}

/// The comparison key the shared guard uses for workspace containment (its `compareKey`): separators
/// are unified to `/` and the path is case-folded on Windows, so this crate's independence check and
/// the guard's own `inside()` agree on what "below the workspace" means. A trailing separator is
/// dropped, which turns `C:\` into `c:` and `/` into the empty key — [`nested_or_equal`] then needs no
/// trailing-separator special case.
fn workspace_key(path: &Path) -> String {
    let unified = path.to_string_lossy().replace('\\', "/");
    let folded = if cfg!(windows) {
        unified.to_ascii_lowercase()
    } else {
        unified
    };
    folded.trim_end_matches('/').to_string()
}

/// `child` is `parent` itself, or lies below it. The split is on the separator, exactly like the
/// guard's `inside()`: a sibling whose NAME merely starts with the parent's name (`wt` versus
/// `wt-restart`) is not inside it.
fn nested_or_equal(parent: &str, child: &str) -> bool {
    if child == parent {
        return true;
    }
    if !child.starts_with(parent) {
        return false;
    }
    child.as_bytes().get(parent.len()) == Some(&b'/')
}

/// The claim triple a grant may carry, in (claimId, fenceGeneration, leaseExpiresAtEpochMs) form.
///
/// - `None` — this Run is not bound to a LOOM Task — yields an empty triple.
/// - A lease that already lapsed (or cannot be parsed) also yields an empty triple: `loom::lease_expired`
///   already treats such a lease as dead, so presenting it would claim a fence nobody holds.
/// - A claim that belongs to another Run, or has no identity/fence, is a Core wiring bug rather than
///   a timing accident, so the launch fails instead of emitting a half-bound grant.
fn grant_claim_fields<'a>(
    claim: Option<&'a LiveClaim>,
    run_id: &str,
    now_ms: i64,
) -> Result<Option<(&'a str, i64, i64)>> {
    let Some(claim) = claim else { return Ok(None) };
    if claim.agent_run_id != run_id {
        bail!("Pi file grant claim belongs to another AgentRun");
    }
    if claim.claim_id.trim().is_empty() {
        bail!("Pi file grant claim requires a non-empty claim id");
    }
    if claim.fence_generation < 1 {
        bail!("Pi file grant claim requires a positive fence generation");
    }
    let Some(lease_expires_at_epoch_ms) = lease_epoch_ms(&claim.lease_expires_at) else {
        return Ok(None);
    };
    if lease_expires_at_epoch_ms <= now_ms {
        return Ok(None);
    }
    Ok(Some((
        claim.claim_id.as_str(),
        claim.fence_generation,
        lease_expires_at_epoch_ms,
    )))
}

/// A claim lease is written as RFC 3339 by LOOM; the grant presents it as epoch milliseconds so the
/// guard compares one number. An unparsable value is "no live lease", never "0 ms is fine".
fn lease_epoch_ms(lease_expires_at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(lease_expires_at)
        .ok()
        .map(|expires| expires.timestamp_millis())
}

pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn temp_workspace(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("loom-pi-file-grant-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// The claim `loom::live_claim_for_run` would report, built directly here because these tests own
    /// the grant document, not the claim storage.
    fn live_claim(
        run_id: &str,
        claim_id: &str,
        fence_generation: i64,
        lease_expires_at_epoch_ms: i64,
    ) -> LiveClaim {
        LiveClaim {
            claim_id: claim_id.to_string(),
            agent_run_id: run_id.to_string(),
            fence_generation,
            lease_expires_at: chrono::DateTime::from_timestamp_millis(lease_expires_at_epoch_ms)
                .unwrap()
                .to_rfc3339(),
        }
    }

    #[test]
    fn absent_policy_defaults_to_read_write_but_explicit_native_is_unchanged() {
        // Absence is no longer the unguarded policy: a Run without a policy key is bounded to its
        // workspace with the three native file tools.
        assert_eq!(
            mode_from_permissions(&json!({})).unwrap(),
            PiFileAccessMode::WorkspaceReadWrite
        );
        assert_eq!(
            mode_from_permissions(&json!({ "unrelated": true })).unwrap(),
            PiFileAccessMode::WorkspaceReadWrite
        );
        // Only an explicit `native` keeps the legacy unguarded behaviour.
        assert_eq!(
            mode_from_permissions(&json!({ "loom_file_access": "native" })).unwrap(),
            PiFileAccessMode::Native
        );
        assert_eq!(
            mode_from_permissions(&json!({ "loom_file_access": { "mode": "native" } })).unwrap(),
            PiFileAccessMode::Native
        );
    }

    /// The child grant is narrowed by construction: same Run/bot/epoch/workspace/claim identity,
    /// exactly the `read` tool, and an expiry that can only shrink. Nothing a caller supplies can
    /// widen it (the tool set is a constant here, not an argument).
    #[test]
    fn read_only_child_grant_copies_identity_and_narrows_tools_and_expiry() {
        let workspace = temp_workspace("subagent-child");
        let now = 1_700_000_000_000;
        let parent = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            7,
            &workspace,
            &workspace.join("parent-guard.jsonl"),
            now,
            None,
            true,
        )
        .unwrap()
        .unwrap();
        let log = workspace.join("child-guard.jsonl");
        let child = parent
            .read_only_child("call-1", parent.expires_at_epoch_ms - 60_000, &log)
            .unwrap();
        assert_eq!(child.run_id, "call-1");
        assert_eq!(child.bot_id, parent.bot_id);
        assert_eq!(child.execution_epoch, parent.execution_epoch);
        assert_eq!(child.workspace_real, parent.workspace_real);
        assert_eq!(child.allowed_tools, ["read"]);
        assert_eq!(child.log_path, log.to_string_lossy().into_owned());
        assert_eq!(child.claim_id, parent.claim_id);
        assert_eq!(child.fence_generation, parent.fence_generation);
        assert_eq!(
            child.lease_expires_at_epoch_ms,
            parent.lease_expires_at_epoch_ms
        );
        assert_eq!(child.requires_claim, parent.requires_claim);
        assert_eq!(
            child.expires_at_epoch_ms,
            parent.expires_at_epoch_ms - 60_000
        );
        // The child document is the same 12-key shape the shared guard validates.
        let document = child.to_document().unwrap();
        assert_eq!(document.as_object().unwrap().len(), 12);
        assert_eq!(document["allowedTools"], json!(["read"]));
        // Widening or re-pointing the grant is refused, not clamped.
        assert!(
            parent
                .read_only_child("call-1", parent.expires_at_epoch_ms + 1, &log)
                .is_err()
        );
        assert!(
            parent
                .read_only_child(
                    "call-1",
                    parent.expires_at_epoch_ms,
                    Path::new("relative.jsonl")
                )
                .is_err()
        );
        assert!(
            parent
                .read_only_child("", parent.expires_at_epoch_ms - 1, &log)
                .is_err()
        );
        assert!(
            parent
                .read_only_child("   ", parent.expires_at_epoch_ms - 1, &log)
                .is_err()
        );
        assert!(
            parent
                .read_only_child("run-1", parent.expires_at_epoch_ms - 1, &log)
                .is_err()
        );
        assert!(
            parent
                .read_only_child(&"a".repeat(129), parent.expires_at_epoch_ms - 1, &log)
                .is_err()
        );
        std::fs::remove_dir_all(workspace).ok();
    }

    /// A parent grant that lost `read` can never derive a read child.
    #[test]
    fn read_only_child_requires_the_parent_to_carry_read() {
        let workspace = temp_workspace("subagent-no-read");
        let now = 1_700_000_000_000;
        let mut parent = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceReadOnly,
            "run-1",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            None,
            false,
        )
        .unwrap()
        .unwrap();
        parent.allowed_tools = vec!["write".to_string()];
        assert!(
            parent
                .read_only_child(
                    "call-1",
                    parent.expires_at_epoch_ms - 1,
                    &workspace.join("child.jsonl")
                )
                .is_err()
        );
        std::fs::remove_dir_all(workspace).ok();
    }

    /// The live document the guard re-reads may move only the claim; anything else is a different
    /// grant and must be refused instead of silently trusted.
    #[test]
    fn live_document_matches_the_launch_identity_exactly() {
        let workspace = temp_workspace("live-document");
        let now = 1_700_000_000_000;
        let launched = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceReadOnly,
            "run-1",
            "bot-1",
            3,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            None,
            false,
        )
        .unwrap()
        .unwrap();
        let bytes = serde_json::to_vec(&launched.to_document().unwrap()).unwrap();
        assert_eq!(launched.live_document(&bytes).unwrap(), launched);
        // A moved claim is still the same grant identity.
        let claim = live_claim("run-1", "claim-1", 2, now + 90_000);
        let reissued = launched
            .reissued_for_claim(Some(&claim), true, now)
            .unwrap();
        let moved = serde_json::to_vec(&reissued.to_document().unwrap()).unwrap();
        assert_eq!(launched.live_document(&moved).unwrap(), reissued);
        // A different Run/workspace/tool set/expiry/log is not this Host's document.
        let mut foreign = reissued.clone();
        foreign.run_id = "run-2".to_string();
        let bytes = serde_json::to_vec(&foreign.to_document().unwrap()).unwrap();
        assert!(launched.live_document(&bytes).is_err());
        let mut foreign = reissued.clone();
        foreign.allowed_tools = vec!["read".to_string(), "write".to_string()];
        let bytes = serde_json::to_vec(&foreign.to_document().unwrap()).unwrap();
        assert!(launched.live_document(&bytes).is_err());
        assert!(launched.live_document(b"").is_err());
        assert!(launched.live_document(b"not json").is_err());
        assert!(launched.live_document(&vec![b' '; 64 * 1024 + 1]).is_err());
        std::fs::remove_dir_all(workspace).ok();
    }

    #[test]
    fn guarded_modes_are_explicit() {
        for (value, expected) in [
            (
                json!("workspace_read_only"),
                PiFileAccessMode::WorkspaceReadOnly,
            ),
            (
                json!({ "mode": "workspace_read_only" }),
                PiFileAccessMode::WorkspaceReadOnly,
            ),
            (
                json!("workspace_read_write"),
                PiFileAccessMode::WorkspaceReadWrite,
            ),
            (
                json!({ "mode": "workspace_read_write" }),
                PiFileAccessMode::WorkspaceReadWrite,
            ),
            (
                json!("workspace_workflow"),
                PiFileAccessMode::WorkspaceWorkflow,
            ),
            (
                json!({ "mode": "workspace_workflow" }),
                PiFileAccessMode::WorkspaceWorkflow,
            ),
        ] {
            assert_eq!(
                mode_from_permissions(&json!({ "loom_file_access": value })).unwrap(),
                expected
            );
        }
        // Every guarded mode loads the guard; only the frozen tool list differs.
        assert!(PiFileAccessMode::WorkspaceReadOnly.guarded());
        assert!(PiFileAccessMode::WorkspaceReadWrite.guarded());
        assert!(PiFileAccessMode::WorkspaceWorkflow.guarded());
        assert!(!PiFileAccessMode::Native.guarded());
        assert!(PiFileAccessMode::Native.granted_tools().is_empty());
        // The legacy tool sets are untouched by the workflow mode.
        assert_eq!(
            PiFileAccessMode::WorkspaceReadOnly.granted_tools(),
            ["read"]
        );
        assert_eq!(
            PiFileAccessMode::WorkspaceReadWrite.granted_tools(),
            ["read", "write", "edit"]
        );
        assert_eq!(
            PiFileAccessMode::WorkspaceWorkflow.granted_tools(),
            [
                "read",
                "write",
                "edit",
                PI_LOOM_TOOL_NAME,
                PI_SHARE_PAGE_TOOL_NAME
            ]
        );
    }

    #[test]
    fn unknown_key_is_rejected_not_defaulted() {
        let error = mode_from_permissions(&json!({
            "loom_file_access": { "mode": "workspace_read_only", "workspaceRoot": "/tmp" }
        }))
        .unwrap_err()
        .to_string();
        assert!(error.contains("unknown key"), "{error}");
        let error = mode_from_permissions(&json!({
            "loom_file_access": { "mode": "workspace_read_write", "tools": ["read", "write"] }
        }))
        .unwrap_err()
        .to_string();
        assert!(error.contains("unknown key"), "{error}");
    }

    #[test]
    fn invalid_mode_is_rejected_not_defaulted() {
        for value in [
            json!("workspace"),
            json!("read-only"),
            json!("read-write"),
            json!("workspace_read_write "),
            json!("workspace_read_only,workspace_read_write"),
            json!(true),
            json!([1]),
        ] {
            assert!(
                mode_from_permissions(&json!({ "loom_file_access": value })).is_err(),
                "{value} must be rejected"
            );
        }
        assert!(mode_from_permissions(&json!({ "loom_file_access": { "mode": 3 } })).is_err());
        assert!(mode_from_permissions(&json!({ "loom_file_access": {} })).is_err());
    }

    #[test]
    fn native_policy_produces_no_grant() {
        let workspace = temp_workspace("native");
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::Native,
            "run-1",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now_epoch_ms(),
            None,
            false,
        )
        .unwrap();
        assert!(grant.is_none());
        std::fs::remove_dir_all(workspace).ok();
    }

    #[test]
    fn guarded_grant_is_typed_and_bounded() {
        let now = 1_700_000_000_000;
        // One table over both guarded modes: the document shape, identity binding and expiry are shared,
        // and only the frozen tool list differs.
        for (mode, expected_tools) in [
            (
                PiFileAccessMode::WorkspaceReadOnly,
                vec!["read".to_string()],
            ),
            (
                PiFileAccessMode::WorkspaceReadWrite,
                vec!["read".to_string(), "write".to_string(), "edit".to_string()],
            ),
            (
                PiFileAccessMode::WorkspaceWorkflow,
                vec![
                    "read".to_string(),
                    "write".to_string(),
                    "edit".to_string(),
                    PI_LOOM_TOOL_NAME.to_string(),
                    PI_SHARE_PAGE_TOOL_NAME.to_string(),
                ],
            ),
        ] {
            let workspace = temp_workspace(mode.as_str());
            let grant = PiFileGrant::for_run(
                mode,
                "run-1",
                "bot-1",
                7,
                &workspace,
                &workspace.join("guard.jsonl"),
                now,
                None,
                false,
            )
            .unwrap()
            .unwrap();
            assert_eq!(grant.allowed_tools, expected_tools);
            assert_eq!(grant.expires_at_epoch_ms, now + PI_FILE_GRANT_TTL_MS);
            assert!(grant.binds("run-1", "bot-1", 7));
            assert!(!grant.binds("run-2", "bot-1", 7));
            assert!(!grant.binds("run-1", "bot-2", 7));
            assert!(!grant.binds("run-1", "bot-1", 8));
            assert!(!grant.is_expired(now));
            assert!(grant.is_expired(now + PI_FILE_GRANT_TTL_MS));
            // `bash` and every extension/MCP tool are outside both policies by construction.
            for forbidden in ["bash", "mcp__server__tool", "write", "edit"] {
                if !expected_tools.iter().any(|tool| tool == forbidden) {
                    assert!(
                        !grant.allowed_tools.iter().any(|tool| tool == forbidden),
                        "{mode:?} must not grant {forbidden}"
                    );
                }
            }
            // Only the workflow policy carries the managed Core business tool, and only alongside the
            // three native file tools — never on its own.
            if mode == PiFileAccessMode::WorkspaceWorkflow {
                assert!(
                    grant
                        .allowed_tools
                        .iter()
                        .any(|tool| tool == PI_LOOM_TOOL_NAME)
                );
            } else {
                assert!(
                    !grant
                        .allowed_tools
                        .iter()
                        .any(|tool| tool == PI_LOOM_TOOL_NAME)
                );
            }
            // The document keys are exactly what the shared guard validates: eight identity/policy
            // keys plus the three claim fields and the one requirement flag, never more and never
            // fewer.
            let document = grant.to_document().unwrap();
            for key in [
                "schema",
                "runId",
                "botId",
                "executionEpoch",
                "workspaceReal",
                "allowedTools",
                "expiresAtEpochMs",
                "logPath",
                "claimId",
                "fenceGeneration",
                "leaseExpiresAtEpochMs",
                "requiresClaim",
            ] {
                assert!(
                    document.get(key).is_some(),
                    "grant document is missing {key}"
                );
            }
            assert_eq!(
                document.as_object().unwrap().len(),
                12,
                "the grant schema is eight identity keys plus the claim triple and the claim requirement"
            );
            // An unbound Run carries the empty claim triple and no claim requirement.
            assert_eq!(document["claimId"], json!(""));
            assert_eq!(document["fenceGeneration"], json!(0));
            assert_eq!(document["leaseExpiresAtEpochMs"], json!(0));
            assert_eq!(document["requiresClaim"], json!(false));
            assert!(!grant.requires_claim);
            assert!(grant.claim().is_none());
            assert_eq!(document["schema"], json!(PI_FILE_GRANT_SCHEMA));
            assert_eq!(document["allowedTools"], json!(expected_tools));
            std::fs::remove_dir_all(workspace).ok();
        }
    }

    #[test]
    fn epoch_and_identity_are_required() {
        let workspace = temp_workspace("identity");
        let log = workspace.join("guard.jsonl");
        let build = |run: &str, bot: &str, epoch: i64| {
            PiFileGrant::for_run(
                PiFileAccessMode::WorkspaceReadOnly,
                run,
                bot,
                epoch,
                &workspace,
                &log,
                now_epoch_ms(),
                None,
                false,
            )
        };
        assert!(build("", "bot-1", 1).is_err());
        assert!(build("run-1", "  ", 1).is_err());
        assert!(build("run-1", "bot-1", 0).is_err());
        assert!(build("run-1", "bot-1", -1).is_err());
        assert!(build("run-1", "bot-1", 1).unwrap().is_some());
        std::fs::remove_dir_all(workspace).ok();
    }

    #[test]
    fn missing_workspace_is_rejected() {
        let missing =
            std::env::temp_dir().join(format!("loom-pi-file-grant-missing-{}", std::process::id()));
        let error = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceReadOnly,
            "run-1",
            "bot-1",
            1,
            &missing,
            &missing.join("guard.jsonl"),
            now_epoch_ms(),
            None,
            false,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("unresolvable"), "{error}");
    }

    /// P0 step 2: a Run that holds a live LOOM claim presents that exact claim/fence/lease, and the
    /// rest of the grant keeps binding the Run/bot/epoch exactly as before.
    #[test]
    fn guarded_grant_carries_the_claim_fence_it_was_issued_under() {
        let workspace = temp_workspace("claim");
        let now = 1_700_000_000_000;
        let lease = now + 90_000;
        let claim = live_claim("run-1", "claim-1", 3, lease);
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            7,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            Some(&claim),
            true,
        )
        .unwrap()
        .unwrap();
        assert_eq!(grant.claim_id, "claim-1");
        assert_eq!(grant.fence_generation, 3);
        assert_eq!(grant.lease_expires_at_epoch_ms, lease);
        assert_eq!(grant.claim(), Some(("claim-1", 3, lease)));
        assert!(
            grant.requires_claim,
            "assertion a grant carrying a claim always requires one"
        );
        let document = grant.to_document().unwrap();
        assert_eq!(document.as_object().unwrap().len(), 12);
        assert_eq!(document["claimId"], json!("claim-1"));
        assert_eq!(document["fenceGeneration"], json!(3));
        assert_eq!(document["leaseExpiresAtEpochMs"], json!(lease));
        assert_eq!(document["requiresClaim"], json!(true));
        // The claim never loosens the Run/bot/epoch binding it was issued under.
        assert!(grant.binds("run-1", "bot-1", 7));
        assert!(!grant.binds("run-2", "bot-1", 7));
        assert!(!grant.binds("run-1", "bot-2", 7));
        assert!(!grant.binds("run-1", "bot-1", 8));

        // A claim that is not this Run's, or has no identity/fence, is a wiring bug: refuse to issue a
        // grant rather than emit a half-bound write authorisation.
        let foreign = live_claim("run-2", "claim-1", 3, lease);
        let error = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            7,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            Some(&foreign),
            true,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("another AgentRun"), "{error}");
        for (claim_id, fence_generation) in [("", 3), ("   ", 3), ("claim-1", 0), ("claim-1", -1)] {
            let invalid = live_claim("run-1", claim_id, fence_generation, lease);
            let error = PiFileGrant::for_run(
                PiFileAccessMode::WorkspaceWorkflow,
                "run-1",
                "bot-1",
                7,
                &workspace,
                &workspace.join("guard.jsonl"),
                now,
                Some(&invalid),
                true,
            )
            .unwrap_err()
            .to_string();
            assert!(
                error.contains("claim requires"),
                "{claim_id:?}/{fence_generation} must be rejected: {error}"
            );
        }
        std::fs::remove_dir_all(workspace).ok();
    }

    /// P0 step 2: a Run that is not bound to a LOOM Task carries no claim at all, which is what keeps
    /// ordinary chat behaviour unchanged.
    #[test]
    fn unbound_grant_carries_no_claim_fields() {
        let workspace = temp_workspace("unbound");
        let now = 1_700_000_000_000;
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceReadWrite,
            "run-1",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            None,
            false,
        )
        .unwrap()
        .unwrap();
        assert_eq!(grant.claim_id, "");
        assert_eq!(grant.fence_generation, 0);
        assert_eq!(grant.lease_expires_at_epoch_ms, 0);
        assert!(
            !grant.requires_claim,
            "assertion an unbound Run (ordinary chat) is never gated on a claim"
        );
        assert!(grant.claim().is_none());
        let document = grant.to_document().unwrap();
        assert_eq!(document["claimId"], json!(""));
        assert_eq!(document["fenceGeneration"], json!(0));
        assert_eq!(document["leaseExpiresAtEpochMs"], json!(0));
        assert_eq!(document["requiresClaim"], json!(false));
        assert_eq!(document.as_object().unwrap().len(), 12);
        std::fs::remove_dir_all(workspace).ok();
    }

    /// P0 step 2: an already-lapsed (or unreadable) lease is never presented to a Host as a live
    /// claim, even if the caller still hands it over.
    #[test]
    fn an_expired_claim_is_never_presented_to_a_host() {
        let workspace = temp_workspace("claim-expired");
        let now = 1_700_000_000_000;
        for claim in [
            live_claim("run-1", "claim-1", 2, now - 1),
            live_claim("run-1", "claim-1", 2, now),
        ] {
            let grant = PiFileGrant::for_run(
                PiFileAccessMode::WorkspaceWorkflow,
                "run-1",
                "bot-1",
                1,
                &workspace,
                &workspace.join("guard.jsonl"),
                now,
                Some(&claim),
                true,
            )
            .unwrap()
            .unwrap();
            assert_eq!(
                grant.claim_id, "",
                "assertion a lapsed claim lease is never carried into a write grant"
            );
            assert_eq!(grant.fence_generation, 0);
            assert_eq!(grant.lease_expires_at_epoch_ms, 0);
            assert!(grant.claim().is_none());
            assert!(
                grant.requires_claim,
                "assertion clearing a lapsed claim never clears the requirement"
            );
        }
        // An unparsable lease is dead too: LOOM's own `lease_expired` says so.
        let unreadable = LiveClaim {
            claim_id: "claim-1".to_string(),
            agent_run_id: "run-1".to_string(),
            fence_generation: 2,
            lease_expires_at: "not a timestamp".to_string(),
        };
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            Some(&unreadable),
            true,
        )
        .unwrap()
        .unwrap();
        assert!(
            grant.claim().is_none(),
            "assertion an unreadable claim lease is never reported as live"
        );
        std::fs::remove_dir_all(workspace).ok();
    }

    /// P0 step 3, the r9 shape: the Run is launched first and claims seconds later, so the grant Core
    /// issues carries `requiresClaim:true` with an EMPTY triple. That is what lets the shared guard
    /// refuse the first write instead of trusting a launch-time snapshot.
    #[test]
    fn a_bound_grant_requires_a_claim_before_the_run_claims() {
        let workspace = temp_workspace("pre-claim");
        let now = 1_700_000_000_000;
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            None,
            true,
        )
        .unwrap()
        .unwrap();
        assert!(
            grant.requires_claim,
            "assertion a Run bound to a LOOM Task requires a claim before it holds one"
        );
        assert!(grant.claim().is_none());
        assert_eq!(grant.claim_id, "");
        let document = grant.to_document().unwrap();
        assert_eq!(document["requiresClaim"], json!(true));
        assert_eq!(document["claimId"], json!(""));
        assert_eq!(
            document.as_object().unwrap().len(),
            12,
            "an unmet requirement still uses the one 12-key document"
        );
        std::fs::remove_dir_all(workspace).ok();
    }

    /// P0 step 3: the requirement is derived as an OR, so a caller can never present a claim while
    /// telling the shared guard that no claim is needed.
    #[test]
    fn a_claim_alone_switches_the_requirement_on() {
        let workspace = temp_workspace("claim-forces-requirement");
        let now = 1_700_000_000_000;
        let claim = live_claim("run-1", "claim-1", 1, now + 90_000);
        let grant = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            Some(&claim),
            false,
        )
        .unwrap()
        .unwrap();
        assert!(
            grant.requires_claim,
            "assertion presenting a claim always requires one"
        );
        assert_eq!(grant.to_document().unwrap()["requiresClaim"], json!(true));
        std::fs::remove_dir_all(workspace).ok();
    }

    /// P0 step 3: re-issuing the grant for the claim the Run holds now moves ONLY the claim triple
    /// and the requirement flag — never the Run/bot/epoch/workspace/tool/log/expiry identity the
    /// shared guard binds to. A lapsed lease empties the triple and keeps the requirement.
    #[test]
    fn reissuing_a_grant_moves_only_the_claim_it_was_bound_to() {
        let workspace = temp_workspace("reissue");
        let now = 1_700_000_000_000;
        let launched = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            4,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            None,
            true,
        )
        .unwrap()
        .unwrap();

        let claim = live_claim("run-1", "claim-1", 3, now + 90_000);
        let reissued = launched
            .reissued_for_claim(Some(&claim), true, now)
            .unwrap();
        assert_eq!(reissued.claim(), Some(("claim-1", 3, now + 90_000)));
        assert!(reissued.requires_claim);
        // The identity the guard validates is byte-identical: a re-issue can never re-point it.
        assert_eq!(reissued.schema, launched.schema);
        assert_eq!(reissued.run_id, launched.run_id);
        assert_eq!(reissued.bot_id, launched.bot_id);
        assert_eq!(reissued.execution_epoch, launched.execution_epoch);
        assert_eq!(reissued.workspace_real, launched.workspace_real);
        assert_eq!(reissued.allowed_tools, launched.allowed_tools);
        assert_eq!(reissued.log_path, launched.log_path);
        assert_eq!(
            reissued.expires_at_epoch_ms, launched.expires_at_epoch_ms,
            "assertion a claim re-issue never extends the grant expiry"
        );
        assert!(reissued.binds("run-1", "bot-1", 4));

        // A takeover hands the same Run a NEW fence: the re-issued document carries it, not the old one.
        let takeover = live_claim("run-1", "claim-2", 4, now + 120_000);
        let advanced = reissued
            .reissued_for_claim(Some(&takeover), true, now)
            .unwrap();
        assert_eq!(advanced.claim(), Some(("claim-2", 4, now + 120_000)));
        assert_ne!(advanced.claim_id, reissued.claim_id);

        // A lease that already lapsed is dropped from the document, but the requirement stays: the
        // guard must refuse that write with `claim_missing`, never fall back to pre-claim behaviour.
        let lapsed = advanced
            .reissued_for_claim(Some(&live_claim("run-1", "claim-2", 4, now - 1)), true, now)
            .unwrap();
        assert!(lapsed.claim().is_none());
        assert!(
            lapsed.requires_claim,
            "assertion a lapsed claim never switches the requirement off"
        );

        // An unbound Run stays unbound: re-issuing with no claim and no binding changes nothing.
        let plain = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceReadWrite,
            "run-2",
            "bot-1",
            1,
            &workspace,
            &workspace.join("guard.jsonl"),
            now,
            None,
            false,
        )
        .unwrap()
        .unwrap();
        assert_eq!(plain.reissued_for_claim(None, false, now).unwrap(), plain);
        // A claim that belongs to another Run is still a wiring bug, not a re-issue.
        let error = plain
            .reissued_for_claim(Some(&claim), true, now)
            .unwrap_err()
            .to_string();
        assert!(error.contains("another AgentRun"), "{error}");
        std::fs::remove_dir_all(workspace).ok();
    }

    /// A parent workspace plus independent sibling directories, in the shape Core's Mission worktrees
    /// have: a worktree is created BESIDE the repository root, never inside it.
    struct WorktreeFixture {
        base: PathBuf,
        parent: PathBuf,
        worktree: PathBuf,
    }

    fn worktree_fixture(name: &str) -> WorktreeFixture {
        let base =
            std::env::temp_dir().join(format!("loom-pi-worktree-{name}-{}", std::process::id()));
        let parent = base.join("repo");
        let worktree = base.join("repo-mission-002");
        std::fs::create_dir_all(&parent).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(parent.join("notes.md"), "parent\n").unwrap();
        std::fs::write(worktree.join("notes.md"), "child\n").unwrap();
        WorktreeFixture {
            base,
            parent,
            worktree,
        }
    }

    /// The parent grant a write-child dispatch starts from: some policy, bound to a live claim.
    fn live_parent_grant(fixture: &WorktreeFixture, mode: PiFileAccessMode) -> PiFileGrant {
        let now = now_epoch_ms();
        let claim = live_claim("run-1", "claim-1", 3, now + 90_000);
        PiFileGrant::for_run(
            mode,
            "run-1",
            "bot-1",
            7,
            &fixture.parent,
            &fixture.parent.join("guard.jsonl"),
            now,
            Some(&claim),
            true,
        )
        .unwrap()
        .unwrap()
    }

    /// Wave 2: the write child is bound to the INDEPENDENT worktree root Core verified, with exactly
    /// Pi's three native file tools, while every other identity field still comes from the parent.
    #[test]
    fn worktree_write_child_binds_the_independent_root_and_the_three_file_tools() {
        let fixture = worktree_fixture("child-root");
        let parent = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        let log = fixture.base.join("child-guard.jsonl");
        let deadline = parent.lease_expires_at_epoch_ms - 1_000;
        let child = parent
            .worktree_write_child("call-write-1", deadline, &log, &fixture.worktree)
            .unwrap();
        assert_eq!(child.run_id, "call-write-1");
        assert_eq!(child.bot_id, parent.bot_id);
        assert_eq!(child.execution_epoch, parent.execution_epoch);
        assert_eq!(
            child.workspace_real,
            dunce::canonicalize(&fixture.worktree)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        );
        assert_ne!(child.workspace_real, parent.workspace_real);
        assert_eq!(child.allowed_tools, ["read", "write", "edit"]);
        assert_eq!(child.expires_at_epoch_ms, deadline);
        assert_eq!(child.log_path, log.to_string_lossy().into_owned());
        assert_eq!(child.claim(), parent.claim());
        assert!(child.requires_claim);
        // The document is still the one 12-key shape the shared guard validates, and its tool list is
        // exactly the second `GRANT_TOOL_SETS` entry: no shell, no business tool, no MCP.
        let document = child.to_document().unwrap();
        assert_eq!(document.as_object().unwrap().len(), 12);
        assert_eq!(document["allowedTools"], json!(["read", "write", "edit"]));
        for forbidden in ["bash", PI_LOOM_TOOL_NAME, "mcp__server__tool"] {
            assert!(!child.allowed_tools.iter().any(|tool| tool == forbidden));
        }
        // A write child is a DIFFERENT guard identity: the parent's own document check refuses it.
        assert!(!parent.same_identity(&child));
        let bytes = serde_json::to_vec(&document).unwrap();
        assert!(parent.live_document(&bytes).is_err());
        // The parent grant itself is untouched by the derivation.
        assert_eq!(parent.run_id, "run-1");
        assert_eq!(
            parent.workspace_real,
            dunce::canonicalize(&fixture.parent)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        );
        assert_eq!(
            parent.allowed_tools,
            [
                "read",
                "write",
                "edit",
                PI_LOOM_TOOL_NAME,
                PI_SHARE_PAGE_TOOL_NAME
            ]
        );
        // A sibling whose NAME merely shares the child root's prefix is independent too: containment is
        // compared component-wise, never as a string prefix (the guard's `inside()` rule).
        let twin_root = fixture.base.join("repo-mission-002-restart");
        std::fs::create_dir_all(&twin_root).unwrap();
        let twin = parent
            .worktree_write_child("call-write-2", deadline, &log, &twin_root)
            .unwrap();
        assert_eq!(
            twin.workspace_real,
            dunce::canonicalize(&twin_root)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        );
        std::fs::remove_dir_all(fixture.base).ok();
    }

    /// A write child is never issued against the parent's own tree: the root must be disjoint.
    #[test]
    fn worktree_write_child_refuses_a_root_that_is_not_independent_of_the_parent() {
        let fixture = worktree_fixture("child-not-independent");
        let parent = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        let log = fixture.base.join("child-guard.jsonl");
        let deadline = parent.lease_expires_at_epoch_ms - 1_000;
        let nested = fixture.parent.join("sub");
        std::fs::create_dir_all(&nested).unwrap();
        for root in [
            fixture.parent.clone(),
            nested,
            fixture.parent.join("..").join("repo"),
            fixture.base.clone(),
        ] {
            let error = parent
                .worktree_write_child("call-write-1", deadline, &log, &root)
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("independent"),
                "{root:?} must be refused: {error}"
            );
        }
        // A missing root, and a regular file, are not worktrees either.
        let error = parent
            .worktree_write_child(
                "call-write-1",
                deadline,
                &log,
                &fixture.parent.join("missing"),
            )
            .unwrap_err()
            .to_string();
        assert!(error.contains("unresolvable"), "{error}");
        let file = fixture.base.join("not-a-directory");
        std::fs::write(&file, "x").unwrap();
        let error = parent
            .worktree_write_child("call-write-1", deadline, &log, &file)
            .unwrap_err()
            .to_string();
        assert!(error.contains("directory"), "{error}");
        std::fs::remove_dir_all(fixture.base).ok();
    }

    /// No write child without a complete, live parent claim — and none that outlives its lease.
    #[test]
    fn worktree_write_child_requires_a_complete_live_parent_claim() {
        let fixture = worktree_fixture("child-claim");
        let log = fixture.base.join("child-guard.jsonl");
        let now = now_epoch_ms();
        let deadline = now + 60_000;
        let derive = |grant: &PiFileGrant, expiry: i64| {
            grant
                .worktree_write_child("call-write-1", expiry, &log, &fixture.worktree)
                .unwrap_err()
                .to_string()
        };
        // The r9 window: a bound parent that has not claimed yet carries an empty triple.
        let pending = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceWorkflow,
            "run-1",
            "bot-1",
            7,
            &fixture.parent,
            &fixture.parent.join("guard.jsonl"),
            now,
            None,
            true,
        )
        .unwrap()
        .unwrap();
        let error = derive(&pending, deadline);
        assert!(error.contains("complete parent claim"), "{error}");
        // A lease that lapsed between the issue and this dispatch is not an authorisation.
        let mut lapsed = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        lapsed.lease_expires_at_epoch_ms = now - 1;
        let error = derive(&lapsed, deadline);
        assert!(error.contains("lapsed"), "{error}");
        // A zero fence is an incomplete claim.
        let mut no_fence = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        no_fence.fence_generation = 0;
        let error = derive(&no_fence, deadline);
        assert!(error.contains("complete parent claim"), "{error}");
        // An ordinary chat parent is not gated on a claim, so it can never issue a write child.
        let mut ungated = PiFileGrant::for_run(
            PiFileAccessMode::WorkspaceReadWrite,
            "run-1",
            "bot-1",
            7,
            &fixture.parent,
            &fixture.parent.join("guard.jsonl"),
            now,
            None,
            false,
        )
        .unwrap()
        .unwrap();
        ungated.claim_id = "claim-1".to_string();
        ungated.fence_generation = 1;
        ungated.lease_expires_at_epoch_ms = now + 60_000;
        let error = derive(&ungated, deadline);
        assert!(error.contains("gated on a claim"), "{error}");
        // The child can never outlive the lease it inherits ...
        let live = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        let error = derive(&live, live.lease_expires_at_epoch_ms + 1);
        assert!(error.contains("lease"), "{error}");
        // ... while a deadline at the very end of that lease is still accepted.
        assert!(
            live.worktree_write_child(
                "call-write-1",
                live.lease_expires_at_epoch_ms,
                &log,
                &fixture.worktree
            )
            .is_ok()
        );
        std::fs::remove_dir_all(fixture.base).ok();
    }

    /// A write child needs all three native file tools on the parent side: it never widens a parent.
    #[test]
    fn worktree_write_child_requires_the_parent_to_carry_all_three_file_tools() {
        let fixture = worktree_fixture("child-tools");
        let log = fixture.base.join("child-guard.jsonl");
        let read_only = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceReadOnly);
        let error = read_only
            .worktree_write_child(
                "call-write-1",
                read_only.lease_expires_at_epoch_ms - 1_000,
                &log,
                &fixture.worktree,
            )
            .unwrap_err()
            .to_string();
        assert!(error.contains("write"), "{error}");
        let mut half = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        half.allowed_tools = vec!["read".to_string(), "write".to_string()];
        let error = half
            .worktree_write_child(
                "call-write-1",
                half.lease_expires_at_epoch_ms - 1_000,
                &log,
                &fixture.worktree,
            )
            .unwrap_err()
            .to_string();
        assert!(error.contains("edit"), "{error}");
        std::fs::remove_dir_all(fixture.base).ok();
    }

    /// Every rule the read-only child already enforces is inherited, plus the write child's own rule
    /// that its decision log may not live inside the tree it may write.
    #[test]
    fn worktree_write_child_keeps_every_child_rule_and_its_log_outside_the_worktree() {
        let fixture = worktree_fixture("child-rules");
        let parent = live_parent_grant(&fixture, PiFileAccessMode::WorkspaceWorkflow);
        let log = fixture.base.join("child-guard.jsonl");
        let deadline = parent.lease_expires_at_epoch_ms - 1_000;
        for (child_call_id, log_path) in [
            ("".to_string(), log.clone()),
            ("   ".to_string(), log.clone()),
            ("run-1".to_string(), log.clone()),
            ("a".repeat(129), log.clone()),
            ("call-write-1".to_string(), PathBuf::from("relative.jsonl")),
        ] {
            assert!(
                parent
                    .worktree_write_child(&child_call_id, deadline, &log_path, &fixture.worktree)
                    .is_err(),
                "{child_call_id:?}/{log_path:?} must be refused"
            );
        }
        // The child's decision log may not live in the tree the child may write.
        let inside = dunce::canonicalize(&fixture.worktree)
            .unwrap()
            .join("guard.jsonl");
        let error = parent
            .worktree_write_child("call-write-1", deadline, &inside, &fixture.worktree)
            .unwrap_err()
            .to_string();
        assert!(error.contains("outside the worktree"), "{error}");
        // A log directory that cannot be probed is refused rather than trusted.
        let error = parent
            .worktree_write_child(
                "call-write-1",
                deadline,
                &fixture.base.join("missing").join("guard.jsonl"),
                &fixture.worktree,
            )
            .unwrap_err()
            .to_string();
        assert!(error.contains("unresolvable"), "{error}");
        std::fs::remove_dir_all(fixture.base).ok();
    }
}
