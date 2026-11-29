# LOOM 落地交接书：Win11 安装 → bero 收尾 → 云端远程 → 助手注入（2026-10-29）

> 配套验收书：`acceptance-win11-remote-2026-10-29.md`。主助手按本书派工，按验收书判。

## 0. 现状（2026-10-29 只读取证）
- 仓库 `zhizhishu/loom-ai`，`main` = `897af63`，工作区干净，== origin/main；CI run 40857366600 绿
- LOOM 第一～四轮闭环；schema 174；8 张 loom 表；web 准入 10 个 LOOM 操作
- Windows 打包机制来自上游 v1.15（`docs/development/packaging-windows.md`，status `implemented-pending-release-qualification`）；本 fork 的 `windows-package.yml` **从未运行**
- 上游未验：Windows 11 client OS、Authenticode 签名；对外口径只能是 `Windows x64 Preview — unsigned`
- 本机 Windows 编不了 Rust；cargo 构建与测试在 bero 上跑；Windows 安装包只能在 GitHub `windows-2022` 上编
- skill 按队员注入已是现成功能（`member_toolbox_skill`）；按队员管理 hook / MCP 未确认；仓库内没有远程隧道

## 1. 总原则
- 产品形态：Win11 桌面客户端是本体，云端只做控制面
- 证据 = 命令 + commit + 原始输出尾部 + 时间（CST）；工兵自报不算
- 红线：不碰上游 murray17/rovai-ai；不对公网裸开端口；验收不指向日常 userData；skill-cli 不许 `git add -A`

## 2. 阶段 1：GitHub 出安装包（今天）
1. 确认 `main` == `origin/main`、工作区干净、最新 CI 绿
2. `gh workflow run windows-package.yml --ref main -R zhizhishu/loom-ai`
3. 运行结束后 `gh run download <run-id>`，取 `Rovai-AI-<version>-x64.exe`
4. 失败：贴失败步与日志尾 30 行，回报主助手，不改 workflow 凑绿

## 3. 阶段 2：装到 Win11（第 1 天）
1. SmartScreen 选「仍要运行」（未签名）
2. 当前用户安装，不提权
3. 完成引导，接入已装好的 Runtime（如 Claude Code）
4. 跑一次真实对话 + 一条 LOOM 链：导入计划 → 认领 → 交付 → 验收
5. 关闭重开，盯 `IdentityChanged`；最后卸载，确认数据保留

## 4. 阶段 3：bero 收尾（第 2–3 天）
1. 查清 `IdentityChanged{stage:Revalidation}` 三个基线失败的根因并写进文档；是缺陷就修
2. 每次 push 前：`cargo fmt --all -- --check`、`cargo check -p rovai-core --all-targets`、`pnpm typecheck` 全部 exit 0
3. 回归：全量 + `--lib loom` + `pnpm test:loom-core` + 夹具

## 5. 阶段 4：云端控制面 + 远程调本机（本地稳定后）
- 架构：云端轻量网关；Win11 主动外连（Tailscale 或 Cloudflare Tunnel），本机不开公网端口
1. 先用 Tailscale 把本机 `rovai-host --web-listen` 只暴露给 tailnet
2. 调研 GitHub 上的自托管 agent 网关、MCP over HTTP/SSE 桥接方案，出选型对比
3. 加身份验证 + 操作白名单，去掉 `--allow-insecure-lan`

## 6. 阶段 5：每个助手注入 skill / hook / MCP / 规则
- skill：用现成队员工具箱配置，不写代码
- hook / MCP / 规则：先调研有无按队员入口；做的话，每个助手一份声明式 profile，启动时加载

## 7. 待用户确认
- 云服务器用哪家
- 隧道选 Tailscale 还是 Cloudflare
- 是否有代码签名证书（没有则一直发未签名 Preview）

## 8. 阶段 1 执行记录

### 8.1 首次触发的真实结果：Windows 目标根本编译不过（2026-10-29 12:11–12:16 CST）

- run `40871224854`（commit `897af63`）→ **失败**，卡在 `Build and verify unsigned NSIS package`，4m59s
- 报错（原始输出）：
  ```
  error[E0308]: mismatched types
     --> crates\rovai-core\src\managed_process.rs:642:17
  642 |   bail!("connection-only Runtime ownership is not admitted on Windows");
      |   expected `ManagedProcessSpawnFailure`, found `Error`
  error: could not compile `rovai-core` (lib) due to 1 previous error; 1 warning emitted
  ```

**根因**：`spawn_owned` 返回 `Result<Self, ManagedProcessSpawnFailure>`，而 `bail!` 展开成
`return Err(anyhow::Error)`，类型不符。该行位于 `#[cfg(windows)]` 块内，**Linux 的 CI 永远看不见**，
所以 `main` 一直是绿的、Windows 一直是死的。

**归属**：`git log upstream/main..HEAD -- crates/rovai-core/src/managed_process.rs` 为空，
该文件自 `7ef7588`（导入 `4ea9cac` 基线）起没被本 fork 改过一个字节——**这是上游继承来的缺陷**，
不是 LOOM 引入的。也就是说：文档里写的 `Windows x64 Preview` 在快照 `4ea9cac` 上从未真正编译通过。

**修法**（`8a70ce4`，4 行）：照同一函数末尾既有写法，改成
`return Err(anyhow::anyhow!(...).into())`，走已存在的 `From<anyhow::Error> for ManagedProcessSpawnFailure`。

**为什么这是好消息**：W1 不是「跑一遍确认能出包」，而是真的抓到了一个 blocker。这条修好之前，
任何「Windows 能用」的说法都是空的。

### 8.2 本机无法自证
本机没有 Rust 工具链（`cargo` / `rustc` 均 not found），符合 MASTER-HANDOFF「本机 Windows 编不了 Rust」。
因此 Windows 编译的唯一证人就是 GitHub 的 `windows-2022` 运行器本身——这也是 W2 的判据来源。
fmt 证人改由 CI 提供：`8a70ce4` 的 CI run 40872203417 全绿，含
`Run Rust format and compile checks`（`cargo fmt --all --check` + `cargo check --workspace`）。

### 8.3 修完后出包成功（2026-10-29 12:18–12:34 CST）

- run `40872214155`（commit `8a70ce4`）→ **全绿**，用时 15m50s
- artifact `rovai-windows-x64-unsigned-8a70ce45c2a9642cad101b42c601172f24a60c0b`，148,230,281 字节
- 本地落盘 `dist/windows-x64-unsigned/`（`dist/` 已 gitignore）：

| 文件 | 大小 |
|---|---|
| `Rovai-AI-0.5.1-x64.exe` | 148,057,033 |
| `Rovai-AI-0.5.1-x64.exe.blockmap` | 155,659 |
| `latest.yml` | 4,828 |
| `windows-release-manifest.json` | 4,598 |
| `windows-verification-report.txt` | 1,053 |

**verifier 原文（`Result: passed`）关键行**：
```
NSIS configuration: assisted per-user install, selectable destination, 20s controlled shutdown and bounded force close passed
App: x64, manifest/resources passed
rovai-host / rovai-core / rovai: x64, manifest/resources passed
CLI: rovai 0.5.1 contract-v44 ipc-v3
Packaged Core: isolated Windows data-root preparation and health.check passed
NSIS installer: sha256=ba03c2a0ba2d0ffec1aa45493ee46debdfa43d8c3fcd3a0464bd5120b8940655
Result: passed
```

- manifest 记载：`commit 8a70ce45…`、`dirty: false`、`rustc 1.97.1 host x86_64-pc-windows-msvc`、
  runner `win32 10.0.20348`、`signedReleaseRequired: false`
- 本地 `sha256sum` 与报告一致（`ba03c2a0…90655`），字节数一致 → 下载完整

**这一轮真正证明的事**：Windows 目标**确实能编译并打出 NSIS 安装包**，而且打包后 Core 在隔离的
Windows data-root 里跑通了 `health.check`。这是本仓第一份 Windows 证据。

**顺带发现（待处理，不阻塞安装）**：`latest.yml` / verifier 记录的升级通道是
`github/murray17/rovai-ai`——即**应用内升级检查指向的是上游仓库**，不是 `zhizhishu/loom-ai`。
本 fork 自己发版前必须改通道，否则「检查更新」会去拿上游的包。

### 8.4 本机实装与首次启动（2026-10-29 13:47–13:55 CST）

**安装方式（有条件才这么做，见下方坑）**：`/S` 静默参数**没被 NSIS 采纳**，仍弹出 assisted 安装向导；
而本 Agent 所在会话是 **session 3（Disconnected）**，`GetCursorPos` 被拒、`SetCursorPos` 失败、
ImageGrab 取不到画面——**鼠标键盘注入在断开会话里全部不可用**。
最终用 `win32gui` 枚举子按钮并发送 `BM_CLICK`（消息驱动，不经输入桌面）走完「安装(I) → 完成(F)」，
安装器退出码 0。

**落盘结果**
| 项 | 值 |
|---|---|
| 安装目录 | `%LOCALAPPDATA%\Programs\Rovai-ai`，570 MB |
| 主程序 | `Rovai-ai.exe` 225,476,608 B |
| sidecar | `resources/bin/{rovai-core.exe 53,363,200 / rovai-host.exe 77,500,416 / rovai.exe 5,902,848}` |
| 快捷方式 | 开始菜单 `Rovai AI.lnk` + 桌面 `Rovai AI.lnk` |
| 卸载器 | `Uninstall Rovai-ai.exe` |

**字节级对账**：安装后的三个 sidecar `sha256` 与 verifier 报告**逐字节一致**
（`34e162ce…` / `2adb70a4…` / `1c3555a7…`）——装上去的确实是 verifier 签过的那三个二进制。

**真机执行证据**
- `resources/bin/rovai.exe --version` → `rovai 0.5.1 contract-v44 ipc-v3`（与 verifier 记录相同）
- 以临时 `--user-data-dir` 启动（不碰日常 userData），启动日志：
  ```
  [startup] stage=main_module_loaded   elapsed_ms=0.0
  [startup] stage=electron_ready       elapsed_ms=381.1
  [startup] stage=window_created       elapsed_ms=610.3
  [startup] stage=main_session_stores_ready elapsed_ms=840.7
  ```
- 枚举窗口得到标题 `Rovai AI`，尺寸 1377×814 → **主窗口真的创建了**
- 测试后已 `taskkill //T //F` 结束本轮启动的 4 个进程，无遗留

**升级通道问题当场复现（不是理论）**：首次启动日志里写着
```
Checking for update
Found version 0.5.3 (url: Rovai-AI-0.5.3-x64.exe)
```
它是去**上游**通道查的，把上游 0.5.3 当成了「有新版」。本 fork 发版前必须改
`app-update.yml` / 发布通道，否则用户点更新会装成上游版本。

**仍未验（需人在真实桌面会话里做）**：W4 的「肉眼可见」、W5 真实 Runtime 全链路、
W6 重启持久、W7 卸载。断开会话装不了这个人眼证据——这也是为什么脚本能装、却不能说「你自己试过了」。

### 8.5 首次真实运行（2026-10-29 13:56–14:05 CST）

**关键教训：不要用 `--user-data-dir` 启动它。**
第一次我用 `--user-data-dir=<临时目录>` 想让验收不污染日常数据，结果界面直接报
「会话尚未就绪 / 暂时无法打开会话」，右侧「本机设置提示」也说读不到本机设置。
去掉这个参数、像用户双击一样直接启动，**一切正常**。这是本 Agent 的用法错误，不是产品缺陷。
（正确做法是启动后由 App 自己决定 data root：`%LOCALAPPDATA%\Rovai AI Bootstrap\<hash>\`。）

**正常启动日志（冷启动）**
```
[startup] stage=windows_data_root_ready  elapsed_ms=306.0
[startup] stage=electron_ready           elapsed_ms=398.1
[startup] stage=window_created           elapsed_ms=593.6
[startup] stage=main_session_stores_ready elapsed_ms=822.0
[startup] stage=core_spawn
[rovai] User Automation is unavailable; Desktop will continue.
[rovai-core] stage=authority_assessment  targetContract=v1.72
[rovai-core] stage=database_ready        duration_ms=15916
[rovai-core] stage=core_ready            elapsed_ms=16978
rovai-core 0.5.1 ready
[startup] stage=core_ready
[rovai-core] stage=managed_skills_ready  duration_ms=598
```
- **Core 在 Windows 上真的起来了**：`rovai-core 0.5.1 ready`，首次建库 15.9s（224 步迁移），
  `managed_skills_ready` 598ms，另有 `rovai-host.exe` 进程
- 三方核对：`User Automation is unavailable; Desktop will continue` 是既有的降级路径，不是崩溃

**Onboarding 三步全部正常**（1/3 欢迎 → 2/3 选队员 → 3/3 选智能体）
- 队员列表：队员甲·游学者 / 队员乙·鉴定士 / 队员丙·巡夜人 / 队员丁·绘图师
- **本机智能体探测在 Win11 上工作**：
  `Claude Code 可用`、`Codex CLI 可用`、`DeepSeek Harness 可用`、`Pi Coding Agent 可用`；
  `GitHub Copilot 未检测到`、`Command Code 未检测到`；另有「其他智能体 · 12」

**这一步否掉了我上一轮的一个判断**：我说过「真 Runtime 从未接入」是上线 blocker。
实际上 App 自带的本机 Runtime 探测与准入在 Win11 上是通的——没验的是「选完智能体之后
LOOM 的认领→交付→验收链路在真 Runtime 下跑通」，不是探测本身。

**断开会话里怎么操作它（给下一个 Agent 的方法）**
| 目的 | 手段 | 结果 |
|---|---|---|
| 取窗口像素 | `PrintWindow`（`PW_RENDERFULLCONTENT`）写 BMP 再转 PNG | ✅ 可用（`ImageGrab` 不行） |
| 点 Electron 里的按钮 | CDP：启动加 `--remote-debugging-port`，`websocket-client` 连页面 target（必须 `suppress_origin=True`，否则 403）→ `Runtime.evaluate` 触发 DOM 点击 | ✅ 可用 |
| 点 Win32 安装向导按钮 | `win32gui` 找子按钮 + `SendMessage(BM_CLICK)` | ✅ 可用 |
| 鼠标/键盘注入 | `SetCursorPos` / `GetCursorPos` / `ImageGrab` | ❌ 全部被拒（session 3 断开，无输入桌面） |

**现场仍未点的一步**：选 `Claude Code` → `开始对话`。这一步会真的用用户自己的登录跑一次 Agent Run、
消耗他的额度，因此留给用户亲手点；我不替他花这个钱。

### 8.6 升级通道改到本仓库（2026-10-29 21:29 CST，提交 `2f9c35e`）

既然是产品分支，发布通道就该是自己的。把「查到上游 0.5.3」这件事当普通配置项改掉，不再当外部问题记。

| 位置 | 改动 |
|---|---|
| `package.json` `build.publish` | `owner/repo` → `zhizhishu/loom-ai`（打包出的 `resources/app-update.yml` 由它生成） |
| `scripts/verify-windows-release.mjs` | 校验目标改为 `zhizhishu/loom-ai`，报告行同步 |
| `scripts/verify-macos-release.mjs` | 同上（macOS 侧同一条门禁） |
| `apps/desktop/.../AboutUpdatesSettings.tsx` | 「关于与更新」里的 Releases 链接、「获取支持」→ issues，全部指向本仓库 |
| `apps/desktop/.../AboutUpdatesSettings.test.ts`、`main/package-metadata.test.ts`、`scripts/fixtures/settings-workspace/main.cjs` | 断言跟着改，避免门禁和实现对不上 |
| `crates/rovai-host/src/server_updates.rs` | 服务端自更新用的 `CHANNEL` / `RELEASES` / `API` 三个常量 → 本仓库 |
| `scripts/build-server.mjs` | 打包内 README 的文档链接基准 → 本仓库 |

**本机验证**
- `pnpm exec vitest run AboutUpdatesSettings.test.ts package-metadata.test.ts` → **36 passed / 0 failed**
- `pnpm typecheck` → exit 0
- `node --test scripts/lib/settings-workspace.test.mjs` → **跑不起来**：`null !== 0`，Electron 夹具在
  这个断开会话里起不来（与 §8.4 同因，本地已知抖动）。这条留给 CI / bero 覆盖，不声称通过。
- CI `40882386926`（`2f9c35e`）**全绿**：fmt / check / typecheck / vitest / LOOM 契约 / 文档门禁

**重打包并实装验证（同日 21:29–21:52 CST）**
- run `40882395420` 全绿，15m39s；artifact `rovai-windows-x64-unsigned-2f9c35ee…`
- verifier 报告里那一行变了：
  ```
  Packaged updater channel: github/zhizhishu/loom-ai
  NSIS installer: sha256=6df123106ff859448a9d16093f30c341c61e7e7367db3dc00332f237dcf57f7d
  Result: passed
  ```
- 重装到本机后，安装目录里的 `resources/app-update.yml` 实际内容：
  ```yaml
  owner: zhizhishu
  repo: loom-ai
  provider: github
  releaseType: release
  ```
- 再次启动的真实日志（这才是修好的证据——不再把别人的版本当自己的新版）：
  ```
  Checking for update
  Error: No published versions on GitHub
  [rovai] Automatic update check failed (updater_unavailable).
  ```
  原因很直白：本仓库**还没发布过 Release**。等第一次发版后这条自然变成「有新版」；
  在那之前界面走的是 `updater_unavailable` 的回退分支（链接已指向本仓库）。
- 顺带测到热启动：`[rovai-core] stage=core_ready elapsed_ms=424`（冷启动是 16978ms，库已建好后快 40 倍）

**遗留的一句话**：`package.json` 的 `author` 仍是基线作者，这是 MIT 的来源归属，不是通道配置，保留。

## 9. 记录
每项一行写进 `skill-cli/TASK.md`，格式同第四轮验收书 §3。
