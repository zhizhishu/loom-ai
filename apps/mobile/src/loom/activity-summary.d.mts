/** Type declarations for activity-summary.mjs. */

export type ActiveRunStatus = 'queued' | 'running' | 'waiting'
export type TerminalRunStatus = 'succeeded' | 'failed' | 'cancelled'
export type AgentRunStatus = ActiveRunStatus | TerminalRunStatus

export interface ActiveRunSummary {
  id: string
  status: ActiveRunStatus
  agentId: string | null
  agentName: string | null
}

export interface ThreadActivity {
  threadId: string
  activeRuns: ActiveRunSummary[]
  activeCount: number
}

export type ThreadActivityRead =
  | { ok: true; value: ThreadActivity }
  | { ok: false; error: string }

export interface ActivityRead {
  threadId: string
  pendingApprovals: number | null
  activeRuns: ActiveRunSummary[] | null
}

export interface ActivitySummaryEntry {
  threadId: string
  title: string
  activeCount: number
}

export interface PendingSummaryEntry {
  threadId: string
  title: string
  pendingApprovals: number
}

export interface ActivitySummary {
  active: ActivitySummaryEntry[]
  pending: PendingSummaryEntry[]
  unknownActive: string[]
  unknownPending: string[]
  total: number
}

export const ACTIVE_RUN_STATUSES: readonly ActiveRunStatus[]
export const TERMINAL_RUN_STATUSES: readonly TerminalRunStatus[]

export function isActiveRunStatus(status: unknown): status is ActiveRunStatus

export function readThreadActivity(raw: unknown): ThreadActivityRead

export function summarizeActivity(
  listed: ReadonlyArray<{ id: string; title: string }> | null | undefined,
  reads: ReadonlyArray<ActivityRead> | null | undefined
): ActivitySummary
