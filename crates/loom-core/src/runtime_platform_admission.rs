use serde::Serialize;

use crate::{agent_profile::AdapterKind, platform::HostPlatformKey};

/// Immutable digest of the current compatibility register revision. The
/// register preserves the existing macOS qualification evidence. Runtime rows
/// that have not completed their own qualification matrix remain excluded from
/// that evidence even when their Adapter identity exists in the Product Catalog.
/// Every register revision receives a new digest.
pub const MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION: &str =
    "sha256:4dc9c658f2dfeb65ec9315ef7c421045cd2f73806e3da193d7e9571851b09560";

/// Immutable digest of the sanitized, adapter-scoped Windows x64 evidence.
/// The source qualifies only the Runtime rows named in that evidence; shared
/// Windows process infrastructure cannot promote any other Adapter.
pub const WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION: &str =
    "sha256:8037f2ae684bedfde877a251b3425d04123870bea51df08294fdced56f0b8a04";

pub const GROK_BUILD_MACOS_ARM64_EVIDENCE_REVISION: &str =
    "sha256:667f49755c89cecb5834199828fab505d17cfe0c497c77bd97dea20256b68ed7";
pub const GROK_BUILD_WINDOWS_X64_EVIDENCE_REVISION: &str =
    "sha256:db39a3fb5100ecb699381fc6b4a6b6a85f435729296f921515270b64d6cb46c7";

pub const GROK_BUILD_MACOS_X64_EVIDENCE_REVISION: &str =
    "sha256:66292b8cd57db1c2e9fd558ac1bd4bd509f0bb647d0dcfcee4bfdc2431d6fad0";

pub const PI_MACOS_ARM64_EVIDENCE_REVISION: &str =
    "sha256:eec8fe64d1a45d9890510504a8f09e93bfce75a8a6e0dc62e91e0c6752ec80be";
pub const PI_MACOS_X64_EVIDENCE_REVISION: &str =
    "sha256:8edce8800f09590be01523ec31d399179b24a5306393460dcabde53c18403831";
pub const PI_WINDOWS_X64_EVIDENCE_REVISION: &str =
    "sha256:d1ef9c6d79c80eca8ac3ff7b347fb4afd11b701cfbe93ac90aca7198e758df60";

pub const MINIMAX_CODE_MACOS_X64_EVIDENCE_REVISION: &str =
    "sha256:9c0ecd93d611a8fff6ea100d9be98a2b5713b5194767179ba4bd312d42446939";
pub const MINIMAX_CODE_LINUX_X64_EVIDENCE_REVISION: &str =
    "sha256:d0f9dd56728f2edd01a6906165aaf9e75e96e78da3fd9baec9279cee72386c76";
pub const MINIMAX_CODE_WINDOWS_X64_EVIDENCE_REVISION: &str =
    "sha256:c082ed9dd8b9a1670a6b59b28f3f7282fcf98bec87879b7d808ddf4042fc9720";

pub const DSH_MACOS_ARM64_EVIDENCE_REVISION: &str =
    "sha256:a34028ceb45289012769223adf45e170ff939b177d0ce787e5de24353e83c5e8";
pub const DSH_MACOS_X64_EVIDENCE_REVISION: &str =
    "sha256:645a1555cab098ee7c875126bcd3c688c7064bf8047e2e2212a854c99ac454b2";
pub const DSH_LINUX_X64_EVIDENCE_REVISION: &str =
    "sha256:098facd8799363c00473078e9df5f29313d6bca2cd2dd1f5ab4adcf13c2d9170";
pub const DSH_WINDOWS_X64_EVIDENCE_REVISION: &str =
    "sha256:3687cfc6d66d3718dd68c13fd1e9117a8962d602a11c3a1fa02ffd5d82429358";

pub const ZCODE_MACOS_ARM64_EVIDENCE_REVISION: &str =
    "sha256:562fdd8f53df752832dce2c1cd2e9ffd6a664c6cadd5100feaff294657a56a4b";
pub const ZCODE_WINDOWS_X64_EVIDENCE_REVISION: &str =
    "sha256:9c40aa1c943bc3b2e823ea2a9a48ac41441a3924190ec46d493135a46b0b00b0";

/// 四外接默认启用（Claude Code / Codex / 外部 Pi / DSH）：Claude Code 与另外三个
/// 外接运行端一样，默认按各平台准入规则参与——有装即可选，没装自然缺席，只有
/// 操作员显式关闭时才回到 `Disabled`。因此本变量不再是启用开关，而是「显式关闭」
/// 的一种写法：`LOOM_CLAUDE_RUNTIME_ENABLED=0`。
pub const CLAUDE_RUNTIME_ENABLED_ENV: &str = "LOOM_CLAUDE_RUNTIME_ENABLED";

/// 「显式关闭」的第二种写法：`LOOM_CLAUDE_RUNTIME_DISABLED=1`。
///
/// 两个变量都只表达关闭，不表达启用：未设置、空值、`true`、`01` 等一律保持默认
/// 启用。两个变量同时命中时关闭优先——关闭必须是永远赢的单向动作。
pub const CLAUDE_RUNTIME_DISABLED_ENV: &str = "LOOM_CLAUDE_RUNTIME_DISABLED";

/// `disabled` 准入状态的 blocker code。策略关闭而不是平台/证据拒绝，
/// 因此单独一个值，便于 UI 与命令层区分「已关闭」与「未通过资格矩阵」。
pub const RUNTIME_DISABLED_BY_POLICY_BLOCKER_CODE: &str = "runtime_disabled_by_policy";

/// 历史兼容名：旧策略下只有 `1`（允许首尾空白）算 opt-in，默认启用之后它不再
/// 决定任何准入，只为既有调用方、脚本与文档保留。判断当前策略请用
/// [`claude_runtime_disabled_value`] / [`claude_runtime_enabled_by_policy_value`]。
pub fn claude_runtime_opt_in_value(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("1")
}

/// 纯函数形式的「显式关闭」判定：不成立即默认启用。
///
/// 只有 trim 后精确等于 `1` 的 [`CLAUDE_RUNTIME_DISABLED_ENV`]，或 trim 后精确
/// 等于 `0` 的 [`CLAUDE_RUNTIME_ENABLED_ENV`]，才算关闭；两者冲突时关闭优先。
/// 纯函数形态让双向回归测试不需要改动进程环境（并行测试会互相污染，且
/// `std::env::set_var` 在并行用例里本身不安全）。
pub fn claude_runtime_disabled_value(
    enabled_raw: Option<&str>,
    disabled_raw: Option<&str>,
) -> bool {
    if disabled_raw.map(str::trim) == Some("1") {
        return true;
    }
    enabled_raw.map(str::trim) == Some("0")
}

/// [`claude_runtime_disabled_value`] 的严格互补：默认启用，只有显式关闭才为 false。
pub fn claude_runtime_enabled_by_policy_value(
    enabled_raw: Option<&str>,
    disabled_raw: Option<&str>,
) -> bool {
    !claude_runtime_disabled_value(enabled_raw, disabled_raw)
}

/// 全仓唯一读取上述环境变量的地方。放在这里是为了让准入矩阵、启动策略、
/// cospan 目标与 Claude Adapter 共用同一个判断，不再各自读环境。
///
/// 函数名 `..._opt_in` 是历史兼容名（见 [`claude_runtime_opt_in_value`]）：默认
/// 已启用，返回 `false` 只表示操作员显式关闭了 Claude Code，不再表示「未 opt-in」。
/// 保留旧名是为了不动非本模块的调用点（`agent_runtime_adapter`、`runtime_discovery`、
/// `application`、`cospan`），它们全部是 `&& !this()` 形式的关闭闸门。
pub fn claude_runtime_enabled_by_policy_opt_in() -> bool {
    match test_policy_override_disabled() {
        Some(disabled) => !disabled,
        None => !claude_runtime_disabled_by_policy(),
    }
}

/// [`claude_runtime_disabled_value`] 读取进程环境的形态。
pub fn claude_runtime_disabled_by_policy() -> bool {
    claude_runtime_disabled_value(
        std::env::var(CLAUDE_RUNTIME_ENABLED_ENV).ok().as_deref(),
        std::env::var(CLAUDE_RUNTIME_DISABLED_ENV).ok().as_deref(),
    )
}

/// 测试专用的策略覆盖读数；非 `cfg(test)` 构建恒为 `None`（生产没有覆盖）。
#[cfg(not(test))]
#[inline]
fn test_policy_override_disabled() -> Option<bool> {
    None
}

#[cfg(test)]
#[inline]
fn test_policy_override_disabled() -> Option<bool> {
    claude_policy_test_override::current()
}

/// 测试专用的线程局部策略覆盖。
///
/// 策略读取点是全仓唯一的，但它只认进程环境；并行测试不能改进程环境。所以给
/// **同一个测试进程**里的用例一个作用域化的覆盖：thread-local + RAII guard。
///
/// 线程可见性（新增用例前必读）：`#[tokio::test]` 默认是 current-thread runtime，
/// 被测代码（准入矩阵、启动闸门、Claude Adapter 的 run 前置检查、健康探测闸门）
/// 都在测试线程上同步走到策略读取点，所以 guard 覆盖的正是它们。若某条被测路径
/// 把策略判定挪到另一个线程（`spawn_blocking`、`std::thread`、multi-thread runtime
/// 的 worker），覆盖会读不到——那种用例必须改用子进程（参考
/// `application::tests::claude_probe_gateway_tests`），不要扩大这里的作用域。
/// 用例之间天然隔离：每个 `#[test]` 跑在独立线程上，guard 退出即恢复。
#[cfg(test)]
mod claude_policy_test_override {
    use std::cell::Cell;

    thread_local! {
        static DISABLED: Cell<Option<bool>> = const { Cell::new(None) };
    }

    pub fn current() -> Option<bool> {
        DISABLED.with(Cell::get)
    }

    pub fn set(disabled: bool) -> Option<bool> {
        DISABLED.with(|cell| cell.replace(Some(disabled)))
    }

    pub fn restore(previous: Option<bool>) {
        DISABLED.with(|cell| cell.set(previous));
    }
}

/// 把策略读数压成「显式关闭」或「默认启用」的作用域守卫（仅 crate 内测试可用）。
///
/// 它不写进程环境，因此不会污染同进程并行跑的其他用例，也让用例**不依赖机器 env**：
/// 机器上恰好设了关闭变量时，[`enabled`](Self::enabled) 仍然给出默认启用读数。
///
/// `PhantomData<*const ()>` 让守卫 `!Send`/`!Sync`：覆盖值存在 thread-local 里，
/// 若守卫被移到另一个线程再 drop，就会在错误的线程上恢复，所以编译器必须直接拒绝。
#[cfg(test)]
pub(crate) struct ClaudeRuntimeDisabledPolicyGuard {
    previous: Option<bool>,
    _not_send: std::marker::PhantomData<*const ()>,
}

#[cfg(test)]
impl ClaudeRuntimeDisabledPolicyGuard {
    /// 在 drop 之前，本线程上的 [`claude_runtime_enabled_by_policy_opt_in`] 读作关闭。
    pub(crate) fn explicit_disable() -> Self {
        Self::force(true)
    }

    /// 在 drop 之前，本线程上的策略读数强制为「默认启用」（不读取进程环境）。
    pub(crate) fn enabled() -> Self {
        Self::force(false)
    }

    fn force(disabled: bool) -> Self {
        Self {
            previous: claude_policy_test_override::set(disabled),
            _not_send: std::marker::PhantomData,
        }
    }
}

#[cfg(test)]
impl Drop for ClaudeRuntimeDisabledPolicyGuard {
    fn drop(&mut self) {
        claude_policy_test_override::restore(self.previous);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimePlatformAdmissionStatus {
    Qualified,
    Preview,
    NotQualified,
    Unsupported,
    /// 操作员显式关闭（`LOOM_CLAUDE_RUNTIME_DISABLED=1` 或
    /// `LOOM_CLAUDE_RUNTIME_ENABLED=0`）：只识别，不启动。不是默认状态。
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum RuntimePlatformAdmissionReasonCode {
    #[serde(rename = "runtime_platform.qualification_evidence_missing")]
    QualificationEvidenceMissing,
    #[serde(rename = "runtime_platform.adapter_not_implemented")]
    AdapterNotImplemented,
    #[serde(rename = "runtime_platform.upstream_unsupported")]
    UpstreamUnsupported,
    #[serde(rename = "runtime_platform.authentication_unqualified")]
    AuthenticationUnqualified,
    #[serde(rename = "runtime_platform.session_unqualified")]
    SessionUnqualified,
    #[serde(rename = "runtime_platform.builtin_transport_unqualified")]
    BuiltinTransportUnqualified,
    #[serde(rename = "runtime_platform.lifecycle_unqualified")]
    LifecycleUnqualified,
    #[serde(rename = "runtime_platform.filesystem_semantics_unqualified")]
    FilesystemSemanticsUnqualified,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePlatformAdmission {
    runtime_kind: AdapterKind,
    platform: HostPlatformKey,
    status: RuntimePlatformAdmissionStatus,
    reason_code: Option<RuntimePlatformAdmissionReasonCode>,
    evidence_revision: Option<String>,
}

impl RuntimePlatformAdmission {
    pub fn qualified(
        runtime_kind: AdapterKind,
        platform: HostPlatformKey,
        evidence_revision: impl Into<String>,
    ) -> Self {
        let evidence_revision = evidence_revision.into();
        debug_assert!(!evidence_revision.trim().is_empty());
        Self {
            runtime_kind,
            platform,
            status: RuntimePlatformAdmissionStatus::Qualified,
            reason_code: None,
            evidence_revision: Some(evidence_revision),
        }
    }

    pub fn not_qualified(
        runtime_kind: AdapterKind,
        platform: HostPlatformKey,
        reason_code: RuntimePlatformAdmissionReasonCode,
    ) -> Self {
        Self {
            runtime_kind,
            platform,
            status: RuntimePlatformAdmissionStatus::NotQualified,
            reason_code: Some(reason_code),
            evidence_revision: None,
        }
    }

    pub fn preview(
        runtime_kind: AdapterKind,
        platform: HostPlatformKey,
        reason_code: RuntimePlatformAdmissionReasonCode,
    ) -> Self {
        Self {
            runtime_kind,
            platform,
            status: RuntimePlatformAdmissionStatus::Preview,
            reason_code: Some(reason_code),
            evidence_revision: None,
        }
    }

    pub fn unsupported(
        runtime_kind: AdapterKind,
        platform: HostPlatformKey,
        reason_code: RuntimePlatformAdmissionReasonCode,
    ) -> Self {
        Self {
            runtime_kind,
            platform,
            status: RuntimePlatformAdmissionStatus::Unsupported,
            reason_code: Some(reason_code),
            evidence_revision: None,
        }
    }

    /// 操作员显式关闭：Claude Code 只识别，不启动。默认启用策略下它不是默认值，
    /// 只由 [`claude_runtime_disabled_value`] 为真时产生。这不是证据不足，所以没有
    /// evidence revision；区分放在 `Disabled` 状态与 `runtime_disabled_by_policy`
    /// blocker code 上，reason code 复用既有的封闭枚举值（不扩 TS 联合类型）。
    pub fn disabled(runtime_kind: AdapterKind, platform: HostPlatformKey) -> Self {
        Self {
            runtime_kind,
            platform,
            status: RuntimePlatformAdmissionStatus::Disabled,
            reason_code: Some(RuntimePlatformAdmissionReasonCode::UpstreamUnsupported),
            evidence_revision: None,
        }
    }

    pub const fn runtime_kind(&self) -> AdapterKind {
        self.runtime_kind
    }

    pub const fn platform(&self) -> HostPlatformKey {
        self.platform
    }

    pub const fn status(&self) -> RuntimePlatformAdmissionStatus {
        self.status
    }

    pub const fn reason_code(&self) -> Option<RuntimePlatformAdmissionReasonCode> {
        self.reason_code
    }

    pub fn evidence_revision(&self) -> Option<&str> {
        self.evidence_revision.as_deref()
    }

    pub const fn is_qualified(&self) -> bool {
        matches!(self.status, RuntimePlatformAdmissionStatus::Qualified)
    }

    pub const fn allows_runtime_use(&self) -> bool {
        matches!(
            self.status,
            RuntimePlatformAdmissionStatus::Qualified | RuntimePlatformAdmissionStatus::Preview
        )
    }

    pub const fn blocker_code(&self) -> Option<&'static str> {
        match self.status {
            RuntimePlatformAdmissionStatus::Qualified | RuntimePlatformAdmissionStatus::Preview => {
                None
            }
            RuntimePlatformAdmissionStatus::NotQualified => Some("runtime_platform_not_qualified"),
            RuntimePlatformAdmissionStatus::Unsupported => Some("runtime_platform_unsupported"),
            // 策略关闭与平台/证据拒绝分开表达。
            RuntimePlatformAdmissionStatus::Disabled => {
                Some(RUNTIME_DISABLED_BY_POLICY_BLOCKER_CODE)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::*;
    use crate::agent_runtime_adapter::AgentRuntimeAdapterRegistry;

    #[test]
    fn platform_evidence_revisions_bind_their_frozen_source_bytes() {
        for (revision, bytes) in [
            (
                MINIMAX_CODE_WINDOWS_X64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/windows-x64-minimax-code-v1.json"
                )
                .as_slice(),
            ),
            (
                MINIMAX_CODE_LINUX_X64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/linux-x64-minimax-code-v1.json"
                )
                .as_slice(),
            ),
            (
                MINIMAX_CODE_MACOS_X64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/macos-x64-minimax-code-v1.json"
                )
                .as_slice(),
            ),
            (
                DSH_MACOS_ARM64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/macos-arm64-deepseek-harness-v2.json"
                )
                .as_slice(),
            ),
            (
                DSH_MACOS_X64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/macos-x64-deepseek-harness-v1.json"
                )
                .as_slice(),
            ),
            (
                DSH_LINUX_X64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/linux-x64-deepseek-harness-v1.json"
                )
                .as_slice(),
            ),
            (
                DSH_WINDOWS_X64_EVIDENCE_REVISION,
                include_bytes!(
                    "../../../qualification/runtime-platform/windows-x64-deepseek-harness-v1.json"
                )
                .as_slice(),
            ),
            (
                ZCODE_MACOS_ARM64_EVIDENCE_REVISION,
                include_bytes!("../../../qualification/runtime-platform/macos-arm64-zcode-v1.json")
                    .as_slice(),
            ),
            (
                ZCODE_WINDOWS_X64_EVIDENCE_REVISION,
                include_bytes!("../../../qualification/runtime-platform/windows-x64-zcode-v1.json")
                    .as_slice(),
            ),
        ] {
            assert_eq!(revision, format!("sha256:{:x}", Sha256::digest(bytes)));
        }
        let zcode_macos: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../../qualification/runtime-platform/macos-arm64-zcode-v1.json"
        ))
        .unwrap();
        assert_eq!(
            zcode_macos["qualificationBasis"]["sourceSha256"],
            format!(
                "{:x}",
                Sha256::digest(include_bytes!(
                    "../../../qualification/runtime-platform/evidence/zcode-macos-arm64-2026-09-10.json"
                ))
            )
        );
        let macos_digest = Sha256::digest(include_bytes!("../../../docs/runtime-compatibility.md"));
        assert_eq!(
            MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION,
            format!("sha256:{macos_digest:x}")
        );
        let windows_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/windows-x64-v1.json"
        ));
        assert_eq!(
            WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION,
            format!("sha256:{windows_digest:x}")
        );
        let grok_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/macos-arm64-grok-build-v2.json"
        ));
        assert_eq!(
            GROK_BUILD_MACOS_ARM64_EVIDENCE_REVISION,
            format!("sha256:{grok_digest:x}")
        );
        let grok_windows_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/windows-x64-grok-build-v1.json"
        ));
        assert_eq!(
            GROK_BUILD_WINDOWS_X64_EVIDENCE_REVISION,
            format!("sha256:{grok_windows_digest:x}")
        );
        let grok_x64_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/macos-x64-grok-build-v1.json"
        ));
        assert_eq!(
            GROK_BUILD_MACOS_X64_EVIDENCE_REVISION,
            format!("sha256:{grok_x64_digest:x}")
        );
        let pi_macos_arm64_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/macos-arm64-pi-v1.json"
        ));
        assert_eq!(
            PI_MACOS_ARM64_EVIDENCE_REVISION,
            format!("sha256:{pi_macos_arm64_digest:x}")
        );
        let pi_macos_x64_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/macos-x64-pi-v1.json"
        ));
        assert_eq!(
            PI_MACOS_X64_EVIDENCE_REVISION,
            format!("sha256:{pi_macos_x64_digest:x}")
        );
        let pi_windows_x64_digest = Sha256::digest(include_bytes!(
            "../../../qualification/runtime-platform/windows-x64-pi-v1.json"
        ));
        assert_eq!(
            PI_WINDOWS_X64_EVIDENCE_REVISION,
            format!("sha256:{pi_windows_x64_digest:x}")
        );
    }

    #[test]
    fn registry_projects_the_complete_closed_matrix() {
        let registry = AgentRuntimeAdapterRegistry::default();
        let matrix = registry.platform_admission_matrix();

        assert_eq!(
            matrix.len(),
            AdapterKind::ALL.len() * HostPlatformKey::ALL.len()
        );
        for runtime_kind in AdapterKind::ALL {
            for platform in HostPlatformKey::ALL {
                if platform == HostPlatformKey::LinuxX64 {
                    let admission = registry.platform_admission(runtime_kind, platform);
                    match runtime_kind {
                        AdapterKind::DeepseekHarness | AdapterKind::MinimaxCodeCli => {
                            assert_eq!(
                                admission.status(),
                                RuntimePlatformAdmissionStatus::Qualified
                            );
                            assert!(admission.allows_runtime_use());
                            assert_eq!(admission.blocker_code(), None);
                            assert_eq!(
                                admission.evidence_revision(),
                                Some(if runtime_kind == AdapterKind::MinimaxCodeCli {
                                    MINIMAX_CODE_LINUX_X64_EVIDENCE_REVISION
                                } else {
                                    DSH_LINUX_X64_EVIDENCE_REVISION
                                })
                            );
                        }
                        AdapterKind::CursorAgent
                        | AdapterKind::ClineCli
                        | AdapterKind::HermesCli => {
                            assert_eq!(
                                admission.status(),
                                RuntimePlatformAdmissionStatus::NotQualified
                            );
                            assert!(!admission.allows_runtime_use());
                            assert_eq!(
                                admission.blocker_code(),
                                Some("runtime_platform_not_qualified")
                            );
                            assert!(admission.evidence_revision().is_none());
                        }
                        // 四外接默认启用：Linux 不再有 Claude 策略特区，它和其他
                        // 无 Linux 证据的 Runtime 走同一条 Preview 分支（见 `_`）。
                        _ => {
                            assert_eq!(admission.status(), RuntimePlatformAdmissionStatus::Preview);
                            assert!(admission.allows_runtime_use());
                            assert_eq!(admission.blocker_code(), None);
                            assert!(admission.evidence_revision().is_none());
                        }
                    }
                }
                assert_eq!(
                    matrix
                        .iter()
                        .filter(|row| {
                            row.runtime_kind() == runtime_kind && row.platform() == platform
                        })
                        .count(),
                    1
                );
            }
        }
    }

    #[test]
    fn windows_catalog_qualifies_only_adapter_scoped_frozen_evidence() {
        let registry = AgentRuntimeAdapterRegistry::default();

        for runtime_kind in AdapterKind::ALL {
            let admission = registry.platform_admission(runtime_kind, HostPlatformKey::WindowsX64);
            if runtime_kind == AdapterKind::MinimaxCodeCli {
                assert!(admission.is_qualified());
                assert!(admission.allows_runtime_use());
                assert_eq!(admission.reason_code(), None);
                assert_eq!(
                    admission.evidence_revision(),
                    Some(MINIMAX_CODE_WINDOWS_X64_EVIDENCE_REVISION)
                );
                assert_eq!(admission.blocker_code(), None);
            } else if runtime_kind == AdapterKind::Pi {
                assert_eq!(
                    admission.status(),
                    RuntimePlatformAdmissionStatus::Qualified
                );
                assert!(admission.allows_runtime_use());
                assert!(admission.is_qualified());
                assert_eq!(admission.reason_code(), None);
                assert_eq!(
                    admission.evidence_revision(),
                    Some(PI_WINDOWS_X64_EVIDENCE_REVISION)
                );
                assert_eq!(admission.blocker_code(), None);
            } else if runtime_kind == AdapterKind::ZcodeApp {
                assert_eq!(
                    admission.status(),
                    RuntimePlatformAdmissionStatus::Qualified
                );
                assert!(admission.allows_runtime_use());
                assert!(admission.is_qualified());
                assert_eq!(admission.reason_code(), None);
                assert_eq!(
                    admission.evidence_revision(),
                    Some(ZCODE_WINDOWS_X64_EVIDENCE_REVISION)
                );
                assert_eq!(admission.blocker_code(), None);
            } else if runtime_kind == AdapterKind::DeepseekHarness {
                assert_eq!(
                    admission.status(),
                    RuntimePlatformAdmissionStatus::Qualified
                );
                assert!(admission.allows_runtime_use());
                assert!(admission.is_qualified());
                assert_eq!(admission.reason_code(), None);
                assert_eq!(
                    admission.evidence_revision(),
                    Some(DSH_WINDOWS_X64_EVIDENCE_REVISION)
                );
                assert_eq!(admission.blocker_code(), None);
            } else if runtime_kind == AdapterKind::CommandCodeCli {
                assert_eq!(admission.status(), RuntimePlatformAdmissionStatus::Preview);
                assert!(admission.allows_runtime_use());
                assert!(!admission.is_qualified());
                assert_eq!(
                    admission.reason_code(),
                    Some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
                );
                assert_eq!(admission.evidence_revision(), None);
                assert_eq!(admission.blocker_code(), None);
            } else if !matches!(
                runtime_kind,
                AdapterKind::CursorAgent
                    | AdapterKind::ClineCli
                    | AdapterKind::CommandCodeCli
                    | AdapterKind::MinimaxCodeCli
                    | AdapterKind::HermesCli
                    | AdapterKind::ZcodeApp
                    | AdapterKind::DeepseekHarness
            ) {
                // 四外接默认启用：Claude Code 也走这条通用 Windows 合格分支
                // （WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION）。
                assert!(admission.is_qualified());
                assert!(admission.allows_runtime_use());
                assert_eq!(admission.reason_code(), None);
                assert_eq!(
                    admission.evidence_revision(),
                    Some(if runtime_kind == AdapterKind::GrokBuild {
                        GROK_BUILD_WINDOWS_X64_EVIDENCE_REVISION
                    } else {
                        WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION
                    })
                );
                assert_eq!(admission.blocker_code(), None);
            } else {
                assert_eq!(
                    admission.status(),
                    RuntimePlatformAdmissionStatus::NotQualified
                );
                assert!(!admission.allows_runtime_use());
                assert_eq!(
                    admission.reason_code(),
                    Some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
                );
                assert_eq!(admission.evidence_revision(), None);
                assert_eq!(
                    admission.blocker_code(),
                    Some("runtime_platform_not_qualified")
                );
            }
        }
    }

    #[test]
    fn macos_catalog_qualifies_each_runtime_only_with_its_bound_evidence() {
        let registry = AgentRuntimeAdapterRegistry::default();
        for platform in HostPlatformKey::ALL {
            let hermes = registry.platform_admission(AdapterKind::HermesCli, platform);
            assert_eq!(
                hermes.status(),
                if platform == HostPlatformKey::MacosArm64 {
                    RuntimePlatformAdmissionStatus::Preview
                } else {
                    RuntimePlatformAdmissionStatus::NotQualified
                }
            );
            assert!(hermes.evidence_revision().is_none());
            assert!(!hermes.is_qualified());
        }

        assert_eq!(
            registry
                .platform_admission(AdapterKind::ZcodeApp, HostPlatformKey::MacosArm64)
                .status(),
            RuntimePlatformAdmissionStatus::Qualified
        );
        assert_eq!(
            registry
                .platform_admission(AdapterKind::ZcodeApp, HostPlatformKey::MacosArm64)
                .evidence_revision(),
            Some(ZCODE_MACOS_ARM64_EVIDENCE_REVISION)
        );
        assert_eq!(
            registry
                .platform_admission(AdapterKind::ZcodeApp, HostPlatformKey::MacosX64)
                .status(),
            RuntimePlatformAdmissionStatus::Preview
        );
        for platform in HostPlatformKey::ALL {
            let mini = registry.platform_admission(AdapterKind::MinimaxCodeCli, platform);
            assert_eq!(
                mini.status(),
                match platform {
                    HostPlatformKey::MacosArm64 => RuntimePlatformAdmissionStatus::Preview,
                    HostPlatformKey::MacosX64
                    | HostPlatformKey::LinuxX64
                    | HostPlatformKey::WindowsX64 => RuntimePlatformAdmissionStatus::Qualified,
                }
            );
            assert_eq!(
                mini.evidence_revision(),
                match platform {
                    HostPlatformKey::MacosX64 => Some(MINIMAX_CODE_MACOS_X64_EVIDENCE_REVISION),
                    HostPlatformKey::LinuxX64 => Some(MINIMAX_CODE_LINUX_X64_EVIDENCE_REVISION),
                    HostPlatformKey::WindowsX64 => Some(MINIMAX_CODE_WINDOWS_X64_EVIDENCE_REVISION),
                    _ => None,
                }
            );
            assert_eq!(
                mini.reason_code(),
                (!matches!(
                    platform,
                    HostPlatformKey::MacosX64
                        | HostPlatformKey::LinuxX64
                        | HostPlatformKey::WindowsX64
                ))
                .then_some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
            );
            let admitted = matches!(
                platform,
                HostPlatformKey::MacosArm64
                    | HostPlatformKey::MacosX64
                    | HostPlatformKey::LinuxX64
                    | HostPlatformKey::WindowsX64
            );
            assert_eq!(mini.allows_runtime_use(), admitted);
            assert_eq!(
                mini.blocker_code(),
                (!admitted).then_some("runtime_platform_not_qualified")
            );
        }
        for runtime_kind in AdapterKind::ALL.into_iter().filter(|kind| {
            !matches!(
                kind,
                AdapterKind::CursorAgent
                    | AdapterKind::ClineCli
                    | AdapterKind::CommandCodeCli
                    | AdapterKind::MinimaxCodeCli
                    | AdapterKind::HermesCli
                    | AdapterKind::Pi
                    | AdapterKind::GrokBuild
                    | AdapterKind::ZcodeApp
                    | AdapterKind::DeepseekHarness
            )
        }) {
            for platform in [HostPlatformKey::MacosArm64, HostPlatformKey::MacosX64] {
                let admission = registry.platform_admission(runtime_kind, platform);
                assert!(admission.is_qualified());
                assert_eq!(admission.reason_code(), None);
                assert_eq!(
                    admission.evidence_revision(),
                    Some(MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION)
                );
                assert_eq!(admission.blocker_code(), None);
            }
        }
        for platform in [HostPlatformKey::MacosArm64, HostPlatformKey::MacosX64] {
            let command = registry.platform_admission(AdapterKind::CommandCodeCli, platform);
            assert_eq!(command.status(), RuntimePlatformAdmissionStatus::Preview);
            assert!(command.allows_runtime_use());
            assert!(!command.is_qualified());
            assert_eq!(command.blocker_code(), None);
            assert_eq!(
                command.reason_code(),
                Some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
            );
            assert_eq!(command.evidence_revision(), None);

            // 四外接默认启用：Claude Code 归为已合格，证据就是它绑定到适配器的
            // macOS 资格证据（与上面通用分支同一份 revision）。
            let claude = registry.platform_admission(AdapterKind::ClaudeCodeCli, platform);
            assert_eq!(claude.status(), RuntimePlatformAdmissionStatus::Qualified);
            assert!(claude.is_qualified());
            assert!(claude.allows_runtime_use());
            assert_eq!(claude.blocker_code(), None);
            assert_eq!(claude.reason_code(), None);
            assert_eq!(
                claude.evidence_revision(),
                Some(MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION)
            );

            for kind in [AdapterKind::CursorAgent, AdapterKind::ClineCli] {
                let admission = registry.platform_admission(kind, platform);
                assert_eq!(
                    admission.status(),
                    RuntimePlatformAdmissionStatus::NotQualified
                );
                assert!(!admission.allows_runtime_use());
                assert!(!admission.is_qualified());
                assert_eq!(
                    admission.blocker_code(),
                    Some("runtime_platform_not_qualified")
                );
                assert_eq!(
                    admission.reason_code(),
                    Some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
                );
                assert_eq!(admission.evidence_revision(), None);
            }

            let pi = registry.platform_admission(AdapterKind::Pi, platform);
            assert_eq!(pi.status(), RuntimePlatformAdmissionStatus::Qualified);
            assert!(pi.allows_runtime_use());
            assert!(pi.is_qualified());
            assert_eq!(pi.reason_code(), None);
            assert_eq!(
                pi.evidence_revision(),
                Some(match platform {
                    HostPlatformKey::MacosArm64 => PI_MACOS_ARM64_EVIDENCE_REVISION,
                    HostPlatformKey::MacosX64 => PI_MACOS_X64_EVIDENCE_REVISION,
                    HostPlatformKey::WindowsX64 | HostPlatformKey::LinuxX64 => unreachable!(),
                })
            );
        }
        for platform in HostPlatformKey::ALL {
            let dsh = registry.platform_admission(AdapterKind::DeepseekHarness, platform);
            let expected_revision = match platform {
                HostPlatformKey::MacosArm64 => Some(DSH_MACOS_ARM64_EVIDENCE_REVISION),
                HostPlatformKey::MacosX64 => Some(DSH_MACOS_X64_EVIDENCE_REVISION),
                HostPlatformKey::LinuxX64 => Some(DSH_LINUX_X64_EVIDENCE_REVISION),
                HostPlatformKey::WindowsX64 => Some(DSH_WINDOWS_X64_EVIDENCE_REVISION),
            };
            assert_eq!(
                dsh.status(),
                if expected_revision.is_some() {
                    RuntimePlatformAdmissionStatus::Qualified
                } else {
                    RuntimePlatformAdmissionStatus::NotQualified
                }
            );
            assert_eq!(dsh.evidence_revision(), expected_revision);
            assert_eq!(dsh.is_qualified(), expected_revision.is_some());
            assert_eq!(
                dsh.reason_code(),
                expected_revision
                    .is_none()
                    .then_some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
            );
        }
        let grok_arm =
            registry.platform_admission(AdapterKind::GrokBuild, HostPlatformKey::MacosArm64);
        assert!(grok_arm.is_qualified());
        assert_eq!(
            grok_arm.evidence_revision(),
            Some(GROK_BUILD_MACOS_ARM64_EVIDENCE_REVISION)
        );
        let grok_x64 =
            registry.platform_admission(AdapterKind::GrokBuild, HostPlatformKey::MacosX64);
        assert!(grok_x64.is_qualified());
        assert_eq!(
            grok_x64.evidence_revision(),
            Some(GROK_BUILD_MACOS_X64_EVIDENCE_REVISION)
        );
    }

    #[test]
    fn wire_projection_uses_contract_field_and_enum_names() {
        let registry = AgentRuntimeAdapterRegistry::default();
        let blocked = serde_json::to_value(
            registry.platform_admission(AdapterKind::CursorAgent, HostPlatformKey::WindowsX64),
        )
        .unwrap();
        assert_eq!(blocked["runtimeKind"], "cursor-agent");
        assert_eq!(blocked["platform"], "windows-x64");
        assert_eq!(blocked["status"], "not_qualified");
        assert_eq!(
            blocked["reasonCode"],
            "runtime_platform.qualification_evidence_missing"
        );
        assert!(blocked["evidenceRevision"].is_null());

        let pi = serde_json::to_value(
            registry.platform_admission(AdapterKind::Pi, HostPlatformKey::WindowsX64),
        )
        .unwrap();
        assert_eq!(pi["runtimeKind"], "pi");
        assert_eq!(pi["platform"], "windows-x64");
        assert_eq!(pi["status"], "qualified");
        assert!(pi["reasonCode"].is_null());
        assert_eq!(pi["evidenceRevision"], PI_WINDOWS_X64_EVIDENCE_REVISION);

        for (platform, platform_name, revision) in [
            (
                HostPlatformKey::MacosArm64,
                "macos-arm64",
                DSH_MACOS_ARM64_EVIDENCE_REVISION,
            ),
            (
                HostPlatformKey::MacosX64,
                "macos-x64",
                DSH_MACOS_X64_EVIDENCE_REVISION,
            ),
            (
                HostPlatformKey::WindowsX64,
                "windows-x64",
                DSH_WINDOWS_X64_EVIDENCE_REVISION,
            ),
            (
                HostPlatformKey::LinuxX64,
                "linux-x64",
                DSH_LINUX_X64_EVIDENCE_REVISION,
            ),
        ] {
            let dsh = serde_json::to_value(
                registry.platform_admission(AdapterKind::DeepseekHarness, platform),
            )
            .unwrap();
            assert_eq!(dsh["runtimeKind"], "deepseek-harness");
            assert_eq!(dsh["platform"], platform_name);
            assert_eq!(dsh["status"], "qualified");
            assert!(dsh["reasonCode"].is_null());
            assert_eq!(dsh["evidenceRevision"], revision);
        }

        let qualified = serde_json::to_value(
            registry.platform_admission(AdapterKind::CodexCli, HostPlatformKey::WindowsX64),
        )
        .unwrap();
        assert_eq!(qualified["runtimeKind"], "codex-cli");
        assert_eq!(qualified["platform"], "windows-x64");
        assert_eq!(qualified["status"], "qualified");
        assert!(qualified["reasonCode"].is_null());
        assert_eq!(
            qualified["evidenceRevision"],
            WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION
        );

        // 四外接默认启用：Claude Code 在线上契约里就是一个普通的准入行——有证据
        // 的平台报 `qualified` 并带真实 evidence revision，缺证据的平台报 `preview`。
        // 只有操作员显式关闭时才会出现独立的 `disabled` 串（见后面的策略用例）。
        for (platform, platform_name, status, revision) in [
            (
                HostPlatformKey::MacosArm64,
                "macos-arm64",
                "qualified",
                Some(MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION),
            ),
            (
                HostPlatformKey::MacosX64,
                "macos-x64",
                "qualified",
                Some(MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION),
            ),
            (
                HostPlatformKey::WindowsX64,
                "windows-x64",
                "qualified",
                Some(WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION),
            ),
            (HostPlatformKey::LinuxX64, "linux-x64", "preview", None),
        ] {
            let claude = serde_json::to_value(
                registry.platform_admission(AdapterKind::ClaudeCodeCli, platform),
            )
            .unwrap();
            assert_eq!(claude["runtimeKind"], "claude-code-cli");
            assert_eq!(claude["platform"], platform_name);
            assert_eq!(claude["status"], status);
            match revision {
                Some(revision) => {
                    assert!(claude["reasonCode"].is_null(), "{platform_name}");
                    assert_eq!(claude["evidenceRevision"], revision);
                }
                None => {
                    assert_eq!(
                        claude["reasonCode"],
                        "runtime_platform.qualification_evidence_missing"
                    );
                    assert!(claude["evidenceRevision"].is_null());
                }
            }
            assert_eq!(
                registry
                    .platform_admission(AdapterKind::ClaudeCodeCli, platform)
                    .blocker_code(),
                None
            );
        }
    }

    /// 四外接默认启用：Claude Code 与 Codex / 外部 Pi / DSH 一样，默认按各平台准入
    /// 规则参与（Windows/macOS 合格、Linux preview），不再需要任何 opt-in。
    #[test]
    fn claude_code_is_admitted_by_platform_rules_by_default() {
        // 不读机器 env：guard 强制「默认启用」读数。纯函数形态的「什么都不设即启用」
        // 由 claude_runtime_policy_defaults_to_enabled_and_needs_an_explicit_disable 断言。
        let _enabled = ClaudeRuntimeDisabledPolicyGuard::enabled();
        let registry = AgentRuntimeAdapterRegistry::default();
        for platform in HostPlatformKey::ALL {
            let admission = registry.platform_admission(AdapterKind::ClaudeCodeCli, platform);
            assert!(
                admission.allows_runtime_use(),
                "{platform:?} must admit Claude Code under the default policy"
            );
            assert_eq!(admission.blocker_code(), None);
            assert_ne!(admission.status(), RuntimePlatformAdmissionStatus::Disabled);
            assert_eq!(admission.runtime_kind(), AdapterKind::ClaudeCodeCli);
            assert_eq!(admission.platform(), platform);
            match platform {
                HostPlatformKey::MacosArm64 | HostPlatformKey::MacosX64 => {
                    assert_eq!(
                        admission.status(),
                        RuntimePlatformAdmissionStatus::Qualified
                    );
                    assert_eq!(admission.reason_code(), None);
                    assert_eq!(
                        admission.evidence_revision(),
                        Some(MACOS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION)
                    );
                }
                HostPlatformKey::WindowsX64 => {
                    assert_eq!(
                        admission.status(),
                        RuntimePlatformAdmissionStatus::Qualified
                    );
                    assert_eq!(admission.reason_code(), None);
                    assert_eq!(
                        admission.evidence_revision(),
                        Some(WINDOWS_RUNTIME_COMPATIBILITY_EVIDENCE_REVISION)
                    );
                }
                HostPlatformKey::LinuxX64 => {
                    assert_eq!(admission.status(), RuntimePlatformAdmissionStatus::Preview);
                    assert_eq!(
                        admission.reason_code(),
                        Some(RuntimePlatformAdmissionReasonCode::QualificationEvidenceMissing)
                    );
                    assert!(admission.evidence_revision().is_none());
                }
            }
        }
    }

    /// 显式关闭是唯一的关闭方式：guard 模拟操作员设置 `LOOM_CLAUDE_RUNTIME_DISABLED=1`
    /// （或 `LOOM_CLAUDE_RUNTIME_ENABLED=0`）后的读数，准入矩阵必须回到 `disabled`
    /// 与 `runtime_disabled_by_policy`，且线上契约恢复 `disabled` 独立状态串。
    #[test]
    fn claude_code_is_disabled_only_by_the_explicit_switch() {
        let registry = AgentRuntimeAdapterRegistry::default();
        // 外层先钉住「默认启用」读数：inner guard drop 之后读数回到这里的覆盖，
        // 而不是机器 env——否则最后一条「已恢复默认」断言会随开发者 shell 里的
        // LOOM_CLAUDE_RUNTIME_DISABLED=1（或 …_ENABLED=0）而失败。
        let _default_reading = ClaudeRuntimeDisabledPolicyGuard::enabled();
        let guard = ClaudeRuntimeDisabledPolicyGuard::explicit_disable();
        assert!(!claude_runtime_enabled_by_policy_opt_in());
        for platform in HostPlatformKey::ALL {
            let admission = registry.platform_admission(AdapterKind::ClaudeCodeCli, platform);
            assert_eq!(admission.status(), RuntimePlatformAdmissionStatus::Disabled);
            assert!(!admission.allows_runtime_use());
            assert!(!admission.is_qualified());
            assert_eq!(
                admission.blocker_code(),
                Some(RUNTIME_DISABLED_BY_POLICY_BLOCKER_CODE)
            );
            assert!(admission.evidence_revision().is_none());
            assert_eq!(admission.runtime_kind(), AdapterKind::ClaudeCodeCli);
            assert_eq!(admission.platform(), platform);
            let wire = serde_json::to_value(&admission).unwrap();
            assert_eq!(wire["status"], "disabled");
            assert_eq!(wire["reasonCode"], "runtime_platform.upstream_unsupported");
            assert!(wire["evidenceRevision"].is_null());
        }
        drop(guard);
        assert!(
            registry
                .platform_admission(AdapterKind::ClaudeCodeCli, HostPlatformKey::WindowsX64)
                .allows_runtime_use(),
            "the guard must restore the default reading on drop"
        );
    }

    /// 默认启用 + 明确关闭的双向纯解析真值表（不依赖机器 env，也不改进程环境）。
    #[test]
    fn claude_runtime_policy_defaults_to_enabled_and_needs_an_explicit_disable() {
        // 未设 / 空 / 任意非关闭值 → 默认启用。
        for (enabled, disabled) in [
            (None, None),
            (Some(""), Some("")),
            (Some(" "), Some(" ")),
            (Some("1"), None),
            (Some(" 1 "), None),
            (None, Some("0")),
            (Some("true"), Some("true")),
            (Some("yes"), Some("false")),
            (Some("01"), Some("01")),
        ] {
            assert!(
                !claude_runtime_disabled_value(enabled, disabled),
                "{enabled:?}/{disabled:?} must keep Claude Code enabled"
            );
            assert!(
                claude_runtime_enabled_by_policy_value(enabled, disabled),
                "{enabled:?}/{disabled:?}"
            );
        }
        // 任一变量命中关闭值 → 关闭。
        for (enabled, disabled) in [
            (Some("0"), None),
            (Some(" 0 "), None),
            (None, Some("1")),
            (None, Some(" 1 ")),
            (Some("0"), Some("1")),
            // 冲突时关闭优先：关闭必须永远赢。
            (Some("1"), Some("1")),
            (Some("0"), Some("0")),
        ] {
            assert!(
                claude_runtime_disabled_value(enabled, disabled),
                "{enabled:?}/{disabled:?} must disable Claude Code"
            );
            assert!(!claude_runtime_enabled_by_policy_value(enabled, disabled));
        }
    }

    /// 历史兼容：旧策略下只有 `1` 算 opt-in；默认启用后它不再决定任何准入。
    #[test]
    fn claude_runtime_opt_in_accepts_only_the_explicit_value() {
        assert!(claude_runtime_opt_in_value(Some("1")));
        assert!(claude_runtime_opt_in_value(Some(" 1 ")));
        for raw in [
            None,
            Some(""),
            Some("0"),
            Some("true"),
            Some("yes"),
            Some("01"),
            Some("1\n0"),
        ] {
            assert!(
                !claude_runtime_opt_in_value(raw),
                "{raw:?} must not opt Claude Code back in"
            );
        }
    }
}
