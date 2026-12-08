# Loom Node（Windows 小包）

这个 zip 只做一件事：让一台 Windows 机器作为执行节点，主动外连你已经跑起来的 Loom Server。
节点只发起出站 WebSocket 连接，不监听任何入站端口。

## 包内容

| 文件 | 用途 |
| --- | --- |
| `loom-node.exe` | 节点程序，外连 Server 的 `/api/v1/nodes/connect` |
| `loom.exe` | 同一份源码编出的 LOOM CLI helper；`loom-node.exe` 需要它在同目录 |
| `Connect-LoomNode.ps1` | 连接 / 重连脚本，读取配对码并前台启动 `loom-node.exe` |
| `README.md` | 本文件 |
| `resources\computer\host_desktop.py` | 可选：Physical 桌面 helper，打包时带上才有（见文末） |
| `resources\shower\` | 可选：Virtual 屏幕 sidecar 与上游代码，打包时带上才有（见文末） |

包里没有 Server、Web UI 或 Pi runtime；解压后请让这四个根文件保持在同一目录
（如果打包时带上了 `resources\`，它只是多出来的第五个目录，不影响上面四个文件）。

`loom.exe` 不是 Server，也不是另一个节点：它是 `loom-node.exe` 的本地 CLI helper。
`loom-node.exe` 默认在同目录里找 `loom.exe`，找不到就无法使用持久原生会话（它会报
`builtin_helper_missing`）。所以不要只拷 `loom-node.exe`，四个文件要一起留着。`loom.exe`
与 `loom-node.exe` 必须来自同一次构建，不要混用不同版本的这两个文件。

程序文件名统一为 `loom-*`/`loom.exe`（安装包内的 Host、Server、Core、CLI 也一样）；
crate 名、`LOOM_*` 环境变量、`~/.loom` 数据目录与协议字段全部使用 LOOM 合同。

## 首次配对（只需要一次）

1. 在 Server 上取一个一次性配对码（短时有效、只能用一次）：
   `loom-server node-pair --data-dir <Server 数据目录>`，它会在 stdout 打印配对码，并在 stderr 打印 `connect:` 地址。
2. 在节点机上运行脚本，把 `connect:` 地址原样传给 `-Server`：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\Connect-LoomNode.ps1 -Server wss://<Server 地址>/api/v1/nodes/connect
   ```

   看到 `One-time pairing code` 提示时粘贴配对码（输入不回显）。

配对成功后由 `loom-node` 自己把节点凭据写到 `<DataDir>\node.json`；脚本不保存配对码。

脚本也支持非交互：标准输入被重定向时，它只读第一行当配对码。同机示例：

```powershell
loom-server node-pair --data-dir C:\loom-server | powershell -NoProfile -ExecutionPolicy Bypass -File .\Connect-LoomNode.ps1 -Server ws://127.0.0.1:8767/api/v1/nodes/connect
```

注意：不要把配对码写进命令行（有的 shell 会把命令行记进历史）。

## 二次重连

`<DataDir>\node.json` 已存在时，脚本直接重连，不再要求配对码：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\Connect-LoomNode.ps1 -Server wss://<Server 地址>/api/v1/nodes/connect
```

这时传给 `loom-node.exe` 的参数只有 `--data-dir` 和 `--server`（除非你像文末那样传了
`-ComputerHelper` / `-ComputerPython`，那就再加这两个）。

## 配对码的传递

- 只从两处读：交互式隐藏输入（`Read-Host -AsSecureString`），或标准输入的第一行。
- 交给节点时只用 `--pair-code-stdin` 走标准输入；配对码不会出现在命令行参数、环境变量、文件或日志里。
- 首次配对时脚本把配对码作为一行纯 ASCII 经标准输入管道写给 `loom-node`（Windows 自带管道，不经控制台编码转换，也没有编码前缀），由节点自己裁掉行尾。
- 脚本不把配对码写盘；磁盘上只有 `loom-node` 自己写的 `node.json` 节点凭据。
- `ws://` 明文只允许 loopback（`localhost`、`127.0.0.1`、`::1`）；远程 Server 必须用 `wss://`。
- `-Server` 必须是 `ws://` / `wss://` 绝对地址且路径以 `/api/v1/nodes/connect` 结尾；空配对码、非 loopback 的明文 `ws://` 都会被脚本直接拒绝（退出码非 0）。

## 数据目录与退出

- 默认数据目录是 `%LOCALAPPDATA%\LoomNode`，也可以用 `-DataDir <目录>` 指定；目录不存在时脚本会创建。
- 脚本在前台运行：不退到后台、不自动重试、不注册 Windows 服务。断线后重新运行一次即可。
- `loom-node.exe` 的输出直接留在当前控制台：首次配对时由脚本转发回来，重连时直接继承。
- `loom-node.exe` 的退出码由脚本原样返回，方便放进别的批处理里判断。

## 可选：启用 Physical（真实桌面）与 Virtual（虚拟屏）

两个设备默认都关。`loom-node` 只认你自己的配置：Physical 由 `--computer-helper` 与
`--computer-python` 两个参数开启，Virtual 由六个 `LOOM_SHOWER_*` 环境变量开启（缺一个就
整体关闭，只在 stderr 打一行）。连接脚本只把这个路径解析成绝对路径再转交；两个都不传时它
发给 `loom-node` 的参数和以前完全一样（只有 `--data-dir` 和 `--server`）。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\Connect-LoomNode.ps1 -Server wss://<Server 地址>/api/v1/nodes/connect `
  -ComputerHelper .\resources\computer\host_desktop.py -ComputerPython python `
  -ShowerSidecar .\resources\shower\loom-shower-sidecar.mjs -ShowerNode node
```

- `-ComputerHelper` 与 `-ComputerPython` 必须成对出现；`-ShowerSidecar` 与 `-ShowerNode` 同理。
- 相对路径按当前目录解析成绝对路径；`-ComputerPython`、`-ShowerNode` 也可以只写程序名，
  脚本会用 `Get-Command` 在 PATH 上找一个，再交给 `loom-node` 一个绝对文件。
- 路径里有空格没问题（每个值加一对引号），但不能有双引号：含双引号的路径直接报错退出。
- 脚本还会检查 `LOOM_SHOWER_*`：六个值不齐就报出缺哪几个，而不是让节点自己把 Virtual
  静默关掉；`LOOM_SHOWER_DATA_ROOT` 目录不存在时会被创建（和 `-DataDir` 一样）。

Virtual 还差三项身份（节点和 sidecar 都只接受 `[A-Za-z0-9._-]{1,128}`，写错脚本直接拒绝）。
这三项加上数据目录一起决定虚拟屏的 state 目录，改了就是另一个 owner：换代号之前先把旧会话
release 掉，不要以为新身份会接管旧身份留下的环境。

```powershell
$env:LOOM_SHOWER_DATA_ROOT = "$env:LOCALAPPDATA\LoomNode\shower"
$env:LOOM_SHOWER_TENANT_ID = 'local'
$env:LOOM_SHOWER_DEVICE_ID = 'node1'
$env:LOOM_SHOWER_BOT_ID = 'me'
```

### 真实依赖（脚本一个也不装）

Physical（`resources\computer\host_desktop.py`，Windows GDI + SendInput）：

- `-ComputerPython` 指向的解释器里必须有 Pillow：抓屏的 PNG 编码走 Pillow，缺了就是
  `encoder_unavailable`。不想另装可以用 personal 包里 `runtime\computer\python\python.exe`
  那一套（`scripts/package-computer-runtime.ps1` 生成，自带 Pillow）。
  注意：PATH 上的 `python` 如果是应用商店的占位程序，`info` 探测会失败（节点于是不广告
  Physical），这种情况请把 `-ComputerPython` 写成真正解释器的绝对路径。
- 必须在交互式桌面会话里跑（锁屏或服务会话是 `session_locked`）。
- 节点启动时会用 `info` 探一次；探不到就不广告 Physical，后续请求全部拒绝，不会假装可用。

Virtual（`resources\shower\loom-shower-sidecar.mjs` 与 `upstream\`）：

- 需要 Node.js 来跑 sidecar（`-ShowerNode node`）。sidecar 只用 `node:` 内置模块，不需要
  `npm install`；仓库 CI 用 Node 24.14.1，更早的版本这里没有验证过。
- 还需要 PiBot 的原生宿主 `shower-windows.exe`：默认找
  `resources\shower\upstream\native\windows\build\shower-windows.exe`，仓库里不带这个文件。
  自己编译好后放到那个位置，或者用 `E_LAUNCHER_SHOWER_WINDOWS_EXE` 指向它的绝对路径。
- 首次 `prepare` 要过系统授权（UAC / RDP 子会话）。没授权前 `info` 报 `virtual_screen_busy`，
  不会先给一张空屏。
- 这两个目录打包时怎么带进小包，见仓库里的 `scripts/node/README-package.md`；包里没有就
  自己从 LOOM 仓库把 `resources/computer` 和 `resources/shower` 两个目录拷到小包根目录下。
