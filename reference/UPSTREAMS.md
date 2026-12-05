# Reference upstream inventory

本表记录迁移后的 `reference/` 布局；采集时来源为 `_artifacts/reference-repos/`。SHA、branch 与许可证证据均来自迁移前磁盘快照。

仅核实本机磁盘，不 fetch/pull、不回退 HEAD。许可证列表示本机 LICENSE 声明，不把本地许可说明当成远端版权授权证明；不代表历史快照或全部第三方依赖采用相同许可证。

| Destination (repo-relative) | Remote from .git/config | HEAD | Branch | Local license evidence |
| --- | --- | --- | --- | --- |
| `reference/agent-purge-current` | origin: https://github.com/ZiChuanLan/agent-purge.git | `3286796669ea31c7da7fe30b005ea7769a8e2136` | `main` | `LICENSE:1` MIT |
| `reference/agenteam` | origin: https://github.com/Stonewuu/agenteam.git | `11199cc48fbdefd9be7d316f2a780f7bbed95845` | `main` | **UNRESOLVED LICENSE PROVENANCE** — historical record: Apache-2.0; local `LICENSE:1` says MIT; local note is not verified upstream authorization |
| `reference/cospan` | origin: https://github.com/keli-wen/cospan.git | `565db030cdace12b9633aba8358ea329a022abf9` | `master` | `LICENSE:1` MIT |
| `reference/deepseek-harness` | origin: https://github.com/deepseek-ai/deepseek-harness.git | `3a3519f292c0a15a2567c56c48adc314d8177cbf` | `master` | `LICENSE:1` MIT |
| `reference/deskfleet` | origin: https://github.com/yet-another-ai/deskfleet.git | `fdc5d02476133b7b29f10f67aef8d7801e24dc5d` | `main` | **UNRESOLVED LICENSE PROVENANCE** — historical record: Apache-2.0; local `LICENSE:1` says MIT; local note is not verified upstream authorization |
| `reference/magpie` | origin: https://github.com/yetone/magpie.git | `64a918ead5454c34df56be80ffd0e172551d7246` | `main` | `LICENSE:1` MIT; local LICENSE-UPSTREAM-NOTE.md present |
| `reference/mikka-current` | origin: https://github.com/alexj11324/Mikka.git | `a7d2d4c8932a09993ccf1daa88065df73b000746` | `main` | `LICENSE:1` MIT; local LICENSE-UPSTREAM-NOTE.md present |
| `reference/mindfs-current` | origin: https://github.com/a9gent/mindfs.git | `2a83561510cfb870648c6269fd0059471ac31571` | `main` | `LICENSE:1` MIT; local LICENSE-UPSTREAM-NOTE.md present |
| `reference/movo` | origin: https://github.com/himovo/movo.git | `88407825671c8b7784b75fb1397ccd7e8ca68531` | `main` | **UNRESOLVED LICENSE PROVENANCE** — historical record: MOVO Community License; local `LICENSE:1` says MIT; local note is not verified upstream authorization |
| `reference/pi-purge-current` | origin: https://github.com/ZiChuanLan/pi-purge.git | `d0196ccfd773b0ed342bd2f25372aff65f1a4a53` | `main` | `LICENSE:1` MIT |
| `reference/rakazo` | **None configured** (rakazo local snapshot; LICENSE-UPSTREAM-NOTE.md:3 names https://github.com/elie222/rakazo, not a configured remote) | `b6b3ec69b6dd5b1711437d86527082353c987982` | `main` | `LICENSE:1` MIT; local LICENSE-UPSTREAM-NOTE.md present |
| `reference/rokbot` | origin: https://github.com/hongfaqiu/rokbot.git | `f54f613c13bdc2fe56c1d191f7e025ee89926981` | `main` | `LICENSE:1` MIT; local LICENSE-UPSTREAM-NOTE.md present |
| `reference/ufo-galaxy` | origin: https://github.com/microsoft/UFO.git | `eae3c0a8d168c47cb10df0652e293e092eda1078` | `main` | `LICENSE:3` MIT |

## External ../_references/

外部目录存在，未迁移、未修改；条目：`INDEX.md`, `accp`, `archify`, `codeg`, `codex-custom-subagents`, `loom-plan-b`, `mindfs`, `mindkit-knowledge`, `neural-creator-dashboard-learning`, `notes`, `open-bot-avatar-learning`, `pi-agent`, `pi-desktop`, `pi-installed-0.85.1`, `pi-mcp-adapter`, `pi-plugin-session-orchestrator`, `pi-skill`, `pibot`, `rakazo`, `rovai-ai`, `sub-agents-skills`.

`pi-agent`, `pibot`, `accp`, `rovai-ai` 均仍在外部目录。`../_references/cospan` 不存在；实际 cospan 位于 `_artifacts/reference-repos/cospan`，本包修正到 `reference/cospan`。

`docs/loom/LOOM-V2-REFERENCE-LOCK.md` 的 cospan 条目实测在 **23** 行（任务给定 22 行为 ROVAI）。仅修路径，不改历史 SHA；本表记录当前 HEAD。

全部 13 个目录须原样重命名搬移，包括各自 `.git/`；不重新 clone、不把嵌套仓 add 成主仓 gitlink。只有本表进入主仓跟踪：执行包使用 `git add -f -- reference/UPSTREAMS.md`，因为本地 `/reference/` 已被忽略；镜像目录保持本地 exclude。
