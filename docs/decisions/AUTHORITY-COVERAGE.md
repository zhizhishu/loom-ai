---
document_type: decision-authority-coverage
authority: current-topic-authority-coverage
last_updated: 2026-12-05
---

# 当前主题覆盖

本表把**当前主题**路由到真正拥有该语义的当前权威章节。它只证明"当前语义有主"，不证明代码已经实现，也不保存历史 ADR 正文。

- 每行必须指向当前权威文档中**实际存在的精确章节锚点**；指向退役载体（`docs/versions`、旧数字 ADR）不算覆盖。
- 行内权威类型必须与目标目录一致：Architecture → `docs/architecture/`，Contract → `docs/contracts/`，UI → `docs/ui/`，Development → `docs/development/`，Context → `CONTEXT.md`。
- 精确字段、状态机与错误语义继续由目标章节链接的当前 Contract 拥有；本表不复制这些内容。
- 旧版本决定与旧 ADR 正文已退役，追溯方式见[退役登记](LEGACY-MAP.md)。

## 当前主题覆盖

| 当前主题 | 权威类型 | 当前权威章节 | 说明 |
| --- | --- | --- | --- |
| Core 事务与命令 | Architecture | [Core 事务与 Read Side](../architecture/foundational-invariants.md#core-command-transaction) | 单一权威、命令结果与事件回执。 |
| 受管内容 | Architecture | [受管内容](../architecture/foundational-invariants.md#core-managed-content) | Blob、附件与内容生命周期。 |
| Read Side 投影 | Architecture | [Read Side](../architecture/foundational-invariants.md#core-read-side) | 订阅、快照与缓存水位。 |
| 通知事实 | Architecture | [Core 通知](../architecture/foundational-invariants.md#core-notifications) | Occurrence、Episode 与变更日志。 |
| Camp 生命周期 | Architecture | [Camp 生命周期](../architecture/foundational-invariants.md#camp-lifecycle) | 创建、命名、删除与空会话。 |
| Workspace 与动态 Git | Architecture | [Workspace](../architecture/foundational-invariants.md#camp-workspace) | 目录工作区与 Git 能力。 |
| Composer 不变量 | Architecture | [Composer](../architecture/foundational-invariants.md#camp-composer) | 草稿、接收者与结构化内容。 |
| Camp 资源与附件 | Architecture | [Camp 资源](../architecture/foundational-invariants.md#camp-resources) | 附件路径、快照与读取边界。 |
| 成员投影 | Architecture | [成员投影](../architecture/foundational-invariants.md#member-projection) | 身份、头像与能力摘要投影。 |
| 成员身份与生命周期 | Architecture | [成员身份](../architecture/foundational-invariants.md#member-identity) | 入队、离队与零成员会话。 |
| 协作准入 | Architecture | [协作准入](../architecture/foundational-invariants.md#collaboration-admission) | 谁可以发起与加入执行。 |
| Message Delivery | Architecture | [Delivery 不变量](../architecture/foundational-invariants.md#collaboration-delivery) | 领取、投递与终态。 |
| History 与寻址 | Architecture | [History 与寻址](../architecture/foundational-invariants.md#collaboration-history-addressing) | 公共历史、可见性与引用。 |
| Session、Context 与 Bootstrap | Architecture | [Context 与 Bootstrap](../architecture/foundational-invariants.md#context-session-bootstrap) | 原生 Session 与启动分层。 |
| ContextManifest 与 Run Facts | Architecture | [Manifest 与 Run Facts](../architecture/foundational-invariants.md#context-manifest-run-facts) | 模型可见字段与事实冻结。 |
| Memory 生命周期 | Architecture | [Memory 生命周期](../architecture/foundational-invariants.md#memory-lifecycle) | 捕获、修订、遗忘与审核。 |
| Memory 写入与存储 | Architecture | [Memory 存储](../architecture/foundational-invariants.md#memory-write-store) | 写入命令与存储边界。 |
| Skills 与 MCP 运输 | Architecture | [Skill/MCP 与 Built-in 运输](../architecture/foundational-invariants.md#skills-builtin-transport) | 选择、冻结、加载与回执。 |
| Skill Library 与投影 | Architecture | [Skill Library 投影](../architecture/foundational-invariants.md#skills-library-projection) | 受管文件与设备投影。 |
| Runtime Catalog 与安装 | Architecture | [Runtime Catalog 与 Installation](../architecture/foundational-invariants.md#runtime-catalog-installation) | 目录、安装发现与准入。 |
| Runtime 进程与校验 | Architecture | [Runtime 进程与校验](../architecture/foundational-invariants.md#runtime-process-verification) | 启动、探针与版本身份。 |
| Runtime 恢复与关闭 | Architecture | [Runtime 恢复与关闭](../architecture/foundational-invariants.md#runtime-recovery-shutdown) | 取消、收敛与退出。 |
| Evidence 与 Runtime Activity | Architecture | [Evidence 与 Activity](../architecture/foundational-invariants.md#evidence-canonical-activity) | 证据、活动与输出预算。 |
| Qualification 与 Benchmark | Architecture | [Qualification 证据](../architecture/foundational-invariants.md#qualification-evidence) | 证据账本与评测边界。 |
| 产品与执行表面 | Architecture | [产品/执行表面](../architecture/foundational-invariants.md#product-execution-surface) | 执行台、状态与恢复入口。 |
| 产品与导航 | Architecture | [产品与导航](../architecture/foundational-invariants.md#product-navigation) | Navigation Snapshot 与侧栏。 |
| Scheduled Automation | Architecture | [Scheduled Automation](../architecture/foundational-invariants.md#scheduled-automation) | 原子领取与派发。 |
| User Automation Trial | Architecture | [User Automation Trial](../architecture/foundational-invariants.md#user-automation-trial) | 诊断试用与 CLI 边界。 |
| Desktop 权威准入 | Architecture | [Desktop 权威准入](../architecture/foundational-invariants.md#desktop-authority-admission) | data-dir lease 与 generation fencing。 |
| 原位升级与 migration switch | Architecture | [Availability-first Runtime](../architecture/availability-first-runtime.md#migration-switch) | 升级、回退与 recovery。 |
| 统一 Host 命令与事件 | Architecture | [统一 Rust Host](../architecture/unified-rust-host.md#命令事件与兼容性) | 命令、事件与兼容性边界。 |
| DeepSeek Harness ACP | Architecture | [DSH ACP](../architecture/runtime-catalog-boundaries.md#deepseek-harness-acp) | 平台准入与增量边界。 |
| Cline 实施边界 | Architecture | [Cline 实施边界](../architecture/runtime-catalog-boundaries.md#cline-实施边界) | 唯一官方 ACP 与限制。 |
| Command Code macOS 准入 | Contract | [Runtime 平台准入](../contracts/runtime-platform-admission-v2.md#8-command-code-macos-preview) | macOS Preview 的准入条件。 |
| Desktop Runtime 迁移与恢复 | Contract | [Desktop Runtime Availability v2](../contracts/desktop-runtime-availability-v2.md#7-authority-ready-and-optional-subsystem-gates) | 准入与可选子系统门禁。 |
| Built-in Send 文件引用 | Contract | [Camp Message Send v27](../contracts/camp-message-send-v27.md#agent-文件引用与发送教学) | Agent 文件引用与发送教学。 |
| Windows Web 凭据可用性 | Contract | [Host Web v4](../contracts/host-web-v4.md#windows-web-凭据可用性) | Windows 私有存储例外。 |
| Runtime 文件变化读取兼容 | Contract | [Runtime File Change v3](../contracts/runtime-file-change-observation-v3.md#canonical-与读取兼容) | 规范读取与旧格式兼容。 |
| Camp 内单聊 UI | UI | [Thread 会话工作区](../ui/components/conversation-workspace.md#camp-内单聊) | 单聊入口与私有路由展示。 |
| Runtime 图片与消息图片 UI | UI | [Thread 会话工作区](../ui/components/conversation-workspace.md#runtime-图片与消息图片) | 统一图片与文件展示。 |
| Linux 验收 gate | Development | [Server 开发预览](../development/server-preview.md#linux-的两个验收-gate) | Linux 目标机的两个验收 gate。 |
| 领域术语 | Context | [Domain Glossary](../../CONTEXT.md#domain-glossary) | 领域术语与概念边界。 |
