// PiBot@6741737 host-core/runtime-bot-board.js:116 deriveTaskStatusLine, 复制改写。
import type { ActiveRunWaitKind, ActiveRunWaitView, AgentProfile, ConversationItem, MissionRecord, WorkBundle } from './types'
import { flattenWork, workStatus } from './Inspector'
import { displayAgentCopy } from '../seed-copy'
export type BoardBucket = 'attention' | 'working' | 'review' | 'idle' | 'offline'
/** One explicit Core wait fact, already attributed to this card's agent. */
export type BoardWait = { kind: ActiveRunWaitKind; label: string; summary: string; full: string }
export type BoardTarget = { key: string; name: string; threadId: string | null; taskId: string | null;
  attention: boolean; working: boolean; phase?: string; resultId?: string; title: string; status: string; online: boolean; runtimeLabel?: string; progress?: { completed: number; total: number; current: string | null } | null;
  /** Only present when Core attributed an active Run wait to this agent; never inferred locally. */
  wait?: BoardWait | null }
const WAIT_KIND_LABELS: Record<ActiveRunWaitKind, string> = { user_approval: '等你批准', gateway: '等网关', remote_node: '等远程节点', error: '出错' }
/** Card summaries sit in a narrow column; keep one sentence short instead of widening the card. */
export const BOARD_WAIT_SUMMARY_MAX = 60
function oneLine(summary: string | null | undefined): string {
  return typeof summary === 'string' ? summary.replace(/\s+/gu, ' ').trim() : ''
}
export function boardWaitSummary(summary: string | null | undefined): string {
  const text = oneLine(summary)
  const points = Array.from(text)
  return points.length <= BOARD_WAIT_SUMMARY_MAX ? text : `${points.slice(0, BOARD_WAIT_SUMMARY_MAX - 1).join('')}…`
}
function missionRunWait(mission: MissionRecord, agentId: string): ActiveRunWaitView | null {
  const waits = mission.activeRunWaits
  if (waits === null || typeof waits !== 'object') return null
  const wait = (waits as Record<string, ActiveRunWaitView | undefined>)[agentId]
  return wait !== null && typeof wait === 'object' ? wait : null
}
/** Core keys waits by the waiting Run's agent id. Show one only when this agent owns exactly that
 * wait (or when the card's own mission carries it); an unknown kind or a missing field shows nothing. */
export function botBoardWait(agentId: string, missions: readonly MissionRecord[], preferredMissionId?: string | null): BoardWait | null {
  const waiting = missions.filter(mission => missionRunWait(mission, agentId) !== null)
  const mission = waiting.find(item => item.missionId === preferredMissionId) ?? (waiting.length === 1 ? waiting[0] : null)
  const wait = mission ? missionRunWait(mission, agentId) : null
  if (!wait || !Object.hasOwn(WAIT_KIND_LABELS, wait.kind)) return null
  return { kind: wait.kind, label: WAIT_KIND_LABELS[wait.kind], summary: boardWaitSummary(wait.summary), full: oneLine(wait.summary) }
}
const RUNTIME_LABELS: Record<string, string> = { 'claude-code-cli': 'Claude Code', 'codex-cli': 'Codex', 'deepseek-harness': 'DSH', pi: 'Pi' }
export function botBoardBucket(item: BoardTarget, seenId?: string): BoardBucket {
  if (!item.online) return 'offline'
  if (item.phase === 'stopping' || item.phase === 'interrupting') return 'working'
  if (item.phase === 'failed') return 'attention'
  if (item.attention) return 'attention'
  if (item.working) return 'working'
  if (item.resultId && item.resultId !== seenId) return 'review'
  return 'idle'
}
// PiBot runtime-bot-board derives global tasks; LOOM's first live projection uses only
// existing facts: member presence/removal, runtime readiness, Mission runningAgentIds,
// assigned work, and review candidates. Pending acceptance alone never means a user action:
// workStatus checks control facts.
export function botBoardTargets(agents: readonly AgentProfile[], conversations: readonly ConversationItem[],
  missions: readonly MissionRecord[], bundles: WorkBundle[]): BoardTarget[] {
  const work = flattenWork(bundles)
  return agents.map(displayAgentCopy).map(agent => {
    const tasks = work.filter(row => row.task.assigneeAgentId === agent.agentId)
    const related = missions.filter(m => m.memberAgentIds.includes(agent.agentId))
    const attention = tasks.find(row => workStatus(row).group === '等待你')
    const working = tasks.find(row => workStatus(row).group === '进行中')
    const result = tasks.filter(row => row.candidate && row.task.status === 'done')
      .sort((a,b) => (b.candidate?.createdAt??'').localeCompare(a.candidate?.createdAt??''))[0]
    const mission = related.find(m=>m.status==='needs_you') ?? related.find(m=>m.runningAgentIds.includes(agent.agentId))
    const active = attention ?? working ?? result ?? tasks[0]
    const wait = botBoardWait(agent.agentId,related,active?.mission.missionId ?? mission?.missionId ?? null)
    const online = agent.removedAt == null && agent.presence !== 'away' && agent.presence !== 'removed'
    const runtimeNeedsAttention = online && agent.runtimeReadiness?.status === 'needs_attention'
    const running = related.some(m=>m.runningAgentIds.includes(agent.agentId))
    const busy = !!working || running
    const needsUser = !!attention || mission?.status==='needs_you' || runtimeNeedsAttention
    const liveTasks = tasks.filter(row => row.task.status !== 'canceled')
    const completed = liveTasks.filter(row => row.task.status === 'done').length
    const currentTask = working ?? liveTasks.find(row => row.task.status !== 'done')
    const current = currentTask ? `「${currentTask.mission.title ?? ''}」 · ${currentTask.task.title ?? ''}`.slice(0, 200) : null
    const progress = liveTasks.length === 0 ? null : { completed, total: liveTasks.length, current }
    return { key:agent.agentId, name:agent.displayName, attention:needsUser,
      working:busy,
      resultId:result?.candidate?.candidateId,
      threadId:active?.mission.threadId ?? mission?.threadId ?? conversations.find(c=>c.agentId===agent.agentId)?.threadId ?? null,
      taskId:active?.task.taskId ?? null,
      title:active?.task.title ?? mission?.title ?? (runtimeNeedsAttention?'运行配置需要处理':''),
      status:!online?(agent.presence==='away'?'离开':'已移除'):active?workStatus(active).label:runtimeNeedsAttention?'运行需处理':mission?.status==='needs_you'?'需要你':mission?'进行中':'空闲',
      online,
      progress,
      wait,
      runtimeLabel:agent.runtimeConfiguration?.adapterKind?RUNTIME_LABELS[agent.runtimeConfiguration.adapterKind]??agent.runtimeConfiguration.adapterKind:'未配置' }
  })
}

// Translation of PiBot deriveTaskStatusLine; prompt and step facts must be explicit.
export function deriveTaskStatusLine(task:{status:string;pendingPrompt?:{kind:string}}, step?:{status:string}): string {
  if(task.pendingPrompt)return task.pendingPrompt.kind==='plan'?'待确认':'待你回应'
  if(step?.status==='working')return '进行中'
  if(step?.status==='todo')return '等待开始'
  if(step?.status==='blocked')return '受阻 · 等待前置结果'
  if(step?.status==='waiting')return '等待确认'
  if(task.status==='triaging')return '拆解中'
  if(task.status==='waiting')return '等待前置结果'
  if(task.status==='working')return '进行中'
  return '等待开始'
}
