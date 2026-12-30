import type { AgentProfile, ThreadMemberView } from '@contracts'
import type { SendRecipients } from './service'

/** 快照成员和助手档案各有一部分在册信息；任一侧已退出或移除，就不能并行交办。 */
export type ParallelMember = Pick<ThreadMemberView, 'agentId' | 'displayName'>
  & Partial<Pick<ThreadMemberView, 'membershipStatus' | 'leaveRequestedAt' | 'profilePresence'>>
  & Partial<Pick<AgentProfile, 'presence' | 'removedAt'>>

function stillActive(member: ParallelMember): boolean {
  return (member.membershipStatus === undefined || member.membershipStatus === 'active')
    && member.leaveRequestedAt == null && member.removedAt == null
    && member.profilePresence !== 'removed' && member.presence !== 'removed'
}

export interface ParallelDraft {
  /** 已由 deliveryThreadId 校验过条目与快照一致；空值即跨线程/未同步。 */
  threadId: string | null
  /** 复用 ordinarySendInFlight，外加 loading；组合键输入单独给 IME 原因。 */
  busy: boolean
  error: boolean
  hasMention: boolean
  hasQuote: boolean
  hasFiles: boolean
  composing: boolean
  /** 当前线程里运行中、待审批、待回答的助手；执行中不并行、不 steer。 */
  activeAgentIds: readonly string[]
}

export type ParallelReason =
  | 'cross-thread' | 'ime' | 'busy' | 'error' | 'files' | 'quote' | 'mention' | 'roster' | 'active' | 'ambiguous-name'

/** 只保留当前在册成员里被明确勾选、去重且顺序随名册的 id。 */
export function parallelPicks(picked: readonly string[], members: readonly ParallelMember[]): string[] {
  const chosen = new Set(picked)
  const seen = new Set<string>()
  const result: string[] = []
  for (const member of members) {
    if (!stillActive(member) || !member.agentId || !member.displayName.trim()) continue
    if (!chosen.has(member.agentId) || seen.has(member.agentId)) continue
    seen.add(member.agentId)
    result.push(member.agentId)
  }
  return result
}

/** 勾选可重复，名册身份不可重复；即使有歧义的是未勾选成员，也不生成收件人。 */
export function parallelRosterIssue(members: readonly ParallelMember[]): 'roster' | 'ambiguous-name' | null {
  if (members.length < 2) return 'roster'
  const ids = new Set<string>(), names = new Set<string>()
  for (const member of members) {
    const { agentId, displayName } = member
    if (!stillActive(member) || !agentId || agentId !== agentId.trim() || ids.has(agentId)) return 'roster'
    const name = displayName.trim().toLowerCase()
    if (!name || names.has(name)) return 'ambiguous-name'
    ids.add(agentId)
    names.add(name)
  }
  return null
}

export function parallelEligible(draft: ParallelDraft, members: readonly ParallelMember[]): { ok: true } | { ok: false; reason: ParallelReason } {
  if (!draft.threadId) return { ok: false, reason: 'cross-thread' }
  if (draft.composing) return { ok: false, reason: 'ime' }
  if (draft.busy) return { ok: false, reason: 'busy' }
  if (draft.error) return { ok: false, reason: 'error' }
  if (draft.hasFiles) return { ok: false, reason: 'files' }
  if (draft.hasQuote) return { ok: false, reason: 'quote' }
  if (draft.hasMention) return { ok: false, reason: 'mention' }
  const issue = parallelRosterIssue(members)
  if (issue) return { ok: false, reason: issue }
  if (draft.activeAgentIds.length > 0) return { ok: false, reason: 'active' }
  return { ok: true }
}

/** 任一勾选成员已不在册时整体拒绝，不悄悄发给“剩下两位”，也不造广播或重复 id。 */
export function parallelRecipients(picked: readonly string[], members: readonly ParallelMember[]): Required<SendRecipients> | null {
  const raw = [...new Set(picked)]
  if (raw.length < 2 || parallelRosterIssue(members)) return null
  const ids = parallelPicks(raw, members)
  if (ids.length !== raw.length) return null
  const byId = new Map(members.map(member => [member.agentId, member]))
  return {
    memberAgentIds: ids,
    allMembers: false,
    mentions: ids.map(agentId => ({ agentId, displayName: (byId.get(agentId)?.displayName ?? '').trim() }))
  }
}
