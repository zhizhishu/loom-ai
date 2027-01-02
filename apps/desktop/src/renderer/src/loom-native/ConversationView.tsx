import { ApprovalDockBar } from './ApprovalDockBar'
import { ChatFileDeliveryCard } from './ChatFileDeliveryCard'
import { loadThreadWorkspaceFiles, deliveredFilesByMessage, type ChatDeliveredFile } from './chat-file-delivery'
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type TouchEvent as ReactTouchEvent } from 'react'
import { composerDocumentFromText, validateComposerDocument } from '../composer-document'
import { uiAttribute } from '../interface-language'
import { writeClipboardText } from '../clipboard'
import type { ActionApprovalView, AgentRunExecutionBlock, AgentRunView, DomainEventView, HostPlatformKey, ThreadMessageView } from '@contracts'
import type { AgentProfile, ArtifactSelection, ConversationItem, ThreadSnapshot, WorkBundle } from './types'
import type { ThreadClient } from '../camp-client'
import type { RuntimeSetupRead } from './runtime-setup-service'
import { ComposerModelPicker, type ComposerModelCatalog, type RuntimeSaved } from './ComposerModelPicker'
import { AgentMarkdown } from './AgentMarkdown'
import { AgentOpenUiProvider, type AgentOpenUiHost } from './AgentOpenUiButton'
import { PiQuestionCard } from './PiQuestionCard'
import { questionKey, type PiAnswer, type PiQuestion } from './pi-questions'
import { Avatar, type BotLivingState } from './Avatar'
import { TaskCapsule } from './TaskCapsule'
import { GroupAvatar } from './GroupAvatar'
import { ContextActionMenu, type ContextActionItem } from './ContextActionMenu'
import { useSortableList } from './useSortableList'
import { composerRecipients, mentionRecipient } from './group-mentions'
import { parallelEligible, parallelRecipients, parallelRosterIssue, type ParallelReason } from './parallel-targets'
import { MentionPopup } from './MentionPopup'
import { ComposerVoiceButton } from './ComposerVoiceButton'
import { SlashCommandPopup } from './SlashCommandPopup'
import { slashCommandsForDraft, type SlashCommand } from './slash-commands'
import { completeMention, liveMentionQuery, mentionOptions, mentionQuery, mentionScope, type MentionMember, type MentionQuery } from './mention-completion'
import { useComposerSendPreference } from './ComposerSendPreference'
import { Icon, IconButton } from './icons'
import { MessageAttachments, PendingAttachments, addPickedAttachments, pasteAttachments, type AttachmentPreviewLoader } from './UserAttachments'
import { USER_ATTACHMENT_ACCEPT } from './user-attachments'
import { RunEventLine, RunProgress, ThinkingLoader, showRunEvent, type RunProgressSource } from './RunningActivity'
import { ThinkingBubbles, ThinkingShell } from './ThinkingBubble'
import { snapshotThinkingByRun, toolEvidenceRevision } from './useLoomData'
export { mergeLiveThinking, snapshotLiveThinking, type LiveThinkingUpdate } from './useLoomData'
import { chatThinkingAnchors, type ChatThinkingEntry } from './thinking-projection'
import { manualRetryUx } from './retry-ux'
import { formatExecutionDuration } from '../execution-run-summary'
import { agentRunPresentation, buildLiveExecutionProgress, liveRuntimeEventFromExecutionEvidence } from '../../../shared/execution-presentation'
import type { ToolProgressItem } from '../execution-tool-grouping'
import { selectCompletePresentableExecutionEvidence, ToolActivityGroup } from '../ExecutionToolGroup'
import { ExecutionStatusGlyph } from '../ExecutionStatusGlyph'
import { useFollowedDisclosure } from '../execution-disclosure'
import { useExecutionWindow } from '../useExecutionWindow'
import { wakeRestoreLines } from './wake-restore'
import { approvalAging, approvalAgingText } from './approval-aging'
import { AgentCitationContext, type CitationContextValue, type CitationReference } from './AgentCitations'
import { CollapsibleMessage } from './CollapsibleMessage'
import { ArtifactQuoteChip, ArtifactQuoteLine } from './ArtifactQuote'
import { splitQuote, withQuote, type ArtifactQuote } from './artifact-quote'
import { bottomUnreadCount, UnreadPill } from './UnreadPill'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from './EmptyState'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import { RuntimeFailureNotice } from '../RuntimeFailureNotice'
import { RuntimeInstallationGuide } from '../RuntimeInstallationGuide'
import { runtimeInstallGuide } from '../runtime-install-guide'
import { isNewConversationMemberAvailable, newConversationMemberStatus } from '../new-conversation-availability'
import { shouldSendComposerKey } from '../../../shared/shortcuts'
import { adapterLabel } from '../runtime-products'
import { hasThreadResults, resultStatusLabel, sourceQuoteLookup, threadResultEntries, type ThreadSegment } from './thread-artifacts'
import { ThreadResults } from './ThreadResults'
import { ThreadFindBar } from './ThreadFindBar'
import type { ComputerAgentPort } from './host-services'
import { CURRENT_USER_LABEL, HOST_DEFAULT_ROOT_LABEL, displayAgentCopy } from '../seed-copy'
import { formatThreadTitle } from '../camp-title'
import { steerTargetsFor, type SendThreadMessageInput } from './service'
import { classifyMidturn, isActiveRootRun } from './progress-question'
import { ForegroundAsk, useForegroundAsk } from './ForegroundAsk'
import { knownSubagentUsage, subagentUsageText, type SubagentUsage } from './subagent-usage'
import type { OutgoingSend } from './outgoing-sends'
import './run-status.css'
import './conversation-rokbot.css'

/** 群成员系统行（验收 C2）：由 timeline 的群成员变更事件生成，是聊天流条目，不写库、不进「会话记录」。 */
export type MemberSystemLine = {
  key: string
  eventId: string | null
  agentId: string | null
  kind: 'added' | 'removed'
  text: string
  createdAt: string
}

/** 聊天流条目：消息、群成员系统行、子代理审计行与 run 事件按时间合并后的统一形状。 */
type ChatFlowEntry =
  | { kind: 'message'; key: string; at: string; message: ThreadMessageView }
  | { kind: 'member-line'; key: string; at: string; line: MemberSystemLine }
  | { kind: 'subagent-line'; key: string; at: string; line: SubagentActivityLine }
  | { kind: 'run-event'; key: string; at: string; run: AgentRunView }
  | { kind: 'outgoing'; key: string; at: string; send: OutgoingSend }

const EMPTY_OUTGOING: readonly OutgoingSend[] = []
const EMPTY_MESSAGE_IDS: readonly string[] = []

type ChatAnnouncement = { id: string; text: string }

const CHAT_ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'waiting'])
const runIsLive = (run: AgentRunView): boolean => run.status === 'running'

/** A steer can reuse a run id. Each thought belongs to the next reply from that run, never its input. */
function placeThinking(messages: readonly ThreadMessageView[], entriesByRun: ReadonlyMap<string, ChatThinkingEntry[]>,
  runs: ReadonlyMap<string, AgentRunView>) {
  const replies = new Map<string, ThreadMessageView[]>()
  const byMessage = new Map<string, ChatThinkingEntry[]>()
  const pending = new Map<string, ChatThinkingEntry[]>()
  let lastSequence = -Infinity
  for (const message of messages) {
    lastSequence = Math.max(lastSequence, message.sequence)
    const id = message.sourceAgentRunId
    if (message.authorType !== 'agent' || !id || !entriesByRun.has(id)) continue
    const group = replies.get(id)
    if (group) group.push(message)
    else replies.set(id, [message])
  }
  for (const [id, entries] of entriesByRun) {
    const run = runs.get(id)
    if (!run) continue
    const group = replies.get(id)
    // Borrow immutable projections for unchanged history instead of rejoining all of it on each delta.
    if (!group) { pending.set(id, entries); continue }
    const terminal = !CHAT_ACTIVE_RUN_STATUSES.has(run.status)
    if (terminal && group.length === 1) { byMessage.set(group[0].id, entries); continue }
    group.sort((a, b) => a.sequence - b.sequence)
    const last = group[group.length - 1]
    const fallback = terminal || (last.sequence === lastSequence && !last.body.trim()) ? last : undefined
    const boundaries = group.map(message => Date.parse(message.createdAt) + 50)
    for (const entry of entries) {
      const at = Date.parse(entry.occurredAt)
      // Tolerate timestamp rounding and retain the original first-reply fallback for undated evidence.
      const reply = group.find((_, index) => !(at > boundaries[index])) ?? fallback
      const target = reply ? byMessage : pending
      const key = reply?.id ?? id
      const bucket = target.get(key)
      if (bucket) bucket.push(entry)
      else target.set(key, [entry])
    }
  }
  return { byMessage, pending, lastSequence }
}

type LiveRunFace = { runId: string; epoch: number; sequence: number; state: 'streaming' | 'thinking' | 'working' | 'searching' }
type EvidenceRow = ThreadSnapshot['executionEvidence'][number]
const SEARCH_ACTIVITY = /search|grep|glob|find|list_?dir|web_?search|fetch|memory|lookup|query|tavily|bing/i

/** Only inspect activity labels; never display or scan tool output, arguments or thought text. */
function searchingEvidence(row: EvidenceRow | undefined): boolean {
  if (!row) return false
  const matches = (value: unknown) => typeof value === 'string' && SEARCH_ACTIVITY.test(value)
  const labels = (value: unknown) => {
    if (!value || typeof value !== 'object') return false
    const fields = value as Record<string, unknown>
    return [fields.title, fields.toolName, fields.tool, fields.name, fields.summary, fields.inputSummary].some(matches)
  }
  const payload = row.payload
  return matches(row.eventType) || matches(row.canonical?.toolName) || matches(row.canonical?.semanticKind)
    || labels(row) || labels(payload) || Boolean(payload && typeof payload === 'object' && 'item' in payload && labels(payload.item))
}

function streamingEvidence(row: EvidenceRow | undefined) {
  return row?.eventType === 'agent.text.delta' || (row?.kind === 'narration' && (row.phase === 'started' || row.phase === 'updated'))
}

const IDLE_DELAY = 90_000

function useDrowsy(idleKey: string | null): boolean {
  const [asleepFor, setAsleepFor] = useState<string | null>(null)
  useEffect(() => {
    setAsleepFor(null)
    if (!idleKey) return
    // Moving the pointer changes a deadline, not React state or a timer on every frame.
    let deadline = Date.now() + IDLE_DELAY
    let timer: number | undefined
    const check = () => {
      const remaining = deadline - Date.now()
      if (remaining > 0) { timer = window.setTimeout(check, remaining); return }
      timer = undefined
      setAsleepFor(idleKey)
    }
    const wake = () => {
      deadline = Date.now() + IDLE_DELAY
      if (timer !== undefined) return
      setAsleepFor(null)
      timer = window.setTimeout(check, IDLE_DELAY)
    }
    timer = window.setTimeout(check, IDLE_DELAY)
    const events = ['pointermove', 'pointerdown', 'click', 'keydown', 'input', 'focusin', 'touchstart']
    for (const name of events) window.addEventListener(name, wake, true)
    return () => {
      window.clearTimeout(timer)
      for (const name of events) window.removeEventListener(name, wake, true)
    }
  }, [idleKey])
  return idleKey !== null && asleepFor === idleKey
}

function useHeaderLivingState(run: AgentRunView | undefined, pending: 'blocked' | 'waiting' | null, streaming: boolean,
  latestRun: AgentRunView | null, snapshot: ThreadSnapshot | null, observed: LiveRunFace | null,
  hasDraft: boolean, conversationId: string | undefined): BotLivingState {
  const tail = snapshot?.messages.at(-1)
  const drowsy = useDrowsy(run || pending || streaming || hasDraft ? null : JSON.stringify([
    conversationId, snapshot?.thread.id, tail?.id, tail?.version, latestRun?.id, latestRun?.endedAt, snapshot?.timeline?.at(-1)?.globalSequence
  ]))
  // Reopening history must not replay an old result. Only the remaining part of the flash is shown.
  const failed = latestRun?.status === 'failed'
  const endedAt = failed ? latestRun.endedAt ?? latestRun.updatedAt : latestRun?.status === 'succeeded' ? latestRun.endedAt : null
  const duration = failed ? 5000 : 2200
  const expiresAt = endedAt ? Date.parse(endedAt) + duration : 0
  const [expired, setExpired] = useState(0)
  useEffect(() => {
    const remaining = expiresAt - Date.now()
    if (!(remaining > 0 && remaining <= duration)) return
    const timer = window.setTimeout(() => setExpired(expiresAt), remaining)
    return () => window.clearTimeout(timer)
  }, [expiresAt, duration])
  if (pending) return pending
  if (streaming) return 'streaming'
  if (!run) {
    const remaining = expiresAt - Date.now()
    if (expiresAt !== expired && remaining > 0 && remaining <= duration) return failed ? 'failed' : 'finished'
    return hasDraft ? 'listening' : drowsy ? 'drowsy' : 'idle'
  }
  if (run.status === 'queued') return 'spawning'
  const latest = snapshot?.executionEvidence?.findLast(row => row.agentRunId === run.id && row.executionEpoch === run.executionEpoch)
  const live = runIsLive(run) && observed?.runId === run.id && observed.epoch === run.executionEpoch
    && (!latest || observed.sequence >= latest.sequence) ? observed : null
  const current = live && latest && live.sequence > latest.sequence ? undefined : latest
  if (live?.state === 'streaming' || streamingEvidence(current)) return 'streaming'
  if (live?.state === 'searching' || searchingEvidence(current) || SEARCH_ACTIVITY.test(run.inputSummary ?? '')) return 'searching'
  if (live) return live.state
  if (latest?.kind === 'reasoning_summary') return 'thinking'
  if (latest?.kind === 'tool_call' || latest?.kind === 'command' || run.waitReason === 'action_execution' || (run.executionToolCount ?? 0) > 0) return 'working'
  return 'thinking'
}

/** DomainEventView.payload 是 unknown：只有能在 payload 里归属到 agentId 的事件才出系统行，不做猜测。 */
function memberEventPayloadAgentId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const agentId = (payload as { agentId?: unknown }).agentId
  return typeof agentId === 'string' && agentId !== '' ? agentId : null
}

function memberEventKind(eventType: string): 'added' | 'removed' | null {
  if (eventType === 'camp.member_added' || eventType === 'thread.member_added') return 'added'
  if (eventType === 'camp.member_removed' || eventType === 'thread.member_removed') return 'removed'
  return null
}

// --------------------------------------------------------------- 可选投影字段（结构化读取）

/**
 * contracts 不在本次改动范围：两个可选投影字段用**本地结构化类型**读，形状不符就整行跳过。
 * 两个字段都是「有就用、没有就当不存在」，所以旧 Core / 旧快照下本文件不多出任何节点。
 */
function optionalSnapshotField(snapshot: ThreadSnapshot | null | undefined, field: 'liveThinking' | 'subagentActivity'): unknown {
  return snapshot && typeof snapshot === 'object' ? (snapshot as unknown as Record<string, unknown>)[field] : undefined
}

/** 非负有限数；其它一律当「没有这个事实」，绝不用 0 兜底伪造。 */
function optionalCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

// ------------------------------------------------------------- 子代理审计行（可选投影）

/**
 * 子代理审计行的前端**最小形状**：Core 的投影若下发，只带这些字段（任务/提示词/摘要原文不在这里，
 * 那是 Core 侧遮蔽后的事）。`status` 同时接受审计事件名（started/usage/rejected）与终态值
 * （completed/failed/cancelled/timed_out/budget_exceeded）；仓库里没有单独的 running/completed
 * 审计事件，“运行中”由 started 之后、terminal 之前的事实表达。
 */
export type ThreadSubagentActivity = {
  key: string
  parentAgentRunId: string
  executionEpoch: number
  status: string
  startedAt: string
  updatedAt: string
  /** 只在 Core 已遮蔽后才可能出现；前端当纯文本，不解析 markdown/HTML。 */
  summary?: string | null
  durationMs?: number | null
  usage?: SubagentUsage | null
}

/** 结构化读取 `snapshot.subagentActivity`：形状齐全的行才进聊天流，其余整行跳过。 */
export function snapshotSubagentActivity(snapshot: ThreadSnapshot | null | undefined): ThreadSubagentActivity[] {
  const raw = optionalSnapshotField(snapshot, 'subagentActivity')
  if (!Array.isArray(raw)) return []
  const rows: ThreadSubagentActivity[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    if (typeof row.key !== 'string' || row.key === '') continue
    if (typeof row.parentAgentRunId !== 'string' || row.parentAgentRunId === '') continue
    if (typeof row.status !== 'string' || row.status === '') continue
    const executionEpoch = optionalCount(row.executionEpoch)
    if (executionEpoch === null) continue
    rows.push({
      key: row.key,
      parentAgentRunId: row.parentAgentRunId,
      executionEpoch,
      status: row.status,
      startedAt: typeof row.startedAt === 'string' ? row.startedAt : '',
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
      summary: typeof row.summary === 'string' && row.summary.trim() !== '' ? row.summary : null,
      durationMs: optionalCount(row.durationMs),
      usage: knownSubagentUsage(row.usage)
    })
  }
  return rows
}

const SUBAGENT_TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'budget_exceeded', 'rejected'])

/** 同一 child call 的多个审计行只留一行：状态越靠后越算数，时间取最早那一次。 */
function subagentStatusRank(status: string): number {
  if (SUBAGENT_TERMINAL_STATUSES.has(status)) return 5
  if (status === 'usage') return 3
  if (status === 'running') return 2
  return 1
}

/**
 * 状态词只描述审计行到过的阶段，不推测模型内部细节。
 * `live` 为 false 时**不许**说「运行中」：旧执行轮次的 started/usage 行是历史，
 * 现在这个 epoch 已经结束、或者父 run 已经换到更新的轮次。
 */
function subagentStatusText(status: string, live: boolean): string {
  if (status === 'completed') return '子代理已完成'
  if (status === 'failed') return '子代理失败'
  if (status === 'cancelled') return '子代理已取消'
  if (status === 'timed_out') return '子代理超时'
  if (status === 'budget_exceeded') return '子代理超出预算'
  if (status === 'rejected') return '子代理被拒绝'
  if (status === 'started') return '子代理已启动'
  if (status === 'usage' || status === 'running') return live ? '子代理运行中' : '子代理未完成'
  // 不认识的终态词原样带上，不猜语义。
  return `子代理 · ${status}`
}

/** 复用既有 formatter 的措辞（秒/分/小时），只把毫秒差交给它，不另写一套时长表。 */
export function subagentDurationText(durationMs: number): string {
  const end = Math.max(0, Math.round(durationMs))
  return formatExecutionDuration(new Date(0).toISOString(), new Date(end).toISOString())
}

/** 聊天流里的一行子代理活动：`live` 只在父 run 仍在运行且还没有终态行时为真。 */
export type SubagentActivityLine = {
  key: string
  at: string
  status: string
  live: boolean
  text: string
  detail: string | null
}

/**
 * 折叠 Core 下发的子代理审计行：一个 child call 只出一行紧凑活动行（状态取最靠后的一个，
 * 耗时/用量/已遮蔽摘要按事实拼接）。父 run 不在运行、或已经有终态行时**不出脉冲**，
 * 不把一个已经结束的子代理画成永动机。
 *
 * 分组口径：`parentAgentRunId + executionEpoch + key`。同名 child call 跨执行轮次不能并成一行
 * （继续对话会把 epoch 推上去）；归属不到当前快照 run 的行整行跳过。更早轮次的行仍当历史保留
 * （那是这个 run 真实发生过的审计），但**比 run 当前轮次还新**的行不可能存在，一律丢掉。
 * 纯函数，输入为空就返回空数组（旧快照零节点）。
 */
export function subagentActivityLines(
  rows: readonly ThreadSubagentActivity[],
  runs: readonly Pick<AgentRunView, 'id' | 'status' | 'executionEpoch'>[]
): SubagentActivityLine[] {
  if (rows.length === 0) return []
  const parents = new Map(runs.map(run => [run.id, run]))
  const byKey = new Map<string, { parent: Pick<AgentRunView, 'id' | 'status' | 'executionEpoch'>; rows: ThreadSubagentActivity[] }>()
  for (const row of rows) {
    const parent = parents.get(row.parentAgentRunId)
    if (!parent) continue
    if (row.executionEpoch > parent.executionEpoch) continue
    const groupKey = [row.parentAgentRunId, row.executionEpoch, row.key].join('\u0000')
    const group = byKey.get(groupKey)
    if (group) group.rows.push(row)
    else byKey.set(groupKey, { parent, rows: [row] })
  }
  const lines: SubagentActivityLine[] = []
  for (const group of byKey.values()) {
    const list = group.rows
    const ordered = [...list].sort((left, right) => subagentStatusRank(left.status) - subagentStatusRank(right.status)
      || left.updatedAt.localeCompare(right.updatedAt))
    const latest = ordered[ordered.length - 1]
    const first = [...list].sort((left, right) => (left.startedAt || left.updatedAt).localeCompare(right.startedAt || right.updatedAt))[0]
    const durationMs = list.reduce<number | null>((max, row) => row.durationMs === null || row.durationMs === undefined
      ? max : Math.max(max ?? 0, row.durationMs), null)
    const usage = [...list].reverse().map(row => row.usage).find(Boolean) ?? null
    const summary = [...list].reverse().map(row => row.summary).find(value => typeof value === 'string' && value.trim() !== '') ?? null
    // 脉冲只给「当前执行轮次 + 父 run 正在跑 + 还没有终态行」的子代理：
    // 旧轮次留下的 started/usage 行当历史，绝不能在更新的 epoch 跑着的时候继续闪。
    const live = !SUBAGENT_TERMINAL_STATUSES.has(latest.status)
      && group.parent.status === 'running'
      && latest.executionEpoch === group.parent.executionEpoch
    const detail: string[] = []
    if (durationMs !== null) detail.push(subagentDurationText(durationMs))
    const usageText = subagentUsageText(usage)
    if (usageText) detail.push(usageText)
    if (summary) detail.push(summary.length > 240 ? `${summary.slice(0, 240)}…` : summary)
    lines.push({
      key: `subagent:${latest.parentAgentRunId}:${latest.executionEpoch}:${latest.key}`,
      at: first.startedAt || first.updatedAt,
      status: latest.status,
      live,
      text: subagentStatusText(latest.status, live),
      detail: detail.length > 0 ? detail.join(' · ') : null
    })
  }
  return lines.sort((left, right) => left.at.localeCompare(right.at) || left.key.localeCompare(right.key))
}

// ---------------------------------------------------------------- 工具行（复用既有组件/分页 API）

/** 已按既有 presentation 折好的工具组：分页读取在外层，这里只负责画。 */
type ChatToolGroup = {
  block: AgentRunExecutionBlock
  items: ToolProgressItem[]
  complete: ReturnType<typeof selectCompletePresentableExecutionEvidence>
}

/**
 * 当前 run 的真实工具行：读的是**既有分页 API**（`agentRunExecution.page|changes`，`projection:'blocks'`），
 * 渲染仍然交给既有 `ToolActivityGroup`（工具卡一个字都不重写），证据行折成 `ToolProgressItem`
 * 也走既有 `shared/execution-presentation`。`tailOnly` 只取最后一块：聊天里要的是「现在在做什么」，
 * 展开某一块时 `ToolActivityGroup` 继续用同一个读取窗口分页。
 *
 * 读取窗口由外层 `RunChatActivity` 持有：运行中常读，终态 run 首次展开后才读；正文收起后
 * 仍然挂着，折叠动画才有东西可动。这里只负责画：错误行、工具组与文件预览错误。
 *
 * 刷新驱动：`liveRevision` 是**最近一次授权读取的快照**（`unknown`，只用作依赖值），所以即使 run 的
 * 标量（version / updatedAt / evidence change sequence）与全局事件序号都没变，只要会话重读出新的
 * 快照对象（工具/动作带回来的内存更新，不含已识别的纯正文增量），这个尾部窗口也会去拉 `agentRunExecution.changes`。
 * 浏览器端另有现成的 `client.onInvalidated` resync 通道（tailOnly 分支）作为第二条。
 */
function RunChatTools({ threadId, run, live, visible, reading }: {
  threadId: string; run: AgentRunView; live: boolean
  visible: ChatToolGroup[]; reading: ReturnType<typeof useExecutionWindow>
}) {
  // 文件预览失败是真实错误：留下可见的一行，不允许被 `() => undefined` 吃掩。
  const [fileError, setFileError] = useState<string | null>(null)
  if (reading.error) return <p className="ln-chat-tools-state" data-slot="run-tools-error" role="alert">{uiAttribute('暂时加载不了工具记录')}
    <button type="button" onClick={() => { void reading.move('retry') }}>{uiAttribute('重试')}</button></p>
  if (visible.length === 0 && !fileError) return null
  return <div className="ln-chat-tools" data-slot="run-tools" data-run-id={run.id} ref={reading.root}>
    {visible.map((entry, index) => <ToolActivityGroup key={entry.block.key} threadId={threadId} runId={run.id}
      runStatus={run.status} block={entry.block} items={entry.items}
      liveTail={live && index === visible.length - 1}
      cancelling={run.cancelRequestedAt !== null}
      completeEvidence={entry.complete} onFileOpenError={message => setFileError(message)}/>)}
    {fileError && <p className="ln-chat-tools-state" data-slot="run-tools-file-error" role="alert">{fileError}
      <button type="button" onClick={() => setFileError(null)}>{uiAttribute('关闭')}</button></p>}
  </div>
}

/**
 * run 状态落到共享状态字形上的一对一形状：只借既有词表，不新增状态语义。
 * 聊天里的工具行收成一行时，那一行上只靠这个字形说话。
 */
function runActivityStatusShape(status: AgentRunView['status']): 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'queued' {
  if (status === 'succeeded') return 'completed'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'stopped'
  if (status === 'waiting') return 'waiting'
  if (status === 'queued') return 'queued'
  return 'running'
}

/**
 * 一次 run 在聊天里的活动区：工具只挂一个分页窗口。摘要的 live 属于回复，读取生命周期属于 run。
 * 收尾后自动收成一行（状态字形 + 「工具调用」+ 总耗时），展开才第一次读分页 API
 * （历史 run 不做零成本预读）。读者一旦自己点过这一行，就一直以读者的选择为准
 * （Mikka `reply-activity.tsx:38-48` 的 useFollowedOpen）。
 * 与思考块同位置（该 run 自己的助手回复，或同款气泡壳），一个 run 只挂一处，绝不双份。
 */
export function RunChatActivity({ threadId, run, live, liveRevision, onLiveFace }: {
  threadId: string; run: AgentRunView; live: boolean; liveRevision: unknown
  onLiveFace?(value: LiveRunFace | null): void
}) {
  const t = useUiText()
  const bodyId = useId()
  const [expanded, chooseExpanded] = useFollowedDisclosure(false)
  // 展开过一次就把正文常驻：收起时只改 `hidden`，折叠动画才有内容可动。
  const watchTail = runIsLive(run)
  const [openedOnce, setOpenedOnce] = useState(watchTail)
  useEffect(() => { if (expanded || watchTail) setOpenedOnce(true) }, [expanded, watchTail])
  // Do not lose tail updates when an earlier reply settles, or start a second reader for a steer.
  const reading = useExecutionWindow(watchTail || expanded || openedOnce, threadId, run, liveRevision, run.executionEvidenceChangeSequence, true)
  // Feed the existing one-block reader back to the header, without polling or exposing any evidence text.
  const lastEvidence = reading.blocks.at(-1)?.evidence.at(-1)
  const latest = lastEvidence?.agentRunId === run.id && lastEvidence.executionEpoch === run.executionEpoch ? lastEvidence : undefined
  const sequence = latest?.sequence ?? -1
  const face: LiveRunFace['state'] | null = streamingEvidence(latest) ? 'streaming' : searchingEvidence(latest) ? 'searching'
    : reading.runtimePhase === 'thinking' ? 'thinking'
    : reading.runtimePhase === 'executing' || (latest?.kind === 'tool_call' && (latest.phase === 'started' || latest.phase === 'updated'))
      ? 'working' : null
  useEffect(() => {
    if (watchTail && onLiveFace) onLiveFace(face ? { runId: run.id, epoch: run.executionEpoch, sequence, state: face } : null)
  }, [onLiveFace, watchTail, run.id, run.executionEpoch, sequence, face])
  const groups = useMemo(() => reading.blocks.filter(
    (block): block is AgentRunExecutionBlock => block.kind === 'toolGroup' && block.toolCount > 0
  ), [reading.blocks])
  const visible = useMemo(() => groups.map(block => ({
    block,
    items: buildLiveExecutionProgress(block.evidence.map(liveRuntimeEventFromExecutionEvidence), run.id, { includePublicResults: false })
      .items.filter((item): item is ToolProgressItem => item.kind === 'tool'),
    complete: selectCompletePresentableExecutionEvidence(block.evidence)
  })).filter(entry => entry.items.length > 0), [groups, run.id])
  // 旧快照没有新字段：退回证据总数，保持原来保守的判断。
  const toolCount = typeof run.executionToolCount === 'number' ? run.executionToolCount : run.executionEvidenceCount ?? 0
  // 终态 run 只有真的工具证据才出这一行；纯聊天证据（思考/正文/计划）不画空盒子。
  if (!watchTail && toolCount <= 0) return null
  // An old host's total evidence count isn't proof of tool calls during a live tail read.
  if (watchTail && !visible.length && !reading.error && (live || !run.executionToolCount)) return null
  const bodyMounted = expanded || openedOnce
  const settled = watchTail && !live
  const status = settled ? 'completed' : runActivityStatusShape(run.status)
  const duration = run.endedAt ? formatExecutionDuration(run.startedAt ?? run.createdAt, run.endedAt) : null
  const label = [t('工具调用'), duration].filter(Boolean).join(' · ')
  return <section className="ln-chat-tools-shell" data-slot="run-tools-shell" data-run-id={run.id} data-state={status}>
    <button type="button" className="ln-chat-tools-toggle" aria-expanded={expanded} aria-controls={bodyId}
      aria-label={t('{0}：{1}', settled ? t('已完成') : agentRunPresentation(run).label, label)} onClick={() => chooseExpanded(!expanded)}>
      <span className="ln-chat-tools-glyph" data-state={status} aria-hidden="true"><ExecutionStatusGlyph status={status}/></span>
      <span className="ln-chat-tools-label">{label}</span>
      <span className="ln-chat-tools-chevron" aria-hidden="true"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" focusable="false"><path d="m4.75 6.25 3.25 3.5 3.25-3.5"/></svg></span>
    </button>
    <div className="ln-chat-tools-body" id={bodyId} hidden={!expanded} data-open={expanded ? 'true' : 'false'}>
      <div className="ln-collapse-inner">
        {bodyMounted && <RunChatTools threadId={threadId} run={run} live={watchTail} visible={visible} reading={reading}/>}
      </div>
    </div>
  </section>
}

/**
 * 验收 C2：`snapshot.timeline` 里的 `camp.member_added` / `camp.member_removed`（`payload.agentId`
 * 归属）生成聊天流系统行，文案固定 `{助手名}已加入群聊` / `{助手名}已移出群聊`。助手名优先
 * agents 的 displayName，其次 snapshot.members，缺失用「助手」。按事件 id 去重（eventId 可空时
 * 退回 globalSequence 兜底），同一条事件重复出现在 timeline 里也只出一行；本文件没有
 * memberCreation 卡片，不会与新助手的 memberCreation 重复出第二行。
 */
export function memberSystemLines(
  timeline: readonly DomainEventView[],
  agents: readonly AgentProfile[],
  members: readonly { agentId: string; displayName: string }[]
): MemberSystemLine[] {
  const seen = new Set<string>()
  const lines: MemberSystemLine[] = []
  for (const event of timeline) {
    const kind = memberEventKind(event.eventType)
    if (!kind) continue
    const dedupeKey = event.eventId ?? `seq:${event.globalSequence}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const agentId = memberEventPayloadAgentId(event.payload)
    if (!agentId) continue
    const name = agents.find(agent => agent.agentId === agentId)?.displayName
      || members.find(member => member.agentId === agentId)?.displayName
      || uiAttribute('助手')
    lines.push({
      key: `member:${dedupeKey}`,
      eventId: event.eventId,
      agentId,
      kind,
      text: kind === 'added' ? `${name}已加入群聊` : `${name}已移出群聊`,
      createdAt: event.createdAt
    })
  }
  return lines
}

function ApprovalAge({ requestedAt }: { requestedAt: string | null }) {
  const aging = approvalAging(requestedAt, Date.now())
  const text = approvalAgingText(aging)
  if (!text) return null
  return <small className="ln-approval-age" data-aged={aging.aged || undefined}>{text}</small>
}

/** The pending card is the only place a user chooses a Core approval option. Its buttons carry
 * the exact `approval.id`/`option.optionId` pair to the caller; nothing is marked resolved here. */
export function ApprovalRequestCard({ approval, agentName, busy, onResolve }: {
  approval: ActionApprovalView
  agentName: string
  busy: boolean
  onResolve(approvalId: string, optionId: string): void
}) {
  return <section className="ln-approval-request" aria-label={uiAttribute('等待你的授权')} data-state={approval.status} aria-busy={busy}>
    <strong><Icon name="hand" size={16}/>{uiAttribute('是否允许这项操作？')}<span className="ln-approval-state" data-state={approval.status}>{approvalStatusLabel(approval.status)}</span></strong>
    <p>{approval.actionSummary}</p>
    {approval.reason && <small>{approval.reason}</small>}
    <ApprovalAge requestedAt={approval.requestedAt}/>
    <p className="ln-approval-scope">{agentName} · {approval.options.some(option => option.kind === 'allow_session') ? uiAttribute('持续授权只在当前会话里有效，具体范围见各选项') : uiAttribute('授权范围以引擎提供的选项为准')}</p>
    <div>{approval.options.map(option => <button type="button" disabled={busy} key={option.optionId} title={option.consequence} className={option.kind === 'allow_once' ? 'is-once' : option.kind === 'allow_session' ? 'is-persistent' : ''} onClick={() => onResolve(approval.id, option.optionId)}>{option.label}</button>)}</div>
  </section>
}

/** The user's own row, shown as soon as send is pressed. Delivery identity stays with
 * Core's threadMessageId; this row disappears when that id arrives in the snapshot. */
function OptimisticUserMessage({ send, pending, group, onCopy, feedback }: {
  send: OutgoingSend; pending: boolean; group: string; onCopy(id: string, text: string): Promise<void>; feedback?: boolean
}) {
  const quoted = splitQuote(withQuote(send.draft.text, send.draft.quote ?? null))
  const timeText = new Date(send.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  const senderName = uiAttribute(CURRENT_USER_LABEL)
  return <article className={`ln-message is-user${group}`} data-optimistic={send.localId} data-state={pending ? 'confirming' : send.status} aria-label={`${senderName}，${timeText}`} aria-busy={send.status === 'confirmed' ? undefined : true}>
    <div className="ln-message-body">
      <div className="ln-message-content">
        {pending ? <p role="status">{uiAttribute('待确认…')}</p> : <CollapsibleMessage>{quoted.quote && <ArtifactQuoteLine quote={quoted.quote}/>}<AgentMarkdown text={quoted.text}/></CollapsibleMessage>}
        {!pending && send.draft.files.length > 0 && <div className="ln-message-files">{send.draft.files.map((file, index) =>
          <span className="ln-file-card" key={`${send.localId}:${index}:${file.name}`}>{file.name}</span>)}</div>}
      </div>
      <div className="ln-message-actions"><time dateTime={send.createdAt}>{timeText}</time>
        {!pending && quoted.text && <button type="button" aria-label={uiAttribute('复制消息')} onClick={() => { void onCopy(send.localId, quoted.text) }}>
          <Icon name={feedback ? 'check' : 'copy'} size={13}/></button>}
        {feedback !== undefined && <span role="status">{feedback ? uiAttribute('已复制') : uiAttribute('未能复制，请手动选择消息。')}</span>}
      </div>
    </div>
  </article>
}

function sameMessageGroup(message: ThreadMessageView, other: ThreadMessageView | null): boolean {
  return Boolean(other && other.authorId === message.authorId && other.authorType === message.authorType
    && Boolean(other.sourceAgentRunId) === Boolean(message.sourceAgentRunId)
    && Math.abs(Date.parse(other.createdAt) - Date.parse(message.createdAt)) < 5 * 60 * 1000)
}

type MenuPoint = { x: number; y: number }
type ChatMenu = { point: MenuPoint } & ({ id: string; messageId?: never } | { messageId: string; id?: never })

function messageAt(target: EventTarget): string | undefined {
  if (!(target instanceof Element) || target.closest('a, button, summary, input, textarea, select, [contenteditable]')) return
  return target.closest('.ln-message-content')?.closest<HTMLElement>('article[data-message-id]')?.dataset.messageId
}

/** Delegate once for the entire transcript. Keep native scrolling, selection and interactive Markdown intact. */
function useConversationGestures(sidebarHidden: boolean, onShowSidebar: () => void, open: (menu: ChatMenu) => void, scope: string) {
  const edge = useRef<MenuPoint | null>(null)
  const press = useRef<{ point: MenuPoint; timer: number } | null>(null)
  const cancelPress = useCallback(() => {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }, [])
  const cancel = useCallback(() => { edge.current = null; cancelPress() }, [cancelPress])
  useEffect(() => cancel, [cancel, scope, sidebarHidden])
  return {
    onContextMenu(event: ReactMouseEvent<HTMLElement>) {
      cancel()
      const messageId = messageAt(event.target)
      if (!messageId || event.defaultPrevented || window.getSelection()?.toString()) return
      event.preventDefault()
      open({ messageId, point: { x: event.clientX, y: event.clientY } })
    },
    onTouchStart(event: ReactTouchEvent<HTMLElement>) {
      cancel()
      if (event.touches.length !== 1 || !event.currentTarget.contains(event.target as Node)) return
      const { clientX: x, clientY: y } = event.touches[0]
      const point = { x, y }
      if (sidebarHidden && x <= 24) edge.current = point
      const messageId = messageAt(event.target)
      if (!messageId || window.getSelection()?.toString()) return
      press.current = { point, timer: window.setTimeout(() => {
        cancel()
        if (!window.getSelection()?.toString()) open({ messageId, point })
      }, 450) }
    },
    onTouchMove(event: ReactTouchEvent<HTMLElement>) {
      if (event.touches.length !== 1) { cancel(); return }
      const touch = event.touches[0]
      const start = press.current?.point
      if (start && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 8) cancelPress()
      if (edge.current && Math.abs(touch.clientY - edge.current.y) >= 42) edge.current = null
    },
    onTouchEnd(event: ReactTouchEvent<HTMLElement>) {
      const start = edge.current
      cancel()
      const end = event.changedTouches[0]
      if (sidebarHidden && start && end && end.clientX - start.x >= 68 && Math.abs(end.clientY - start.y) < 42) onShowSidebar()
    },
    onTouchCancel: cancel,
    onScrollCapture: cancelPress
  }
}

export type ConversationViewProps = {
  dualBrainAutoRoute?: boolean
  onSlashCommand?: (command: 'new' | 'settings' | 'canvas' | 'automations' | 'work') => void
  /** Scoped and cleared by the foreground controller. Never enters the delivery/steer queue. */
  sidecarPreview?: { sidecarId: string; userText: string; streamingText: string; agentId: string | null } | null
  item: ConversationItem | null; snapshot: ThreadSnapshot | null; agents: AgentProfile[]; bundles: WorkBundle[]; loading: boolean; sending: boolean
  draft: string; files: File[]; error: string | null; errorDiagnostic?: string | null
  /** Optimistic user rows accepted by the shell; reconciled by threadMessageId, never by body. */
  outgoing?: readonly OutgoingSend[]
  /** In-flight local rows that cannot yet be positively matched to a server row. */
  pendingConfirmationIds?: readonly string[]
  /** Failed original text kept beside a later draft the user typed after sending. */
  errorRecovery?: { text: string; files: readonly File[] } | null; onRecoverFailed?(): void; onRetryFailed?(): void
  client?: ThreadClient; runtimeCatalog?: RuntimeSetupRead | null; onModelCatalogRetry?(): void
  onRuntimeSaved?: RuntimeSaved; onCapabilitiesChanged?(): void
  /** 成果里选中的文字：在输入框上方等待随下一条消息发出。 */
  quote?: ArtifactQuote | null; onRemoveQuote?(): void
  onDraft(value: string): void; onFiles(files: File[]): void
  onSend(recipients?: SendThreadMessageInput['recipients'], explicitRetry?: boolean): void; onPrompt?(text: string): Promise<boolean>; onProfile(): void; onArtifact(selection: ArtifactSelection): void
  /** Outer callback for starting an independent new task with the draft; absent means no new-task button. */
  onStartNewTask?(text: string): void
  onShowSidebar(): void; sidebarHidden: boolean; onShowWork(): void; inspectorHidden: boolean
  onAttachment(messageId: string, attachmentId: string): void
  /** Image thumbnails for a sent attachment read back through Core; absent when the connection cannot preview. */
  onPreviewAttachment?: AttachmentPreviewLoader
  reviewExpanded?: boolean; onToggleReview?(): void; onBatchApprove?(): void; onBatchReject?(): void
  onSourceQuote?(selection: ArtifactSelection, quote: ArtifactQuote): void
  onOpenDelivery?(file: ChatDeliveredFile): void
  onResolveApproval(approvalId: string, optionId: string): void; approvalBusy: boolean; onMembers?(): void; onWorkspaceManager?(): void
  theme?: 'day' | 'night'; onEditAssistant?(agentId: string): void; onManageMembers?(): void
  questions?: PiQuestion[]; onAnswerQuestion?(question: PiQuestion, answer: PiAnswer): Promise<void>
  onRetryRun?(): void; onConfigureRuntime?(): void; onOpenRuntimeSetup?(): void; hostPlatform?: HostPlatformKey | null
  onStopRun?(run: AgentRunView): void; stoppingRunIds?: readonly string[]
  /** Open a cited LOOM task in the work inspector; absent outside the app shell. */
  onOpenTaskCitation?(taskId: string): void
  /** Host-owned computer/runtime control mode port; absent in tests or unsupported hosts. */
  computerAgents?: ComputerAgentPort | null
  /** Durable onboarding checkpoint id; never inferred from a user room's title text. */
  firstRunThreadId?: string | null
}

export function ConversationView({ client, runtimeCatalog, onModelCatalogRetry, onRuntimeSaved, onCapabilitiesChanged, item, snapshot, agents, bundles, loading, sending, draft, files, error, errorDiagnostic = null, quote = null, onRemoveQuote, onDraft, onFiles, onSend, onPrompt, onProfile, onArtifact, onSourceQuote, onShowSidebar, sidebarHidden, onShowWork, inspectorHidden, onAttachment, onPreviewAttachment, onResolveApproval, approvalBusy, reviewExpanded, onToggleReview, onBatchApprove, onBatchReject, onOpenDelivery, onMembers, onEditAssistant, onManageMembers, theme = 'day', onWorkspaceManager, onRetryRun, onConfigureRuntime, onOpenRuntimeSetup, hostPlatform = null, questions = [], onAnswerQuestion, onStopRun, stoppingRunIds = [], onOpenTaskCitation, computerAgents = null, firstRunThreadId = null, outgoing = EMPTY_OUTGOING, pendingConfirmationIds = EMPTY_MESSAGE_IDS, errorRecovery = null, onRecoverFailed, onRetryFailed, onStartNewTask, sidecarPreview = null, dualBrainAutoRoute = false, onSlashCommand }: ConversationViewProps) {
  const t = useUiText()
  const interfaceLanguage = useInterfaceLanguage()
  const scroll = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const progressHost = useRef<HTMLDivElement>(null)
  const previousRuns = useRef<readonly AgentRunView[]>([])
  const composing = useRef(false)
  const [imeComposing, setImeComposing] = useState(false)
  const pinned = useRef(true)
  const readingFind = useRef(false)
  const pauseFollowing = useCallback(() => {
    const viewport = scroll.current
    const top = viewport?.scrollTop ?? 0
    const wasPinned = pinned.current
    const bottomGap = viewport ? Math.max(0, viewport.scrollHeight - viewport.clientHeight - top) : 0
    readingFind.current = true
    return () => {
      readingFind.current = false
      if (viewport && scroll.current === viewport) {
        pinned.current = wasPinned
        viewport.scrollTop = wasPinned ? viewport.scrollHeight - viewport.clientHeight - bottomGap : top
      }
    }
  }, [])
  const [showLatest, setShowLatest] = useState(false)
  // 「成果」段（Mikka 的 Artifact 段）：这条线程实际产出的一切，按 计划/改动/报告/截图 分组。
  // 会话流尾部的产物卡与成果段读同一份 entries，打开的是同一个既有预览入口（成果浮层）。
  const resultEntries = useMemo(() => threadResultEntries(bundles, snapshot?.thread.id), [bundles, snapshot?.thread.id])
  const findQuotedSource = useMemo(() => sourceQuoteLookup(resultEntries), [resultEntries])
  const hasResults = hasThreadResults(resultEntries)
  const [segment, setSegment] = useState<ThreadSegment>('chat')
  const activeSegment: ThreadSegment = hasResults ? segment : 'chat'
  const tabsId = useId()
  const chatTabId = `${tabsId}-tab-chat`
  const resultsTabId = `${tabsId}-tab-results`
  const chatPanelId = `${tabsId}-panel-chat`
  const resultsPanelId = `${tabsId}-panel-results`
  const chatTab = useRef<HTMLButtonElement>(null)
  const resultsTab = useRef<HTMLButtonElement>(null)
  const activateSegment = (next: ThreadSegment) => {
    if (next === 'chat') pinned.current = true
    setSegment(next)
  }
  useEffect(() => { if (!hasResults && segment !== 'chat') setSegment('chat') }, [hasResults, segment])
  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const next: ThreadSegment = event.key === 'Home' ? 'chat'
      : event.key === 'End' ? 'results'
      : activeSegment === 'chat' ? 'results' : 'chat'
    activateSegment(next)
    const target = next === 'chat' ? chatTab.current : resultsTab.current
    target?.focus()
  }
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; ok: boolean } | null>(null)
  const [chatNotice, setChatNotice] = useState('')
  const [progressExpanded, setProgressExpanded] = useState(false)
  const copyRequest = useRef(0)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    setCopyFeedback(null); setChatNotice('')
    return () => { ++copyRequest.current; clearTimeout(copyTimer.current) }
  }, [item?.id])
  const copyMessage = async (id: string, text: string) => {
    const request = ++copyRequest.current
    clearTimeout(copyTimer.current)
    const ok = await writeClipboardText(text)
    if (request !== copyRequest.current) return
    setCopyFeedback({ id, ok })
    copyTimer.current = setTimeout(() => setCopyFeedback(null), ok ? 1800 : 4000)
  }
  const [leftBottomKey, setLeftBottomKey] = useState<string | null>(null)
  const [dismissedLatestKey, setDismissedLatestKey] = useState<string | null>(null)
  // 发送方式（回车 / Ctrl+Enter）：桌面端由 ShortcutProvider 托管，Web 直连走 localStorage。
  const sendPreference = useComposerSendPreference()
  // @ 候选状态带着作用域：换会话/换快照时旧候选同步失效，不可能被显示，也不可能被选中。
  const [mention, setMention] = useState<{ scope: string; query: MentionQuery } | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const mentionToken = useRef<string | null>(null)
  const pendingCaret = useRef<number | null>(null)
  const [parallelChoice, setParallelChoice] = useState<{ client: ThreadClient | undefined; context: string; picked: string[] } | null>(null)
  const parallelSent = useRef(false)
  const displayAgents = useMemo(() => agents.map(displayAgentCopy), [agents, interfaceLanguage])
  const activeAgent = displayAgents.find(agent => agent.agentId === (item?.agentId || snapshot?.thread.defaultLeadAgentId))
  const pendingConfirmation = useMemo(() => new Set(pendingConfirmationIds), [pendingConfirmationIds])
  const messages = useMemo(() => snapshot?.messages.filter(message => !message.withdrawn) ?? [], [snapshot?.messages])
  const visibleMessages = useMemo(() => messages.filter(message => message.authorType !== 'system'), [messages])
  const systemMessages = useMemo(() => messages.filter(message => message.authorType === 'system'), [messages])
  const tail = visibleMessages.at(-1)
  const preview = sidecarPreview?.streamingText && tail?.authorType === 'agent' && tail.body === sidecarPreview.streamingText
    && (!sidecarPreview.agentId || tail.authorId === sidecarPreview.agentId) ? null : sidecarPreview
  const previewAgent = preview?.agentId ? displayAgents.find(agent => agent.agentId === preview.agentId) : activeAgent
  const previewName = previewAgent?.displayName || uiAttribute('助手')
  const runById = useMemo(() => new Map(snapshot?.agentRuns.map(run => [run.id, run])), [snapshot?.agentRuns])
  const [chatAnnouncements, setChatAnnouncements] = useState<ChatAnnouncement[]>([])
  const announcementCursor = useRef({ threadId: null as string | null, through: 0, waiting: new Set<string>() })
  useEffect(() => {
    const id = snapshot?.thread.id ?? null
    const cursor = announcementCursor.current
    if (cursor.threadId !== id) {
      // A loading shell is not a history baseline. Wait for the first complete read.
      announcementCursor.current = { threadId: loading ? null : id, through: snapshot?.messages.reduce((n, m) => Math.max(n, m.sequence), 0) ?? 0, waiting: new Set() }
      setChatAnnouncements(previous => previous.length ? [] : previous)
      return
    }
    if (!id || loading) return
    // Track only unfinished replies in this projection. An older slow run must never
    // suppress a later reply by another assistant or cause history to be announced.
    const waiting = new Set<string>()
    const fresh: ChatAnnouncement[] = []
    let through = cursor.through
    for (const message of snapshot?.messages ?? []) {
      if (message.sequence <= cursor.through && !cursor.waiting.has(message.id)) continue
      through = Math.max(through, message.sequence)
      if (message.withdrawn || message.authorType !== 'agent') continue
      if (message.sourceAgentRunId) {
        const status = runById.get(message.sourceAgentRunId)?.status
        if (status !== 'succeeded') {
          if (!status || CHAT_ACTIVE_RUN_STATUSES.has(status)) waiting.add(message.id)
          continue
        }
      }
      const name = displayAgents.find(agent => agent.agentId === message.authorId)?.displayName || message.authorDisplayName
      fresh.push({ id: message.id, text: name ? uiAttribute('{0} 有新回复', name) : uiAttribute('新回复') })
    }
    announcementCursor.current = { threadId: id, through, waiting }
    if (fresh.length) setChatAnnouncements(previous => [...previous, ...fresh].slice(-8))
  }, [loading, snapshot?.thread.id, snapshot?.messages, runById, displayAgents])
  const pendingQuestions = questions.filter(question => question.threadId === snapshot?.thread.id)
  const pendingApprovalRunIds = (snapshot?.approvals ?? []).filter(approval => approval.status === 'pending').map(approval => approval.agentRunId)
  const waitingRuns = new Set([...pendingQuestions.map(question => question.agentRunId), ...pendingApprovalRunIds])
  const running = useMemo(() => snapshot?.agentRuns.filter(run => ['running', 'queued', 'waiting'].includes(run.status)) ?? [], [snapshot?.agentRuns])
  const activeRootRuns = useMemo(() => running.filter(isActiveRootRun), [running])
  const wakeLines = useMemo(() => snapshot ? wakeRestoreLines(snapshot, displayAgents) : [], [snapshot, displayAgents])
  const terminalRuns = useMemo(() => snapshot?.agentRuns.filter(run => ['succeeded', 'failed', 'cancelled'].includes(run.status)) ?? [], [snapshot?.agentRuns])
  // 最近一次运行：失败时仍在末尾保留可操作的失败卡；终态事实本身进入上面的时间流。
  const endedRun = useMemo(() => {
    const runs = [...(snapshot?.agentRuns ?? [])]
      .filter(run => ['succeeded', 'failed', 'cancelled'].includes(run.status))
      .sort((left, right) => (left.startedAt ?? left.createdAt).localeCompare(right.startedAt ?? right.createdAt))
    return runs[runs.length - 1] ?? null
  }, [snapshot?.agentRuns])
  const leadRun = running.find(runIsLive) ?? running[0]
  const [liveFace, setLiveFace] = useState<LiveRunFace | null>(null)
  const pending = pendingApprovalRunIds.length > 0 || running.some(run => run.waitReason === 'approval') ? 'blocked'
    : pendingQuestions.length > 0 || running.some(run => run.waitReason === 'user_input') ? 'waiting' : null
  const headerLivingState = useHeaderLivingState(leadRun, pending, Boolean(preview?.streamingText), endedRun, snapshot, liveFace,
    draft.trim().length > 0, item?.id)
  // Mikka approval-card `:573-576`：处理完的授权不整块消失，交互区收起后降级成一条结论行。
  // 这里只留最近一次已处理的请求，避免历史授权把输入区顶走。
  const resolvedApproval = useMemo(() => {
    const resolved = (snapshot?.approvals ?? []).filter(approval => approval.status !== 'pending')
      .sort((left, right) => (left.resolvedAt ?? left.requestedAt).localeCompare(right.resolvedAt ?? right.requestedAt))
    const last = resolved[resolved.length - 1]
    // Automatic grants remain in the audit history, not above each new draft.
    if (last?.status === 'approved' && (last.resolutionCode === 'bot_full_permission' ||
      last.resolutionCode === 'scoped_workspace_grant' || last.resolutionCode?.startsWith('muse_grant:'))) return null
    return last ?? null
  }, [snapshot?.approvals])
  const rawActiveMembers = useMemo(() => snapshot
    ? agents.filter(agent => snapshot.members.some(member => member.agentId === agent.agentId && member.membershipStatus === 'active'))
    : agents, [snapshot?.members, agents])
  const activeMembers = useMemo(() => {
    const activeIds = new Set(rawActiveMembers.map(agent => agent.agentId))
    return displayAgents.filter(agent => activeIds.has(agent.agentId))
  }, [rawActiveMembers, displayAgents])
  const mentionMembers = useMemo(() => rawActiveMembers.map(agent => ({
    ...agent,
    displayName: displayAgents.find(item => item.agentId === agent.agentId)?.displayName ?? agent.displayName,
    storageName: agent.displayName
  })), [rawActiveMembers, displayAgents])
  // 两位以上在册成员才算群聊。群的称呼挂在群上，不挂在其中某一位助手身上。
  const members = snapshot?.members.filter(member => member.membershipStatus === 'active') ?? []
  const isGroup = members.length > 1
  const composerAgentId = isGroup ? mentionRecipient(draft, rawActiveMembers) : activeAgent?.agentId
  const composerAgent = displayAgents.find(agent => agent.agentId === composerAgentId) ?? activeAgent
  // Keep the memoized Markdown surface stable through keystrokes and thought deltas.
  const proposalContexts = useMemo(() => {
    if (!client) return null
    const entries = displayAgents.map(agent => [agent.agentId, {
      client, agentId: agent.agentId, agentName: agent.displayName, theme, onApplied: onCapabilitiesChanged
    }] as const)
    return new Map(entries)
  }, [client, displayAgents, theme, onCapabilitiesChanged])
  // A missing author can save to the library, never enable on the current @recipient.
  const fallbackProposal = useMemo(() => client ? { client, theme, onApplied: onCapabilitiesChanged } : undefined,
    [client, theme, onCapabilitiesChanged])
  // A group routes messages; it never edits a member's saved settings. During a
  // thread switch wait for a matching snapshot and the sole member's identity.
  const canConfigure = item?.threadId
    ? snapshot?.thread.id === item.threadId && members.length === 1 && members[0].agentId === activeAgent?.agentId
    : !snapshot && Boolean(item?.agentId)
  const modelAgent = canConfigure ? activeAgent : undefined
  const installation = runtimeCatalog?.status === 'ready' && modelAgent?.runtimeConfiguration
    ? runtimeCatalog.installations.find(row => row.adapterKind === modelAgent.runtimeConfiguration?.adapterKind && row.installationClass === 'managed_default' && row.authScope === 'default') : null
  const modelCatalog: ComposerModelCatalog = !runtimeCatalog ? { status: 'loading', models: [] }
    : runtimeCatalog.status === 'error' ? { status: 'error', models: [], error: runtimeCatalog.message }
    : !installation?.enabled || installation.pathState !== 'valid' ? { status: 'error', models: [] }
    : { status: 'ready', models: installation.snapshot?.models ?? [] }
  // 群聊的收件人：正文 @ 到的每位成员（去重）或 `@所有人` 的整群广播。没写 @ 时
  // 不造 atom，留给 Core 的 Default 地址（主理人答）。单聊不添成员 atom。
  const addressedRecipients = useMemo(() => isGroup
    ? composerRecipients(draft, rawActiveMembers)
    : undefined,
    [draft, isGroup, rawActiveMembers])
  // Only the current thread's addressed agents can receive this message. Leave unsupported,
  // stale or ambiguous targets to Core's normal queued delivery.
  const steerTargets = useMemo(() => {
    if (!snapshot || !item?.threadId || snapshot.thread.id !== item.threadId) return []
    return steerTargetsFor(snapshot, addressedRecipients, activeAgent?.agentId,
      rawActiveMembers.map(member => member.agentId))
  }, [snapshot, item?.threadId, addressedRecipients, rawActiveMembers, activeAgent?.agentId])
  // Freeze a known target at submit. A queued supplement without one can use the next same-thread snapshot.
  const composerRecipientsForSend = () => steerTargets.length ? { ...addressedRecipients, steerTargets } : addressedRecipients
  const sendComposer = () => {
    setParallelChoice(null)
    onSend(composerRecipientsForSend())
  }
  const hasDraftContent = Boolean(draft.trim() || files.length)
  // Only plain single-chat text queues while a send is in flight; attachments, quotes
  // and group sends keep the existing single-send contract.
  const complexBlocked = sending && (files.length > 0 || Boolean(quote) || isGroup)
  const sendLabel = complexBlocked ? t('正在发送')
    : hasDraftContent ? (steerTargets.length ? t('追加到当前执行') : t('发送消息'))
    : sending ? t('正在发送') : t('发送消息')
  // @ 补全只在群聊、且会话条目与快照同步时开：单聊、快照缺失、两者不同步一律没有候选。
  const scope = mentionScope(item, snapshot, isGroup)
  // 草稿在别处被改写（发送后清空、换会话）时上一轮的区间立刻作废，不留悬空候选。
  const openMention = scope && mention && mention.scope === scope && mention.query.end <= draft.length && draft.startsWith('@', mention.query.start) ? mention.query : null
  // 候选只来自当前会话的在册成员，不造 everyone/别名，最多 10 个。
  const mentionChoices = useMemo(() => openMention ? mentionOptions(mentionMembers, openMention.query) : [], [openMention, mentionMembers])
  const mentionOpen = openMention && mentionChoices.length > 0 ? openMention : null
  const mentionActiveIndex = Math.min(mentionIndex, Math.max(0, mentionChoices.length - 1))
  // 聊天流（验收 C2）：timeline 的群成员系统行与消息按时间并入同一条流；不写库、不进
  // systemMessages 的「会话记录」折叠区。空态判断和滚动锚点 lastId 都按这条流算，不含它们会漏。
  const memberLines = useMemo(
    () => memberSystemLines(snapshot?.timeline ?? [], displayAgents, snapshot?.members ?? []),
    [snapshot?.timeline, displayAgents, snapshot?.members]
  )
  // 思考气泡（Core 已遮蔽正文）：投影结果按 run 取气泡；稳定 key 去重后重复快照不会多出气泡。
  // 运行中的可选 `liveThinking`（Core 已遮蔽的**整段**正文，不是 delta）按同一个稳定 key 并回来：
  // 已有封口行只换正文不新增气泡，新块接在 run 末尾；run 收尾后一律以 Core 封口行为准。
  const thinkingByRun = useMemo(() => snapshot ? snapshotThinkingByRun(snapshot) : new Map<string, never[]>(), [snapshot])
  // Tools keep their unique run-level anchor. Thoughts are partitioned at each reply boundary.
  const toolAnchors = useMemo(() => chatThinkingAnchors(snapshot?.agentRuns ?? [], visibleMessages), [snapshot?.agentRuns, visibleMessages])
  const thoughts = useMemo(() => placeThinking(visibleMessages, thinkingByRun, runById), [visibleMessages, thinkingByRun, runById])
  const threadId = snapshot?.thread.id ?? null
  const deliveryThreadId = threadId && item?.threadId === threadId ? threadId : null
  const progress: RunProgressSource = {
    runs: running, waitingRuns, pendingApprovalRunIds, stoppingRunIds,
    nameFor: agentId => displayAgents.find(agent => agent.agentId === agentId)?.displayName || uiAttribute('助手'),
    onStopRun: deliveryThreadId ? onStopRun : undefined
  }
  const activeRun = running.length === 1 ? running[0] : undefined
  const composerReady = Boolean(deliveryThreadId && canConfigure && !loading && !approvalBusy
    && !files.length && !quote && !error && !errorRecovery)
  // 普通发送在途/回执未确认与隔离快问互不阻塞；草稿路由仍按原条件禁用。
  const ordinarySendInFlight = Boolean(sending || pendingConfirmationIds.length
    || outgoing.some(send => send.status !== 'confirmed'))
  // 同 id、同名也可能是退群后重新加入。名册或档案换版时，旧勾选在这一帧就整批失效。
  const parallelContext = () => JSON.stringify([item?.id, deliveryThreadId, loading, snapshot?.thread.membershipGeneration,
    members.map(member => [member.agentId, member.displayName, member.version, member.leaveRequestedAt, member.profilePresence]),
    mentionMembers.map(member => [member.agentId, member.displayName, member.storageName, member.version, member.presence, member.removedAt])])
  const parallel = parallelChoice && isGroup && activeSegment === 'chat' && parallelChoice.client === client
    && parallelChoice.context === parallelContext() ? parallelChoice : null
  useEffect(() => { if (parallelChoice && !parallel) setParallelChoice(null) }, [parallelChoice, parallel])
  const parallelBlocker = (): ParallelReason | null => {
    const check = parallelEligible({
      threadId: deliveryThreadId, busy: ordinarySendInFlight || loading || approvalBusy,
      error: Boolean(error || errorRecovery), composing: imeComposing,
      hasMention: Boolean(mentionOpen || /[@＠]/u.test(draft)), hasQuote: Boolean(quote), hasFiles: files.length > 0,
      activeAgentIds: running.map(run => run.agentId)
    }, activeMembers)
    if (!check.ok) return check.reason
    if (pendingApprovalRunIds.length || pendingQuestions.length) return 'active'
    // 本地化的选项名、原始收件人名、快照名册都必须能唯一指认助手。
    if (members.length !== rawActiveMembers.length) return 'roster'
    return parallelRosterIssue(members) ?? parallelRosterIssue(rawActiveMembers)
  }
  const parallelReason = parallel ? parallelBlocker() : null
  const invalidParallelRoster = parallelReason === 'roster' || parallelReason === 'ambiguous-name'
  const parallelReasonText = (reason: ParallelReason) => ({
    'cross-thread': t('当前会话未同步，不能并行发送'),
    'ambiguous-name': t('群里有同名助手，不能并行发送'),
    ime: t('输入法组合中，不能并行发送'),
    busy: t('发送在途或回执未确认，不能并行发送'),
    error: t('请先处理错误，再并行发送'),
    files: t('带附件时不能并行发送'),
    quote: t('带引用时不能并行发送'),
    mention: t('正文含 @ 时不能并行发送'),
    roster: t('至少需要两位在册助手'),
    active: t('有助手正在执行，不能并行发送')
  })[reason]
  // 传原始勾选而非过滤后的剩余名单；与普通 @ 一样，发送时使用存储名。
  const parallelTargets = parallel && !parallelReason && draft.trim() ? parallelRecipients(parallel.picked, rawActiveMembers) : null
  const toggleParallelTarget = (agentId: string) => {
    setParallelChoice(current => current && {
      ...current, picked: current.picked.includes(agentId) ? current.picked.filter(id => id !== agentId) : [...current.picked, agentId]
    })
  }
  const moveParallelFocus = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return // Tab 和空格、回车沿用原生按钮行为。
    const options = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')
    if (!options?.length) return
    event.preventDefault()
    options[(index + step + options.length) % options.length]?.focus()
  }
  const cancelParallel = () => {
    setParallelChoice(null)
    const editor = input.current
    if (!editor || editor.ownerDocument.activeElement === editor) return
    const target = editor.form?.querySelector<HTMLButtonElement>('.ln-parallel-trigger') ?? editor
    target.focus()
  }
  const sendParallel = () => {
    if (!parallelTargets || parallelSent.current || composing.current || input.current?.value !== draft) return
    parallelSent.current = true
    setParallelChoice(null)
    input.current?.focus()
    onSend(parallelTargets)
  }
  const composerBaseEligible = composerReady && !ordinarySendInFlight
  const midturnEligible = Boolean(composerBaseEligible
    && activeRun?.agentId === activeAgent?.agentId && activeRun?.status === 'running'
    && !activeRun.waitReason && !waitingRuns.has(activeRun.id) && !pendingQuestions.length && !pendingApprovalRunIds.length
    && !stoppingRunIds.includes(activeRun.id) && !activeRun.cancelRequestedAt)
  const target = steerTargets.length === 1 ? steerTargets[0] : undefined
  const exactSteer = !!target && !!activeRun && target.agentRunId === activeRun.id
    && target.executionEpoch === activeRun.executionEpoch
  const hint = midturnEligible ? classifyMidturn(draft, exactSteer) : null
  const showClassifiedHint = Boolean(hint && hint.kind !== 'progress' && (hint.kind !== 'chat' || client)
    && !(dualBrainAutoRoute === true && (hint.kind === 'separate' || hint.kind === 'chat')))
  const progressQuestionHint = hint?.kind === 'progress'
  // Independent quick ask works beside one or many healthy root tasks of the matched single assistant.
  // It reuses the same safety base as midturn hints without widening single-target steer eligibility.
  const foregroundAskEligible = Boolean(composerReady && client
    && activeRootRuns.length > 0 && activeRootRuns.every(run => run.agentId === activeAgent?.agentId
      && run.status === 'running' && !run.waitReason && !waitingRuns.has(run.id)
      && !pendingApprovalRunIds.includes(run.id) && !stoppingRunIds.includes(run.id) && !run.cancelRequestedAt)
    && !pendingQuestions.length && !pendingApprovalRunIds.length)
  const foregroundScopeKey = activeRootRuns.length
    ? JSON.stringify([deliveryThreadId, activeAgent?.agentId, activeRootRuns.map(run => [run.id, run.executionEpoch]).sort()])
    : JSON.stringify([deliveryThreadId, activeRun?.id, activeRun?.executionEpoch])
  const foregroundAsk = useForegroundAsk({ client: client ?? null, threadId: deliveryThreadId, scopeKey: foregroundScopeKey })
  const [askMode, setAskMode] = useState(false)
  const asking = activeSegment === 'chat' && foregroundAskEligible && askMode
  const returnToComposer = useRef(false)
  const closeAsk = () => { returnToComposer.current = true; setAskMode(false) }
  useEffect(() => {
    if (!foregroundAskEligible || activeSegment !== 'chat') setAskMode(false)
  }, [foregroundAskEligible, activeSegment])
  // 单聊里 @ / ＠ 只是正文（提及路由只在多助手群聊生效）；附件和引用仍不算纯文本。
  const plainDraft = !isGroup && !files.length && !quote
  const { answer, scope: answerScope } = foregroundAsk
  const [answerBrought, setAnswerBrought] = useState(false)
  useEffect(() => { setAnswerBrought(false) }, [answerScope, answer])
  // `asking` already binds a healthy single chat to its client, thread and active root set.
  // Bringing text back is not a steer: it needs a valid epoch, not a send target.
  const canAppendAnswer = asking && !ordinarySendInFlight && plainDraft && !imeComposing && !answerBrought
    && foregroundAsk.status === 'answered' && !foregroundAsk.pending && Boolean(answerScope.trim())
    && activeRootRuns.every(run => run.id?.trim() && Number.isSafeInteger(run.executionEpoch) && run.executionEpoch > 0
      && (!('threadId' in run) || run.threadId === deliveryThreadId))
  const answerDraft = useMemo(() => {
    if (!canAppendAnswer || !answer?.trim()) return null
    const separator = draft && !draft.endsWith('\n') && !answer.startsWith('\n') ? '\n' : ''
    const text = draft + separator + answer
    return { text, fits: validateComposerDocument(composerDocumentFromText(text)) }
  }, [canAppendAnswer, draft, answer])
  // Only the committed editor may accept a click, even if A → B → A restores identical text and scope.
  const currentBring = useRef<((value: string, scope: string) => void) | null>(null)
  const bringAnswerToDraft = (value: string, scope: string) => {
    if (currentBring.current !== bringAnswerToDraft || composing.current || !answerDraft?.fits
      || scope !== answerScope || value !== answer) return
    currentBring.current = null
    setAnswerBrought(true)
    onDraft(answerDraft.text)
    closeAsk()
  }
  useLayoutEffect(() => {
    currentBring.current = bringAnswerToDraft
    return () => { currentBring.current = null }
  })
  // Explicit switcher actions only: default composer Enter/send remains untouched.
  const canSupplementFromForeground = Boolean(midturnEligible && exactSteer && plainDraft && draft.trim())
  const supplementScopeKey = canSupplementFromForeground && activeRun && target
    ? JSON.stringify([deliveryThreadId, activeAgent?.agentId, activeRun.id, activeRun.executionEpoch, target.agentRunId, target.executionEpoch])
    : null
  const supplementFromForeground = () => {
    if (!composing.current && asking && canSupplementFromForeground) { closeAsk(); sendComposer() }
  }
  const canStartNewTaskFromForeground = Boolean(!ordinarySendInFlight && foregroundAskEligible && plainDraft && draft.trim() && onStartNewTask)
  const startNewTaskFromForeground = () => {
    if (!composing.current && asking && canStartNewTaskFromForeground) { closeAsk(); onStartNewTask?.(draft) }
  }
  const [fileList, setFileList] = useState<{ client: ThreadClient; threadId: string; files: ChatDeliveredFile[]; error?: string } | null>(null)
  const [fileRetry, setFileRetry] = useState(0)
  const lastMessage = messages.at(-1)
  const lastAnswerRun=lastMessage?.sourceAgentRunId ? runById.get(lastMessage.sourceAgentRunId) : null
  const fileRevision = lastMessage ? lastMessage.id + ':' + lastMessage.version + ':' + (lastAnswerRun?.endedAt ?? '') : ''
  useEffect(() => {
    if (!client || !deliveryThreadId || !fileRevision || !onOpenDelivery) return
    let current = true
    void loadThreadWorkspaceFiles(client,deliveryThreadId).then(files => {
      if (current) setFileList({client,threadId:deliveryThreadId,files})
    }, error => {
      if (current) setFileList({client,threadId:deliveryThreadId,files:[],error:error instanceof Error ? error.message : '暂时无法读取交付文件。'})
    })
    return () => { current = false }
  }, [client,deliveryThreadId,fileRevision,fileRetry,Boolean(onOpenDelivery)])
  const currentList = fileList?.client === client && fileList?.threadId === deliveryThreadId ? fileList : null
  const byMessage = useMemo(() => deliveredFilesByMessage(messages.filter(m=>m.authorType!=='system').map(m=>({
    id:m.id, role:m.authorType==='agent'?'assistant':'user', text:m.body, createdAt:m.createdAt, runId:m.sourceAgentRunId, endedAt:m.sourceAgentRunId ? runById.get(m.sourceAgentRunId)?.endedAt : undefined
  })),currentList?.files ?? []),[messages,currentList,runById])

  // Only a new authorized read invalidates tools. Masked text patches retain its token.
  const snapshotLiveRevision = snapshot ? toolEvidenceRevision(snapshot) : null
  // 「这个 run 在聊天里有东西可画」：思考块，或 Core 已经记账的工具证据计数。
  // 只有非工具证据的收尾 run 不出壳/不加气泡样式——绝不用一个空助手气泡占位。
  // 旧快照没有 executionToolCount 时退回证据总数。
  const runHasChatSurface = (run: AgentRunView): boolean => thinkingByRun.has(run.id) || (typeof run.executionToolCount === 'number' ? run.executionToolCount : run.executionEvidenceCount ?? 0) > 0
  // 运行耗时用既有 formatter；结束时间缺失（还在跑）就不出这一事实。
  const runDurationText = (run: AgentRunView): string | null => run.endedAt
    ? formatExecutionDuration(run.startedAt ?? run.createdAt, run.endedAt)
    : null
  const toolActivity = (run: AgentRunView, live: boolean) => threadId && <RunChatActivity key={`tools:${run.id}`}
    threadId={threadId} run={run} live={live} liveRevision={snapshotLiveRevision}
    onLiveFace={run.id === leadRun?.id ? setLiveFace : undefined}/>
  // A continuation may need a new thinking shell even though the first reply owns the run's tools.
  const thinkingShell = (run: AgentRunView) => {
    const entries = thoughts.pending.get(run.id)
    const needsTools = !toolAnchors.has(run.id) && runHasChatSurface(run)
    if (!entries?.length && !needsTools) return null
    return <ThinkingShell key={run.id} runId={run.id} entries={entries}
      live={runIsLive(run)} runDuration={runDurationText(run)}
      agent={displayAgents.find(agent => agent.agentId === run.agentId) ?? null}
      authorName={displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')}
      showAuthor={Boolean(snapshot && snapshot.members.length > 1)}>
      {needsTools && toolActivity(run, runIsLive(run))}
    </ThinkingShell>
  }
  // 还在跑、但快照还没记到任何证据的 run：工具行先裸挂在「正在处理」上方（不借空气泡壳），
  // 一旦有思考块/证据就改由壳或消息承载，两条分支互斥，因此永远只有一份。
  const runLiveToolRow = (run: AgentRunView) => {
    if (!runIsLive(run) || !threadId || toolAnchors.has(run.id) || runHasChatSurface(run)) return null
    return toolActivity(run, true)
  }
  // 子代理审计行（可选投影；缺字段的旧快照零节点）：按 child call 折成一行紧凑活动行。
  const subagentLines = useMemo(() => subagentActivityLines(snapshotSubagentActivity(snapshot), snapshot?.agentRuns ?? []), [snapshot])
  const flowEntries = useMemo<ChatFlowEntry[]>(() => {
    const entries: ChatFlowEntry[] = visibleMessages.map(message => ({ kind: 'message' as const, key: `message:${message.id}`, at: message.createdAt, message }))
    for (const line of memberLines) entries.push({ kind: 'member-line', key: line.key, at: line.createdAt, line })
    for (const line of subagentLines) entries.push({ kind: 'subagent-line', key: line.key, at: line.at, line })
    const replied = new Set<string>()
    for (const message of visibleMessages) {
      if (message.authorType === 'agent' && !message.withdrawn && message.sourceAgentRunId && message.body.trim()) replied.add(message.sourceAgentRunId)
    }
    for (const run of terminalRuns) {
      if (showRunEvent(run, replied)) entries.push({ kind: 'run-event', key: `run-event:${run.id}`, at: run.endedAt ?? run.createdAt, run })
    }
    // ISO 时间字符串按字典序即按时间序；等值时 sort 稳定，消息保持原序，系统行排在同刻消息之后。
    entries.sort((left, right) => left.at.localeCompare(right.at))
    // Unconfirmed rows are newer than every authoritative row already in the flow.
    // Appending them in queue order keeps M1,M2,M3 ordered even when M1's echo (Core's
    // later createdAt) has already arrived while M2/M3 are still optimistic.
    for (const send of outgoing) entries.push({ kind: 'outgoing', key: `outgoing:${send.localId}`, at: send.createdAt, send })
    return entries
  }, [visibleMessages, memberLines, subagentLines, terminalRuns, outgoing])
  // The final reply may share its one visible portrait with several preceding bubbles.
  const lastAvatarId = useMemo(() => {
    if (tail?.authorType !== 'agent') return null
    let first = tail
    let index = flowEntries.findLastIndex(entry => entry.kind === 'message' && entry.message === tail)
    while (index > 0) {
      const previous = flowEntries[--index]
      if (previous.kind !== 'message' || !sameMessageGroup(first, previous.message)) break
      first = previous.message
    }
    return first.id
  }, [flowEntries, tail])
  const lastId = flowEntries[flowEntries.length - 1]?.key
  const hasFailedRun = (snapshot?.agentRuns ?? []).some(run => run.status === 'failed')
  const showStarterEmpty = !loading && !flowEntries.length && !hasFailedRun && !preview && !running.length
  // 换会话就是换候选范围：上一轮的候选和光标区间一律丢掉。
  useEffect(() => { mentionToken.current = null; setMention(null); setMentionIndex(0); setSegment('chat'); setProgressExpanded(false); setAskMode(false) }, [item?.id, snapshot?.thread.id])
  const [chatMenu, setChatMenu] = useState<ChatMenu | null>(null)
  const gestures = useConversationGestures(sidebarHidden, onShowSidebar, setChatMenu, JSON.stringify([item?.id, threadId, activeSegment]))
  const headerMenuId = useId()
  const moreMenuId = useId()
  const headerActions = useRef<HTMLDivElement>(null)
  const openFind = () => headerActions.current?.querySelector<HTMLButtonElement>('.ln-thread-find-trigger')?.click()
  const slashId = useId()
  const [slashIndex, setSlashIndex] = useState<number | null>(0)
  useEffect(() => { setSlashIndex(0) }, [draft, item?.id, threadId])
  const slashChoices = slashIndex === null || imeComposing || mentionOpen || parallel ? [] : slashCommandsForDraft(draft, {
    hasShell: Boolean(onSlashCommand), canFind: Boolean(deliveryThreadId),
    canStop: Boolean(leadRun && progress.onStopRun && !leadRun.cancelRequestedAt && !stoppingRunIds.includes(leadRun.id))
  })
  const slashActiveIndex = Math.min(slashIndex ?? 0, slashChoices.length - 1)
  const slashActive = slashChoices[slashActiveIndex]
  const pickSlash = (command: SlashCommand) => {
    if (composing.current || input.current?.value !== draft || !slashChoices.includes(command)) return
    setSlashIndex(null)
    onDraft('')
    input.current?.focus()
    switch (command.id) {
      case 'find': openFind(); break
      case 'stop': if (leadRun) onStopRun?.(leadRun); break
      case 'clear': break
      case 'work': if (onSlashCommand) onSlashCommand('work'); else onShowWork(); break
      default: onSlashCommand?.(command.id)
    }
  }
  const openHeaderMenu = (id: string, trigger: HTMLElement) => {
    const rect = trigger.getBoundingClientRect()
    setChatMenu({ id, point: { x: rect.left, y: rect.bottom + 6 } })
  }
  const { bindItem } = useSortableList({
    ids: [], onReorder: () => {},
    onLongPressMenu: (id, point) => setChatMenu({ id, point })
  })
  useEffect(() => { setChatMenu(null) }, [item?.id, snapshot?.thread.id, activeSegment])
  // 补全后把光标放回正文：受控 textarea 要等新值渲染完再设区间。
  useEffect(() => {
    if (pendingCaret.current === null || !input.current) return
    const caret = pendingCaret.current
    pendingCaret.current = null
    input.current.setSelectionRange(caret, caret)
  }, [draft])
  useEffect(() => { pinned.current = true; setShowLatest(false); setLeftBottomKey(null); setDismissedLatestKey(null) }, [item?.id])
  useEffect(() => {
    if (pinned.current && scroll.current) {
      if (!readingFind.current) scroll.current.scrollTop = scroll.current.scrollHeight
    } else if (lastId) setShowLatest(true)
  }, [lastId, item?.id, snapshot?.throughGlobalSequence, activeSegment, running.length, Boolean(preview?.sidecarId), preview?.sidecarId, preview?.streamingText])
  useEffect(() => {
    if (!input.current) return
    if (returnToComposer.current) { returnToComposer.current = false; input.current.focus() }
    input.current.style.height = 'auto'
    input.current.style.height = `${Math.min(180, Math.max(36, input.current.scrollHeight))}px`
  }, [draft, asking, activeSegment, chatMenu])
  useEffect(() => {
    if (!progressExpanded) return
    progressHost.current?.scrollIntoView?.({ block: 'nearest' })
  }, [progressExpanded])
  useEffect(() => {
    const previous = previousRuns.current
    previousRuns.current = running
    if (progressExpanded && !running.some(run => previous.some(item => item.id === run.id))) setProgressExpanded(false)
  }, [running, progressExpanded])
  const jump = () => { pinned.current = true; scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }); setShowLatest(false); setLeftBottomKey(null); setDismissedLatestKey(null) }
  const jumpToMessage = (messageId: string) => {
    const target = scroll.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
    if (!target) return false
    pinned.current = false
    target.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setShowLatest(true)
    return true
  }
  const citationContext = useMemo<CitationContextValue>(() => ({
    resolve: (id, kind) => {
      if (kind !== 'run') {
        for (const bundle of bundles) {
          const task = bundle.tasks.find(row => row.taskId === id)
          if (task) return { kind: 'issue', id, label: task.title }
        }
      }
      if (kind !== 'issue') {
        const run = snapshot?.agentRuns.find(row => row.id === id)
        if (run) {
          const name = displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')
          return { kind: 'run', id, label: `${name} · ${agentRunPresentation(run).label}` }
        }
      }
      return null
    },
    onOpen: (reference: CitationReference) => {
      if (reference.kind === 'issue') {
        if (onOpenTaskCitation) onOpenTaskCitation(reference.id)
        else setChatNotice(t('当前无法打开这条引用。'))
        return
      }
      const run = snapshot?.agentRuns.find(row => row.id === reference.id)
      if (run?.anchorMessageId && jumpToMessage(run.anchorMessageId)) return
      const target = scroll.current?.querySelector<HTMLElement>(`[data-run-id="${CSS.escape(reference.id)}"]`)
      if (target) {
        pinned.current = false
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        setShowLatest(true)
      } else setChatNotice(t('当前无法打开这条引用。'))
    }
  }), [displayAgents, bundles, snapshot?.agentRuns, onOpenTaskCitation, t])
  const bottomNewCount = bottomUnreadCount(flowEntries, leftBottomKey)
  const showUnreadPill = showLatest && bottomNewCount > 0 && lastId !== dismissedLatestKey
  const title = item?.threadId
    ? formatThreadTitle({ id: item.threadId, title: item.title }, firstRunThreadId)
    : activeAgent?.displayName || item?.title || 'LOOM'
  // 群里说话是「给群名发消息」（Mikka `group-chat-view.tsx:271` 传的是 group.title）；
  // 只有单聊才写助手名（Mikka `messages/zh-CN.json:212` Nav.messageBot）。
  const speakerName = isGroup ? title : activeAgent?.displayName || title
  const artifacts = useMemo(() => resultEntries.map(entry => entry.selection), [resultEntries])
  // An OpenUI card's click continues this conversation through the same send path the composer uses.
  const openUiHost = useMemo<AgentOpenUiHost | null>(() => onPrompt ? { send: onPrompt } : null, [onPrompt])
  // 按 textarea 的真实光标重算 @ 查询；只有换了一个 token 才把高亮归零，↑↓ 浏览时不清零。
  const syncMention = (element: HTMLTextAreaElement): void => {
    // 输入法组合中、或当前作用域没有候选（单聊/快照不同步）时不开候选。
    if (composing.current || !scope) { mentionToken.current = null; setMention(null); setMentionIndex(0); return }
    const next = mentionQuery(element.value, element.selectionStart ?? element.value.length, element.selectionEnd ?? element.value.length, mentionMembers)
    const token = next ? `${next.start}:${next.end}:${next.query}` : null
    if (next) setParallelChoice(null)
    setMention(next ? { scope, query: next } : null)
    if (mentionToken.current !== token) { mentionToken.current = token; setMentionIndex(0) }
  }
  // 选中候选人：只替换 `@查询` 这一段，前后正文原样保留，收件人解析仍由 mentionRecipient 决定。
  // 点选也要按 textarea 的实时正文与选区复核：弹层是上一帧的状态，全选/光标移走/草稿被改写后
  // 旧区间已经作废，不能拿它去替换正文；复核不过就只关弹层，什么都不改。
  const pickMention = (member: MentionMember): void => {
    const element = input.current
    const text = element?.value ?? draft
    const live = liveMentionQuery(mentionOpen, text, element?.selectionStart ?? -1, element?.selectionEnd ?? -1)
    if (!live) { mentionToken.current = null; setMention(null); setMentionIndex(0); return }
    const next = completeMention(text, live, member)
    onDraft(next.text)
    if (next.text === text) element?.setSelectionRange(next.caret, next.caret)
    else pendingCaret.current = next.caret
    mentionToken.current = null
    setMention(null); setMentionIndex(0)
  }
  const insertMention = (member?: MentionMember): void => {
    const element = input.current
    const start = element?.selectionStart ?? draft.length
    const end = element?.selectionEnd ?? start
    const prefix = start > 0 && !/\s/.test(draft[start - 1]) ? ' @' : '@'
    // 菜单显示本地化名字，输入框沿用群聊补全的真实名字，保证路由与手动输入一致。
    const insertion = member ? `${prefix}${(member.storageName ?? member.displayName).trim()} ` : prefix
    const next = `${draft.slice(0, start)}${insertion}${draft.slice(end)}`
    setParallelChoice(null)
    onDraft(next)
    window.setTimeout(() => {
      const target = input.current
      if (!target) return
      const caret = start + insertion.length
      target.focus()
      target.setSelectionRange(caret, caret)
      syncMention(target)
    }, 0)
  }
  const manageMembers = onManageMembers ?? onMembers
  // The shell retries the last user text without any files. Don't silently resend a different request.
  const lastInput = messages.filter(message => message.authorType === 'user' || message.authorType === 'external_principal').at(-1)
  const retryAnchor = endedRun?.anchorMessageId && messages.find(message => message.id === endedRun.anchorMessageId)
  const retryHint = lastInput?.attachments.length ? t('请重新添加原附件后再发送。')
    : !lastInput?.body.trim() ? t('没有可重发的消息正文，请重新输入或添加附件。')
    : retryAnchor && (retryAnchor.authorType === 'user' || retryAnchor.authorType === 'external_principal') && retryAnchor.id !== lastInput.id
      ? t('最新消息不是这次请求，请从原消息重新发送。') : undefined
  const quoteLabel = interfaceLanguage === 'en' ? 'Quote and reply' : '引用回复'
  const fillFromMessage = (text: string, edit = false) => {
    if (!text.trim() || composing.current) return
    const excerpt = Array.from(text.trim().slice(0, 320)).slice(0, 160).join('').replace(/\r\n?|\n/g, '\n> ')
    const next = edit ? text : `> ${excerpt}\n\n${draft}`
    setParallelChoice(null)
    setMention(null)
    if (asking) closeAsk()
    // A modal context menu releases its focus trap only after this click commits.
    if (chatMenu) returnToComposer.current = true
    input.current?.focus()
    if (next !== draft) pendingCaret.current = next.length
    else input.current?.setSelectionRange(next.length, next.length)
    onDraft(next)
  }
  const menuItems: ContextActionItem[] = []
  const isHeaderMenu = chatMenu?.id === headerMenuId || chatMenu?.id === moreMenuId
  const menuAgent = isHeaderMenu ? activeAgent : displayAgents.find(agent => agent.agentId === chatMenu?.id)
  const menuMessage = chatMenu?.messageId ? visibleMessages.find(message => message.id === chatMenu.messageId) : null
  if (menuMessage) {
    const { text } = splitQuote(menuMessage.body)
    menuItems.push(
      { id: 'copy', icon: 'copy', label: t('复制消息'), onSelect: () => { void copyMessage(menuMessage.id, text) } },
      { id: 'quote', icon: 'quote', label: quoteLabel, disabled: !text.trim(), onSelect: () => fillFromMessage(text) }
    )
    if (menuMessage.authorType === 'user') menuItems.push({
      id: 'edit-message', icon: 'refresh', label: interfaceLanguage === 'en' ? 'Edit and resend' : '填入输入框重发',
      disabled: !text.trim(), onSelect: () => fillFromMessage(text, true)
    })
  }
  if (chatMenu?.id === moreMenuId) {
    if (activeSegment === 'chat' && snapshot && threadId && item?.threadId === threadId) menuItems.push({
      id: 'find', icon: 'search', label: t('在会话消息中查找'),
      onSelect: openFind
    })
    menuItems.push({ id: 'work', icon: 'board', label: t('打开工作面板'), onSelect: onShowWork })
  }
  if (isHeaderMenu && (!isGroup || !manageMembers)) menuItems.push({ id: 'profile', icon: 'user', label: t('助手资料'), onSelect: onProfile })
  if (chatMenu && menuAgent) {
    if (onEditAssistant) menuItems.push({
      id: 'edit', icon: 'settings', label: interfaceLanguage === 'en' ? 'Assistant settings' : '打开助手设置',
      onSelect: () => onEditAssistant(menuAgent.agentId)
    })
    const member = scope && activeSegment === 'chat' && mentionMembers.find(candidate => candidate.agentId === menuAgent.agentId)
    if (member) menuItems.push({ id: 'mention', icon: 'at', label: `@${member.displayName}`, onSelect: () => insertMention(member) })
  }
  if (chatMenu?.id && snapshot && manageMembers) menuItems.push({
    id: 'members', icon: 'people', label: uiAttribute('管理群聊成员'), onSelect: manageMembers
  })
  if (isHeaderMenu && snapshot && onWorkspaceManager) menuItems.push({
    id: 'workspace', icon: 'files', label: t('当前工作目录：{0}，点此管理项目', snapshot.thread.projectPath || t(HOST_DEFAULT_ROOT_LABEL)), onSelect: onWorkspaceManager
  })
  if (isHeaderMenu && hasResults) menuItems.push({
    id: 'results', icon: activeSegment === 'chat' ? 'file' : 'chat', label: activeSegment === 'chat' ? t('成果') : t('返回对话'),
    onSelect: () => activateSegment(activeSegment === 'chat' ? 'results' : 'chat')
  })
  return <AgentOpenUiProvider value={openUiHost}>
  <AgentCitationContext.Provider value={citationContext}>
  <main className="ln-conversation" aria-label={t('与{0}的对话', title)} {...gestures}>
    <header className="ln-chat-header">
      <div className="ln-chat-start">
        {sidebarHidden && <IconButton icon="panel" label={t('展开会话列表')} onClick={onShowSidebar} className="ln-chat-sidebar-toggle"/>}
        <button type="button" aria-label={t('返回会话列表')} onClick={onShowSidebar} className="ln-icon-button ln-chat-back">
          <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12.5 4 6.5 10l6 6"/></svg>
        </button>
      </div>
      <div className="ln-chat-center">
        <button type="button" className="ln-identity-pill" {...bindItem(headerMenuId)} aria-haspopup="menu" aria-expanded={chatMenu?.id === headerMenuId}
          data-live-state={headerLivingState === 'idle' ? undefined : headerLivingState} onClick={event => openHeaderMenu(headerMenuId, event.currentTarget)}>
          {isGroup ? <GroupAvatar title={title} members={activeMembers} size={24}/>
            : <Avatar agent={activeAgent} name={title} size={24} livingState={headerLivingState} idleAnimated
                showRunningDot={running.length > 0 && !pending} showPendingDot={headerLivingState === 'waiting' || headerLivingState === 'blocked'}/>}
          <strong>{title}</strong>{isGroup && <small>{uiAttribute('{0} 位助手', members.length)}</small>}
          {activeSegment === 'results' && <small>{t('成果')}</small>}<Icon name="down" size={12}/>
        </button>
        {activeSegment === 'chat' && running.length > 0 && <TaskCapsule key={threadId} {...progress}/>}
      </div>
      <div ref={headerActions} className="ln-chat-end">
        {activeSegment === 'chat' && snapshot && threadId && item?.threadId === threadId && <ThreadFindBar key={threadId}
          threadId={threadId} messages={snapshot.messages} transcript={scroll} pauseFollowing={pauseFollowing}/>}
        {inspectorHidden && <IconButton icon="board" label={t('打开工作面板')} onClick={onShowWork} className="ln-chat-work-toggle"/>}
        <button type="button" className="ln-icon-button ln-chat-more" aria-label={t('更多操作')} aria-haspopup="menu" aria-expanded={chatMenu?.id === moreMenuId}
          onClick={event => openHeaderMenu(moreMenuId, event.currentTarget)}><Icon name="more" size={18}/></button>
      </div>
    </header>
    <div className="ln-sr-only" role="log" aria-label={t('新回复')} aria-live="polite" aria-relevant="additions" aria-atomic="false" data-slot="chat-announcer">
      {chatAnnouncements.map(announcement => <p key={announcement.id}>{announcement.text}</p>)}
    </div>
    {/* Keep arrow-key tab navigation available on focus, not a second permanent header. */}
    {hasResults && <div className="ln-thread-tabs-row">
      <div className="ln-segment-tabs ln-thread-tabs" role="tablist" aria-label={t('聊天与成果')}>
        <button ref={chatTab} type="button" role="tab" id={chatTabId} aria-selected={activeSegment === 'chat'}
          aria-controls={chatPanelId} tabIndex={activeSegment === 'chat' ? 0 : -1}
          className={activeSegment === 'chat' ? 'is-selected' : ''} onClick={() => activateSegment('chat')}
          onKeyDown={handleTabKeyDown}>{t('聊天')}</button>
        <button ref={resultsTab} type="button" role="tab" id={resultsTabId} aria-selected={activeSegment === 'results'}
          aria-controls={resultsPanelId} tabIndex={activeSegment === 'results' ? 0 : -1}
          className={activeSegment === 'results' ? 'is-selected' : ''} onClick={() => activateSegment('results')}
          onKeyDown={handleTabKeyDown}>{t('成果')}</button>
      </div>
    </div>}
    {activeSegment === 'chat' && <div aria-hidden="true" className="ln-transcript-fade-overlay"/>}
    <div ref={scroll} className="ln-transcript"
      role={hasResults ? 'tabpanel' : undefined} id={hasResults ? chatPanelId : undefined}
      aria-labelledby={hasResults ? chatTabId : undefined} tabIndex={hasResults ? 0 : undefined}
      hidden={activeSegment !== 'chat'} onScroll={event => {
      if (readingFind.current) return
      const el = event.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90
      if (pinned.current) {
        setShowLatest(false)
        setLeftBottomKey(null)
        setDismissedLatestKey(null)
      } else {
        setLeftBottomKey(current => current ?? lastId ?? null)
      }
    }}>
      {activeSegment === 'chat' && <div className="ln-transcript-inner">
      {loading && !flowEntries.length && !preview && <div className="ln-chat-loading" role="status" aria-label="正在读取对话…"><span className="ln-sr-only">正在读取对话…</span><i/><i/><i/></div>}
      {showStarterEmpty && <Empty className="ln-chat-empty"><EmptyHeader><EmptyMedia>{isGroup ? <GroupAvatar title={title} members={activeMembers} size={56}/> : <Avatar agent={activeAgent} name={title} size={56} livingState={draft.trim() ? 'listening' : 'idle'} idleAnimated pokeable/>}</EmptyMedia><h1 className="ln-empty__title" data-slot="empty-title">{title}</h1><EmptyDescription>{item?.threadId ? t('发条消息，开始对话') : t('今天想一起做点什么？')}</EmptyDescription></EmptyHeader><EmptyContent><div className="ln-empty-starters" aria-label={t('试试这些例子')}>{[
        { icon:'board' as const, title:t('制定项目计划'), detail:t('列出每个阶段要做的事'), prompt:t('帮我把一个新项目拆解成清晰的阶段、交付物和可执行任务。') },
        { icon:'files' as const, title:t('整理任务清单'), detail:t('排一排哪些事要先做'), prompt:t('帮我整理接下来要做的事，按优先级生成一份任务清单。') },
        { icon:'file' as const, title:t('起草项目周报'), detail:t('汇总进展、风险和下周计划'), prompt:t('帮我起草一份项目周报，包含本周进展、风险和下周计划。') },
        { icon:'branch' as const, title:t('比较实施方案'), detail:t('比一比成本、难度和后续维护'), prompt:t('帮我从成本、复杂度和可维护性三个方面比较实施方案。') }
      ].map(starter => <button type="button" className="ln-empty-starter" key={starter.title} onClick={() => { onDraft(starter.prompt); input.current?.focus() }}><Icon name={starter.icon} size={16}/><span><strong>{starter.title}</strong><small>{starter.detail}</small></span></button>)}</div></EmptyContent></Empty>}
      {flowEntries.map((entry, entryIndex) => {
        if (entry.kind === 'member-line') {
          return <p key={entry.key} className="ln-member-system-line" data-member-event-kind={entry.line.kind} data-event-id={entry.line.eventId ?? undefined} data-agent-id={entry.line.agentId ?? undefined}>{entry.line.text}</p>
        }
        if (entry.kind === 'subagent-line') {
          const line = entry.line
          // 子代理审计行：一行紧凑活动行（父 run 还在跑且没有终态行时才出脉冲）；
          // 摘要/用量/耗时都是 Core 已遮蔽的计数与代码，原文只当纯文本。
          return <p key={entry.key} className="ln-member-system-line ln-subagent-line" data-subagent-key={line.key}
            data-subagent-status={line.status} data-subagent-live={line.live || undefined}>
            {line.live
              ? <ThinkingLoader className="ln-subagent-pulse" size="sm" variant="plain" phases={[line.text]}/>
              : <span className="ln-subagent-state">{line.text}</span>}
            {line.detail && <small className="ln-subagent-detail">{line.detail}</small>}
          </p>
        }
        if (entry.kind === 'run-event') {
          const run = entry.run
          // A missing reply may still have thinking or tool evidence. Keep its shell with the event.
          return <Fragment key={entry.key}>
            {thinkingShell(run)}
            <RunEventLine run={run} agentName={displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')}
              onJump={id => { if (!jumpToMessage(id)) setChatNotice(t('这条消息不在当前记录中。')) }}/>
          </Fragment>
        }
        if (entry.kind === 'outgoing') {
          const adjacent = (other?: ChatFlowEntry) => other?.kind === 'outgoing' && Math.abs(Date.parse(other.at) - Date.parse(entry.at)) < 300_000
          const before = adjacent(flowEntries[entryIndex - 1]), after = adjacent(flowEntries[entryIndex + 1])
          return <OptimisticUserMessage key={entry.key} send={entry.send} pending={pendingConfirmation.has(entry.send.localId)}
            group={before ? after ? ' is-group-middle' : ' is-group-end' : after ? ' is-group-start' : ''}
            onCopy={copyMessage} feedback={copyFeedback?.id === entry.send.localId ? copyFeedback.ok : undefined}/>
        }
        const message = entry.message
        const user = message.authorType === 'user' || message.authorType === 'external_principal'
        const author = displayAgents.find(agent => agent.agentId === message.authorId)
        const handoff = !user && /\[LOOM_HANDOFF|"dispatchId"|"tool_call_id"/.test(message.body)
        const quoted = splitQuote(message.body)
        const sourceQuote = quoted.quote
        const source = sourceQuote && deliveryThreadId && !loading && onSourceQuote ? findQuotedSource(sourceQuote) : null
        const run = !user && message.sourceAgentRunId ? runById.get(message.sourceAgentRunId) : undefined
        // Compare against the maximum sequence once per snapshot instead of scanning the transcript per bubble.
        const messageSettled = Boolean(message.body.trim()) || thoughts.lastSequence > message.sequence
        const live = !!run && runIsLive(run) && !messageSettled
        const entries = thoughts.byMessage.get(message.id)
        const ownsTools = run && toolAnchors.get(run.id) === message.id && (runHasChatSurface(run) || runIsLive(run))
        const hasActivity = Boolean(entries?.length || ownsTools)
        const messageContent = handoff
          ? <details className="ln-execution-record"><summary><Icon name="branch" size={14}/><span><strong>{t('执行记录')}</strong><small>{t('查看分工和工具使用情况')}</small></span><Icon name="right" size={12}/></summary><AgentMarkdown text={message.body}/></details>
          : <CollapsibleMessage>{sourceQuote && <ArtifactQuoteLine quote={sourceQuote}
              onOpen={source && onSourceQuote ? () => onSourceQuote(source, sourceQuote) : null}/>}
            <AgentMarkdown text={quoted.text} proposalContext={message.authorType === 'agent' ? proposalContexts?.get(message.authorId) ?? fallbackProposal : undefined}/></CollapsibleMessage>
        const neighborMessage = (offset: number): ThreadMessageView | null => {
          const neighbor = flowEntries[entryIndex + offset]
          return neighbor?.kind === 'message' ? neighbor.message : null
        }
        const groupedWithPrevious = sameMessageGroup(message, neighborMessage(-1))
        const groupedWithNext = sameMessageGroup(message, neighborMessage(1))
        const groupClass = groupedWithPrevious ? groupedWithNext ? ' is-group-middle' : ' is-group-end' : groupedWithNext ? ' is-group-start' : ''
        const senderName = user ? uiAttribute(CURRENT_USER_LABEL) : author?.displayName || message.authorDisplayName || uiAttribute('助手')
        const timeText = new Date(message.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        // Run citations can still find a completed reply after its redundant event line disappears.
        const completedRun = !user && message.sourceAgentRunId && runById.get(message.sourceAgentRunId)?.status === 'succeeded'
          ? message.sourceAgentRunId : undefined
        return <article className={`ln-message ${user ? 'is-user' : 'is-assistant'} ${handoff ? 'is-record' : ''}${groupClass}`} key={message.id}
          data-message-id={message.id} data-run-id={completedRun} aria-label={`${senderName}，${timeText}`}>
          {!user && (groupedWithPrevious
            ? <span className="ln-message-avatar is-placeholder" aria-hidden="true" />
            : author && onEditAssistant
              ? <button className="ln-message-avatar" type="button" aria-label={senderName} aria-haspopup="menu"
                  {...bindItem(author.agentId)} onClick={event => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    setChatMenu({ id: author.agentId, point: { x: rect.right, y: rect.bottom } })
                  }}><Avatar agent={author} name={senderName} size={28} idleAnimated={message.id === lastAvatarId}/></button>
              : <span className="ln-message-avatar" aria-hidden="true"><Avatar agent={author} name={senderName} size={28} idleAnimated={message.id === lastAvatarId}/></span>)}
          <div className="ln-message-body">
            {!user && !groupedWithPrevious && <div className="ln-message-header ln-message-author"><span>{senderName}</span><time dateTime={message.createdAt}>{timeText}</time></div>}
            {/* 思考、工具行与回复共用一个气泡背景；只有该 run 自己的封口块才能进入这个容器。 */}
            {handoff && !hasActivity ? messageContent
              : <div className={`ln-message-content${hasActivity ? ' ln-message-with-thinking' : ''}`}>
                {entries && <ThinkingBubbles entries={entries} live={live}/>}
                {ownsTools && run && toolActivity(run, live)}
                {messageContent}
              </div>}
            {message.authorType==='agent' && !handoff && deliveryThreadId && client && onOpenDelivery &&
              byMessage.get(message.id)?.map(file=><ChatFileDeliveryCard key={deliveryThreadId+':'+file.relativePath}
                file={file} client={client} threadId={deliveryThreadId} onOpenDrawer={onOpenDelivery}/>)}
            {message.id===lastMessage?.id && message.authorType==='agent' && currentList?.error && /\.(?:xlsx?|csv|tsv|docx|pptx|pdf|html?|png|jpe?g|webp)\b/i.test(message.body) &&
              <p className="ln-composer-hint" role="status">无法读取交付文件：{currentList.error} <button type="button" onClick={()=>setFileRetry(n=>n+1)}>重新读取</button></p>}
            {message.attachments.length > 0 && snapshot && <MessageAttachments attachments={message.attachments} threadId={snapshot.thread.id} messageId={message.id} loadPreview={onPreviewAttachment} onOpen={attachmentId => onAttachment(message.id, attachmentId)}/>}
            <div className="ln-message-actions">
              <button type="button" aria-label={t('复制消息')} title={t('复制消息')} onClick={() => { void copyMessage(message.id, quoted.text) }}>
                <Icon name={copyFeedback?.id === message.id && copyFeedback.ok ? 'check' : 'copy'} size={13}/></button>
              {quoted.text.trim() && <button type="button" aria-label={quoteLabel} title={quoteLabel} onClick={() => fillFromMessage(quoted.text)}>
                <Icon name="quote" size={13}/></button>}
              {message.authorType === 'user' && quoted.text.trim() && <button type="button" aria-label={t('重新编辑')} title={t('重新编辑')} onClick={() => fillFromMessage(quoted.text, true)}>
                <Icon name="refresh" size={13}/></button>}
              {copyFeedback?.id === message.id && <span role="status">{copyFeedback.ok ? t('已复制') : t('未能复制，请手动选择消息。')}</span>}
              {(user || groupedWithPrevious) && <time dateTime={message.createdAt}>{timeText}</time>}
            </div>
          </div>
        </article>
      })}
      {artifacts.length > 0 && <div className="ln-delivered-files">{artifacts.map(selection => <button type="button" className="ln-artifact-card" key={selection.artifact.artifactId} onClick={() => onArtifact(selection)}><span className="ln-document-icon"><Icon name="file" size={22}/></span><span><strong>{selection.artifact.relativePath.split(/[\\/]/).pop()}</strong><small>{resultStatusLabel(selection.candidate)}</small></span><Icon name="right" size={15}/></button>)}</div>}
      {pendingQuestions.map(question => onAnswerQuestion && <PiQuestionCard key={questionKey(question)} question={question} name={displayAgents.find(agent => agent.agentId === question.agentId)?.displayName || uiAttribute('助手')} onAnswer={onAnswerQuestion}/>)}
      {running.map(run => <Fragment key={run.id}>
        {runLiveToolRow(run)}
        {thinkingShell(run)}
      </Fragment>)}
      {preview && <Fragment key={preview.sidecarId}>
        {!(tail?.authorType === 'user' && tail.body === preview.userText) && <article className="ln-message is-user" data-sidecar-id={preview.sidecarId}>
          <div className="ln-message-body"><div className="ln-message-content ln-sidecar-text">{preview.userText}</div></div>
        </article>}
        <article className="ln-message is-assistant" data-sidecar-id={preview.sidecarId} aria-busy="true">
          <span className="ln-message-avatar" aria-hidden="true"><Avatar agent={previewAgent} name={previewName} size={28}
            livingState={preview.streamingText ? 'streaming' : 'thinking'}/></span>
          <div className="ln-message-body">
            <div className="ln-message-header ln-message-author"><span>{previewName}</span></div>
            <div className="ln-message-content ln-sidecar-text">{preview.streamingText ||
              <span role="status" aria-label={t('思考中…')} className="ln-sidecar-pulse"><i/><i/><i/></span>}</div>
          </div>
        </article>
      </Fragment>}
      {deliveryThreadId && running.length > 0 && <div ref={progressHost}>
        <RunProgress {...progress} livingState={headerLivingState}
          leadAgent={displayAgents.find(agent => agent.agentId === leadRun?.agentId) ?? null}
          expanded={progressExpanded}
          onExpandedChange={open => { setProgressExpanded(open); if (!open) setAskMode(false) }}
          questionHint={progressQuestionHint && !progressExpanded}/>
      </div>}
      {wakeLines.map(line => <p key={`wake:${line.recipientAgentId}`} className="ln-wake-restore" role={line.working ? 'status' : 'alert'} data-state={line.state}>{line.label}</p>)}
      {endedRun?.status === 'failed' && <RunFailure run={endedRun} runs={snapshot?.agentRuns ?? []} agent={displayAgents.find(agent => agent.agentId === endedRun.agentId) ?? null} sending={sending} onRetry={retryHint ? undefined : onRetryRun} retryHint={retryHint} onConfigure={onConfigureRuntime} onOpenRuntimeSetup={onOpenRuntimeSetup} platform={hostPlatform}/>}
      {systemMessages.length > 0 && <details className="ln-system-records"><summary>{t('会话记录')} <span>{systemMessages.length}</span></summary>{systemMessages.map(message => <AgentMarkdown key={message.id} text={message.body}/>)}</details>}
      </div>}
    </div>
    {hasResults && <ThreadResults entries={resultEntries} onArtifact={onArtifact}
      id={resultsPanelId} labelledBy={resultsTabId} active={activeSegment === 'results'}/>}
    <div className="ln-composer-area">
      {activeSegment === 'chat' && showLatest && (showUnreadPill
        ? <UnreadPill count={bottomNewCount} onJump={jump} onDismiss={() => setDismissedLatestKey(lastId ?? null)}/>
        : bottomNewCount === 0 && <button type="button" className="ln-jump-latest" title={t('回到最新消息')} aria-label={t('回到最新消息')} onClick={jump}><Icon name="down" size={18}/></button>)}
      {chatNotice && <div role="status" className="ln-composer-hint">{chatNotice} <button type="button" aria-label={t('关闭')} onClick={() => setChatNotice('')}>×</button></div>}
      {error && <div className="ln-send-error" role="alert" data-slot="send-error">
        <strong>{t('请求失败，请稍后重试。')}</strong>
        {error.trim() && error.trim() !== '请求失败，请稍后重试。' && <small>{error}</small>}
        {errorDiagnostic && <details className="ln-send-diagnostics"><summary>{t('诊断详情')}</summary><pre>{errorDiagnostic}</pre></details>}
        {errorRecovery && <details className="ln-send-diagnostics" data-slot="send-recovery">
          <summary>{t('未发出的原文')}</summary>
          <pre>{[errorRecovery.text, ...errorRecovery.files.map(file => file.name)].filter(Boolean).join('\n')}</pre>
        </details>}
        <p>{t('你的输入已保留。')}</p>
        {errorRecovery && onRecoverFailed && <button type="button" onClick={onRecoverFailed}>{t('找回原文')}</button>}
        <button type="button" disabled={sending || (errorRecovery ? !onRetryFailed : !hasDraftContent)}
          onClick={errorRecovery && onRetryFailed ? onRetryFailed : () => onSend(composerRecipientsForSend(), true)}>
          {sending ? t('正在重试…') : errorRecovery ? t('重试失败消息') : t('重试此回复')}
        </button>
      </div>}
      {deliveryThreadId && onToggleReview
        ? <ApprovalDockBar approvals={snapshot?.approvals ?? []} agents={displayAgents} busy={approvalBusy} expanded={Boolean(reviewExpanded)}
            onToggleExpand={onToggleReview} onBatchApprove={onBatchApprove ?? onToggleReview} onBatchReject={onBatchReject}/>
        : !onToggleReview && snapshot?.approvals.filter(a => a.status==='pending').map(a => <ApprovalRequestCard
            key={a.id} approval={a} agentName={displayAgents.find(agent=>agent.agentId===a.agentId)?.displayName ?? a.agentId}
            busy={approvalBusy} onResolve={onResolveApproval}/>)}
      {resolvedApproval && <p className="ln-approval-result" data-slot="approval-result" data-state={resolvedApproval.status} aria-label={`${approvalStatusLabel(resolvedApproval.status, resolvedApproval.resolutionCode)}的授权`}><Icon name={resolvedApproval.status === 'approved' ? 'check' : 'blocked'} size={14}/><span>{resolvedApproval.actionSummary}</span><em>{approvalStatusLabel(resolvedApproval.status, resolvedApproval.resolutionCode)}</em></p>}
      {asking && <ForegroundAsk
          key={foregroundAsk.scope}
          onClose={closeAsk}
          controller={foregroundAsk}
          draft={ordinarySendInFlight ? '' : draft}
          plainText={!ordinarySendInFlight && plainDraft}
          canBringAnswerToDraft={Boolean(answerDraft?.fits)}
          onBringAnswerToDraft={bringAnswerToDraft}
          canSupplement={canSupplementFromForeground}
          onSupplement={supplementFromForeground}
          supplementKey={supplementScopeKey}
          canStartNewTask={canStartNewTaskFromForeground}
          onStartNewTask={startNewTaskFromForeground}/>}
      {answerDraft && !answerDraft.fits && <p className="ln-composer-hint" role="status">
        {t('追加后将超过草稿上限，原草稿未更改。')}
      </p>}
      {activeSegment === 'chat' && !asking && <form className="ln-composer"
        onKeyDown={event => {
          if (!parallel || event.key !== 'Escape' || event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault(); event.stopPropagation(); cancelParallel()
        }}
        onDragOver={event => {
          if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' }
        }}
        onDrop={event => {
          if (!Array.from(event.dataTransfer.types).includes('Files')) return
          event.preventDefault(); event.stopPropagation()
          const items = Array.from(event.dataTransfer.items)
          if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory) || !event.dataTransfer.files.length) {
            setChatNotice(t('请拖入文件，文件夹不能直接添加。')); return
          }
          addPickedAttachments(event.dataTransfer.files, files, onFiles); setChatNotice(''); input.current?.focus()
        }}
        onPaste={event => { if (pasteAttachments(event.clipboardData, files, onFiles)) { event.preventDefault(); event.stopPropagation() } }} onSubmit={event => { event.preventDefault(); if (!complexBlocked && !composing.current && (draft.trim() || files.length)) sendComposer() }}>
        {quote && onRemoveQuote && <ArtifactQuoteChip quote={quote} onRemove={onRemoveQuote}/>}
        <PendingAttachments files={files} onRemove={onFiles}/>
        {showClassifiedHint && hint && <div className="ln-composer-hint" data-slot="midturn-suggestion"
          key={JSON.stringify([deliveryThreadId, activeRun?.id, activeRun?.executionEpoch, hint.kind])}>
          {hint.kind === 'separate'
            ? <div>
                <small>{t('这是另一项任务，建议新开会话；普通发送仍按原规则。')}</small>
                {onStartNewTask && draft.trim() && <button type="button" className="ln-action" data-testid="midturn-new-task"
                  onClick={() => { if (!composing.current && input.current?.value === draft) onStartNewTask(draft) }}>{t('另起新任务')}</button>}
              </div>
            : hint.kind === 'chat'
              ? <div>
                  <small>{t('这是闲聊，可带入前台快问，不会发送。')}</small>
                  <button type="button" className="ln-action" data-testid="midturn-foreground" onClick={() => {
                    if (!composing.current && input.current?.value === draft) {
                      setProgressExpanded(true)
                      setAskMode(true)
                      if (!foregroundAsk.pending && !foregroundAsk.text.length) foregroundAsk.setText(draft)
                    }
                  }}>{t('带入前台快问')}</button>
                </div>
              : <button type="button" data-testid="midturn-action" onClick={() => {
                  if (!composing.current && input.current?.value === draft) sendComposer()
                }}>{hint.kind === 'redirect' ? t('发送改向说明（不停止运行）') : t('发送补充到当前执行')}</button>}
        </div>}
        {slashActive && <SlashCommandPopup id={slashId} options={slashChoices} activeIndex={slashActiveIndex} onPick={pickSlash} onHover={setSlashIndex}/>}
        {mentionOpen && <MentionPopup id="ln-mention-options" options={mentionChoices} activeIndex={mentionActiveIndex} onPick={pickMention} onHover={setMentionIndex}/>}
        {parallel && <div className="ln-mention-popup" role="group" aria-label={t('选择并行助手')} data-slot="parallel-targets">
          {activeMembers.map((member, index) => {
            const picked = parallel.picked.includes(member.agentId)
            return <button type="button" key={`${member.agentId}:${index}`} role="checkbox" aria-checked={picked}
              className={`ln-mention-option${picked ? ' is-active' : ''}`} data-agent-id={member.agentId}
              disabled={invalidParallelRoster} autoFocus={index === 0 && !invalidParallelRoster}
              onKeyDown={event => moveParallelFocus(event, index)} onClick={() => toggleParallelTarget(member.agentId)}>
              <span className="ln-mention-option-name">{member.displayName}</span>
              {picked && <Icon name="check" size={12}/>}
            </button>
          })}
          <p className="ln-composer-hint" role="status">{parallelReason ? parallelReasonText(parallelReason)
            : t('已选 {0} 位助手，至少选 2 位', parallel.picked.length)}</p>
          <button type="button" className="ln-action is-primary" data-testid="parallel-confirm"
            disabled={!parallelTargets} onClick={sendParallel}>{t('并行发送')}</button>
          <button type="button" className="ln-action" data-testid="parallel-cancel"
            autoFocus={invalidParallelRoster} onClick={cancelParallel}>{t('取消')}</button>
        </div>}
        <footer className="ln-composer-footer"><div className="ln-composer-left">
          {isGroup && activeMembers.length > 0 && <IconButton icon="at" label={t('提及助手')} onClick={() => insertMention()}/>}
          {isGroup && activeMembers.length > 1 && <IconButton icon="people" className="ln-parallel-trigger" label={t('并行交给…')} active={!!parallel} onClick={() => {
            if (composing.current) return
            if (parallel) { cancelParallel(); return }
            mentionToken.current = null; setMention(null); setMentionIndex(0)
            parallelSent.current = false
            setParallelChoice({ client, context: parallelContext(), picked: [] })
          }}/>}
          <input ref={fileInput} type="file" multiple accept={USER_ATTACHMENT_ACCEPT} hidden onChange={event => { addPickedAttachments(event.target.files, files, onFiles); event.target.value = '' }}/>
          <IconButton icon="plus" label={t('添加附件，也可以直接粘贴图片')} onClick={() => fileInput.current?.click()}/>
        </div>
        <textarea ref={input} value={draft}
          onChange={event => { onDraft(event.target.value); syncMention(event.target) }}
          aria-label={t('给{0}发消息', speakerName)} placeholder={t('给 {0} 发消息', speakerName)} rows={1}
          aria-expanded={mentionOpen || slashActive ? true : undefined} aria-controls={mentionOpen ? 'ln-mention-options' : slashActive ? slashId : undefined}
          aria-activedescendant={mentionOpen ? `ln-mention-options-option-${mentionActiveIndex}` : slashActive ? `${slashId}-${slashActive.id}` : undefined}
          onCompositionStart={() => { composing.current = true; setImeComposing(true); mentionToken.current = null; setMention(null); setMentionIndex(0) }}
          onCompositionEnd={event => { composing.current = false; setImeComposing(false); syncMention(event.currentTarget) }}
          onClick={event => syncMention(event.currentTarget)}
          onKeyUp={event => { if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') syncMention(event.currentTarget) }}
          onFocus={() => setSlashIndex(0)}
          onBlur={event => {
            mentionToken.current = null; setMention(null); setMentionIndex(0)
            if (!event.relatedTarget?.closest('[data-slot="slash-commands"]')) setSlashIndex(null)
          }}
          onKeyDown={event => {
            // 输入法组合中的按键（含 keyCode 229）一个都不拦：回车/方向键/Tab 交给 IME。
            const composingNow = composing.current || event.nativeEvent.isComposing || event.keyCode === 229
            if (composingNow) return
            if (slashActive && event.currentTarget.value === draft && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setSlashIndex(null); return }
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                const step = event.key === 'ArrowDown' ? 1 : -1
                setSlashIndex((slashActiveIndex + step + slashChoices.length) % slashChoices.length)
                return
              }
              if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault()
                if (!event.repeat) pickSlash(slashActive)
                return
              }
            }
            // 弹层状态是上一帧的：Ctrl/Cmd+A 全选、光标移走、草稿在别处被改写之后它可能已经过期。
            // 拦键前按 textarea 的实时正文与选区复核，只有折叠光标仍在显示的查询里才算数；
            // 过期就关掉弹层，Tab/Enter 照常走焦点与发送，不拿旧区间替换正文。
            const live = liveMentionQuery(mentionOpen, event.currentTarget.value, event.currentTarget.selectionStart ?? -1, event.currentTarget.selectionEnd ?? -1)
            if (mentionOpen && !live) { mentionToken.current = null; setMention(null); setMentionIndex(0) }
            if (live) {
              if (event.key === 'ArrowDown') { event.preventDefault(); setMentionIndex(index => (index + 1) % mentionChoices.length); return }
              if (event.key === 'ArrowUp') { event.preventDefault(); setMentionIndex(index => (index - 1 + mentionChoices.length) % mentionChoices.length); return }
              if (event.key === 'Escape') { event.preventDefault(); setMention(null); setMentionIndex(0); return }
              // 候选展开时普通回车 / Tab 是「选人」而不是发送；带修饰键的回车仍交给发送方式判定。
              const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
              if (plain && (event.key === 'Enter' || event.key === 'Tab')) { event.preventDefault(); pickMention(mentionChoices[mentionActiveIndex]); return }
            }
            // Shift+Enter 换行；发送键由共享的 shouldSendComposerKey 按偏好判定，不另立规则。
            if (shouldSendComposerKey({ key: event.key, isComposing: composingNow, repeat: event.repeat, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey }, sendPreference.platform, sendPreference.sendMode)) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}/>
          {foregroundAskEligible && <button type="button" data-testid="foreground-open" className="ln-action"
            title={interfaceLanguage === 'en' ? 'Temporary private question' : '无痕临时快问'} onClick={() => { if (!composing.current) setAskMode(true) }}>{t('快问')}</button>}
          {client && modelAgent && onRuntimeSaved && onModelCatalogRetry &&
            <ComposerModelPicker key={JSON.stringify([item?.threadId ?? item?.id, modelAgent.agentId])} client={client} agent={modelAgent}
              permissions={computerAgents} catalog={modelCatalog} theme={theme} onSaved={onRuntimeSaved} onRetry={onModelCatalogRetry}/>}
        <ComposerVoiceButton key={`voice:${JSON.stringify([item?.id, threadId])}`} draft={draft} onDraft={onDraft} onNotice={setChatNotice}/>
        <button className="ln-send-button" type="submit" aria-label={sendLabel} title={!hasDraftContent ? (sending ? t('正在发送') : t('先输入消息或添加附件')) : sendLabel} disabled={!hasDraftContent || complexBlocked}>{(sending && !hasDraftContent) || complexBlocked ? <span className="ln-spinner"/> : <Icon name="up" size={17}/>}</button></footer>
      </form>}
    </div>
    <ContextActionMenu open={!!chatMenu && menuItems.length > 0} anchor={chatMenu?.point ?? null}
      title={menuMessage ? t('消息操作') : isHeaderMenu ? title : menuAgent?.displayName} items={menuItems}
      theme={theme} onClose={() => setChatMenu(null)}/>
  </main>
  </AgentCitationContext.Provider>
  </AgentOpenUiProvider>
}

/**
 * 复用 `new-conversation-availability.ts` 的判定与文案：同一个「未配置智能体／智能体不可用」
 * 结论，用在创建入口，也用在**失败的那一刻**（Mikka 的 `agentNoModel`/`agentHarnessMissing`
 * 两边同一个口径，错误里自带修复入口）。AgentProfile 与 ThreadCreationPreflight 的成员投影
 * 字段不同名，这里只做一次形状对齐，判定本身还是调那两个函数。
 */
export function runRuntimeGuidance(agent: AgentProfile | null): { available: boolean; status: string } | null {
  if (!agent) return null
  const candidate = {
    runtimeConfigured: agent.runtimeConfiguration !== null,
    runtimeReadiness: agent.runtimeReadiness.status,
    executionAvailability: agent.executionAvailability
  }
  return { available: isNewConversationMemberAvailable(candidate), status: newConversationMemberStatus(candidate) }
}

/**
 * Mikka `components/agents/approval-card/index.tsx:49-57` 的状态词：`submitting → 正在继续`、
 * `approved → 已同意`、`rejected → 已拒绝`、`answered → 已填写意见`，pending 兜底
 * `awaitingYourChoice`（「等待你的选择」）。LOOM 的授权状态词表与之一一对应。
 */
export function approvalStatusLabel(status: ActionApprovalView['status'], resolutionCode?: string | null): string {
  if (status === 'approved' && resolutionCode === 'bot_full_permission') return '全权限'
  return ({ pending: '等待你的选择', approved: '已同意', denied: '已拒绝', cancelled: '已取消', expired: '已过期' } as const)[status]
}

/**
 * Mikka `components/workspace/issue-thread-panel.tsx:557-562` 的 `thread-failure`：失败是时间线里的
 * 一个条目，里面是「人话原因 + 错误码折叠 + 修复入口 + 重试」。有结构化 failure 时整块挂
 * `RuntimeFailureNotice.tsx` 的 `RuntimeFailureNotice`（`agent-run` 版：原因一句、下一步一句、
 * 折叠的技术诊断），技术诊断因此可达；没有结构化 failure 时退回共享的
 * `agentRunPresentation()` 短词（如「尚未配置 Runtime」），不自己另编一套。
 */
export function RunFailure({ run, runs = [run], agent, sending, onRetry, retryHint, onConfigure, onOpenRuntimeSetup, platform = null }: {
  run: AgentRunView; runs?: readonly AgentRunView[]; agent: AgentProfile | null; sending: boolean
  onRetry?(): void; retryHint?: string; onConfigure?(): void; onOpenRuntimeSetup?(): void; platform?: HostPlatformKey | null
}) {
  // 没有结构化 failure 时的回退短词：共享层状态不改，只把这一条用户可见短词换成可翻译文案，
  // 业务语义仍是「尚未配置」。
  const fallbackReason = agentRunPresentation(run).label
  const reasonText = fallbackReason === '尚未配置运行端' ? uiAttribute('尚未配置 AI 引擎') : fallbackReason
  const guidance = runRuntimeGuidance(agent)
  const adapter = agent?.runtimeConfiguration?.adapterKind ?? null
  // Mikka `messages/zh-CN.json:1047-1061`（`未检测到 Agent / 还没装 Agent / 怎么装 / 复制 {command}`）
  // 把「先装再跑」的指南放在卡住的地方，而不是只到「未配置智能体」为止。平台未知时不猜命令，
  // 只给官方安装说明（`runtimeInstallGuide` 在 platform 为 null 时本来就不下发 shell 命令）。
  const guide = adapter ? runtimeInstallGuide(adapter, platform) : null
  const needsLogin = agent?.runtimeReadiness.blockers.some(blocker => /auth|login/.test(blocker.code)) ?? false
  const retryUx = manualRetryUx(run, runs)
  return <section className="ln-run-failure" role="alert" data-run-id={run.id} data-state="failed" aria-label="这次运行没有完成">
    {run.failure
      ? <RuntimeFailureNotice failure={run.failure} presentation="agent-run"/>
      : <p className="ln-run-failure-reason">{reasonText}</p>}
    {run.terminalReasonCode && <details className="ln-run-failure-code"><summary>错误码</summary><code>{run.terminalReasonCode}</code></details>}
    {guidance && !guidance.available && <p className="ln-run-failure-state">{uiAttribute('{0} · {1}。先配置好 AI 引擎，再重试这次请求。', agent?.displayName || uiAttribute('当前助手'), guidance.status)}</p>}
    {guide && guidance && !guidance.available && <details className="ln-run-failure-guide" data-slot="run-install-guide">
      <summary>{needsLogin ? '怎么登录' : '还没装 Agent，怎么装'}</summary>
      <RuntimeInstallationGuide id={`ln-run-failure-guide-${run.id}`} label={adapter ? adapterLabel(adapter) : uiAttribute('AI 引擎')} guide={guide}
        mode={needsLogin ? 'login' : 'install'} busy={false} checking={false} feedback={null}
        onCheck={() => onOpenRuntimeSetup?.()}/>
    </details>}
    <div className="ln-run-failure-actions">
      {retryHint && retryUx !== 'hidden' && retryUx !== 'automatic' && <small>{retryHint}</small>}
      {retryUx !== 'hidden' && <button type="button" className="ln-action" disabled={sending || !onRetry || retryUx === 'automatic'} title={retryUx === 'automatic' ? '自动重试最多 3 次，全部失败后才需要手动重试。' : uiAttribute('重试前先核对已有成果，避免重复操作')} onClick={onRetry}>{sending ? '正在重试…' : retryUx === 'automatic' ? '自动重试中' : '重试'}</button>}
      <button type="button" className="ln-action is-primary" disabled={!onConfigure} onClick={onConfigure}>{uiAttribute('去配置 AI 引擎')}</button>
    </div>
  </section>
}
