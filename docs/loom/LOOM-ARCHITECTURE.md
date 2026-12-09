# LOOM 架构计划书（唯一现行版）

> **现行文档 · 2026-11-18 起生效（2026-12-05 现行架构对齐）。** LOOM 现行文档只认三份：本页（唯一架构权威）、[LOOM-HANDOFF.md](LOOM-HANDOFF.md)（交接与施工规则）、[LOOM-ACCEPTANCE.md](LOOM-ACCEPTANCE.md)（验收标准）。参考项目清单见 [LOOM-V2-REFERENCE-LOCK.md](LOOM-V2-REFERENCE-LOCK.md) 与 [reference/UPSTREAMS.md](../../reference/UPSTREAMS.md)；实际进度与验收结果只看根目录 [LOOM-IMPLEMENTATION.md](../../LOOM-IMPLEMENTATION.md)。历史计划书保留最小溯源锚点于 [archive/plans-2026-11-18](archive/plans-2026-11-18/README.md)，不再保留并行施工计划书。
>
> **2026-12-05 现行落地架构总览**：
> - **唯一大脑与仓库拓扑**：`crates/loom-core`（Rust Core + SQLite 唯一事实与权限中心）+ `crates/loom-web`（Web API 与公开分享 `/s/<token>`）+ `crates/loom-node`（跨平台设备节点）+ `crates/loom-protocol`；前端为 `apps/desktop`（`loom-native` 三栏工作台）、`apps/web`（复用 `loom-native`）与独立试编的 `apps/mobile`（iOS）。本仓（Git 仓库根）即唯一标准单仓（代码 + 本地私有 `mindfile` 记忆 `PROJECT_ID.md`/`AGENTS.md`/`PROJECT_CONTEXT.md`/`TASK.md`/`LOG.md` + `reference/` 13 个 MIT 参考仓 + `archive/` 仅留冷备）。
> - **核心复用与已落地能力**：协作/派工/聊天图表（Recharts/Mermaid/KaTeX/生图）/词表/流式精准脱敏与人话报错复用 **Mikka**；设备节点/每助手记忆隔离与学习插件复用 **PiBot**；Office 三件套（`.xlsx`/`.pptx`/`.docx` 生成与预览，`.pptx`/`.docx` 经 LibreOffice 转 PDF 逐页预览）复用 **DSH `skill-office`**；互动成果画布离线编译（`scripts/loom-canvas/`）与公开分享（撤销即 404）复用 **RokBot**；运行端 job 派活复用 **cospan**；主助手内置 **Pi + Pi Purge**。
> - **四端与隔离边界**：支持 Pi、DSH、Codex、Claude Code 四运行端及纯手设备（Tool Node 只装 `loom-node`，明确拒派远端 Agent Run）。Claude Code 与另外三个外接运行端一样**默认启用**，只按各平台准入规则与资格证据参与（`crates/loom-core/src/runtime_platform_admission.rs`）；只有显式关闭才标 `runtime_disabled_by_policy`（`LOOM_CLAUDE_RUNTIME_DISABLED=1` 或 `LOOM_CLAUDE_RUNTIME_ENABLED=0`，关闭优先），隔离验收 Runner 也可用 `r.claudeRuntimeEnabled: false` 关掉；用户本机 Win11 禁编译、禁起服、禁调本机 Claude CLI。
> - **开发与验收管线**：重编译与 Linux 全量验收在 **Colab 隔离机**，终验与 Windows/iOS 打包走 **GitHub Actions**，DE-BERO 仅保留正式服务。
>
> 本页只定义架构口径；具体交付数据与通过率一律看根目录 [LOOM-IMPLEMENTATION.md](../../LOOM-IMPLEMENTATION.md)。

## 0. 一句话

**LOOM = 一个永远在的 Bot ＋ 可换的大脑 ＋ 可连的多台电脑 ＋ 统一的能力/记忆/授权。**

骨架照 **Mikka（怎么协作）＋ PiBot（怎么落到每台设备）** 来做；**内置 Pi ＋ Pi Purge 是主助手**；UI 就是现在的 `loom-native`，不重做。其余参考项目只取零件。

## 1. 已拍板（工兵不得改）

| # | 决定 | 含义 |
|---|---|---|
| 1 | **UI 不动** | `loom-native` 左中右三栏、配色、助手、群聊、工作/资产/流程/电脑、用户指定的粉发绿眼猫耳品牌。只换数据服务适配，不重画。 |
| 2 | **Mikka + PiBot 是主体** | Bot/群聊/唤醒/派工/审查照 Mikka；中心管 Bot 与能力、设备本地执行、Bot 看板、虚拟屏、Bot 学习与记忆插件照 PiBot。两者源码直接复用。 |
| 3 | **其余只是参考** | ACCP、DSH 内部机制、DeskFleet、MindFS、UFO³、AgentDock、agent-purge、ROVAI、AgenTeam、MOVO：取具体零件或规则，不当骨架。 |
| 4 | **主助手 = 内置 Pi + Pi Purge** | LOOM 自带、开箱即用；Pi Purge 给主助手人格/提示词。主助手既能**直接操控 B/C 电脑**（经 Tool Broker），也能**把活派给四个运行端**。 |
| 5 | **四个运行端，Claude 与另三个外接端同样默认启用** | Pi、DSH、Codex、Claude Code。ACP 是线协议，ACCP 是协作规则来源，都不是第五个运行端。**Claude Code 产品默认启用**，按平台准入与资格证据参与（`crates/loom-core/src/runtime_platform_admission.rs`），不再靠 opt-in 才启动；只有显式关闭才标 `runtime_disabled_by_policy`：`LOOM_CLAUDE_RUNTIME_DISABLED=1` 或 `LOOM_CLAUDE_RUNTIME_ENABLED=0`（关闭优先），隔离验收 Runner 亦可用 `r.claudeRuntimeEnabled: false` 显式关闭；用户本机 Win11 仍严禁调用本机 Claude CLI。 |
| 6 | **一个 Core，一个库** | Rust Core + SQLite 是唯一事实与权限中心。不另跑 Mikka 的 Postgres，不另起 PiBot Center，不建第二套调度或数据库。 |
| 7 | **四能力一处勾选** | Skill / MCP / Rule / Hook；记忆是独立第五层。勾选 ≠ 加载 ≠ 真调用，后两步要运行端回执。 |
| 8 | **电脑和大脑分开** | B/C 可以只装 LOOM Node（文件/终端/浏览器/屏幕），不强制装任何 Agent；重活再选装本地 Runner。 |
| 9 | **人格不扩权** | 换人格、换大脑都不改变 Bot 身份与授权；Pi Purge Strict 只在隔离实验用。 |
| 10 | **开源直接用，可以整段照抄** | 参考快照许可已统一为 MIT。Mikka、PiBot 等上游代码可以整段照抄/移植/原样运行，保留版权与出处即可；LOOM 只写最薄适配层（规则见交接书 §2）。 |
| 11 | **开发与验收用隔离机（Colab + GitHub Actions）** | 重编译与 Linux 验收在 **Colab 隔离机** 执行，终验与 Windows/iOS 打包走 **GitHub Actions**，DE-BERO 仅保留正式服务；始终不碰用户电脑上的服务、数据和全局配置。 |
| 13 | **运行端派活直接用 cospan** | 主助手/Factory 把活交给 Codex、DSH 时，设备上的执行层直接用 cospan（MIT）的 job 协议与驱动：send / wait / observe（≤8 KiB）/ continue / result / cancel，后台独立 worker，原生 CLI 无头调用，运行前后 git 差异作为改动证据。事实仍只记在 Core；cospan 自己的 `~/.cospan` 状态只是设备本地缓存。它的 claude、agy 驱动不启用。开发 LOOM 时也用它在 Bero 上派 Codex/DSH 工兵。 |
| 12 | **最终跑在云上** | 终态是云端：Linux Core + Web 登录 + 各设备 LOOM Node 连上来。DE-BERO 上的部署就是云端形态的第一版，所以 Core 不得依赖 Windows 本机路径或桌面进程。 |

## 2. 架构图

基于用户确认的商量版，只加了来源标注和主助手两条线。

```mermaid
flowchart TB
    UI["LOOM 原生三栏工作台<br/>Web / Desktop / 未来 Mobile<br/>助手 · 群聊 · 工作 · 成果 · 电脑<br/>Bot 看板参考 PiBot"]

    subgraph CORE["统一 Rust Core · 唯一事实与权限中心"]
        direction TB
        BOT["长期 Bot / BotTeam / Coordinator<br/>群聊 · 唤醒 · 委派<br/>主体：Mikka"]
        WORK["协作调度<br/>Goal → Step DAG → Assignment<br/>Claim / Lease / Fence / 恢复<br/>Mikka 派工 + ACCP 规则"]
        POLICY["User / Workspace / Grant / Audit<br/>权限与安全"]
        CAP["Skills / MCP / Rules / Hooks<br/>选择 → 冻结 → 加载 → 调用 → 证据<br/>每 Bot 能力：PiBot"]
        MEM["Persona / PromptComposer<br/>MemoryScope / 长期记忆<br/>Bot 学习 + 记忆插件：PiBot"]
        BOT --> WORK
        POLICY --> WORK
        CAP --> WORK
        MEM --> WORK
    end

    DB[("SQLite + 受管成果<br/>身份 · 任务 · 版本 · 审计")]
    UI <--> BOT
    CORE <--> DB

    RP["RuntimePort<br/>优先 ACP，必要时原生 SDK"]
    WORK --> RP

    subgraph RUNTIME["四种 AI Runtime · 复用原生 Agent Loop"]
        PI["Pi · 受管 RPC<br/>内置 · 主助手默认大脑"]
        PURGE["Pi Purge · 原生扩展<br/>Off / Append / Replace<br/>Fallback / Strict"]
        DSH["DSH · 独立 Adapter"]
        CODEX["Codex · Native Adapter"]
        CLAUDE["Claude Code · 产品默认启用<br/>按平台准入，可显式关闭"]
        PURGE --> PI
    end

    RP --> PI & DSH & CODEX & CLAUDE
    MEM -.-> PURGE
    BOT ==>|"主助手 = 内置 Pi + Purge"| PI

    MODELS["现有模型服务 / Octopus<br/>DeepSeek Flash / Max 等<br/>Chat · Responses · Anthropic 协议"]
    RUNTIME --> MODELS

    BROKER["Tool Broker / DevicePort<br/>设备配对 · Grant · Lease · 实际回执"]
    POLICY --> BROKER
    RUNTIME --> BROKER
    PI ==>|"主助手直接操控 B/C"| BROKER

    subgraph EXEC["三种执行模式 · 节点对标 PiBot Host / Mikka daemon"]
        T["Tool Node<br/>只装设备节点，无需本地 Agent"]
        L["Local Runner<br/>设备上运行已授权 Agent"]
        H["Hybrid<br/>远程工具与本地 Runner 结合"]
    end
    BROKER --> T & L & H

    DEV["Windows / macOS / Linux<br/>Files · Terminal · Browser · Computer<br/>看屏（PiBot Shower）· 人类接管（Mikka）· 权限撤销"]
    EXEC --> DEV

    ART["Artifact → Candidate<br/>独立 Review → 用户接受 → 发布<br/>审查流：Mikka"]
    DEV --> ART
    ART --> WORK
    ART --> UI

    ENT["未来企业扩展<br/>多组织治理 · 配额 · 审计"]
    ENT -.-> POLICY
```

## 3. 每一层直接用什么（复用总表）

路径相对各参考仓库根；13 个归位本仓 `reference/` 的 MIT 参考镜像当前 HEAD 见 [reference/UPSTREAMS.md](../../reference/UPSTREAMS.md)，历史参考版本与外部参考仓（`pi-agent`、`pibot`、`accp`、`rovai-ai`）的固定 SHA 溯源见 [参考锁](LOOM-V2-REFERENCE-LOCK.md)。仓内 crate 已统一命名：`crates/rovai-core/*` → `crates/loom-core/*`，`crates/rovai-web/*` → `crates/loom-web/*`（下表保留原对照行按此映射读取）。“LOOM 只写”是允许新增的全部范围，超出就是造轮子。

| 层 | 主体来源（直接复用） | 参考零件 | LOOM 已有、要对齐的 | LOOM 只写 |
|---|---|---|---|---|
| **Bot / 群聊 / 唤醒** | Mikka `lib/coordinator/group-routing.ts`、`group-turns.ts`、`group-factory.ts`、`route-group.ts`、`wake-after-commit.ts`、`wake.ts`、`wake-recovery.ts`、`lease.ts`；术语 `docs/design/glossary.md`、`orchestration.md` | PiBot `host-core/group-chat-orchestrator.js`、`group-chat.js`（跨设备 Room） | `crates/loom-core/src/teams.rs`、`collaboration.rs`、`crates/loom-protocol/src/v2_coordinator*.rs` | 把 Mikka 的路由/唤醒算法移植进 Rust Core 并接现有 Team/Thread 数据；不搬 Postgres DDL |
| **派工 / 认领 / 恢复** | Mikka `lib/factory/automatic-dispatch.ts`、`dispatch.ts`、`claim.ts`、`reconcile.ts`、`dispatch-recovery.ts`、`watchdog.ts`；`lib/computer/worker-lease.ts` | ACCP 的 claim/lease/fencing 不变量（`internal/controlplane/tasks_execution.go`） | `crates/loom-core/src/loom.rs` 的 `claim_acquire*`、`scripts/loom-v2-runtime-file-guard.ts` | 写入前必须持有 claim + fence；把 guard 接到 Core 已有 claim，不另造 Rust 版 ACCP 服务 |
| **注意力 / 等你拍板** | Mikka `lib/attention/*`（store、score、interrupt、handoff）、`lib/coordinator/question-attention.ts`、`waiting-questions.ts` | PiBot `runtime-bot-board.js`、`bot-board-protocol.js`（需要你/工作中/待查看/空闲） | `notification*.rs` | 投影到现有 UI 的看板与右栏 |
| **成果 / 审查 / 接受** | Mikka `lib/factory/artifact-review.ts`、`check-independence.ts`、`acceptance-state.ts`、`approval.ts`、`lib/artifacts/store.ts`、`lib/project-map/graph.ts` | — | `managed_attachment.rs`、`execution_evidence*.rs` | 用户接受与发布分开（Mikka accept 会合并 PR，LOOM 不照搬这一步） |
| **每 Bot 能力（四能力）** | PiBot `host-core/plugins/manager.js`（内容指纹与授权指纹分开）、`capabilities/skill.js`、`capabilities/mcp.js`、`turn-sync.js`（prepare/confirm/restore）、`third-party/pi-skills.js` | DSH 原生 Hook / Profile；Mikka `packages/daemon/src/agents/run-context.ts`（冻结 Skill 快照） | `member_capability.rs`、`skill_projection.rs`、`mcp*.rs`、`local_hook.rs`、`resources/dsh-hook-executor` | 保存选择 / 设备准备 / 实际生效 / 明确失败四态分开显示；Hook 回归 DSH 原生 |
| **人格 / 记忆 / 学习** | PiBot `host-core/bot-soul.js`、`bot-prompt.js`、`bot-learning.js`、`hindsight-*.js`、`plugins/hindsight/hindsight-format.js:23-35`（记忆库包含助手 ID）；不采用 Mikka 跨助手 profile memory | AgenTeam `agenteam-server/src/main/java/com/stonewu/agenteam/service/memory/MemoryPromptService.java:40-59`、同目录 `MemoryPolicy.java:126-150`（按用户＋助手读取、校验来源）；agent-purge 的 Persona 解析（**不含**其 DSH 审批/沙箱 Hook） | `memory.rs`、`memory_retrieval.rs` | 每个助手（包括 Pi）的记忆及个人资料完全隔离，助手内保持项目过滤；旧 Hearth / Mutual 未分配，用户显式分配后才归指定助手；Persona 绑定写进 Run 快照 |
| **主助手（Pi + Pi Purge）** | Pi 原生 JSONL RPC 与受管包；Pi Purge 上游 `extensions/pi-purge.ts` 原样加载；PiBot `host-core/runtime.js`（Pi 会话运行方式） | Pi `pi-mcp`、`pi-durable`（仅 Pi 内部评估） | `embedded_pi.rs`、`pi.rs`、`crates/loom-pi-launcher`、`pi/host.rs` | Bot 默认绑定、每 Run 激活回执；删掉模拟上游的桥接层 |
| **其余三个运行端** | DSH 官方 Host / Cordis / ACP；Codex app-server；**cospan** `src/drivers/{codex,dsh}.mjs`、`job-worker.mjs`、`job-store.mjs`、`observation.mjs`、`envelope.mjs`（改动差异）、`contract-check.mjs`（零 token 校验 CLI 契约）、`mcp/tools.mjs` | ACP Rust SDK | `dsh.rs`、`codex.rs`、`claude.rs`、`agent_runtime_adapter.rs` | 只做 Adapter：Rust 侧把 Run 交给设备上的 cospan worker 并把 job 状态/差异写回 Core；Claude Code 与另两端同规则：按平台准入发现、可派活，仅显式关闭时标禁用 |
| **设备 / 电脑** | PiBot `host-core/device-link.js`、`relay-*.js`、`shower-*.js`（虚拟屏）、`cua-*.js`；Mikka `packages/daemon/src/device-gateway.ts`、`outbox.ts`、`lib/computer/store.ts`（接管/交还租约） | DeskFleet 终端/桌面通道、MindFS 文件/Relay、UFO³ 设备画像、AgentDock 手感 | `crates/loom-node`（配对、主动连接、代次、心跳、Workspace/Computer RPC）、`loom-web/src/computer/node_provider.rs` | **loom-node 保留不重做**；按 PiBot/Mikka 补缺的能力（虚拟屏、接管租约），不移植 WebRTC 整套 |
| **模型** | 现有 Octopus 等服务 | — | `runtime_custom_api.rs` | 不另建模型代理 |
| **企业（以后）** | AgenTeam、MOVO | — | — | 个人版不做 |

**不照搬的已知坑**：Mikka `lib/computer/permission.ts` 的缺省 ask→allow；agent-purge 的 DSH 自动放行审批；Mikka 私有 `@ui-slot` overlay（公开仓库没有）；PiBot 把整个 Harness 状态塞进第二个权威库。

## 4. 不能混的词

```
账号 / 工作区
  ├── Bot            永久身份、记忆、配置
  ├── BotTeam        成员名册 + 协作策略
  ├── 群聊            你说话的地方，不是任务真源
  ├── Goal           一个长期请求
  │    └── Step      拆出来的步骤，有依赖（DAG）
  │         └── Assignment      这步归谁，带租约防抢
  │              └── RunAttempt       一次推理/执行
  │                   └── DeviceInvocation  一次电脑操作（可以没有模型）
  ├── AttentionItem  需要你拍板的事
  └── Artifact       真文件 + 来源 + 你的审查结论
```

- Bot ≠ 进程；聊天里说“去做 X”要落成 Step/Assignment 才算数；Lead 只是本群协调者，不是管理员。
- 模型说完成 ≠ 完成；Run 跑完 ≠ 用户接受。
- 权限三档：**Never**（直接拒绝）/ **Ask**（说清哪个 Bot 在哪台电脑做什么）/ **Full**（指定设备+目录+时限内少问）。四层独立执行：用户策略 → 资源授权 → 运行端沙箱 → 操作系统拦截。

## 5. 四个运行端

| 运行端 | 定位 | 封包 | 备注 |
|---|---|---|---|
| Pi | 第一优先，内置；主助手默认大脑 | 固定 Node + Pi + launcher + 校验清单 | Pi Purge 原生扩展，默认 Off，普通任务 Append |
| DSH | 第二优先，可插拔 | 官方 Host + Profile，跟随用户实际安装版本 | Hook 用原生，不用私有执行器 |
| Codex | 原生适配 | 不封包，探测已装实例 | 能力矩阵逐项实测 |
| Claude Code | 产品默认**启用**（与另三个外接运行端同规则） | 不封包 | 默认按平台准入与资格证据参与（`crates/loom-core/src/runtime_platform_admission.rs`）；只有显式关闭才标 `runtime_disabled_by_policy`：`LOOM_CLAUDE_RUNTIME_DISABLED=1` 或 `LOOM_CLAUDE_RUNTIME_ENABLED=0`（关闭优先），验收 Runner 亦可用 `r.claudeRuntimeEnabled: false` 关闭；用户本机 Win11 严禁调用本机 Claude CLI |

## 6. 阶段路线

沿用原 P0–P14 编号，按“Mikka + PiBot 主体”重新标注先后。状态一律看 [LOOM-IMPLEMENTATION.md](../../LOOM-IMPLEMENTATION.md)。

| 阶段 | 内容 | 主体来源 |
|---|---|---|
| P0 参考锁 | 固定 SHA/许可/路径 | 参考锁 |
| P1 合同冻结 | Bot/Goal/Step/Assignment/Run/Device/Grant/Attention/Evidence/Capability 词典与 Schema | Mikka glossary + 现有 Schema |
| P2 领域对象 | 新对象加迁移，旧数据可读可回滚 | — |
| P3 RuntimePort | 四 Adapter；主助手 Pi + Purge 真激活 | Pi / DSH 官方 |
| P4 运行端对比 | 同任务同权限同模型实测 | — |
| P5–P7 设备协议与三平台 | 配对、心跳、Grant、回执；Windows → macOS/Linux | loom-node + PiBot Host / Mikka daemon |
| P8 Coordinator | 事件落库→唤醒→派工→认领→恢复 | Mikka coordinator/factory + ACCP 规则 |
| P9 能力注册 | 四能力 + 记忆，每 Bot 四态回执 | PiBot plugins/capabilities |
| P10 多设备 Goal | 一个 Goal 混合云端/纯设备/本地 Runner | — |
| P11 电脑控制 | 看屏、人类接管、AI 控制、迟到输入作废 | PiBot Shower + Mikka computer |
| P12 UI 保持 | 只接数据，不重画 | loom-native |
| P13 云端单用户 | Linux Core、Web 登录、跨端同一 Bot | PiBot Center 部署方式 |
| P14 多用户 | 单实例云多用户已落地：Owner、Member、tenant-core、设备共享 ACL 与实例管理台；企业级多组织治理未做 | AgenTeam / MOVO |

## 7. 每个参考项目借什么

原则：能直接导入、原样运行或整段照抄的就直接用（MIT，保留出处）；“借鉴”只用于和 LOOM 唯一 Core 冲突、无法整块搬的部分。

| 参考 | 定位 | 直接用 | 借鉴（不整块搬） | 不要 |
|---|---|---|---|---|
| **Mikka** | 主体·协作与富体验 | 群聊路由、wake-after-commit 唤醒与恢复、Factory 派工/claim/reconcile/watchdog、Attention、成果审查与独立检查、电脑接管租约、聊天图表/Mermaid/KaTeX 富渲染、词表检查、流式精准脱敏与结构化人话报错 | Bot/Agent/Run 术语与数据模型 | Postgres 第二套库；accept 时自动合并 PR；computer 缺省 ask→allow |
| **PiBot** | 主体·落地 | 插件/能力管理（内容指纹与授权指纹）、turn-sync 预备/确认/回滚、Bot 看板协议、Bot 学习与 Hindsight 记忆插件、Shower 虚拟屏、Host 设备运行方式 | Center 的部署方式（云端 P13 照它）；跨设备 Room | 第二个权威 Harness 库；另起一个 Center 服务 |
| **Pi** | 主助手内核 + 运行端 | 受管包、原生 JSONL RPC、Agent Skills、原生 MCP、Extension/Hooks，原样运行 | pi-mcp、pi-durable 只在 Pi 内部评估 | 自己写模拟 Pi 的桥接层 |
| **Pi Purge** | 主助手人格 | `extensions/pi-purge.ts` 原样加载，Off/Append/Replace/Fallback/Strict | — | 改写成 LOOM 版“仿 Purge” |
| **agent-purge** | 跨运行端人格 | Persona Markdown 解析、按运行端适配与恢复模块 | — | 它的 DSH 自动放行审批 Hook |
| **DSH** | 运行端 + Office 技能 | 官方 Host、Cordis、ACP、Profile/Bundle、原生 Hook、沙箱与审批、`skill-office`（`.xlsx`/`.pptx`/`.docx` 真生成） | — | 本地自写 hook executor（回归原生） |
| **RokBot** | 互动画布与公开分享 | `scripts/loom-canvas/` 离线编译单页互动 HTML 画布与 `canvas-sdk`、接 `/s/<token>/frame` 公开分享（撤销即 404） | — | 另起独立前端站点 |
| **ACCP** | 规则 | claim/lease/fencing 不变量和测试用例，照抄为 Core 的约束与测试 | Task DAG、context snapshot、交接/候选结果 | 再跑一个 ACCP 服务或第二调度器 |
| **DeskFleet** | 设备零件 | 终端 PTY、文件、桌面通道里能直接接进 loom-node 的组件 | daemon/ACP Agent 分层、人类接管手感 | 整套 WebRTC 替换 loom-node |
| **MindFS** | 设备零件 | 文件/终端/Relay 组件可直接接 | 设备工具与 Agent Runtime 区分 | 替换设备层 |
| **UFO³ Galaxy** | 规划零件 | 设备画像（Registry/Manager）模块 | Constellation DAG 拆解与调度解耦 | 第二套调度 |
| **cospan** | 运行端派活 | job 协议（send/wait/observe/continue/result/cancel）、codex/dsh 驱动、独立 worker、进程树追踪、git 差异证据、零 token CLI 契约检查、stdio MCP 工具形态，原样用 | DSH 侧边栏看板的展示方式 | claude、agy 驱动；把 `~/.cospan` 当事实源；它的 SSH 跨机路线（LOOM 用 Node 连接） |
| **AgentDock** | 电脑操作 | — | 本机电脑操作的工具形态与手感 | — |
| **ROVAI** | 迁移素材 | 原有核心与页面、Team/Thread/Mission/Artifact 数据迁移 | 实用交互 | 改动已定的 loom-native UI |
| **AgenTeam · MOVO** | 企业版 | 组织/岗位/配额/审计、MOVO 的 DSH 受管组合（企业版时直接用） | — | 个人版先做企业控制面 |

## 8. 待用户拍板

1. ~~Claude Code 在 Win11~~：2026-11-18 曾定“禁用”，现行准入代码已改为**默认启用**、按平台准入参与，只有显式关闭才禁用（见 §5 与 `runtime_platform_admission.rs`）；本机 Win11 仍不跑本机 Claude CLI。
2. **记忆隔离已定（2026-12-03）**：每个助手的长期记忆、个人资料、偏好及经验完全独立，主助手 Pi 也无例外；同项目、同群聊均不共享，派工不附带派工助手的记忆。此规则取代 2026-11-19 的“个人资料全局共享／账号级画像共享”。群内当前消息仍供群成员读取，不等于共享长期记忆。旧 Hearth 及 Relationship Mutual 保留原数据，统一显示为“未分配”，任何助手不可读；用户可删除，或明确选择、确认后通过用户 RPC `memory.assign` 原位交给一个助手，转为 Companion。分配保留 memory ID、revision、来源及 active/retired 状态，仅更新归属与版本；forgotten 不可分配，已归属记忆不提供转交。Companion 仅归 companionAgentId；Directed Relationship 仅归 directedActorAgentId，不因对方入群共享。旧 Hearth 审核候选保留但停止接受，不能再发布公共记忆或自动分给 Pi。
3. 设备侧补缺顺序：先虚拟屏（PiBot Shower）还是先接管租约（Mikka computer）。
4. ~~云端是否提前~~：终态就是云端（2026-11-18）；DE-BERO 部署即云端第一版，单实例云多用户已落地；未来扩展仅指企业级多组织治理。
