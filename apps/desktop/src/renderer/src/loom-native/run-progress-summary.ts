import { uiAttribute } from '../interface-language'

export type RunProgressKind = 'stopping' | 'approval' | 'question' | 'queued' | 'running' | 'waiting'

export type RunProgressCounts = Record<RunProgressKind, number>

/** Formats the caller's existing counts; "parallel" needs two distinct assistants actually running. */
export function formatRunProgressSummary(counts: RunProgressCounts, runningAssistants: number): string {
  const parallel = runningAssistants >= 2
  const parts: string[] = []
  if (parallel) parts.push(uiAttribute('{0} 位助手正在并行', runningAssistants))
  else if (counts.running > 0) parts.push(uiAttribute('{0} 项执行中', counts.running))
  if (counts.queued > 0) parts.push(uiAttribute('{0} 项排队中', counts.queued))
  if (counts.approval > 0) parts.push(uiAttribute('{0} 项等待审批', counts.approval))
  if (counts.question > 0) parts.push(uiAttribute('{0} 项等你回答', counts.question))
  if (counts.waiting > 0) parts.push(uiAttribute('{0} 项等待处理', counts.waiting))
  if (counts.stopping > 0) parts.push(uiAttribute('{0} 项正在停止', counts.stopping))
  return parts.join(' · ')
}
