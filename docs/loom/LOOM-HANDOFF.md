# LOOM 历史施工记录

> 本文为 **2026 年 11–12 月历史施工记录，非现行开发、授权或合并规则**。已拍板的产品与治理决定以 [../decisions/CURRENT.md](../decisions/CURRENT.md) 为准，现行架构见 [LOOM-ARCHITECTURE.md](LOOM-ARCHITECTURE.md)。

[LOOM-IMPLEMENTATION.md](../../LOOM-IMPLEMENTATION.md) 保留了截至 2026 年 12 月初的阶段实测。按[验收标准](LOOM-ACCEPTANCE.md)核对当前行为与验收结果时，以目标提交的代码、测试、现行契约文档及 GitHub Actions 构建回执为准。

## 11 月 18 日：首批回执与缺口

- L1、L6 验证了安装、启动、HTTP 和登录。L3 覆盖了 DSH Skill 调用、Hook 调用与拒绝；L11 覆盖了 Pi Skill 和 Rule 的正反例。
- L2 的 Pi Purge 场景通过，但 `exactCopyMet` 为 `false`。L5 电脑控制测试使用合成帧（`synthetic_frame=true`）。L9 能力矩阵的 16 格中有 7 格取得正向回执。
- r9 记录到一次写入比认领早 6.031 秒。恢复对账尚缺故障注入，记忆隔离尚未覆盖工作区，Owner 尚未签收。

这批结果解释了当时 P0–P6 的安排：先处理认领与写入顺序，再核对 DSH 原生 Hook、cospan 派工、Mikka 群聊路由、PiBot 能力与记忆隔离、Pi Purge 和设备控制。阶段编号表示当时的计划，不表示通过验收。

## 11 月 18–19 日：Linux 容器回归

当时的 `loom-core` 基线有 634 项通过、4 项失败、1 项忽略。进程组测试的一处失败与容器缺少 init 有关；另三处数据库准入失败源于 SQLite 在 root 下更新旁路文件的 `ctime`，触发了文件身份复核。

启用容器 init，并在 Unix 准入复核中排除仅 `ctime` 变化的情况后，Linux 复测为 639 项通过、0 项失败、1 项忽略。11 月 19 日的 Windows 数据库准入专项测试为 13 项通过，未覆盖全量回归。

## 12 月初：四端验证

当时的隔离验证覆盖 Pi、Codex、DSH 和 Claude Code。旧记录中的开发容器和 Colab 是当时的测试环境；现行平台准入与编测分工见 [D1、D5](../decisions/CURRENT.md#decided-products)。
