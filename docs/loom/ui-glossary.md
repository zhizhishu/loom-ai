# LOOM 界面术语对照表（线 U · 已批准实施版）

**状态：用户已批准术语与实施；最终以用户审阅为准，尚非最终验收通过。** 扫描器互审通过；UI 互审提出 3 项实质问题，正在返工。本表固定用词和扫描规则，不代表所有页面已经迁移。

范围：`apps/web/src`、`apps/desktop/src/renderer/src/loom-native`、`apps/desktop/src/renderer/src/locales`；报错入口另查 `apps/desktop/src/renderer/src/error-message.ts`。下表保留旧词作为对照基线，位置已按本次读到的当前代码更新：第一阶段指向新文案，第二阶段仍指向待改旧文案；旧全局译文不是已迁移证据。UI 正在返工，最终由总指挥重跑并补记。

## 用词与出现位置

为便于阅读，表中 `N/` = `apps/desktop/src/renderer/src/loom-native/`，`W/` = `apps/web/src/`，`L/` = `apps/desktop/src/renderer/src/locales/`。

| 旧词基线 | 已批准中文 | 已批准英文 | 当前代码位置（文件:行） | 阶段与说明 |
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

## 禁用词清单（已批准，扫描器唯一输入）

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
| `docs/loom/ui-glossary.md:1-28` 及下列检查记录 | 固定已批准映射，补当前代码位置、逐文件原因、待办和真实证据。 |

## 参考与复用依据

- 本地 `R/mikka-current/docs/design/copy.md:9-76`：采用同一动作同一词、具体状态/影响/下一步、结果未确认不冒称失败等原则；不照搬 Mikka 对“线程”的专属命名。
- 本地 `R/mikka-current/docs/design/glossary.md:9-17`：参照“术语—含义—出现位置”的表格组织方式；LOOM 仍使用“助手、对话、任务、成果”。
- 本地 `R/mikka-current/scripts/check-copy.mjs:29-111`：已读现成文案检查入口、递归语言值检查与逐项违规报告。它只扫描 Mikka 两份 messages，不能直接覆盖 LOOM 的 JSX、中文翻译键或输出源码行号；本轮未复制或改编该代码，不新增第三方声明。
- 仓内 `apps/desktop/src/renderer/src/interface-language-catalog.test.ts:13-49`：复用 TypeScript AST 遍历与 `t`、`uiAttribute`、`UiText` 入口识别方式；`translateUi` 按实际签名取第二参数。所需 TypeScript 已存在，无需新依赖。
- 附录 R 仅查线 U：采用同动作同词、状态/影响/下一步、产品与内部术语分开；不照搬 Mikka 的线程/Bot 分层。worktree 的 `reference/` 不存在，使用派工指定本地只读快照。MIT 依据根 `LICENSES.md`。

## 检查与互审记录（返工后已重跑，待总指挥批准）

以下由队长在当前工作树实际运行；文档工兵只核对代码与清单，扫描配置和脚本在互审后未改。

- `node --test scripts/acceptance/wave3/ui-term-scan.test.mjs`：10/10，退出 0。此前首跑 9/10 的诊断 summary 属性误识别已修复，未放宽测试。
- `pnpm typecheck`：退出 0。
- `pnpm exec vitest run <16 files>`：16 个文件、229 个测试，退出 0。文件为 `D/interface-language-catalog.test.ts`、`D/error-message.test.ts`、`N/AssistantCreateWizard.test.tsx`、`N/AssistantStudio.roster.test.tsx`、`N/BotBoard.projection.test.ts`、`N/ComputerUnavailableHint.test.tsx`、`N/PairedDevicesSection.test.tsx`、`N/assistant-onboarding.test.ts`、`N/assistant-service.test.ts`、`N/ComputerTakeoverUi.test.tsx`、`N/native-ui.test.tsx`、`N/phone-layout.test.tsx`、`N/empty-panels-more.test.tsx`、`N/SettingsPage.test.tsx`、`N/settings-sections.test.ts`、`N/studio-i18n.test.tsx`。
- `node scripts/acceptance/wave3/ui-term-scan.mjs`：371 次术语命中，退出 1；包含旧英文条目与延期页面，不称全清。示例为 `N/runtime-setup-service.ts:275`、`N/RuntimeConnectionSettings.tsx:39`、`N/SettingsPage.tsx:402`、`L/en.json:6318,6342`。同词多次/多个术语逐项计数。
- 新一轮 astra 扫描器只读互审：通过；该审查者未找到本地参考，参考内容由总指挥与实现线实际读取，不冒称审查者也读过。UI 首审发现 3 项实质问题（明确拒绝被降为未知、活跃英文旧词、设备区测试旧标签），已由原工兵返工一轮；astra 复审认为均已处理，无新增实质问题。设计审查未要求新增框架或依赖；结论只是审查意见，非最终批准。

本轮未运行 cargo、服务或真机 UI；没有新增依赖、锁文件变更或 git 提交。首次 `pnpm typecheck` 自动从缓存安装现有依赖，并运行仓内既有 pdf.js 资源复制 postinstall，无受跟踪资源改动。

尚未完成：第二阶段与范围外页面文案迁移、旧全局翻译键清理、真机视觉与交互验收。前端命令已在本机完成，本轮无新增必须转交 Colab 的编译命令。

工具过程记录：向已结束的文档工兵发送最终检查数据时，steer 返回 `unknown, foreign or expired child`；未重发，已收取其报告并由队长在本表补记上述实际结果。
