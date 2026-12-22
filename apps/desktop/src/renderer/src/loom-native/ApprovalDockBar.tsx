import { createContext, useContext, useState } from 'react'
import type { ActionApprovalView, AgentProfile } from '@contracts'
import { useInterfaceLanguage } from '../interface-language'
import { Shield } from './FullPermissionToggle'
import { Icon } from './icons'
import './approval-dock.css'

export type BatchDecision = { approvalId: string; optionId: string }
type BatchDirection = 'approve' | 'reject'

export function batchApproveOption(a: ActionApprovalView) {
  if (a.status !== 'pending' || !a.id) return undefined
  const once = a.options.filter(o => o.kind === 'allow_once' && o.optionId)
  if (once.length === 1) return once[0]
  return undefined
}

export function batchDenyOption(a: ActionApprovalView) {
  if (a.status !== 'pending' || !a.id) return undefined
  const exact = a.options.filter(o => o.optionId === 'core.deny' && o.kind === 'deny')
  if (exact.length === 1) return exact[0]
  const denials = a.options.filter(o => o.kind === 'deny' && o.optionId)
  return denials.length === 1 ? denials[0] : undefined
}

function fingerprint(a: ActionApprovalView): string {
  return JSON.stringify([a.version, a.actionId, a.actionKind, a.agentRunId, a.agentId, a.requestedForUserId,
    a.requestDigest, a.actionSummary, a.canonicalInput, a.options, a.requestedAt, a.reason])
}

export function useApprovalSelection(threadId: string | null, approvals: readonly ActionApprovalView[]) {
  const [selection, setSelection] = useState<{ owner: string | null; rows: Map<string, string> }>(
    () => ({ owner: threadId, rows: new Map() }))
  const rows = selection.owner === threadId ? selection.rows : new Map<string, string>()
  const live = new Map<string, ActionApprovalView>()
  const ambiguous = new Set<string>()
  for (const a of approvals) {
    if (live.has(a.id)) ambiguous.add(a.id)
    live.set(a.id, a)
  }
  const eligible = (a: ActionApprovalView) => Boolean(threadId && !ambiguous.has(a.id) && batchDenyOption(a))
  const checked = (a: ActionApprovalView) => {
    const row = live.get(a.id)
    if (!row || !rows.has(a.id) || !eligible(a) || !eligible(row)) return false
    const token = rows.get(a.id)
    return token === fingerprint(row) && (row === a || token === fingerprint(a))
  }
  const valid = [...rows].filter(([id]) => { const row = live.get(id); return row && checked(row) })
  // Don't resurrect a previous choice after switching rooms, or if an item
  // vanishes and later resurfaces. Never auto-select a newly arrived request.
  if (selection.owner !== threadId || valid.length !== rows.size)
    setSelection({ owner: threadId, rows: new Map(valid) })
  const decisions = (direction: BatchDirection): BatchDecision[] => {
    if (direction === 'approve') {
      return approvals.flatMap(a => {
        const opt = batchApproveOption(a)
        return opt ? [{ approvalId: a.id, optionId: opt.optionId }] : []
      })
    }
    return valid.flatMap(([approvalId]) => {
      const row = live.get(approvalId)
      const opt = row ? batchDenyOption(row) : undefined
      return opt ? [{ approvalId, optionId: opt.optionId }] : []
    })
  }
  return {
    threadId, checked, decisions,
    clear: () => setSelection({ owner: threadId, rows: new Map() }),
    select: (a: ActionApprovalView, value: boolean) => {
      if (!threadId || !eligible(a) || !live.has(a.id) || fingerprint(live.get(a.id)!) !== fingerprint(a)) return
      setSelection(prev => {
        const next = new Map(prev.owner === threadId ? prev.rows : [])
        if (value) next.set(a.id, fingerprint(a)); else next.delete(a.id)
        return { owner: threadId, rows: next }
      })
    },
    eligible: (a: ActionApprovalView) => eligible(a) && live.has(a.id) &&
      (live.get(a.id) === a || fingerprint(live.get(a.id)!) === fingerprint(a))
  }
}

export const ApprovalSelectionContext = createContext<ReturnType<typeof useApprovalSelection> | null>(null)

export function BatchRejectButton({ approvals, busy, onBatchReject }: {
  approvals: readonly ActionApprovalView[]; busy: boolean; onBatchReject?: () => void
}): React.JSX.Element | null {
  const selection = useContext(ApprovalSelectionContext)
  const en = useInterfaceLanguage() === 'en'
  if (!selection || !onBatchReject || !approvals.some(selection.eligible)) return null
  const selected = selection.decisions('reject')
  // The drawer and the dock must be showing every item this click would deny.
  const visible = approvals.filter(a => selection.checked(a))
  if (visible.length !== selected.length || selected.some(d => !visible.some(a => a.id === d.approvalId))) return null
  return <button type="button" className="ln-batch-reject" disabled={busy || !selected.length}
    title={en ? 'Reject only requests you checked in the queue' : '只拒绝你在队列中逐项勾选的请求'}
    onClick={onBatchReject}>{en ? 'Reject selected' : '拒绝勾选项'} ({selected.length})</button>
}

export function ApprovalDockBar(props: {
  approvals: readonly ActionApprovalView[]; agents: readonly AgentProfile[]; busy: boolean; expanded: boolean
  onToggleExpand: () => void; onBatchApprove: () => void; onBatchReject?: () => void
}): React.JSX.Element | null {
  const en = useInterfaceLanguage() === 'en'
  const pending = props.approvals.filter(a => a.status === 'pending')
  const first = pending[0]
  if (!first) return null
  const agent = props.agents.find(a => a.agentId === first.agentId)?.displayName || first.agentId
  const approvableCount = pending.filter(a => Boolean(batchApproveOption(a))).length
  return <section className="ln-review-dock" aria-label={en ? 'Pending approvals' : '待审核操作'} aria-busy={props.busy}>
    <button type="button" className="ln-review-open" aria-expanded={props.expanded} onClick={props.onToggleExpand}>
      <span className="ln-review-mark"><Shield/></span>
      <span className="ln-review-lead"><strong>{en ? `Pending · ${pending.length}` : `待审核 · ${pending.length} 项`}</strong>
        <span title={first.actionSummary}>{agent} · {first.actionSummary}</span></span>
      <span className="ln-review-link">{props.expanded ? (en ? 'Hide details' : '收起详情') : (en ? 'Review' : '展开详情')}
        <Icon name={props.expanded ? 'down' : 'right'} size={13}/></span>
    </button>
    <div className="ln-review-dock-actions">
      <BatchRejectButton approvals={pending} busy={props.busy} onBatchReject={props.onBatchReject}/>
      {approvableCount > 0 && <button type="button" className="ln-batch-approve" disabled={props.busy}
        title={en ? 'Approve all pending requests once' : '一次性同意当前全部待审核请求'}
        onClick={props.onBatchApprove}>
        {approvableCount > 1
          ? (en ? `Approve all (${approvableCount})` : `批量同意 (${approvableCount})`)
          : (en ? 'Approve' : '同意')}
      </button>}
    </div>
  </section>
}
