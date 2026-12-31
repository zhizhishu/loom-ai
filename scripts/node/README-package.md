# Loom Node 小包的打包说明（仓库侧）

这份文件不随小包发布，只给打包/发布的人看。用户侧怎么用参数，见三份平台 README：
`README.md`（Windows）、`README-linux.md`、`README-macos.md`。

## 1. 现在的小包是什么

三个 CI 步骤各自内联组装，产物里只有四个根条目：

| 平台 | 步骤 | 根条目断言 |
| --- | --- | --- |
| Linux | `.github/workflows/loom-v2-e3-linux.yml:251-271` | `ls -A` 条目数 `-eq 4`（:267） |
| macOS | `.github/workflows/loom-v2-e3-macos.yml:104-130` | 目录条目 `-eq 4`（:121）、tar 列表条目 `-eq 4`（:129） |
| Windows | `.github/workflows/loom-v2-e3-windows.yml:289-312` | `Get-ChildItem` 的 `.Count -ne 4`（:308） |

四个条目是 `loom-node`、`loom`、连接脚本、`README.md`。macOS 与 Linux 还会在两处 CI 里用
`bash -n` 做语法检查（`loom-v2-e3-linux.yml:258`、`loom-v2-e3-macos.yml:109`）。

**这三份 workflow 里的小包打包步骤（`.github/workflows/*`）不随这份说明改动。** 所以现状是：包流程
仍然只产四个根条目，`resources/` 需要打包步骤自己带上；下面 §3 给的是把这一步改掉的最小 diff。

## 2. 把两个 helper 目录放进小包

```bash
# 先把四个根文件放进 kit 目录（沿用现有步骤），再：
node scripts/node/package-node-resources.mjs --staging out/loom-node-kit
node scripts/node/package-node-resources.mjs --verify --staging out/loom-node-kit
```

- 只放 `loom-node` 真正会执行的文件：`resources/computer/host_desktop.py`
  （`--computer-helper` 那个脚本；`mcp_bridge.py` 是 Host 侧的 assistant bridge，不进小包）
  和整个 `resources/shower/`（sidecar + 上游 + `UPSTREAM.md` + `package.json`）。
- `resources/shower/package.json` 必须跟着走：上游那些 `.js` 模块是 ESM，缺了它就
  `Cannot use import statement outside a module`。
- `*.test.mjs` 不打包（sidecar 的单元测试不是运行时文件）；`--verify` 会拒绝带测试文件的包。
- 每个被复制的文件都会和仓库原件比 SHA-256，字节不同直接失败。
- 目标目录不干净时直接拒绝：`<kit>/resources/computer` 或 `<kit>/resources/shower` 已经非空
  就报错，脚本不删任何东西。重跑方法是自己删掉 `<kit>/resources`（或换一个全新的 kit 目录）
  再执行同一命令；这样就不会出现“旧的 upstream 模块 + 新的模块”混在一起而 `--verify` 照样通过。
- `--verify` 只核对必需文件是否到位、`package.json` 的 `"type": "module"` 和“无测试文件”，
  它不解析 import，也不和仓库比字节（字节比对发生在 `stage` 复制时）。

平台取舍：

- **Linux / Windows**：两个目录都可以带。
- **macOS**：不要带。Physical 只有 Windows GDI 与 X11 两套后端，Virtual 的 manager 只建
  `win32`/`linux` 后端（`darwin` 直接 `SHOWER_UNAVAILABLE`）；带上只会得到一个
  “配置了但永远不可用”的设备，理由写在 `README-macos.md`。

## 3. workflow 需要的最小改动（由 `.github/` 的 owner 执行）

以 Linux 为例，把四个根条目的断言改成“四个根文件 + 一个 `resources/` 目录”，并在归档前调用
上面的脚本：

```diff
           cp scripts/node/README-linux.md "$staging/README.md"
           chmod +x "$staging/loom-node" "$staging/loom" "$staging/Connect-LoomNode.sh"
+          node scripts/node/package-node-resources.mjs --staging "$staging"
-          test "$(ls -A "$staging" | wc -l)" -eq 4
+          test "$(ls -A "$staging" | wc -l)" -eq 5
+          node scripts/node/package-node-resources.mjs --verify --staging "$staging"
```

macOS 的两处断言（`:121`、`:129`）和 Windows 的 `.Count -ne 4`（`:308`）同理：要么一起改掉，
要么保持现状（小包不带 helper，连接脚本的参数仍然可用，只是操作者得自己把两个目录放到机器上）。
另外 `scripts/node/package-node-resources.mjs` 值得加进还需要它的 workflow 的 `paths` 触发列表。
macOS 的 `loom-v2-e3-macos.yml` 仅在 `main` 的 `push` 命中 `paths` 时自动运行，也可通过
`workflow_dispatch` 手动运行。`scripts/node/**`（`loom-v2-e3-macos.yml:17`）已经覆盖该脚本。
Linux 现在只列了 `Connect-LoomNode.sh` 与 `README-linux.md`（`loom-v2-e3-linux.yml:32-33`）；
Windows 的 `paths` 里没有 `scripts/node/**`，只有 `resources/computer/**`。

## 4. 小包里的设备怎么启用

连接脚本新增四个参数，一一对应 `loom-node` 自己的合同（没有新语义）：

| 连接脚本参数 | 传给 loom-node | POSIX 版本 | PowerShell 版本 |
| --- | --- | --- | --- |
| Physical helper | `--computer-helper` | `--computer-helper <file>` | `-ComputerHelper <file>` |
| Physical 解释器 | `--computer-python` | `--computer-python <file>` | `-ComputerPython <file>` |
| Virtual sidecar | `LOOM_SHOWER_SIDECAR`（环境变量） | `--shower-sidecar <file>` | `-ShowerSidecar <file>` |
| Virtual 的 Node.js | `LOOM_SHOWER_NODE`（环境变量） | `--shower-node <file>` | `-ShowerNode <file>` |

- 两个都不传时，脚本发给 `loom-node` 的参数和以前逐字一致（只有 `--data-dir`、`--server`，
  首次配对再加 `--pair-code-stdin`），现有 workflow / 验收步骤不受影响。
- 相对路径按当前目录解析成绝对路径（`loom-node` 只接受绝对且存在的文件）；`--computer-python`、
  `--shower-node`、`LOOM_SHOWER_NODE` 可以只写程序名，脚本在 PATH 上解析成一个绝对文件。
- 路径里有空格没有问题（每个值单独成 argv）；含双引号的路径直接报错。
- Virtual 还需要 `LOOM_SHOWER_DATA_ROOT` + `LOOM_SHOWER_{TENANT_ID,DEVICE_ID,BOT_ID}`；
  脚本会在六个值不全时报出缺哪一个（`loom-node` 自己只会把虚拟屏静默关掉），并在目录缺失时
  创建它。

## 5. 真实依赖：这些都不在包里，也不会自动装

Physical（`resources/computer/host_desktop.py`）：

- 解释器里必须有 **Pillow**（抓屏的 PNG 编码），缺了是 `encoder_unavailable`。
- Linux：仅 X11（`DISPLAY` + `libX11` + `libXtst`）。纯 Wayland 无 XWayland → `no_display`，
  失败关闭，没有 portal/Wayland 后端。
- Windows：必须在交互式桌面会话（服务/锁屏下是 `session_locked`）。
- macOS：没有后端。
- 复用现成 runtime：personal 包的 `runtime/computer`（Linux：`scripts/package-computer-runtime-linux.mjs`；
  Windows：`scripts/package-computer-runtime.ps1`）自带解释器 + Pillow，可以直接把
  `--computer-python` / `-ComputerPython` 指到里面的 `python` / `python.exe`。

Virtual（`resources/shower/loom-shower-sidecar.mjs`）：

- 需要 Node.js 跑 sidecar（只用 `node:` 内置模块，不需要 `npm install`）。仓库 CI 用
  Node 24.14.1；更早的版本没有在这里验证过。
- Linux：私有 Xvnc 会话，依赖 `Xvnc`/`Xtigervnc`、`xfwm4` 或 `openbox`、`xfdesktop`、
  `xfce4-panel`、`xfce4-terminal`、`xauth`、`dbus-daemon`、`xdotool`、`ffmpeg`（什么都不装）。
- Windows：还需要 `shower-windows.exe` 原生宿主 —— 仓库里**没有**这个文件（默认路径
  `resources/shower/upstream/native/windows/build/shower-windows.exe`，或用
  `E_LAUNCHER_SHOWER_WINDOWS_EXE` 指向自编译的绝对路径），首次 `prepare` 还要过系统授权。
- macOS：不支持。

## 6. 怎么验证，以及这份说明的验证边界

下面这些命令不编译、不起服务、也不碰桌面，在任何一台装了 Node 的工作机上都能跑：

```bash
# 1. 静态契约：连接脚本 / 打包脚本的参数与引用路径
node --test scripts/node/connect-node-kit.test.mjs

# 2. 脚本语法（CI 已经对 POSIX 那两份做同样的 bash -n）
bash -n scripts/node/Connect-LoomNode.sh
/bin/bash -n scripts/node/Connect-LoomNode-macOS.sh
pwsh -NoProfile -Command '$null = [ScriptBlock]::Create((Get-Content -Raw ./scripts/node/Connect-LoomNode.ps1))'

# 3. 打包：stage + verify 到一个临时 kit 目录
mkdir -p /tmp/loom-node-kit
node scripts/node/package-node-resources.mjs --staging /tmp/loom-node-kit
node scripts/node/package-node-resources.mjs --verify --staging /tmp/loom-node-kit
find /tmp/loom-node-kit -type f | sort
```

还没验证、必须靠一次真实运行才能算验过的（写这份说明时只有静态检查，没有 shell、没有编译、
没有起服务）：

- 干净 Linux / Windows 机器上解包后带参数连上真 Server（配对、重连、退出码）；
- Physical 真截到一帧（需要 Python 3 + Pillow，Linux 还需要 X11）；
- Virtual 真拉起一个 Xvnc 会话并返回 `ready`（需要上面 §5 里那一整套程序）。
