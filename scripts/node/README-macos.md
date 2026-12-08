# Loom Node（macOS 小包）

这个 tar.gz 只做一件事：让一台 macOS 机器作为执行节点，主动外连你已经跑起来的 Loom Server。
节点只发起出站 WebSocket 连接，不监听任何入站端口。

## 包内容

| 文件 | 用途 |
| --- | --- |
| `loom-node` | 节点程序，外连 Server 的 `/api/v1/nodes/connect` |
| `loom` | 同一份源码编出的 LOOM CLI helper；`loom-node` 需要它在同目录 |
| `Connect-LoomNode.sh` | 连接 / 重连脚本，读取配对码并前台启动 `loom-node` |
| `README.md` | 本文件 |

包里没有 Server、Web UI、Pi runtime 或 computer helper；解压后请让这四个文件保持在同一目录。
helper 不在包里是有原因的：这一波 Physical 与 Virtual 都没有 macOS 后端，装上也用不了（见文末）。

用浏览器下载解压时文件可能带 quarantine 标记，若 Gatekeeper 拦下，可对单个文件执行
`xattr -d com.apple.quarantine <文件>` 后再运行；不要为此关闭全局安全检查。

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
loom-server node-pair --data-dir "$HOME/Library/Application Support/LoomServer" | ./Connect-LoomNode.sh -s ws://127.0.0.1:8767/api/v1/nodes/connect
```

注意：不要把配对码写进命令行（有的 shell 会把命令行记进历史）。

## 二次重连

`<DataDir>/node.json` 已存在时，脚本直接重连，不再要求配对码：

```bash
./Connect-LoomNode.sh -s wss://<Server 地址>/api/v1/nodes/connect
```

这时传给 `loom-node` 的参数只有 `--data-dir` 和 `--server`。

## 配对码的传递

- 只从两处读：交互式隐藏输入（`read -rs`，不回显），或标准输入的第一行。
- 交给节点时只用 `--pair-code-stdin` 走标准输入；配对码不会出现在命令行参数、环境变量、文件或日志里。
- 脚本把配对码作为一行纯文本经标准输入管道写给 `loom-node`，由节点自己裁掉行尾。
- 脚本不把配对码写盘；磁盘上只有 `loom-node` 自己写的 `node.json` 节点凭据。
- `ws://` 明文只允许 loopback（`localhost`、`127.0.0.1`、`::1`）；远程 Server 必须用 `wss://`。
- `-s` 必须是 `ws://` / `wss://` 绝对地址且路径以 `/api/v1/nodes/connect` 结尾；空配对码、非 loopback 的明文 `ws://` 都会被脚本直接拒绝（退出码非 0）。

## 数据目录与退出

- 默认数据目录是 `~/Library/Application Support/LoomNode`，也可以用 `-d <目录>`（或 `--data-dir <目录>`）指定；目录不存在时脚本会创建。
- 脚本在前台运行：不退到后台、不自动重试、不注册系统服务。断线后重新运行一次即可。
- `loom-node` 的输出直接留在当前控制台：首次配对时由脚本转发回来，重连时直接继承。
- `loom-node` 的退出码由脚本原样返回，方便放进别的 shell 流程里判断。

## macOS 这一版没有 Physical / Virtual

连接脚本仍然接受 `--computer-helper` / `--computer-python` / `--shower-sidecar` /
`--shower-node`（和 Linux 同名同义，相对路径会解析成绝对路径），但 macOS 节点上这两个设备
都会如实报告不可用，不会自动装好也不会假成功：

- **Physical**：`resources/computer/host_desktop.py` 只有两套后端 — Windows GDI + SendInput
  和 X11 XGetImage + XTest。macOS 既不是 `win32` 也没有 X11，`info` 探测直接失败，节点因此
  不广告 Physical，后续请求一律拒绝。
- **Virtual**：`resources/shower` 的 manager 只建 `win32` 和 `linux` 后端，`darwin` 直接报
  `SHOWER_UNAVAILABLE`（sidecar 把它映射成 wire 上的 `virtual_screen_unavailable`；只有
  `SHOWER_UNSUPPORTED` 才是 `virtual_screen_unsupported`）。就算把六个
  `LOOM_SHOWER_*` 全设齐，也只是把这行错误推到第一次 `info` 上。

所以 macOS 小包就不带 `resources/`：带了也只能得到一个“配置了但不可用”的设备。真要在这台
机器上用图形控制，请选一个 Windows 或 Linux 节点。
