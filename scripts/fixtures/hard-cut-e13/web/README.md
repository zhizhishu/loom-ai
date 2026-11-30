# hard-cut-e13 / web 浏览器样本冻结（B0）

本目录冻结旧版本（基线 `e13b6f8`，产品 `Rovai AI 0.5.1`）在旧 Web origin
`http://192.168.1.20:47821` 下写入浏览器的登录、设备、编辑恢复、标签页归属与界面偏好记录。
它是硬切（rename / hard cut）B0 工兵②的输入，不是产品代码、不是迁移脚本，也不包含任何生产改动。

## B0 只证明什么

1. **旧版可读**：`profile/` 里的每个值都能被基线自身的读取器接受
   （`apps/web/src/auth-storage.ts`、`device-storage.ts`、`editing-recovery.ts`、
   `navigation-history.ts`、`tab-recovery.ts`，以及
   `apps/desktop/src/shared/general-preferences-model.ts`、`appearance.ts`）。
2. **样本完整**：旧 origin 下的 auth/device、两标签 editing/tab recovery、sessionStorage、
   `history.state` 伴生标记、localStorage 释放标记与界面偏好都在册，清单逐一固定字节数与 SHA-256。
3. **散列固定**：`manifest.json` 固定每个样本的 SHA-256；测试文件另外固定 `manifest.json`
   自身的 SHA-256，任何样本改动都必须显式改测试才能通过。

B0 **不**断言新端行为：既不要求新端读取，也不断言新端拒绝或迁移这些样本
（`manifest.json` 的 `claims.new_end_behavior_asserted` 为 `false`）。上述结论只在
`scripts/lib/hard-cut-web.test.mjs` 的范围内成立。

## 诚实声明：这不是真实全量 profile

当前环境没有可用的旧版构建产物与已登录浏览器，因此**没有**真实捕获完整 Chrome user-data 目录。
`profile/` 是**手工重建的逻辑存储记录**，逐键逐值对齐基线代码实际写入的形状，
`generated_by` 与 `fixture_scope` 已在 `manifest.json` 标注：

- `generated_by`: `hand_authored_reconstruction_from_baseline_web_storage_contract`
- `fixture_scope`: `minimal_old_origin_storage_records`
- `claims.real_full_chrome_profile` / `claims.captured_from_live_browser`: `false`

限制同时写在 `manifest.json` 的 `limits` 中：这些文件是逻辑 dump，不能当作 IndexedDB LevelDB
快照挂载；`recorded_at` 只是租约算术的名义时间，冻结的租约截止时间在读取时已过期；
标签租约样本记录的是基线判定条件，不是一次真实 IndexedDB 事务录制。

## 文件与旧键

| 文件 | 旧存储 | 旧键 / 记录 |
| --- | --- | --- |
| `profile/indexeddb-auth-sessions.json` | IndexedDB `rovai-web-auth-v1` / `sessions` | 键 = 旧 origin，值 = `BrowserSession` |
| `profile/indexeddb-device-identity.json` | IndexedDB `rovai-web-device-v1` / `devices` | 键 = 旧 origin，值 = `BrowserDevice` |
| `profile/indexeddb-tab-leases.json` | IndexedDB `rovai-web-tab-owners-v1` / `leases` | 键 = tabId，值 = `{documentId, until}` |
| `profile/session-storage-tab-a.json` | sessionStorage（标签 A） | `rovai.web.auth.v1`、`rovai.web.session.v1`、`rovai.web.tab.v1`、`rovai.web.edits.v1`、`rovai.web.history.v1:<scope>` + `history.state` |
| `profile/session-storage-tab-b.json` | sessionStorage（标签 B，复制后分叉） | 同上，另含旧 `campId` → `threadId` 归一化入口与 `loom-native-send:*` 命令回执 |
| `profile/local-storage-tab-released.json` | localStorage | `rovai.web.released:<tabId>` = 释放该租约的 `documentId` |
| `profile/local-storage-presentation.json` | localStorage | `rovai.presentation:<origin>/<owner>:general` / `:appearance` |

样本内的 web storage 值一律是**原始字符串**（即旧代码 `setItem` 的字节），不预先解析。

## 场景

- **旧 origin 登录**：IndexedDB 按 origin 存放普通 Bearer 会话，`expiresAt: null`；
  每个标签另有 `rovai.web.auth.v1` 快照。没有任何编辑证明或草稿进入 auth 记录。
- **旧 origin 设备**：IndexedDB 按 origin 存放 64 位小写十六进制 `deviceId` 与展示标签；
  Host 仍是被撤销与否的唯一权威，样本不暗示设备仍有效。
- **两标签编辑**：标签 A 与标签 B 的 `clientId`、`proof`、编辑 scope、草稿各不相同；
  scope 形如 `<origin>/<ownerId>/<clientId>`，两个标签互读不到对方草稿。
- **标签归属**：标签 A 的 localStorage 释放标记 `rovai.web.released:<tabIdA>` 等于其租约
  `documentId`，满足基线的“同标签重载可回收”条件；标签 B 使用独立 tabId 与租约，
  复制标签无法凭继承的 sessionStorage 声明 A 的租约。
- **浏览器历史**：sessionStorage 的历史快照只有在 `window.history.state.rovai` 伴生标记
  匹配时才会被基线读取；标签 B 的旧 `campId` 目标会被基线读取器归一化为 `threadId`。

## 校验

```bash
node --test scripts/lib/hard-cut-web.test.mjs
```

测试不需要联网、Chrome、Rust 构建产物或 `node_modules`；它直接导入基线读取器，
用内存中最小化的 IndexedDB / storage / history 宿主重放这些冻结记录。
