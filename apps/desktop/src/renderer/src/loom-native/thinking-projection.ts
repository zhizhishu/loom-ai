// 来源 pibot@6741737 web/src/Host.tsx:4535（raw>live 的来源优先级思想：本层只读 threads.open 这一个 raw 来源，
// 没有 live 正文可覆盖；同一 entry id 不出两份思考。下方去重只是防重复行，不是实现来源优先级）
import type { AgentRunExecutionEvidenceView } from '@contracts'

/**
 * Core 唯一两条「可以出现在聊天里的思考块」事件。正文（`payload.text`）由 Core 侧遮蔽后下发，
 * Renderer 只负责原样展示：**这里不做任何遮蔽、正则清洗或内容猜测**，payload 不是
 * `{ itemId: string, text: string }` 形状就整行跳过（宁可少一个气泡，也不渲染来路不明的内容）。
 */
const THINKING_EVENT_TYPES = new Set(['agent.thought.block', 'agent.reasoning.summary.block'])

/**
 * 一条可直接渲染的思考块。`key` 是稳定 id，历史回读 / 刷新 / 重复快照都落在同一个 key 上。
 *
 * `key = agentRunId + executionEpoch + itemId` 依赖 **Core 的 `itemId` 逐消息可鉴别**：Pi 嵌 native
 * message id/ordinal、Claude 用 native message id、ACP 由 Core 单调合成（Core 侧正在补跨消息唯一性
 * 测试）。因此同一 run 的多条消息即使 contentIndex 从头计数也不会被并成一块；**Renderer 不再自行
 * 追加鉴别信息**（不加消息 id、不加下标），只信 Core 给的这三段。
 */
export type ChatThinkingEntry = {
  /** `agentRunId + executionEpoch + itemId`：同一块思考在任何一次快照里都是同一个 key。 */
  key: string
  agentRunId: string
  executionEpoch: number
  itemId: string
  sequence: number
  /** Core 已遮蔽的正文，原样保存（不 trim、不解析 markdown、不当 HTML）。 */
  text: string
  /**
   * Core 标记这一行正文已按上限截断（`AgentRunExecutionEvidenceView.isTruncated`）。
   * 只影响折叠体内的一行小字；**前端不提供「查看完整内容」之类的可点承诺**（Core 正在去掉按需读取
   * 完整证据的预览后缀）。
   */
  truncated: boolean
  occurredAt: string
}

/** 同一 run 的思考块：按 sequence 升序，直接照序渲染。 */
export type ChatThinkingGroup = {
  agentRunId: string
  entries: ChatThinkingEntry[]
}

/** 「这条 run 的思考挂在哪条助手消息里」需要的最小事实（`ThreadMessageView` 的子集）。 */
export type ThinkingAnchorMessage = {
  id: string
  sequence: number
  authorType: string
  sourceAgentRunId: string | null
}

/** 「这个 run 是否要挂、挂在哪」需要的最小事实（`AgentRunView` 的子集）；先后顺序由调用方按 run 排。 */
export type ThinkingAnchorRun = {
  id: string
  anchorMessageId?: string | null
}

/** 稳定 id 的唯一构造口径：三段缺一不可，跨 epoch 同名 itemId 不会串（epoch 隔离）。 */
export function thinkingEntryKey(agentRunId: string, executionEpoch: number, itemId: string): string {
  return [agentRunId, executionEpoch, itemId].join('\u0000')
}

/** payload 只有 `{ itemId, text }` 这一种形状算数；空正文也不出气泡（不造假空壳）。 */
function thinkingPayload(payload: unknown): { itemId: string; text: string } | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const { itemId, text } = payload as { itemId?: unknown; text?: unknown }
  if (typeof itemId !== 'string' || itemId === '') return null
  if (typeof text !== 'string' || text.trim() === '') return null
  return { itemId, text }
}

/**
 * `threads.open` 的 `executionEvidence` → 聊天里的思考块。
 *
 * 四步：**过滤**（只认两条思考事件）→ **校验形状**（payload 必须 `{itemId,text}`）→ **去重**
 * → **排序**（sequence 升序）；分组交给 `chatThinkingGroups`。纯函数，不读时间、不读 DOM。
 *
 * 去重的诚实口径：**本层只有一个 raw 来源**（`threads.open` 里已落库的行），不存在 live 正文可覆盖
 * ——Core/emit 的设计就是不把正文发给 Renderer。所以 PiBot 的 raw>live **来源优先级**在这里是
 * *结构性成立*（根本没有 live 来源），**不是**由这段代码实现的；同 key 取更高 sequence 只是对
 * 重复行（同一次快照里重复下发、投影修订）的**防御性去重**，不得据此宣称实现了来源优先级。
 */
export function chatThinkingEntries(
  evidence: readonly AgentRunExecutionEvidenceView[] | null | undefined
): ChatThinkingEntry[] {
  if (!evidence || evidence.length === 0) return []
  const byKey = new Map<string, ChatThinkingEntry>()
  for (const row of evidence) {
    if (!THINKING_EVENT_TYPES.has(row.eventType)) continue
    const shaped = thinkingPayload(row.payload)
    if (!shaped) continue
    if (typeof row.agentRunId !== 'string' || row.agentRunId === '') continue
    if (!Number.isFinite(row.executionEpoch) || !Number.isFinite(row.sequence)) continue
    const key = thinkingEntryKey(row.agentRunId, row.executionEpoch, shaped.itemId)
    const seen = byKey.get(key)
    // 防御性去重（不是来源优先级）：同 key 只留 sequence 更大的一行，等值保留先到的。
    if (seen && seen.sequence >= row.sequence) continue
    byKey.set(key, {
      key,
      agentRunId: row.agentRunId,
      executionEpoch: row.executionEpoch,
      itemId: shaped.itemId,
      sequence: row.sequence,
      text: shaped.text,
      truncated: row.isTruncated === true,
      occurredAt: typeof row.occurredAt === 'string' ? row.occurredAt : ''
    })
  }
  // ISO 之外只靠 sequence：同 sequence 用稳定 key 兜底，输出与输入顺序无关（重复快照渲染一致）。
  return [...byKey.values()].sort((left, right) => left.sequence - right.sequence || left.key.localeCompare(right.key))
}

/** 按 `agentRunId` 分组；组序 = 组内首条的 sequence（求值时只做一次投影）。 */
export function chatThinkingGroups(
  evidence: readonly AgentRunExecutionEvidenceView[] | null | undefined
): ChatThinkingGroup[] {
  const groups: ChatThinkingGroup[] = []
  const byRun = new Map<string, ChatThinkingGroup>()
  for (const entry of chatThinkingEntries(evidence)) {
    let group = byRun.get(entry.agentRunId)
    if (!group) {
      group = { agentRunId: entry.agentRunId, entries: [] }
      byRun.set(entry.agentRunId, group)
      groups.push(group)
    }
    group.entries.push(entry)
  }
  return groups
}

/** 聊天流按 run 取气泡的索引（活跃 run 与终态 run 用同一个），run 没有思考块时查不到。 */
export function chatThinkingByRun(
  evidence: readonly AgentRunExecutionEvidenceView[] | null | undefined
): Map<string, ChatThinkingEntry[]> {
  return new Map(chatThinkingGroups(evidence).map(group => [group.agentRunId, group.entries]))
}

/**
 * run → 承载它思考块的那条**助手消息** id（查不到就不在表里，调用方用同款助手气泡壳顶上）。
 *
 * 主口径是「该 run 自己产出的助手回复」：`message.sourceAgentRunId === run.id`，与
 * `conversation-run-presence.ts` 判 ownMessage 的口径一致。**`AgentRunView.anchorMessageId` 不是那条
 * 回复**：Core 领活时把它写成触发消息（`delivery_queue.rs` 取 `delivery.message_id`）。
 * 触发者也可能是助手；即使旧消息缺少 sourceAgentRunId，也不能证明它是本 run 的回复，
 * 所以绝不以输入锚点兜底。没有可证明归属的回复时，调用方用 ThinkingShell。
 *
 * **绝不挂到别的 run 的回复上**：run B 由 A 的公开消息触发时，B 的 anchor 可能正指向 A 的回复；
 * 若把 B 的思考并进 A 的气泡，就违反「并入**该 run 自己**的助手回复气泡」。归属别的 run 的消息
 * 一律不锚，调用方改用 ThinkingShell。把助手思考塞进用户气泡同理是明确错误。
 *
 * 同一 run 有多条助手回复时挂**最早那条**（思考发生在它的正文之前）。纯函数，不读时间、不读 DOM。
 */
export function chatThinkingAnchors(
  runs: readonly ThinkingAnchorRun[],
  messages: readonly ThinkingAnchorMessage[]
): Map<string, string> {
  // 每条 run 的助手回复里 sequence 最小的一条（= 该 run 的第一条回复）。
  const replyByRun = new Map<string, ThinkingAnchorMessage>()
  for (const message of messages) {
    if (message.authorType !== 'agent' || !message.sourceAgentRunId) continue
    const seen = replyByRun.get(message.sourceAgentRunId)
    if (seen && seen.sequence <= message.sequence) continue
    replyByRun.set(message.sourceAgentRunId, message)
  }
  const anchors = new Map<string, string>()
  for (const run of runs) {
    const reply = replyByRun.get(run.id)
    if (reply) anchors.set(run.id, reply.id)
  }
  return anchors
}
