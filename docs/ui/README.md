---
document_type: ui-style-index
authority: renderer-ui-routing
status: accepted
design_direction: loom-native-material
target_version: cross-version
last_updated: 2026-11-30
---

# LOOM UI 规范与历史组件导航

**当前默认界面**是 `apps/desktop/src/renderer/src/loom-native/` 独立组件树。Mikka/PiBot 方向已由用户选择；`native.css` + `product.css` 拥有新界面样式，根 `DESIGN.md` 拥有视觉原则。不得把以下历史 Rovai 页面/样式重新包进新工作台。

当前用户级资料与能力、群聊、工作位置、权限及事实图接口见 [产品接口](../loom/archive/plans-2026-11-18/productization-interfaces-2026-11-13.md)，阶段验收见 [实施与交接](../../LOOM-IMPLEMENTATION.md)。底层数据、审批、冻结与原生运行语义仍遵循 Core 合同；旧 UI 文档保留其数据/交互参考，不代表新界面已覆盖所有旧页面。

## 界面双语与 E3 选择器规则

- App 自有的导航、按钮、说明、状态、错误和可访问名称都必须走 `UiText` / `useUiText` / `uiAttribute` 翻译路径；用户数据、已保存身份、消息、路径、命令、模型名和 Runtime 输出保留原字节，不进翻译表。
- 中文源字符串同时是翻译 key。新增英文只向 `locales/en.json` 追加新 key；不得修改或删除既有全局 key，尤其不要为了区分入口而改写 `工作目录`、`对话` 等已在多处使用的键。需要不同英文时用调用侧显式映射，不能伪造新的中文文案。
- 动态文案继续用 `{0}` 占位符格式化；`translateUi` 会对 key 做 trim 查找但保留原字符串首尾空白，测试和补 key 时按这个语义核对。
- E3 / 页面级验收选择器优先使用稳定的 `data-testid`；图标按钮可补 `data-icon`。这些属性只作测试定位，不得参与业务分支、样式状态或用户可见行为。
- 合并前检查 `en.json` 是否重复新增主线已有 key；同键必须复用主线译文，不能在不同候选分支各写一份。

## 历史 Rovai 组件规范


先读根目录 [DESIGN.md](../../DESIGN.md)，再按目标读取以下最小文档集。
五套配色共享组件、交互和状态；全局规则不在页面文档中重复。

## 主题

- [主题注册、偏好解析与新增流程](themes/README.md)
- [Porcelain Day](themes/porcelain-day.md)、[Steel Night](themes/steel-night.md)
- [晨雾](themes/horizon.md)、[朝霞](themes/classic-red.md)、[绯夜](themes/ember.md)
- [新主题模板](themes/_template.md)

完整色值归主题合同与生产 Token block；组件使用语义 Token，不按主题分叉业务结构。

## 复杂组件

从[组件索引](components/README.md)读取目标合同：App Shell、会话、文件预览、Team、使命、
Automation、队员、设置能力、Mention、提醒、渠道与首次训练。
基础 Button、Input、Dialog、Popover 直接遵循 `DESIGN.md`。

## 页面局部 Brief

- [队员工作区](../../apps/desktop/.impeccable/surfaces/member-workspace.md)
- [记忆工作区](../../apps/desktop/.impeccable/surfaces/memory-workspace.md)
- [设置工作区](../../apps/desktop/.impeccable/surfaces/settings-workspace.md)
- [运行监控](../../apps/desktop/.impeccable/surfaces/runtime-monitoring.md)
- [新对话 Dialog](../../apps/desktop/.impeccable/surfaces/new-conversation-dialog.md)

Brief 只补充页面信息优先级、构图与局部约束。没有匹配 brief 时读取现有组件与测试，不创建空占位。

## Web、Mobile 与平台

- [Web 连接恢复](host-web-connection-recovery.md)
- [远程连接设置](host-remote-connection.md)
- [Desktop/Web 对照与验收](host-web-parity.md)
- [Mobile WebUI](host-web-mobile.md)
- [Windows 展示与交互差异](windows-interaction-delta.md)

平台规则只拥有窗口、输入、系统主题和本机能力差异，不建立另一套产品结构。

## QA 与工作流

- [全部配色覆盖矩阵](qa/theme-matrix.md)
- [无障碍基线](qa/accessibility.md)
- [桌面 UI 验收](../development/ui-acceptance.md)
- [Coding Agent UI 与设计文档工作流](../development/coding-agent-impeccable-ui-workflow.md)

修改 UI 后按[最小验证矩阵](../development/local-workflow.md#最小验证矩阵)执行检查。
原型按[本地原型规则](../README.md#本地原型)保存；不能替代生产组件验收。

## 权威边界

- Architecture / Contract 拥有领域、权限、持久化、Runtime 与恢复语义；从[当前决定路由](../decisions/CURRENT.md)进入。
- 版本范围、进度和实施证据的原版本索引已退役，只能从 Git 历史取得；当前入口见[当前决定导航](../decisions/CURRENT.md)。Version Decisions 保存决定理由。
- `DESIGN.md` 拥有全局设计；主题合同拥有完整 Token；组件合同拥有复杂交互；brief 拥有局部构图。
- 代码与测试证明实现。发现文档—实现漂移时指出双方与本次修复范围；`accepted` 不代表已完成验收。

## Runtime 平台路由

Runtime 入口消费 Core 的[平台准入](../contracts/runtime-platform-admission-v2.md)与[产品范围](../architecture/runtime-catalog-boundaries.md)。
Command Code 在 macOS Apple Silicon、Intel、Windows x64 与 Linux x64 沿现有 Preview 开放；
设置、引导、队员选择和 CLI 使用同一准入。正常状态不增加实验标签，检查详情保留完整资格记录未齐备的说明。
