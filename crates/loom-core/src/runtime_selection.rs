//! Which shipped Runtimes this Core process may offer at all.
//!
//! `LOOM_ENABLED_RUNTIMES` is a process-level, comma separated allow list. It
//! exists so one deployment (and its tests) can shrink the Runtime surface
//! without a database migration or a wire-format change.
//!
//! Scope is deliberately narrow. The variable may only restrict the four
//! Runtimes named below; every other [`AdapterKind`] keeps exactly the behavior
//! it had before the variable existed. An entry that cannot be parsed (unknown
//! id, empty field, duplicate) fails that *item* closed instead of silently
//! widening or narrowing the list: an unreadable selection must never grant a
//! Runtime the operator did not write.
//!
//! The module also owns the unified dispatch-time *routing decision* for those
//! same four Runtimes. It is a pure value: no probe, no database write, no
//! process launch and no second scheduler. `agent_run` freeze,
//! `runtime_dispatch_blocker_for_connection` and `rebind_agent_run_runtime`
//! remain the only scheduler/dispatch seams; this module supplies the decision
//! and its traceable receipt.
//!
//! Exactly two substitutions exist and nothing else:
//!
//! * an unavailable Runtime may be replaced by a *verified packaged Pi bundle*
//!   — never by a PATH Pi and never by another product;
//! * a start that provably never produced a process may yield a successor route
//!   for that same verified bundle.
//!
//! Every installed-but-refused state (deployment selection, Claude policy,
//! explicit `LOOM_*_BIN` override, refused packaged bundle, disabled
//! installation, invalid path, changed entry identity) is *hard*: it is
//! reported and never silently replaced.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::agent_profile::{
    AdapterKind, AdapterPermissionConfig, DiscoveredRuntimeEntry, InstallationSource,
};

/// The environment variable owned by this module.
pub const ENABLED_RUNTIMES_ENV: &str = "LOOM_ENABLED_RUNTIMES";

/// Blocker code for "the operator did not enable this Runtime in this process".
///
/// Distinct from `runtime_disabled_by_policy` (a product decision) and from the
/// platform admission codes (evidence decisions), so callers can tell an
/// operator deployment knob from a product or evidence refusal.
pub const RUNTIME_NOT_ENABLED_BLOCKER_CODE: &str = "runtime_not_enabled";

/// The four Runtimes whose availability this variable selects.
///
/// This is the only place the four are spelled out; every gate in the Core
/// derives from it, so the scope can never drift between call sites.
pub const SELECTABLE_RUNTIMES: [AdapterKind; 4] = [
    AdapterKind::CodexCli,
    AdapterKind::Pi,
    AdapterKind::DeepseekHarness,
    AdapterKind::ClaudeCodeCli,
];

/// Canonical ids and their short aliases. Canonical ids win; aliases exist
/// because operators write `pi`/`dsh` far more often than the long form.
const RUNTIME_SELECTION_ALIASES: &[(&str, AdapterKind)] = &[
    ("codex-cli", AdapterKind::CodexCli),
    ("codex", AdapterKind::CodexCli),
    ("pi", AdapterKind::Pi),
    ("deepseek-harness", AdapterKind::DeepseekHarness),
    ("dsh", AdapterKind::DeepseekHarness),
    ("claude-code-cli", AdapterKind::ClaudeCodeCli),
    ("claude", AdapterKind::ClaudeCodeCli),
];

/// One token of the variable, resolved or rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeSelectionItem {
    /// A shipped Runtime the operator named.
    Enabled(AdapterKind),
    /// A token that names nothing this Core can start.
    Invalid,
}

/// Parse one raw token. Surrounding whitespace is ignored; everything else is
/// matched exactly (case-sensitively), so `PI` and `codex-cli-2` are invalid
/// rather than being coerced into a neighbor.
pub fn parse_runtime_selection_item(raw: &str) -> RuntimeSelectionItem {
    let token = raw.trim();
    if token.is_empty() {
        return RuntimeSelectionItem::Invalid;
    }
    RUNTIME_SELECTION_ALIASES
        .iter()
        .find(|(id, _)| *id == token)
        .map(|(_, kind)| RuntimeSelectionItem::Enabled(*kind))
        .unwrap_or(RuntimeSelectionItem::Invalid)
}

/// Parse the whole variable.
///
/// * `None` (variable absent) or an all-blank value selects every selectable
///   Runtime: the default deployment is unchanged.
/// * Otherwise the result is exactly the set of named Runtimes. Invalid and
///   duplicate tokens are dropped, so a typo leaves that Runtime off (fail
///   closed) rather than enabling something else.
pub fn parse_enabled_runtimes(raw: Option<&str>) -> BTreeSet<AdapterKind> {
    let Some(raw) = raw else {
        return SELECTABLE_RUNTIMES.into_iter().collect();
    };
    if raw.trim().is_empty() {
        return SELECTABLE_RUNTIMES.into_iter().collect();
    }
    raw.split(',')
        .filter_map(|token| match parse_runtime_selection_item(token) {
            RuntimeSelectionItem::Enabled(kind) => Some(kind),
            RuntimeSelectionItem::Invalid => None,
        })
        .collect()
}

/// Whether one Runtime is available in this process.
///
/// Runtimes outside [`SELECTABLE_RUNTIMES`] always return `true`: the variable
/// must not change any behavior it was never scoped to.
pub fn runtime_enabled_by_selection(enabled: &BTreeSet<AdapterKind>, kind: AdapterKind) -> bool {
    if !SELECTABLE_RUNTIMES.contains(&kind) {
        return true;
    }
    enabled.contains(&kind)
}

/// Read the variable once for this call. This is the only environment read for
/// the feature; tests exercise the pure functions above instead of mutating the
/// process environment.
pub fn enabled_runtimes_from_process() -> BTreeSet<AdapterKind> {
    parse_enabled_runtimes(std::env::var(ENABLED_RUNTIMES_ENV).ok().as_deref())
}

/// [`runtime_enabled_by_selection`] against the process environment.
pub fn runtime_enabled_in_process(kind: AdapterKind) -> bool {
    runtime_enabled_by_selection(&enabled_runtimes_from_process(), kind)
}

// ---------------------------------------------------------------------------
// Unified routing decision
// ---------------------------------------------------------------------------
//
// `LOOM_ENABLED_RUNTIMES` answers "may this process offer the Runtime at all".
// The routing decision below answers the dispatch-time question for those same
// four Runtimes: which already-verified entry carries this Run, what exactly was
// frozen with it, whether an unavailable Runtime may be replaced, and what a
// failed start may become.
//
// It is a value, not a subsystem. There is no scheduler, timer, queue or
// background check here, and it never launches a process or writes a row.
//
// Receipts are trusted in-process values: they are `Serialize` for logs, are
// never `Deserialize`d back into authority, and their unkeyed SHA-256 digest
// detects corruption rather than authenticating a decision. Real verification
// stays with `crate::embedded_pi` and `VerifiedDiscoveredRuntimeEntry`.

/// The Adapter permission schema this Core pins into a routing receipt.
///
/// A receipt never reinterprets saved permission values; it records which
/// shipped schema and which saved values were frozen.
pub const ADAPTER_PERMISSION_SCHEMA_VERSION: i64 = 1;

/// Canonical digest of one saved Adapter permission configuration.
///
/// Permission *meaning* stays with the Adapter policy; the digest only pins
/// which saved values a receipt froze.
pub fn adapter_permission_config_digest(
    permissions: &AdapterPermissionConfig,
) -> anyhow::Result<String> {
    crate::command::canonical_json_digest(&serde_json::to_value(permissions)?)
}

/// Whether a Pi route is the verified packaged bundle or the user's own Pi.
///
/// Both are [`AdapterKind::Pi`]: Pi identity is the Adapter, and the source only
/// records which installation the route pins.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PiInstallationSource {
    Bundled,
    External,
}

impl PiInstallationSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bundled => "bundled",
            Self::External => "external",
        }
    }
}

/// Verified provenance of the packaged Pi bundle a route is bound to.
///
/// The fields are private and the only constructor is crate-internal, so a
/// caller cannot assert that a bundle was verified. `crate::embedded_pi` owns
/// manifest, per-file hash and tree-digest verification, and `runtime_discovery`
/// is the only producer of this record.
///
/// `Serialize` exists for wire/log output only. There is deliberately no
/// `Deserialize`: a routing record is an in-process value, and rehydrating one
/// would silently turn serialized text into verified provenance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledPiProvenance {
    launcher: String,
    pi_version: String,
    tree_sha256: String,
}

impl BundledPiProvenance {
    /// Minted only from a verified bundle.
    pub(crate) fn verified(launcher: String, pi_version: String, tree_sha256: String) -> Self {
        Self {
            launcher,
            pi_version,
            tree_sha256,
        }
    }

    pub fn launcher(&self) -> &str {
        &self.launcher
    }

    pub fn pi_version(&self) -> &str {
        &self.pi_version
    }

    pub fn tree_sha256(&self) -> &str {
        &self.tree_sha256
    }
}

/// The durable installation a route would freeze.
///
/// A frozen Run addresses an `AdapterInstallation`, so routing never invents one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommittedInstallation {
    pub installation_id: String,
    pub installation_generation: i64,
}

/// Discovery evidence about one launchable entry.
///
/// Nothing here is caller-asserted: the entry is the AgentProfile evidence of a
/// `VerifiedDiscoveredRuntimeEntry` (path, fingerprint, source and entrypoint
/// locator all verified there) and bundled provenance can only come from
/// manifest verification. The constructor is crate-internal so `runtime_discovery`
/// stays the only intended producer; routing never re-derives a fingerprint and
/// never upgrades a claimed path into verified evidence on its own.
#[derive(Debug, Clone)]
pub struct DiscoveredRouteEvidence {
    entry: DiscoveredRuntimeEntry,
    search_environment_generation: i64,
    pi_source: Option<PiInstallationSource>,
    bundled_pi: Option<BundledPiProvenance>,
}

impl DiscoveredRouteEvidence {
    pub(crate) fn from_verified_entry(
        entry: DiscoveredRuntimeEntry,
        search_environment_generation: i64,
        pi_source: Option<PiInstallationSource>,
        bundled_pi: Option<BundledPiProvenance>,
    ) -> Self {
        Self {
            entry,
            search_environment_generation,
            pi_source,
            bundled_pi,
        }
    }

    pub fn entry(&self) -> &DiscoveredRuntimeEntry {
        &self.entry
    }

    pub fn search_environment_generation(&self) -> i64 {
        self.search_environment_generation
    }

    pub fn pi_source(&self) -> Option<PiInstallationSource> {
        self.pi_source
    }

    pub fn bundled_pi(&self) -> Option<&BundledPiProvenance> {
        self.bundled_pi.as_ref()
    }
}

/// A closed set of evidence defects that make a route unfreezable.
///
/// These are correctness refusals, not availability facts: they must never be
/// confused with `RuntimeHardUnavailableReason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeEvidenceDefect {
    PermissionAdapterMismatch,
    PermissionSchemaUnsupported,
    PermissionsUnreadable,
    InstallationMissing,
    ExecutableMissing,
    IdentityMissing,
    AdapterMismatch,
    PiSourceMissing,
    PiSourceUnexpected,
    BundledPiProvenanceMissing,
    BundledPiLauncherMismatch,
    InstallationGenerationInvalid,
    SearchEpochInvalid,
    RunEpochInvalid,
    RunIdentityMissing,
    ReceiptUnreadable,
}

impl RuntimeEvidenceDefect {
    pub const fn code(self) -> &'static str {
        match self {
            Self::PermissionAdapterMismatch => "runtime_permission_adapter_mismatch",
            Self::PermissionSchemaUnsupported => "runtime_permission_schema_mismatch",
            Self::PermissionsUnreadable => "runtime_permissions_unreadable",
            Self::InstallationMissing => "adapter_installation_missing",
            Self::ExecutableMissing => "runtime_executable_missing",
            Self::IdentityMissing => "runtime_identity_missing",
            Self::AdapterMismatch => "runtime_adapter_mismatch",
            Self::PiSourceMissing => "runtime_pi_source_missing",
            Self::PiSourceUnexpected => "runtime_pi_source_unexpected",
            Self::BundledPiProvenanceMissing => "runtime_bundled_pi_provenance_missing",
            Self::BundledPiLauncherMismatch => "runtime_bundled_pi_launcher_mismatch",
            Self::InstallationGenerationInvalid => "runtime_installation_generation_invalid",
            Self::SearchEpochInvalid => "runtime_search_epoch_invalid",
            Self::RunEpochInvalid => "runtime_run_epoch_invalid",
            Self::RunIdentityMissing => "runtime_run_identity_missing",
            Self::ReceiptUnreadable => "runtime_routing_receipt_unreadable",
        }
    }
}

/// The immutable launch identity a routing receipt freezes.
///
/// It pins the installation identity and source, the verified executable
/// identity, the packaged-bundle provenance (when the route is the bundled Pi),
/// the saved permission values and both identity epochs. A later observation is
/// compared against it by `fence` rather than by any health or model flag.
///
/// `Serialize` is for wire/log output. There is no `Deserialize` on purpose: this
/// is a trusted in-process value, never a persisted artifact to rehydrate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenRuntimeRoute {
    pub adapter_kind: AdapterKind,
    pub installation_id: String,
    pub installation_generation: i64,
    pub search_environment_generation: i64,
    pub executable_path: String,
    pub executable_fingerprint: String,
    pub source: InstallationSource,
    pub entrypoint_locator_compatibility: Option<String>,
    pub pi_source: Option<PiInstallationSource>,
    pub bundled_pi: Option<BundledPiProvenance>,
    pub permissions_digest: String,
    pub permission_schema_version: i64,
}

impl FrozenRuntimeRoute {
    /// Freeze verified discovery evidence plus the installation being addressed.
    ///
    /// Fail closed: a Pi route must name its source, a bundled Pi route must
    /// carry provenance that matches its own launcher, and the saved permissions
    /// must belong to the same Adapter. Nothing here trusts a model flag.
    pub fn freeze(
        evidence: &DiscoveredRouteEvidence,
        installation: &CommittedInstallation,
        permissions: &AdapterPermissionConfig,
    ) -> Result<Self, RuntimeEvidenceDefect> {
        let entry = evidence.entry();
        if entry.adapter_kind != permissions.adapter_kind {
            return Err(RuntimeEvidenceDefect::PermissionAdapterMismatch);
        }
        if installation.installation_id.trim().is_empty() {
            return Err(RuntimeEvidenceDefect::InstallationMissing);
        }
        if installation.installation_generation < 1 {
            return Err(RuntimeEvidenceDefect::InstallationGenerationInvalid);
        }
        if evidence.search_environment_generation() < 1 {
            return Err(RuntimeEvidenceDefect::SearchEpochInvalid);
        }
        if entry.executable_path.trim().is_empty() {
            return Err(RuntimeEvidenceDefect::ExecutableMissing);
        }
        if entry.executable_fingerprint.trim().is_empty() {
            return Err(RuntimeEvidenceDefect::IdentityMissing);
        }
        if permissions.schema_version != ADAPTER_PERMISSION_SCHEMA_VERSION {
            return Err(RuntimeEvidenceDefect::PermissionSchemaUnsupported);
        }
        let pi_source = match (entry.adapter_kind, evidence.pi_source()) {
            (AdapterKind::Pi, Some(source)) => Some(source),
            (AdapterKind::Pi, None) => return Err(RuntimeEvidenceDefect::PiSourceMissing),
            (_, Some(_)) => return Err(RuntimeEvidenceDefect::PiSourceUnexpected),
            (_, None) => None,
        };
        let bundled_pi = match (pi_source, evidence.bundled_pi()) {
            (Some(PiInstallationSource::Bundled), Some(provenance)) => {
                if provenance.launcher().trim().is_empty()
                    || provenance.pi_version().trim().is_empty()
                    || provenance.tree_sha256().trim().is_empty()
                {
                    return Err(RuntimeEvidenceDefect::BundledPiProvenanceMissing);
                }
                if !same_runtime_path(provenance.launcher(), &entry.executable_path) {
                    return Err(RuntimeEvidenceDefect::BundledPiLauncherMismatch);
                }
                Some(provenance.clone())
            }
            (Some(PiInstallationSource::Bundled), None) => {
                return Err(RuntimeEvidenceDefect::BundledPiProvenanceMissing);
            }
            (_, Some(_)) => return Err(RuntimeEvidenceDefect::PiSourceUnexpected),
            (_, None) => None,
        };
        let permissions_digest = adapter_permission_config_digest(permissions)
            .map_err(|_| RuntimeEvidenceDefect::PermissionsUnreadable)?;
        Ok(Self {
            adapter_kind: entry.adapter_kind,
            installation_id: installation.installation_id.clone(),
            installation_generation: installation.installation_generation,
            search_environment_generation: evidence.search_environment_generation(),
            executable_path: entry.executable_path.clone(),
            executable_fingerprint: entry.executable_fingerprint.clone(),
            source: entry.source,
            entrypoint_locator_compatibility: entry
                .entrypoint_locator_identity
                .as_ref()
                .map(|identity| identity.compatibility_fingerprint.clone()),
            pi_source,
            bundled_pi,
            permissions_digest,
            permission_schema_version: permissions.schema_version,
        })
    }

    /// A bundled Pi route is only meaningful with verified provenance.
    pub fn is_verified_bundled_pi(&self) -> bool {
        self.adapter_kind == AdapterKind::Pi
            && self.pi_source == Some(PiInstallationSource::Bundled)
            && self.bundled_pi.is_some()
    }

    /// Compare this frozen route with a freshly discovered one.
    ///
    /// `None` means the frozen launch identity is still current. The search
    /// environment epoch is deliberately *not* a fence: it records which
    /// discovery pass produced the evidence, not which program will launch.
    pub fn fence(&self, current: &Self) -> Option<RuntimeRouteFence> {
        if self.adapter_kind != current.adapter_kind {
            return Some(RuntimeRouteFence::Adapter);
        }
        if self.pi_source != current.pi_source {
            return Some(RuntimeRouteFence::PiSource);
        }
        if self.installation_id != current.installation_id
            || self.installation_generation != current.installation_generation
        {
            return Some(RuntimeRouteFence::Installation);
        }
        match (self.bundled_pi.as_ref(), current.bundled_pi.as_ref()) {
            (Some(frozen), Some(observed)) => {
                if frozen.tree_sha256() != observed.tree_sha256()
                    || frozen.pi_version() != observed.pi_version()
                    || !same_runtime_path(frozen.launcher(), observed.launcher())
                {
                    return Some(RuntimeRouteFence::BundledPi);
                }
            }
            (None, None) => {}
            _ => return Some(RuntimeRouteFence::BundledPi),
        }
        if !same_runtime_path(&self.executable_path, &current.executable_path)
            || self.entrypoint_locator_compatibility != current.entrypoint_locator_compatibility
        {
            return Some(RuntimeRouteFence::Path);
        }
        if self.executable_fingerprint != current.executable_fingerprint {
            return Some(RuntimeRouteFence::Snapshot);
        }
        if self.permissions_digest != current.permissions_digest
            || self.permission_schema_version != current.permission_schema_version
        {
            return Some(RuntimeRouteFence::Permissions);
        }
        None
    }
}

/// Which part of a frozen launch identity stopped matching.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeRouteFence {
    Adapter,
    PiSource,
    Installation,
    BundledPi,
    Path,
    Snapshot,
    Permissions,
}

impl RuntimeRouteFence {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Adapter => "runtime_adapter_mismatch",
            Self::PiSource => "runtime_pi_identity_changed",
            Self::Installation => "runtime_installation_changed",
            Self::BundledPi => "runtime_bundled_pi_changed",
            Self::Path => "runtime_path_invalid",
            Self::Snapshot => "runtime_snapshot_changed",
            Self::Permissions => "runtime_permissions_changed",
        }
    }
}

/// Installed, configured or selected but refused.
///
/// None of these may be replaced automatically: each one is a decision that was
/// already taken (operator, product policy or verified identity), and a
/// substitution would hide it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeHardUnavailableReason {
    DeploymentSelectionDisabled,
    ClaudePolicyDisabled,
    ExplicitOverrideRefused,
    PackagedBundleRefused,
    InstallationDisabled,
    InstallationPathInvalid,
    EntryIdentityChanged,
    PiSourceChanged,
}

impl RuntimeHardUnavailableReason {
    pub const fn code(self) -> &'static str {
        match self {
            Self::DeploymentSelectionDisabled => RUNTIME_NOT_ENABLED_BLOCKER_CODE,
            Self::ClaudePolicyDisabled => {
                crate::runtime_platform_admission::RUNTIME_DISABLED_BY_POLICY_BLOCKER_CODE
            }
            Self::ExplicitOverrideRefused => "runtime_override_refused",
            Self::PackagedBundleRefused => "runtime_packaged_bundle_refused",
            Self::InstallationDisabled => "adapter_installation_disabled",
            Self::InstallationPathInvalid => "runtime_path_invalid",
            Self::EntryIdentityChanged => "runtime_snapshot_changed",
            Self::PiSourceChanged => "runtime_pi_identity_changed",
        }
    }
}

/// What discovery proved about the requested Runtime.
///
/// `NotInstalled` is the only state an automatic substitution may replace;
/// `HardUnavailable` never is.
#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum RuntimeAvailability {
    InstalledUsable(DiscoveredRouteEvidence),
    NotInstalled { diagnostic_code: String },
    HardUnavailable(RuntimeHardUnavailableReason),
}

/// Whether the verified packaged Pi bundle may take over an unavailable Runtime.
///
/// Only [`RuntimeFallbackAvailability::VerifiedBundledPi`] can produce a fallback
/// route, and it always carries the committed installation the frozen Run must
/// address. Core never invents an installation identity.
#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum RuntimeFallbackAvailability {
    NotConfigured,
    Unverified,
    VerifiedBundledPi {
        evidence: DiscoveredRouteEvidence,
        installation: Option<CommittedInstallation>,
        permissions: AdapterPermissionConfig,
    },
}

/// Why this Core refuses to start one Runtime for any purpose.
///
/// Shared by the discovery gate and the routing decision, so a refusal reason
/// cannot drift between "may we launch" and "which Runtime carries the Run".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeLaunchRefusal {
    DeploymentSelection,
    ClaudeRuntimePolicy,
}

impl RuntimeLaunchRefusal {
    pub const fn code(self) -> &'static str {
        match self {
            Self::DeploymentSelection => RUNTIME_NOT_ENABLED_BLOCKER_CODE,
            Self::ClaudeRuntimePolicy => {
                crate::runtime_platform_admission::RUNTIME_DISABLED_BY_POLICY_BLOCKER_CODE
            }
        }
    }

    pub const fn hard_reason(self) -> RuntimeHardUnavailableReason {
        match self {
            Self::DeploymentSelection => RuntimeHardUnavailableReason::DeploymentSelectionDisabled,
            Self::ClaudeRuntimePolicy => RuntimeHardUnavailableReason::ClaudePolicyDisabled,
        }
    }
}

/// The one launch gate for the four scoped Runtimes, with its refusal reason.
///
/// Precedence is fixed and matches the shipped gate: the Claude product policy
/// refuses first, then the deployment selection. Every other Adapter is
/// unaffected by both.
pub fn runtime_launch_refusal_with_policy(
    enabled: &BTreeSet<AdapterKind>,
    claude_runtime_enabled_by_policy: bool,
    kind: AdapterKind,
) -> Option<RuntimeLaunchRefusal> {
    if kind == AdapterKind::ClaudeCodeCli && !claude_runtime_enabled_by_policy {
        return Some(RuntimeLaunchRefusal::ClaudeRuntimePolicy);
    }
    if !runtime_enabled_by_selection(enabled, kind) {
        return Some(RuntimeLaunchRefusal::DeploymentSelection);
    }
    None
}

/// [`runtime_launch_refusal_with_policy`] against the process environment.
pub fn runtime_launch_refusal_with_selection(
    enabled: &BTreeSet<AdapterKind>,
    kind: AdapterKind,
) -> Option<RuntimeLaunchRefusal> {
    runtime_launch_refusal_with_policy(
        enabled,
        crate::runtime_platform_admission::claude_runtime_enabled_by_policy_opt_in(),
        kind,
    )
}

/// Deployment selection plus product policy for one routing decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeRoutingPolicy {
    enabled: BTreeSet<AdapterKind>,
    claude_runtime_enabled_by_policy: bool,
}

impl RuntimeRoutingPolicy {
    pub fn new(enabled: BTreeSet<AdapterKind>, claude_runtime_enabled_by_policy: bool) -> Self {
        Self {
            enabled,
            claude_runtime_enabled_by_policy,
        }
    }

    /// The unconfigured deployment: every selectable Runtime, Claude included.
    pub fn every_selectable() -> Self {
        Self::new(SELECTABLE_RUNTIMES.into_iter().collect(), true)
    }

    /// Read the process once. This is the only environment read for routing.
    pub fn from_process() -> Self {
        Self::new(
            enabled_runtimes_from_process(),
            crate::runtime_platform_admission::claude_runtime_enabled_by_policy_opt_in(),
        )
    }

    pub fn enabled(&self) -> &BTreeSet<AdapterKind> {
        &self.enabled
    }

    pub fn launch_refusal(&self, kind: AdapterKind) -> Option<RuntimeLaunchRefusal> {
        runtime_launch_refusal_with_policy(
            &self.enabled,
            self.claude_runtime_enabled_by_policy,
            kind,
        )
    }
}

/// How the requested Runtime was chosen.
///
/// The distinction is the whole fallback policy: only an automatic selection may
/// be replaced. A pinned selection is a saved member/operator decision, so an
/// absent or refused installation is reported instead of replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeSelectionIntent {
    /// LOOM's managed default for this Runtime: a verified packaged Pi bundle may
    /// take over when nothing usable is installed.
    Automatic,
    /// The saved configuration or an operator pinned this Runtime and, for Pi,
    /// which installation is meant. Nothing replaces it automatically.
    Pinned,
}

/// One dispatch-time routing request.
///
/// `run_id`/`run_epoch` are the `AgentRun` identity the decision belongs to. The
/// receipt keeps both, so a successor can only ever continue the same Run.
#[derive(Debug, Clone)]
pub struct RuntimeRoutingRequest {
    pub requested: AdapterKind,
    pub selection: RuntimeSelectionIntent,
    /// Which Pi installation the selection means; `Some` exactly for Pi.
    pub pi_source: Option<PiInstallationSource>,
    pub installation: CommittedInstallation,
    pub permissions: AdapterPermissionConfig,
    pub run_id: String,
    pub run_epoch: i64,
}

/// How the receipt was produced.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeRoutingDisposition {
    /// The requested Runtime itself carries the Run.
    Selected,
    /// The verified packaged Pi bundle carries the Run instead.
    FallbackVerifiedBundledPi,
}

/// Evidence about one start that did not produce a usable Run.
///
/// The classes are closed on purpose: policy may only replace a start that
/// provably never produced a process. `ProcessNeverStarted` is admissible only
/// when the caller also proved the attempt wrote no workspace, config or
/// credential state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "class", rename_all = "snake_case")]
pub enum RuntimeStartFailureEvidence {
    ProcessNeverStarted { code: String },
    ApprovalDenied { code: String },
    IntegrityFailure { code: String },
    UnknownEffects { code: String },
    InputDelivered { code: String },
}

impl RuntimeStartFailureEvidence {
    pub fn code(&self) -> &str {
        match self {
            Self::ProcessNeverStarted { code }
            | Self::ApprovalDenied { code }
            | Self::IntegrityFailure { code }
            | Self::UnknownEffects { code }
            | Self::InputDelivered { code } => code,
        }
    }

    /// Only a start that never produced a process may yield a successor.
    pub fn is_provably_pre_side_effect(&self) -> bool {
        matches!(self, Self::ProcessNeverStarted { .. })
    }
}

/// The predecessor this receipt succeeded.
///
/// It records the predecessor's sealed digest *and* the selection facts that
/// allowed it, so an audit can tell a pinned decision from an automatic one
/// without re-deriving them from the current request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSuccessorLink {
    pub predecessor_digest: String,
    pub predecessor_kind: AdapterKind,
    pub predecessor_selection: RuntimeSelectionIntent,
    pub predecessor_pi_source: Option<PiInstallationSource>,
    pub failure: RuntimeStartFailureEvidence,
}

/// Why a start failure may not become a successor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeSuccessorRefusal {
    PredecessorUnsealed,
    SuccessorUnsealed,
    RunMismatch,
    RequestChanged,
    PredecessorPinned,
    SelectionChanged,
    SourceChanged,
    NotPreSideEffect,
    NotAutomaticFallback,
    RouteUnchanged,
}

impl RuntimeSuccessorRefusal {
    pub const fn code(self) -> &'static str {
        match self {
            Self::PredecessorUnsealed => "runtime_successor_predecessor_unsealed",
            Self::SuccessorUnsealed => "runtime_successor_unsealed",
            Self::RunMismatch => "runtime_successor_run_mismatch",
            Self::RequestChanged => "runtime_successor_request_changed",
            Self::PredecessorPinned => "runtime_successor_predecessor_pinned",
            Self::SelectionChanged => "runtime_successor_selection_changed",
            Self::SourceChanged => "runtime_successor_source_changed",
            Self::NotPreSideEffect => "runtime_successor_not_pre_side_effect",
            Self::NotAutomaticFallback => "runtime_successor_not_automatic_fallback",
            Self::RouteUnchanged => "runtime_successor_route_unchanged",
        }
    }
}

/// Why no automatic fallback target was available.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeFallbackRefusal {
    SelectionPinned,
    NotConfigured,
    Unverified,
    TargetNotEnabled,
    TargetNotCommitted,
    TargetIdentityMismatch,
}

impl RuntimeFallbackRefusal {
    pub const fn code(self) -> &'static str {
        match self {
            Self::SelectionPinned => "runtime_fallback_selection_pinned",
            Self::NotConfigured => "runtime_fallback_target_missing",
            Self::Unverified => "runtime_fallback_target_unverified",
            Self::TargetNotEnabled => "runtime_fallback_target_not_enabled",
            Self::TargetNotCommitted => "runtime_fallback_target_not_committed",
            Self::TargetIdentityMismatch => "runtime_fallback_target_identity_mismatch",
        }
    }
}

/// The traceable record of one routing decision.
///
/// The receipt is a trusted in-process value, not a persisted artifact: it keeps
/// the selection facts that authorized the decision, the frozen route and the
/// successor link, and `Serialize` exists for logging. There is no `Deserialize`,
/// so nothing can rehydrate a receipt into authority.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRoutingReceipt {
    requested_kind: AdapterKind,
    requested_permissions_digest: String,
    selection: RuntimeSelectionIntent,
    requested_pi_source: Option<PiInstallationSource>,
    disposition: RuntimeRoutingDisposition,
    route: FrozenRuntimeRoute,
    run_id: String,
    run_epoch: i64,
    successor_of: Option<RuntimeSuccessorLink>,
    digest: String,
}

impl RuntimeRoutingReceipt {
    #[allow(clippy::too_many_arguments)]
    fn seal(
        requested_kind: AdapterKind,
        requested_permissions_digest: String,
        selection: RuntimeSelectionIntent,
        requested_pi_source: Option<PiInstallationSource>,
        disposition: RuntimeRoutingDisposition,
        route: FrozenRuntimeRoute,
        run_id: String,
        run_epoch: i64,
        successor_of: Option<RuntimeSuccessorLink>,
    ) -> Result<Self, RuntimeEvidenceDefect> {
        let mut receipt = Self {
            requested_kind,
            requested_permissions_digest,
            selection,
            requested_pi_source,
            disposition,
            route,
            run_id,
            run_epoch,
            successor_of,
            digest: String::new(),
        };
        receipt.digest = Self::digest_of(&receipt)?;
        Ok(receipt)
    }

    fn digest_of(receipt: &Self) -> Result<String, RuntimeEvidenceDefect> {
        let mut unsigned = receipt.clone();
        unsigned.digest.clear();
        let body = serde_json::to_value(&unsigned)
            .map_err(|_| RuntimeEvidenceDefect::ReceiptUnreadable)?;
        crate::command::canonical_json_digest(&body)
            .map_err(|_| RuntimeEvidenceDefect::ReceiptUnreadable)
    }

    pub fn requested_kind(&self) -> AdapterKind {
        self.requested_kind
    }

    /// Digest of the permissions the Run asked for, kept even when a fallback
    /// launches a different Runtime with different permission values.
    pub fn requested_permissions_digest(&self) -> &str {
        &self.requested_permissions_digest
    }

    /// How the requested Runtime was chosen: `Pinned` receipts are never replaced
    /// automatically and never yield a successor.
    pub fn selection(&self) -> RuntimeSelectionIntent {
        self.selection
    }

    /// Which Pi installation the selection asked for; `Some` exactly for Pi.
    pub fn requested_pi_source(&self) -> Option<PiInstallationSource> {
        self.requested_pi_source
    }

    pub fn disposition(&self) -> RuntimeRoutingDisposition {
        self.disposition
    }

    pub fn route(&self) -> &FrozenRuntimeRoute {
        &self.route
    }

    /// The Adapter that will actually launch, which is the requested one unless a
    /// fallback was recorded.
    pub fn selected_kind(&self) -> AdapterKind {
        self.route.adapter_kind
    }

    /// The `AgentRun` this decision belongs to.
    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn run_epoch(&self) -> i64 {
        self.run_epoch
    }

    pub fn successor_of(&self) -> Option<&RuntimeSuccessorLink> {
        self.successor_of.as_ref()
    }

    pub fn digest(&self) -> &str {
        &self.digest
    }

    /// Recompute the digest over the receipt body.
    ///
    /// This is an unkeyed SHA-256 over the sealed fields, so it detects corruption
    /// and accidental edits of an in-process receipt. It is **not**
    /// authentication: anyone able to build these values can reproduce a digest.
    pub fn digest_is_valid(&self) -> bool {
        Self::digest_of(self).is_ok_and(|digest| digest == self.digest)
    }
}

/// Why a routing decision produced no route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeRoutingBlockerCause {
    HardUnavailable(RuntimeHardUnavailableReason),
    FallbackUnavailable(RuntimeFallbackRefusal),
    InvalidEvidence(RuntimeEvidenceDefect),
    SuccessorRefused(RuntimeSuccessorRefusal),
}

impl RuntimeRoutingBlockerCause {
    pub fn code(&self) -> &'static str {
        match self {
            Self::HardUnavailable(reason) => reason.code(),
            Self::FallbackUnavailable(reason) => reason.code(),
            Self::InvalidEvidence(defect) => defect.code(),
            Self::SuccessorRefused(refusal) => refusal.code(),
        }
    }
}

/// A refusal, attributable to one requested Runtime and one closed cause.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRoutingBlocker {
    pub code: &'static str,
    pub requested_kind: AdapterKind,
    pub cause: RuntimeRoutingBlockerCause,
    /// The discovery diagnostic that said *why* the requested Runtime was absent,
    /// so a fallback refusal never loses that evidence.
    pub diagnostic_code: Option<String>,
}

/// The unified outcome for one requested Runtime.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
#[allow(clippy::large_enum_variant)]
pub enum RuntimeRoutingDecision {
    /// Not one of the four scoped Runtimes: this module makes no decision and
    /// the caller keeps its existing behavior.
    NotScoped {
        requested_kind: AdapterKind,
    },
    Blocked {
        blocker: RuntimeRoutingBlocker,
    },
    Route {
        receipt: RuntimeRoutingReceipt,
    },
}

impl RuntimeRoutingDecision {
    pub fn receipt(&self) -> Option<&RuntimeRoutingReceipt> {
        match self {
            Self::Route { receipt } => Some(receipt),
            _ => None,
        }
    }

    pub fn blocker(&self) -> Option<&RuntimeRoutingBlocker> {
        match self {
            Self::Blocked { blocker } => Some(blocker),
            _ => None,
        }
    }

    pub fn selected_kind(&self) -> Option<AdapterKind> {
        self.receipt().map(RuntimeRoutingReceipt::selected_kind)
    }

    pub fn is_not_scoped(&self) -> bool {
        matches!(self, Self::NotScoped { .. })
    }
}

fn blocked(
    requested_kind: AdapterKind,
    cause: RuntimeRoutingBlockerCause,
) -> RuntimeRoutingDecision {
    blocked_with_diagnostic(requested_kind, cause, None)
}

fn blocked_with_diagnostic(
    requested_kind: AdapterKind,
    cause: RuntimeRoutingBlockerCause,
    diagnostic_code: Option<String>,
) -> RuntimeRoutingDecision {
    RuntimeRoutingDecision::Blocked {
        blocker: RuntimeRoutingBlocker {
            code: cause.code(),
            requested_kind,
            cause,
            diagnostic_code,
        },
    }
}

fn route(
    request: &RuntimeRoutingRequest,
    requested_permissions_digest: String,
    disposition: RuntimeRoutingDisposition,
    evidence: &DiscoveredRouteEvidence,
    installation: &CommittedInstallation,
    permissions: &AdapterPermissionConfig,
) -> RuntimeRoutingDecision {
    match FrozenRuntimeRoute::freeze(evidence, installation, permissions) {
        Ok(route) => {
            if disposition == RuntimeRoutingDisposition::FallbackVerifiedBundledPi
                && !route.is_verified_bundled_pi()
            {
                return blocked(
                    request.requested,
                    RuntimeRoutingBlockerCause::FallbackUnavailable(
                        RuntimeFallbackRefusal::TargetIdentityMismatch,
                    ),
                );
            }
            match RuntimeRoutingReceipt::seal(
                request.requested,
                requested_permissions_digest,
                request.selection,
                request.pi_source,
                disposition,
                route,
                request.run_id.clone(),
                request.run_epoch,
                None,
            ) {
                Ok(receipt) => RuntimeRoutingDecision::Route { receipt },
                Err(defect) => blocked(
                    request.requested,
                    RuntimeRoutingBlockerCause::InvalidEvidence(defect),
                ),
            }
        }
        Err(defect) => blocked(
            request.requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(defect),
        ),
    }
}

/// Decide which Runtime carries one Run, and freeze exactly what was decided.
///
/// The four scoped Runtimes share this one function; unscoped Adapters get
/// [`RuntimeRoutingDecision::NotScoped`] so their existing behavior is untouched.
pub fn route_runtime(
    request: &RuntimeRoutingRequest,
    availability: RuntimeAvailability,
    fallback: RuntimeFallbackAvailability,
    policy: &RuntimeRoutingPolicy,
) -> RuntimeRoutingDecision {
    let requested = request.requested;
    if !SELECTABLE_RUNTIMES.contains(&requested) {
        return RuntimeRoutingDecision::NotScoped {
            requested_kind: requested,
        };
    }
    if request.run_id.trim().is_empty() {
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(RuntimeEvidenceDefect::RunIdentityMissing),
        );
    }
    if request.run_epoch < 1 {
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(RuntimeEvidenceDefect::RunEpochInvalid),
        );
    }
    if request.permissions.adapter_kind != requested {
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(
                RuntimeEvidenceDefect::PermissionAdapterMismatch,
            ),
        );
    }
    if request.permissions.schema_version != ADAPTER_PERMISSION_SCHEMA_VERSION {
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(
                RuntimeEvidenceDefect::PermissionSchemaUnsupported,
            ),
        );
    }
    // Pi carries two installations behind one Adapter, so the selection must say
    // which one it means; nothing here may guess.
    if request.pi_source.is_some() != (requested == AdapterKind::Pi) {
        let defect = if requested == AdapterKind::Pi {
            RuntimeEvidenceDefect::PiSourceMissing
        } else {
            RuntimeEvidenceDefect::PiSourceUnexpected
        };
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(defect),
        );
    }
    let requested_permissions_digest = adapter_permission_config_digest(&request.permissions);
    let Ok(requested_permissions_digest) = requested_permissions_digest else {
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::InvalidEvidence(
                RuntimeEvidenceDefect::PermissionsUnreadable,
            ),
        );
    };
    if let Some(refusal) = policy.launch_refusal(requested) {
        return blocked(
            requested,
            RuntimeRoutingBlockerCause::HardUnavailable(refusal.hard_reason()),
        );
    }
    match availability {
        RuntimeAvailability::HardUnavailable(reason) => blocked(
            requested,
            RuntimeRoutingBlockerCause::HardUnavailable(reason),
        ),
        RuntimeAvailability::InstalledUsable(evidence) => {
            if evidence.entry().adapter_kind != requested {
                return blocked(
                    requested,
                    RuntimeRoutingBlockerCause::InvalidEvidence(
                        RuntimeEvidenceDefect::AdapterMismatch,
                    ),
                );
            }
            // A Pi selection only ever selects the installation it named: a PATH Pi
            // may not stand in for the packaged bundle, or the reverse.
            if requested == AdapterKind::Pi && request.pi_source != evidence.pi_source() {
                return blocked(
                    requested,
                    RuntimeRoutingBlockerCause::HardUnavailable(
                        RuntimeHardUnavailableReason::PiSourceChanged,
                    ),
                );
            }
            route(
                request,
                requested_permissions_digest,
                RuntimeRoutingDisposition::Selected,
                &evidence,
                &request.installation,
                &request.permissions,
            )
        }
        RuntimeAvailability::NotInstalled { diagnostic_code } => route_verified_bundled_pi(
            request,
            requested_permissions_digest,
            fallback,
            policy,
            diagnostic_code,
        ),
    }
}

fn route_verified_bundled_pi(
    request: &RuntimeRoutingRequest,
    requested_permissions_digest: String,
    fallback: RuntimeFallbackAvailability,
    policy: &RuntimeRoutingPolicy,
    absence_diagnostic: String,
) -> RuntimeRoutingDecision {
    let requested = request.requested;
    let refuse = |reason: RuntimeFallbackRefusal| {
        blocked_with_diagnostic(
            requested,
            RuntimeRoutingBlockerCause::FallbackUnavailable(reason),
            Some(absence_diagnostic.clone()),
        )
    };
    // Only a pinned selection refuses automatic substitution on absence. An
    // automatic selection — including one that meant the user's own external Pi —
    // may be carried by the verified packaged bundle; the receipt records both the
    // requested source and the selected one, and the available path still refuses
    // any source change (`PiSourceChanged`).
    if request.selection == RuntimeSelectionIntent::Pinned {
        return refuse(RuntimeFallbackRefusal::SelectionPinned);
    }
    match fallback {
        RuntimeFallbackAvailability::NotConfigured => refuse(RuntimeFallbackRefusal::NotConfigured),
        RuntimeFallbackAvailability::Unverified => refuse(RuntimeFallbackRefusal::Unverified),
        RuntimeFallbackAvailability::VerifiedBundledPi {
            evidence,
            installation,
            permissions,
        } => {
            if policy.launch_refusal(AdapterKind::Pi).is_some() {
                return refuse(RuntimeFallbackRefusal::TargetNotEnabled);
            }
            let Some(installation) = installation else {
                return refuse(RuntimeFallbackRefusal::TargetNotCommitted);
            };
            if evidence.entry().adapter_kind != AdapterKind::Pi
                || evidence.pi_source() != Some(PiInstallationSource::Bundled)
                || evidence.bundled_pi().is_none()
            {
                return refuse(RuntimeFallbackRefusal::TargetIdentityMismatch);
            }
            route(
                request,
                requested_permissions_digest,
                RuntimeRoutingDisposition::FallbackVerifiedBundledPi,
                &evidence,
                &installation,
                &permissions,
            )
        }
    }
}

/// Turn a provably pre-side-effect start failure into a traceable successor.
///
/// A successor may only continue the *same* Run and the *same* request: both
/// receipts must be sealed, carry the same Run identity and epoch, the same
/// requested Runtime and saved permissions, and the same selection intent and
/// requested Pi source. A pinned predecessor never yields a successor, even when
/// the candidate successor is automatic. Beyond that, only the verified packaged
/// Pi fallback qualifies, only when the launch never produced a process, and only
/// when it actually changes the route. An approval denial, an integrity failure,
/// unknown effects or a start that already delivered input never reach a
/// successor.
pub fn successor_after_start_failure(
    predecessor: &RuntimeRoutingReceipt,
    failure: RuntimeStartFailureEvidence,
    successor: RuntimeRoutingReceipt,
) -> RuntimeRoutingDecision {
    let refuse = |refusal: RuntimeSuccessorRefusal| {
        blocked(
            predecessor.requested_kind(),
            RuntimeRoutingBlockerCause::SuccessorRefused(refusal),
        )
    };
    if !predecessor.digest_is_valid() {
        return refuse(RuntimeSuccessorRefusal::PredecessorUnsealed);
    }
    if !successor.digest_is_valid() {
        return refuse(RuntimeSuccessorRefusal::SuccessorUnsealed);
    }
    if predecessor.run_id != successor.run_id || predecessor.run_epoch != successor.run_epoch {
        return refuse(RuntimeSuccessorRefusal::RunMismatch);
    }
    // A pinned decision is a hard preference: nothing automatic may continue it.
    if predecessor.selection == RuntimeSelectionIntent::Pinned {
        return refuse(RuntimeSuccessorRefusal::PredecessorPinned);
    }
    if predecessor.selection != successor.selection {
        return refuse(RuntimeSuccessorRefusal::SelectionChanged);
    }
    if predecessor.requested_pi_source != successor.requested_pi_source {
        return refuse(RuntimeSuccessorRefusal::SourceChanged);
    }
    if predecessor.requested_kind != successor.requested_kind
        || predecessor.requested_permissions_digest != successor.requested_permissions_digest
    {
        return refuse(RuntimeSuccessorRefusal::RequestChanged);
    }
    if !failure.is_provably_pre_side_effect() {
        return refuse(RuntimeSuccessorRefusal::NotPreSideEffect);
    }
    if successor.disposition != RuntimeRoutingDisposition::FallbackVerifiedBundledPi
        || !successor.route.is_verified_bundled_pi()
    {
        return refuse(RuntimeSuccessorRefusal::NotAutomaticFallback);
    }
    if successor.route.installation_id == predecessor.route.installation_id
        && successor.route.executable_fingerprint == predecessor.route.executable_fingerprint
    {
        return refuse(RuntimeSuccessorRefusal::RouteUnchanged);
    }
    match RuntimeRoutingReceipt::seal(
        successor.requested_kind,
        successor.requested_permissions_digest.clone(),
        successor.selection,
        successor.requested_pi_source,
        successor.disposition,
        successor.route.clone(),
        successor.run_id.clone(),
        successor.run_epoch,
        Some(RuntimeSuccessorLink {
            predecessor_digest: predecessor.digest.clone(),
            predecessor_kind: predecessor.requested_kind,
            predecessor_selection: predecessor.selection,
            predecessor_pi_source: predecessor.requested_pi_source,
            failure,
        }),
    ) {
        Ok(receipt) => RuntimeRoutingDecision::Route { receipt },
        Err(defect) => blocked(
            predecessor.requested_kind(),
            RuntimeRoutingBlockerCause::InvalidEvidence(defect),
        ),
    }
}

/// Runtime paths are already canonical here (discovery canonicalizes and hides
/// Windows verbatim prefixes), so identity comparison is exact except for the
/// case-insensitive Windows filesystem.
pub(crate) fn same_runtime_path(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_ids_and_short_aliases_resolve_to_one_runtime_each() {
        for (raw, expected) in [
            ("codex-cli", AdapterKind::CodexCli),
            ("codex", AdapterKind::CodexCli),
            ("pi", AdapterKind::Pi),
            ("deepseek-harness", AdapterKind::DeepseekHarness),
            ("dsh", AdapterKind::DeepseekHarness),
            ("claude-code-cli", AdapterKind::ClaudeCodeCli),
            ("claude", AdapterKind::ClaudeCodeCli),
            ("  pi  ", AdapterKind::Pi),
        ] {
            assert_eq!(
                parse_runtime_selection_item(raw),
                RuntimeSelectionItem::Enabled(expected),
                "{raw}"
            );
        }
        for raw in [
            "",
            " ",
            "adapter",
            "opencode-cli",
            "cursor",
            "PI",
            "Pi",
            "dsh2",
            "codex-cli-2",
            "claude-code",
            "pi,",
            "deepseek_harness",
        ] {
            assert_eq!(
                parse_runtime_selection_item(raw),
                RuntimeSelectionItem::Invalid,
                "{raw}"
            );
        }
    }

    #[test]
    fn absent_or_blank_selection_enables_all_four() {
        let all: BTreeSet<AdapterKind> = SELECTABLE_RUNTIMES.into_iter().collect();
        assert_eq!(parse_enabled_runtimes(None), all);
        assert_eq!(parse_enabled_runtimes(Some("")), all);
        assert_eq!(parse_enabled_runtimes(Some("  \t\n")), all);
    }

    #[test]
    fn explicit_selection_enables_only_named_runtimes_and_drops_invalid_items() {
        assert_eq!(
            parse_enabled_runtimes(Some("pi")),
            BTreeSet::from([AdapterKind::Pi])
        );
        // Order, padding and duplicates do not matter.
        assert_eq!(
            parse_enabled_runtimes(Some(" dsh , codex ,pi,pi ")),
            BTreeSet::from([
                AdapterKind::DeepseekHarness,
                AdapterKind::CodexCli,
                AdapterKind::Pi
            ])
        );
        // An invalid item fails only itself closed: `claude` stays off even
        // though a neighboring token is valid.
        assert_eq!(
            parse_enabled_runtimes(Some("pi,nonsense")),
            BTreeSet::from([AdapterKind::Pi])
        );
        // A selection with nothing recognizable enables nothing at all.
        assert!(parse_enabled_runtimes(Some("nonsense,,")).is_empty());
    }

    #[test]
    fn selection_only_restricts_the_four_scoped_runtimes() {
        let only_pi = parse_enabled_runtimes(Some("pi"));
        assert!(runtime_enabled_by_selection(&only_pi, AdapterKind::Pi));
        for kind in [
            AdapterKind::CodexCli,
            AdapterKind::DeepseekHarness,
            AdapterKind::ClaudeCodeCli,
        ] {
            assert!(!runtime_enabled_by_selection(&only_pi, kind), "{kind:?}");
        }
        // Every unscoped Adapter keeps its pre-existing availability.
        for kind in AdapterKind::ALL {
            if SELECTABLE_RUNTIMES.contains(&kind) {
                continue;
            }
            assert!(
                runtime_enabled_by_selection(&only_pi, kind),
                "{kind:?} must not be affected by {ENABLED_RUNTIMES_ENV}"
            );
        }
        assert!(runtime_enabled_by_selection(
            &BTreeSet::new(),
            AdapterKind::OpencodeCli
        ));
    }
}

/// Regressions for the unified routing decision. Pure values only: no probe, no
/// launch, no database, no process environment.
///
/// Kept as its own module after the legacy selection module so this change stays
/// additive; the routing decision is a separate concern from the variable parser.
#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod routing_tests {
    use super::*;
    use serde_json::json;

    fn adapter_permissions(kind: AdapterKind) -> AdapterPermissionConfig {
        AdapterPermissionConfig {
            adapter_kind: kind,
            schema_version: ADAPTER_PERMISSION_SCHEMA_VERSION,
            values: json!({"mode": "runtime_default"}),
        }
    }

    fn committed(installation_id: &str, installation_generation: i64) -> CommittedInstallation {
        CommittedInstallation {
            installation_id: installation_id.to_string(),
            installation_generation,
        }
    }

    fn entry(kind: AdapterKind, path: &str, fingerprint: &str) -> DiscoveredRuntimeEntry {
        DiscoveredRuntimeEntry {
            adapter_kind: kind,
            executable_path: path.to_string(),
            source: InstallationSource::InheritedPath,
            executable_fingerprint: fingerprint.to_string(),
            entrypoint_locator_identity: None,
        }
    }

    fn discovered(kind: AdapterKind, path: &str, fingerprint: &str) -> DiscoveredRouteEvidence {
        discovered_at(kind, path, fingerprint, 3)
    }

    fn discovered_at(
        kind: AdapterKind,
        path: &str,
        fingerprint: &str,
        search_environment_generation: i64,
    ) -> DiscoveredRouteEvidence {
        DiscoveredRouteEvidence::from_verified_entry(
            entry(kind, path, fingerprint),
            search_environment_generation,
            // Pi is the only Adapter with two installations behind one kind.
            (kind == AdapterKind::Pi).then_some(PiInstallationSource::External),
            None,
        )
    }

    const BUNDLED_LAUNCHER: &str = "/opt/loom/resources/runtime/pi/pi";
    const RUN_ID: &str = "agent-run-1";

    fn provenance(pi_version: &str, tree_sha256: &str) -> BundledPiProvenance {
        BundledPiProvenance::verified(
            BUNDLED_LAUNCHER.to_string(),
            pi_version.to_string(),
            tree_sha256.to_string(),
        )
    }

    fn bundled_evidence(
        pi_version: &str,
        tree_sha256: &str,
        search_environment_generation: i64,
    ) -> DiscoveredRouteEvidence {
        DiscoveredRouteEvidence::from_verified_entry(
            DiscoveredRuntimeEntry {
                adapter_kind: AdapterKind::Pi,
                executable_path: BUNDLED_LAUNCHER.to_string(),
                source: InstallationSource::Env,
                executable_fingerprint: "sha256:bundled-pi".to_string(),
                entrypoint_locator_identity: None,
            },
            search_environment_generation,
            Some(PiInstallationSource::Bundled),
            Some(provenance(pi_version, tree_sha256)),
        )
    }

    fn bundled_pi_evidence() -> DiscoveredRouteEvidence {
        bundled_evidence("0.85.1", "sha256:tree", 3)
    }

    fn bundled_fallback() -> RuntimeFallbackAvailability {
        RuntimeFallbackAvailability::VerifiedBundledPi {
            evidence: bundled_pi_evidence(),
            installation: Some(committed("bundled-pi-installation", 2)),
            permissions: adapter_permissions(AdapterKind::Pi),
        }
    }

    fn routing_request(kind: AdapterKind) -> RuntimeRoutingRequest {
        RuntimeRoutingRequest {
            requested: kind,
            selection: RuntimeSelectionIntent::Automatic,
            pi_source: (kind == AdapterKind::Pi).then_some(PiInstallationSource::External),
            installation: committed("installation-1", 4),
            permissions: adapter_permissions(kind),
            run_id: RUN_ID.to_string(),
            run_epoch: 9,
        }
    }

    fn absent() -> RuntimeAvailability {
        RuntimeAvailability::NotInstalled {
            diagnostic_code: "runtime_not_found".to_string(),
        }
    }

    fn blocked_code(decision: &RuntimeRoutingDecision) -> &'static str {
        decision.blocker().expect("a blocked decision").code
    }

    fn routed(decision: RuntimeRoutingDecision) -> RuntimeRoutingReceipt {
        match decision {
            RuntimeRoutingDecision::Route { receipt } => receipt,
            other => panic!("expected a route, got {other:?}"),
        }
    }

    fn freeze(
        evidence: &DiscoveredRouteEvidence,
        installation: &CommittedInstallation,
        permissions: &AdapterPermissionConfig,
    ) -> FrozenRuntimeRoute {
        FrozenRuntimeRoute::freeze(evidence, installation, permissions).unwrap()
    }

    fn bundled_route(
        installation: &CommittedInstallation,
        permissions: &AdapterPermissionConfig,
    ) -> FrozenRuntimeRoute {
        freeze(&bundled_pi_evidence(), installation, permissions)
    }

    #[test]
    fn only_the_four_scoped_runtimes_receive_a_routing_decision() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        for kind in AdapterKind::ALL {
            let decision = route_runtime(
                &routing_request(kind),
                RuntimeAvailability::InstalledUsable(discovered(
                    kind,
                    "/usr/local/bin/tool",
                    "sha256:tool",
                )),
                bundled_fallback(),
                &policy,
            );
            if SELECTABLE_RUNTIMES.contains(&kind) {
                let receipt = decision.receipt().expect("a scoped Runtime is routed");
                assert_eq!(receipt.requested_kind(), kind);
                assert_eq!(receipt.selected_kind(), kind);
            } else {
                assert!(decision.is_not_scoped(), "{kind:?} keeps existing behavior");
                assert_eq!(decision.selected_kind(), None);
                assert!(decision.blocker().is_none());
            }
        }
    }

    #[test]
    fn an_installed_usable_route_freezes_installation_permissions_and_epoch() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        for kind in SELECTABLE_RUNTIMES {
            let request = routing_request(kind);
            let decision = route_runtime(
                &request,
                RuntimeAvailability::InstalledUsable(discovered(
                    kind,
                    "/usr/local/bin/tool",
                    "sha256:tool",
                )),
                bundled_fallback(),
                &policy,
            );
            let receipt = decision.receipt().expect("an installed Runtime is routed");
            assert_eq!(receipt.disposition(), RuntimeRoutingDisposition::Selected);
            assert_eq!(receipt.run_epoch(), 9);
            assert_eq!(receipt.run_id(), RUN_ID);
            assert_eq!(receipt.selected_kind(), kind);
            let route = receipt.route();
            assert_eq!(route.adapter_kind, kind);
            assert_eq!(route.installation_id, "installation-1");
            assert_eq!(route.installation_generation, 4);
            assert_eq!(route.search_environment_generation, 3);
            assert_eq!(route.executable_path, "/usr/local/bin/tool");
            assert_eq!(route.executable_fingerprint, "sha256:tool");
            assert_eq!(route.source, InstallationSource::InheritedPath);
            assert_eq!(
                route.permission_schema_version,
                ADAPTER_PERMISSION_SCHEMA_VERSION
            );
            assert_eq!(
                route.permissions_digest,
                adapter_permission_config_digest(&request.permissions).unwrap()
            );
            assert_eq!(
                receipt.requested_permissions_digest(),
                route.permissions_digest.as_str()
            );
            assert_eq!(
                route.pi_source,
                (kind == AdapterKind::Pi).then_some(PiInstallationSource::External)
            );
            assert!(route.bundled_pi.is_none());
            assert!(receipt.successor_of().is_none());
            assert!(receipt.digest_is_valid());
        }
    }

    #[test]
    fn every_hard_unavailability_blocks_even_with_a_verified_bundled_pi() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let reasons = [
            RuntimeHardUnavailableReason::ExplicitOverrideRefused,
            RuntimeHardUnavailableReason::PackagedBundleRefused,
            RuntimeHardUnavailableReason::InstallationDisabled,
            RuntimeHardUnavailableReason::InstallationPathInvalid,
            RuntimeHardUnavailableReason::EntryIdentityChanged,
        ];
        for kind in SELECTABLE_RUNTIMES {
            for reason in reasons {
                let decision = route_runtime(
                    &routing_request(kind),
                    RuntimeAvailability::HardUnavailable(reason),
                    bundled_fallback(),
                    &policy,
                );
                assert!(decision.receipt().is_none(), "{kind:?}/{reason:?}");
                assert_eq!(blocked_code(&decision), reason.code());
                assert_eq!(
                    decision.blocker().unwrap().cause,
                    RuntimeRoutingBlockerCause::HardUnavailable(reason)
                );
                assert_eq!(decision.blocker().unwrap().diagnostic_code, None);
            }
        }
    }

    #[test]
    fn automatic_absence_falls_back_to_the_verified_bundled_pi() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        for kind in SELECTABLE_RUNTIMES {
            let receipt = routed(route_runtime(
                &routing_request(kind),
                absent(),
                bundled_fallback(),
                &policy,
            ));
            assert_eq!(receipt.requested_kind(), kind);
            assert_eq!(
                receipt.disposition(),
                RuntimeRoutingDisposition::FallbackVerifiedBundledPi
            );
            assert_eq!(receipt.selected_kind(), AdapterKind::Pi);
            assert_eq!(receipt.route().installation_id, "bundled-pi-installation");
            assert!(receipt.route().is_verified_bundled_pi());
            // An external Pi selection is recorded next to the packaged route that
            // actually launches, so the substitution stays auditable.
            assert_eq!(
                receipt.requested_pi_source(),
                (kind == AdapterKind::Pi).then_some(PiInstallationSource::External)
            );
            assert_eq!(
                receipt.route().pi_source,
                Some(PiInstallationSource::Bundled)
            );
            // Provenance, not a boolean, is what the receipt pinned.
            let provenance = receipt.route().bundled_pi.as_ref().unwrap();
            assert_eq!(provenance.launcher(), BUNDLED_LAUNCHER);
            assert_eq!(provenance.pi_version(), "0.85.1");
            assert_eq!(provenance.tree_sha256(), "sha256:tree");
            // The abandoned Runtime's permissions stay recorded next to the
            // permissions that actually launch (distinct for every non-Pi Runtime).
            if kind != AdapterKind::Pi {
                assert_ne!(
                    receipt.requested_permissions_digest(),
                    receipt.route().permissions_digest
                );
            }
            assert_eq!(receipt.run_id(), RUN_ID);
            assert_eq!(receipt.run_epoch(), 9);
            assert_eq!(receipt.selection(), RuntimeSelectionIntent::Automatic);
            assert!(receipt.digest_is_valid());
        }

        // A Pi selection that already means the packaged bundle stays on it.
        let mut pi = routing_request(AdapterKind::Pi);
        pi.pi_source = Some(PiInstallationSource::Bundled);
        let receipt = routed(route_runtime(&pi, absent(), bundled_fallback(), &policy));
        assert_eq!(
            receipt.disposition(),
            RuntimeRoutingDisposition::FallbackVerifiedBundledPi
        );
        assert_eq!(receipt.selected_kind(), AdapterKind::Pi);
    }

    #[test]
    fn a_pinned_selection_never_falls_back() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        for kind in SELECTABLE_RUNTIMES {
            let mut pinned = routing_request(kind);
            pinned.selection = RuntimeSelectionIntent::Pinned;
            if kind == AdapterKind::Pi {
                pinned.pi_source = Some(PiInstallationSource::Bundled);
            }
            let decision = route_runtime(&pinned, absent(), bundled_fallback(), &policy);
            assert!(decision.receipt().is_none(), "{kind:?} was pinned");
            assert_eq!(
                blocked_code(&decision),
                RuntimeFallbackRefusal::SelectionPinned.code()
            );
            assert_eq!(
                decision.blocker().unwrap().diagnostic_code.as_deref(),
                Some("runtime_not_found")
            );
        }
    }

    #[test]
    fn an_external_pi_automatic_selection_falls_back_and_pinned_does_not() {
        let policy = RuntimeRoutingPolicy::every_selectable();

        // Automatic + external source: the user's own Pi is gone, so the verified
        // package may carry the Run, and the receipt records both sources.
        let receipt = routed(route_runtime(
            &routing_request(AdapterKind::Pi),
            absent(),
            bundled_fallback(),
            &policy,
        ));
        assert_eq!(
            receipt.disposition(),
            RuntimeRoutingDisposition::FallbackVerifiedBundledPi
        );
        assert_eq!(
            receipt.requested_pi_source(),
            Some(PiInstallationSource::External)
        );
        assert_eq!(
            receipt.route().pi_source,
            Some(PiInstallationSource::Bundled)
        );

        // The same request, pinned: never replaced.
        let mut pinned = routing_request(AdapterKind::Pi);
        pinned.selection = RuntimeSelectionIntent::Pinned;
        let decision = route_runtime(&pinned, absent(), bundled_fallback(), &policy);
        assert_eq!(
            blocked_code(&decision),
            RuntimeFallbackRefusal::SelectionPinned.code()
        );
        assert_eq!(
            decision.blocker().unwrap().cause,
            RuntimeRoutingBlockerCause::FallbackUnavailable(
                RuntimeFallbackRefusal::SelectionPinned
            )
        );

        // An unnamed Pi installation is still an invalid request.
        let mut unnamed = routing_request(AdapterKind::Pi);
        unnamed.pi_source = None;
        let decision = route_runtime(&unnamed, absent(), bundled_fallback(), &policy);
        assert_eq!(
            blocked_code(&decision),
            RuntimeEvidenceDefect::PiSourceMissing.code()
        );

        // Non-Pi selections must not claim a Pi source at all.
        let mut codex = routing_request(AdapterKind::CodexCli);
        codex.pi_source = Some(PiInstallationSource::External);
        let decision = route_runtime(&codex, absent(), bundled_fallback(), &policy);
        assert_eq!(
            blocked_code(&decision),
            RuntimeEvidenceDefect::PiSourceUnexpected.code()
        );
    }

    #[test]
    fn an_unavailable_fallback_target_blocks_with_its_own_reason() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let cases = [
            (
                RuntimeFallbackAvailability::NotConfigured,
                RuntimeFallbackRefusal::NotConfigured,
            ),
            (
                RuntimeFallbackAvailability::Unverified,
                RuntimeFallbackRefusal::Unverified,
            ),
            (
                RuntimeFallbackAvailability::VerifiedBundledPi {
                    evidence: bundled_pi_evidence(),
                    installation: None,
                    permissions: adapter_permissions(AdapterKind::Pi),
                },
                RuntimeFallbackRefusal::TargetNotCommitted,
            ),
        ];
        for (fallback, expected) in cases {
            let decision = route_runtime(
                &routing_request(AdapterKind::ClaudeCodeCli),
                absent(),
                fallback,
                &policy,
            );
            assert!(decision.receipt().is_none(), "{expected:?}");
            assert_eq!(blocked_code(&decision), expected.code());
            assert_eq!(
                decision.blocker().unwrap().diagnostic_code.as_deref(),
                Some("runtime_not_found")
            );
        }
    }

    #[test]
    fn a_path_pi_can_never_be_the_automatic_fallback_target() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let decision = route_runtime(
            &routing_request(AdapterKind::CodexCli),
            absent(),
            RuntimeFallbackAvailability::VerifiedBundledPi {
                evidence: discovered(AdapterKind::Pi, "/usr/local/bin/pi", "sha256:path-pi"),
                installation: Some(committed("path-pi-installation", 1)),
                permissions: adapter_permissions(AdapterKind::Pi),
            },
            &policy,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeFallbackRefusal::TargetIdentityMismatch.code()
        );
    }

    #[test]
    fn a_bundled_pi_route_requires_matching_provenance() {
        let installation = committed("bundled-pi-installation", 2);
        let pi_permissions = adapter_permissions(AdapterKind::Pi);
        let bundled_entry = || DiscoveredRuntimeEntry {
            adapter_kind: AdapterKind::Pi,
            executable_path: BUNDLED_LAUNCHER.to_string(),
            source: InstallationSource::Env,
            executable_fingerprint: "sha256:bundled-pi".to_string(),
            entrypoint_locator_identity: None,
        };

        // Claiming the bundle without verified provenance is refused.
        let missing = DiscoveredRouteEvidence::from_verified_entry(
            bundled_entry(),
            3,
            Some(PiInstallationSource::Bundled),
            None,
        );
        assert_eq!(
            FrozenRuntimeRoute::freeze(&missing, &installation, &pi_permissions),
            Err(RuntimeEvidenceDefect::BundledPiProvenanceMissing)
        );

        // Provenance for another launcher cannot label this entry as the bundle.
        let mismatched = DiscoveredRouteEvidence::from_verified_entry(
            bundled_entry(),
            3,
            Some(PiInstallationSource::Bundled),
            Some(BundledPiProvenance::verified(
                "/usr/local/bin/pi".to_string(),
                "0.85.1".to_string(),
                "sha256:tree".to_string(),
            )),
        );
        assert_eq!(
            FrozenRuntimeRoute::freeze(&mismatched, &installation, &pi_permissions),
            Err(RuntimeEvidenceDefect::BundledPiLauncherMismatch)
        );

        let unlabelled = DiscoveredRouteEvidence::from_verified_entry(
            entry(AdapterKind::Pi, "/usr/local/bin/pi", "sha256:path-pi"),
            3,
            None,
            None,
        );
        assert_eq!(
            FrozenRuntimeRoute::freeze(&unlabelled, &installation, &pi_permissions),
            Err(RuntimeEvidenceDefect::PiSourceMissing)
        );

        let wrong_adapter = DiscoveredRouteEvidence::from_verified_entry(
            entry(AdapterKind::CodexCli, "/usr/local/bin/codex", "sha256:c"),
            3,
            Some(PiInstallationSource::Bundled),
            None,
        );
        assert_eq!(
            FrozenRuntimeRoute::freeze(
                &wrong_adapter,
                &installation,
                &adapter_permissions(AdapterKind::CodexCli),
            ),
            Err(RuntimeEvidenceDefect::PiSourceUnexpected)
        );
    }

    #[test]
    fn freeze_requires_positive_epochs_and_installation_identity() {
        let pi_permissions = adapter_permissions(AdapterKind::Pi);

        let zero_installation = committed("bundled-pi-installation", 0);
        assert_eq!(
            FrozenRuntimeRoute::freeze(&bundled_pi_evidence(), &zero_installation, &pi_permissions),
            Err(RuntimeEvidenceDefect::InstallationGenerationInvalid)
        );

        let zero_search_epoch = bundled_evidence("0.85.1", "sha256:tree", 0);
        assert_eq!(
            FrozenRuntimeRoute::freeze(
                &zero_search_epoch,
                &committed("bundled-pi-installation", 2),
                &pi_permissions,
            ),
            Err(RuntimeEvidenceDefect::SearchEpochInvalid)
        );

        assert_eq!(
            FrozenRuntimeRoute::freeze(
                &bundled_pi_evidence(),
                &committed("  ", 2),
                &pi_permissions
            ),
            Err(RuntimeEvidenceDefect::InstallationMissing)
        );

        let policy = RuntimeRoutingPolicy::every_selectable();
        let mut no_epoch = routing_request(AdapterKind::CodexCli);
        no_epoch.run_epoch = 0;
        let decision = route_runtime(
            &no_epoch,
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::CodexCli,
                "/usr/local/bin/codex",
                "sha256:codex",
            )),
            bundled_fallback(),
            &policy,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeEvidenceDefect::RunEpochInvalid.code()
        );

        let mut no_run = routing_request(AdapterKind::CodexCli);
        no_run.run_id = "  ".to_string();
        let decision = route_runtime(
            &no_run,
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::CodexCli,
                "/usr/local/bin/codex",
                "sha256:codex",
            )),
            bundled_fallback(),
            &policy,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeEvidenceDefect::RunIdentityMissing.code()
        );
    }

    #[test]
    fn permissions_must_belong_to_the_runtime_that_launches() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let evidence = RuntimeAvailability::InstalledUsable(discovered(
            AdapterKind::CodexCli,
            "/usr/local/bin/codex",
            "sha256:codex",
        ));

        let mut foreign = routing_request(AdapterKind::CodexCli);
        foreign.permissions = adapter_permissions(AdapterKind::ClaudeCodeCli);
        let decision = route_runtime(&foreign, evidence.clone(), bundled_fallback(), &policy);
        assert_eq!(
            blocked_code(&decision),
            RuntimeEvidenceDefect::PermissionAdapterMismatch.code()
        );

        let mut unsupported = routing_request(AdapterKind::CodexCli);
        unsupported.permissions.schema_version = ADAPTER_PERMISSION_SCHEMA_VERSION + 1;
        let decision = route_runtime(&unsupported, evidence, bundled_fallback(), &policy);
        assert_eq!(
            blocked_code(&decision),
            RuntimeEvidenceDefect::PermissionSchemaUnsupported.code()
        );
    }

    #[test]
    fn deployment_selection_and_claude_policy_are_hard_refusals() {
        let only_pi = RuntimeRoutingPolicy::new(parse_enabled_runtimes(Some("pi")), true);
        for kind in [
            AdapterKind::CodexCli,
            AdapterKind::DeepseekHarness,
            AdapterKind::ClaudeCodeCli,
        ] {
            let decision = route_runtime(
                &routing_request(kind),
                RuntimeAvailability::InstalledUsable(discovered(
                    kind,
                    "/usr/local/bin/tool",
                    "sha256:tool",
                )),
                bundled_fallback(),
                &only_pi,
            );
            assert_eq!(blocked_code(&decision), RUNTIME_NOT_ENABLED_BLOCKER_CODE);
        }

        let claude_disabled =
            RuntimeRoutingPolicy::new(SELECTABLE_RUNTIMES.into_iter().collect(), false);
        let decision = route_runtime(
            &routing_request(AdapterKind::ClaudeCodeCli),
            absent(),
            bundled_fallback(),
            &claude_disabled,
        );
        assert_eq!(
            blocked_code(&decision),
            crate::runtime_platform_admission::RUNTIME_DISABLED_BY_POLICY_BLOCKER_CODE
        );
        assert_eq!(
            decision.blocker().unwrap().cause,
            RuntimeRoutingBlockerCause::HardUnavailable(
                RuntimeHardUnavailableReason::ClaudePolicyDisabled
            )
        );
    }

    #[test]
    fn the_fallback_target_must_still_be_selected() {
        let pi_disabled =
            RuntimeRoutingPolicy::new(parse_enabled_runtimes(Some("codex,claude,dsh")), true);
        let decision = route_runtime(
            &routing_request(AdapterKind::CodexCli),
            absent(),
            bundled_fallback(),
            &pi_disabled,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeFallbackRefusal::TargetNotEnabled.code()
        );
    }

    #[test]
    fn the_launch_refusal_reason_matches_the_shipped_gate() {
        for kind in AdapterKind::ALL {
            let none = BTreeSet::new();
            let refusal = runtime_launch_refusal_with_policy(&none, true, kind);
            if SELECTABLE_RUNTIMES.contains(&kind) {
                assert_eq!(refusal, Some(RuntimeLaunchRefusal::DeploymentSelection));
                assert_eq!(refusal.unwrap().code(), RUNTIME_NOT_ENABLED_BLOCKER_CODE);
            } else {
                assert_eq!(refusal, None, "{kind:?} must stay launchable");
            }

            let every = RuntimeRoutingPolicy::every_selectable();
            assert_eq!(every.launch_refusal(kind), None, "{kind:?}");

            let selected: BTreeSet<AdapterKind> = SELECTABLE_RUNTIMES.into_iter().collect();
            let disabled = runtime_launch_refusal_with_policy(&selected, false, kind);
            if kind == AdapterKind::ClaudeCodeCli {
                assert_eq!(disabled, Some(RuntimeLaunchRefusal::ClaudeRuntimePolicy));
                assert_eq!(
                    disabled.unwrap().hard_reason(),
                    RuntimeHardUnavailableReason::ClaudePolicyDisabled
                );
            } else {
                assert_eq!(disabled, None, "{kind:?} ignores the Claude policy");
            }
        }
    }

    #[test]
    fn external_and_bundled_pi_are_one_adapter_selected_by_source() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let external = routed(route_runtime(
            &routing_request(AdapterKind::Pi),
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::Pi,
                "/usr/local/bin/pi",
                "sha256:path-pi",
            )),
            bundled_fallback(),
            &policy,
        ));
        let mut bundled_request = routing_request(AdapterKind::Pi);
        bundled_request.pi_source = Some(PiInstallationSource::Bundled);
        let bundled = routed(route_runtime(
            &bundled_request,
            RuntimeAvailability::InstalledUsable(bundled_pi_evidence()),
            bundled_fallback(),
            &policy,
        ));
        for receipt in [&external, &bundled] {
            assert_eq!(receipt.selected_kind(), AdapterKind::Pi);
            assert_eq!(receipt.disposition(), RuntimeRoutingDisposition::Selected);
        }
        assert_eq!(
            external.route().pi_source,
            Some(PiInstallationSource::External)
        );
        assert_eq!(
            bundled.route().pi_source,
            Some(PiInstallationSource::Bundled)
        );
        assert!(!external.route().is_verified_bundled_pi());
        assert!(bundled.route().is_verified_bundled_pi());
        // The source is the only difference between the two Pi routes.
        assert_eq!(external.route().adapter_kind, bundled.route().adapter_kind);
        assert_eq!(
            external.route().permissions_digest,
            bundled.route().permissions_digest
        );

        // A selection never silently becomes the other Pi installation.
        let decision = route_runtime(
            &routing_request(AdapterKind::Pi),
            RuntimeAvailability::InstalledUsable(bundled_pi_evidence()),
            bundled_fallback(),
            &policy,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeHardUnavailableReason::PiSourceChanged.code()
        );
    }

    #[test]
    fn the_receipt_digest_is_deterministic_and_tamper_evident() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let route_once = || {
            routed(route_runtime(
                &routing_request(AdapterKind::CodexCli),
                RuntimeAvailability::InstalledUsable(discovered(
                    AdapterKind::CodexCli,
                    "/usr/local/bin/codex",
                    "sha256:codex",
                )),
                bundled_fallback(),
                &policy,
            ))
        };
        let first = route_once();
        let second = route_once();
        assert_eq!(first.digest(), second.digest());
        assert!(second.digest_is_valid());

        // The seal covers the frozen identity: an in-place edit is detected.
        let mut edited_route = first.clone();
        edited_route.route.installation_generation = 99;
        assert_eq!(edited_route.route().installation_generation, 99);
        assert!(!edited_route.digest_is_valid());

        // The seal covers the selection intent and the requested Pi source too.
        let mut edited_selection = first.clone();
        edited_selection.selection = RuntimeSelectionIntent::Pinned;
        assert!(!edited_selection.digest_is_valid());

        // `Serialize` is retained for logs; it is not a rehydration path.
        let wire = serde_json::to_value(&first).unwrap();
        assert_eq!(wire["digest"], json!(first.digest()));
        assert_eq!(wire["selection"], json!("automatic"));
    }

    #[test]
    fn a_pre_side_effect_start_failure_yields_a_traceable_successor() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let predecessor = routed(route_runtime(
            &routing_request(AdapterKind::ClaudeCodeCli),
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::ClaudeCodeCli,
                "/usr/local/bin/claude",
                "sha256:claude",
            )),
            bundled_fallback(),
            &policy,
        ));
        let successor = routed(route_runtime(
            &routing_request(AdapterKind::ClaudeCodeCli),
            absent(),
            bundled_fallback(),
            &policy,
        ));
        let receipt = routed(successor_after_start_failure(
            &predecessor,
            RuntimeStartFailureEvidence::ProcessNeverStarted {
                code: "spawn_enoent".to_string(),
            },
            successor,
        ));
        let link = receipt.successor_of().expect("the successor is traceable");
        assert_eq!(link.predecessor_digest, predecessor.digest());
        assert_eq!(link.predecessor_kind, AdapterKind::ClaudeCodeCli);
        assert_eq!(
            link.predecessor_selection,
            RuntimeSelectionIntent::Automatic
        );
        assert_eq!(link.predecessor_pi_source, None);
        assert_eq!(link.failure.code(), "spawn_enoent");
        assert_eq!(receipt.selected_kind(), AdapterKind::Pi);
        assert_eq!(receipt.run_epoch(), 9);
        assert_ne!(receipt.digest(), predecessor.digest());
        assert!(receipt.digest_is_valid());
    }

    #[test]
    fn approval_denial_integrity_and_unknown_effects_refuse_a_successor() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let predecessor = routed(route_runtime(
            &routing_request(AdapterKind::DeepseekHarness),
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::DeepseekHarness,
                "/usr/local/bin/dsh",
                "sha256:dsh",
            )),
            bundled_fallback(),
            &policy,
        ));
        let successor = routed(route_runtime(
            &routing_request(AdapterKind::DeepseekHarness),
            absent(),
            bundled_fallback(),
            &policy,
        ));
        let failures = [
            RuntimeStartFailureEvidence::ApprovalDenied {
                code: "approval_denied".to_string(),
            },
            RuntimeStartFailureEvidence::IntegrityFailure {
                code: "runtime_snapshot_changed".to_string(),
            },
            RuntimeStartFailureEvidence::UnknownEffects {
                code: "interrupted".to_string(),
            },
            RuntimeStartFailureEvidence::InputDelivered {
                code: "input_delivered".to_string(),
            },
        ];
        for failure in failures {
            let decision = successor_after_start_failure(&predecessor, failure, successor.clone());
            assert!(decision.receipt().is_none());
            assert_eq!(
                blocked_code(&decision),
                RuntimeSuccessorRefusal::NotPreSideEffect.code()
            );
        }
        // The same route is accepted for a provably pre-side-effect failure, so
        // the refusals above are about the failure class, not about the target.
        let accepted = successor_after_start_failure(
            &predecessor,
            RuntimeStartFailureEvidence::ProcessNeverStarted {
                code: "spawn_enoent".to_string(),
            },
            successor,
        );
        assert!(accepted.receipt().is_some());
    }

    #[test]
    fn a_successor_must_be_the_automatic_fallback_and_must_change_the_route() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let selected = routed(route_runtime(
            &routing_request(AdapterKind::CodexCli),
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::CodexCli,
                "/usr/local/bin/codex",
                "sha256:codex",
            )),
            bundled_fallback(),
            &policy,
        ));
        let decision = successor_after_start_failure(
            &selected,
            RuntimeStartFailureEvidence::ProcessNeverStarted {
                code: "spawn_enoent".to_string(),
            },
            selected.clone(),
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::NotAutomaticFallback.code()
        );

        let fallback = routed(route_runtime(
            &routing_request(AdapterKind::CodexCli),
            absent(),
            bundled_fallback(),
            &policy,
        ));
        let decision = successor_after_start_failure(
            &fallback,
            RuntimeStartFailureEvidence::ProcessNeverStarted {
                code: "spawn_enoent".to_string(),
            },
            fallback.clone(),
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::RouteUnchanged.code()
        );
    }

    #[test]
    fn the_route_fence_separates_frozen_identity_from_the_search_epoch() {
        let installation = committed("bundled-pi-installation", 2);
        let pi_permissions = adapter_permissions(AdapterKind::Pi);
        let frozen = bundled_route(&installation, &pi_permissions);
        assert_eq!(frozen.fence(&frozen), None);

        // Another discovery pass alone never fences a frozen launch identity.
        let rescanned = bundled_evidence("0.85.1", "sha256:tree", 11);
        let current = freeze(&rescanned, &installation, &pi_permissions);
        assert_eq!(current.search_environment_generation, 11);
        assert_eq!(frozen.fence(&current), None);

        // A replaced package does fence, even at the same launcher path.
        let upgraded = bundled_evidence("0.85.2", "sha256:tree-2", 3);
        let current = freeze(&upgraded, &installation, &pi_permissions);
        assert_eq!(frozen.fence(&current), Some(RuntimeRouteFence::BundledPi));

        // A PATH Pi can never stand in for the frozen bundled identity.
        let path_pi = discovered(AdapterKind::Pi, "/usr/local/bin/pi", "sha256:path-pi");
        let current = freeze(&path_pi, &installation, &pi_permissions);
        assert_eq!(frozen.fence(&current), Some(RuntimeRouteFence::PiSource));

        // Saved permission values and install generations fence as well.
        let mut changed_values = adapter_permissions(AdapterKind::Pi);
        changed_values.values = json!({"loom_file_access": "native"});
        let current = bundled_route(&installation, &changed_values);
        assert_eq!(frozen.fence(&current), Some(RuntimeRouteFence::Permissions));

        let bumped = committed("bundled-pi-installation", 3);
        let current = bundled_route(&bumped, &pi_permissions);
        assert_eq!(
            frozen.fence(&current),
            Some(RuntimeRouteFence::Installation)
        );

        // An external Pi route compares its own executable path and identity.
        let path_installation = committed("path-pi", 1);
        let external_pi = discovered(AdapterKind::Pi, "/usr/local/bin/pi", "sha256:path-pi");
        let moved_pi = discovered(AdapterKind::Pi, "/opt/other/pi", "sha256:path-pi");
        let newer_pi = discovered(AdapterKind::Pi, "/usr/local/bin/pi", "sha256:path-pi-2");
        let external = freeze(&external_pi, &path_installation, &pi_permissions);
        let moved = freeze(&moved_pi, &path_installation, &pi_permissions);
        let newer = freeze(&newer_pi, &path_installation, &pi_permissions);
        assert_eq!(external.fence(&moved), Some(RuntimeRouteFence::Path));
        assert_eq!(external.fence(&newer), Some(RuntimeRouteFence::Snapshot));
    }

    /// Corrupt a sealed receipt in place. The digest is an unkeyed hash, so this
    /// models accidental edits, not an attacker and not authentication.
    fn tampered(mut receipt: RuntimeRoutingReceipt) -> RuntimeRoutingReceipt {
        receipt.route.executable_fingerprint = "sha256:tampered".to_string();
        receipt
    }

    fn selected_receipt(policy: &RuntimeRoutingPolicy, kind: AdapterKind) -> RuntimeRoutingReceipt {
        routed(route_runtime(
            &routing_request(kind),
            RuntimeAvailability::InstalledUsable(discovered(
                kind,
                "/usr/local/bin/tool",
                "sha256:tool",
            )),
            bundled_fallback(),
            policy,
        ))
    }

    fn fallback_receipt(policy: &RuntimeRoutingPolicy, kind: AdapterKind) -> RuntimeRoutingReceipt {
        routed(route_runtime(
            &routing_request(kind),
            absent(),
            bundled_fallback(),
            policy,
        ))
    }

    fn pre_side_effect() -> RuntimeStartFailureEvidence {
        RuntimeStartFailureEvidence::ProcessNeverStarted {
            code: "spawn_enoent".to_string(),
        }
    }

    #[test]
    fn a_successor_must_stay_inside_the_same_run() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let predecessor = selected_receipt(&policy, AdapterKind::CodexCli);
        let successor = fallback_receipt(&policy, AdapterKind::CodexCli);

        // Another Run may not continue this one.
        let mut other_run = routing_request(AdapterKind::CodexCli);
        other_run.run_id = "agent-run-2".to_string();
        let other_run_receipt = routed(route_runtime(
            &other_run,
            absent(),
            bundled_fallback(),
            &policy,
        ));
        let decision =
            successor_after_start_failure(&predecessor, pre_side_effect(), other_run_receipt);
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::RunMismatch.code()
        );

        // The same Run at another execution epoch is another dispatch attempt.
        let mut other_epoch = routing_request(AdapterKind::CodexCli);
        other_epoch.run_epoch = 10;
        let other_epoch_receipt = routed(route_runtime(
            &other_epoch,
            absent(),
            bundled_fallback(),
            &policy,
        ));
        let decision =
            successor_after_start_failure(&predecessor, pre_side_effect(), other_epoch_receipt);
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::RunMismatch.code()
        );

        // A successor answers the same request, not a neighbouring one.
        let other_kind = fallback_receipt(&policy, AdapterKind::ClaudeCodeCli);
        let decision = successor_after_start_failure(&predecessor, pre_side_effect(), other_kind);
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::RequestChanged.code()
        );

        // Different saved permission values are a different request as well.
        let mut other_permissions = routing_request(AdapterKind::CodexCli);
        other_permissions.permissions.values = json!({"mode": "other"});
        let other_permissions_receipt = routed(route_runtime(
            &other_permissions,
            absent(),
            bundled_fallback(),
            &policy,
        ));
        let decision = successor_after_start_failure(
            &predecessor,
            pre_side_effect(),
            other_permissions_receipt,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::RequestChanged.code()
        );

        // The correctly bound successor passes every one of those checks.
        let decision = successor_after_start_failure(&predecessor, pre_side_effect(), successor);
        assert!(decision.receipt().is_some());
    }

    #[test]
    fn an_unsealed_receipt_cannot_seed_a_successor() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        let predecessor = selected_receipt(&policy, AdapterKind::CodexCli);
        let successor = fallback_receipt(&policy, AdapterKind::CodexCli);

        let corrupted = tampered(predecessor.clone());
        let decision =
            successor_after_start_failure(&corrupted, pre_side_effect(), successor.clone());
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::PredecessorUnsealed.code()
        );

        let decision =
            successor_after_start_failure(&predecessor, pre_side_effect(), tampered(successor));
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::SuccessorUnsealed.code()
        );
    }

    #[test]
    fn a_pinned_predecessor_cannot_be_succeeded() {
        let policy = RuntimeRoutingPolicy::every_selectable();
        // A pinned selection of an installed Runtime is a legitimate receipt...
        let mut pinned = routing_request(AdapterKind::CodexCli);
        pinned.selection = RuntimeSelectionIntent::Pinned;
        let predecessor = routed(route_runtime(
            &pinned,
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::CodexCli,
                "/usr/local/bin/codex",
                "sha256:codex",
            )),
            bundled_fallback(),
            &policy,
        ));
        assert_eq!(predecessor.selection(), RuntimeSelectionIntent::Pinned);
        assert_eq!(
            predecessor.disposition(),
            RuntimeRoutingDisposition::Selected
        );

        // ...and an automatic fallback for the same Run, kind and permissions may
        // not continue it.
        let successor = fallback_receipt(&policy, AdapterKind::CodexCli);
        assert_eq!(successor.selection(), RuntimeSelectionIntent::Automatic);
        let decision = successor_after_start_failure(&predecessor, pre_side_effect(), successor);
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::PredecessorPinned.code()
        );
        assert!(decision.receipt().is_none());
    }

    #[test]
    fn a_successor_cannot_splice_the_selection_or_the_requested_source() {
        let policy = RuntimeRoutingPolicy::every_selectable();

        // An automatic selection of the user's own external Pi.
        let predecessor = routed(route_runtime(
            &routing_request(AdapterKind::Pi),
            RuntimeAvailability::InstalledUsable(discovered(
                AdapterKind::Pi,
                "/usr/local/bin/pi",
                "sha256:path-pi",
            )),
            bundled_fallback(),
            &policy,
        ));
        assert_eq!(
            predecessor.requested_pi_source(),
            Some(PiInstallationSource::External)
        );

        // A successor that re-points the same request at the packaged bundle.
        let mut repointed = routing_request(AdapterKind::Pi);
        repointed.pi_source = Some(PiInstallationSource::Bundled);
        let repointed = routed(route_runtime(
            &repointed,
            absent(),
            bundled_fallback(),
            &policy,
        ));
        assert_eq!(
            repointed.requested_pi_source(),
            Some(PiInstallationSource::Bundled)
        );
        let decision = successor_after_start_failure(&predecessor, pre_side_effect(), repointed);
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::SourceChanged.code()
        );

        // A hand-sealed pinned successor is refused for the intent mismatch, even
        // though no pinned request could ever produce it.
        let automatic_predecessor = selected_receipt(&policy, AdapterKind::CodexCli);
        let automatic_successor = fallback_receipt(&policy, AdapterKind::CodexCli);
        let pinned_successor = RuntimeRoutingReceipt::seal(
            automatic_successor.requested_kind(),
            automatic_successor
                .requested_permissions_digest()
                .to_string(),
            RuntimeSelectionIntent::Pinned,
            automatic_successor.requested_pi_source(),
            automatic_successor.disposition(),
            automatic_successor.route().clone(),
            automatic_successor.run_id().to_string(),
            automatic_successor.run_epoch(),
            None,
        )
        .unwrap();
        let decision = successor_after_start_failure(
            &automatic_predecessor,
            pre_side_effect(),
            pinned_successor,
        );
        assert_eq!(
            blocked_code(&decision),
            RuntimeSuccessorRefusal::SelectionChanged.code()
        );
    }
}
