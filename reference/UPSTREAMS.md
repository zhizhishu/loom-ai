# Reference upstream inventory

本表记录迁移后的 `reference/` 布局；采集时来源为 `_artifacts/reference-repos/`，迁移后同址于 `reference/`。SHA、branch 与许可证均取自本机磁盘当前 HEAD。

仅核实本机磁盘，不 fetch/pull、不回退 HEAD。许可证一列以本机 `LICENSE` 首行为准：**13 个目录全部 MIT**（`ufo-galaxy` 为 Microsoft 版式，正文是 MIT）。第三方依赖各自的条款见各仓 `THIRD_PARTY*` / `licenses/` 台账。

| Destination (repo-relative) | Remote from .git/config | HEAD | Branch | Local license evidence |
| --- | --- | --- | --- | --- |
| `reference/agent-purge-current` | origin: https://github.com/ZiChuanLan/agent-purge.git | `11125a04a40ca1151651bb84bd095719317d0282` | `main` | `LICENSE:1` MIT |
| `reference/agenteam` | origin: **None configured** | `96b4eab017980b100175e94989879c88b61c8071` | `main` | `LICENSE:1` MIT |
| `reference/cospan` | origin: https://github.com/keli-wen/cospan.git | `7775cf2dfba5d08f893cd7ddbee83c1ad3b0f6cd` | `master` | `LICENSE:1` MIT |
| `reference/deepseek-harness` | origin: https://github.com/deepseek-ai/deepseek-harness.git | `2684f81fa65183cb07ac1b526359365a20a37def` | `master` | `LICENSE:1` MIT |
| `reference/deskfleet` | origin: https://github.com/yet-another-ai/deskfleet.git | `e80b6eaaa113909380298cd070c1aa0e474ab321` | `main` | `LICENSE:1` MIT |
| `reference/magpie` | origin: https://github.com/yetone/magpie.git | `985846fe9f306b6ba0a87713c44cd272507f6def` | `main` | `LICENSE:1` MIT |
| `reference/mikka-current` | origin: https://github.com/alexj11324/Mikka.git | `d7d66e0a6126c238cc51c812ea7ab8b35a437eab` | `main` | `LICENSE:1` MIT |
| `reference/mindfs-current` | origin: https://github.com/a9gent/mindfs.git | `199a99fb793b55b33f6c85ee7708c6cd25ea6b05` | `main` | `LICENSE:1` MIT |
| `reference/movo` | origin: https://github.com/himovo/movo.git | `dc2ca9da66dc8c0c670bb56671ff426fd3f2dfe8` | `main` | `LICENSE:1` MIT |
| `reference/pi-purge-current` | origin: https://github.com/ZiChuanLan/pi-purge.git | `fb7527f6fc9a862f3c755f33bebe386d04bb4924` | `main` | `LICENSE:1` MIT |
| `reference/rakazo` | origin: **None configured** | `954e7cf1c237f2c27f67061989e6d3041ba88dd4` | `main` | `LICENSE:1` MIT |
| `reference/rokbot` | origin: https://github.com/hongfaqiu/rokbot.git | `f51089db92907cf7c000b7deaeb55486fc3d2f10` | `main` | `LICENSE:1` MIT |
| `reference/ufo-galaxy` | origin: https://github.com/microsoft/UFO.git | `01fdaac4269837d84e2c02f1688de90e2a6a3c0e` | `main` | `LICENSE:1` MIT |

### Muse 系列专题参考（2026-12-22 新增分类）

| Destination (repo-relative) | 分类定位 | Remote from .git/config | HEAD | Branch | Local license evidence |
| --- | --- | --- | --- | --- | --- |
| `reference/open-muse` | **前端交互 & 审批/文件预览（优先直接借鉴）**：React 审批卡（`Cards.tsx`）、文件预览（`FileViewer.tsx`）、Library 实时 HTML 缩略卡（`LibraryScreen.tsx`）、Sentinel 权限模型、PWA/Android 桥 | origin: https://github.com/OpenMuseAgent/OpenMuse.git | `76b71309f49e5055d216cc57e41a68ae660e3190` | `main` | `LICENSE:1` MIT |
| `reference/muse-agent` | **桌面 CUA & 多智能体/MCP 参考**：多智能体编排（`muse_master_brain.py`）、桌面端 Computer-Use（`tools.py`）、MCP 运行时、Android 伴侣桥接 | origin: https://github.com/raghavkhandal72-coder/muse-agent.git | `a54ba9a3b57b861b3d683e01c9adc7602ccaa479` | `main` | `LICENSE:1` MIT |
| `reference/muse-gadget-everywhere` | **设备端协议 & 伴侣终端参考**：Command Catalog、配对传输层、卡片展示/唤醒/语音终端（Apache-2.0，若移植代码须保留 `NOTICE`） | origin: https://github.com/hypery11/muse-gadget-everywhere.git | `6244fb4141e6f47701b5ef3ec057d952385d089b` | `main` | `LICENSE:1` Apache-2.0 |

## External ../_references/

外部目录存在，未迁移、未修改；条目：`INDEX.md`, `accp`, `archify`, `codeg`, `codex-custom-subagents`, `loom-plan-b`, `mindfs`, `mindkit-knowledge`, `neural-creator-dashboard-learning`, `notes`, `open-bot-avatar-learning`, `pi-agent`, `pi-desktop`, `pi-installed-0.85.1`, `pi-mcp-adapter`, `pi-plugin-session-orchestrator`, `pi-skill`, `pibot`, `rakazo`, `rovai-ai`, `sub-agents-skills`.

`pi-agent`, `pibot`, `accp`, `rovai-ai` 均仍在外部目录。`../_references/cospan` 不存在；实际 cospan 位于 `_artifacts/reference-repos/cospan`，本包修正到 `reference/cospan`。

`docs/loom/LOOM-V2-REFERENCE-LOCK.md` 的 cospan 条目实测在 **23** 行（任务给定 22 行为 ROVAI）。仅修路径，不改历史 SHA；本表记录当前 HEAD。

全部 13 个目录须原样重命名搬移，包括各自 `.git/`；不重新 clone、不把嵌套仓 add 成主仓 gitlink。只有本表进入主仓跟踪：执行包使用 `git add -f -- reference/UPSTREAMS.md`，因为本地 `/reference/` 已被忽略；镜像目录保持本地 exclude。
