import { enqueueOutbox, readOutbox, updateOutbox, type PendingRecord } from './pending-outbox-store'
import { observeUnconfirmedThreadSend } from '../camp-client'
import type {
  AgentProfile,
  AgentRunView,
  ComposerAtom,
  ComposerDocument,
  ComposerSegment,
  DomainEventView,
  LocalAttachmentSourceView,
  LoomArtifactsListResult,
  LoomCandidate,
  LoomPlan,
  LoomReview,
  LoomStageReview,
  LoomTask,
  LoomVerification,
  MessageQuoteSnapshot,
  MissionRecord,
  NavigationSnapshot,
  NavigationThreadItem,
  SendThreadMessageResult,
  StoredCommandResult,
  ThreadComposerDraftView,
  ThreadOpenProjection,
  ThreadSnapshot
} from '@contracts'
import { THREAD_SNAPSHOT_SCHEMA_VERSION } from '@contracts'
import { newCommandId } from '../../../shared/command-id'
import { readErrorMessage } from '../error-message'
import { extractOfficeDocumentText } from './office-text'
import { uiAttribute } from '../interface-language'
import {
  clearLocalThreadComposerDraft,
  emptyLocalThreadComposerDraft,
  loadLocalThreadComposerDraft,
  saveLocalThreadComposerDraft,
  MAX_LOCAL_COMPOSER_ATTACHMENTS
} from '../camp-composer-local-store'
import type { ThreadClient } from '../camp-client'
import { classifyControlSnapshot, LOOM_CONTROL_GET } from './control-service'
import { composerDocumentsEqualDirect } from '../composer-document'
import { ALL_MEMBERS_ALIASES } from './group-mentions'
import type {
  ConversationItem,
  WorkBundle,
  WorkControlFacts,
  WorkControlUnknown,
  WorkControlUnknownReason,
  WorkStageReviewFacts
} from './types'

/** Bounded fan-out for the right pane's all-work projection. */
export const LOOM_BUNDLE_CONCURRENCY = 4
/** One navigation read covers every conversation the unified sidebar can show. */
export const LOOM_NAVIGATION_SCHEMA_VERSION = 3

type Reader = Pick<ThreadClient, 'request'>

/** A rejected Core command. Carries the deterministic result so callers can re-render authors. */
export class LoomCommandRejected extends Error {
  constructor(readonly result: StoredCommandResult) {
    super(loomCommandMessage(result))
    this.name = 'LoomCommandRejected'
  }
}

/** An unsent local draft already owns this Thread's composer. Never overwrite it unseen. */
export class LoomDraftConflict extends Error {
  constructor(readonly draftText: string) {
    super(uiAttribute('这个会话里有一份尚未发送的草稿，已原样保留。请先在输入框中确认它的内容后再发送。'))
    this.name = 'LoomDraftConflict'
  }
}

export function loomCommandMessage(result: StoredCommandResult): string {
  const code = typeof result.code === 'string' && result.code !== '' ? result.code : 'command.rejected'
  return uiAttribute('操作未完成（{0}），请重试。', code)
}

function stringField(payload: Record<string, unknown> | undefined, key: string): string | null {
  if (!payload) return null
  const value = payload[key]
  return typeof value === 'string' && value !== '' ? value : null
}

function requireArray<T>(value: T[] | null | undefined, message: string): T[] {
  if (!Array.isArray(value)) throw new Error(message)
  return value
}

// ---------------------------------------------------------------- roster

export async function readAgents(client: Reader): Promise<AgentProfile[]> {
  return requireArray(await client.request<AgentProfile[]>('members.list'),
    uiAttribute('队员名单读取结果不可用，请重试。'))
}

// ----------------------------------------------------------- conversation list

/** Complete snapshot: the native sidebar has no project sections to window. */
export async function readNavigation(client: Reader): Promise<NavigationSnapshot> {
  const snapshot = await client.request<NavigationSnapshot | null>('navigation.snapshot', {})
  if (!snapshot || (snapshot as { schemaVersion: number }).schemaVersion !== LOOM_NAVIGATION_SCHEMA_VERSION
    || !Array.isArray(snapshot.projects) || !Array.isArray(snapshot.quickChat?.recentThreads)) {
    throw new Error(uiAttribute('会话列表数据版本不兼容，请重试。'))
  }
  return snapshot
}

export async function readMissions(client: Reader): Promise<MissionRecord[]> {
  return requireArray(await client.request<MissionRecord[]>('missions.list'),
    uiAttribute('使命列表读取结果不可用，请重试。'))
}

/** Every thread exactly once, newest activity first. */
export function navigationThreads(navigation: NavigationSnapshot): NavigationThreadItem[] {
  const seen = new Set<string>()
  const rows: NavigationThreadItem[] = []
  for (const thread of [
    ...navigation.quickChat.recentThreads,
    ...navigation.projects.flatMap(group => group.recentThreads)
  ]) {
    if (seen.has(thread.id)) continue
    seen.add(thread.id)
    rows.push(thread)
  }
  return rows.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
}

function projectLabel(thread: NavigationThreadItem): string {
  const parts = thread.projectPath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

/**
 * One row per existing Thread; then one row per member that owns no Thread at all.
 * A member row has no Thread, so selecting it stays read-only until an explicit send.
 *
 * 入口行永远按**全量** agents 生成（不因名册投影少行）。
 */
export function conversationItems(
  agents: AgentProfile[],
  navigation: NavigationSnapshot,
  missions: MissionRecord[]
): ConversationItem[] {
  const missionByThreadId = new Map(missions.map(mission => [mission.threadId, mission]))
  const rows = navigationThreads(navigation)
  const items: ConversationItem[] = rows.map(thread => {
    const mission = missionByThreadId.get(thread.id) ?? null
    // 副标题只留 Core 的原值并标出来源：本地化是渲染期的事（Sidebar），
    // 数据层落一份翻译就等于把当时的界面语言缓存进了会话列表。
    return {
      id: thread.id,
      title: thread.title,
      subtitle: mission?.title ?? thread.defaultLead?.displayName ?? projectLabel(thread),
      subtitleOrigin: mission ? 'mission' : thread.defaultLead ? 'lead-name' : 'none',
      agentId: thread.defaultLead?.agentId ?? mission?.defaultLeadAgentId ?? null,
      threadId: thread.id,
      missionId: mission?.missionId ?? null,
      unread: thread.marker === 'unread_completed',
      updatedAt: thread.lastActivityAt
    }
  })
  // Mission threads may be deliberately absent from ordinary navigation groups.
  // They are still actual conversations and must appear in the unified list.
  const listed = new Set(items.map(item => item.threadId))
  const missing: ConversationItem[] = []
  for (const mission of missions) {
    if (listed.has(mission.threadId)) continue
    missing.push({ id: mission.threadId, title: mission.title,
      subtitle: mission.description || '工作对话', subtitleOrigin: 'mission', agentId: mission.defaultLeadAgentId,
      threadId: mission.threadId, missionId: mission.missionId,
      unread: mission.hasUnread, updatedAt: mission.updatedAt })
    listed.add(mission.threadId)
  }
  const dedicated = new Set(rows.filter(thread => !missionByThreadId.has(thread.id)).flatMap(thread => thread.defaultLead ? [thread.defaultLead.agentId] : []))
  const orphans: ConversationItem[] = agents
    .filter(agent => agent.presence !== 'removed' && agent.removedAt === null && !dedicated.has(agent.agentId))
    .sort((left, right) => left.memberOrder - right.memberOrder || left.agentId.localeCompare(right.agentId))
    .map(agent => ({
      id: `agent:${agent.agentId}`,
      title: agent.displayName,
      subtitle: agent.teamRole,
      subtitleOrigin: 'lead-role',
      agentId: agent.agentId,
      threadId: null,
      missionId: null,
      unread: false,
      updatedAt: null
    }))
  return missing.reverse().concat(items, orphans)
}

/**
 * Read-only bootstrap: prefer Missions that are executing, then any Mission, then any Thread.
 *
 * 入口行直接来自 Core 的 `members.list`；前端不按预置标记做二次筛选。
 */
export function bootstrapSelection(
  items: ConversationItem[],
  missions: MissionRecord[]
): ConversationItem | null {
  const byId = new Map(missions.map(mission => [mission.missionId, mission]))
  const missionItems = items.filter(item => item.missionId !== null)
  const running = missionItems.find(item => (byId.get(item.missionId as string)?.runningAgentIds.length ?? 0) > 0)
  return running
    ?? missionItems[0]
    ?? items.find(item => item.threadId !== null)
    ?? items[0]
    ?? null
}

// ------------------------------------------------------------- thread reads

export async function readThreadSnapshot(client: Reader, threadId: string): Promise<ThreadSnapshot> {
  const [projection, timeline] = await Promise.all([
    client.request<ThreadOpenProjection>('threads.open', { threadId, traceId: newCommandId() }),
    client.request<DomainEventView[]>('camps.memberTimeline', { threadId })
  ])
  if (!projection || projection.schemaVersion !== 9 || projection.thread.id !== threadId) {
    throw new Error('会话打开数据版本不兼容，请重试。')
  }
  // The Web-approved open projection is the conversation's authoritative surface; the narrow
  // member-timeline read only carries the membership system events rendered inside that surface.
  return {
    schemaVersion: THREAD_SNAPSHOT_SCHEMA_VERSION,
    throughGlobalSequence: projection.throughGlobalSequence,
    thread: projection.thread, members: projection.members,
    membershipReconciliations: projection.membershipReconciliations,
    tasksEnabled: projection.tasksEnabled, tasks: projection.tasks,
    memberCreations: projection.memberCreations,
    messages: projection.messages, messageDeliveries: projection.messageDeliveries,
    turns: projection.turns, agentRuns: projection.agentRuns,
    executionEvidence: projection.executionEvidence,
    agentRunFileChanges: projection.agentRunFileChanges,
    agentRunImages: projection.agentRunImages,
    approvals: projection.approvals,
    contextManifests: [], actions: [], timeline
  }
}

/**
 * 最薄的真实证据读取：直接读 Host 已放行的 `threads.snapshot`（main/index.ts:349），
 * 不再把 `threads.open` 的轻量投影当成证据源（`ThreadOpenProjection` 本身没有
 * `contextManifests`，见 packages/contracts/src/index.ts:2672）。
 */
export async function readThreadDeliverySnapshot(client: Reader, threadId: string): Promise<ThreadSnapshot> {
  const snapshot = await client.request<ThreadSnapshot | null>('threads.snapshot', { threadId })
  if (!snapshot || snapshot.schemaVersion !== THREAD_SNAPSHOT_SCHEMA_VERSION || snapshot.thread.id !== threadId) {
    throw new Error('会话证据快照版本不兼容，请重试打开会话。')
  }
  return snapshot
}

// ------------------------------------------------------------------ work

// -------------------------------------------------- control / stage review

/** 一次 `unknown` 控制事实：只是「还没读到」，不带任何「没有批准／在等你」的含义。 */
export function unknownWorkControl(
  reason: WorkControlUnknownReason,
  message: string
): WorkControlUnknown {
  return { status: 'unknown', reason, message }
}

/**
 * 回执 → 事实：只有属于本 Mission 且阶段审查回执完整的快照才算 `observed`。
 * 判定复用 `control-service` 的 `classifyControlSnapshot`（错 Mission 与缺字段都在那里），
 * 这里只把结果翻译成右栏用的三态事实，不另立第二套规则。
 *
 * 畸形回执只让控制事实变成 `unknown/invalid`：六源数据照常保留，绝不因一份坏投影
 * 丢掉整份 bundle，也绝不让分类器异常穿透到调用方。
 */
export function classifyWorkControl(raw: unknown, missionId: string): WorkControlFacts {
  const invalid = (message: string): WorkControlFacts => unknownWorkControl('invalid', message)
  // 缺 `policy` 字段的快照会让完整性检查读到 undefined：先按缺失字段收成 invalid。
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && !('policy' in raw)) {
    return invalid(uiAttribute('控制快照缺少必需字段：policy，阶段审查事实尚未确认。'))
  }
  try {
    const read = classifyControlSnapshot(raw, missionId)
    if (read.status === 'observed') return { status: 'observed', snapshot: read.snapshot }
    return invalid(read.message)
  } catch {
    return invalid(uiAttribute('控制回执无法识别，阶段审查事实尚未确认。'))
  }
}

/**
 * 读一个 Mission 的真实控制／阶段审查投影。
 * 失败不抛：右栏要保留「未知」，而不是把缺读取当成没有策略或等你拍板。
 */
async function readWorkControl(client: Reader, mission: MissionRecord): Promise<WorkControlFacts> {
  const missionId = mission.missionId.trim()
  if (missionId === '') {
    return unknownWorkControl('invalid',
      uiAttribute('「{0}」缺少工作标识，阶段审查事实尚未确认。', mission.title))
  }
  let raw: unknown
  try {
    raw = await client.request<unknown>(LOOM_CONTROL_GET, { missionId })
  } catch (error) {
    return unknownWorkControl('read_failed', readErrorMessage(error,
      uiAttribute('「{0}」的阶段审查事实读取失败，请重试。', mission.title)))
  }
  return classifyWorkControl(raw, missionId)
}

/** 有界并发：批量读取补齐控制事实时，逐 Mission 的请求数不超过 `LOOM_BUNDLE_CONCURRENCY`。 */
async function mapBounded<T, R>(
  items: readonly T[], limit: number, run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (let index = cursor++; index < items.length; index = cursor++) results[index] = await run(items[index])
  })
  await Promise.all(workers)
  return results
}

/** Bundle 上的控制事实；缺省字段同样是「尚未读取」，不是「没有批准」。 */
export function workControl(bundle: WorkBundle): WorkControlFacts {
  return bundle.control
    ?? unknownWorkControl('not_read',
      uiAttribute('「{0}」的阶段审查事实尚未读取。', bundle.mission.title))
}

/** 阶段审查回执：控制事实未知时一律未知，绝不退化成空列表。 */
export function stageReviewFacts(bundle: WorkBundle): WorkStageReviewFacts {
  const control = workControl(bundle)
  if (control.status === 'unknown') return control
  const stageReviews = control.snapshot.stageReviews
  if (!Array.isArray(stageReviews)) {
    return unknownWorkControl('invalid',
      uiAttribute('「{0}」缺少阶段审查回执，审查结论尚未确认。', bundle.mission.title))
  }
  return { status: 'observed', stageReviews }
}

/**
 * 同一候选的最新阶段审查：按 `reviewedAt` 取最新，平手按回执顺序后写的为准
 * （与 `acceptance-state` 的 createdAt + 下标规则一致）。没有回执才是 null。
 */
export function latestStageReview(
  stageReviews: readonly LoomStageReview[],
  candidateId: string
): LoomStageReview | null {
  const time = (review: LoomStageReview): number => {
    const value = Date.parse(review.reviewedAt)
    return Number.isNaN(value) ? -Infinity : value
  }
  return stageReviews
    .filter(review => review.candidateId === candidateId)
    .reduce<LoomStageReview | null>((latest, review) =>
      latest === null || time(review) >= time(latest) ? review : latest, null)
}

/** Every projection this bundle needs is required; a failed read is an error, never an empty list.
 * The control projection is the exception: a failed control read keeps the bundle and records an
 * explicit unknown, because a missing read is not a "no policy" / "waiting for you" answer. */
export async function readWorkBundle(client: Reader, mission: MissionRecord): Promise<WorkBundle> {
  const { missionId } = mission
  const [plan, tasks, candidates, reviews, verifications, artifacts, control] = await Promise.all([
    client.request<LoomPlan | null>('loom.plan.get', { missionId }),
    client.request<LoomTask[]>('loom.tasks.list', { missionId }),
    client.request<LoomCandidate[]>('loom.candidates.list', { missionId }),
    client.request<LoomReview[]>('loom.reviews.list', { missionId }),
    client.request<LoomVerification[]>('loom.verifications.list', { missionId }),
    client.request<LoomArtifactsListResult | null>('loom.artifacts.list', { missionId }),
    readWorkControl(client, mission)
  ])
  const unavailable = uiAttribute('「{0}」的工作数据读取失败，请重试。', mission.title)
  return {
    mission,
    plan: plan ?? null,
    tasks: requireArray(tasks, unavailable),
    candidates: requireArray(candidates, unavailable),
    reviews: requireArray(reviews, unavailable),
    verifications: requireArray(verifications, unavailable),
    artifacts: requireArray(artifacts?.artifacts, unavailable),
    control
  }
}

/** All actual Missions, at most `LOOM_BUNDLE_CONCURRENCY` reads in flight. */
export async function readWorkBundles(
  client: Reader,
  missions: readonly MissionRecord[],
  concurrency = LOOM_BUNDLE_CONCURRENCY
): Promise<{ bundles: WorkBundle[]; errors: string[] }> {
  const queue = [...missions]
  const bundles: WorkBundle[] = []
  const errors: string[] = []
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
    for (let mission = queue.shift(); mission; mission = queue.shift()) {
      try {
        bundles.push(await readWorkBundle(client, mission))
      } catch (error) {
        errors.push(readErrorMessage(error, uiAttribute('「{0}」的工作数据读取失败，请重试。', mission.title)))
      }
    }
  })
  await Promise.all(workers)
  bundles.sort((left, right) => right.mission.updatedAt.localeCompare(left.mission.updatedAt))
  return { bundles, errors }
}

/** One bounded read-only Core operation per 8 Missions. Older Hosts and
 * partially unavailable Missions use the existing six-source reconciliation,
 * so an unknown contract or broken projection never pretends to be empty.
 * The batch row carries the control projection when the Host includes it; when it does
 * not, the same `loom.control.get` read the ordinary path uses fills it in with bounded
 * concurrency, so both paths answer with the same facts instead of one guessing. */
export async function readWorkBundlesFast(
  client: Reader, missions: readonly MissionRecord[]
): Promise<{ bundles: WorkBundle[]; errors: string[] }> {
  const bundles: WorkBundle[] = [], errors: string[] = []
  for (let index=0; index<missions.length; index+=8) {
    const group=missions.slice(index,index+8)
    try {
      const value=await client.request<{bundles: Array<{
        missionId:string; plan:LoomPlan|null; tasks:LoomTask[]; candidates:LoomCandidate[];
        reviews:LoomReview[]; verifications:LoomVerification[]; artifacts:LoomArtifactsListResult|null;
        /** 旧 Host 不返回；返回了就按与普通读取同一套判定收敛。 */
        control?: unknown
      }>}>('loom.bundles.getMany',{missionIds:group.map(row=>row.missionId)})
      if (!value || !Array.isArray(value.bundles) || value.bundles.length!==group.length) throw Error('LOOM batch projection shape mismatch')
      const verified: WorkBundle[]=[]
      for(let i=0;i<group.length;i++){
        const row=value.bundles[i], mission=group[i]
        if(!row || row.missionId!==mission.missionId) throw Error('LOOM batch Mission identity mismatch')
        const error=uiAttribute('「{0}」的工作数据读取失败，请重试。',mission.title)
        verified.push({mission,plan:row.plan??null,tasks:requireArray(row.tasks,error),
          candidates:requireArray(row.candidates,error),reviews:requireArray(row.reviews,error),
          verifications:requireArray(row.verifications,error),artifacts:requireArray(row.artifacts?.artifacts,error),
          ...(row.control===undefined?{}:{control:classifyWorkControl(row.control,mission.missionId)})})
      }
      // 旧 Host 的批次行不带控制投影：用与普通读取同一个读取器补齐，且不放开并发。
      const withoutControl=verified.filter(bundle=>bundle.control===undefined)
      if(withoutControl.length>0){
        const facts=await mapBounded(withoutControl,LOOM_BUNDLE_CONCURRENCY,bundle=>readWorkControl(client,bundle.mission))
        withoutControl.forEach((bundle,index)=>{bundle.control=facts[index]})
      }
      bundles.push(...verified)
    }catch{
      // Compatible recovery: preserve the exact six-read truth and surface its
      // own errors. Never label a failed aggregate a successful blank board.
      const recover=await readWorkBundles(client,group)
      bundles.push(...recover.bundles);errors.push(...recover.errors)
    }
  }
  bundles.sort((a,b)=>b.mission.updatedAt.localeCompare(a.mission.updatedAt))
  return {bundles,errors}
}

// --------------------------------------------------------------- composing

/** 正文里 `@名字` 的原位置：把提及原位换成 atom，既不在前面重复一份，也不把 `@原文` 再留一遍。 */
export interface SendMention {
  agentId: string
  displayName: string
}

export type SteerTarget = { agentRunId: string; executionEpoch: number }

/** 这条消息指给谁：群里被 `@` 到的成员，和/或 `@所有人` 的整群广播。 */
export interface SendRecipients {
  /** 被 @ 到的成员。重复的 id 只留第一次出现，未去重的原文进来也不会写出重复 atom。 */
  memberAgentIds?: readonly string[]
  /** `@所有人`：整群广播。可以和成员提及同时存在。 */
  allMembers?: boolean
  /** 每个被 @ 成员的正文写法；有它才能原位换 atom。缺省时按旧行为把 atom 放在正文前面。 */
  mentions?: readonly SendMention[]
}

/** Core's active-input gate accepts a batch Run in queued/running/waiting while it is
 * not cancelled; a queued Run still carries execution_epoch 0 and Core records the
 * claimed target epoch as 0 + 1. Eligibility itself still comes only from Core's
 * canSteer, never inferred from status alone. */
export function isSteerableRun(run: AgentRunView): boolean {
  return run.canSteer === true
    && (run.status === 'queued' || run.status === 'running' || run.status === 'waiting')
    && !run.cancelRequestedAt
    && Boolean(run.id)
    && Number.isSafeInteger(run.executionEpoch)
    && (run.status === 'queued' ? run.executionEpoch >= 0 : run.executionEpoch > 0)
}

/** The same addressed targets ConversationView uses: @all active members, the
 * mentioned members, or the thread's lead (single chats and unaddressed group
 * messages). Only a unique Core-approved Run per addressed agent is a steer target. */
export function steerTargetsFor(
  snapshot: Pick<ThreadSnapshot, 'thread' | 'members' | 'agentRuns'> | null | undefined,
  recipients: SendRecipients | undefined,
  fallbackAgentId: string | null | undefined,
  activeMemberIds?: readonly string[]
): SteerTarget[] {
  if (!snapshot) return []
  const members = activeMemberIds ?? snapshot.members
    .filter(member => member.membershipStatus === 'active').map(member => member.agentId)
  const ids = recipients?.allMembers ? members
    : recipients?.memberAgentIds?.length ? recipients.memberAgentIds
    : [snapshot.thread.defaultLeadAgentId ?? fallbackAgentId]
  const result: SteerTarget[] = []
  for (const agentId of new Set(ids)) {
    if (!agentId) continue
    const matches = snapshot.agentRuns.filter(run => run.agentId === agentId && isSteerableRun(run))
    if (matches.length === 1) result.push({ agentRunId: matches[0]!.id, executionEpoch: matches[0]!.executionEpoch })
  }
  return result
}

/** 收件人的三种写法：旧的单个 agentId、一组 agentId、或完整描述。 */
export type SendRecipientInput = string | readonly string[] | SendRecipients

/**
 * 收件人去重照 Mikka `lib/coordinator/group-routing.ts:52-59` 的 `responders[]`：
 * 按提及出现的先后顺序保留第一次，重复的 @ 不再生成第二个 atom（Core 的
 * `member_mention_ids` 也按首次出现去重）。空 id 不是通配提及，直接丢掉。
 */
function uniqueAgentIds(agentIds: readonly string[]): string[] {
  const unique: string[] = []
  for (const agentId of agentIds) {
    const id = agentId.trim()
    if (id !== '' && !unique.includes(id)) unique.push(id)
  }
  return unique
}

/** 同一个成员 `@` 多遍只算一次；空名字定位不到正文，直接丢掉。 */
function uniqueMentions(mentions: readonly SendMention[]): SendMention[] {
  const unique: SendMention[] = []
  for (const mention of mentions) {
    const agentId = mention.agentId.trim()
    const displayName = mention.displayName.trim()
    if (agentId === '' || displayName === '') continue
    if (unique.some(item => item.agentId === agentId)) continue
    unique.push({ agentId, displayName })
  }
  return unique
}

/** `Array.isArray` 的类型谓词：`readonly` 数组只在 true 分支被收窄，false 分支才能安全当 `SendRecipients` 用。 */
function isRecipientIds(value: SendRecipientInput | undefined): value is readonly string[] {
  return Array.isArray(value)
}

/** 旧调用只传一个 `recipientAgentId`，新调用传数组或完整描述，这里收成一种形态。 */
function addressedRecipients(recipient?: SendRecipientInput): Required<SendRecipients> {
  if (typeof recipient === 'string') return { memberAgentIds: uniqueAgentIds([recipient]), allMembers: false, mentions: [] }
  if (isRecipientIds(recipient)) return { memberAgentIds: uniqueAgentIds(recipient), allMembers: false, mentions: [] }
  return {
    memberAgentIds: uniqueAgentIds(recipient?.memberAgentIds ?? []),
    allMembers: recipient?.allMembers === true,
    mentions: uniqueMentions(recipient?.mentions ?? [])
  }
}

/** 正文里 `@名字` 第一次出现、且不与已占区间重叠的位置。 */
function locatedMention(
  text: string, needle: string, used: readonly { start: number; end: number }[]
): { start: number; end: number } | null {
  const target = needle.toLowerCase()
  const lower = text.toLowerCase()
  let from = 0
  for (;;) {
    const at = lower.indexOf(target, from)
    if (at === -1) return null
    const end = at + target.length
    if (!used.some(span => at < span.end && end > span.start)) return { start: at, end }
    from = at + 1
  }
}

/** 成员提及与 `@所有人` 都在正文原位置换成 atom；没有名字可定位的旧调用仍前置 atom（正文里本来也没那份 `@名字`）。 */
function composerDocument(text: string, recipient?: SendRecipientInput): ComposerDocument {
  const addressed = addressedRecipients(recipient)
  const placed: Array<{ start: number; end: number; atom: ComposerAtom }> = []
  const seen = new Set<string>()
  for (const mention of [...addressed.mentions].sort((a, b) => b.displayName.length - a.displayName.length)) {
    if (seen.has(mention.agentId)) continue
    const span = locatedMention(text, `@${mention.displayName}`, placed)
    if (!span) continue
    seen.add(mention.agentId)
    placed.push({ ...span, atom: { type: 'member', agentId: mention.agentId } })
  }
  if (addressed.allMembers) {
    // 别名也要原位识别：旧正文里 Core 写的是 `@所有队员`。
    for (const alias of ALL_MEMBERS_ALIASES) {
      const span = locatedMention(text, alias, placed)
      if (!span) continue
      placed.push({ ...span, atom: { type: 'all_members' } })
      break
    }
  }
  const segments: ComposerSegment[] = []
  for (const agentId of addressed.memberAgentIds) {
    if (!seen.has(agentId)) segments.push({ kind: 'atom', atom: { type: 'member', agentId } })
  }
  if (addressed.allMembers && !placed.some(item => item.atom.type === 'all_members')) {
    segments.push({ kind: 'atom', atom: { type: 'all_members' } })
  }
  let cursor = 0
  for (const item of [...placed].sort((left, right) => left.start - right.start)) {
    if (item.start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, item.start) })
    segments.push({ kind: 'atom', atom: item.atom })
    cursor = item.end
  }
  const rest = text.slice(cursor)
  if (rest !== '') segments.push({ kind: 'text', text: rest })
  return { version: 2, segments }
}

/**
 * The revisioned draft protocol: an existing local draft keeps its revision, quotes,
 * attachments and reply/continuation routing. The body passed to an explicit send is
 * the visible composer's confirmed content, so it replaces the preserved body instead
 * of trapping the user in a draft-conflict loop. A preserved draft is reused only when
 * it already addresses the same recipients: the same body with a different `@` set must
 * not resurrect the previous recipients.
 */
export function prepareSendDraft(
  threadId: string,
  text: string,
  recipient?: SendRecipientInput,
  options?: { fresh?: boolean }
): ThreadComposerDraftView {
  const content = composerDocument(text, recipient)
  // An independent new message has no claim on a preserved native draft's
  // attachments/quotes/reply routing; existing callers keep the default contract.
  if (options?.fresh) return { ...emptyLocalThreadComposerDraft(threadId), body: text, content, quotes: [] }
  const stored = loadLocalThreadComposerDraft(threadId)
  if (stored && stored.body === text && composerDocumentsEqualDirect(stored.content, content)) return stored
  const base = stored ?? emptyLocalThreadComposerDraft(threadId)
  return { ...base, body: text, content, quotes: base.quotes.map(copyQuoteSnapshot) }
}

// File identity is retained by the composer across a failed send. Name/size alone
// never prove equal bytes and must not silently collapse different attachments.
const preparedFiles = new WeakMap<File, Map<string, LocalAttachmentSourceView>>()
export async function stageDraftAttachments(
  client: ThreadClient, draft: ThreadComposerDraftView, files: readonly File[], persist = true
): Promise<ThreadComposerDraftView> {
  if (!files.length) return draft
  const composer = client.composerAttachments
  if (!composer || typeof composer.prepare !== 'function') throw new Error('当前连接不支持添加附件，请只发送文字。')
  let next = draft
  for (const file of files) {
    const previous = preparedFiles.get(file)?.get(draft.threadId)
    if (previous && next.attachments.some(item => item.id === previous.id)) continue
    if (next.attachments.length >= MAX_LOCAL_COMPOSER_ATTACHMENTS) throw new Error(`一次最多添加 ${MAX_LOCAL_COMPOSER_ATTACHMENTS} 个附件。`)
    const extractedText = previous ? undefined : await extractOfficeDocumentText(file)
    const prepared = previous ?? await composer.prepare(draft.threadId, next.revision, file)
    const attachment = extractedText ? { ...prepared, extractedText } : prepared
    const entries = preparedFiles.get(file) ?? new Map<string, LocalAttachmentSourceView>()
    entries.set(draft.threadId, attachment); preparedFiles.set(file, entries)
    next = { ...next, attachments: [...next.attachments, attachment] }
    if (persist) saveLocalThreadComposerDraft(next)
  }
  return next
}

type SendAttempt = { fingerprint: string; commandId: string; steerTargets?: readonly SteerTarget[] }
const sendAttempts = new WeakMap<ThreadClient, Map<string, SendAttempt>>()
/** Outbox identity is per commandId. Two different commands with the same body
 * must never collide; an old ledger row with the same commandId keeps its stored
 * fingerprint untouched (we skip enqueue instead of rewriting it). */
function outboxFingerprint(commandId: string, unsigned: unknown): string {
  return `${commandId}:${JSON.stringify(unsigned)}`
}

function outboxRecord(threadId: string, commandId: string): PendingRecord | undefined | null {
  try {
    return readOutbox(threadId).find(record => record.commandId === commandId)
  } catch {
    // Unknown is not absent. A read failure must not discard retry identity.
    return null
  }
}

function outboxHasCommand(threadId: string, commandId: string): boolean {
  return Boolean(outboxRecord(threadId, commandId))
}

function commandFailure<T extends Error>(error: T, commandId: string): T {
  return Object.isExtensible(error) ? Object.assign(error, { commandId }) : error
}

function unconfirmedSendAttempt(client: ThreadClient, threadId: string, distinct: boolean): SendAttempt | undefined {
  const entries = sendAttempts.get(client)
  const inMemory = entries?.get(threadId)
  if (inMemory) return inMemory
  const key = `loom-native-send:${threadId}`
  const recovered = client.editingRecovery?.get(key)
  const saved = recovered && typeof recovered === 'object' ? recovered as Partial<SendAttempt> : null
  if (!saved || typeof saved.fingerprint !== 'string' || typeof saved.commandId !== 'string') return undefined
  // A restored attempt with no outbox payload (e.g. an attachment) cannot own a
  // different new draft. An explicit retry still keeps its original ID and route.
  const record = outboxRecord(threadId, saved.commandId)
  if ((distinct && record === undefined) || record?.state === 'accepted' || record?.state === 'rejected') {
    settleSendAttempt(client, threadId, saved.commandId)
    return undefined
  }
  return { fingerprint: saved.fingerprint, commandId: saved.commandId, steerTargets: saved.steerTargets }
}

function sendAttempt(
  client: ThreadClient, threadId: string, fingerprint: string, prior: SendAttempt | undefined,
  steerTargets?: readonly SteerTarget[]
): SendAttempt {
  if (prior && prior.fingerprint !== fingerprint) throw new Error(uiAttribute('上一条消息的提交结果还未确认。请先用原内容重试，避免重复发送。'))
  // An unknown send keeps its first route, including across reload. Old saved attempts were always start.
  const entries = sendAttempts.get(client) ?? new Map<string, SendAttempt>()
  const attempt = prior ?? { fingerprint, commandId: newCommandId(), ...(steerTargets?.length ? { steerTargets: [...steerTargets] } : {}) }
  entries.set(threadId, attempt); sendAttempts.set(client, entries)
  try { client.editingRecovery?.set(`loom-native-send:${threadId}`, attempt) }
  catch { /* Keep the in-memory identity even if tab storage is unavailable. */ }
  return attempt
}
function settleSendAttempt(client: ThreadClient, threadId: string, commandId: string): void {
  const entries = sendAttempts.get(client)
  if (entries?.get(threadId)?.commandId === commandId) entries.delete(threadId)
  const key = `loom-native-send:${threadId}`
  try {
    const saved = client.editingRecovery?.get(key) as { commandId?: string } | null
    if (saved?.commandId === commandId) client.editingRecovery?.set(key, null)
  } catch { /* Local cleanup cannot turn a definitive Core receipt into failure. */ }
}

/** A quote is a frozen capture: copy every nested snapshot field so a later draft edit
 * cannot rewrite the request body that was already built for Core. */
function copyQuoteSnapshot(quote: MessageQuoteSnapshot): MessageQuoteSnapshot {
  return {
    ...quote,
    source: { ...quote.source },
    authorAtCapture: { ...quote.authorAtCapture },
    ...(quote.locator ? { locator: { ...quote.locator } } : {})
  }
}

/** Exact production request body for `thread.messages.send`. */
export function threadMessageSendParams(commandId: string, draft: ThreadComposerDraftView) {
  const sourceAttachments = draft.attachments.map(attachment => {
    if (!attachment.sourcePath) {
      throw new Error(uiAttribute('本地附件来源已不可用，请移除后重新添加。'))
    }
    return {
      id: attachment.id,
      sourcePath: attachment.sourcePath,
      displayName: attachment.displayName,
      kind: attachment.kind,
      mediaType: attachment.mediaType,
      observedByteSize: attachment.byteSize,
      ...(attachment.pastedTextPreview !== undefined ? { pastedTextPreview: attachment.pastedTextPreview } : {}),
      ...(attachment.extractedText !== undefined ? { extractedText: attachment.extractedText } : {})
    }
  })
  return {
    commandId,
    threadId: draft.threadId,
    content: draft.content,
    sourceAttachments,
    quotes: draft.quotes.map(copyQuoteSnapshot),
    replyToThreadMessageId: draft.replyIntent?.replyToThreadMessageId ?? null,
    execution: {
      taskId: null,
      purpose: draft.body.trim() || 'Thread attachment-only message',
      completionRole: 'required' as const
    }
  }
}

export type SendOutcome = { threadMessageId: string | null }

/** 一次发送要带的收件人：旧调用给单个 `recipientAgentId`，群聊给被 @ 到的每个成员或整群广播。 */
export type SendThreadMessageInput = {
  threadId: string
  text: string
  files: readonly File[]
  /** 旧调用的单个收件人；与 `recipients` 同时给出时以 `recipients` 为准。 */
  recipientAgentId?: string
  /** 群里被 @ 到的每个成员（未去重也能收）与 `@所有人`。 */
  recipients?: SendRecipients & { steerTargets?: readonly SteerTarget[] }
  steerTargets?: readonly SteerTarget[]
  /** Consecutive sends are new messages, never a retry of an earlier unconfirmed attempt. */
  distinctAttempt?: boolean
  /** Independent/exact-recovery sends use a fresh draft and never mutate the stored native draft. */
  freshDraft?: boolean
}

/**
 * Submits one message through the revisioned draft protocol. Nothing is cleared and
 * no state is committed unless Core accepted the command (`applied`/`accepted`).
 */
export async function sendThreadMessage(
  client: ThreadClient,
  input: SendThreadMessageInput,
  enqueue: (record: PendingRecord) => void = enqueueOutbox
): Promise<SendOutcome> {
  const priorAttempt = unconfirmedSendAttempt(client, input.threadId, input.distinctAttempt === true)
  // Check before staging/preparing anything: a queued new message must never mutate
  // the failed earlier draft's staged attachments or local draft revision.
  if (input.distinctAttempt === true && priorAttempt) {
    throw new Error(uiAttribute('上一条消息的提交结果还未确认。请先用原内容重试，避免重复发送。'))
  }
  const freshDraft = input.freshDraft === true || input.distinctAttempt === true
  const prepared = prepareSendDraft(input.threadId, input.text, input.recipients ?? input.recipientAgentId, { fresh: freshDraft })
  if (!Number.isInteger(prepared.revision) || prepared.revision < 1) {
    throw new Error(uiAttribute('草稿版本无效，请重新打开会话后再试。'))
  }
  const staged = await stageDraftAttachments(client, prepared, input.files, !freshDraft)
  if (staged.body.trim() === '' && staged.attachments.length === 0) {
    throw new Error(uiAttribute('请输入内容或添加附件。'))
  }
  const unsigned = threadMessageSendParams('', staged)
  const attempt = sendAttempt(client, input.threadId, JSON.stringify(unsigned), priorAttempt, input.steerTargets ?? input.recipients?.steerTargets)
  const params = { ...unsigned, commandId: attempt.commandId }
  // Persist first for native-draft callers; fresh independent sends never rewrite
  // or clear an earlier failed native draft.
  if (!freshDraft) saveLocalThreadComposerDraft(staged)
  // Core keeps a normal queued delivery if the nominated run ended or cannot accept input.
  // A rejected command is not proof of that race; never resubmit it in a different mode.
  const steerTargets = [...(attempt.steerTargets ?? [])]
  const request = { ...params, deliveryMode: steerTargets.length ? 'steer' : 'start', steerTargets }
  const fingerprint = outboxFingerprint(params.commandId, unsigned)
  let queued = outboxHasCommand(input.threadId, params.commandId)
  const enqueueOnce = (state: 'pending' | 'unconfirmed'): void => {
    if (queued || staged.attachments.length) return
    // An existing legacy row for this same commandId already owns the outbox entry;
    // do not duplicate it or rewrite its fingerprint.
    if (outboxHasCommand(input.threadId, params.commandId)) { queued = true; return }
    enqueue({ id: params.commandId, threadId: input.threadId, text: input.text, fingerprint,
      commandId: params.commandId, params: request, state, createdAt: new Date().toISOString() })
    queued = true
  }
  const stopObserving = observeUnconfirmedThreadSend(params, () => enqueueOnce('unconfirmed'))
  let result: SendThreadMessageResult | null
  try { result = await client.request<SendThreadMessageResult | null>('thread.messages.send', request) }
  catch (cause) {
    // Only transport failures are eligible; Core and validation failures never become queued work.
    const code = cause instanceof Error ? String((cause as Error & {code?:string}).code) : ''
    if (!(cause instanceof LoomCommandRejected) && (cause instanceof TypeError || /^(transport\.unavailable|ECONNREFUSED|ECONNRESET|ENETUNREACH|ETIMEDOUT)$/.test(code))) {
      if (staged.attachments.length) throw commandFailure(new Error('附件不能稍后自动重发，请重新选择文件。'), params.commandId)
      enqueueOnce(code === 'transport.unavailable' && !steerTargets.length ? 'pending' : 'unconfirmed')
    }
    throw cause instanceof Error ? commandFailure(cause, params.commandId) : cause
  } finally {
    stopObserving()
  }
  const command = result?.commandResult ?? null
  if (!command) throw commandFailure(new Error(uiAttribute('消息提交结果暂时不可用，消息与附件已保留。')), params.commandId)
  if (command.status === 'rejected') { settleSendAttempt(client, input.threadId, params.commandId); throw commandFailure(new LoomCommandRejected(command), params.commandId) }
  if (command.status !== 'applied' && command.status !== 'accepted') throw commandFailure(new Error('消息提交状态未知，草稿已保留。'), params.commandId)
  if (queued) {
    const existing = outboxRecord(input.threadId, params.commandId)
    // Only advance a real existing row through legal ledger transitions. A missing
    // row (injected enqueue, deleted pending item) must not turn an affirmative
    // Core receipt into a failure or recreate/resend anything. Storage failure after
    // Core accepted the command must not report the accepted send as failed.
    if (existing && existing.state !== 'accepted') {
      try {
        if (existing.state === 'pending') updateOutbox(existing, 'sending')
        updateOutbox(existing, 'accepted')
      } catch { /* Core receipt is authoritative; outbox can be reconciled later. */ }
    }
  }
  settleSendAttempt(client, input.threadId, params.commandId)
  if (!freshDraft) {
    try { clearLocalThreadComposerDraft(input.threadId) }
    catch { /* A confirmed message must never become a retry because storage failed. */ }
  }
  return { threadMessageId: stringField(command.payload, 'threadMessageId') }
}

// -------------------------------------------------------------- new threads

/** Exact production dialog shape: quick-chat, one member, Lead = that member. */
export async function createThreadForAgent(client: Reader, agentId: string): Promise<string> {
  if (!agentId) throw new Error(uiAttribute('请选择一位助手。'))
  const result = await client.request<StoredCommandResult | null>('threads.create', {
    commandId: newCommandId(),
    name: null,
    workspace: null,
    memberAgentIds: [agentId],
    defaultLeadAgentId: agentId,
    collaborationMode: 'peer',
    activationState: 'pending'
  })
  if (!result || typeof result.status !== 'string') throw new Error(uiAttribute('会话创建结果暂时不可用，请重试。'))
  if (result.status === 'rejected') throw new LoomCommandRejected(result)
  const threadId = stringField(result.payload, 'threadId')
  if (!threadId) throw new Error(uiAttribute('会话已创建，但暂时无法打开。请刷新会话列表后重试。'))
  return threadId
}

export function settleOutboxAttempt(client: ThreadClient, threadId: string, commandId: string): void {
  settleSendAttempt(client, threadId, commandId)
}
