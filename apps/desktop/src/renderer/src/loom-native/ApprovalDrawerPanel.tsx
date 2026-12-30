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
import { useEffect, useId, useRef, useState } from 'react'
import type { ActionApprovalView, AgentProfile } from '@contracts'
import { useInterfaceLanguage } from '../interface-language'
import { approvalFacts, approvalImpact, batchApproveOption, batchDenyOption, decisionsForApprovals, normalizeActionKind, type BatchDirection } from './ApprovalDockBar'
import { Icon } from './icons'
import './approval-dock.css'

function ageLabel(requestedAt: string, now: number, en: boolean): string | null {
  const diff = now - Date.parse(requestedAt)
  if (!Number.isFinite(diff) || diff < 0) return null
  const min = Math.floor(diff / 60000)
  if (!min) return en ? 'Just requested' : '刚刚请求'
  const hr = Math.floor(min / 60)
  return en ? (hr ? `Waiting ${hr}h ${min % 60}m` : `Waiting ${min}m`)
    : (hr ? `已等待 ${hr} 小时 ${min % 60} 分钟` : `已等待 ${min} 分钟`)
}

function riskInfo(actionKind: string, en: boolean): { level: 'sensitive' | 'moderate' | 'unclassified'; label: string } {
  const kind = normalizeActionKind(actionKind)
  if (['file_delete', 'shell_command', 'git_mutation', 'network_write', 'runtime_permission_grant', 'sensitive_read'].includes(kind)) {
    return { level: 'sensitive', label: en ? 'Sensitive' : '敏感' }
  }
  if (['file_write', 'workspace_run', 'mcp_tool', 'network_access'].includes(kind)) {
    return { level: 'moderate', label: en ? 'Action' : '操作' }
  }
  return { level: 'unclassified', label: en ? 'Unclassified' : '未分类' }
}

function Inputs({ input, en }: { input: unknown; en: boolean }) {
  if (input === undefined || input === null) return <p>{en ? 'No input details supplied.' : '未提供输入明细。'}</p>
  const fields: [string, unknown][] = typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : [['input', input]]
  if (!fields.length) return <p>{en ? 'No parameters.' : '无参数。'}</p>
  return <dl className="ln-review-args">{fields.map(([k, v]) => <div key={k}><dt>{k}</dt>
    <dd><pre dir="auto">{typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</pre></dd></div>)}</dl>
}

export type GrantScope = 'session' | '24h'
export type ApprovalGrant = {
  id: string; threadId: string | null; actionKind: string; target: string | null
  scope: GrantScope | 'always'; grantedAt: number; expiresAt: number | null
}

type Actions = {
  onResolve: (approvalId: string, optionId: string) => void
  onBatch: (direction: BatchDirection, actionKind?: string) => void
  onGrant?: (approval: ActionApprovalView, scope: GrantScope) => void
}

function ApprovalItem({ a, agent, profile, now, busy, counts, onResolve, onBatch, onGrant, en }: Actions & {
  a: ActionApprovalView; agent: string; profile?: AgentProfile; now: number; busy: boolean; counts: { approve: number; reject: number }; en: boolean
}) {
  const [details, setDetails] = useState(false)
  const [menu, setMenu] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const grantNotice = useId()
  const impact = approvalImpact(a.actionKind, en) ?? a.actionKind
  const actionText = (a.actionSummary ?? '').trim() || a.actionKind
  const reasonText = (a.reason ?? '').trim()
  const showReason = reasonText !== '' && reasonText !== (a.actionSummary ?? '').trim()
  const risk = riskInfo(a.actionKind, en)
  // Projected facts only; raw canonicalInput stays in the escaped disclosure below.
  const facts = approvalFacts(a, profile, en)
  const duration = ageLabel(a.requestedAt, now, en)
  const once = batchApproveOption(a), deny = batchDenyOption(a)
  // Keep provider-specific choices available. Never invent an option the provider didn't offer.
  const other = a.options.filter(o => o !== once && o !== deny && o.label && o.optionId &&
    (o.optionId !== 'core.deny' || o.kind === 'deny') && (o.optionId !== 'core.allow_once' || o.kind === 'allow_once') &&
    a.options.filter(opt => opt.optionId === o.optionId).length === 1)
  const choose = (fn: () => void) => { setMenu(false); toggle.current?.focus(); fn() }
  return <article className="ln-review-item" data-risk={risk.level}>
    <header>
      <span className="ln-review-risk" data-risk={risk.level}>{risk.label}</span>
      {facts.map(fact => <span key={fact.key} data-approval-fact={fact.key}>{fact.label}{en ? ': ' : '：'}{fact.value}</span>)}
    </header>
    <h3 dir="auto" data-approval-fact="action">{actionText}</h3>
    <div className="ln-review-byline"><span>{agent}</span>{duration && <><span aria-hidden="true">·</span>
      <time dateTime={a.requestedAt} title={a.requestedAt}>{duration}</time></>}</div>
    {showReason && <p className="ln-review-reason" dir="auto">{a.reason}</p>}
    <button type="button" className="ln-review-disclosure" aria-expanded={details}
      onClick={() => setDetails(!details)}>
      <Icon name={details ? 'down' : 'right'} size={13}/>{en ? 'Exactly what will run' : '查看将执行的具体内容'}</button>
    {details && <Inputs input={a.canonicalInput} en={en}/>}
    <div onKeyDown={e => {
      if (menu && e.key === 'Escape') { e.stopPropagation(); setMenu(false); toggle.current?.focus() }
    }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false) }}>
      <div className="ln-review-actions">
        <button type="button" className="is-primary" disabled={busy || !once} title={once?.consequence}
          onClick={() => once && onResolve(a.id, once.optionId)}>{en ? 'Allow once' : '允许本次'}</button>
        <button type="button" disabled={busy || !deny} title={deny?.consequence}
          onClick={() => deny && onResolve(a.id, deny.optionId)}>{en ? 'Reject once' : '拒绝本次'}</button>
        <button type="button" className="ln-review-more" ref={toggle} disabled={busy}
          aria-label={en ? 'More approval options' : '更多审核选项'} aria-expanded={menu} onClick={() => setMenu(!menu)}>▾</button>
      </div>
      {menu && <div className="ln-review-menu">
        <small>{en ? 'Pending requests of this kind' : '队列中的同类操作'}</small>
        <button type="button" disabled={busy || !counts.approve} onClick={() => choose(() => onBatch('approve', a.actionKind))}>
          {en ? `Approve all “${impact}” (${counts.approve})` : `同意当前全部「${impact}」(${counts.approve} 项)`}</button>
        <button type="button" disabled={busy || !counts.reject} onClick={() => choose(() => onBatch('reject', a.actionKind))}>
          {en ? `Reject all “${impact}” (${counts.reject})` : `拒绝当前全部「${impact}」(${counts.reject} 项)`}</button>
        {onGrant && once && <><small id={grantNotice}>{en ? 'Allow this kind now and automatically in this conversation, for all targets' : '同意当前同类请求；本对话后续同类操作自动放行（所有对象）'}</small>
          <button type="button" disabled={busy} aria-describedby={grantNotice} onClick={() => choose(() => onGrant(a, 'session'))}>
            {en ? `Allow “${impact}” this session` : `本会话始终允许「${impact}」`}</button>
          <button type="button" disabled={busy} aria-describedby={grantNotice} onClick={() => choose(() => onGrant(a, '24h'))}>
            {en ? `Allow “${impact}” for 24 hours` : `24 小时内允许「${impact}」`}</button></>}
        {other.length > 0 && <><small>{en ? 'Provider options' : '运行时提供的选项'}</small>
          {other.map(o => <button type="button" key={o.optionId} disabled={busy} title={o.consequence}
            onClick={() => choose(() => onResolve(a.id, o.optionId))}>{o.label}</button>)}</>}
      </div>}
    </div>
  </article>
}

export function ApprovalDrawerPanel(props: Actions & {
  approvals: readonly ActionApprovalView[]; agents: readonly AgentProfile[]; busy: boolean
  grants?: readonly ApprovalGrant[]; onRevoke?: (grant: ApprovalGrant) => void
  grantsError?: string | null; onReloadGrants?: () => void
}): React.JSX.Element {
  const en = useInterfaceLanguage() === 'en'
  const pending = props.approvals.filter(a => a.status === 'pending')
  const [now, setNow] = useState(Date.now)
  const ticking = pending.length > 0 || !!props.grants?.length
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [ticking])
  const activeGrants = (props.grants ?? []).filter(g => g.expiresAt === null || g.expiresAt * 1000 > now)
  const agentProfiles = new Map(props.agents.map(a => [a.agentId, a]))
  const approve = new Set(decisionsForApprovals(props.approvals, 'approve').map(d => d.approvalId))
  const reject = new Set(decisionsForApprovals(props.approvals, 'reject').map(d => d.approvalId))
  const byKind = new Map<string, { approve: number; reject: number }>()
  const seen = new Set<string>(), duplicates = new Set<string>()
  for (const a of props.approvals) { if (seen.has(a.id)) duplicates.add(a.id); seen.add(a.id) }
  for (const a of pending) {
    const counts = byKind.get(a.actionKind) ?? { approve: 0, reject: 0 }
    if (approve.has(a.id)) counts.approve++
    if (reject.has(a.id)) counts.reject++
    byKind.set(a.actionKind, counts)
  }
  return <section className="ln-review-drawer" aria-label={en ? 'Approval queue' : '审核队列'} aria-busy={props.busy}>
    <div className="ln-review-toolbar"><span>{en ? `${pending.length} pending` : `共 ${pending.length} 项待审核`}</span>
      {pending.length > 0 && <div className="ln-review-toolbar-actions">
        <button type="button" className="ln-batch-reject" disabled={props.busy || !reject.size} onClick={() => props.onBatch('reject')}>
          {en ? 'Reject all' : '全部拒绝'}</button>
        <button type="button" className="ln-batch-approve" disabled={props.busy || !approve.size} onClick={() => props.onBatch('approve')}>
          {en ? `Approve all (${approve.size})` : `全部同意 (${approve.size})`}</button>
      </div>}</div>
    {activeGrants.length > 0 && <details className="ln-review-grants"><summary>
      {en ? `Active passes (${activeGrants.length})` : `生效中的通行证 (${activeGrants.length})`}</summary>
      {activeGrants.map(g => <div key={g.id}><span title={g.target ?? undefined}>{approvalImpact(g.actionKind, en) ?? g.actionKind}
        {' · '}{g.scope === 'session' ? (en ? 'This session' : '本会话') : g.scope === '24h' ? (en ? '24 hours' : '24 小时') : (en ? 'Always' : '始终')}
        <small>{g.target === null ? (en ? 'All targets' : '所有对象') : g.target.slice(0, 12)}</small></span>
        <button type="button" disabled={props.busy || !props.onRevoke} onClick={() => props.onRevoke?.(g)}>{en ? 'Revoke' : '撤销'}</button></div>)}
    </details>}
    {props.grantsError && <p className="ln-review-grant-error" role="status">{props.grantsError}{' '}
      {props.onReloadGrants && <button type="button" onClick={props.onReloadGrants}>{en ? 'Retry' : '重试'}</button>}</p>}
    {pending.length > 0 ? <div className="ln-review-stack">{pending.map((a, index) => <ApprovalItem
      key={JSON.stringify([a.id, a.version, duplicates.has(a.id) ? index : null])} a={a} en={en}
      agent={agentProfiles.get(a.agentId)?.displayName || a.agentId} profile={agentProfiles.get(a.agentId)} now={now} counts={byKind.get(a.actionKind)!}
      busy={props.busy || !a.id || duplicates.has(a.id) || !Number.isSafeInteger(a.version) || a.version < 1}
      onResolve={props.onResolve} onBatch={props.onBatch} onGrant={props.onGrant}/>)}</div>
      : <p className="ln-review-clear"><Icon name="check"/>{en ? 'No requests waiting.' : '没有待审核的请求。'}</p>}
  </section>
}
