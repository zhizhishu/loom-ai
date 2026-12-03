---
document_type: model-context-change
version: v1.72
authority: confirmed-model-context-change
revision: 1
confirmed_revision: 1
confirmation_status: confirmed
confirmed_by: 用户
confirmed_at: 2026-12-03
last_updated: 2026-12-03
---

# 每个助手独立记忆：已确认变更说明

宝宝2026-12-03拍板：每个助手记忆完全独立，群聊也不共享，取代11-19个人资料全局共享。

用户已二次明确批准整套方案，并指定此文件记录上述 revision 的确认；不是实施者代替用户确认。

## 二次确认

用户已二次明确批准本文件 revision 1（`confirmed_revision: 1`、`confirmation_status: confirmed`、
`confirmed_by: 用户`、`confirmed_at: 2026-12-03`）的整套方案，并指定本文件记录该确认；不是实施者
代替用户确认。本节只复述上述既有确认记录，不新增授权。

## 变更前

Memory View、search/read、projection 与 Session Memory Entrypoint 对 Hearth 全局可见；Companion 按
companionAgentId 与来源项目过滤；Relationship 的 Mutual 对双方可见，Directed 对 directedActorAgentId
可见，并检查群成员/来源项目。Memory Entrypoint 的完整输出结构为：

```text
### Hearth

| Memory ID | Kind | Retrieval Keys |
|---|---|---|
<每条 Hearth 索引行>

### Companion

| Memory ID | Kind | Retrieval Keys |
|---|---|---|
<每条本助手 Companion 索引行>

### Relationships

| Counterparty | Memory ID | Kind | Retrieval Keys |
|---|---|---|---|
<每条可见关系索引行>

### Memory content

#### <memoryId> (<第一个 retrievalKey，缺失则 memory>)

<在总预算内的 body>

Discovery index plus bounded current Memory content. Use `loom memory read` for access state or entries outside the budget before relying on them.
```

空组省略；无索引时整个文本为 `No Memory indexed at Session start; use `loom memory search` when needed.`
（内层反引号属于原始文本）。候选 accept 可发布 Hearth；create/write/supersede(Create) 可创建共享记忆。
同一 Run 已冻结的 claim/bootstrap 可重用旧 Memory Entrypoint；旧原生 Session 可能仍留有已注入共享内容。

## 变更后

沿用上述文本、列、行格式及空文本，只改变选择：Hearth 组永远省略，Mutual 永不入选；Companion
仅选 companionAgentId 等于本次实际执行 agentId 且符合项目过滤的记忆；Directed 仅选
 directedActorAgentId 等于执行 agentId 且符合既有关系成员/项目条件的记忆。Pi 没有例外。
Memory content 只从上述同一可见集合选取，observedMemoryRevisions 也只能包含这个集合。
view/search/read/projection 与直接 Entrypoint 注入必须同样收口，不能通过另一个入口读到共享内容。
旧冻结 claim/bootstrap 不得重放含共享/其他助手内容的 Memory Entrypoint；不能重写历史证据伪装为新证据。

所有新记忆归实际学习助手；Agent write 的 Companion/Directed owner 由认证执行身份约束，不信任传入的
其他助手 ID。create、write、supersede(Create)、accept 均禁止新 Hearth/Mutual 共享写入；旧 review
候选留存供用户查看/拒绝，accept 不再发布公共记忆。派活只交任务，不自动携带派活助手的记忆。

旧 Hearth/Mutual 原行零改写，解释为“未分配”，所有助手不可读；list/get/export 仍是纯用户读取。
用户 operation 的完整新增请求 shape：

```ts
{ commandId: string, command: {
  memoryId: string,
  expectedVersion: number,
  companionAgentId: string
} }
```

operation 名为 `memory.assign`，只允许 User。不存在可选归属/复制参数。它将一条未分配的 active 或
retired 原行改成指定助手的 Companion；forgotten 拒绝。StoredCommandResult.payload 保留原
memoryId、revisionId 并返回新 version。ID、revision、provenance、lifecycle、记忆条数不变；不以
supersede 或新 revision 冒充分配。复用现有 Gateway 幂等、CAS 和 active 容量检查。

## 明确不变

不改群聊即时消息、接收者、历史可见性、Task/派活消息或用户对全部记忆的管理权限；不改其他 Bootstrap
section、Dynamic Context shape/顺序、历史选择预算、Runtime/工具权威或来源证据。原索引预算
Companion 32、每个关系 12、关系合计 24，正文 topK 12、总计 4096 UTF-8 bytes 保持。Hearth 原
16 条预算不再产生可见结果。记忆原始来源不因归属变化而伪造。

## 合同与版本轴

保持数据库结构、context_contract v6、Native Session Bootstrap v6、formatter/profile/manifest 版本轴；
不为本次选择收紧升版引入 DDL。历史 bootstrap/claim 仍是审计证据，不改写冻结记录；旧选择不能继续
交给模型。实施需与当前 Memory Capture、Memory 读写不变量及既有命令事务保持一致。

## 迁移、失效与恢复策略

不做读取时迁移、不批量更新旧 Hearth/Mutual。每次首次 assignment 写前使用 SQLite 一致快照备份，
放在应用私有 data 目录下（不硬编码开发路径），备份失败不更新；命令失败依赖事务回滚零更新。
幂等回放不再次分配，不改变 ID/revision。用户可在停止 Core 后按既有数据库恢复流程恢复一致快照；
不要在运行中用文件拷贝覆盖 WAL 数据库。

上线由既有停止/cleanup 机制先停止旧 Run，在执行根清理门槛通过后切换新原生 Session，不能运行中
随意 clear_native_session。旧冻结 claim/bootstrap 不符合新隔离规则时拒绝继续投递，要求新 Run/Session，
不静默重算历史证据、不仅改未来 search/read。停旧 Run/新 Session 是用户明确批准的切换边界。

## 验证与关键负向测试

扩展既有 memory/context/team_tool owners：群里 A/B 和 Pi 都不读 Hearth/Mutual/其他助手 Companion，
Directed 仅 actor 可读；项目过滤和即时消息共享正向断言保持。覆盖 view/search/read/projection/直接
注入、旧冻结 claim/bootstrap 拒绝；越权来源与共享写入各入口拒绝，review accept 不发布。
覆盖 active/retired 原位分配前后条数、ID/revision/provenance/lifecycle 不变，forgotten/非 User/CAS/
容量/备份失败零更新、Gateway 回放与事务回滚。不得放松合法负向断言。

本机不运行 cargo、pnpm 构建、服务或真实用户库。Colab 使用隔离 fixture，先 `cargo test -p loom-core
--lib --features slow-tests memory -- --list`、context/team_tool 同样列出并确认非零，再定向运行
三组，随后 `pnpm typecheck`；slow-tests 已包含 extended-tests。全量 cargo 留最终合入。
测试结果在实际执行后记录，不把未运行当通过。

### Single Chat charter 固定 digest 核对

本线不改动 charter 文件本身；只把 `crates/loom-core/src/context.rs` 中过期的 Single Chat charter
固定 digest 断言更新为实际值 `sha256:09972339c6e890a1f0e66071ae2575702801c2238738b25a4989dc1a6c40af60`
（对 `crates/loom-core/resources/charter-rovai-single-chat.md` 全部 1531 字节原样哈希，与
`sha256_text` 口径一致）。导致旧固定值
`sha256:6530980b19f0e4f1e9cea8d7cebcce01dc552078b571ad3728845724112a5c6b` 过期的 wording 变更
发生在上游 6c6aeef2（2026-11-30，"Rename user-facing programs to LOOM"）：charter 两条要点里的
CLI 命令示例由 `rovai` 前缀改为 `loom` 前缀（`rovai single-chat history` → `loom single-chat history`；
`rovai thread search`、`rovai thread read`、`rovai mission list|get` 同步改为 `loom …`），
其余文字不变。该过期早于本线基准 7b6913ee，非本线引入。同步更新同测试中紧随其后的
`SINGLE_CHAT_GUIDANCE` 固定 digest 为实测值
`sha256:e35414387d4742f921d9a8cc1d1367e2e6a760676dacaa117b8530797c4553a4`。

## 实施记录

2026-12-03：后端新增用户 `memory.assign`，使用现有私有存储与 SQLite Backup API；无 DDL、无新依赖。
原 owner 适配隔离规则，补充原位分配/一致备份/失败回滚及冻结旧输入不可 dispatch 的 fixture。
本机仅只读 diff 检查，未运行 Rust 或 TypeScript；Colab 定向测试与 fresh Astra 审查仍待执行。
前端、架构和 notices 由另一 worker 负责。

### 部署切换（不操作真实用户库）

1. 暂停新投递，使用既有 `agentRuns.cancel` 停止旧 queued/running/waiting Run；等待 Runtime 清理完成，
   包括已取消终态 Run 的 `cancel_acknowledged_at`，不能只看终态便认为原生进程已退出。
2. 已停止的失败/取消 batch 如需续做，调用 `agentRuns.continue`，传 `useNewSession: true`；
   `delivery_queue.rs` 的 lane 与执行根 cleanup 门槛通过后才调用 `clear_native_session`。
3. 其他旧 Conversation（包括没有可续做 batch 的已结束 Session）使用既有
   `conversations.restartNativeSession`，带当前 conversationId/expectedVersion；该命令只允许用户且
   有 queued/running/waiting 工作时拒绝。运维必须先完成步骤 1 的 cleanup，再调用，不绕过此顺序。
4. 切换版本后恢复投递并创建新 Run。旧 claim/bootstrap/manifest 保留作审计，不重写；新策略摘要
   写入既有 authorization_basis_digest，不提升 context_contract 或新增列。真实和 prospective snapshot、
   bootstrap 重用、manifest 重用、输入准备与 dispatch 门槛拒绝旧摘要；Single Chat 仍为空记忆。
5. 先在隔离副本验证恢复/分配/新 Session；失败时停 Core 后恢复分配前 SQLite 一致快照。
   不将恢复旧版本解释为继续允许助手读取共享记忆，不在运行中覆盖主库/WAL。

现有停止和新 Session API 足够；本轮不新增切换框架、不直接批量改 Conversation。
新增 assignment 测试拥有独立事务/文件失败语义，较低层容量测试不能证明备份与回滚；冻结 guard 测试
拥有旧持久化输入的兼容拒绝语义。其他场景扩展原 memory/context/team_tool owner，不新增并行测试框架。
