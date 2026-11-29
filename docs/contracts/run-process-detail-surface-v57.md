---
document_type: protocol-contract
contract: run-process-detail-surface-v57
authority: conversation-run-presence-surface
status: accepted
version: 57
source_version: v1.72
last_updated: 2026-11-29
---

# Run Process Detail Surface v57

继承 [v56](run-process-detail-surface-v56.md) 的启动文案、停止反馈、执行台位置、Evidence 生命周期、
变更游标、主线块与 Tool 组分页以及有界瞬时根思考标题。本版按用户 2026-11-29 的决定新增**聊天专用
masked 思考块**：思考正文只在完整块封口时一次遮蔽，遮蔽后才可存，且只在聊天气泡的默认折叠
“思考过程”块显示。不新增表、迁移、公共字段、公共事件名或预算分类，不修改 `packages/contracts/src/index.ts`，
不放宽任何权限、配对或版本门禁。

## 依据与覆盖关系

决定来源是用户原话，不是实现推断：

- 2026-11-29 17:07：用户要求照 PiBot 展示思考过程（PiBot 聊天记录把 `thinking` 块渲染成默认收起的
  “思考过程”折叠块）。
- 2026-11-29 17:14（Hark）：用户拍板覆盖 v41／v44 的“思考正文在持久化之前无条件丢弃”，条件是
  正文先用现有 secret-mask 遮蔽再存、只在聊天气泡默认折叠块显示、不进日志、不进推送、不进导出，
  并且不新增数据库迁移或字段、只在有完整块时一次遮蔽后发布、不必为实时暴露原始 delta 放宽全局
  执行窗口 allowlist。

据此本版只覆盖“丢弃时机”和“可见面”，不覆盖任何其他隐私边界：

- [v41](run-process-detail-surface-v41.md) 的“`agent.thought.*`、`agent.reasoning.summary.*` 和原生
  reasoning item 在持久化、临时文件、日志与 Renderer 缓存之前丢弃”见该文件勘误块；
- [v44](run-process-detail-surface-v44.md) 的“完整 private thought/reasoning 仍在持久化、日志、临时文件与
  Renderer 缓存之前丢弃。标题只属于有界瞬时状态，不进入 Evidence、SQLite、搜索、历史正文或模型上下文”
  见该文件勘误块；
- 同一规则在 [v50](run-process-detail-surface-v50.md)、[v51](run-process-detail-surface-v51.md)、
  [v52](run-process-detail-surface-v52.md) 的“思考内容不在本次范围／不展示思考正文”复述同样只被本版
  的聊天折叠块例外覆盖，各自勘误块为准；历史合同的其余正文保持冻结原样。

**原始未遮蔽正文仍然丢弃**：本版放行的对象只是“完整块一次遮蔽之后的有界文本”，未遮蔽原文、逐 delta
原文、遮蔽失败或无法确证的块一律按旧规则丢弃。旧库历史遗留的同名未遮蔽块行自本版起在聊天读取中
**fail-closed**（见下文“来源标记”），不再按旧数据兼容进入聊天正文，也不回填。

## 遮蔽：完整块上一次完成

- 遮蔽只发生在**完整块封口**（`agent.thought.completed` / 摘要块结束或 Run 终局 flush）之后，对该块的
  完整字符串执行一次；不逐 delta 遮蔽，也不对半开的块提前发布。跨 delta 拼出的密钥由“整块一次精确替换”
  消除，分片遮蔽不构成合规实现。
- 遮蔽器复用现有 `CredentialRedactor` 与已保存 secret 来源，不新增 secret 存储、配置文件或第二套脱敏实现。
- **fail-closed（仅限“拿不到遮蔽器”）**：遮蔽器未初始化、构建或注入失败（`None`）时整块按旧规则丢弃；
  **已初始化但已保存 secret 集合为空（`Some(空集合)`，如 OAuth／订阅登录、未配置自定义 secret 的运行端）
  是合法遮蔽器**，照常一次整块遮蔽（空集为恒等替换）后存储，不因空集合丢弃。实现方必须按真实运行端披露
  哪些端拿得到遮蔽器、哪些端因此 fail-closed 无显示；不允许“跳过遮蔽直接放行”、不允许只打码部分命中、
  不允许写入再擦除。
- **次序（硬性）**：先完整聚合整块 → 一次整块遮蔽 → 再截展示预算（16 KiB inline，按字符边界，
  `is_truncated` 如实）；遮蔽之前绝不截断存储。原文超过实现方声明的内存安全上限（64 KiB）时整块
  fail-closed 丢弃并标记 suppressed，该 item 在边界事件（completed／下一条 public 事件／终局）之前
  不重开；跨 delta 与跨 16 KiB 截断边界拼出的密钥由“先遮蔽后截断”消除，两者都必须有对应测试。
- 遮蔽与截断都在写入前完成；Core 侧聚合中的原文只允许存在于进程内存，不得写入日志、trace、临时文件或
  诊断 dump。

## 存储：复用既有行，零迁移

- 复用既有 `agent_run_execution_evidence`：`kind` 使用已存在的 `'reasoning_summary'`，`payload`／`sequence`
  以及其他既有列沿用现有形状，不新增列、不新增迁移、不新增公共 RPC 字段，不修改
  `packages/contracts/src/index.ts`。
- 事件名只复用仓内已预留、此前无生产者的 `agent.thought.block` 与 `agent.reasoning.summary.block`；
  不新造事件名，不扩大 durable evidence 白名单，`agent.thought.delta`、`agent.reasoning.summary.delta`、
  `agent.thought.started/completed` 等传输帧**仍然从不落库**。
- 每个块只写一行，形状为 block（事件名 + payload 内的 item id 与遮蔽后文本）；partial 块、失败块、被丢弃的块
  不留行、不写占位行。旧库中不存在块形状行时，读取侧按“没有思考块”处理，不需要回填。
- **来源标记（读入门，硬性）**：本版写路径给块行的既有列 `source_event_key` 使用专用前缀
  `chat-masked-thought:v1:`（现有字段的新取值，不是新字段或迁移）；`threads.open` 聊天读取必须同时校验
  该前缀、`kind='reasoning_summary'` 与 `phase='completed'` 三重准入。旧库历史遗留的同名未遮蔽 `.block` 行
  （v41 时代“旧数据兼容读取”可能存下的正文）一律 **fail-closed 不展示、不回填**；不得靠 Renderer 猜遮蔽，
  也不得为旧行做迁移改写。

## 可见面：只有聊天折叠块

- **唯一放行面**：`threads.open` 聊天投影的 `executionEvidence`。loom-native 会话视图只从这里读取遮蔽后的块，
  渲染为默认折叠的“思考过程”元素：原生 `details`／`summary`，**不带 `open` 属性**，正文是纯 `pre` 文本，
  不按 Markdown 解析，不提供“展开即实时流出”的行为。
- **排除面**（保持既有排除，任何一处都不得出现遮蔽后文本）：
  - 通用执行窗口 `agentRunExecution.page/changes`：`kind <> 'reasoning_summary'` 的既有 SQL 排除保持原样，
    不放宽 allowlist；
  - `agentRunEvidence.list`：不承担本版读取职责，继续排除 `reasoning_summary` 块行；
  - `camps.snapshot`：不投影思考块；
  - trace 导出与诊断导出：不包含思考块行；
  - 通知、推送、渠道消息、公开历史正文、搜索与模型上下文：零接触（这些面继续走既有
    `public_execution_evidence_for_agent_run` 等排除，不因本版改动）。
- **实时帧只含元数据**：思考块行的任何 emit（即时、后台维护、关闭／终局 flush）只携带
  `agentRunId`／`executionEpoch`／`evidenceId` 等元数据，**不带 `payload`／`canonical` 正文**，不得误标成
  `agent.text.block`；终局 outcome（如 finalized 结果集）不得携带思考 record。**每条封口路径**（completed
  边界、下一条 public 事件封口、Run 终局 flush、后台维护 flush）都必须发出这种元数据 invalidation，让聊天
  在块落盘后能重读；完整遮蔽正文仅经 `threads.open` 的 `executionEvidence` 读取，不得以正文推送补救。
  Renderer 的实时状态缓冲继续把这两个事件方法名留在私有思考丢弃集内，原始 delta 永不进入 Renderer 状态。
- **有界**：单个块沿用 evidence payload inline 16 KiB 与预览 4000 字符上限；超限按既有规则如实截断，
  折叠块显示截断后的有界正文并保留既有截断提示，不伪造完整内容、不为此提高上限。
- 无遮蔽后正文、空块或越界 item 不渲染空壳；渲染失败不阻塞会话其他内容。
- **展示位置**：思考块并入该 run 自己的助手回复消息气泡内（既有运行↔回复关联）；运行中尚无回复时用
  同款助手气泡壳呈现临时折叠块；不得渲染成孤立的系统／状态行，最终消息与 run-event 不得重复两份。
- **稳定身份**：同 run 多条消息的 contentIndex 重置不得并块——Pi 以 native message id／ordinal 鉴别、
  Claude 必须有 native message id、ACP 由 Core 单调合成 item 身份；Core 侧须有对应唯一性测试。
- **来源优先级诚实性**：Renderer 只从 `threads.open` 读单一已存储（raw）来源，无 live 正文来源；PiBot 的
  raw>live 固定来源优先级在此边界结构性成立，同 key 更高 sequence 只是重复行的防御性去重，不得冒称实现
  了来源优先级。

## 不变量

- `agent_run.runtime_phase_changed` 的 `thinkingTitle` 与 `runtimeThinkingTitle` 机制不变：仍然只有 Codex
  `summaryTextDelta` 的显式 Markdown 标题和 Copilot 根 `assistant.intent` 可提供，仍然非空、单行、至多
  80 个 Unicode 字符、拒绝控制字符与行分隔符，仍然是瞬时状态而非 Evidence。v57 的折叠块不与标题合并，
  也不把标题当块内容。
- 不改变权限判定、设备配对、版本门禁、Core 授权顺序、Scheduler、Runtime、恢复 ACK、取消事务或 cleanup。
- 不放宽 `public_execution_evidence_for_agent_run` 的公开面，不把思考块纳入 Canonical Activity、
  模型上下文、公开消息或交付水位。
- 思考块不参与 Evidence `revision + changeSequence` 之外的任何新协议；不引入新的读取游标或推送通道。
- 终局／后台 flush 不得绕过 epoch／cancel fence：epoch 不匹配、Run 已消失或已请求取消的待封口块只清内存，
  不落块、不发 invalidation（与普通事件的 admitted 闸门同口径）。
- seal 写库失败沿用 narration 的既有重试语义（失败时块留在内存、下次边界重试）；不得盲目重放造成双份行。

## 验证

Core owner 覆盖：完整块一次遮蔽（密钥拆到相邻 delta、密钥跨 16 KiB 展示预算边界两例）、遮蔽器 `None`
整块丢弃与 `Some(空集合)` 照常存储、超 64 KiB 内存上限整块 suppressed 且边界前不重开、partial 块不落库、
三条封口路径各发元数据-only invalidation（无 payload／canonical）、终局 outcome 不含思考 record、epoch 不
匹配／Run 消失／已取消的 flush 只清内存、seal 失败重试不双份、同 run 多消息同 contentIndex 不并块、旧库
未遮蔽同名行不进聊天且通用面无正文，以及 `agent.thought.delta` 等 delta 事件 durable 行为零变化。读取
owner 覆盖：`threads.open` 只放行带 `chat-masked-thought:v1:` 前缀且 `kind='reasoning_summary'`、
`phase='completed'` 的遮蔽块；执行窗口与 `agentRunEvidence.list`／`camps.snapshot`／trace／诊断导出仍然排除。
Renderer owner 覆盖默认折叠（无 `open`）、纯文本渲染、思考块位于助手回复气泡内、空块不渲染、重复快照不
重复与 live 丢弃集不变。真实 LLM Run 与确定性测试分别报告；未观察到真实块事件的 Runtime 不宣称已获思考
内容；全部结论在未编译前均为静态审查，不据此宣称 runtime／E3 通过。
