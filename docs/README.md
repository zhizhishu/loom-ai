---
document_type: documentation-index
authority: documentation-routing
last_updated: 2026-12-30
---

# LOOM 文档导航

## 从这里开始

| 你想做什么 | 入口 |
|---|---|
| 安装、配置队员、完成第一次任务 | [用户指南](guides/README.md) · [安装](guides/installation.md) · [操作](guides/operations.md) |
| 在服务器上运行 LOOM | [容器部署](../docker/README.md#run) · [Linux 安装与远程访问](guides/server-access.md) |
| 了解产品与界面 | [产品目标](../PRODUCT.md) · [产品展示](product-showcase.md) · [设计系统](../DESIGN.md) |
| 从源码开始开发 | [环境准备](development/environment.md) · [快速开始](development/README.md#快速开始) · [排障](development/troubleshooting.md) |
| 了解系统如何工作 | [系统图解](architecture/system-views.md) · [LOOM 架构](loom/LOOM-ARCHITECTURE.md) |
| 核对交付结果 | [验收标准](loom/LOOM-ACCEPTANCE.md) · [实施记录与未通过项](../LOOM-IMPLEMENTATION.md) |

## 按主题查规范

从[当前规范主题导航](decisions/CURRENT.md#当前规范主题导航)找具体功能对应的架构、合同和界面。需要精确到章节时查[主题覆盖表](decisions/AUTHORITY-COVERAGE.md)。

| 问题 | 详细资料 |
|---|---|
| 组件如何协作，哪些边界不能跨越？ | [架构索引](architecture/README.md) · [基础不变量](architecture/foundational-invariants.md) |
| 字段、错误、幂等和兼容语义是什么？ | [接口合同](contracts/README.md) · [领域术语](../CONTEXT.md) · [User](contracts/user-naming-v1.md) · [Thread](contracts/thread-naming-v1.md) |
| 如何修改界面、主题或交互？ | [UI 规范](ui/README.md) · [桌面验收](development/ui-acceptance.md) |
| 某个 Agent 在目标平台上能做什么？ | [兼容性实测](runtime-compatibility.md) · [接入与准入](development/runtime-integration-checklist.md) · [活动映射](runtime-activity/README.md) |
| 如何改模型输入、Skill 或评测？ | [模型上下文变更与确认](development/model-context-change-governance.md) · [Skill 编写](development/skill-authoring.md) · [双轨评测](development/evaluation.md) |
| 本地运行、测试、Smoke Test 或 macOS 构建 | [开发者指南](development/README.md) |
| 创建、复用、交接或清理开发用 Git worktree | [Git Worktree 生命周期与清理](development/worktrees.md) |

## 权威性与冲突处理

[当前决定](decisions/CURRENT.md)解释取舍，[决策治理](decisions/README.md)说明何时更新。决定或合同被接受不等于已经实现；核实行为时看目标提交的代码、测试与实测回执。若与规范冲突，指出差异位置和缺失的证据。

[研究](research/README.md)和[事故复盘](postmortems/README.md)保留当时的证据与背景。旧版本和编号 ADR 从 [Git 历史](decisions/LEGACY-MAP.md)追溯。

<details>
<summary>V2 计划与历史入口</summary>

> **LOOM V2 下一代开发线**：从 [LOOM 文档导航](loom/README.md) 查找唯一的产品、UI、接口、参考项目与历史入口；当前实际验收及未通过门槛只看 [LOOM-IMPLEMENTATION.md](../LOOM-IMPLEMENTATION.md)。用户选定的品牌与三栏 UI 属于 [DESIGN.md](../DESIGN.md)，勿把过时的交接文件当成新命令。历史版本目录与 ADR 冻结链已退役；现行产品决定由 [CURRENT](decisions/CURRENT.md) 管理，实施状态必须有独立证据。

</details>

### 本地原型

`docs/prototypes/` 是 Git 忽略的本机评审素材，不随仓库分发，构建、测试和现行文档不能依赖它。已确认的交互与验收结论分别放在 UI 规范和验收记录中。历史原型链接指向当时的固定提交。
