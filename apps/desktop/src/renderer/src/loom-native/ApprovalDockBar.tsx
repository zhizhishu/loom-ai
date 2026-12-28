import type { ActionApprovalView, AgentProfile } from '@contracts'
import { useInterfaceLanguage } from '../interface-language'
import { adapterLabel } from '../runtime-products'
import { Shield } from './FullPermissionToggle'
import { Icon } from './icons'
import './approval-dock.css'

export type BatchDecision = { approvalId: string; optionId: string }
export type BatchDirection = 'approve' | 'reject'

const impacts: Record<string, readonly [string, string]> = {
  file_delete: ['删除文件', 'Deletes a file'], file_write: ['写入文件', 'Writes a file'],
  shell_command: ['执行命令', 'Runs a command'], workspace_run: ['在工作空间执行操作', 'Runs in a workspace'],
  git_mutation: ['修改 Git 状态', 'Changes Git state'], network_write: ['向网络发送数据', 'Sends data'],
  network_access: ['建立网络连接', 'Opens a network connection'], sensitive_read: ['读取受限资源', 'Reads a restricted resource'],
  runtime_permission_grant: ['授予运行时权限', 'Grants runtime access'], mcp_tool: ['调用工具', 'Calls a tool']
}

export function normalizeActionKind(actionKind: string): string {
  return (actionKind ?? '').trim().toLowerCase().replace(/[.-]/g, '_')
}

/** Existing action-kind impact vocabulary; unknown kinds stay unknown instead of inventing risk. */
export function approvalImpact(actionKind: string, en: boolean): string | undefined {
  return impacts[normalizeActionKind(actionKind)]?.[en ? 1 : 0]
}

export type ApprovalFact = { key: 'device' | 'runtime' | 'impact'; label: string; value: string }

/** Facts come from explicit per-request fields or honestly labeled current projections; never raw input paths or guessed risk. */
export function approvalFacts(a: ActionApprovalView, agent: AgentProfile | undefined, en: boolean): ApprovalFact[] {
  const facts: ApprovalFact[] = []
  const input = a.canonicalInput
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null
  const requestNode = record && typeof record.owner_node_id === 'string' ? record.owner_node_id.trim() : ''
  if (requestNode) facts.push({ key: 'device', label: en ? 'Device' : '设备', value: requestNode })
  else {
    const availability = agent?.executionAvailability
    const nodeId = typeof availability?.nodeId === 'string' ? availability.nodeId.trim() : ''
    const location = availability?.location
    if (nodeId) facts.push({ key: 'device', label: en ? 'Assistant current device' : '助手当前设备', value: nodeId })
    else if (location === 'local' || location === 'remote') {
      facts.push({ key: 'device', label: en ? 'Assistant current device' : '助手当前设备',
        value: location === 'local' ? (en ? 'This computer' : '本机') : (en ? 'Remote device' : '远程设备') })
    }
  }
  const adapterKind = a.adapterKind
  if (adapterKind && adapterKind !== 'unknown') {
    const runtime = adapterLabel(adapterKind)
    if (runtime) facts.push({ key: 'runtime', label: en ? 'Runtime' : '运行端', value: runtime })
  }
  const impact = approvalImpact(a.actionKind, en)
  if (impact) facts.push({ key: 'impact', label: en ? 'Impact' : '影响', value: impact })
  return facts
}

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
  const profile = props.agents.find(a => a.agentId === first.agentId)
  const agent = profile?.displayName || first.agentId
  const action = (first.actionSummary ?? '').trim() || (first.actionKind ?? '').trim()
  const detail = action ? `${agent} · ${action}` : agent
  const approvableCount = decisionsForApprovals(props.approvals, 'approve').length
  return <section className="ln-review-dock" aria-label={en ? 'Pending approvals' : '待审核操作'} aria-busy={props.busy}>
    <button type="button" className="ln-review-open" aria-expanded={props.expanded} onClick={props.onToggleExpand}>
      <span className="ln-review-mark"><Shield/></span>
      <span className="ln-review-lead"><strong>{en ? `Pending · ${pending.length}` : `待审核 · ${pending.length} 项`}</strong>
        <span title={detail}>{detail}</span></span>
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
