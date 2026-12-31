---
document_type: development-index
authority: development-routing
last_updated: 2026-12-30
---

# LOOM 开发者指南

## 快速开始

按[环境要求](environment.md)准备工具。在开发机的仓库根目录运行：

```bash
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 构建执行页和 Debug 二进制，再通过[桌面启动器](../../scripts/dev-desktop.mjs)启动 Electron。只重建 Debug Core 用 `pnpm core:build:debug`。独立 Host/Web 见 [Server 开发预览](server-preview.md)。

开发、打包验收与测试不能共享日常 `userData`、Skill Library 或 MCP 配置。使用[隔离启动流程](local-workflow.md#四个运行通道)，不要直接运行 `electron-vite dev` 或把 `dist/` 当作安装位置。

为 durable Task 创建或复用隔离目录时，同时阅读
[Git Worktree 生命周期与清理](worktrees.md)。LOOM 的 Rust、Electron 和打包生成物会让每个
活跃 worktree 占用数 GiB；Task 已合入或明确放弃后，清理 worktree 是同一次任务收口的一部分，
不能无限期留待以后处理。

代码 Push 流程统一走 PR，参考：[本地开发提交与主线合入流程](local-workflow.md#代码-push-流程)。

## 日常验证

按[最小验证矩阵](local-workflow.md#最小验证矩阵)选择范围。命令定义见 [package.json](../../package.json)，自动检查及触发条件见 [CI](../../.github/workflows/ci.yml)。

| 改动 | 验证入口 |
|---|---|
| 文档 | [文档检查与 CI 命令](../decisions/README.md#自动治理) |
| TypeScript、共享逻辑 | `pnpm typecheck`、`pnpm test`；桌面构建或跨边界改动加 `pnpm build:desktop` |
| Rust | [模块定向测试](testing.md#日常-commit-验证)；PR 集成用 `pnpm test:rust:pr`，扩展与慢速用例见[测试分层](testing.md#rust-执行层级与默认预算) |
| Preload 与 Renderer 通信 | `pnpm test:desktop-bridge`，见 [Electron 隔离世界回归](testing.md#electron-隔离世界回归) |
| Windows 关窗与托盘 | `pnpm test:windows-close`；非 Windows 主机只证明控制流，真机交互见 [Windows 验收](ui-acceptance.md#windows-验收入口) |
| 更新页与双语发布说明 | `pnpm test:release-notes-ui`；`LOOM_KEEP_RELEASE_NOTES_FIXTURE=1` 保留截图 |
| 记忆新增、修订与重开 | 先构建 Web/Host，再运行 `pnpm test:memory-web-ui`；隔离打包 App 的持久化与复核设置用 `pnpm accept:memory-ui` |
| 其他界面与交互 | [桌面 UI 验收](ui-acceptance.md) · [主题矩阵](../ui/qa/theme-matrix.md) |

修改 macOS 独立关窗 Draft fence 时运行 `pnpm test:window-close`：隔离 Electron 验证等待准备、失败重试、关窗不退出
及重新开窗，不启动 Core 或 Runtime；该项属于 `test:desktop:integration`，headless Linux 使用 `xvfb-run -a`。

真实 Runtime Smoke、完整 macOS 打包、Windows 打包/安装和 UI 截图验收耗时更长，且部分命令会调用上游
模型。它们保持独立，不进入普通 commit 门禁；运行前先阅读对应文档。

## 按任务阅读

| 任务 | 文档 |
| --- | --- |
| 配置和验收钉钉 Web Session 渠道 | [隔离与验收前置](local-workflow.md#钉钉-web-session-验收前置) |
| 创建、复用、交接、合入或清理 Git worktree | [Git Worktree 生命周期与清理](worktrees.md) |
| 接入 Agent、验证平台支持 | [Runtime 接入](runtime-integration-checklist.md) · [兼容性实测](../runtime-compatibility.md) |
| 新增、合并或退役测试，选择 Smoke 范围 | [测试与 Smoke Test](testing.md) |
| 修改模型输入、Skill 或评测 | [核心上下文变更与确认](model-context-change-governance.md) · [Skill 编写](skill-authoring.md) · [双轨评测](evaluation.md) |
| 构建 Release Core、App、DMG，检查签名 | [macOS 构建与打包](packaging.md) |
| 构建或验收 Windows x64 sidecar、NSIS 与签名 | [Windows x64 构建、打包与发布](packaging-windows.md) |
| 维护设计规则或页面 brief | [UI 与设计文档工作流](coding-agent-impeccable-ui-workflow.md) |
| 排查启动、测试、签名或磁盘问题 | [常见问题排查](troubleshooting.md) |

## 个人版备份与全新重装

业务导出只覆盖声明的业务范围，诊断导出也不能恢复业务数据。完整备份时：

1. 确认实例的实际数据目录。Windows 默认 `%LOCALAPPDATA%\LOOM`（含 `Core` 与 `Electron`），显式 `--user-data-dir` 优先；其他桌面平台查看 Electron `userData`，服务器查看 `--data-dir`。
2. 退出桌面应用及托盘，停止对应 Host/Core，再复制整个目录（包括 WAL）。目录外的 `runtime-files`、Skill Library、源附件、用户项目及 AI 引擎原生凭据单独保留。备份含私密数据，不上传仓库或诊断。
3. 保留原备份后全新安装。仅在数据契约相同、写入进程全部停止且原路径、权限与目录身份均满足要求时恢复。准入失败就停止，不改写标记或用旧版本强开；不承诺跨机器搬迁、原地升级或跨版本迁移。

## 生成目录

以下目录由安装、开发或打包过程生成，不应提交：

| 路径 | 内容 |
| --- | --- |
| `node_modules/` | pnpm 安装依赖 |
| `target/` | Rust Debug/Test/Release 构建结果与增量编译缓存 |
| `resources/bin/` | 复制后供 Electron 使用的 Rust Core 与 Agent CLI |
| `out/` | Electron Vite 构建结果 |
| `dist/` | macOS App/DMG、Windows unpacked/NSIS package、verifier 与安装验收输出 |

不同 worktree 默认各自拥有这些生成目录。开发工作已完成时，应按
[Worktree 清理流程](worktrees.md#工作收口与安全清理)删除整个 worktree；仍在开发的 worktree
若只需处理 Rust 缓存异常，则按[常见问题排查](troubleshooting.md#target-占用异常增长或磁盘不足)
选择性清理，不把每日 `cargo clean` 当作常规维护。

Camp、运行、事件和审批数据位于 Electron `userData`。诊断中心和 v5 导出不再显示或输出绝对
`userData` / SQLite 路径；需要制作数据库副本时，应从已退出的隔离验收环境或 Electron 开发日志取得精确位置，
不根据文档推测。
