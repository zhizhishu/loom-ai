---
document_type: development-guide
authority: standalone-server-preview-operation
last_updated: 2026-11-01
---

# 原生 Server 安装与开发验收

LOOM Server 与 Desktop 使用同一源码提交构建，测试版安装包通过 [GitHub Releases](https://github.com/zhizhishu/loom-ai/releases) 分发；当前版本以 `build/release-metadata.json` 为准（本页不声明某个版本已经公开发布）。普通用户从[安装与启动指南](../guides/installation.md)开始，无需克隆或构建源码；本页保留开发构建与资格验收流程。本页也不声明所有平台与智能体组合均完成真实执行验收。

LOOM 为测试版：本页只说明全新安装，不升级旧安装、不迁移旧库或旧浏览器会话、不自动清理旧目录；安装后需重新登录并重新配对客户端。

2026-09-29 的 macOS arm64 历史发布包（当时版本 0.4.0）实测确认安装、登录与会话可用，但有两个发布包阻碍：快捷命令启动可能找不到 WebUI；直接运行当时的 Server 可执行文件后，首次 Agent 执行仍因 `bundled Skill resources are unavailable` 失败，归档缺少内置 Skill 资源。随后一个桥接发布补齐归档资源与快捷命令路径，包内 Skill 读取和当次数据升级已在隔离环境验收。以上只是带日期和当时版本号的历史记录：不提供旧包，不把当时的二进制名或通道名当作当前产品事实，也不代表当前版本支持旧数据升级或迁移；尚不能把旧截图记成端到端执行成功。完整记录见[部署素材说明](../../website/deployment-notes.md)。

已接通能力与平台资格分别判断，按[现行实施记录](../../LOOM-IMPLEMENTATION.md)及 [Runtime 兼容性清单](../runtime-compatibility.md)查看当前状态。产品为单 Owner、可信自托管 Host，不承诺同 UID 强隔离。本文历史 Gate 与草稿发布流程描述的是资格流程，不是“当前尚无公开包”的声明。

## 构建与包内容

在目标 OS/CPU 的原生机器上运行 `pnpm build:server`；本地快速验证可加 `--debug`。
构建依赖 Rust、Node 与 pnpm；包内包含 `loom-server`、Host 入口 `loom-host`、Agent `loom` CLI、`web-ui/`、`skills/`、安装脚本、许可证及
SHA-256 manifest。运行 Host 本身不依赖 Electron、Node 或 pnpm；Runtime 自身依赖另行配置。
解包内容位于 `out/server/<target>/`；压缩包和 `SHA256SUMS` 位于 `out/server/releases/<target>/`，
不能从同名目录推断平台通过。源码构建属于开发流程，正式用户无需 clone、Rust 或前端工具链。

当前 Windows x64 原生产物动态导入 `VCRUNTIME140.dll`。目标机器需要与构建工具兼容的 x64
Visual C++ v14 Runtime，获取方式见 [Microsoft 官方说明](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist?view=msvc-170)。
CI 镜像已安装开发工具，不能据此推断干净 Windows 机器无需该依赖；当前包不自动安装系统组件。
Linux x64 GNU 发布构建使用 Ubuntu 22.04，glibc 兼容基线为 2.35。构建中的 ABI 门禁检查所有包内 ELF，
拒绝更高 GLIBC 导入、私有 libc ABI、非 x86_64 或非 GNU 动态加载器；`linux-abi.json` 随 manifest 校验，
同时记录 GLIBCXX/CXXABI 和所需动态库。更换 runner 本身不等于兼容性通过。
Gate A 必测 Ubuntu 22.04、Debian 12、Ubuntu 24.04 上完全相同的发布归档。
`Full check(scope=server)` 分别使用 Ubuntu runner 和 Debian 官方 cloud image 的独立 VM 内核执行；
Python smoke 只作为外部驱动，Host 的 PATH 中不含 Node/Electron/Rust。真实 VPS 补充环境另记证据。
历史 GLIBC_2.39 包仍保留其原要求，不能因为更新文档而作为兼容包安装。
本轮不承诺 Debian 11、Alpine/musl、Linux ARM64 或其他发行版，不实现 Docker/Compose。

原生构建目标为 macOS arm64/x64、Windows x64、Linux x64。Linux 当前适配范围为现有目录中除 Cursor 外的
14 项，显式开放 `preview`；DeepSeek Harness 不在目录中且不新增。完整资格仍须逐项通过 Gate B，
只有该 Adapter 的真实执行证据才可晋升。没有增加 Linux Desktop 或系统服务安装器。
`Full check` 的 `scope=server` 使用固定 OS runner 构建并测试四个产物；Windows console 受控关闭与
真实模型/工作区/恢复仍是独立资格，不由编译或有限进程测试推导。
原生复核可以用 `server_target` 只选择发生变更的目标；默认 `all` 才运行全部四个目标，单目标通过
不能写成三平台通过。main 上全部目标通过后可显式开启 `server_release_draft` 组装 GitHub draft Release；
它校验 source SHA、release profile、版本及平台一致，不自动公开发布或晋升默认安装指针。

Desktop 与 Server 必须以相同版本、同一个确定的源码 SHA 构建，资产集中在 `v<版本>`。
Server workflow 在四个原生目标与三套 Linux OS 检查通过后创建该统一草稿，使用
`build/release-notes.md` 的共用说明。发布者继续加入同一 SHA 的 Desktop 安装包与更新清单，核对
所有资产版本、来源、校验值及 Desktop 签名验证报告后，一次公开完整 Release。两端构建可并行，
不得先公开缺少另一端资产的版本。公开资产验证可下载后才晋升 `scripts/server-release-tag.txt`，
并同步仓库内安装与下载说明；不保留旧发布通道指针或桥接包入口。

### Linux 候选包：启用本地 Codex 的 cospan stdio 桥

默认关闭。此分支的 Linux 候选包把 cospan 的 CLI、桥接脚本及 MIT 许可证放在 `runtime/cospan/`。普通 Server 包不带 Node；启用桥接需要管理员提供支持 `process.execve` 的 Linux Node（例如 Node 24 LTS），并在 Codex Runtime 中选择原生 ELF 可执行文件，而不是 npm 启动脚本。程序目录、Node 和工具目录须受信任，不在 Agent 工作区内，也不能由工作区修改。无需运行 `npm install`。

以下示例从已解包的候选目录运行；`/usr/bin/node` 与 `/usr/bin` 须替换为本机经核验的路径。`LOOM_COSPAN_TOOL_DIRS` 是由冒号分隔的绝对目录列表。测试使用新的私有数据目录和未占用的本地端口：

```sh
set -eu
pkg=$(pwd -P)
export LOOM_COSPAN_NODE=/usr/bin/node
export LOOM_COSPAN_ENTRY="$pkg/runtime/cospan/bin/cospan.mjs"
export LOOM_COSPAN_TOOL_DIRS=/usr/bin
export LOOM_COSPAN_DISPATCH=1
"$LOOM_COSPAN_NODE" -p 'typeof process.execve' | grep -qx function
test -r "$LOOM_COSPAN_ENTRY" && test -r "$pkg/runtime/cospan/src/native-stdio.mjs" || exit 1
"$pkg/loom-server" --data-dir "$(mktemp -d)" --listen 127.0.0.1:43191
```

启动成功只说明配置可加载；须另行发起本地 Codex 回合才能验证 stdio 通路。关闭时取消 `LOOM_COSPAN_DISPATCH` 并重启。

## Linux 的两个验收 Gate

- Gate A：对同一 release profile/source SHA/归档，在三套目标 OS 的普通用户环境完成安装、Web 登录、认证读写、
  数据与 Session/Token 持久化、同根互斥和 SIGTERM 停止重开。独立入口为
  `python3 scripts/smoke-linux-server.py <已安装程序目录> --expected-source <SHA> --output <报告>`。
- Gate B：按 Runtime × version × OS 记录原生 Provider/认证、实际 Camp、文件/命令、Built-in CLI、审批、
  取消/子进程回收、warm/cold resume 和既有 First-Class 能力轴。API/模型不可用不等于 Linux 不支持；
  安装成功或一次文本回复不等于完整资格通过。任一 Runtime 的探测结果不自动晋升其他准入行。
- Server 和 Runtime 分别记录 CPU/RAM、峰值、swap、并发与任务规模。2 GB VPS 的低配实验不替代
  Runtime 官方硬件基线验收。与既有服务共机时串行执行，设置独立测试 cgroup，内存不足立即停止测试进程。

## 安装和启动

程序与数据分开：Unix 安装器管理 `~/.local/share/loom-server/revisions/`，以 `current` 原子链接选择程序，
命令入口为 `~/.local/bin/loom-server`。Windows 安装到当前账号 LocalAppData 的 `Programs/LoomServer/current`，
将其加入用户 PATH；更新前须先停止该安装的 Server，安装器不终止进程。两种安装都不建立系统服务。
安装器不会打开、迁移或重置业务数据，不会替换 Desktop 随包 Host。

取得原生压缩包及同一 Release 的 `SHA256SUMS` 后，可在已有脚本上执行本地安装（版本填写包的真实版本）：

```sh
sh scripts/install-server.sh --version <版本> --from-dir <发布资产目录>
```

Windows 对应 `install-server.ps1 -Version <版本> -FromDirectory <发布资产目录>`。脚本也包含在解包目录中。
Unix 默认配置 `.profile`、`.bashrc`、`.bash_profile`、`.zshrc` 的去重 PATH；Windows 配置用户 PATH。
安装器打印新终端和立即生效方法。自动验收使用隔离安装位置；Windows 测试不修改真实用户 PATH。

官方源固定为 GitHub Releases，发布 tag 以 `scripts/server-release-tag.txt` 为准。资产名为
`loom-server-<版本>-<target>.tar.gz`（Unix）或 `.zip`（Windows），`SHA256SUMS` 每个资产恰好一项。
安装器先完整下载、校验 SHA-256，检查归档路径/类型和包内版本/目标，再切换入口；下载/校验失败不替换现有安装。
程序与安装器只读取 `scripts/server-release-tag.txt`；`unpublished` 表示通道尚未晋升。只有实际发布相应资产并晋升指针后，才能把网络安装命令描述为可用。不存在独立域名或下载服务，也不提供从历史通道或历史安装升级的路径。

安装完成后可在任意工作目录运行：

```sh
loom-server
loom-server --data-dir /data/loom
loom-server --data-dir /data/loom token
```

Windows 同一个参数接口：`loom-server.exe --data-dir "D:\LoomData"`。`token` 的 stdout 是秘密，供登录使用，
不要接入日志采集。交互式终端启动成功后已直接显示当前 Token，可立即复制登录；展示不会轮换 Token。
非交互启动或 stdout 重定向不显示 Token，仍可用上面的 `token` 命令查询。凭据不会进入 Server 文件日志。
长期 Token 与普通 Session 保存在数据根的私有 `web-auth.json`；全新安装必须重新登录并重新配对，不导入任何旧认证材料。
`token` 命令只读取当前私有文档。正常重启与 LOOM 自身更新保留未过期 Session。

启动摘要显示实际版本、就绪地址、访问范围、数据根与日志位置。默认前台运行，Ctrl-C 受控停止；
终端挂断也进入受控关闭。普通诊断写入 `<data-dir>/logs/server.log`，需要同时在终端排障时使用
`loom-server --verbose`（自定义数据根仍传相同 `--data-dir`）。无刷屏不表示服务已转入后台。
独立 Server 的 Web 默认地址为 `http://127.0.0.1:8767`，配套 UI 从可执行文件真实目录定位，不依赖当前工作目录。

**不要以 root 运行 Server。** 以 root 打开既有数据库时 SQLite 会修改 WAL 的属主元数据，下一次启动会被数据库准入以 `IdentityChanged{stage:Revalidation}` 拒绝。Linux 上请用普通账号或专用系统用户（例如 systemd `User=`）运行，程序目录需对该用户可读。

独立 Server 当前不支持飞书／钉钉渠道。渠道功能请使用 LOOM Desktop。
Desktop 设置中开启的 Web 服务属于该 Desktop 实例，可以管理已有账号的 Bot 发布、重试和结构化审批人选择；
它与独立 Server 不自动共享渠道配置或登录态。账号连接、切换和重新登录在运行服务的那台 Desktop 中完成。

不传内部路径参数：默认使用当前账号 `~/.loom-server`，其中包括 `loom.sqlite`、`mcp.json`、`skills/`、
`instances/<instance-key>/runtime-files/`、`logs/server.log` 及私有布局/令牌文件。自定义 `--data-dir` 后全部跟随，
不会默认写回 Desktop 的 `~/.loom`。公屏长粘贴生成的文本直写
`<data-dir>/instances/<instance-key>/attachments/<threadId>/<UUID>.txt`；默认数据根为 `~/.loom-server`。
文件位于 Server 主机，普通外部上传仍沿用原临时文件规则。`loom-server paths` 只读显示推导路径。
不存在的根由 Host 初始化；既有根复用原数据，同根第二个 Host 拒绝启动。改参数选择另一实例，不搬迁旧数据。

## 数据根准入

LOOM 只接受当前数据契约。数据根不存在时由 Host 初始化；目录非空且没有当前 LOOM 标记时 fail-closed 报错，不按目录内容猜测、不迁移、不清理历史目录。既有 LOOM 数据根复用原数据，同根第二个 Host 拒绝启动；改参数选择另一实例，不搬迁旧数据。


先为该 Host 选择独立绝对路径，禁止使用日常 Desktop 数据目录或其他运行中 Host 的目录。
从包目录运行 `./loom-host prepare --data-dir <绝对目录>`（Windows 可执行文件为 `loom-host.exe`）。
此命令要求父目录已存在、目标目录尚不存在，只创建私有目录并打印四个路径与 `runArguments`；
不创建数据库、不迁移、不启动 Runtime，也不修复或更改已有目录。准备输出不含令牌。

把输出路径传入以下参数。`--initialize` 只允许 Core 初始化已确认不存在的 authority；以后启动可去掉。

```text
loom-host run --data-dir <dataDir> --skill-library-root <skillLibraryRoot>
  --mcp-config-path <mcpConfigPath> --runtime-camp-files-root <runtimeCampFilesRoot>
  --initialize --web-listen 127.0.0.1:4317 --web-ui <包内web-ui的绝对路径>
  --web-token-stdin
```

参数须在同一条命令中传入。管理令牌由 `loom-host token` 生成，是 64 位十六进制的 256-bit 随机值。
启动命令从 stdin 读取一行；请通过操作系统提供的安全输入方式或受保护文件重定向传入，保留一份供
登录使用。不要把令牌写在命令参数、环境变量、URL、聊天或日志中。`token` 的 stdout 是秘密输出，
不应接入普通日志采集。首次启动以传入的 Token 建立统一私有认证文档；后续启动须传入原 Token，冲突不会覆盖存储。
变更长期 Token 必须走显式重置，不能通过正常重启隐式轮换。

管理者输入长期登录 Token 后兑换默认 30 天 Session；正常使用时剩余不超过 7 天会自动申请续期。
页面只向固定控制台地址发送显式 Bearer，不使用认证 Cookie 或保存长期 Token 自动重登。
应将完整控制台地址交给客户端，不能通过预览端口登录。浏览器 IndexedDB 保存普通 Session，
标签页另存编辑证明和草稿；刷新保留原编辑，浏览器重开没有标签页编辑材料时新建独立编辑身份。
登录后的单一 Owner 可以选择 Host 有权访问的工作目录，无须预授权。真正过期或撤销后仍可使用原长期 Token 手动登录。
Web 与 Host 必须使用同一 Web 握手协议版本：当前为协议 **6**，旧协议 **5** 在登录与握手时明确拒绝；端点与字段合同继承 [Host Web v9](../contracts/host-web-v9.md)，其 `protocolVersion` 行记录的是硬切前的历史值，当前握手以本页与[契约索引](../contracts/README.md)为准。

## 网络与停止

默认推荐 loopback。局域网监听显式设置 `--allow-insecure-lan`，Host 自动发现实际网络接口。
新入口可用 `--listen 0.0.0.0:8767 --allow-insecure-lan`；
反向代理可补充 `--public-origin https://<代理地址>`（旧入口参数为 `--web-public-origin`）；不要求唯一手填 LAN 地址。地址发现排除 198.18.0.0/15，
不提供展示、复制或扫码；网络层不主动封禁。明文网络可能暴露令牌和内容；不可信网络使用
外部 HTTPS 或可信 VPN。本实现不创建域名、证书或预览代理，不信任任意代理转发头。

Unix 用 SIGINT/SIGTERM；Windows 用 console Ctrl-C/Ctrl-Break。停止沿用 Core protocol 3；只有 durable
收口完成才以 0 退出。强杀不构成执行完成，下一次启动由 Core 恢复。两个 Host 不得共用数据目录。

Desktop「设置 → 远程连接」控制当前 Host，Web 默认关闭，端口默认 `8766`；独立 Server 默认 `8767`，允许两者在同一电脑使用独立数据根并行运行。手动设置端口或传入 `--listen` 时以显式值为准。关闭 Web 只撤销网络会话与订阅，
当前 Core 和任务继续；重启 Desktop 后默认关闭。开发 Desktop 开启前运行 `pnpm build:web`，打包时则
随包携带同一 WebUI 构建产物。

## 远端机器：常驻、配齐 Runtime、从 Desktop 打开

Core 不代用户安装 Runtime（安装命令只作为指南展示）。远端机器上由运维者按以下顺序一次配好，之后从本地 Desktop 打开：

1. **专用用户常驻**：建系统用户（例如 `loom`），数据根归它所有、权限 700；systemd `User=` 运行 `loom-server --data-dir <根> --listen 127.0.0.1:8767`，不以 root 运行（见上文）。程序目录对该用户可读。
2. **配齐 Runtime**：以该用户、在含有脚本的目录中运行 `scripts/provision-remote-runtimes.sh --prefix "$HOME/.npm-global"`（即 `<该用户 home>/.npm-global`），幂等安装 Claude Code 与 Codex CLI，不写凭据、不开端口。Linux 上 Runtime 发现不额外搜用户目录，systemd 单元需 `Environment=PATH=<prefix>/bin:/usr/local/bin:/usr/bin:/bin`，重启 Server 后两个 Runtime 显示可用。Desktop「设置 → 能力 → 远端主机」展示可复制的同一行，不执行安装。当前 Host 为 Linux x64 且 Claude Code 或 Codex 为「未检测到」时，「设置 → 能力 → 智能体」给出同一命令和「重新检测」；重新检测只重跑这台 Host 的 Runtime 探测，两项都变为「可用」后命令收起并留下探测结果。Web 与独立 Server 不提供「远端主机」页。macOS 与 Windows 的智能体页不展示这条 Server 命令。
3. **模型账号**：在该用户下完成各 CLI 自己的登录或 API 配置；凭据只留在远端机器，LOOM 不读取、不复制。
   **Linux + Codex 必配**：Codex 的 Linux 沙箱（`workspace-write` / `read-only`）用 seccomp 拒绝 Unix socket，`loom` 内置命令连不上 Core，所有 `loom …` 一律返回 `builtin_tool.cli_error`。在该用户 `~/.codex/config.toml` 加 `[sandbox_workspace_write]` `network_access = true`（同时放开出网，按需评估），或给该队员用 `danger-full-access`。bero 实测：默认沙箱 `connect` 得 `EPERM`，加该项后连通。
4. **只经加密通道访问**：loopback 监听，再用 Tailscale（推荐，只自己的设备可达）或出站隧道暴露；隧道地址必须与 `--public-origin` 一致，否则请求以 `origin_not_allowed` 拒绝。
5. **从 Desktop 打开**：本地「设置 → 能力 → 远端主机」添加该地址后点「打开」，在独立窗口中用该 Server 的 Token 登录。该窗口是 Server 自己的页面；Claude Code 或 Codex 未检测到时，智能体页有配齐命令和重新检测。本地队员缺 Runtime 时，「消息未发送」提示与智能体列表的「未安装」行会出现「在远端主机打开」。
6. **助手配置两端一致**：`node scripts/loom-profile.mjs export --host <源> --token-file <文件>` 导出队员身份 / 规则、MCP 及指派、工具箱选择；`apply --host <目标> … --dry-run` 先看计划再去掉 `--dry-run` 落地。按队员显示名匹配；MCP 密钥被主机打码，不进 profile，需另用 `--mcp-secrets` 提供。落地后不必开 Run：`projection --host <主机> --token-file <文件> --member <id 或显示名> [--runtime codex-cli|claude-code] --out <文件.json>` 读取该队员下一次 Run 的 Bootstrap 正文和 MCP 投射（只读，密钥打码）。两端各出一份后 `projection --compare <左.json> <右.json>`，比较前去掉绝对路径、`agentId`、UUID、`agent_<记号>`、`sha256` 摘要和 ISO-8601 时间戳。显示名、章程、队员规则、MCP 命令和 URL 仍参与比较。

## 首个真实 Camp 复验

使用源码构建产物进行自动验收，不启动日常 App：

```bash
cargo build -p loom-host -p loom-core --bin loom-host --bin loom
pnpm build:desktop
LOOM_REQUIRE_ELECTRON_INTEGRATION=1 pnpm test:host-web-live
pnpm smoke:host-web-runtime
```

两条验收命令目前在 macOS 使用独立 Chrome profile；`LOOM_REVIEW_CHROME` 可指定 Chrome 可执行文件。
第一条启动隔离 Electron，与实际浏览器对照同一 Camp、日夜主题和三个客户端草稿，不调用模型。
`LOOM_KEEP_HOST_WEB_LIVE_FIXTURE=1` 保留其截图与隔离目录。

第二条会调用本机已认证的 Codex，在空目录初始化的独立 Host 中，通过正式浏览器页面检查 Runtime、配置队员并创建 Camp，
随后从正式浏览器页面上传、发送、选择 Host 提供的一次审批、阅读产物与停止另一个运行。
只审批脚本中精确限定的夹具发布命令，不修改用户级 Runtime 权限。命令打印隔离路径并保留脱敏报告和截图；
原始目录可能包含 Runtime 会话材料，不得整体上传。它不证明其他 Runtime、其他平台或同 UID 强隔离。设置 `LOOM_HOST_ENTRY=desktop` 运行同一真实流程，
并验证执行中关闭 Web、重新登录后继续停止运行。`LOOM_HOST_BIN` 和 `LOOM_WEB_UI` 可以指向匹配的独立包。

独立的 `pnpm test:host-web-html` 使用隔离 Rust Host 和 macOS Chrome，验证正式 Web 页面上传 HTML、
交互预览、原稿源码切换、刷新恢复、资源错误和可信同来源下的原生 Storage、表单、新窗口及原生弹窗；
同时验证桌面宽度和手机宽度的消息通信，不将窄屏模拟计为实体手机验收；不启动 Electron 或模型。
运行前完成 `cargo build -p loom-host` 与 `pnpm build:web`，其他 OS 的浏览器验收单独记录。

## 更新、备份与回退边界

LOOM Server 后续版本只维护 LOOM 自身的更新：重新运行同一安装器替换匹配的程序与 UI，仍用原 `--data-dir` 启动，自定义数据根不改写。完整原生包提供 WebUI/MobileUI「关于与更新」中的检查、下载、安装并重启；通道以 `scripts/server-release-tag.txt` 指向的已发布 tag 为准，不能将模拟发布源验证当成真实 Release 升级。`loom-server upgrade` 命令未提供，也不宣称无损热升级或数据库自动回滚。

测试版不提供跨产品线的升级或迁移：不读取旧安装的包、数据或浏览器会话，也不把旧包升级演练当作当前证据。数据必须放在程序目录之外；停机备份时保留整个数据根及其权限、目录身份要求，源附件、用户项目与 Agent CLI 原生认证/会话独立保留。恢复时保留当前数据，不用旧程序直接打开已升级 schema。

本机既有验收为 macOS 26.3 / arm64，Codex CLI 0.153.4；不代表 Intel Mac 或最低 OS 版本实测。包内 Mach-O 声明最低 macOS 11.0，仅依赖 Apple 系统库；ad-hoc 签名通过不等于 Developer ID 签名或公证。

旧包升级与回退演练属于历史记录，不构成本测试版的安装或升级承诺；跨机器迁移、运行中备份和任意备份工具不在本轮范围，也不新增系统服务安装器。

构建新的本机包而保留正在使用的包：

```sh
node scripts/build-server.mjs --target-key macos-arm64 --output-dir /absolute/new/server-directory
```

`--output-dir` 必须尚不存在；归档放在同级 `<目录>-release` 中。该命令只构建，不停止或替换运行中的 Server。

## 文件传输与反向代理

当前源码的 [Host Web v9](../contracts/host-web-v9.md) 将浏览器上传限制为单文件 30 MiB
（31,457,280 字节），预览独立保留 20 MiB；下载不复用这两个预算。需要限制已有成果下载时，在启动 Host 的
环境设置 `LOOM_WEB_DOWNLOAD_MAX_BYTES`，单位字节；未设置时不限大小，`0` 只允许空文件。
Desktop 托管 Web 使用相同能力。部署后以登录/capabilities 的 `fileTransfers` 判断版本能力，不能由前端版本推断。

代理必须沿整条链路关闭文件响应缓冲、请求整包缓冲、缓存、自动压缩和错误页替换；正文额度要额外留出 multipart
空间。Host 返回 `no-store, no-transform` 和 `X-Accel-Buffering: no`，但不能替代代理配置和实际慢连接验收。
上传/下载路由不得重定向，必须保留 Host、Origin、Authorization 与上传操作 ID。以下 Nginx 片段合入既有 HTTPS
server 块，域名/TLS 配置仍由部署者拥有：

```nginx
location = /api/v1/uploads {
    client_max_body_size 31m;
    proxy_pass http://127.0.0.1:8767;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_cache off;
    proxy_intercept_errors off;
    proxy_read_timeout 75s;
    proxy_send_timeout 75s;
}
location ^~ /api/v1/downloads/ {
    proxy_pass http://127.0.0.1:8767;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_buffering off;
    proxy_cache off;
    proxy_intercept_errors off;
    gzip off;
    proxy_read_timeout 75s;
    proxy_send_timeout 75s;
    access_log off;
    # Nginx error logs can also include the credential-bearing request URI.
    error_log /dev/null;
}
```

外围 CDN/WAF/APM 同样排除该凭证路径；需要观测时仅保留不含 URI 的状态、长度和非凭证操作标识。
超时是无进展窗口，不是固定下载总时长；正常传输可以超过票据两分钟的准入期限。
使用 Caddy 的全站 `encode` 时也排除 `/api/v1/downloads/*`，不要启用该路由的 URI 访问日志。
配置依据：[Nginx request buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering)、
[response buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)、
[Caddy encode](https://caddyserver.com/docs/caddyfile/directives/encode)。代理规则仍须在实际部署链路验证。
