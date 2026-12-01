// PiBot@6741737 host-core/runtime-bot-board.js:116 分桶精神；对照本地 bot-board.ts 的按助手投影，这里按工作项投影。
import type { AgentProfile, MissionRecord, WorkBundle } from './types'
import { flattenWork, unknownRecoveryDispatch, workStatus, type WorkItemFacts } from './Inspector'
import { displayAgentCopy } from '../seed-copy'
export type CollabBucket = 'needsYou' | 'working' | 'review'
export type CollabReason = '待批准' | '待确认' | '出错'
export type CollabCard = {
  key: string; bucket: CollabBucket; reason?: CollabReason
  missionTitle: string | null; taskTitle: string | null
  ownerAgentId: string | null; ownerName: string | null
  threadId: string | null; taskId: string | null; candidateId: string | null
  progress: { completed: number; total: number; current: string | null } | null
  latestArtifactTitle: string | null; statusLabel: string
}
const BUCKET_ORDER: Record<CollabBucket, number> = { needsYou: 0, working: 1, review: 2 }
// 「出错 > 待批准/待确认」占用同一桶内的先后；没有 reason 的卡（working/review）排在最后。
const REASON_ORDER: Record<CollabReason, number> = { '出错': 0, '待批准': 1, '待确认': 2 }
function text(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value
}
/** 链头候选的证据里真实归档的那一份；读不到归档就是 null，不拿候选项编标题。 */
function chainArtifactTitle(evidenceIds: readonly string[], artifacts: WorkBundle['artifacts']): string | null {
  let latest: WorkBundle['artifacts'][number] | null = null
  for (const artifact of artifacts) {
    if (!evidenceIds.includes(artifact.artifactId)) continue
    if (latest === null || artifact.createdAt >= latest.createdAt) latest = artifact
  }
  if (latest === null) return null
  return text(latest.relativePath.split(/[\\/]/u).filter(part => part !== '').pop())
}
/** `botBoardTargets` 的 completed/total/current 口径，按 Mission 汇总给每张工作项卡。 */
function missionProgress(rows: readonly WorkItemFacts[]): CollabCard['progress'] {
  const live = rows.filter(row => row.task.status !== 'canceled')
  if (live.length === 0) return null
  const completed = live.filter(row => row.task.status === 'done').length
  const currentRow = live.find(row => workStatus(row).group === '进行中') ?? live.find(row => row.task.status !== 'done')
  const current = currentRow ? `「${currentRow.mission.title ?? ''}」 · ${currentRow.task.title ?? ''}`.slice(0, 200) : null
  return { completed, total: live.length, current }
}
/** 控制事实里这条任务上有没有「读到且明确失败」的投递；恢复 unknown 归待确认，不算出错。 */
function failedDispatch(row: WorkItemFacts): boolean {
  if (row.control?.status !== 'observed') return false
  const recovery = unknownRecoveryDispatch(row)
  return row.control.snapshot.dispatches.some(dispatch => dispatch.taskId === row.task.taskId
    && dispatch.status === 'blocked'
    && dispatch.dispatchId !== recovery?.dispatchId)
}
/** 只有 workStatus 已经判「等待你」的行才进来；unknown 控制事实与 pending 都不会走到这里。 */
function needsYouReason(row: WorkItemFacts): CollabReason {
  if (failedDispatch(row)) return '出错'
  if (row.waitingForAnswer || unknownRecoveryDispatch(row) !== null) return '待确认'
  return row.candidate !== null ? '待批准' : '待确认'
}
/** 工作项投影：三个桶只回答「现在谁需要你」。空闲与离线不进来，由既有 `botBoardTargets` 折叠段负责。 */
export function collaborationCards(agents: readonly AgentProfile[], missions: readonly MissionRecord[],
  bundles: WorkBundle[], seenCandidateIds: ReadonlySet<string>): CollabCard[] {
  const work = flattenWork(bundles)
  const agentById = new Map(agents.map(displayAgentCopy).map(agent => [agent.agentId, agent]))
  const bundleByMission = new Map(bundles.map(bundle => [bundle.mission.missionId, bundle]))
  const rowsByMission = new Map<string, WorkItemFacts[]>()
  for (const row of work) {
    const rows = rowsByMission.get(row.mission.missionId)
    if (rows) rows.push(row)
    else rowsByMission.set(row.mission.missionId, [row])
  }
  const cards: CollabCard[] = []
  const workingMissions = new Set<string>()
  for (const row of work) {
    const status = workStatus(row)
    const rows = rowsByMission.get(row.mission.missionId) ?? []
    const owner = row.task.assigneeAgentId === null ? undefined : agentById.get(row.task.assigneeAgentId)
    const base: Omit<CollabCard, 'bucket' | 'reason'> = {
      key: `task:${row.task.taskId}`,
      missionTitle: text(row.mission.title), taskTitle: text(row.task.title),
      ownerAgentId: row.task.assigneeAgentId ?? null, ownerName: text(owner?.displayName),
      threadId: text(row.mission.threadId), taskId: row.task.taskId,
      candidateId: row.candidate?.candidateId ?? null,
      progress: missionProgress(rows),
      latestArtifactTitle: row.candidate === null ? null
        : chainArtifactTitle(row.candidate.evidenceIds, bundleByMission.get(row.mission.missionId)?.artifacts ?? []),
      statusLabel: status.label
    }
    if (status.group === '等待你') cards.push({ ...base, bucket: 'needsYou', reason: needsYouReason(row) })
    else if (status.group === '进行中') { cards.push({ ...base, bucket: 'working' }); workingMissions.add(row.mission.missionId) }
    else if (row.task.status === 'done' && row.candidate !== null && !seenCandidateIds.has(row.candidate.candidateId)) cards.push({ ...base, bucket: 'review' })
  }
  for (const mission of missions) {
    const owner = mission.defaultLeadAgentId === null ? undefined : agentById.get(mission.defaultLeadAgentId)
    const rows = rowsByMission.get(mission.missionId) ?? []
    if (mission.status === 'needs_you') {
      cards.push({ key: `mission:${mission.missionId}`, bucket: 'needsYou', reason: '待批准',
        missionTitle: text(mission.title), taskTitle: null,
        ownerAgentId: mission.defaultLeadAgentId ?? null, ownerName: text(owner?.displayName),
        threadId: text(mission.threadId), taskId: null, candidateId: null,
        progress: missionProgress(rows), latestArtifactTitle: null, statusLabel: '需要你' })
      continue
    }
    // Mission 自己在跑，但它没有任何一张进行中的工作项卡：补一张 Mission 级进行中，不重复计。
    if (mission.runningAgentIds.length > 0 && !workingMissions.has(mission.missionId)) {
      cards.push({ key: `mission:${mission.missionId}`, bucket: 'working',
        missionTitle: text(mission.title), taskTitle: null,
        ownerAgentId: mission.defaultLeadAgentId ?? null, ownerName: text(owner?.displayName),
        threadId: text(mission.threadId), taskId: null, candidateId: null,
        progress: missionProgress(rows), latestArtifactTitle: null, statusLabel: '进行中' })
    }
  }
  for (const agent of agents) {
    const online = agent.removedAt == null && agent.presence !== 'away' && agent.presence !== 'removed'
    if (!online || agent.runtimeReadiness?.status !== 'needs_attention') continue
    cards.push({ key: `runtime:${agent.agentId}`, bucket: 'needsYou', reason: '出错',
      missionTitle: null, taskTitle: null, ownerAgentId: agent.agentId, ownerName: text(agent.displayName),
      threadId: null, taskId: null, candidateId: null, progress: null, latestArtifactTitle: null, statusLabel: '运行需处理' })
  }
  const reasonRank = (card: CollabCard) => card.reason === undefined ? 3 : REASON_ORDER[card.reason]
  return cards.sort((a, b) => BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket] || reasonRank(a) - reasonRank(b))
}
