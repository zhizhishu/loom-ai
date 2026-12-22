import type { ActionApprovalView, AgentProfile } from '@contracts'
import { useInterfaceLanguage } from '../interface-language'
import { Shield } from './FullPermissionToggle'
import { Icon } from './icons'
import './approval-dock.css'

export type BatchDecision = { approvalId: string; optionId: string }
export type BatchDirection = 'approve' | 'reject'

export function batchApproveOption(a: ActionApprovalView) {
  if (a.status !== 'pending' || !a.id) return undefined
  const once = a.options.filter(o => o.kind === 'allow_once' && o.optionId && o.optionId !== 'core.deny')
  if (once.length === 1 && a.options.filter(o => o.optionId === once[0].optionId).length === 1) return once[0]
  return undefined
}

export function batchDenyOption(a: ActionApprovalView) {
  if (a.status !== 'pending' || !a.id) return undefined
  const exact = a.options.filter(o => o.optionId === 'core.deny' && o.kind === 'deny')
  if (exact.length === 1 && a.options.filter(o => o.optionId === exact[0].optionId).length === 1) return exact[0]
  const denials = a.options.filter(o => o.kind === 'deny' && o.optionId && o.optionId !== 'core.allow_once')
  return denials.length === 1 && a.options.filter(o => o.optionId === denials[0].optionId).length === 1 ? denials[0] : undefined
}

export function decisionsForApprovals(approvals: readonly ActionApprovalView[], direction: BatchDirection, actionKind?: string): BatchDecision[] {
  const ids = new Set<string>(), duplicates = new Set<string>()
  for (const a of approvals) { if (ids.has(a.id)) duplicates.add(a.id); ids.add(a.id) }
  return approvals.flatMap(a => {
    if (duplicates.has(a.id) || (actionKind !== undefined && a.actionKind !== actionKind) || !Number.isSafeInteger(a.version) || a.version < 1) return []
    const option = direction === 'approve' ? batchApproveOption(a) : batchDenyOption(a)
    return option ? [{ approvalId: a.id, optionId: option.optionId }] : []
  })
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
  const approvableCount = decisionsForApprovals(props.approvals, 'approve').length
  return <section className="ln-review-dock" aria-label={en ? 'Pending approvals' : '待审核操作'} aria-busy={props.busy}>
    <button type="button" className="ln-review-open" aria-expanded={props.expanded} onClick={props.onToggleExpand}>
      <span className="ln-review-mark"><Shield/></span>
      <span className="ln-review-lead"><strong>{en ? `Pending · ${pending.length}` : `待审核 · ${pending.length} 项`}</strong>
        <span title={first.actionSummary}>{agent} · {first.actionSummary}</span></span>
      <span className="ln-review-link">{props.expanded ? (en ? 'Hide details' : '收起详情') : (en ? 'Review' : '展开详情')}
        <Icon name={props.expanded ? 'down' : 'right'} size={13}/></span>
    </button>
    <div className="ln-review-dock-actions">
      {props.onBatchReject && <button type="button" className="ln-batch-reject"
        disabled={props.busy || !decisionsForApprovals(props.approvals, 'reject').length} onClick={props.onBatchReject}>
        {en ? 'Reject all' : '全部拒绝'}</button>}
      {approvableCount > 0 && <button type="button" className="ln-batch-approve" disabled={props.busy}
        title={en ? 'Approve all pending requests once' : '一次性同意当前全部待审核请求'}
        onClick={() => props.onBatchApprove()}>
        {approvableCount > 1
          ? (en ? `Approve all (${approvableCount})` : `批量同意 (${approvableCount})`)
          : (en ? 'Approve' : '同意')}
      </button>}
    </div>
  </section>
}
