use super::*;
use std::{fs, os::unix::fs::PermissionsExt};

// 四外接默认启用（Claude Code / Codex / 外部 Pi / DSH）：Claude Code 默认与其它外接
// 一样可选，只有操作员显式关闭（`LOOM_CLAUDE_RUNTIME_DISABLED=1` 或
// `LOOM_CLAUDE_RUNTIME_ENABLED=0`）时，策略闸门才在 spawn 之前拒绝。
//
// 下面两条用例分别固化两侧：默认侧（本文件的手工 smoke 需真的能启动）与
// 显式关闭侧（模型目录查询与健康探测都被拒，且夹具从未被执行）。
#[tokio::test]
async fn claude_catalog_probe_is_refused_by_policy_before_any_process() {
    // guard 只在本次用例的线程上把策略读数压成 disabled（thread-local + RAII），
    // 不改进程环境，因此同进程并行跑的默认策略用例不受影响。
    use loom_core::runtime_platform_admission::ClaudeRuntimeDisabledPolicyGuard;
    let _disabled = ClaudeRuntimeDisabledPolicyGuard::explicit_disable();
    assert!(
        !loom_core::runtime_platform_admission::claude_runtime_enabled_by_policy_opt_in(),
        "the guard must make the policy read disabled for this test thread"
    );
    let root = env::temp_dir().join(format!("loom-claude-catalog-{}", uuid::Uuid::new_v4()));
    let _cleanup = ProbeRootCleanup(root.clone());
    fs::create_dir_all(&root).unwrap();
    let executable = root.join("claude-fixture");
    fs::write(
        &executable,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$(/usr/bin/dirname \"$0\")/launches\"\n",
    )
    .unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();

    // 两条入口都必须被 AvailabilityCheck 闸门拒绝，且在 spawn 之前。
    let catalog = refresh_model_catalog(&executable, AdapterKind::ClaudeCodeCli).await;
    let catalog_error = catalog.expect_err("a disabled Runtime must not report a model catalog");
    assert!(
        format!("{catalog_error:#}").contains("runtime_launch_disallowed_for_availability_check"),
        "{catalog_error:#}"
    );
    let direct = claude_code_model_catalog(&executable, Duration::from_secs(10)).await;
    let direct_error = direct.expect_err("a disabled Runtime must not query list_models");
    assert!(
        format!("{direct_error:#}").contains("runtime_launch_disallowed_for_availability_check"),
        "{direct_error:#}"
    );

    // 健康探测同样不得执行 --version/--help/auth status。
    let probe = claude_code_capability_probe_at(&executable, None, None, &[]).await;
    assert_eq!(probe.result.status, AgentRuntimeProbeStatus::ProbeFailed);
    assert!(
        probe
            .result
            .detail
            .as_deref()
            .is_some_and(|detail| detail.contains("runtime_launch_disallowed_for_health_probe")),
        "{:?}",
        probe.result.detail
    );
    assert_eq!(probe.result.reported_version, None);
    assert!(probe.models.is_empty());
    let failure = probe
        .result
        .failure
        .expect("policy refusal carries a failure");
    assert_eq!(failure.code, "runtime_disabled_by_policy");
    assert_eq!(failure.phase, RuntimeFailurePhase::Spawn);
    assert!(!failure.retryable);

    assert!(
        !root.join("launches").exists(),
        "policy refusal must not execute the Claude executable"
    );
}

#[tokio::test]
#[ignore = "manual installed Claude Code no-Prompt catalog smoke; requires an installed, authenticated Claude Code"]
async fn claude_catalog_real_runtime_smoke() {
    // 四外接默认启用：这条手工探测在默认策略下就应可行，不再需要 opt-in；
    // 若操作员显式关闭了 Claude，它会显式失败并指向策略闸门。
    assert!(
        loom_core::runtime_platform_admission::claude_runtime_enabled_by_policy_opt_in(),
        "Claude Code is explicitly disabled; unset {}=1 / {} instead of 0",
        loom_core::runtime_platform_admission::CLAUDE_RUNTIME_DISABLED_ENV,
        loom_core::runtime_platform_admission::CLAUDE_RUNTIME_ENABLED_ENV
    );
    let executable =
        find_adapter(AdapterKind::ClaudeCodeCli).expect("Claude Code must be installed");
    let probe = claude_code_capability_probe_at(&executable, None, None, &[]).await;
    assert_eq!(
        probe.result.status,
        AgentRuntimeProbeStatus::Ready,
        "{:?}",
        probe.result.failure
    );
    assert!(
        probe
            .result
            .capabilities
            .iter()
            .any(|value| value == CLAUDE_MODEL_CATALOG_CAPABILITY)
    );
    assert!(probe.models.len() > 1);
    println!(
        "Claude Code {:?}: {} selectable models",
        probe.result.reported_version,
        probe.models.len() - 1
    );
}
