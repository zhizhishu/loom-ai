---
document_type: current-decision-navigation
authority: current-authority-and-rationale-routing
last_updated: 2026-12-30
---

# 当前规范与已决策产品导航

查[已拍板的决定](#decided-products)或按[功能主题](#当前规范主题导航)找正文。精确章节见[主题覆盖表](AUTHORITY-COVERAGE.md)，记录取舍见[决策治理](README.md)，旧决定见[退役登记](LEGACY-MAP.md)。

## 当前权威集

- 长期架构：[Architecture](../architecture/README.md)；跨版本不变量：[基础不变量](../architecture/foundational-invariants.md)。
- 字段级合同：[Contracts](../contracts/README.md)；界面规范：[UI](../ui/README.md)；开发与运维：[Development](../development/README.md)。
- 领域术语：[`CONTEXT.md`](../../CONTEXT.md)。
- LOOM 现行三件套：[架构](../loom/LOOM-ARCHITECTURE.md)、[交接](../loom/LOOM-HANDOFF.md)、[验收](../loom/LOOM-ACCEPTANCE.md)；运行端兼容性证据：[兼容性清单](../runtime-compatibility.md)。

<a id="decided-products"></a>

## 已决策产品与治理

| ID | 决定键 | 已决定内容 | 当前权威 |
| --- | --- | --- | --- |
| D1 | `builtin-pi` | 主助手 = 内置 Pi + Pi Purge，开箱即用；Pi、DSH、Codex、Claude Code 四个运行端，Claude Code 与另外三个外接运行端一样**默认启用**，只按各平台准入规则与资格证据参与（`crates/loom-core/src/runtime_platform_admission.rs`）；只有显式关闭才回到禁用：`LOOM_CLAUDE_RUNTIME_DISABLED=1` 或 `LOOM_CLAUDE_RUNTIME_ENABLED=0`（两者同时命中时关闭优先），平台准入仍照旧生效。 | [LOOM 架构](../loom/LOOM-ARCHITECTURE.md)、[Runtime Catalog](../architecture/runtime-catalog-boundaries.md) |
| D2 | `db-zero-migration` | 旧数据库零迁移：LOOM 只接受当前数据契约，检测到未知或历史数据契约即结构化拒绝启动。保留原目录，由用户在新空目录全新安装，不原地升级、迁移或自动清理。 | [Availability-first Runtime](../architecture/availability-first-runtime.md)、[Runtime 基础不变量](../architecture/foundational-invariants.md) |
| D3 | `retire-docs-versions` | 旧 220 条历史 ADR 冻结体系正式退役，正文仅从 Git 历史追溯；同时退役 `docs/versions` 与版本内决策，只保留本页导航、当前主题覆盖与退役登记，并禁止复活目录、迁移清单或编号 ADR。 | [当前决策治理](README.md)、[当前主题覆盖](AUTHORITY-COVERAGE.md)、[退役登记](LEGACY-MAP.md) |
| D4 | `loom-hard-cut` | 硬切改名已落地：不迁移旧包、旧浏览器状态与旧数据；旧安装按全新安装处理，历史格式只作 B0 冻结样本的负向验收输入。 | [LOOM 架构](../loom/LOOM-ARCHITECTURE.md)、[硬切外部样本](../../scripts/fixtures/hard-cut-e13/external/README.md) |
| D5 | `multi-platform-validation` | 正式编测、打包与镜像优先走 GitHub Actions。Colab 是每次另行确认的备选。用户本机不编译、不起服、不调用本机 Claude CLI。容器仅在命中路径的 `main` 推送，或在 `main` 手动指定 `publish=true` 且检查通过后发布；生产部署另行确认。 | [CI](../../.github/workflows/ci.yml)、[完整检查](../../.github/workflows/full-check.yml)、[容器发布](../../.github/workflows/loom-v2-container.yml)、[LOOM 验收](../loom/LOOM-ACCEPTANCE.md) |

<a id="governance-boundary"></a>

## 治理边界

上表决定取代冲突的旧说法，具体行为由对应规范定义。`accepted` 不代表已实现；核对代码、测试和[验收证据](../../LOOM-IMPLEMENTATION.md)时，指出与规范不符之处及证据缺口。

## 当前规范主题导航

| 主题 | 当前权威 |
| --- | --- |
| 文档与决策治理 | [文档导航](../README.md)、[当前决策治理](README.md)、[当前主题覆盖](AUTHORITY-COVERAGE.md) |
| 跨主机执行与内置工具 | [跨主机执行](../architecture/cross-host-execution.md)、[Workspace RPC v1](../contracts/workspace-rpc-v1.md)、[Built-in Tool Transport v46](../contracts/builtin-tool-transport-v46.md)、[Built-in Tool Runtime](../architecture/builtin-tool-runtime.md) |
| Core data 与 Read Side | [基础不变量](../architecture/foundational-invariants.md)、[Availability-first Runtime](../architecture/availability-first-runtime.md)、[Domain Command Result v2](../contracts/domain-command-result-v2.md) |
| Camp、Workspace 与附件 | [Camp Identity](../architecture/camp-identity.md)、[动态 Camp 队员关系](../architecture/dynamic-camp-membership.md)、[Camp Membership v3](../contracts/camp-membership-v3.md)、[Camp 永久删除](../architecture/camp-deletion.md)、[Camp Attachment v12](../contracts/camp-attachment-v12.md) |
| Composer、Mention 与连续消息 | [Public Camp Composer](../architecture/camp-composer-draft.md)、[Camp Composer Draft v20](../contracts/camp-composer-draft-v20.md)、[结构化 Mention](../ui/components/structured-mentions.md)、[Input History v1](../contracts/input-history-v1.md) |
| Camp Open、历史与寻址 | [Camp Open Read Path](../architecture/camp-open-read-path.md)、[Camp Open Projection v30](../contracts/camp-open-projection-v30.md)、[Camp History v16](../contracts/camp-history-v16.md)、[Thread Naming v1](../contracts/thread-naming-v1.md) |
| 文件预览 | [File Preview](../architecture/file-preview.md)、[File Preview v23](../contracts/file-preview-v23.md)、[Thread 文件预览区](../ui/components/file-preview.md) |
| Message Delivery 与单聊 | [Public Camp Message/Delivery](../architecture/public-a2a-message-delivery.md)、[Message Delivery v18](../contracts/message-delivery-v18.md)、[Single Chat](../architecture/single-chat.md)、[Single Chat v9](../contracts/single-chat-v9.md) |
| Task、协作与 AgentRun 恢复 | [Durable Task v6](../contracts/durable-task-v6.md)、[Collaboration State v4](../contracts/collaboration-state-v4.md)、[AgentRun Recovery](../architecture/agent-run-recovery.md)、[AgentRun Continuation v4](../contracts/agent-run-continuation-v4.md) |
| Mission | [使命架构](../architecture/missions.md)、[Mission v13](../contracts/mission-v13.md)、[使命板 UI](../ui/components/mission-board.md) |
| Session、Context 与 Bootstrap | [ContextManifest Evidence v42](../contracts/context-manifest-evidence-v42.md)、[Context Delivery Profile v15](../contracts/context-delivery-profile-v15.md)、[Run Facts v10](../contracts/run-facts-v10.md)、[Bootstrap v6](../contracts/native-session-bootstrap-v6.md) |
| Skills、MCP 与 Built-ins | [Skills 架构](../architecture/skills.md)、[Skills Rebuild v2](../contracts/skills-rebuild-v2.md)、[Built-in Tool Transport v46](../contracts/builtin-tool-transport-v46.md) |
| Memory | [Online Memory Capture](../architecture/online-memory-capture.md)、[Memory Capture v3](../contracts/memory-capture-v3.md)、[基础不变量](../architecture/foundational-invariants.md) |
| Runtime Catalog、启动与准入 | [Runtime Catalog Boundaries](../architecture/runtime-catalog-boundaries.md)、[Runtime Launch and Verification v73](../contracts/runtime-launch-and-verification-v73.md)、[Runtime Platform Admission v2](../contracts/runtime-platform-admission-v2.md)、[Managed Runtime Process v2](../contracts/managed-runtime-process-v2.md) |
| Windows 与宿主机平台 | [Windows Desktop Platform](../architecture/windows-desktop-platform.md)、[统一 Rust Host](../architecture/unified-rust-host.md)、[Host Lifecycle v2](../contracts/host-lifecycle-v2.md)、[Host Web v9](../contracts/host-web-v9.md) |
| 退出、取消与中断恢复 | [Planned Shutdown v8](../contracts/planned-shutdown-v8.md)、[Cancellation Settlement v2](../contracts/cancellation-settlement-v2.md)、[Accepted Input Recovery v8](../contracts/accepted-input-recovery-v8.md)、[Network Interruption Recovery v2](../contracts/network-interruption-recovery-v2.md) |
| Evidence、Runtime Activity 与 Usage | [Run Process Detail Surface v57](../contracts/run-process-detail-surface-v57.md)、[Runtime Usage Monitoring v11](../contracts/runtime-usage-monitoring-v11.md)、[Runtime Execution Metrics v7](../contracts/runtime-execution-metrics-v7.md)、[Runtime Activity Registry](../runtime-activity/registry.md) |
| Runtime 图片与文件变化 | [Runtime 图片架构](../architecture/runtime-images.md)、[Runtime Images v5](../contracts/runtime-images-v5.md)、[Runtime File Change Observation v9](../contracts/runtime-file-change-observation-v9.md) |
| 通知与注意力 | [Notification Episode v12](../contracts/notification-episode-v12.md)、[Current User Attention v10](../contracts/current-user-attention-v10.md)、[通知架构](../architecture/notification-episodes.md) |
| 渠道 | [Channel Message Bridge v1](../contracts/channel-message-bridge-v1.md)、[Channel Storage v3](../contracts/channel-storage-v3.md)、[飞书](../architecture/feishu-channel.md)、[Lark](../architecture/lark-channel.md)、[钉钉](../architecture/dingtalk-channel.md) |
| User Automation 与 Scheduled Automation | [User Automation](../architecture/user-automation.md)、[User Automation v6](../contracts/user-automation-v6.md)、[Scheduled Automation](../architecture/scheduled-automation.md)、[Scheduled Automation v5](../contracts/scheduled-automation-v5.md) |
| Qualification 与 Benchmark | [Benchmark Protocol](../architecture/benchmark-protocol.md)、[Benchmark Protocol v3](../contracts/benchmark-protocol-v3.md)、[Semantic Judge Views v12](../contracts/semantic-judge-views-v12.md)、[Tool Interaction Measurement v2](../contracts/tool-interaction-measurement-v2.md) |
| 产品与 Renderer | [UI 规范](../ui/README.md)、[Desktop Navigation Refresh](../architecture/desktop-navigation-refresh.md)、[Navigation Read v1](../contracts/navigation-read-v1.md)、[Desktop App Updates](../architecture/desktop-app-updates.md)、[App Update v7](../contracts/app-update-v7.md)、[Thread 会话工作区](../ui/components/conversation-workspace.md) |
| 队伍与成员身份 | [Team 管理架构](../architecture/team-management.md)、[Team Templates v2](../contracts/team-templates-v2.md)、[Member Avatar v4](../contracts/member-avatar-v4.md)、[队员身份 UI](../ui/components/member-identity.md) |
| LOOM 现行文档与验收 | [LOOM 文档导航](../loom/README.md)、[LOOM 架构](../loom/LOOM-ARCHITECTURE.md)、[LOOM 交接](../loom/LOOM-HANDOFF.md)、[LOOM 验收](../loom/LOOM-ACCEPTANCE.md)、[LOOM 实现状态](../../LOOM-IMPLEMENTATION.md) |
| Runtime 兼容性证据 | [Runtime 兼容性清单](../runtime-compatibility.md)、[Runtime 平台安全不变量](../architecture/foundational-invariants.md) |
