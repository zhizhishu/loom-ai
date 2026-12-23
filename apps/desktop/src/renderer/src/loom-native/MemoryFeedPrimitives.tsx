import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { AgentProfile, HearthReviewItem, MemoryDistillRunView, MemoryDistillStatusView, MemoryKind, MemoryRecord } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'
import { kindLabel } from '../memory-presentation'
import { Avatar } from './Avatar'
import { SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { formatMemoryRelativeTime } from './memory-feed-model'
import { isUnassignedMemory, memoryOwnerId } from './memory-ownership'
import './memory-native.css'

const kinds = ['preference', 'agreement', 'lesson'] as const
const tooLong = (body: string) => new TextEncoder().encode(body.trim()).length > 2048

function LengthWarning() {
  return <p role="alert" className="ln-form-message is-error"><UiText zh="正文过长，请精简到 2,048 字节以内。" /></p>
}

function quickKeys(event: KeyboardEvent<HTMLTextAreaElement>, save: () => void, cancel?: () => void) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) {
    if (event.key === 'Escape') event.stopPropagation()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) save()
  } else if (event.key === 'Escape' && cancel) {
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }
}

// Block repeated keyboard/pointer events before React has painted the disabled controls.
function usePendingAction() {
  const lock = useRef(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  async function run(action: () => unknown) {
    if (lock.current) return
    lock.current = true
    setPending(true)
    setFailed(false)
    try { await action() }
    catch { setFailed(true) }
    finally { lock.current = false; setPending(false) }
  }
  return { run, pending, lock, failed }
}

function ActionError() {
  return <p role="alert" className="ln-form-message is-error"><UiText zh="操作未完成，请刷新核对。" /></p>
}

function ActionGlyph({ trash = false }: { trash?: boolean }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {trash ? <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7" /></>
      : <><path d="m14.5 5.5 4 4M4 20l4.5-1 12-12a2.8 2.8 0 0 0-4-4l-12 12Z" /></>}
  </svg>
}

function assistantLabel(agent: AgentProfile | undefined, id: string | null, agents: readonly AgentProfile[]) {
  if (!agent) return id || uiAttribute('归属待核对')
  return agents.some(other => other.agentId !== agent.agentId && other.displayName === agent.displayName)
    ? `${agent.displayName} (${agent.agentId})` : agent.displayName
}

const countIsValid = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const validStatus = (s: MemoryDistillStatusView | null | undefined): s is MemoryDistillStatusView =>
  !!s && typeof s.enabled === 'boolean' && typeof s.autoApply === 'boolean'
    && countIsValid(s.lastProposedCount) && countIsValid(s.lastAppliedCount)
    && (s.lastRunAt === null || typeof s.lastRunAt === 'string') && (s.lastError === null || typeof s.lastError === 'string')

export function MemoryDistillBar({ client, disabled, onRefresh, globalHint }: {
  client: Pick<ThreadClient, 'request'>; disabled: boolean; onRefresh(): Promise<unknown>; globalHint?: boolean
}) {
  useInterfaceLanguage()
  const [status, setStatus] = useState<MemoryDistillStatusView | null>(null)
  const [notice, setNotice] = useState('')
  const [needsRead, setNeedsRead] = useState(false)
  const epoch = useRef(0)
  const action = usePendingAction()
  useEffect(() => {
    const ticket = ++epoch.current
    setStatus(null); setNotice(''); setNeedsRead(false)
    // An older bridge may omit this RPC or return an empty placeholder.
    void (async () => {
      try {
        const current = await client.request<MemoryDistillStatusView>('memory.distill.get', {})
        if (ticket === epoch.current && validStatus(current)) setStatus(current)
      } catch { /* optional on older hosts */ }
    })()
    return () => { epoch.current++ }
  }, [client])
  if (!status) return null
  const busy = disabled || action.pending
  const change = (kind: 'get' | 'set' | 'run', next?: { enabled: boolean; autoApply: boolean }) => void action.run(async () => {
    const ticket = epoch.current
    setNotice('')
    try {
      if (kind === 'run') {
        const result = await client.request<MemoryDistillRunView>('memory.distill.run', {})
        if (ticket !== epoch.current) return
        if (!validStatus(result?.status) || !countIsValid(result.proposedCount) || !countIsValid(result.appliedCount)) throw new Error()
        setStatus(result.status)
        setNotice(result.status.lastError || (result.appliedCount ? uiAttribute('已提炼 {0} 条新候选，直接记住 {1} 条', result.proposedCount, result.appliedCount)
          : result.proposedCount ? uiAttribute('已提炼 {0} 条新候选', result.proposedCount) : uiAttribute('最近对话没有新的偏好可记')))
      } else {
        const current = kind === 'set'
          ? await client.request<MemoryDistillStatusView>('memory.distill.set', next)
          : await client.request<MemoryDistillStatusView>('memory.distill.get', {})
        if (ticket !== epoch.current) return
        if (!validStatus(current) || (next && (current.enabled !== next.enabled || current.autoApply !== next.autoApply))) throw new Error()
        setStatus(current); setNeedsRead(false)
      }
    } catch {
      if (ticket === epoch.current) { setNeedsRead(true); setNotice(uiAttribute('暂时无法确认提炼状态，请刷新核对。')) }
      return
    }
    if (kind !== 'set') {
      try { await onRefresh() } catch { /* The list shows its own read-only retry. */ }
    }
  })
  return <section className="ln-mem-distill-bar" aria-label={uiAttribute('从对话自动提炼')}>
    <div><strong><UiText zh="从对话自动提炼" /></strong><p><UiText zh="聊完自动挑出值得长期记住的偏好与约定" />
      {globalHint && <> · <UiText zh="适用于所有助手" /></>}</p>
      {status.enabled && !status.autoApply && <p><UiText zh="提议会先等你确认。如果提议仍有效，且你在同一项目目录的另一段对话中向同一助手说了相同的原话，助手才可能自动记住。" /></p>}</div>
    <div className="ln-mem-distill-actions">
      <button type="button" role="switch" aria-label={uiAttribute('从对话自动提炼')} aria-checked={status.enabled}
        data-testid="memory-distill-toggle" className="ln-mem-switch" disabled={busy || needsRead}
        onClick={() => change('set', { enabled: !status.enabled, autoApply: status.autoApply })}><span /></button>
      {status.enabled && <div className="ln-mem-distill-mode" role="group" aria-label={uiAttribute('提炼方式')} data-testid="memory-distill-mode">
        {([false, true] as const).map(mode => <button type="button" key={String(mode)} aria-pressed={mode === status.autoApply}
          disabled={busy || needsRead} onClick={() => { if (mode !== status.autoApply) change('set', { enabled: true, autoApply: mode }) }}>
          {mode ? <UiText zh="直接记住" /> : <UiText zh="先让我确认" />}</button>)}</div>}
      <button type="button" className="ln-action" data-testid="memory-distill-run" disabled={busy || needsRead || !status.enabled}
        onClick={() => change('run')}><UiText zh="立即提炼" /></button>
      {needsRead && <button type="button" className="ln-action" disabled={busy} onClick={() => change('get')}><UiText zh="刷新" /></button>}
    </div>
    {(notice || status.lastError) && <p role="status">{notice || status.lastError}</p>}
  </section>
}

export interface MemorySuggestionsBannerProps {
  items: readonly HearthReviewItem[]
  agents: readonly AgentProfile[]
  busyId: string | null
  error?: string | null
  needsRefresh?: boolean
  onApprove(item: HearthReviewItem, editedBody?: string): Promise<void> | void
  onReject(item: HearthReviewItem): Promise<void> | void
  onRefresh?(): Promise<void> | void
}

export function MemorySuggestionsBanner({ items, agents, busyId, error, needsRefresh, onApprove, onReject, onRefresh }: MemorySuggestionsBannerProps) {
  useInterfaceLanguage()
  const action = usePendingAction()
  const busy = busyId !== null || action.pending
  if (items.length === 0 && !error && !needsRefresh) return null
  return <section className="ln-mem-suggestions" data-testid="memory-suggestions-banner" aria-label={uiAttribute('助手提议记住')}>
    <header className="ln-mem-suggestions-head"><div>
      <h3><UiText zh="助手提议记住" /> <span className="ln-mem-count">{items.length}</span></h3>
      <p><UiText zh="点记住，会存进提议助手的长期记忆。" /></p>
    </div>{(needsRefresh || error) && onRefresh && <button type="button" className="ln-action" disabled={busy}
      onClick={() => void action.run(onRefresh)}><Icon name="refresh" size={14} /><UiText zh="刷新" /></button>}</header>
    {error ? <p className="ln-form-message is-error" role="alert">{error}</p> : action.failed && <ActionError />}
    {items.map(item => <SuggestionRow key={item.reviewItemId} item={item} agents={agents} disabled={busy || Boolean(needsRefresh)}
      onApprove={(source, body) => action.run(() => body === undefined ? onApprove(source) : onApprove(source, body))}
      onReject={source => action.run(() => onReject(source))} />)}
  </section>
}

function SuggestionRow({ item, agents, disabled, onApprove, onReject }: Pick<MemorySuggestionsBannerProps, 'agents' | 'onApprove' | 'onReject'> & {
  item: HearthReviewItem; disabled: boolean
}) {
  const [edit, setEdit] = useState<{ source: HearthReviewItem; body: string } | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const source = agents.find(agent => agent.agentId === item.sourceAgentId)
  const name = assistantLabel(source, item.sourceAgentId, agents)
  const id = item.reviewItemId
  const over = edit !== null && tooLong(edit.body)
  const staleEdit = edit !== null && (edit.source.version !== item.version || edit.source.sourceAgentId !== item.sourceAgentId)
  const sourceUnavailable = !source || Boolean(source.removedAt) || (item.requestedAction === 'add' && item.stale)
  const approveDisabled = disabled || sourceUnavailable || item.stale || item.status !== 'pending'
  const canSave = !approveDisabled && !staleEdit && !over && Boolean(edit?.body.trim())
  const cancel = () => {
    if (disabled) return
    setEdit(null)
    requestAnimationFrame(() => editButton.current?.focus())
  }
  const save = () => { if (edit && canSave) void onApprove(edit.source, edit.body.trim()) }
  return <article className="ln-mem-suggestion-row" data-testid={`memory-suggestion-${id}`}>
    <div className="ln-mem-suggestion-content">
      <div className="ln-mem-card-meta"><span className="ln-mem-owner"><Avatar agent={source} name={name} size={20} />{name}</span><UiText zh="提议记住" />
        {item.candidateKind && <span className="ln-mem-kind">{kindLabel(item.candidateKind)}</span>}
        {sourceUnavailable ? <span className="ln-mem-tag"><UiText zh="提议来源不可用，不能记住，但可以忽略。" /></span>
          : (item.stale || staleEdit) && <span className="ln-mem-tag"><UiText zh="基准已变化" /></span>}
      </div>
      {edit ? <><textarea className="ln-mem-inline-input" aria-label={uiAttribute('编辑提议内容')} autoFocus rows={3}
        disabled={disabled || sourceUnavailable} value={edit.body} aria-invalid={over || undefined}
        onChange={event => setEdit({ ...edit, body: event.target.value })} onKeyDown={event => quickKeys(event, save, cancel)} />
        {over && <LengthWarning />}</> : <p className="ln-mem-card-body">{item.candidateBody}</p>}
    </div>
    <div className="ln-mem-suggestion-actions">{edit ? <>
      <button type="button" className="ln-action" disabled={disabled} onClick={cancel}><UiText zh="取消" /></button>
      <button type="button" className="ln-action is-primary" data-testid={`memory-suggestion-accept-${id}`}
        disabled={!canSave} onClick={save}><UiText zh="记住" /></button>
    </> : <>
      <button type="button" className="ln-action is-primary" data-testid={`memory-suggestion-accept-${id}`}
        disabled={approveDisabled || !item.candidateBody?.trim()} onClick={() => void onApprove(item)}><Icon name="check" size={14} /><UiText zh="记住" /></button>
      <button type="button" ref={editButton} className="ln-action" data-testid={`memory-suggestion-edit-${id}`}
        disabled={approveDisabled} onClick={() => setEdit({ source: item, body: item.candidateBody ?? '' })}><ActionGlyph /><UiText zh="修改" /></button>
    </>}
      {(!edit || sourceUnavailable) && <button type="button" className="ln-action" data-testid={`memory-suggestion-reject-${id}`}
        disabled={disabled || item.status !== 'pending'} onClick={() => void onReject(item)}><Icon name="close" size={14} /><UiText zh="忽略" /></button>}
    </div>
  </article>
}

export interface MemoryFeedCardProps {
  memory: MemoryRecord
  agents: readonly AgentProfile[]
  showOwner?: boolean
  unassigned?: boolean
  busy?: boolean
  testIdPrefix?: 'memory' | 'bot-memory'
  assignmentSlot?: ReactNode
  onSaveRevise?(memory: MemoryRecord, nextBody: string): Promise<boolean | void>
  onOpenReviseModal?(memory: MemoryRecord): void
  onToggleLifecycle?(memory: MemoryRecord): void
  onForget(memory: MemoryRecord, trigger: HTMLButtonElement): void
  onAssign?(memory: MemoryRecord, trigger: HTMLButtonElement): void
}

export function MemoryFeedCard({ memory, agents, showOwner, unassigned = isUnassignedMemory(memory), busy,
  testIdPrefix: prefix = 'memory', assignmentSlot, onSaveRevise, onOpenReviseModal, onToggleLifecycle, onForget, onAssign }: MemoryFeedCardProps) {
  const language = useInterfaceLanguage()
  const [edit, setEdit] = useState<{ source: MemoryRecord; body: string } | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const action = usePendingAction()
  const disabled = Boolean(busy) || action.pending
  const { id, lifecycle } = memory
  const ownerId = memoryOwnerId(memory)
  const owner = agents.find(agent => agent.agentId === ownerId)
  const ownerName = assistantLabel(owner, ownerId, agents)
  const over = edit !== null && tooLong(edit.body)
  const changed = edit !== null && edit.body.trim() !== (edit.source.currentBody ?? '').trim()
  const stale = edit !== null && (edit.source.id !== id || edit.source.version !== memory.version)
  const canSave = Boolean(edit?.body.trim()) && changed && !disabled && !over && !stale
  const closeEdit = () => {
    setEdit(null)
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }))
  }
  const save = () => {
    if (!edit || !canSave || !onSaveRevise) return
    void action.run(async () => {
      if (await onSaveRevise(edit.source, edit.body.trim()) !== false) closeEdit()
    })
  }
  if (lifecycle === 'forgotten') return null
  return <article className="ln-mem-card" data-testid={`${prefix}-row-${id}`} data-memory-id={id} data-lifecycle={lifecycle}>
    {edit ? <>
      <textarea autoFocus rows={4} className="ln-mem-inline-input" aria-label={uiAttribute('记忆正文')}
        disabled={disabled} value={edit.body} aria-invalid={over || undefined} onChange={event => setEdit({ ...edit, body: event.target.value })}
        onKeyDown={event => quickKeys(event, save, () => { if (!disabled) closeEdit() })} />
      {over && <LengthWarning />}
      {stale && <p role="status"><UiText zh="记忆版本或归属已变化，请先刷新再确认。" /></p>}
      {action.failed && <ActionError />}
    </> : <p className="ln-mem-card-body">{memory.currentBody ?? uiAttribute('正文已清除')}</p>}
    <footer className="ln-mem-card-foot">
      <div className="ln-mem-card-meta">
        {showOwner && (unassigned ? <span className="ln-mem-tag is-unassigned"><UiText zh="待分配" /></span>
          : <span className="ln-mem-owner"><Avatar agent={owner} name={ownerName} size={20} />{ownerName}</span>)}
        {memory.kind && <span className="ln-mem-kind">{kindLabel(memory.kind)}</span>}
        <time dateTime={memory.updatedAt}>{formatMemoryRelativeTime(memory.updatedAt, language)}</time>
        {lifecycle === 'retired' && <span className="ln-mem-tag"><UiText zh="已停止" /></span>}
      </div>
      {edit ? <div className="ln-mem-inline-actions">
        {onOpenReviseModal && !changed && !stale && <button type="button" className="ln-action" aria-label={uiAttribute('放大编辑')}
          title={uiAttribute('放大编辑')} disabled={disabled} onClick={() => { setEdit(null); onOpenReviseModal(edit.source) }}><Icon name="expand" size={14} /></button>}
        <button type="button" className="ln-action" disabled={disabled} onClick={closeEdit}><UiText zh="取消" /></button>
        <button type="button" className="ln-action is-primary" disabled={!canSave} onClick={save}
          data-testid={`${prefix}-inline-save-${id}`}><UiText zh="保存" /></button>
      </div> : !assignmentSlot && <div className="ln-mem-card-actions">
        {unassigned ? onAssign && <button type="button" className="ln-action is-primary" data-testid={`${prefix}-assign-${id}`} disabled={disabled}
          onClick={event => onAssign(memory, event.currentTarget)}><UiText zh="交给某个助手" /></button> : <>
          {memory.currentRevisionId && (onSaveRevise || onOpenReviseModal) && <button type="button" ref={editButton}
            className="ln-action" title={uiAttribute('编辑')} aria-label={uiAttribute('编辑')} disabled={disabled}
            data-testid={`${prefix}-revise-${id}`} data-memory-revise={prefix === 'memory' ? '' : undefined}
            onClick={() => onSaveRevise ? setEdit({ source: memory, body: memory.currentBody ?? '' }) : onOpenReviseModal?.(memory)}><ActionGlyph /></button>}
          {onToggleLifecycle && (lifecycle === 'active' || (lifecycle === 'retired' && memory.outgoingSuccessorIds.length === 0)) &&
            <button type="button" className="ln-action" data-testid={`${prefix}-${lifecycle === 'active' ? 'retire' : 'reactivate'}-${id}`}
              disabled={disabled} onClick={() => onToggleLifecycle(memory)}>{lifecycle === 'active' ? <UiText zh="停止沿用" /> : <UiText zh="重新沿用" />}</button>}
        </>}
        <button type="button" className="ln-action is-danger" disabled={disabled} aria-label={uiAttribute('永久遗忘')} title={uiAttribute('永久遗忘')}
          data-testid={`${prefix}-forget-${id}`} onClick={event => onForget(memory, event.currentTarget)}><ActionGlyph trash /></button>
      </div>}
    </footer>
    {assignmentSlot}
  </article>
}

export interface MemoryQuickCreateDialogProps {
  open: boolean
  agents?: readonly AgentProfile[]
  initialAgentId?: string | null
  memory?: MemoryRecord | null
  testIdPrefix?: 'memory' | 'bot-memory'
  theme?: 'day' | 'night'
  busy?: boolean
  error?: string | null
  onClose(): void
  onSave(draft: { agentId: string; kind: MemoryKind; body: string }): Promise<void | boolean> | void | boolean
}

export function MemoryQuickCreateDialog(props: MemoryQuickCreateDialogProps) {
  // Unmount the form between opens; don't reset a typed draft on a routine list refresh.
  return props.open ? <QuickCreateForm key={props.memory?.id ?? 'create'} {...props} /> : null
}

function QuickCreateForm({ agents, initialAgentId, memory, testIdPrefix: prefix = 'memory', busy, theme, error, onSave, onClose }: MemoryQuickCreateDialogProps) {
  useInterfaceLanguage()
  const choices = agents?.filter(agent => !agent.removedAt)
  const [agentId, setAgentId] = useState(() => memory ? (memoryOwnerId(memory) ?? initialAgentId ?? '')
    : choices ? (choices.find(agent => agent.agentId === initialAgentId) ?? choices.find(agent => agent.isBuiltinPiPrimary) ?? choices[0])?.agentId ?? ''
    : initialAgentId ?? '')
  const [kind, setKind] = useState<MemoryKind>(memory?.kind ?? 'preference')
  const [body, setBody] = useState(memory?.currentBody ?? '')
  const input = useRef<HTMLTextAreaElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const action = usePendingAction()
  const disabled = Boolean(busy) || action.pending
  const over = tooLong(body)
  const agentValid = memory || (choices ? choices.some(agent => agent.agentId === agentId) : Boolean(agentId))
  const canSave = !disabled && !over && agentValid && Boolean(body.trim()) && (!memory || body.trim() !== (memory.currentBody ?? '').trim())
  const save = () => {
    if (canSave) void action.run(() => onSave({ agentId, kind, body: body.trim() }))
  }
  const close = () => { if (!busy && !action.lock.current) onClose() }
  return <SurfaceDialog open theme={theme} className="memory-editor-dialog ln-mem-create-dialog"
    title={memory ? uiAttribute('修订记忆') : uiAttribute('记一条')} onClose={close}
    onOpenAutoFocus={event => {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      event.preventDefault()
      input.current?.focus()
    }}
    onCloseAutoFocus={event => {
      if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus({ preventScroll: true }) }
    }}>
    <form className="ln-mem-create-form" onSubmit={event => { event.preventDefault(); save() }}>
      {!memory && <div className="ln-mem-create-controls">
        {choices && <div className="ln-mem-agent-picker">
          <span><UiText zh="交给哪位助手" /></span>
          {choices.length > 6 ? <select aria-label={uiAttribute('交给哪位助手')} disabled={disabled} value={agentId} onChange={event => setAgentId(event.target.value)}>
            {!choices.some(agent => agent.agentId === agentId) && <option value="" />}
            {choices.map(agent => <option key={agent.agentId} data-memory-choice-value={agent.agentId} value={agent.agentId}>{assistantLabel(agent, agent.agentId, choices)}</option>)}
          </select> : <div className="ln-mem-agent-pills" role="group" aria-label={uiAttribute('交给哪位助手')}>
            {choices.map(agent => <button key={agent.agentId} type="button" className={`ln-mem-owner-pill${agent.agentId === agentId ? ' is-selected' : ''}`}
              aria-pressed={agent.agentId === agentId} data-memory-choice-value={agent.agentId} disabled={disabled} onClick={() => setAgentId(agent.agentId)}>
              <Avatar agent={agent} size={22} /><span>{assistantLabel(agent, agent.agentId, choices)}</span></button>)}
            {choices.length === 0 && <span role="status"><UiText zh="当前没有可选的助手。" /></span>}
          </div>}
        </div>}
        <div className="ln-mem-kind-pills" role="group" aria-label={uiAttribute('类型')}>{kinds.map(value =>
          <button key={value} type="button" disabled={disabled} aria-pressed={kind === value} className={kind === value ? 'is-selected' : ''}
            data-testid={`${prefix}-kind-${value}`} onClick={() => setKind(value)}>{kindLabel(value)}</button>)}</div>
      </div>}
      <textarea id={`${prefix}-body-input`} className="ln-mem-inline-input" ref={input} rows={6}
        aria-label={uiAttribute('记忆正文')} placeholder={uiAttribute('例如：每次汇报先给结论和下一步建议，代码标识与命令保持原文…')}
        disabled={disabled} aria-invalid={over || undefined} value={body} onChange={event => setBody(event.target.value)}
        onKeyDown={event => quickKeys(event, save)} />
      {over && <LengthWarning />}
      {error ? <p className="ln-form-message is-error" role="alert">{error}</p> : action.failed && <ActionError />}
      <footer className="ln-mem-create-footer">
        <button type="button" className="ln-action" disabled={disabled} onClick={close}><UiText zh="取消" /></button>
        <button type="submit" className="ln-action is-primary" data-testid={`${prefix}-save`} disabled={!canSave}>
          {memory ? <UiText zh="保存修订" /> : <UiText zh="保存记忆" />}</button>
      </footer>
    </form>
  </SurfaceDialog>
}
