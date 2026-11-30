---
document_type: ui-component-spec
authority: first-run-onboarding-presentation
status: accepted
last_updated: 2026-11-30
---

# 首次引导与“初次集结”

## 页面结构

首次引导是普通工作区前的全窗口 gate。Desktop 先读取私有 onboarding 快照；状态未完成时显示引导，完成后不再回填或重开。Core 启动、迁移或阻断期间只显示启动壳，不预先显示业务工作区。

当前流程固定为四步，左侧进度只读显示“欢迎 / 连接模型 / 第一个助手 / 第一条消息”，不提供跨步骤跳转：

1. **欢迎**：说明先接通模型、再让第一个助手开始第一件工作；明确 Key 不写入仓库或日志、运行在本机工作区、第一条消息会真实发送。
2. **连接模型**：填写接口协议、网关地址、模型和 API Key。默认网关为 `https://oct.agent-ai.vip/v1`，默认模型为 `deepseek-v4.1-flash`。
3. **第一个助手**：确认内置 Pi 主助手与刚保存的模型绑定；不复制预设团队，也不创建额外队员。
4. **第一条消息**：用户写一条真实消息。点击“发送并进入 LOOM”后才创建「初次集结」、完成初始化并发送该消息。

除返回上一步外没有跳过入口。连接保存、助手确认和发送都是显式用户动作；UI 不自动发送消息、不启动额外授权、不替用户扩大权限。

## 连接模型页

首次引导当前只提供两个入口：`openai-completions`（OpenAI 兼容 Chat Completions）与 `anthropic-messages`。完整五协议编辑器在设置中的 Pi 连接设置提供；首启表单不复制完整编辑器。

OpenAI 兼容协议会在用户未输入 `/v1` 后缀时补 `/v1`；Anthropic 入口不自动补。Key 输入框留空表示继续使用本机环境 `OCT_API_KEY` 或已保存 Key；填入的 Key 只交给本机加密存储，不写入仓库、日志或文档示例。已有 Key 时留空不会清除它。

保存连接后必须通过 Pi 运行检查才进入下一步。运行检查只证明本机 Pi 与配置可继续，不把鉴权成功当成已经验证；没有可用 Key 时仍阻断。保存成功后 Desktop 把 Pi runtime 与显式模型身份写入 onboarding 检查点，随后步骤按该检查点恢复。

## 初始化与用户可见结果

第一条消息发送前，Renderer 读取最新 onboarding 快照并按持久检查点初始化。初始化只使用现有 Core 命令：

- 按 `firstPresentMember` 取成员列表中第一个未移除成员作为首个助手；不创建新队员。
- 将所选 Pi runtime、显式模型和安装提供的默认权限绑定到这个助手。
- 创建 Active Quick Chat「初次集结」，该助手是唯一成员和 Default Lead。
- 先提交真实 Camp 的 restorable location。
- 再通过 `beforeComplete` 按正常发送路径发出用户输入的第一条消息。
- 首条消息流程返回后才调用 `onboarding.complete` 完成 onboarding。

初始化分阶段持久化 command ID、版本与结果；崩溃或重开后重放同一命令，不刷新旧版本覆盖用户后来修改。没有预设团队复制计划，runtime copy list 持久为空。已完成或旧安装不会收到合成 onboarding Camp，也不会被补写身份。

## 语言与数据边界

界面语言与“设置 → 通用”共用偏好。引导文案按当前界面语言显示；用户输入、助手已保存资料、消息、Camp 标题和 Runtime 输出不随语言切换改写。创建开始时具体语言冻结在 provisioning checkpoint；恢复与重放使用冻结值。

仅当 completed onboarding 快照中的 `quickChatThreadId` 仍使用保存标题「初次集结」时，英文界面把该会话显示为 `First Chat`。这是显示投影，不写回 Core；重命名后显示用户保存的名字。

## 响应式与无障碍

- 最低验收尺寸为 `1040×700`；主操作、表单、助手卡和消息框必须可见或在明确局部滚动区内到达。
- Porcelain Day 与 Steel Night 共享结构和状态；主题切换不能丢失进度。
- 进度、保存错误和发送反馈使用可访问文本；主操作和返回支持键盘与可见焦点。
- `prefers-reduced-motion` 下停止装饰动画，但不隐藏状态。

## References

- [First-run Onboarding v7](../../contracts/first-run-onboarding-v7.md)
- [Desktop Bootstrap Shell](bootstrap-shell.md)
- [First-run Onboarding 架构](../../architecture/first-run-onboarding.md)
- [Camp 会话工作区](conversation-workspace.md)
- [Interface Language v2](../../contracts/interface-language-v2.md)
- [全局设计系统](../../../DESIGN.md)
