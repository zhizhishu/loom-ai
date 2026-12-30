---
document_type: development-workflow
authority: local-coding-agent-tooling-and-ui-document-routing
last_updated: 2026-12-30
---

# Coding Agent UI 与设计文档工作流

从 [DESIGN.md](../../DESIGN.md) 和 [UI 索引](../ui/README.md) 找目标组件、主题和页面 brief，对照实际组件、CSS、Token 与测试。沿用已确认的设计，只有用户明确要求重设计时才更换方向。

## 内容归属

| 要改的内容 | 更新位置 |
|---|---|
| 产品用途与品牌、领域术语 | [产品目标](../../PRODUCT.md) · [术语表](../../CONTEXT.md) |
| 全局视觉、布局、通用控件 | [设计系统](../../DESIGN.md) |
| 配色注册、明暗模式、完整 Token | [主题](../ui/themes/README.md) |
| 复杂组件的结构、状态与交互 | [组件合同](../ui/components/README.md) |
| 页面信息优先级、构图与局部约束 | [页面 brief](../ui/README.md#页面局部-brief) |
| 领域、权限、持久化与 Runtime 语义 | [当前规范主题导航](../decisions/CURRENT.md#当前规范主题导航) |

全局规则只写一次，页面链接到正文，只补充局部差异、错误恢复与交互约束。主题共用组件树与状态，`system` 只解析偏好。需要长期维护局部策略时再建 brief，保留 `version`、`slug`、`primary_target` 和 `related_targets`，对应实际组件路径。

## Impeccable 本地工具

Impeccable 可选。使用当前 Agent 已发现的 Skill，或直接读已安装的 `SKILL.md` 和相关参考；按说明加载一次目标上下文。工具建议不覆盖已确认的设计。

- 需要安装 Skill 时核对来源、版本和实际使用的 Provider；未经明确授权不安装或启用 Hook、Plugin。
- 第三方工具、缓存、评审结果和生成稿保留在本地，不自动启用 `design.json`。Provider 适配文件只补充装载方式。

## 验证与交付

文档改动按[文档检查](../decisions/README.md#自动治理)验证。修改 UI 时按 [QA 与工作流](../ui/README.md#qa-与工作流)选取主题、键盘、缩放和无障碍用例；启动真实 App 或 Runtime 前确认[数据隔离](local-workflow.md#四个运行通道)。报告实际验证结果与未完成项，文档修订不算界面修复。
