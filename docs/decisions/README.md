---
document_type: decision-governance
authority: current-decision-governance
last_updated: 2026-12-05
---

# 当前决策治理

本目录拥有"为什么当前边界是这样"的记录。它不拥有当前规范：语义分别由 [Architecture](../architecture/README.md)、[Contracts](../contracts/README.md)、[UI](../ui/README.md)、[Development](../development/README.md) 和 [`CONTEXT.md`](../../CONTEXT.md) 直接拥有。

## 文档模型

- 当前导航只有一份：[`CURRENT.md`](CURRENT.md)。它记录已拍板产品与治理决定，并把主题路由到当前权威。
- 主题到精确章节的权威路由只有一份：[`AUTHORITY-COVERAGE.md`](AUTHORITY-COVERAGE.md)。
- 旧版本与旧数字 ADR 的追溯方式只有一份：[`LEGACY-MAP.md`](LEGACY-MAP.md)。
- 不再按版本切分决策文件：没有 `docs/versions/<version>/decisions.md`，没有版本内决策 ID，也没有逐版本冻结的历史正文。
- 禁止新增或恢复 `ADR-NNNN` 编号、`docs/adr/<NNNN>-*.md`、`docs/versions/` 与一次性迁移清单；需要历史原文时按[退役登记](LEGACY-MAP.md)用 Git 历史核对。

## 决定准入

只有以下三项全部成立，才增加一条当前决定：

1. 改变成本较高：未来修改会产生明显的迁移、兼容、安全、数据、协议或组织成本；
2. 只看当前代码或规范无法理解为什么采用该方案；
3. 存在真实可行的替代方案，并因明确约束作出了取舍。

局部可逆实现、任务步骤、测试进度、发布清单、UI 微调、当前事实的重复描述，以及没有真实替代方案的结论不进入决定记录；它们分别留在代码、测试、当前 Contract、UI 或版本进度页。

## 当前规范同步

一项决定改变当前系统语义时，必须在同一变更中更新真正拥有该语义的当前权威：

- 组件职责、权威边界、数据/控制流与进程关系：`docs/architecture/`；
- 字段、状态、Envelope、错误、幂等、并发与恢复：`docs/contracts/`；
- 领域术语与概念边界：`CONTEXT.md`；
- Renderer/UX 合同：`docs/ui/`；
- 开发与运维规则：`docs/development/`。

决定记录只保留背景、最终选择、主要后果和真实替代方案，不复制完整字段表、SQL、状态机或测试矩阵；当前权威必须能在不读决定记录的情况下独立指导实现。新增或改变当前主题时，同时把该主题加入[当前主题覆盖](AUTHORITY-COVERAGE.md)并指向真实存在的权威章节。

## 已退役的历史载体

- `docs/versions/`：旧版本概览、实施计划、验收记录与版本内决策，已整体删除；不恢复、不重建、不重新索引。
- `docs/adr/<NNNN>-*.md`：旧数字 ADR；冻结体系已退役，仓库不再保存副本，原文只在不可变 Git 历史中可查。
- `docs/decisions/ADR-MIGRATION-MANIFEST.json`：一次性迁移清单，已删除；不再保存 hash、正文副本或逐 ADR 目标映射。
- `AUTHORITY-COVERAGE.md` 不再保存“每份旧 ADR 的规范内核”清单，只保存当前主题路由；旧 ID 到当前主题的对应关系是历史问题，用 Git 历史加本页规则判断。

退役载体一旦重新出现，文档门禁会失败。看到失败时删除该文件，不要放宽门禁或添加例外。

## 自动治理

```bash
pnpm docs:test    # 门禁自身的回归（正例 + 负例）
pnpm docs:check   # 结构门禁 + 决策治理门禁
pnpm docs:check:ci
```

- `node scripts/check-doc-version.mjs`：当前文档结构门禁。检查必需活跃文档存在且非空、恰有一个一级标题、必需章节与显式锚点齐备、`CURRENT.md` 的五个已拍板产品带活权威链接、`docs/README.md` 路由到决策目录，并拒绝 `docs/versions/`、迁移清单与编号 ADR 复活。
- `node scripts/check-doc-decisions.mjs`：决策治理门禁。检查当前主题覆盖的精确锚点、`docs/development/context-changes/*.md` 的当前模型上下文确认记录、包脚本与 `.github/workflows/ci.yml` 仍只调用一个统一文档门禁（CI 只需调用 `docs:check:ci`），并校验活跃文档（`README.md`、`CONTEXT.md`、`LOOM-IMPLEMENTATION.md`、`docs/` 排除 `docs/loom/archive/`、加 `skills/`）中的全部相对 Markdown 链接与 fragment。
- 上下文确认记录必须声明 `document_type: model-context-change`、数值 `revision`、与 `revision` 相等的 `confirmed_revision`、`confirmation_status: confirmed`、真实 `confirmed_by` 与 ISO `confirmed_at`，并包含有实质内容的 `## 变更前`、`## 变更后`、`## 明确不变`、`## 二次确认`、`## 验证`。未确认提案可以编辑，但不得作为已跟踪记录入库；目录不存在或为空时该项通过（fail-closed：已跟踪的记录必须是已确认的当前 revision）。
- `--require-base` 仍被接受（CI 与本地都可带）；逐版本 diff 冻结已退役，`DOCS_BASE_REF` 只作为来源记录，不校验、不解析、不需要 Git 查询，填什么值都只原样记录。
- 门禁只读取 Git 跟踪的活跃文档，并对链接目标做有界存在性检查；不扫描未跟踪目录。

语义准入、决定是否值得记录、权威章节是否真的完整，仍由人工评审负责；关键词或行数启发式不能替代评审。
