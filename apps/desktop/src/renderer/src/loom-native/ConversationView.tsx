import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { uiAttribute } from '../interface-language'
import type { ActionApprovalView, AgentRunView, DomainEventView, HostPlatformKey, ThreadMessageView } from '@contracts'
import type { AgentProfile, ArtifactSelection, ConversationItem, ThreadSnapshot, WorkBundle } from './types'
import { AgentMarkdown } from './AgentMarkdown'
import { AgentOpenUiProvider, type AgentOpenUiHost } from './AgentOpenUiButton'
import { PiQuestionCard } from './PiQuestionCard'
import { questionKey, type PiAnswer, type PiQuestion } from './pi-questions'
import { Avatar } from './Avatar'
import { GroupAvatar } from './GroupAvatar'
import { mentionRecipient } from './group-mentions'
import { MentionPopup } from './MentionPopup'
import { completeMention, liveMentionQuery, mentionOptions, mentionQuery, mentionScope, type MentionMember, type MentionQuery } from './mention-completion'
import { useComposerSendPreference } from './ComposerSendPreference'
import { Icon, IconButton } from './icons'
import { MessageAttachments, PendingAttachments, addPickedAttachments, pasteAttachments, type AttachmentPreviewLoader } from './UserAttachments'
import { USER_ATTACHMENT_ACCEPT } from './user-attachments'
import { RunEventLine, RunningActivity } from './RunningActivity'
import { ThinkingBubbles, ThinkingShell } from './ThinkingBubble'
import { chatThinkingAnchors, chatThinkingByRun } from './thinking-projection'
import { manualRetryUx } from './retry-ux'
import { wakeRestoreLines } from './wake-restore'
import { approvalAging, approvalAgingText } from './approval-aging'
import { AgentCitationContext, type CitationContextValue, type CitationReference } from './AgentCitations'
import { CollapsibleMessage } from './CollapsibleMessage'
import { ArtifactQuoteChip, ArtifactQuoteLine } from './ArtifactQuote'
import { splitQuote, type ArtifactQuote } from './artifact-quote'
import { bottomUnreadCount, UnreadPill } from './UnreadPill'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from './EmptyState'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import { RuntimeFailureNotice } from '../RuntimeFailureNotice'
import { RuntimeInstallationGuide } from '../RuntimeInstallationGuide'
import { runtimeInstallGuide } from '../runtime-install-guide'
import { isNewConversationMemberAvailable, newConversationMemberStatus } from '../new-conversation-availability'
import { agentRunPresentation } from '../../../shared/execution-presentation'
import { shouldSendComposerKey } from '../../../shared/shortcuts'
import { adapterLabel } from '../runtime-products'
import { hasThreadResults, resultStatusLabel, threadResultEntries, type ThreadSegment } from './thread-artifacts'
import { ThreadResults } from './ThreadResults'
import type { ComputerAgentMode, ComputerAgentPort } from './host-services'
import { CURRENT_USER_LABEL, HOST_DEFAULT_ROOT_LABEL, displayAgentCopy } from '../seed-copy'
import { formatThreadTitle } from '../camp-title'

/** 群成员系统行（验收 C2）：由 timeline 的群成员变更事件生成，是聊天流条目，不写库、不进「会话记录」。 */
export type MemberSystemLine = {
  key: string
  eventId: string | null
  agentId: string | null
  kind: 'added' | 'removed'
  text: string
  createdAt: string
}

/** 聊天流条目：消息与群成员系统行按时间合并后的统一形状。 */
type ChatFlowEntry =
  | { kind: 'message'; key: string; at: string; message: ThreadMessageView }
  | { kind: 'member-line'; key: string; at: string; line: MemberSystemLine }
  | { kind: 'run-event'; key: string; at: string; run: AgentRunView }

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
  return <section className="ln-approval-request" aria-label="等待你的授权" data-state={approval.status} aria-busy={busy}>
    <strong><Icon name="hand" size={16}/>需要你确认<span className="ln-approval-state" data-state={approval.status}>{approvalStatusLabel(approval.status)}</span></strong>
    <p>{approval.actionSummary}</p>
    {approval.reason && <small>{approval.reason}</small>}
    <ApprovalAge requestedAt={approval.requestedAt}/>
    <p className="ln-approval-scope">{agentName} · {approval.options.some(option => option.kind === 'allow_session') ? '持续授权仅限此原生会话，具体范围见选项。' : uiAttribute('本次请求按 AI 引擎提供的范围授权。')}</p>
    <div>{approval.options.map(option => <button type="button" disabled={busy} key={option.optionId} title={option.consequence} className={option.kind === 'allow_once' ? 'is-once' : option.kind === 'allow_session' ? 'is-persistent' : ''} onClick={() => onResolve(approval.id, option.optionId)}>{option.label}</button>)}</div>
  </section>
}

export function ConversationView({ item, snapshot, agents, bundles, loading, sending, draft, files, error, errorDiagnostic = null, quote = null, onRemoveQuote, onDraft, onFiles, onSend, onPrompt, onProfile, onArtifact, onShowSidebar, sidebarHidden, onShowWork, inspectorHidden, onAttachment, onPreviewAttachment, onResolveApproval, approvalBusy, onMembers, onWorkspaceManager, onRetryRun, onConfigureRuntime, onOpenRuntimeSetup, hostPlatform = null, questions = [], onAnswerQuestion, onStopRun, stoppingRunIds = [], onOpenTaskCitation, computerAgents = null, firstRunThreadId = null }: {
  item: ConversationItem | null; snapshot: ThreadSnapshot | null; agents: AgentProfile[]; bundles: WorkBundle[]; loading: boolean; sending: boolean
  draft: string; files: File[]; error: string | null; errorDiagnostic?: string | null
  /** 成果里选中的文字：在输入框上方等待随下一条消息发出。 */
  quote?: ArtifactQuote | null; onRemoveQuote?(): void
  onDraft(value: string): void; onFiles(files: File[]): void
  onSend(agentId?: string): void; onPrompt?(text: string): Promise<boolean>; onProfile(): void; onArtifact(selection: ArtifactSelection): void
  onShowSidebar(): void; sidebarHidden: boolean; onShowWork(): void; inspectorHidden: boolean
  onAttachment(messageId: string, attachmentId: string): void
  /** Image thumbnails for a sent attachment read back through Core; absent when the connection cannot preview. */
  onPreviewAttachment?: AttachmentPreviewLoader
  onResolveApproval(approvalId: string, optionId: string): void; approvalBusy: boolean; onMembers?(): void; onWorkspaceManager?(): void
  questions?: PiQuestion[]; onAnswerQuestion?(question: PiQuestion, answer: PiAnswer): Promise<void>
  onRetryRun?(): void; onConfigureRuntime?(): void; onOpenRuntimeSetup?(): void; hostPlatform?: HostPlatformKey | null
  onStopRun?(run: AgentRunView): void; stoppingRunIds?: readonly string[]
  /** Open a cited LOOM task in the work inspector; absent outside the app shell. */
  onOpenTaskCitation?(taskId: string): void
  /** Host-owned computer/runtime control mode port; absent in tests or unsupported hosts. */
  computerAgents?: ComputerAgentPort | null
  /** Durable onboarding checkpoint id; never inferred from a user room's title text. */
  firstRunThreadId?: string | null
}) {
  const t = useUiText()
  const interfaceLanguage = useInterfaceLanguage()
  const scroll = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const pinned = useRef(true)
  const [showLatest, setShowLatest] = useState(false)
  // 「成果」段（Mikka 的 Artifact 段）：这条线程实际产出的一切，按 计划/改动/报告/截图 分组。
  // 会话流尾部的产物卡与成果段读同一份 entries，打开的是同一个既有预览入口（成果浮层）。
  const resultEntries = useMemo(() => threadResultEntries(bundles, snapshot?.thread.id), [bundles, snapshot?.thread.id])
  const hasResults = hasThreadResults(resultEntries)
  const [segment, setSegment] = useState<ThreadSegment>('chat')
  const [copied, setCopied] = useState<string | null>(null)
  const [leftBottomKey, setLeftBottomKey] = useState<string | null>(null)
  const [dismissedLatestKey, setDismissedLatestKey] = useState<string | null>(null)
  // 发送方式（回车 / Ctrl+Enter）：桌面端由 ShortcutProvider 托管，Web 直连走 localStorage。
  const sendPreference = useComposerSendPreference()
  // @ 候选状态带着作用域：换会话/换快照时旧候选同步失效，不可能被显示，也不可能被选中。
  const [mention, setMention] = useState<{ scope: string; query: MentionQuery } | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const mentionToken = useRef<string | null>(null)
  const pendingCaret = useRef<number | null>(null)
  const displayAgents = useMemo(() => agents.map(displayAgentCopy), [agents, interfaceLanguage])
  const activeAgent = displayAgents.find(agent => agent.agentId === (item?.agentId || snapshot?.thread.defaultLeadAgentId))
  const [fullMode, setFullMode] = useState<ComputerAgentMode>('ask')
  const [fullModeReady, setFullModeReady] = useState(false)
  const [fullModeBusy, setFullModeBusy] = useState(false)
  const messages = useMemo(() => snapshot?.messages.filter(message => !message.withdrawn) ?? [], [snapshot?.messages])
  const visibleMessages = useMemo(() => messages.filter(message => message.authorType !== 'system'), [messages])
  const systemMessages = useMemo(() => messages.filter(message => message.authorType === 'system'), [messages])
  const pendingQuestions = questions.filter(question => question.threadId === snapshot?.thread.id)
  const pendingApprovalRunIds = (snapshot?.approvals ?? []).filter(approval => approval.status === 'pending').map(approval => approval.agentRunId)
  const waitingRuns = new Set([...pendingQuestions.map(question => question.agentRunId), ...pendingApprovalRunIds])
  const running = useMemo(() => snapshot?.agentRuns.filter(run => ['running', 'queued', 'waiting'].includes(run.status)) ?? [], [snapshot?.agentRuns])
  const wakeLines = useMemo(() => snapshot ? wakeRestoreLines(snapshot, displayAgents) : [], [snapshot, displayAgents])
  const terminalRuns = useMemo(() => snapshot?.agentRuns.filter(run => ['succeeded', 'failed', 'cancelled'].includes(run.status)) ?? [], [snapshot?.agentRuns])
  // 最近一次运行：失败时仍在末尾保留可操作的失败卡；终态事实本身进入上面的时间流。
  const endedRun = useMemo(() => {
    const runs = [...(snapshot?.agentRuns ?? [])]
      .filter(run => ['succeeded', 'failed', 'cancelled'].includes(run.status))
      .sort((left, right) => (left.startedAt ?? left.createdAt).localeCompare(right.startedAt ?? right.createdAt))
    return runs[runs.length - 1] ?? null
  }, [snapshot?.agentRuns])
  // Mikka approval-card `:573-576`：处理完的授权不整块消失，交互区收起后降级成一条结论行。
  // 这里只留最近一次已处理的请求，避免历史授权把输入区顶走。
  const resolvedApproval = useMemo(() => {
    const resolved = (snapshot?.approvals ?? []).filter(approval => approval.status !== 'pending')
      .sort((left, right) => (left.resolvedAt ?? left.requestedAt).localeCompare(right.resolvedAt ?? right.requestedAt))
    return resolved[resolved.length - 1] ?? null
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
  const isGroup = (snapshot?.members.filter(member => member.membershipStatus === 'active').length ?? 0) > 1
  const composerAgentId = isGroup
    ? mentionRecipient(draft, rawActiveMembers) ?? activeAgent?.agentId
    : activeAgent?.agentId
  const composerAgent = displayAgents.find(agent => agent.agentId === composerAgentId) ?? activeAgent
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
  const thinkingByRun = useMemo(() => chatThinkingByRun(snapshot?.executionEvidence), [snapshot?.executionEvidence])
  // 有思考块的 run 按 run 先后排：同一条助手消息被多个 run 锚定时，块序就是 run 序。
  const thinkingRuns = useMemo(() => (snapshot?.agentRuns ?? [])
    .filter(run => thinkingByRun.has(run.id))
    .sort((left, right) => (left.startedAt ?? left.createdAt).localeCompare(right.startedAt ?? right.createdAt) || left.id.localeCompare(right.id)),
    [snapshot?.agentRuns, thinkingByRun])
  // 思考挂在**助手消息**里：runId → 该 run 的第一条助手回复（口径见 chatThinkingAnchors 的注释）。
  const thinkingAnchors = useMemo(() => chatThinkingAnchors(thinkingRuns, visibleMessages), [thinkingRuns, visibleMessages])
  const thinkingByMessage = useMemo(() => {
    const byMessage = new Map<string, AgentRunView[]>()
    for (const run of thinkingRuns) {
      const messageId = thinkingAnchors.get(run.id)
      if (!messageId) continue
      const anchored = byMessage.get(messageId)
      if (anchored) anchored.push(run)
      else byMessage.set(messageId, [run])
    }
    return byMessage
  }, [thinkingRuns, thinkingAnchors])
  // 回复还没落地的 run（运行中、或回复缺失/被撤回）用同款助手气泡壳占位；已锚进消息的一律返回 null，不双份。
  const thinkingShell = (run: AgentRunView) => thinkingAnchors.has(run.id) ? null : <ThinkingShell key={run.id}
    runId={run.id} entries={thinkingByRun.get(run.id)}
    agent={displayAgents.find(agent => agent.agentId === run.agentId) ?? null}
    authorName={displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')}
    showAuthor={Boolean(snapshot && snapshot.members.length > 1)}/>
  const flowEntries = useMemo<ChatFlowEntry[]>(() => {
    const entries: ChatFlowEntry[] = visibleMessages.map(message => ({ kind: 'message' as const, key: `message:${message.id}`, at: message.createdAt, message }))
    for (const line of memberLines) entries.push({ kind: 'member-line', key: line.key, at: line.createdAt, line })
    for (const run of terminalRuns) entries.push({ kind: 'run-event', key: `run-event:${run.id}`, at: run.endedAt ?? run.createdAt, run })
    // ISO 时间字符串按字典序即按时间序；等值时 sort 稳定，消息保持原序，系统行排在同刻消息之后。
    return entries.sort((left, right) => left.at.localeCompare(right.at))
  }, [visibleMessages, memberLines, terminalRuns])
  const lastId = flowEntries[flowEntries.length - 1]?.key
  const hasFailedRun = (snapshot?.agentRuns ?? []).some(run => run.status === 'failed')
  const showStarterEmpty = !loading && !flowEntries.length && !hasFailedRun
  // 换会话就是换候选范围：上一轮的候选和光标区间一律丢掉。
  useEffect(() => { mentionToken.current = null; setMention(null); setMentionIndex(0); setSegment('chat') }, [item?.id, snapshot?.thread.id])
  useEffect(() => {
    if (!computerAgents?.modeStatus || !composerAgentId) { setFullMode('ask'); setFullModeReady(false); return }
    let stale = false
    setFullModeReady(false)
    void computerAgents.modeStatus(composerAgentId).then(result => {
      if (stale || result.assistantId !== composerAgentId) return
      setFullMode(result.mode === 'full' ? 'full' : 'ask')
      setFullModeReady(true)
    }).catch(() => { if (!stale) { setFullMode('ask'); setFullModeReady(false) } })
    return () => { stale = true }
  }, [computerAgents, composerAgentId])
  const chooseFullMode = (mode: ComputerAgentMode): void => {
    if (!computerAgents?.setMode || !composerAgentId || fullModeBusy || mode === fullMode) return
    setFullModeBusy(true)
    void computerAgents.setMode(composerAgentId, mode).then(result => {
      if (result.assistantId !== composerAgentId || result.mode !== mode) throw new Error('mode mismatch')
      setFullMode(mode)
      setFullModeReady(true)
    }).catch(() => setFullModeReady(false)).finally(() => setFullModeBusy(false))
  }
  // 补全后把光标放回正文：受控 textarea 要等新值渲染完再设区间。
  useEffect(() => {
    if (pendingCaret.current === null || !input.current) return
    const caret = pendingCaret.current
    pendingCaret.current = null
    input.current.setSelectionRange(caret, caret)
  }, [draft])
  useEffect(() => { pinned.current = true; setShowLatest(false); setLeftBottomKey(null); setDismissedLatestKey(null) }, [item?.id])
  useEffect(() => {
    if (pinned.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
    else if (lastId) setShowLatest(true)
  }, [lastId, item?.id, snapshot?.throughGlobalSequence, segment])
  useEffect(() => {
    if (!input.current) return
    input.current.style.height = 'auto'
    input.current.style.height = `${Math.min(180, Math.max(36, input.current.scrollHeight))}px`
  }, [draft])
  const jump = () => { pinned.current = true; scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: 'smooth' }); setShowLatest(false); setLeftBottomKey(null); setDismissedLatestKey(null) }
  const jumpToMessage = (messageId: string) => {
    const target = scroll.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
    if (!target) return
    pinned.current = false
    target.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setShowLatest(true)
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
      if (reference.kind === 'issue') { onOpenTaskCitation?.(reference.id); return }
      const run = snapshot?.agentRuns.find(row => row.id === reference.id)
      if (run?.anchorMessageId) { jumpToMessage(run.anchorMessageId); return }
      const target = scroll.current?.querySelector<HTMLElement>(`[data-run-id="${CSS.escape(reference.id)}"]`)
      if (target) {
        pinned.current = false
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        setShowLatest(true)
      }
    }
  }), [displayAgents, bundles, snapshot?.agentRuns, onOpenTaskCitation])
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
  const insertMention = (): void => {
    const element = input.current
    const start = element?.selectionStart ?? draft.length
    const end = element?.selectionEnd ?? start
    const insertion = start > 0 && !/\s/.test(draft[start - 1]) ? ' @' : '@'
    const next = `${draft.slice(0, start)}${insertion}${draft.slice(end)}`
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
  return <AgentOpenUiProvider value={openUiHost}>
  <AgentCitationContext.Provider value={citationContext}>
  <main className="ln-conversation" aria-label={`与${title}的对话`}>
    <header className="ln-chat-header">
      {sidebarHidden && <IconButton icon="panel" label="展开会话列表" onClick={onShowSidebar} className="ln-chat-sidebar-toggle"/>}
      <button type="button" className="ln-identity-pill" onClick={onProfile}>{isGroup ? <GroupAvatar title={title} members={activeMembers} size={23}/> : <Avatar agent={activeAgent} name={title} size={23}/>}<strong>{title}</strong></button>
      {snapshot && onWorkspaceManager && <button type="button" className="ln-chat-root"
        title={'当前工作根：'+snapshot.thread.projectPath+'。点击管理其他项目'}
        aria-label="管理工作根目录" onClick={onWorkspaceManager}><Icon name="files" size={13}/>
        <span>{snapshot.thread.projectBindingKind==='directory'
          ? (snapshot.thread.projectPath.split(/[\\/]/).filter(Boolean).pop()||uiAttribute('当前项目'))
          : uiAttribute(HOST_DEFAULT_ROOT_LABEL)}</span></button>}
      {onMembers && snapshot && <button type="button" className="ln-chat-members-trigger" aria-label={uiAttribute("管理群聊成员")} onClick={onMembers}><Icon name="people" size={15}/><span>{uiAttribute("{0} 位助手", snapshot.members.filter(member => member.membershipStatus === 'active').length)}</span></button>}
      {inspectorHidden && <IconButton icon="board" label="打开工作面板" onClick={onShowWork} className="ln-chat-work-toggle"/>}
    </header>
    {/* 聊天 | 成果（Mikka ThreadSegments）：线程产出过什么才出现，否则顶栏保持原样。 */}
    {hasResults && <div className="ln-thread-tabs-row">
      <div className="ln-segment-tabs ln-thread-tabs" role="tablist" aria-label="对话或成果">
        <button type="button" role="tab" aria-selected={segment === 'chat'} className={segment === 'chat' ? 'is-selected' : ''} onClick={() => { pinned.current = true; setSegment('chat') }}>聊天</button>
        <button type="button" role="tab" aria-selected={segment === 'results'} className={segment === 'results' ? 'is-selected' : ''} onClick={() => setSegment('results')}>成果</button>
      </div>
    </div>}
    {segment === 'chat' ? <div className="ln-transcript" ref={scroll} onScroll={event => {
      const el = event.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90
      if (pinned.current) {
        setShowLatest(false)
        setLeftBottomKey(null)
        setDismissedLatestKey(null)
      } else {
        setLeftBottomKey(current => current ?? lastId ?? null)
      }
    }}>
      {loading && !flowEntries.length && <div className="ln-chat-loading" role="status" aria-label="正在读取对话…"><span className="ln-sr-only">正在读取对话…</span><i/><i/><i/></div>}
      {showStarterEmpty && <Empty className="ln-chat-empty"><EmptyHeader><EmptyMedia>{isGroup ? <GroupAvatar title={title} members={activeMembers} size={56}/> : <Avatar agent={activeAgent} name={title} size={56}/>}</EmptyMedia><h1 className="ln-empty__title" data-slot="empty-title">{title}</h1><EmptyDescription>{item?.threadId ? t('从一条消息开始。') : t('聊聊想法，或交给我一件事。')}</EmptyDescription></EmptyHeader><EmptyContent><div className="ln-empty-starters" aria-label={t('试试从这些事情开始')}>{[
        { icon:'board' as const, title:t('拆解项目计划'), detail:t('把想法拆成清晰的阶段和可执行任务'), prompt:t('帮我把一个新项目拆解成清晰的阶段、交付物和可执行任务。') },
        { icon:'files' as const, title:t('整理任务清单'), detail:t('梳理待办事项，明确下一步优先级'), prompt:t('帮我整理接下来要做的事，按优先级生成一份任务清单。') },
        { icon:'file' as const, title:t('起草项目周报'), detail:t('整理进展、风险和下周计划'), prompt:t('帮我起草一份项目周报，包含本周进展、风险和下周计划。') },
        { icon:'branch' as const, title:t('比较实施方案'), detail:t('从成本、复杂度和可维护性比较'), prompt:t('帮我从成本、复杂度和可维护性三个方面比较实施方案。') }
      ].map(starter => <button type="button" className="ln-empty-starter" key={starter.title} onClick={() => { onDraft(starter.prompt); input.current?.focus() }}><Icon name={starter.icon} size={16}/><span><strong>{starter.title}</strong><small>{starter.detail}</small></span></button>)}</div></EmptyContent></Empty>}
      {flowEntries.map((entry, entryIndex) => {
        if (entry.kind === 'member-line') {
          return <p key={entry.key} className="ln-member-system-line" data-member-event-kind={entry.line.kind} data-event-id={entry.line.eventId ?? undefined} data-agent-id={entry.line.agentId ?? undefined}>{entry.line.text}</p>
        }
        if (entry.kind === 'run-event') {
          const run = entry.run
          // 思考块属于助手消息：回复落地时它在那条消息里，这里不再放一份（不双份）；只有回复缺失
          // 的 run 才用同款助手气泡壳占位——绝不裸放成状态行。RunEventLine 本身不动。
          return <Fragment key={entry.key}>
            {thinkingShell(run)}
            <RunEventLine run={run} agentName={displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')}
              onJump={jumpToMessage}/>
          </Fragment>
        }
        const message = entry.message
        const user = message.authorType === 'user' || message.authorType === 'external_principal'
        const author = displayAgents.find(agent => agent.agentId === message.authorId)
        const handoff = !user && /\[LOOM_HANDOFF|"dispatchId"|"tool_call_id"/.test(message.body)
        const quoted = splitQuote(message.body)
        const messageThinking = user ? [] : (thinkingByMessage.get(message.id) ?? []).filter(run => thinkingByRun.has(run.id))
        const messageContent = handoff
          ? <details className="ln-execution-record"><summary><Icon name="branch" size={14}/><span><strong>执行记录</strong><small>查看派发与工具过程</small></span><Icon name="right" size={12}/></summary><AgentMarkdown text={message.body}/></details>
          : <CollapsibleMessage>{quoted.quote && <ArtifactQuoteLine quote={quoted.quote}/>}<AgentMarkdown text={quoted.text}/></CollapsibleMessage>
        const neighborMessage = (offset: number): ThreadMessageView | null => {
          const neighbor = flowEntries[entryIndex + offset]
          return neighbor?.kind === 'message' ? neighbor.message : null
        }
        const sameMessageGroup = (other: ThreadMessageView | null): boolean => Boolean(other
          && other.authorId === message.authorId
          && other.authorType === message.authorType
          && Math.abs(Date.parse(other.createdAt) - Date.parse(message.createdAt)) < 5 * 60 * 1000)
        const groupedWithPrevious = sameMessageGroup(neighborMessage(-1))
        const groupedWithNext = sameMessageGroup(neighborMessage(1))
        const groupClass = groupedWithPrevious ? groupedWithNext ? ' is-group-middle' : ' is-group-end' : groupedWithNext ? ' is-group-start' : ''
        const senderName = user ? uiAttribute(CURRENT_USER_LABEL) : author?.displayName || message.authorDisplayName || uiAttribute('助手')
        const timeText = new Date(message.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
        return <article className={`ln-message ${user ? 'is-user' : 'is-assistant'} ${handoff ? 'is-record' : ''}${groupClass}`} key={message.id} data-message-id={message.id} aria-label={`${senderName}，${timeText}`}>
          <span className={`ln-message-avatar${groupedWithNext ? ' is-placeholder' : ''}`} aria-hidden="true">{user
            ? <span className="ln-message-user-avatar">{uiAttribute(CURRENT_USER_LABEL)}</span>
            : <Avatar agent={author} name={senderName} size={28}/>}</span>
          <div className="ln-message-body">
            {!groupedWithPrevious && <div className="ln-message-header ln-message-author"><span>{senderName}</span><time dateTime={message.createdAt}>{timeText}</time></div>}
            {/* 思考与回复共用一个气泡背景；只有助手自己的封口块才能进入这个容器。 */}
            {handoff && messageThinking.length === 0 ? messageContent
              : <div className={`ln-message-content${messageThinking.length ? ' ln-message-with-thinking' : ''}`}>
                {messageThinking.map(run => <ThinkingBubbles key={run.id} entries={thinkingByRun.get(run.id)}/>)}
                {messageContent}
              </div>}
            {message.attachments.length > 0 && snapshot && <MessageAttachments attachments={message.attachments} threadId={snapshot.thread.id} messageId={message.id} loadPreview={onPreviewAttachment} onOpen={attachmentId => onAttachment(message.id, attachmentId)}/>}
            <div className="ln-message-actions">{!user && author?.agentId === composerAgentId && fullMode === 'full' && <span className="ln-message-permission-badge">全权限</span>}<button type="button" aria-label="复制消息" title="复制消息" onClick={() => { void navigator.clipboard.writeText(quoted.text).then(() => { setCopied(message.id); window.setTimeout(() => setCopied(null), 1500) }) }}><Icon name={copied === message.id ? 'check' : 'copy'} size={13}/></button>{groupedWithPrevious && <time dateTime={message.createdAt}>{timeText}</time>}</div>
          </div>
        </article>
      })}
      {artifacts.length > 0 && <div className="ln-delivered-files">{artifacts.map(selection => <button type="button" className="ln-artifact-card" key={selection.artifact.artifactId} onClick={() => onArtifact(selection)}><span className="ln-document-icon"><Icon name="file" size={22}/></span><span><strong>{selection.artifact.relativePath.split(/[\\/]/).pop()}</strong><small>{resultStatusLabel(selection.candidate)}</small></span><Icon name="right" size={15}/></button>)}</div>}
      {pendingQuestions.map(question => onAnswerQuestion && <PiQuestionCard key={questionKey(question)} question={question} name={displayAgents.find(agent => agent.agentId === question.agentId)?.displayName || uiAttribute('助手')} onAnswer={onAnswerQuestion}/>)}
      {running.map(run => <Fragment key={run.id}>
        {thinkingShell(run)}
        {waitingRuns.has(run.id)
          ? <p role="status">{displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')} · 等你回答</p>
          : <RunningActivity label={`${displayAgents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')}正在处理`}
            stopping={stoppingRunIds.includes(run.id) || run.cancelRequestedAt !== null}
            onStop={onStopRun ? () => onStopRun(run) : undefined}/>}
      </Fragment>)}
      {wakeLines.map(line => <p key={`wake:${line.recipientAgentId}`} className="ln-wake-restore" role={line.working ? 'status' : 'alert'} data-state={line.state}>{line.label}</p>)}
      {endedRun?.status === 'failed' && <RunFailure run={endedRun} runs={snapshot?.agentRuns ?? []} agent={displayAgents.find(agent => agent.agentId === endedRun.agentId) ?? null} sending={sending} onRetry={onRetryRun} onConfigure={onConfigureRuntime} onOpenRuntimeSetup={onOpenRuntimeSetup} platform={hostPlatform}/>}
      {systemMessages.length > 0 && <details className="ln-system-records"><summary>会话记录 <span>{systemMessages.length}</span></summary>{systemMessages.map(message => <AgentMarkdown key={message.id} text={message.body}/>)}</details>}
    </div> : <ThreadResults entries={resultEntries} onArtifact={onArtifact}/>}
    <div className="ln-composer-area">
      {segment === 'chat' && showLatest && (showUnreadPill
        ? <UnreadPill count={bottomNewCount} onJump={jump} onDismiss={() => setDismissedLatestKey(lastId ?? null)}/>
        : bottomNewCount === 0 && <button type="button" className="ln-jump-latest" title="回到最新消息" aria-label="回到最新消息" onClick={jump}><Icon name="down" size={18}/></button>)}
      {error && <div className="ln-send-error" role="alert" data-slot="send-error"><strong>请求失败，请稍后重试。</strong>{error.trim() && error.trim() !== '请求失败，请稍后重试。' && <small>{error}</small>}{errorDiagnostic && <details><summary>{t('诊断详情')}</summary><pre>{errorDiagnostic}</pre></details>}<p>你的输入已保留。</p><button type="button" disabled={sending || (!draft.trim() && !files.length)} onClick={() => onSend(isGroup ? mentionRecipient(draft, rawActiveMembers) : undefined)}>{sending ? '正在重试…' : '重试此回复'}</button></div>}
      {snapshot?.approvals.filter(approval => approval.status === 'pending').map(approval => <ApprovalRequestCard
        key={approval.id}
        approval={approval}
        agentName={displayAgents.find(agent => agent.agentId === approval.agentId)?.displayName || uiAttribute('当前助手')}
        busy={approvalBusy}
        onResolve={onResolveApproval}
      />)}
      {resolvedApproval && <p className="ln-approval-result" data-slot="approval-result" data-state={resolvedApproval.status} aria-label={`${approvalStatusLabel(resolvedApproval.status, resolvedApproval.resolutionCode)}的授权`}><Icon name={resolvedApproval.status === 'approved' ? 'check' : 'blocked'} size={14}/><span>{resolvedApproval.actionSummary}</span><em>{approvalStatusLabel(resolvedApproval.status, resolvedApproval.resolutionCode)}</em></p>}
      {segment === 'chat' && <form className="ln-composer" onPaste={event => { if (pasteAttachments(event.clipboardData, files, onFiles)) { event.preventDefault(); event.stopPropagation() } }} onSubmit={event => { event.preventDefault(); if (!sending && !composing.current && (draft.trim() || files.length)) onSend(isGroup ? mentionRecipient(draft, rawActiveMembers) : undefined) }}>
        {quote && onRemoveQuote && <ArtifactQuoteChip quote={quote} onRemove={onRemoveQuote}/>}
        <PendingAttachments files={files} onRemove={onFiles}/>
        {mentionOpen && <MentionPopup id="ln-mention-options" options={mentionChoices} activeIndex={mentionActiveIndex} onPick={pickMention} onHover={setMentionIndex}/>}
        <textarea ref={input} value={draft}
          onChange={event => { onDraft(event.target.value); syncMention(event.target) }}
          aria-label={t('给{0}发消息', speakerName)} placeholder={t('给 {0} 发消息', speakerName)} rows={1}
          aria-expanded={mentionOpen ? true : undefined} aria-controls={mentionOpen ? 'ln-mention-options' : undefined}
          aria-activedescendant={mentionOpen ? `ln-mention-options-option-${mentionActiveIndex}` : undefined}
          onCompositionStart={() => { composing.current = true; mentionToken.current = null; setMention(null); setMentionIndex(0) }}
          onCompositionEnd={event => { composing.current = false; syncMention(event.currentTarget) }}
          onClick={event => syncMention(event.currentTarget)}
          onKeyUp={event => { if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') syncMention(event.currentTarget) }}
          onBlur={() => { mentionToken.current = null; setMention(null); setMentionIndex(0) }}
          onKeyDown={event => {
            // 输入法组合中的按键（含 keyCode 229）一个都不拦：回车/方向键/Tab 交给 IME。
            const composingNow = composing.current || event.nativeEvent.isComposing || event.keyCode === 229
            if (composingNow) return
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
        {isGroup && activeMembers.length > 0 && <p className="ln-composer-hint">写 <strong>@名字</strong> 指定谁回复，不 @ 时由服务端挑选。可 @ {activeMembers.map(agent => agent.displayName).join('、')}</p>}
        <footer className="ln-composer-footer"><div className="ln-composer-left">{computerAgents?.setMode && composerAgent && <button type="button" className={fullMode === 'full' ? 'ln-action is-primary ln-full-mode-toggle' : 'ln-action ln-full-mode-toggle'} aria-pressed={fullMode === 'full'} disabled={!fullModeReady || fullModeBusy} title={`${composerAgent.displayName} 的全权限运行只影响这个助手`} onClick={() => chooseFullMode(fullMode === 'full' ? 'ask' : 'full')}>{fullMode === 'full' ? '全权限运行中' : '全权限运行'}</button>}{isGroup && activeMembers.length > 0 && <IconButton icon="at" label="提及助手" onClick={insertMention}/>}<input ref={fileInput} type="file" multiple accept={USER_ATTACHMENT_ACCEPT} hidden onChange={event => { addPickedAttachments(event.target.files, files, onFiles); event.target.value = '' }}/><IconButton icon="plus" label="添加图片或附件（也可直接粘贴图片）" onClick={() => fileInput.current?.click()}/></div><button className="ln-send-button" type="submit" aria-label={sending ? '正在发送' : '发送消息'} disabled={sending || (!draft.trim() && !files.length)}>{sending ? <span className="ln-spinner"/> : <Icon name="up" size={17}/>}</button></footer>
      </form>}
    </div>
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
export function RunFailure({ run, runs = [run], agent, sending, onRetry, onConfigure, onOpenRuntimeSetup, platform = null }: {
  run: AgentRunView; runs?: readonly AgentRunView[]; agent: AgentProfile | null; sending: boolean
  onRetry?(): void; onConfigure?(): void; onOpenRuntimeSetup?(): void; platform?: HostPlatformKey | null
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
      {retryUx !== 'hidden' && <button type="button" className="ln-action" disabled={sending || !onRetry || retryUx === 'automatic'} title={retryUx === 'automatic' ? '自动重试最多 3 次，全部失败后才需要手动重试。' : '重试前先检查已有成果，不重复外部操作。'} onClick={onRetry}>{sending ? '正在重试…' : retryUx === 'automatic' ? '自动重试中' : '重试'}</button>}
      <button type="button" className="ln-action is-primary" disabled={!onConfigure} onClick={onConfigure}>{uiAttribute('去配置 AI 引擎')}</button>
    </div>
  </section>
}
