# LOOM 界面术语与文案权威表（线 U · U1 落地稿）

**状态：未获用户批准，不代表验收通过。** 本表由 U1 按上游 Mikka 文案规范照抄/适配整理；旧稿里「用户已批准术语与实施」「已批准实施版」一类说法已删除，没有任何用户批准记录支持它们。本轮实跑项与仍待跑项分开列在文末检查记录里；旧段是 w3-u 线的历史记录，本轮未重跑。

**术语权威是本文件。** 上游来源、SHA-256 与完整 MIT 许可见 [mikka-LICENSE.md](mikka-LICENSE.md)。机器可读的禁用词表仍只在 §禁用词清单 的 JSON 块里，`scripts/acceptance/wave3/ui-term-scan.mjs` 从那里读取；U1 不改该脚本，也不复制第二份词表。

范围：`apps/web/src`、`apps/desktop/src/renderer/src/loom-native`、`apps/desktop/src/renderer/src/locales`；报错入口另查 `apps/desktop/src/renderer/src/error-message.ts`。下表保留旧词作为对照基线，位置已按本次读到的当前代码更新：第一阶段指向新文案，第二阶段仍指向待改旧文案；旧全局译文不是已迁移证据。UI 正在返工，最终由总指挥重跑并补记。

## 0. 术语权威（照抄/适配自 Mikka；来源见 [mikka-LICENSE.md](mikka-LICENSE.md)）

上游 = 只读快照 `_artifacts/reference-repos/mikka-current`（HEAD `a7d2d4c8`）的
`docs/design/glossary.md:13-17`、`:92-110`、`:116-131`、`:255` 与 `docs/design/copy.md:9-91`。
「LOOM 现状」列是本轮 `grep` + JSON 基础检查读到的真实文案与真实计数，**不是迁移完成的证据**。

| 词 | 中文 | English | 是什么 | LOOM 现状（未迁移即待办） | 上游依据 |
| --- | --- | --- | --- | --- | --- |
| **Bot** | Bot | Bot | 跟人聊天、按任务派出线程的实体；一个群聊里可以有多个 | 界面仍叫「助手 / Assistant」（`PRODUCT.md:11`；`en.json` 198 个含「助手」的键）。`en.json` 另有「渠道 Bot」= 对外发布身份（如 `en.json:1336`），语义不同，两者不得混用 | `glossary.md:13` |
| **群聊** | 群聊 | Group chat | 一个群里多个 Bot 对话 | 已用：`loom-native/RoomDialog.tsx:407`「群聊成员」、`:226`「开始一段新协作」 | `glossary.md:15` |
| **Agent** | Agent | Agent | 真正跑线程的编码 Agent（Claude Code、Codex…）；Bot 不跑线程，只派出 | 混用：「智能体」与「Agent」并存（`shared/execution-presentation/index.ts:363-380`）；另有「运行端 / AI engine」55 个键指同一执行方 | `glossary.md:123` |
| **线程** | 线程 | Thread | 人打开、命名、回复的那一条；由若干「运行」组成 | 仍叫「对话」（99 键）与「会话」（136 键），英文混用 chat/thread/conversation。目录英文沿用 Conversations（与上游一致） | `glossary.md:14`；`copy.md:34`（C-09） |
| **运行** | 运行 | Run | 一次执行；线程 = 根运行 + 续跑/重试 | 协议 `status` 6 值不改（见 §1）；显示词混用「执行中/运行中」 | `glossary.md:17`；`:92-110` |
| **任务** | 任务 | Task | 有编号、标题、负责人和状态的工作项 | 已用「任务」；任务状态词与运行结果词不得互借（上游 `glossary.md:66-90`） | `glossary.md:16` |
| **成果** | 成果 | Artifact | 线程产出、供人查看或接受的东西（验收、PR、文档、网页） | **LOOM 指定覆盖**：上游 `glossary.md:122` 要求 Artifact 不译并明确排除「成果」；本仓产品词是「成果」（`PRODUCT.md:27`），故中文用「成果」、英文仍用 Artifact。本轮将 55 个含「成果」的键里 43 个的英文值逐条改为 Artifact，12 个本来就写 artifact/artifacts；另有 8 个「产物」键本来就用 Artifact。`交付/交付物` 是另一个词，本轮不动 | `glossary.md:122`（覆盖已注明） |
| **电脑** | 电脑 | Computer | Bot 的云端桌面；**不是**浏览器 | 已用「电脑」（100 键）；旧说法 Host/主机 见历史段 | `glossary.md:127` |
| **设备** | 设备 | Device | 人自己的电脑/服务器，跑自己的 Agent；**不是**电脑（云端桌面） | 已用「设备」（87 键）；旧说法 执行节点/Node 见历史段 | `glossary.md:255` |

**不要用的词**（`glossary.md:132-150` 适配）：「对话」「会话」都不指线程（会话只留登录会话）；
「执行器 / harness」不指 Agent（R-43，门禁会拦）；「E2B」不指机器；「Bot 的线程 / 所属 Bot」错，
写「<Bot> 派出的线程」；「尝试 / attempt」不出现在 UI；「运行中 / 排队中」不是任务状态。

## 1. 运行结果 8 态（协议枚举不改）

上游 `glossary.md:92-110` 的 8 态表。LOOM 的协议枚举仍是 `queued | running | waiting | succeeded |
failed | cancelled`（Core 合同，U1 不改），本节只定义**显示词**与它的映射。现用标签位置：
`apps/desktop/src/shared/execution-presentation/index.ts:262-310`（`agentRunPresentation`）、
`:362-380`（`agentRunWaitDetail`），测试 `run-wait.test.ts:8-15`。

| 结果 | 中文 | English | LOOM 协议判据（不改枚举） | 现用标签 | 状态 |
| --- | --- | --- | --- | --- | --- |
| running | 运行中 | Running | `status='running'`（开始时先显示启动中；恢复中另标） | 执行中 / 启动中… / 正在恢复 | 词表已定，标签待跨队改 |
| queued | 排队中 | Queued | `status='queued'` | 启动中… / 执行中 | 同上 |
| waiting | 等你回复 | Needs your reply | `status='waiting'` 且不命中下方 blocked 的判据 → 默认「等你回复」；原因已知时用更具体的词（`approval` → 等待审批，`user_input` → 等待用户）；未列出的 `waitReason` 落到这个默认值，不得空白 | 等待审批 / 等待用户 / 等待处理 | 同上 |
| done | 完成 | Done | `status='succeeded'` | 已完成 | 同上 |
| failed | 失败 | Failed | `status='failed'` 的**终态优先**：先判 failed，任何 `terminalReasonCode`（含 `runtime_interrupted`）都归这里，只是原因词不同；不让 `runtime_interrupted` 把终态改写成别的结果 | 失败 + 原因（现状：`runtime_interrupted` 先命中，显示「执行已中断」，属跨队标签待改） | 同上 |
| blocked | 受阻 | Blocked | **仅限** `status='waiting'` 且 `waitReason ∈ recovery_blocked / network_recovery_blocked / unknown_action_outcome`；不接收 `failed` 终态 | 需要处理 / 结果待确认 | 同上 |
| idle | 暂不处理 | On hold | LOOM 协议没有「空转」态，不推断；`context_compaction`、`skill_projection_drain` 不是 idle，仍属运行中 | 无（不造键） | 无对应协议状态 |
| ended | 已结束 | Ended | `status='cancelled'`（`planned_shutdown_cancelled` 显示「已停止」） | 已取消 / 已停止 | 同上 |

两条硬规则照抄上游：

- 运行结果不是任务状态，任务状态也不是运行结果（`glossary.md:88`）。任务状态词不在本单元范围。
- 请求抛错 ≠ 成功 ≠ 失败：`delivery_unknown` / `unknown_action_outcome` / `recovery_blocked` 一律说
  「未确认 / 待确认」，不写「失败」或「已成功」（`copy.md:53-64`）。LOOM 已有同款写法：
  `en.json`「撤回结果尚未确认，请恢复连接后重试。」、「消息发送结果未确认。请先查看会话…」。

## 2. 文案规则（C-01…C-09，逐条适配）

| 规则 | 要求（LOOM 适配后） | 上游 | 机器可查 |
| --- | --- | --- | --- |
| C-01 | 状态行不是句子：写当前状态或结果，不写过程、不解释原因 | `copy.md:9` | 人工 |
| C-02 | 不口语化：不写「没能」「没发出去」「打不开了」，句末不写「吧/呢/哦/啊」 | `copy.md:11` | `scripts/check-copy.mjs` |
| C-03 | 不道歉、不卖萌、不幽默：不写「抱歉」「请稍等」「请稍候」「Oops」 | `copy.md:13` | `scripts/check-copy.mjs` |
| C-04 | 「请」按场景：旁边有重试或对应按钮 → 不写「请重试」，只留状态+影响；要用户去界面外做 → 保留并写完整；没有按钮也没有下一步 → 保留「请稍后重试」；按钮/标签/占位/标题 → 不写「请」 | `copy.md:15-28` | 部分（显式名单，见 §4） |
| C-05 | 不指责用户：写「标题不能为空」，不写「你忘了填」 | `copy.md:29` | 人工 |
| C-06 | 用界面上同一个词：触发是「分享」，反馈就用「分享」；LOOM 里等于复用同一个中文键 | `copy.md:30` | 人工 |
| C-07 | 现在时写仍然成立的状态，过去时写已经发生的事件 | `copy.md:31` | 人工 |
| C-08 | 具体：能写数字、对象就写；「出错」「异常」只作确实无法归因时的兜底 | `copy.md:32` | 人工 |
| C-09 | 线程不写「对话」：线程、Bot 的聊天、目录、新建入口一律「线程」；「群聊」仍是群聊；只有「对话框」保留两个字；「会话」只指登录会话 | `copy.md:34` | 人工 + 词表（§0）；暂不塞进 `forbiddenTerms`，否则会和他线未迁移页面冲突 |

错误状态照抄 `copy.md:38-51`：**发生了什么 + 影响 + 下一步**，「影响」不能省；下一步由谁承担看 C-04。

| 场景 | 现文案 | 判定 |
| --- | --- | --- |
| 读取失败，旁边没有按钮 | `loom-native/ControlPanel.tsx:101`「自动协作状态读取失败，请重试。」 | C-04 第 3 类，合法 |
| 失败，同块里就有重试按钮 | `loom-native/ConversationView.tsx:513`「请求失败，请稍后重试。」+ 按钮「重试此回复」 | C-04 第 1 类，违反；该文件属禁区，进 §3 |

空状态与按钮照抄 `copy.md:66-79`：一句话说这里会有什么 + 一个动作；按钮写具体动作
（「停止分享」「重新复制」「打开设置」），不写「确定/是/好」；破坏性动作在右并与取消成对。

## 3. 跨队待改（本单元不改，逐条证据）

U1 只拥有术语/文案文档、`scripts/check-copy.mjs`、`locales/en.json` 与译文运行时。下面每条都要
对应文件的所有者改，**不得**当成 U1 已修：

| 问题 | 位置 | 建议 |
| --- | --- | --- |
| C-04 第 1 类（有重试按钮还写「请稍后重试」） | `loom-native/ConversationView.tsx:513`（禁区文件） | 改「请求失败，输入已保留。」，动作交给「重试此回复」按钮；另外这句原文**不是** `en.json` 的键（全仓 `grep` 未见），英文界面会直接显示中文，补键或改文案时一并处理 |
| C-04 第 1 类（旁边是「刷新」按钮） | `loom-native/my-shares.tsx:54-56` | 改「分享列表读取失败。」，动作交给「刷新」 |
| C-03「请稍候」当状态 | `loom-native/ComputerPanel.tsx:223`、`loom-native/startup-shell.tsx:336` | 改「正在连接屏幕…」「正在准备…」这类状态行 |
| C-03「请稍候」在错误正文 | `apps/web/src/WebConnectionRecovery.tsx:54`、`apps/web/src/main.tsx:385,395` | 改「正在恢复未完成的操作，完成后会自动继续。」 |
| C-02 口语（已是孤儿键，全仓无调用） | `en.json:2018`「还没能完成首次配置」、`en.json:5676`「没能确认这台电脑的状态；请重新检查连接。」 | 按 `docs/ui/README.md:19` 不删既有键，去留由主线决定 |
| R-44 标题写问候 | `loom-native/FirstRunOnboarding.tsx:228` `<h1>欢迎来到 LOOM</h1>` | 标题写这里是什么（「首次配置」「LOOM」），不写欢迎 |
| 术语迁移 | 「对话」99 键、「助手」198 键、「运行端」55 键、「会话」136 键（`en.json` 本轮计数） | 涉及禁区 `ConversationView.tsx`、`LoomApp.tsx` 等；按 §0 分批迁移，中文键改了必须同时补英文 |
| 8 态标签落地 | `shared/execution-presentation/index.ts:262-310` + `run-wait.test.ts:8-15` | 共享给 mobile/feishu，U1 不扩范围；改标签要同步测试 |
| 文案绕过翻译路径 | `FirstRunOnboarding.tsx:25` `label:'欢迎'`、`ConversationView.tsx:491` `title/aria-label="复制消息"`、`LoomApp.tsx:460` `title="保留能力修改？"`、`PanelResizeHandle.tsx:68`、`PendingInbox.tsx:59`、`RoomDialog.tsx:226,407`、`SettingsPage.tsx:445` | 接 `t()`/`uiAttribute`/`UiText`，再补英文键 |

## 4. 门禁 `scripts/check-copy.mjs`（Mikka `scripts/check-copy.mjs` 的 LOOM 移植）

`node scripts/check-copy.mjs`。只拦脚本能确定的违规，不猜「请」该不该写（同上游 `copy.md:129-148`）。

查：`locales/en.json` 解析失败、顶层重复键、键首尾空格、空键/空值、值含汉字、`{0}` 占位符与中文键
不一致（即「断键/缺译」的脚本可查部分）；C-02 口语、C-03 道歉（中文键与英文值）、R-40 感叹号、
R-43 `harness`/「执行器」；显式名单 `retryTexts`（旁边有重试或对应按钮的文案不得写「请重试」/
`try again`，名单里的键必须存在）、`labelTexts`（按钮/标签/占位/标题不得含祈使「请」）、
`headlineTexts`（标题不写问候）；并校验本文件 §禁用词清单 的 JSON 块仍可解析、仍含 `runtime` 与
`导出数据库快照`（防止改文档时弄坏禁区扫描器的唯一输入）。

不查：完整句里「请」该留不该留（看组件里有没有按钮，人工按 C-04）、英文缩写、状态行有没有给出
下一步、术语迁移（那是 §0 与 `ui-term-scan.mjs` 的 `forbiddenTerms` 的事，本脚本不复制第二份词表）、
源码提取（`ui-term-scan.mjs` 用 TypeScript AST 负责，本脚本不建第二套解析器）。

退出码：0 无问题；1 有违例（跨队文件里的照样列出，不做文件级豁免）；2 解析/配置错误。唯一的语义
豁免是 R-43 的产品名 `DeepSeek Harness`（逐项白名单 + 原因），它是产品名，不是「执行器」的别名。

## 用词与出现位置

为便于阅读，表中 `N/` = `apps/desktop/src/renderer/src/loom-native/`，`W/` = `apps/web/src/`，`L/` = `apps/desktop/src/renderer/src/locales/`。

| 旧词基线 | 目标中文 | 目标英文 | 当前代码位置（文件:行） | 阶段与说明 |
| --- | --- | --- | --- | --- |
| 业务原文检查 / 检查业务原文 | 查看成员内容 | View member content | `W/AdminConsole.tsx:323,335,337`；`L/en.json:6318` | 第二阶段；B 线文件只记录，不修改 |
| 业务表原文 | 内容明细 | Content details | `W/AdminConsole.tsx:360` | 第二阶段 |
| 导出业务原文 | 导出成员数据 | Export member data | `W/AdminConsole.tsx:390` | 第二阶段；保留附件是否另行下载的说明 |
| 导出数据库快照 | 导出数据备份；旁注：附件不包含在内 | Export data backup; note: Attachments are not included. | `W/AdminConsole.tsx:396`；`L/en.json:6342` | 第二阶段；映射已确认，必须在按钮旁说明附件不包含在内，不承诺“完整备份” |
| 选择执行引擎 / 执行引擎 | 选择 AI 引擎 / AI 引擎 | Choose an AI engine / AI engine | `N/AssistantCreateWizard.tsx:188,207`；`L/en.json:6363,6378` | 第一阶段 |
| 运行端 / 助手运行端 | AI 引擎 / 助手的 AI 引擎 | AI engine / Assistant AI engine | `N/AssistantStudio.tsx:258-260`；`L/en.json:6378,6389` | 第一阶段仅改授权页面及对应新键，不批量替换内部字段 |
| 运行端读取失败 / 无法读取运行端 | 无法读取 AI 引擎 | Couldn't load AI engines. | `N/AssistantCreateWizard.tsx:108`；`N/AssistantStudio.tsx:103`；`L/en.json:6361` | 有邻近重试按钮时省去重复动作句；不把读取失败说成没有可用引擎 |
| 使用运行端默认模型 / 运行端默认 | 使用 AI 引擎的默认模型 / 引擎默认模型 | Use the AI engine's default model / Engine default model | `N/AssistantCreateWizard.tsx:193,207`；`N/AssistantStudio.tsx:273`；`L/en.json:6365` | 保留“不改全局模型配置”的事实 |
| 助手设定 · Pi Purge / 人格 · Pi Purge | 助手人格 | Assistant personality | `N/AssistantCreateWizard.tsx:195`；`N/AssistantStudio.tsx:288`；`L/en.json:6368` | 第一阶段；同改可访问名称，不改 `piPurge` 字段或测试标识 |
| 追加助手设定 / Append / 追加（Append） | 在原有设定上补充 | Add to existing instructions | `N/AssistantCreateWizard.tsx:196-198`；`N/AssistantStudio.tsx:204-205,225,289,291`；`L/en.json:6371` | 保留原有设定、不扩大权限；底层 `append` 值不改 |
| Core 会在保存时拒绝这个组合（pi_purge_requires_file_grant） | 当前文件权限设置不支持保存补充设定 | Current file permissions do not support saving additional instructions. | `N/AssistantCreateWizard.tsx:198`；`N/AssistantStudio.tsx:226-227`；`L/en.json:6375` | 第一阶段；已有“设为读写工作目录”按钮时由按钮承担操作；原错误码只在“诊断详情 / Diagnostic details”显示 |
| 按工作项只读投影 · 要你处理、工作中、待查看 | 按任务查看 · 要你处理、工作中、待查看 | View by task · Needs you, Working, To review | `N/BotBoard.tsx:132`；`L/en.json:6403` | 第一阶段；仅换描述，不改变只读性质或状态来源 |
| 当前 Host / 云端 Host / 目标 Host | 当前连接的电脑 / 云端 / 要控制的电脑（按上下文） | Connected computer / Cloud / Computer to control | `N/ComputerUnavailableHint.tsx:40` | 第一阶段；明确必须由目标电脑提供画面且另行授权，断线停止控制、重连重新授权 |
| 本机 Host / Host 的登录登记 | 当前连接的 LOOM / 登录记录 | Connected LOOM / Sign-in records | `N/PairedDevicesSection.tsx:341,356` | 第一阶段已改登录说明；登录设备不等于被控电脑，不能把这两类混为一谈 |
| 这份 Core / 执行节点 | LOOM 服务 / 执行设备；只有明确提供屏控的对象才叫“被控电脑” | LOOM service / Execution device; Controlled computer only for actual computer control | `N/SettingsMachine.tsx:777-779,798-799,827,830,844` | 第一阶段已按语境改为 LOOM 服务/执行设备；Core 可以在本机，配对不自动授予屏控 |
| 报错里的内部代码名 | 原因 + 影响 + 去哪里改；原码放“诊断详情” | Cause + impact + next step; original code under Diagnostic details | `apps/desktop/src/renderer/src/error-message.ts:4-24`；`N/AssistantCreateWizard.tsx:192,198,210`；`N/AssistantStudio.tsx:227,230` | `readErrorMessage` 原样保留；新增展示映射，原文进诊断详情。错误路径仍在 UI 返工中，不能据此声称所有失败/未确认语义已验收 |

## 双语与真实状态

- 中文源字符串就是翻译键；当前目录只有 `locales/en.json`，不另造一套中文目录。修改调用处中文时添加对应英文，保留 `{0}` 等插值。
- 按 `docs/ui/README.md:19-20`，旧全局键不得为局部页面而删除或改义。未迁移页面仍使用的键作为第二阶段遗留项记录，不能用整个语言文件白名单掩盖。
- 用户名字、路径、模型名、消息、原始诊断、API 字段、代码标识不翻译。不能把调用异常直接判定为“保存失败”；结果未确认要保留“未确认”。
- 第一阶段不写 `AdminConsole.tsx`、`AuthAccountSection.tsx`、`WebLogin.tsx`、`MemoryLibrary.tsx`、`MemoryReviewDialog.tsx`、`apps/web/src/client.ts`、`apps/web/src/main.tsx`；它们的命中仍需报告，不伪装成诊断白名单。

## 禁用词清单（机器可读唯一输入；U1 未获用户批准，也不改这份词表）

`scripts/acceptance/wave3/ui-term-scan.mjs` 从下列 JSON 代码块读取，不在脚本中维护第二份词表。仅匹配界面文案，英文不区分大小写、按独立单词匹配（不命中 `runtimeKind`、`NodeJS`、`host_name`）；不是代码重命名清单。Host/Core/Node 命中后按上表语境人工判断，不能批量替换。

```json
{
  "forbiddenTerms": [
    "业务原文检查",
    "检查业务原文",
    "业务表原文",
    "导出业务原文",
    "导出数据库快照",
    "选择执行引擎",
    "执行引擎",
    "运行端",
    "Pi Purge",
    "Append",
    "追加助手设定",
    "Host",
    "Core",
    "Node",
    "按工作项只读投影",
    "pi_purge_requires_file_grant",
    "execution engine",
    "runtime",
    "runtimes",
    "Original content inspection",
    "Export database snapshot",
    "Read-only projection by work item"
  ],
  "diagnosticAllowlist": [
    {
      "file": "apps/desktop/src/renderer/src/loom-native/AssistantCreateWizard.tsx",
      "scope": "diagnostic-details",
      "text": "pi_purge_requires_file_grant",
      "reason": "仅允许诊断详情折叠区保留原始错误码；向导普通文案与无障碍名称仍扫描。"
    },
    {
      "file": "apps/desktop/src/renderer/src/loom-native/AssistantStudio.tsx",
      "scope": "diagnostic-details",
      "text": "pi_purge_requires_file_grant",
      "reason": "仅允许诊断详情折叠区保留原始错误码；助手设置普通文案与无障碍名称仍扫描。"
    },
    {
      "file": "apps/desktop/src/renderer/src/DiagnosticsCenter.tsx",
      "scope": "file",
      "reason": "已核对的独立诊断页，展示检查与修复技术事实；不在本次三个扫描目录内，列出不扩展扫描范围。"
    }
  ]
}
```

白名单逐文件列出并注明原因；不准目录或 glob 放行。`diagnostic-details` 只豁免该文件内、祖先 `<details>` 的 `<summary>` 可见文案为“诊断详情 / Diagnostic details”的完全相同文本；不豁免整屏，也不豁免普通帮助。语言表中的旧错误说明不因此放行。当前三个目录没有另行确认的独立开发者专用页面，不猜测或扩大白名单。

提取复用仓内 TypeScript AST（已有依赖，无自造解析器）：扫描静态 `UiText zh`、`t` / `uiAttribute` / `translateUi` 与已有翻译错误入口、JSX 文本/静态子表达式、`aria-label` / `aria-description` / `title` / `placeholder` / `alt` 及组件 `label` / `description`。条件分支、模板的静态片段可查；不解析标识符绑定或任意函数参数。locales JSON 只扫描值，不扫描中文键；不扫描 import、类型、注释、代码标识、测试/spec、声明文件或点文件。任意常量字符串不因含术语就被认定为 UI。动态后端返回、跨变量拼接和组件数据数组需人工核对，静态扫描不承诺覆盖它们。结果包含真实源码 `文件:行`；转义字符串无法与原字符逐字对应时定位到所在字面量起始行。

第二阶段与旧翻译条目不豁免；任何命中退出码仍为 1，解析/配置错误为 2，无命中才为 0。不能称第一阶段扫描结果为全仓清零。

## 第一阶段范围外待改（不扩白名单、不伪装清零）

以下五个生产文件不在第一阶段 UI 写入范围；即使相关测试有变更，也不代表页面已迁移：

- `N/RuntimeConnectionSettings.tsx:39,41`：连接状态与返回按钮仍用“运行端”。
- `N/SettingsPage.tsx:402,418,441-442`：实例账号管理仍用 Host；这是生产文件，不是已更新的 `SettingsPage.test.tsx`。
- `N/runtime-setup-service.ts:275,283,287,563,586,618`：错误消息仍有 Core/Runtime，需保留错误分类与原始诊断。
- `N/SettingsPersonal.tsx:133,140`：当前主机说明与退出说明仍有 Host/运行端。
- `N/WorkspaceManager.tsx:91,107,111`：跨目录权限与工作根说明仍有 Runtime/运行端。

## 第二阶段待改清单（七个文件，本轮只记录、不修改）

- `apps/web/src/AdminConsole.tsx`：查看成员内容、内容明细、导出成员数据；导出数据备份及旁注“附件不包含在内”。
- `apps/web/src/AuthAccountSection.tsx`：账号页 Host/Core 等按实际服务/当前连接对象改写，不混同被控电脑。
- `apps/web/src/WebLogin.tsx`：登录/连接 Host 用词按当前连接对象改写。
- `apps/desktop/src/renderer/src/MemoryLibrary.tsx`：记忆页运行端等历史文案按 AI 引擎语义核对。
- `apps/desktop/src/renderer/src/MemoryReviewDialog.tsx`：记忆审阅文案按来源与当前服务语义核对。
- `apps/web/src/client.ts`：连接/请求错误界面提示待迁移；原始诊断与代码标识保留，不全局改错误对象。
- `apps/web/src/main.tsx`：入口、连接恢复等界面文案待迁移。

以上是页面待办，不是假定每个文件都被静态提取器命中；两份 Memory 页面在本轮三个扫描目录之外，不扩大扫描范围。实际命中另见扫描输出。旧英文条目只增不删，仍会报告。

## 当前实施文件清单（每文件一个原因）

依据本次 `git -C <w3-u> diff --name-only` 与 `status --short`：22 个已跟踪改动，另有本表及两个扫描脚本未跟踪。`N/`、`L/` 同上，`D/` = `apps/desktop/src/renderer/src/`，`S/` = `scripts/acceptance/wave3/`。列出本轮改动原因，不代表最终批准；本表由文档工兵整理、队长补记最终检查。

| 当前文件:行 | 一句话原因 |
| --- | --- |
| `D/error-message.ts:13-24` | 新增展示层术语映射，保留原始错误抽取与诊断内容（已保留明确拒绝与未确认结果的区别）。 |
| `D/error-message.test.ts:10-37` | 覆盖展示映射、真实服务拒绝的双语下一步及未知结果不冒称失败。 |
| `L/en.json:6361-6514` | 为新中文源键追加英文，保留旧全局键供未迁移页面使用。 |
| `N/AssistantCreateWizard.tsx:108,188-210` | 向导采用 AI 引擎/助手人格，并将原始错误码移至诊断详情。 |
| `N/AssistantCreateWizard.test.tsx:65-86,115-147` | 同步新标签并补活动英文术语与诊断边界回归。 |
| `N/AssistantStudio.tsx:103,223-230,258-299` | 助手配置统一引擎/人格用词、保留权限边界与诊断原文。 |
| `N/BotBoard.tsx:132,149` | 改为“按任务查看”，仍明确只读展示。 |
| `N/ComputerAgentAccess.tsx:109-170` | 电脑授权提示接入双语、引擎称呼及诊断展示，不扩大授权。 |
| `N/ComputerPanel.tsx:205` | 电脑页错误采用可读提示并保留折叠原文。 |
| `N/ComputerUnavailableHint.tsx:40,55,59` | 按当前电脑/云端/目标屏控对象解释，不机械替换 Host。 |
| `N/ComputerUnavailableHint.test.tsx:99,161,171` | 同步未确认状态与目标电脑单独授权的断言。 |
| `N/PairedDevicesSection.tsx:341,356` | 登录设备改说当前连接的 LOOM/登录记录，避免暗示屏控对象。 |
| `N/SettingsMachine.tsx:226,274,552-553,777-880` | 引擎、来源、设备与服务按语境命名，技术元数据折叠到诊断。 |
| `N/SettingsPage.test.tsx:88,148,217-219` | 同步电脑与引擎分组、执行设备名称及登录设备排序断言；未改同名生产页。 |
| `N/Sidebar.tsx:23-33,87-136` | 将导航、状态、空态及无障碍名称接入现有双语入口。 |
| `N/assistant-onboarding.ts:63-68,104` | 创建校验与配置结果提示采用引擎/补充人格称呼。 |
| `N/assistant-onboarding.test.ts:36,68-69` | 同步 Hook 执行范围与补充人格校验断言。 |
| `N/assistant-service.ts:198,346-351,370` | 引擎目录、可用状态与人格校验改为可读且可翻译的提示。 |
| `N/assistant-service.test.ts:246,274,367` | 同步目录读取、内置 Pi 与人格拒绝文案断言。 |
| `N/assistant-starters.ts:15` | 部署起点使用“执行环境”，避免新展示文案回流 runtime。 |
| `N/settings-sections.ts:44,59` | 设置导航改为“电脑与引擎 / AI 引擎”，内部 section ID 不变。 |
| `N/settings-sections.test.ts:32` | 同步分组搜索名称，保持四个设置分区的匹配断言。 |
| `S/ui-term-scan.mjs:22,77,136-180` | 从本表读规则，仅提取 UI 文案并输出真实行号，遗留命中保持非零。 |
| `S/ui-term-scan.test.mjs:9-108` | 用内存夹具覆盖词边界、提取范围、行号、白名单与报告退出码。 |
| `docs/loom/ui-glossary.md:1-28` 及下列检查记录 | 固定 w3-u 线的映射，补当前代码位置、逐文件原因、待办和真实证据。 |

## 参考与复用依据

- 本地 `R/mikka-current/docs/design/copy.md:9-76`：采用同一动作同一词、具体状态/影响/下一步、结果未确认不冒称失败等原则；不照搬 Mikka 对“线程”的专属命名。
- 本地 `R/mikka-current/docs/design/glossary.md:9-17`：参照“术语—含义—出现位置”的表格组织方式；LOOM 仍使用“助手、对话、任务、成果”。
- 本地 `R/mikka-current/scripts/check-copy.mjs:29-111`：已读现成文案检查入口、递归语言值检查与逐项违规报告。它只扫描 Mikka 两份 messages，不能直接覆盖 LOOM 的 JSX、中文翻译键或输出源码行号；本轮未复制或改编该代码，不新增第三方声明。
- 仓内 `apps/desktop/src/renderer/src/interface-language-catalog.test.ts:13-49`：复用 TypeScript AST 遍历与 `t`、`uiAttribute`、`UiText` 入口识别方式；`translateUi` 按实际签名取第二参数。所需 TypeScript 已存在，无需新依赖。
- 附录 R 仅查线 U：采用同动作同词、状态/影响/下一步、产品与内部术语分开；不照搬 Mikka 的线程/Bot 分层。worktree 的 `reference/` 不存在，使用派工指定本地只读快照。MIT 依据根 `LICENSES.md`。

## 检查与互审记录（w3-u 线记录，由该线执行；U1 本轮未重跑）

以下由队长在当前工作树实际运行；文档工兵只核对代码与清单，扫描配置和脚本在互审后未改。

- `node --test scripts/acceptance/wave3/ui-term-scan.test.mjs`：10/10，退出 0。此前首跑 9/10 的诊断 summary 属性误识别已修复，未放宽测试。
- `pnpm typecheck`：退出 0。
- `pnpm exec vitest run <16 files>`：16 个文件、229 个测试，退出 0。文件为 `D/interface-language-catalog.test.ts`、`D/error-message.test.ts`、`N/AssistantCreateWizard.test.tsx`、`N/AssistantStudio.roster.test.tsx`、`N/BotBoard.projection.test.ts`、`N/ComputerUnavailableHint.test.tsx`、`N/PairedDevicesSection.test.tsx`、`N/assistant-onboarding.test.ts`、`N/assistant-service.test.ts`、`N/ComputerTakeoverUi.test.tsx`、`N/native-ui.test.tsx`、`N/phone-layout.test.tsx`、`N/empty-panels-more.test.tsx`、`N/SettingsPage.test.tsx`、`N/settings-sections.test.ts`、`N/studio-i18n.test.tsx`。
- `node scripts/acceptance/wave3/ui-term-scan.mjs`：371 次术语命中，退出 1；包含旧英文条目与延期页面，不称全清。示例为 `N/runtime-setup-service.ts:275`、`N/RuntimeConnectionSettings.tsx:39`、`N/SettingsPage.tsx:402`、`L/en.json:6318,6342`。同词多次/多个术语逐项计数。
- 新一轮 astra 扫描器只读互审：通过；该审查者未找到本地参考，参考内容由总指挥与实现线实际读取，不冒称审查者也读过。UI 首审发现 3 项实质问题（明确拒绝被降为未知、活跃英文旧词、设备区测试旧标签），已由原工兵返工一轮；astra 复审认为均已处理，无新增实质问题。设计审查未要求新增框架或依赖；结论只是审查意见，非最终批准。

本轮未运行 cargo、服务或真机 UI；没有新增依赖、锁文件变更或 git 提交。首次 `pnpm typecheck` 自动从缓存安装现有依赖，并运行仓内既有 pdf.js 资源复制 postinstall，无受跟踪资源改动。

尚未完成：第二阶段与范围外页面文案迁移、旧全局翻译键清理、真机视觉与交互验收。前端命令已在本机完成，本轮无新增必须转交 Colab 的编译命令。

工具过程记录：向已结束的文档工兵发送最终检查数据时，steer 返回 `unknown, foreign or expired child`；未重发，已收取其报告并由队长在本表补记上述实际结果。

## 第二阶段记录 · `L/en.json` 英文旧值清零与补新键（w3-u 工兵，2026-12-03）

本节只记录本轮改动与实测结果；上文第一阶段记录保持为历史，本轮不改写它，也不把历史结论当成本轮结果。本轮只写 `apps/desktop/src/renderer/src/locales/en.json` 与本表，未改扫描脚本、词表、`diagnosticAllowlist` 和任何源码中文键。

- **术语口径**（英文只改值）：运行端 / 执行引擎 → AI engine（助手运行端 Assistant AI engine；运行与权限 AI engines & permissions）；Core / 这份 Core → LOOM service；Host / 主机 / 宿主 → computer（当前连接的电脑 connected computer，远程主机 remote computer）；节点 → device（执行设备 execution device）；Pi Purge → Assistant personality；追加（Append）→ Add to existing instructions；导出数据库快照 → Export data backup；业务原文检查 → View member content；按工作项只读投影 → View by task。
- **旧英文值**：改前 `L/en.json` 313 次命中、281 行；本轮 281 行全部改写为新值，`{0}`…`{3}` 插值逐字保留，JSON 键与结构不变，没有删除仍被引用的键（`运行端`、`Pi Purge` 这类旧中文键仍留着，只是语义已被新键接替）。
- **新增键**：Desktop 工兵把中文源改成“AI 引擎 / LOOM 服务 / 当前连接的 LOOM”后，本表按同一口径补了 30 个新中文键的英文（追加在 `L/en.json` 末尾块，`git -C <w3-u 路径> diff` 可见）；补键前 `interface-language-catalog.test.ts` 报 30 个 missing，补键后转绿。
- **三处偏差（为满足 0 命中，代码标识本身没有改名）**：① `scripts/provision-remote-runtimes.sh` 文件名含禁词 `runtimes`，英文值写成“the provisioning script in scripts/”，完整路径仍留在中文键；② `pi_purge_requires_file_grant` 属于禁词，英文值只说“保存会被拒绝”的人话，原错误码仍在中文键与诊断详情；③ 二进制名 `loom-node` 含禁词 `Node`，英文值写成“the LOOM device agent”，中文键仍写 `loom-node`。
- **按语境判断，没有机械替换**：`选中的图节点`（`N/FactGraph.tsx:88`）是事实图里任务/候选/成果的选中项，不是被控电脑，英文用“Selected graph item”；同区的 `关闭节点详情` 用“Close details”，不写成设备详情。`宿主 Desktop 管理`、`渠道宿主` 这类渠道页说法按 computer 写，不暗示屏控对象。
- **实测（就在 w3-u，本轮实跑）**：`node scripts/acceptance/wave3/ui-term-scan.mjs` 改前 371 命中、退出 1；改后 7 命中、退出 1，其中 `L/en.json` 命中数 **0**。剩余 7 次全部在 Web 文件：`W/AdminConsole.tsx`（检查业务原文、业务原文检查 ×2、业务表原文、导出业务原文、导出数据库快照）与 `W/AuthAccountSection.tsx:262`（Host）；那是 Web 工兵范围，本轮不替它改，也不称全仓清零。
- **`pnpm exec vitest run apps/desktop/src/renderer/src/interface-language-catalog.test.ts`**：2/2 通过，退出 0。`pnpm typecheck`：退出 0。`git -C <w3-u 路径> diff --check`：退出 0。改后 `grep -o '^  "[^"]*":' L/en.json | sort | uniq -d` 无重复键。
- 本轮未跑 cargo、服务、真机 UI，未联网取参考，无新增依赖、锁文件或 git 提交。`L/en.json` 现在 6614 行（原 6584 行 + 30 个新键）。
- 仍未完成：Web 两文件的中文文案迁移、真机视觉验收、旧全局键的最终去留判断（本轮按规矩只改值不删键）。

### 第 1 轮返工（2026-12-03，w3-u 词库工兵）

上一节是首轮记录，保持为历史；本节只记本轮返工的实际改动，不声称最终验收。审查只读意见里的四处结果性翻译已原位改：

- `L/en.json:5281,5397,6032`：“运行范围”原文译成 AI engine scope 把范围说小了（真实范围含成员、设备、工作区、引擎，见 `apps/desktop/src/renderer/src/member-catalog-model.ts:5-15`），三处改回 **run scope**（“Review the actual text and run scope.” / “Applies only to the listed content and run scope” / “Review the body and run scope of this hook first.”）。
- 同页复数漏改造成说法不一致：`L/en.json:4391,4393,4395,4397,4410,4412,4430` remote hosts → **remote computers**（`{0}` 保留），`4426,4432,4479` nodes → **devices**，`4825,4828,4835` execution nodes → **execution devices**，`5250` Nodes → **devices**。`4603` / `4826` 的 hosts/hosting 是动词、以及 self-hosted 一类说法本轮不动。
- `L/en.json:5300`：“不改写宿主提示词”里的“宿主”指 Pi 原始 system prompt，不是电脑，英文改为 **without rewriting it**。
- `L/en.json:6177`：运行环境改用 **operating environments**，不再用 deployment environments 把运行环境说成部署环境。

新键方面：Desktop 只改源码，`L/en.json` 的新增键全部由本工兵写入（本表只核对它们没有禁词、值无汉字、占位符一致）；catalog 测试抓不到的盲区 `N/SetupChecklist.tsx:50` 的 `t(ITEM_LABELS[item])` 里 `给助手配置 AI 引擎` 同样由本工兵人工补为 “Configure an AI engine for the assistant”。

Web 不在 `interface-language-catalog.test.ts` 的扫描目录里，本轮人工读 `git diff` 逐个查 `t()` 与动态错误（Web 的错误都是 `t(msg)` 渲染），补了 36 个新键：`W/AdminConsole.tsx` 11 个（查看成员内容、内容明细、导出成员数据、导出数据备份、两份范围说明、3 条错误），`W/AuthAccountSection.tsx` 6 个（登录账号为空、改了账号后验证失效、密码只交给这台 LOOM 服务、已设置密码、无解绑入口、新密码长度规则），`W/client.ts` 18 个（`transferErrors` 的 identity_*/resource_not_found/inspect_unavailable/audit_unavailable、内容明细响应无效、版本不一致、下载与邀请/分享/票据/口令的回退句），`W/camp-adapter.ts` 1 个（选择文件所在工作目录）。已有同义键 `登录账号`（Sign-in account）与 `两次输入的密码不一致。`（The two passwords do not match.）直接复用，不另造。

另用同一道人工扫描（`grep -rho "t('[^']*')" apps/web/src`）发现 Web 旧页面本来就有 21 个 `t()` 文案没有英文（`EmailRequestPage`、`ResetPasswordPage`、`WebLogin` 与成员数据导出页的忘记密码/验证邮箱/邮件服务/导出我的数据等），不在本次 diff 里。本轮按“只增不删”一并补成英文（单列在这里，若队长认为越界可整块回退，不影响别的键）。

Web 第二次落盘后又出现 4 个键，已当轮补上：`导出覆盖这个成员的内容、文件清单和可内联的附件；超过 4 MiB 的文件只列在清单里。`（“The export covers this member's content, the file list, and attachments that can be inlined; files over 4 MiB are listed only.”）、`数据备份不含附件。`（“The data backup does not include attachments.”）、`请联系管理员重置密码`（与 `W/auth-mail-copy.ts:8` 自己那份英文对齐：“Contact your administrator to reset your password”）、`上次读到的内容还留着。`（“The last content that loaded is still here.”）。同轮还核了 `t(变量)` 类盲区常量（`N/SetupChecklist.tsx` 的 `ITEM_LABELS`、`my-shares` 的 `KIND_LABELS`、`SettingsMachine` 的 `KIND_LABEL`/`OFFICIAL_CONFLICT_MESSAGE`、`WebLink` 的 `WEB_LINK_COPY_FAILED`、`camp-title.ts` 的 `FIRST_RUN_CAMP_TITLE`、`FirstRunOnboarding` 的 `DEFAULT_MESSAGE`、`BotBoard` 的列名与状态、`collaboration-board.ts`、`execution-step-language.ts`），除 SetupChecklist 那一条外都已在表里。

本轮实跑（就在 w3-u）：`node scripts/acceptance/wave3/ui-term-scan.mjs` **0 命中、退出 0**（首次全仓 0）；`pnpm exec vitest run apps/desktop/src/renderer/src/interface-language-catalog.test.ts` **2/2 通过、退出 0**；`pnpm typecheck` 退出 0；`git -C <w3-u 路径> diff --check` 退出 0；`grep -o '^  "[^"]*":' L/en.json | sort | uniq -d` 无输出（无重复键，返工中曾误插 3 行重复键，已当轮改回）。

**未最终**：Web 仍在施工，上面 36 个键是对当前落盘状态的覆盖；Web 再改文案或新增动态错误时还会出现新键，需在源码全部收工后重跑上述两条命令再补一轮。扫描器与词表本轮未改，`diagnosticAllowlist` 未扩大，也未跑 cargo、服务或真机 UI。

### 同一第 1 轮返工收尾：源码最终落盘（2026-12-03，w3-u 词库工兵）

上一段写的“Web 仍在施工”是中途状态，保留为历史；收尾时点的事实如下。

- **源码落盘状态**：Web 已全部落盘（`W/AdminConsole.tsx`、`W/AuthAccountSection.tsx`、`W/client.ts`、`W/camp-adapter.ts`、`W/main.tsx`，另新增未跟踪的 `W/error-notice.ts` 与三份测试）；Desktop 也已最终落盘（19 个 `N/` 源码/测试 + 本表）。当前 `git status` 共 **31 个改动（27 个已跟踪 + 4 个未跟踪）**，逐文件一句话原因见文末附表。
- **本轮再补 8 个键**：指定的 3 个——`导出的成员数据与完整文件清单是同一个归档；…它不是包含全部附件的完整备份。`、`服务暂时没法处理这次管理请求，请稍后重试。`、`这次导出没有生成，请稍后重试。`；另 5 个是同一轮落盘的动态错误回退句——`Token 无效，请检查后重试。`、`扫码登录未完成…或使用登录 Token 登录。`、`服务暂不可用，请稍后重试。`、`登录暂受限，请稍后再试。`、`云端成员记录暂时不可用，请稍后重试。`（后两个由 `W/client.ts` 的 `transferErrors`/状态码回退提供，经 `t(错误正文)` render，所以必须入表）。
- **成员导出那句的事实口径**：export 会把可内联的附件一起打包，只有 `sqlite` 数据备份才不带附件，所以英文写成 `It is not a complete backup that includes every attachment.`，不写成“不含附件”。
- **只剩 6 条中文没入表，且不是 `en.json` 能修的**（需源码接 `t()`/`uiAttribute`，属 Desktop/Web 工兵）：`N/AssistantCapabilityPicker.tsx:127` 的裸 JSX `库内`、`此 Hook 属于另一运行方式，需要重新确认范围。`、`请先打开这个助手的对话，确认工作目录后再启用。`；`N/ConversationView.tsx:130` 的裸 JSX `持续授权仅限此原生会话，具体范围见选项。`；`N/SettingsPage.tsx:445` 的裸属性 `title="移除这个云账号？"`；`N/AssistantCapabilityPicker.tsx:127` 里拼出来的 `item.name+'的可见范围'`（动态拼串，不是静态键）。这些位置没有翻译调用，往表里加键也不会生效，所以本表不造无效键。
- **本工兵实跑（收尾时点，就在 w3-u）**：`node scripts/acceptance/wave3/ui-term-scan.mjs` **0 命中、退出 0**；`pnpm exec vitest run apps/desktop/src/renderer/src/interface-language-catalog.test.ts` **2/2、退出 0**；`pnpm typecheck` 退出 0；`git -C <w3-u 路径> diff --check` 退出 0；重复键扫描无输出。本轮未跑全量 vitest。
- **队长亲跑的历史快照（不是我跑的，照押不冒充）**：指定 vitest 两文件 **11/11 退出 0**；指定 node 三文件 **33/33 退出 0**；全量 vitest 首跑 312 files / 3 failed（作为历史保留）；**最新一次全量：314 files，`1 failed | 313 passed`；3603 tests，`1 failed | 3585 passed | 17 skipped`，`ALL_VITEST_EXIT=1`**，唯一失败是 `apps/desktop/src/shared/execution-presentation/builtin-tools.test.ts:55`（预期 46、实际 49，Rust 工具数）；`startup-shell` 与 `bot-board` 已绿（后者由工兵第 2 轮修并复审绿）。这条失败在本次授权范围外，没有改、也不冒充全绿，需主管另派。
- **参考与许可**：本轮只按 Mikka 文案原则（同一动作同一词、状态/影响/下一步、结果不确定不写成功/失败）改字，没有新增复制代码，因此 `THIRD_PARTY_NOTICES.md` 不变。
- **不声称验收**：以上是执行记录；扫描器、词表、`diagnosticAllowlist`、脚本本轮均未改，最终结论仍由总指挥与只读复审给出。

## 第二阶段附表 · 当前 31 个改动文件（每个文件一句原因）

本表只记收尾时点的 `git status`（27 个已跟踪 + 4 个未跟踪），不改上方旧表与历史结论；`L/`=`apps/desktop/src/renderer/src/locales/`，`N/`=`apps/desktop/src/renderer/src/loom-native/`，`W/`=`apps/web/src/`。未跟踪文件标“新增”。

| 当前文件 | 一句话原因 |
| --- | --- |
| `L/en.json` | 禁词清零与双语补齐：281 行旧值改写，新增键全部由本工兵写入（含 Web 动态错误），另四处结果性翻译与 14 行复数一致原位修；**以下数字是该线收尾时点的历史快照，不是当前值**：当时 6699 个键、HEAD 6582，净增 117；现行 catalog 为 6705 键（U1 本轮实测，键与顺序未变）。 |
| `N/AssistantCapabilityEditor.tsx` | 配置预览提示由运行端改 AI 引擎（`当前 AI 引擎不提供统一配置预览…`），未新增诊断内容。 |
| `N/AssistantCapabilityPicker.tsx` | 原生发现失败句与创建时的 hook 校验提示由运行端改 AI 引擎，并接入 `uiAttribute`。 |
| `N/CapabilityLibrary.tsx` | Hook 帮助句把运行端改 AI 引擎（`分配前仍需审阅正文、工作区和 AI 引擎`），同文件其他标签未改。 |
| `N/CapabilityPanel.tsx` | 配置预览不可用提示由运行端改 AI 引擎（`当前 AI 引擎不支持配置预览…`）。 |
| `N/ConversationView.tsx` | 运行失败原因、引导句、状态词与按钮改 AI 引擎；另授权范围一句（`本次请求按 AI 引擎提供的范围授权。`）改口径，那句裸 JSX 仍未接线。 |
| `N/ExecutionPanel.tsx` | 引擎选择、设备状态与模型占位的 8 处文案改 AI 引擎（含“在线且已报告”“未报告所需”“留空沿用远程默认”）。 |
| `N/Inspector.tsx` | 恢复确认句把 Core 改 LOOM 服务（`…LOOM 服务不会自动重放这次接力`），同面板其他文案未改。 |
| `N/McpConnections.tsx` | 仅 stdio 连接方式描述一句由运行端改 AI 引擎（`由 AI 引擎启动指定程序`）。 |
| `N/RoomDialog.tsx` | “未配置引擎”控件、引擎标签插值（`AI 引擎：{0}`）与项目读取失败说明改 AI 引擎/当前连接的电脑。 |
| `N/RunningActivity.test.tsx` | 同步运行失败与引导文案断言（“去配置 AI 引擎”“尚未配置 AI 引擎”）。 |
| `N/RuntimeConnectionSettings.tsx` | “返回 AI 引擎”与“AI 引擎状态暂时无法读取”两句。 |
| `N/SettingsPage.tsx` | 口令一次性、账号规则、账号名册与“不能再登录”四处说明由 Host 改 LOOM 服务并接入 `uiAttribute`；同文件裸 `title` 仍未接线。 |
| `N/SettingsPersonal.tsx` | 本机执行说明改“当前连接的 LOOM”、退出说明改 AI 引擎配置两句。 |
| `N/SetupChecklist.tsx` | 首启清单一项由“给助手配置运行端”改“给助手配置 AI 引擎”（catalog 抽取盲区键的来源）。 |
| `N/WorkspaceManager.tsx` | 多根工作区、移除说明、取消收藏与默认运行根描述四处改 AI 引擎（Runtime）口径。 |
| `N/bot-board.test.ts` | 看板只读说明改新文案后的断言（工兵测试，已复审绿）。 |
| `N/capability-service.ts` | 空目录校验句由“这份 Core”改“LOOM 服务”（`先填写 LOOM 服务能读到的文件夹路径。`）。 |
| `N/host-services.ts` | 电脑工具不支持的拒绝句由运行端改 AI 引擎（`这个助手的 AI 引擎暂不支持电脑操作…`）。 |
| `N/runtime-setup-service.ts` | 15 条用户可见错误文案把 Runtime/Core 改成 AI 引擎/LOOM 服务；错误码与分类未改，未新增诊断内容。 |
| `W/AdminConsole.tsx` | 查看成员内容/内容明细/导出成员数据/导出数据备份与两份范围说明，并接入 `error-notice`（诊断详情折叠）。 |
| `W/AuthAccountSection.tsx` | 登录账号/新密码规则/按凭据 id 解绑，接入 `error-notice` 与刷新失败兜底。 |
| `W/camp-adapter.ts` | 选目录失败提示去掉 Host（`请选择文件所在的工作目录后重试。`）。 |
| `W/client.ts` | `transferErrors`/状态码回退句改人话、按凭据 id 解绑、成员内容明细表读取。 |
| `W/client.test.ts` | 上面 client 行为的测试同步（Web 工兵）。 |
| `W/main.tsx` | 解绑参数改 `credentialId`，跟随端口签名。 |
| `W/error-notice.ts`（新增） | 管理台/账号页共用“原因+下一步+诊断详情”，复用桌面 `readErrorMessage`/`presentErrorMessage`。 |
| `W/error-notice.test.ts`（新增） | 上面映射与诊断边界的测试。 |
| `W/AdminConsole.test.tsx`（新增） | 管理台新文案与诊断详情测试。 |
| `W/AuthAccountSection.test.tsx`（新增） | 账号页表单/解绑/错误展示测试。 |
| `docs/loom/ui-glossary.md` | 第二阶段记录与 31 文件附表（本工兵）。 |

## U1 检查记录（2026-12-05，本轮实跑，就在 w7-a3-delivery）

上面各段是 w3-u 线的历史记录，U1 未重跑也没改它们的结论；本节只记 U1 本轮的真实输出。

**已跑（真实退出码）**：

- `node --check scripts/check-copy.mjs`：退出 0。
- `node scripts/check-copy.mjs`：**退出 1，7 条**，全部在 §3 跨队清单里，`en.json` 本身 0 条：C-03「正在恢复未完成的操作，请稍候。」「请稍候」；R-44「欢迎来到 LOOM」；C-02「还没能完成首次配置」「没能确认这台电脑的状态；请重新检查连接。」；C-04「分享列表读取失败，请重试。」（中英各一条）。门禁不自带文件级豁免，所以跨队命中如实报红。
- `git diff --check`：退出 0。`git diff --numstat`：`en.json` 43/43（纯值改写，键与顺序不变），本文件 114 增 6 删。
- JSON 基础验证（本轮）：`en.json` 6705 键（改前改后同数）；`grep -o '^  "[^"]*":' | sort | uniq -d` 无输出（无重复键；有一个键含 `"` 字符，grep 计数为 6704，以 JSON 解析的 6705 为准）；值含汉字 0、占位符不一致 0、空值 0、键首尾空格 0（后四项由门禁脚本逐键检查）。
- 机读契约：禁用词 JSON 块与 HEAD 逐字节相同（45 行，SHA-256 `304de1f1dde251e0f271eac125f8b4c192686813292e00b27e2961ca687cc9c4`），仍含 `runtime`、`导出数据库快照` 与 3 条 `diagnosticAllowlist`。

**没跑（不冒充通过）**：

- `pnpm typecheck`、`pnpm exec vitest run apps/desktop/src/renderer/src/interface-language-catalog.test.ts`：本工作树没有 `node_modules`，且本轮授权只到基础检查。**静态调用点“无断键/无缺译”仍未验证**，只证了 catalog 结构与值本身；由能装依赖的主线重跑。
- `node --test scripts/acceptance/wave3/ui-term-scan.test.mjs` 与 `node scripts/acceptance/wave3/ui-term-scan.mjs`：在全局禁区 `scripts/acceptance/wave3/` 内，U1 不改也不跑；JSON 块未变是间接保护，仍需该线重跑确认。
- 未跑 cargo、服务、真机 UI；未新增依赖；未 push、未 commit。
