# Loom Node（Linux 小包）

这个 tar.gz 只做一件事：让一台 Linux 机器作为执行节点，主动外连你已经跑起来的 Loom Server。
节点只发起出站 WebSocket 连接，不监听任何入站端口。

## 包内容

| 文件 | 用途 |
| --- | --- |
| `loom-node` | 节点程序，外连 Server 的 `/api/v1/nodes/connect` |
| `loom` | 同一份源码编出的 LOOM CLI helper；`loom-node` 需要它在同目录 |
| `Connect-LoomNode.sh` | 连接 / 重连脚本，读取配对码并前台启动 `loom-node` |
| `README.md` | 本文件 |
| `resources/computer/host_desktop.py` | 可选：Physical 桌面 helper，打包时带上才有（见文末） |
| `resources/shower/` | 可选：Virtual 屏幕 sidecar 与上游代码，打包时带上才有（见文末） |

包里没有 Server、Web UI 或 Pi runtime；解压后请让这四个根文件保持在同一目录
（如果打包时带上了 `resources/`，它只是多出来的第五个目录，不影响上面四个文件）。

`loom` 不是 Server，也不是另一个节点：它是 `loom-node` 的本地 CLI helper。
`loom-node` 默认在同目录里找 `loom`，找不到就无法使用持久原生会话（它会报
`builtin_helper_missing`）。所以不要只拷 `loom-node`，四个文件要一起留着。`loom`
与 `loom-node` 必须来自同一次构建，不要混用不同版本的这两个文件。

## 首次配对（只需要一次）

1. 在 Server 上取一个一次性配对码（短时有效、只能用一次）：
   `loom-server node-pair --data-dir <Server 数据目录>`，它会在 stdout 打印配对码，并在 stderr 打印 `connect:` 地址。
2. 在节点机上运行脚本，把 `connect:` 地址原样传给 `-s`（或 `--server`）：

   ```bash
   ./Connect-LoomNode.sh -s wss://<Server 地址>/api/v1/nodes/connect
   ```

   看到配对码提示时直接粘贴（输入不回显）。

配对成功后由 `loom-node` 自己把节点凭据写到 `<DataDir>/node.json`；脚本不保存配对码。

脚本也支持非交互：标准输入被重定向时，它只读第一行当配对码。同机示例：

```bash
loom-server node-pair --data-dir /var/lib/loom-server | ./Connect-LoomNode.sh -s ws://127.0.0.1:8767/api/v1/nodes/connect
```

注意：不要把配对码写进命令行（有的 shell 会把命令行记进历史）。

## 二次重连

`<DataDir>/node.json` 已存在时，脚本直接重连，不再要求配对码：

```bash
./Connect-LoomNode.sh -s wss://<Server 地址>/api/v1/nodes/connect
```

这时传给 `loom-node` 的参数只有 `--data-dir` 和 `--server`（除非你像文末那样传了
`--computer-helper` / `--computer-python`，那就再加这两个）。

## 配对码的传递

- 只从两处读：交互式隐藏输入（`read -rs`，不回显），或标准输入的第一行。
- 交给节点时只用 `--pair-code-stdin` 走标准输入；配对码不会出现在命令行参数、环境变量、文件或日志里。
- 脚本把配对码作为一行纯文本经标准输入管道写给 `loom-node`，由节点自己裁掉行尾。
- 脚本不把配对码写盘；磁盘上只有 `loom-node` 自己写的 `node.json` 节点凭据。
- `ws://` 明文只允许 loopback（`localhost`、`127.0.0.1`、`::1`）；远程 Server 必须用 `wss://`。
- `-s` 必须是 `ws://` / `wss://` 绝对地址且路径以 `/api/v1/nodes/connect` 结尾；空配对码、非 loopback 的明文 `ws://` 都会被脚本直接拒绝（退出码非 0）。

## 数据目录与退出

- 默认数据目录是 `${XDG_DATA_HOME:-$HOME/.local/share}/LoomNode`，也可以用 `-d <目录>`（或 `--data-dir <目录>`）指定；目录不存在时脚本会创建。
- 脚本在前台运行：不退到后台、不自动重试、不注册系统服务。断线后重新运行一次即可。
- `loom-node` 的输出直接留在当前控制台：首次配对时由脚本转发回来，重连时直接继承。
- `loom-node` 的退出码由脚本原样返回，方便放进别的 shell 流程里判断。

## 可选：启用 Physical（真实桌面）与 Virtual（虚拟屏）

两个设备默认都关。`loom-node` 只认你自己的配置：Physical 由 `--computer-helper` 与
`--computer-python` 两个参数开启，Virtual 由六个 `LOOM_SHOWER_*` 环境变量开启（缺一个就
整体关闭，只在 stderr 打一行）。连接脚本只把路径解析成绝对路径再转交；两个都不传时它
发给 `loom-node` 的参数和以前完全一样（只有 `--data-dir` 和 `--server`）。

```bash
./Connect-LoomNode.sh -s wss://<Server 地址>/api/v1/nodes/connect \
  --computer-helper ./resources/computer/host_desktop.py --computer-python python3 \
  --shower-sidecar ./resources/shower/loom-shower-sidecar.mjs --shower-node node
```

- `--computer-helper` 与 `--computer-python` 必须成对出现；`--shower-sidecar` 与
  `--shower-node` 同理。
- 相对路径按当前目录解析成绝对路径；`--computer-python`、`--shower-node` 以及
  `LOOM_SHOWER_NODE` 也可以只写程序名，脚本会用 `command -v` 在 PATH 上找一个。
- 路径里有空格没问题（每个值整体作为一个参数），但不能有双引号：含双引号的路径直接报错退出。
- 脚本还会检查 `LOOM_SHOWER_*`：六个值不齐就报出缺哪几个，而不是让节点自己把 Virtual
  静默关掉；`LOOM_SHOWER_DATA_ROOT` 目录不存在时会被创建（和 `-d` 一样）。

Virtual 还差三项身份（节点和 sidecar 都只接受 `[A-Za-z0-9._-]{1,128}`，写错脚本直接拒绝）。
这三项加上数据目录一起决定虚拟屏的 state 目录，改了就是另一个 owner：换代号之前先把旧会话
release 掉，不要以为新身份会接管旧身份留下的环境。

```bash
export LOOM_SHOWER_DATA_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/LoomNode/shower"
export LOOM_SHOWER_TENANT_ID=local
export LOOM_SHOWER_DEVICE_ID=node1
export LOOM_SHOWER_BOT_ID=me
```

### 真实依赖（脚本一个也不装）

Physical（`resources/computer/host_desktop.py`，X11 + XTest）：

- `--computer-python` 指向的解释器里必须有 Pillow：抓屏的 PNG 编码走 Pillow，缺了就是
  `encoder_unavailable`。不想另装可以用 personal 包里 `runtime/computer/python` 那一套
  （`scripts/package-computer-runtime-linux.mjs` 生成，自带 Pillow wheel）。
- 只有 X11 后端：需要 `DISPLAY` 指向真实存在的 X server，并且有 `libX11`、`libXtst`。
- 纯 Wayland 没有 XWayland 时 `DISPLAY` 是空的，helper 直接报 `no_display` 失败关闭，
  不会用 portal 或别的接口去截 Wayland 会话，也不会退化成"看着能用但拍不到"。
  Wayland 会话里有 XWayland（`DISPLAY` 可用）时，拍到的只是 XWayland 里的窗口。
- 节点启动时会用 `info` 探一次；探不到就不广告 Physical，后续请求全部拒绝，不会假装可用。

Virtual（`resources/shower/loom-shower-sidecar.mjs` 与 `upstream/`）：

- 需要 Node.js 来跑 sidecar（`--shower-node node`）。sidecar 只用 `node:` 内置模块，不需要
  `npm install`；仓库 CI 用 Node 24.14.1，更早的版本这里没有验证过。
- 会在一个私有 Xvnc 会话里起轻量桌面，所以系统里必须已经装好（脚本什么也不装）：
  `Xvnc`/`Xtigervnc`、`xfwm4` 或 `openbox`、`xfdesktop`、`xfce4-panel`、`xfce4-terminal`、
  `xauth`、`dbus-daemon`、`xdotool`、`ffmpeg`。缺哪个就是 `unavailable` /
  `virtual_screen_unavailable`，不会先给一张空屏。
- `info` 才会真的拉起会话；没 ready 之前 `frame`/`input` 报 `virtual_screen_busy`。
- 这两个目录打包时怎么带进小包，见仓库里的 `scripts/node/README-package.md`；包里没有就
  自己从 LOOM 仓库把 `resources/computer` 和 `resources/shower` 两个目录拷到小包根目录下。
