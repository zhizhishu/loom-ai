---
document_type: legacy-decision-map
authority: retired-decision-traceability
last_updated: 2026-12-05
---

# 旧决定退役登记

数字 ADR 与版本决定系统已整体退役（2026-12-05）。本页只告诉你在哪里查旧内容、当前语义去哪里找，不再保存旧正文，也不维护旧 ID 到文件的映射表。

## 退役与 Git 历史

`docs/versions` 目录与版本内 `decisions.md` 已删除。旧 220 条数字 ADR 的**冻结体系已正式退役**：正文不再作为持续治理对象维护，不再随仓库分发，也不再冻结、比对或按版本校验；历史原文只作为不可变的 Git 历史存在（旧迁移基线 `a987bef9…` 及更早提交）。仓库不再提供旧版本的概览、实施计划或迁移清单副本，也不承诺旧 GitHub URL 仍然可用。

需要旧原文时，用 Git 历史按路径回溯，不要重建这些目录：

```bash
git log --oneline -- docs/versions          # 某个旧版本的全部变更
git log --oneline -- docs/adr               # 旧数字 ADR 的全部变更
git log -- docs/versions/v1.72/decisions.md # 单个文件的完整历史
git show <commit>:docs/adr/0087-core-owned-durable-in-app-notification-inbox.md
```

当前语义与理由的查找顺序：

1. 当前主题到精确权威章节：[当前主题覆盖](AUTHORITY-COVERAGE.md)。
2. 已拍板产品与治理决定、当前权威集合：[当前规范与已决策产品导航](CURRENT.md)。
3. 决策准入、当前规范同步与自动门禁：[当前决策治理](README.md)。
4. 已退役载体（`docs/versions`、`docs/adr/<NNNN>-*.md`、一次性迁移清单）不得恢复；门禁会直接拒绝复活。

旧决定只作为历史解释。引用历史理由时写文本 ID（例如“旧 ADR-0087”“旧 V1.72-D68”），不要生成链接；当前实现状态仍必须由代码、Migration、测试和验收证据证明。
