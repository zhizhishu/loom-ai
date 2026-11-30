# LOOM v0.1.0

<!-- lang:zh-CN -->

- **手机五步。** 完善从连接、登录到在手机上发消息的五步体验，改进窄屏布局、侧栏和输入区。
- **思考过程。** 助手的思考内容可以在回复气泡中展开查看，默认收起，并在展示前隐藏敏感信息。
- **Pi 根修。** 修复内置 Pi 升级后可能无法启动或恢复的问题，保留已有助手的使用设置。
- **安全配对。** 执行节点使用短时、一次性配对码；远程连接使用加密通道，并限制失败尝试。
- **安装器权限。** Linux 安装时保留包内文件的原始权限，私密文件的权限不会被放宽；Windows 按当前用户安装，不请求管理员权限，也不强行关闭归属不明的进程。
- **去预设与新建助手。** 首次启动只保留 Pi 主助手，其余助手由你自己新建；从名字开始，之后随时完善资料与能力。
- **设置页与品牌。** 11 个设置分区统一使用 LOOM 样式，支持设置搜索和手机折叠导航；关于页使用 LOOM 的版本与更新日志。

---

<!-- lang:en -->

- **Five phone steps.** Improved the five-step experience from connecting and signing in to sending messages on your phone, with better narrow-screen layouts, navigation, and input.
- **Thinking process.** Expand an assistant's thinking inside its reply bubble. It starts collapsed, and sensitive information is hidden before display.
- **Pi root fix.** Fixed cases where the built-in Pi assistant could fail to start or resume after an upgrade, while preserving existing assistant settings.
- **Secure pairing.** Execution nodes use short-lived, single-use pairing codes. Remote connections are encrypted, and failed attempts are rate limited.
- **Installer permissions.** Linux installs keep the file permissions shipped in the package, and private files are never made more permissive. Windows installs per user without requesting administrator rights or force-closing unverified processes.
- **Create your own assistants.** A fresh start keeps only the Pi lead assistant instead of the old preset roster. Create your assistants from a name and refine their profiles and capabilities later.
- **Settings and branding.** All 11 settings sections share the LOOM style, with settings search and collapsible phone navigation. About uses LOOM's own version and changelog.
