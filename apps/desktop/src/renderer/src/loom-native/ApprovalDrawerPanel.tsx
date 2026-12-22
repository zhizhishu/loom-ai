/*
 * Interaction reference: OpenMuseAgent/OpenMuse, web/src/components/Cards.tsx
 * (ApprovalCard, ArgsList), 76b71309f49e5055d216cc57e41a68ae660e3190.
 * Original LOOM rendering and decision handling; upstream attribution:
 * MIT License
 * Copyright (c) 2026 OpenMuse Contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useContext, useEffect, useState } from 'react'
import type { ActionApprovalView, AgentProfile, RuntimePermissionOptionView } from '@contracts'
import { useInterfaceLanguage } from '../interface-language'
import { ApprovalSelectionContext, BatchRejectButton, batchApproveOption } from './ApprovalDockBar'
import { Icon } from './icons'
import './approval-dock.css'

const impacts: Record<string, readonly [string, string]> = {
  file_delete: ['删除文件', 'Deletes a file'], file_write: ['写入文件', 'Writes a file'],
  shell_command: ['执行命令', 'Runs a command'], workspace_run: ['在工作空间执行操作', 'Runs in a workspace'],
  git_mutation: ['修改 Git 状态', 'Changes Git state'], network_write: ['向网络发送数据', 'Sends data'],
  network_access: ['建立网络连接', 'Opens a network connection'], sensitive_read: ['读取受限资源', 'Reads a restricted resource'],
  runtime_permission_grant: ['授予运行时权限', 'Grants runtime access'], mcp_tool: ['调用工具', 'Calls a tool']
}

function riskInfo(actionKind: string, en: boolean): { level: 'sensitive' | 'moderate' | 'safe'; label: string } {
  if (['file_delete', 'shell_command', 'git_mutation', 'network_write', 'runtime_permission_grant'].includes(actionKind)) {
    return { level: 'sensitive', label: en ? 'Sensitive' : '敏感' }
  }
  if (['file_write', 'workspace_run', 'mcp_tool'].includes(actionKind)) {
    return { level: 'moderate', label: en ? 'Action' : '操作' }
  }
  return { level: 'safe', label: en ? 'Read' : '查看' }
}

function ageLabel(requestedAt: string, now: number, en: boolean): string | null {
  const diff = now - Date.parse(requestedAt)
  if (!Number.isFinite(diff) || diff < 0) return null
  const min = Math.floor(diff / 60000)
  if (!min) return en ? 'Just requested' : '刚刚请求'
  const hr = Math.floor(min / 60)
  return en ? (hr ? `Waiting ${hr}h ${min % 60}m` : `Waiting ${min}m`)
    : (hr ? `已等待 ${hr} 小时 ${min % 60} 分钟` : `已等待 ${min} 分钟`)
}

function Inputs({ input, en }: { input: unknown; en: boolean }) {
  if (input === undefined || input === null) return <p>{en ? 'No input details supplied.' : '未提供输入明细。'}</p>
  const fields: [string, unknown][] = typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : [['input', input]]
  if (!fields.length) return <p>{en ? 'No parameters.' : '无参数。'}</p>
  return <dl className="ln-review-args">{fields.map(([k, v]) => <div key={k}><dt>{k}</dt>
    <dd><pre dir="auto">{typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</pre></dd></div>)}</dl>
}

function ApprovalItem({ a, agent, now, busy, allowSelection, onResolve, en }: {
  a: ActionApprovalView; agent: string; now: number; busy: boolean; allowSelection: boolean; en: boolean
  onResolve: (approvalId: string, optionId: string) => void
}) {
  const selection = useContext(ApprovalSelectionContext)
  const [details, setDetails] = useState(false)
  const [scopes, setScopes] = useState(false)
  const impact = impacts[a.actionKind]?.[en ? 1 : 0] || (en ? 'Pending action' : '待审核操作')
  const risk = riskInfo(a.actionKind, en)
  const duration = ageLabel(a.requestedAt, now, en)
  const scopeOptions = a.options.filter(o => o.kind === 'allow_session')
  const regular = a.options.filter(o => o.kind !== 'allow_session')
  const optionButton = (o: RuntimePermissionOptionView, i: number) => {
    const invalid = !o.optionId || !o.label || a.options.filter(x => x.optionId === o.optionId).length !== 1
    return <button type="button" key={i} disabled={busy || invalid}
      title={o.consequence} className={o.kind === 'allow_once' ? 'is-primary' : ''}
      onClick={() => onResolve(a.id, o.optionId)}>{o.label || (en ? 'Unavailable option' : '选项不可用')}</button>
  }
  return <article className="ln-review-item" data-risk={risk.level}>
    <header><span className="ln-review-risk" data-risk={risk.level}>{risk.label}</span>
      <span>{impact}</span></header>
    <h3 dir="auto">{a.actionSummary || a.actionKind}</h3>
    <div className="ln-review-byline"><span>{agent}</span>{duration && <><span aria-hidden="true">·</span>
      <time dateTime={a.requestedAt} title={a.requestedAt}>{duration}</time></>}</div>
    {a.reason && a.reason !== a.actionSummary && <p className="ln-review-reason" dir="auto">{a.reason}</p>}
    <button type="button" className="ln-review-disclosure" aria-expanded={details}
      onClick={() => setDetails(!details)}>
      <Icon name={details ? 'down' : 'right'} size={13}/>{en ? 'Exactly what will run' : '查看将执行的具体内容'}</button>
    {details && <Inputs input={a.canonicalInput} en={en}/>}
    <div className="ln-review-actions">{regular.map(optionButton)}</div>
    {scopeOptions.length > 0 && <><button type="button" className="ln-review-disclosure" aria-expanded={scopes} onClick={() => setScopes(!scopes)}>
      <Icon name={scopes ? 'down' : 'right'} size={13}/>{en ? 'Allow for longer…' : '查看持续授权范围'}</button>
      {scopes && <div className="ln-review-scopes">{scopeOptions.map((o, i) => <div key={i}>{optionButton(o, i)}<small>{o.consequence}</small></div>)}</div>}</>}
    {a.options.length === 0 && <p>{en ? 'No decision options received. Refresh this conversation.' : '未收到可用选项，请刷新会话。'}</p>}
    {allowSelection && selection?.eligible(a) && <label className="ln-review-select">
      <input type="checkbox" disabled={busy} checked={selection.checked(a)} onChange={e => selection.select(a, e.currentTarget.checked)}/>
      {en ? 'Select for batch rejection' : '勾选以批量拒绝'}</label>}
  </article>
}

export function ApprovalDrawerPanel(props: {
  approvals: readonly ActionApprovalView[]; agents: readonly AgentProfile[]; busy: boolean
  onResolve: (approvalId: string, optionId: string) => void; onBatchApprove: () => void
  onBatchReject: () => void; onClose?: () => void
}): React.JSX.Element {
  const en = useInterfaceLanguage() === 'en'
  const selection = useContext(ApprovalSelectionContext)
  const pending = props.approvals.filter(a => a.status === 'pending')
  const [now, setNow] = useState(Date.now)
  const waiting = pending.length > 0
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [waiting])
  const agentNames = new Map(props.agents.map(a => [a.agentId, a.displayName]))
  const unique = new Set<string>(), duplicate = new Set<string>()
  for (const a of pending) { if (unique.has(a.id)) duplicate.add(a.id); unique.add(a.id) }
  return <section className="ln-review-drawer" aria-label={en ? 'Approval queue' : '审核队列'} aria-busy={props.busy}>
    <header className="ln-review-heading"><div>
      <span>{en ? 'WORKSPACE' : '工作空间'}</span><h2>{en ? 'Approval queue' : '审核队列'} <small>{pending.length}</small></h2>
    </div>{props.onClose && <button type="button" className="ln-review-close" onClick={props.onClose}
      aria-label={en ? 'Back to workspace' : '返回工作空间'}><Icon name="close" size={16}/></button>}</header>
    {waiting ? <><div className="ln-review-toolbar"><span>{en ? `${pending.length} pending` : `共 ${pending.length} 项待审核`}</span>
      <div className="ln-review-toolbar-actions">
        <BatchRejectButton approvals={pending} busy={props.busy} onBatchReject={props.onBatchReject}/>
        {pending.some(a => Boolean(batchApproveOption(a))) && <button type="button" className="ln-batch-approve"
          disabled={props.busy} onClick={props.onBatchApprove}>
          {en ? `Approve all (${pending.filter(a => Boolean(batchApproveOption(a))).length})`
            : `全部同意 (${pending.filter(a => Boolean(batchApproveOption(a))).length})`}
        </button>}
      </div></div>
      <div className="ln-review-stack">{pending.map((a, index) => <ApprovalItem key={JSON.stringify([selection?.threadId, a.id, duplicate.has(a.id) ? index : null])}
        a={a} en={en} agent={agentNames.get(a.agentId) || a.agentId} now={now}
        busy={props.busy || !a.id || duplicate.has(a.id)} allowSelection={!duplicate.has(a.id)} onResolve={props.onResolve}/>)}</div></>
      : <p className="ln-review-clear"><Icon name="check"/>{en ? 'No requests waiting.' : '没有待审核的请求。'}</p>}
  </section>
}
