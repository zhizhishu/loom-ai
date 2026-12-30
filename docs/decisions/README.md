---
document_type: decision-governance
authority: current-decision-governance
last_updated: 2026-12-30
---

# 当前决策治理

## 文档模型

[CURRENT](CURRENT.md) 记录已拍板的取舍并按主题导航。[主题覆盖表](AUTHORITY-COVERAGE.md)指向负责定义行为的具体章节。核对实现和验收结果时，看代码、测试与[实施记录](../../LOOM-IMPLEMENTATION.md)。

## 决定准入

只记录同时满足三个条件的决定：改变成本高，单看代码或规范不明白原因，且在可行方案之间做过取舍。写清背景、选择、替代方案和后果。局部实现、任务步骤和测试进度留在各自的代码或记录里。

## 当前规范同步

改变行为时，在同一变更中更新对应正文和受影响的主题链接。变更取代旧决定时，直接更新原条目并说明取舍，不让两套默认做法并行。

- 组件职责与数据流见[架构](../architecture/README.md)，字段、错误、幂等与恢复见[合同](../contracts/README.md)。
- 术语见[领域词汇](../../CONTEXT.md)，交互见 [UI 规范](../ui/README.md)，操作步骤见[开发者指南](../development/README.md)。
- 涉及核心模型输入时，按[上下文变更治理](../development/model-context-change-governance.md)记录前后差异、revision 和开发者二次确认。

## 已退役的历史载体

`docs/versions/`、编号 ADR 和一次性迁移清单已退役。查旧决定按[退役登记](LEGACY-MAP.md)使用 Git 历史，不恢复旧目录或冻结链。

## 自动治理

| 用途 | 命令 | 覆盖范围 |
|---|---|---|
| 验证检查器 | `pnpm docs:test` | [正反例测试](../../scripts/lib/doc-decisions.test.mjs) |
| 本地检查 | `pnpm docs:check` | [文档结构](../../scripts/check-doc-version.mjs)与[决策治理](../../scripts/check-doc-decisions.mjs)：必需章节、当前决定与主题锚点、架构索引、上下文确认记录、活跃文档相对链接及退役载体 |
| 复现 CI 文档检查 | `pnpm docs:check:ci` | 同一组检查；`--require-base` 仅为兼容，`DOCS_BASE_REF` 只记录来源，不再比较历史正文 |

[CI](../../.github/workflows/ci.yml) 在文档范围内还运行文档与容器契约测试。检查器能验证链接和记录结构，不能判定取舍是否合理或功能是否通过验收。
