---
document_type: architecture
authority: desktop-availability-and-authority-startup-boundary
status: accepted
last_updated: 2026-12-30
---

# Availability-first Runtime

LOOM Desktop 把“窗口可用”与“权威工作区可用”拆成两个明确层级。Desktop 壳层可以在偏好损坏、Core 启动失败或
SQLite 阻断时继续工作；SQLite authority 仍然 fail closed。这个拆分不建立第二套业务状态，也不允许空库或空列表
冒充原工作区。

## Component authority

| Component | Owns | Does not own |
| --- | --- | --- |
| Electron bootstrap | 窗口、主题、本机偏好默认、诊断保存、Supervisor IPC | SQLite 选择、数据库修复推断、业务投影 |
| CoreClient Supervisor | child generation、完整 revision snapshot、能力门禁、请求 fencing、独立启动重试与意外退出预算 | 领域状态、SQLite recovery 决策 |
| CoreSubsystems | 当前进程的可选功能初始化、错误、执行门禁与串行重试 | 数据库准入、替代 authority、Runtime qualification |
| Core data-directory lease | canonical data directory 的 OS 排他所有权与稳定对象身份 | 数据合同分类或迁移 |
| DatabaseAdmission | 观察数据库文件、在私有副本上探测契约、复核原文件身份、签发一次性票据或返回阻断原因 | 迁移旧库、恢复未分类的源库、UI 文案 |
| Database open/init | 票据消费后的 exact open，或 confirmed absence 上的 staging initialization | 目录扫描式猜测、覆盖竞态 target |
| Renderer startup boundary | 订阅 Supervisor、读取本机恢复目标、首帧以不透明整窗品牌画布遮住页面框架；明确阻断时展示恢复壳层 | 未准入时挂载权威 hooks、合成业务空集合 |

## Startup sequence

```text
Windows only: admit private Bootstrap profile -> single-instance lock
  -> assess formal root (failure => bound Bootstrap Shell, no Core path)
Electron ready
  -> install in-memory local defaults
  -> create BrowserWindow and cover ordinary page chrome with the startup canvas from the first Renderer frame (no Core hooks)
  -> load local preference files (failure => warning, original retained)
  -> freeze Main Window Session from loaded local preferences, render its target frame
  -> spawn Full Core generation
       -> acquire CoreDataDirLease
       -> DatabaseAdmission::assess
          -> AdmittedExisting ticket -> exact open
          -> Initializable ticket -> staged create-if-absent publish
          -> Blocked -> structured refusal and clean exit
       -> exact legacy cancellation settlement
       -> remaining mandatory execution/input/delivery recovery (failure => typed refusal)
       -> ready(authority origin, initializing subsystems)
  -> Supervisor enables authoritativeWorkspace/coreRequests
  -> Renderer mounts authority-backed hooks inside the restored route
       -> initialize optional services -> ready or feature-scoped degraded
```

Runtime attachment storage admission发生在数据库已经分类且 lease 仍持有之后；任何失败都不能反向创建另一个 SQLite
authority。Full Core ready 之前，Renderer 不调用 `navigation.snapshot`、Camp、Member、Memory 或 Onboarding 的
Core-backed read path。

页面框架不是权威查询树。Root 从首次挂载起就用不透明整窗品牌画布遮住框架；正常检查和自动重启都保留既有
rail/顶行 DOM 与画布，只向辅助技术统一呈现“正在打开会话”，不根据内部 phase 展示数据库术语。画布不挂载
权威 hook，不用模糊背景、骨架或可见阶段信息伪装进度；ready 后读取 Onboarding、偏好和目标投影时持续显示同一品牌画布，
最终内容可用后以 180ms 退出，不插入第二个 gate。
只有 `blocked` / `crashed` 才切换到带重试、主题与诊断的 Bootstrap Shell。数据未返回前不展示业务空态、不确认已读、
不提交恢复位置。精确呈现由 [冷启动反馈](../ui/components/app-shell-navigation.md#冷启动反馈)拥有。

BrowserWindow 可以先于本机文件读取创建，但 Main Window Session 不能用尚未加载的默认偏好冻结恢复目标。首次窗口的
snapshot IPC 等待本机 preference/restorable-location 加载，不等待 Core；关闭窗口使迟到读取失效。之后新建窗口仍从
当前偏好创建新的、冻结的 session snapshot。

## Optional startup boundary

Skill/MCP/adapter 对象先无 I/O 构造。ready 后独立初始化其存储与迁移、Builtin IPC、附件协调及非关键 cleanup；一个失败
不会从 `run_core()` 传播到进程退出。Core 持有功能门禁，拒绝依赖功能的请求并暂缓相关执行；数据库记录查询不依赖这些
初始化结果。状态由 startup frame + generation-fenced event 合并到 Supervisor 完整快照，Renderer 显示原因与原进程重试，
不卸载健康的权威工作区。重试跳过已健康服务，不能清理或替换已活动的 Runtime/IPC。

`runtime.<AdapterKind>` 只表示 Adapter 自有私有存储与进程内初始化是否可用，不表示第三方 executable 已安装。
安装缺失、路径失效、版本、认证、capability 和平台资格继续由 Runtime discovery、Availability、Readiness 与 dispatch
preflight 分层拥有；其中任何结果都不反向污染 optional subsystem health。Adapter 私有存储真实初始化失败仍可只降级
对应 Runtime，并由原进程内重试修复。

退役两阶段取消协议的持久中间态在数据库 open/migration 后先按精确 cancel intent 与未完成关联状态查询，并复用统一
settlement；它先于通用 execution/input/delivery recovery，避免旧取消工作被重新准入。重复启动不再次结算，失败与其他
执行安全恢复一样通过结构化 refusal 阻断 ready。既有 compaction 启动协调保留 best-effort 语义与
replay-before-fence 顺序，在新 Runtime 启动前运行一次；它不进入可重试 cleanup 集合。controlled-shutdown、
accepted-input 和 delivery recovery 仍在 ready 前，不能用 optional failure 策略掩盖未收敛的权威状态。

## Windows shell storage boundary

完整 Core preparer 不再是窗口前置条件。独立壳层 profile 由已经打包的 Agent CLI 的 Desktop-only 原生入口创建，只有
Electron 本机状态，不包含 Core path；继续使用原有 protected-DACL 原语，没有 PowerShell、普通 mkdir fallback 或静默修权。
所有实例先绑定同一个 profile 再判定 single-instance，只有 primary 才准备正式 data root。成功后仍在 ready 前使用原正式
布局；失败回到已准入的壳层路径并展示 assessment，CoreClient 持有 null data path 而不是临时数据库目录。

Windows 重新检查该 assessment 会保留原参数 relaunch Desktop，避免 ready 后重绑 Chromium sessionData。若私有壳层
存储本身也不可用，只能原生提示并结束启动；这与正式 root 失败时仍显示 Electron Shell 是两条不同边界。
协议细节见 [Windows Bootstrap assessment](../contracts/desktop-runtime-availability-v2.md#8-windows-pre-ready-bootstrap-assessment)。

## Database authority state machine

准入观察唯一 `loom.sqlite` 的 main/WAL/journal/SHM。main、WAL 与 rollback journal 是决定恢复边界的
authority artifacts；SHM 是可丢弃协调缓存，但只能在 main 不存在、票据仍有效且 identity 未变化时清理。

[DatabaseAdmission::assess](../../crates/loom-core/src/database_admission.rs) 持有数据目录租约，在私有 main/WAL 副本上探测已有数据库的契约，再复核源文件身份。`AdmissionAssessment` 有三种结果：

- `AdmittedExisting`：契约为当前基线。打开前再次核对票据绑定的 main/WAL/journal。
- `Initializable`：确认不存在 main/WAL/journal。发布前再次确认目标为空，通过 staging 和 no-replace 提交避免覆盖并发创建的文件。
- `Blocked`：包括孤立 WAL/journal、未知或历史契约、权限或文件身份异常。分类前若需要 SQLite 日志恢复，返回 `WalRecoveryRequired`，不在未分类的源库上回滚或重放日志，也不手动删除日志。

正常打开、新建发布后打开统一配置 WAL、`synchronous=NORMAL`、foreign keys 与 `busy_timeout=5000`；
首次初始化 staging 的 DELETE 模式只服务于单文件发布，不得成为正式连接的运行配置。

## Migration switch

这是历史锚点。当前没有迁移票据或原地升级路径。[D2](../decisions/CURRENT.md#decided-products) 要求对未知或历史契约返回 `legacy_upgrade_unsupported`，保留原目录，在新空目录全新安装。准入失败不创建替代库，不自动备份、改写或清理旧库。诊断不记录 SQL、业务行或渠道秘密。

旧迁移顺序与冲突处理只作溯源：[渠道与主线合流](../contracts/channel-main-schema-join-v2.md)、[飞书 132](../contracts/feishu-channel-v8.md)、[文件变化 141–142](../contracts/runtime-file-change-observation-v3.md#canonical-与读取兼容)、[命令结果](../contracts/domain-command-result-v1.md)、[定时任务](../contracts/scheduled-automation-v1.md)。

## Supervisor and request fencing

每个 spawn 获得单调 generation 和不可复用 child token。所有 pending request、stdout line、event、process error 与
exit 都绑定二者；旧 child 的迟到消息被丢弃。Snapshot 每次发布完整状态并推进 revision，Renderer 只接受更新 revision。

确定性 authority refusal 不属于 crash，也不触发自动重试。仅 admission/open/migration 的明确 busy/locked、短暂文件占用
与已分类瞬时 I/O 使用独立 250/750/1500ms startup retry；必须等原 child 退出，期间保持 starting 和 capability gate。
预算耗尽再展示“暂时无法打开会话”；显式用户重试和 ready 重置 startup budget。领域恢复的可重试标志不自动进入该路径。
一旦在本 Desktop 生命周期见过 authority，后续自动/手动/崩溃重启附带 `--require-existing-authority`，原库消失就拒绝
初始化；这不是路径授权。只有当前 child 意外退出使用 crash budget。关闭取消待执行重试并是唯一可跨 generation
失败全部 pending request 的路径。

请求在 Core 内保留领域拒绝与基础设施失败的结构化类别，经 Main 的 value/failure envelope 穿过 Electron IPC；Preload
以普通 failure 对象拒绝 Promise，保留 `kind/code/message/retryable/generation/details`。`contextBridge` 会丢弃 Error
的自定义字段；如需 Error 实例只能在 Renderer 收到对象后构造。统一错误读取函数同时接受本地 Error 和 failure 对象，
Renderer 对外仍只见 `Promise<T>`。

## Local fail-open boundary

Appearance、General、Navigation、Onboarding 和 Restorable Location 是 Desktop-local 状态，不是 Core authority。
missing 使用默认；损坏或不可读使用内存默认/规范化结果、显示警告并保留原文件。用户之后明确修改该项时才产生新文件。
这些故障不会关闭 Full Core。反过来，Full Core 阻断时只有本机壳层能力可用，不暴露任何看似正常的业务内容。

## References

- [Desktop Runtime Availability v3](../contracts/desktop-runtime-availability-v3.md)
- [First-run Onboarding](first-run-onboarding.md)
- [Bootstrap Shell UI](../ui/components/bootstrap-shell.md)
- [Git 历史](../decisions/LEGACY-MAP.md)：V1.31 决定、DeepSeek Harness 的 Migration 157（schema 106 → 107）及当时的实施与验收记录。
