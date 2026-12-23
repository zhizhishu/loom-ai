// Agent-scoped, single-column memory feed. The Host owns all reads and versioned writes.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { AgentProfile, AssignMemoryCommand, HearthReviewItem, MemoryKind, MemoryLibraryView, MemoryRecord, StoredCommandResult } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { ThreadClientProvider, useOptionalThreadClient } from '../camp-client'
import { newCommandId } from '../../../shared/command-id'
import { presentErrorMessage, readErrorMessage } from '../error-message'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'
import { ConfirmDialog, FormMessage } from './Controls'
import { Icon } from './icons'
import { MemoryDistillBar, MemoryFeedCard, MemoryQuickCreateDialog, MemorySuggestionsBanner } from './MemoryFeedPrimitives'
import { filterMemoryFeed, resolveSubmissionRetrievalKeys, suggestionCommand, suggestionSettled, type SuggestionAction, type MemoryLifecycleFilter } from './memory-feed-model'
import {
  isUnassignedMemory,
  memoryAssignmentRequest,
  memoryAssignmentRetryRequest,
  memoryAssignmentUnresolved,
  memoryOwnerId
} from './memory-ownership'
import './memory-native.css'

export { suggestedRetrievalKeys } from './memory-feed-model'
export type BotMemoryFilter = MemoryLifecycleFilter

export interface BotMemorySections {
  /** 这个 Bot 独立拥有的记忆（含 relationship 中本方发起的记录）。 */
  own: MemoryRecord[]
  /** 任何助手都读不到、只能由用户显式 memory.assign 的旧共享记忆。 */
  unassigned: MemoryRecord[]
}

function botMemoryKindLabel(kind: MemoryKind | null): string {
  return kind === 'preference' ? uiAttribute('偏好') : kind === 'agreement' ? uiAttribute('约定') : kind === 'lesson' ? uiAttribute('经验') : '—'
}

export function botMemorySections(
  memories: readonly MemoryRecord[],
  agent: AgentProfile,
  filter: BotMemoryFilter = 'all',
  search = ''
): BotMemorySections {
  const options = { lifecycle: filter, search, kindLabel: botMemoryKindLabel }
  return {
    own: filterMemoryFeed(memories, [agent], { ...options, owner: `agent:${agent.agentId}` }),
    unassigned: filterMemoryFeed(memories, [agent], { ...options, owner: 'unassigned' })
  }
}

class MemoryCommandRejected extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'MemoryCommandRejected'
  }
}

/** 与共享记忆页同一口径：只有 Core 明确的 rejected 才算没写，accepted 不当作失败。 */
function assertApplied(result: StoredCommandResult): void {
  if (result.status !== 'rejected') return
  const message = typeof result.payload.message === 'string' ? result.payload.message : result.code
  throw new MemoryCommandRejected(result.code, message)
}

function isMemoryConflict(code: string): boolean {
  return code === 'memory.version_conflict'
    || code === 'memory.revision_conflict'
    || code === 'memory.lifecycle_conflict'
    || code === 'memory.review_version_conflict'
    || code === 'memory.review_stale'
}

function botMemoryErrorMessage(cause: unknown): string {
  return uiAttribute(presentErrorMessage(readErrorMessage(cause)))
}

type BotMemoryEditor = { kind: 'create' } | { kind: 'revise'; memory: MemoryRecord } | null

function memoryTheme(): 'day' | 'night' {
  if (typeof document === 'undefined') return 'day'
  const shellTheme = document.querySelector<HTMLElement>('.ln-app')?.getAttribute('data-theme')
    ?? document.querySelector<HTMLElement>('.ln-portal[data-theme]')?.getAttribute('data-theme')
    ?? document.documentElement.dataset.theme
  return shellTheme === 'night' ? 'night' : 'day'
}

/** Local composition of Controls.ConfirmDialog for the non-nested mount. Radix portals into a
 *  host-owned div so the existing BotMemoryTab test contract (host-scoped text/testid) stays real
 *  instead of becoming a hidden duplicate. A real journaled dialog inside AssistantStudio uses
 *  Controls.ConfirmDialog on document.body because the outer surface dialog has transform/clip. */
function MemoryForgetConfirmDialog({
  memory,
  busy,
  theme,
  error,
  container,
  onCancel,
  onConfirm
}: {
  memory: MemoryRecord
  busy: boolean
  theme: 'day' | 'night'
  error?: string
  container: HTMLElement | undefined
  onCancel(): void
  onConfirm(): void
}): React.JSX.Element {
  const restoreFocus = useRef<HTMLElement | null>(null)
  return <Dialog.Root open onOpenChange={next => { if (!next && !busy) onCancel() }}>
    <Dialog.Portal container={container}>
      <Dialog.Overlay className="ln-modal-backdrop ln-confirm-backdrop memory-forget-backdrop" />
      <Dialog.Content
        className="ln-surface-dialog ln-confirm-dialog ln-unsaved-notice memory-forget-confirm"
        role="alertdialog"
        data-theme={theme}
        aria-busy={busy}
        onOpenAutoFocus={() => { restoreFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
        onCloseAutoFocus={() => { if (restoreFocus.current?.isConnected) restoreFocus.current.focus({ preventScroll: true }) }}
      >
        <Dialog.Title>{uiAttribute('永久遗忘这条记忆？')}</Dialog.Title>
        <Dialog.Description>{uiAttribute('将清除正文、检索词与受控候选内容，且无法恢复。')}</Dialog.Description>
        {error && <p className="memory-forget-error" role="alert">{error}</p>}
        <div className="ln-confirm-actions">
          <button type="button" className="ln-action" data-testid={`bot-memory-cancel-forget-${memory.id}`} disabled={busy} onClick={onCancel}>{uiAttribute('取消')}</button>
          <button type="button" className="ln-action is-danger" data-testid={`bot-memory-confirm-forget-${memory.id}`} disabled={busy} onClick={onConfirm}>{busy ? uiAttribute('正在遗忘…') : uiAttribute('永久遗忘')}</button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

type BotMemoryProps = { environment: BusinessEnvironment; agent: AgentProfile }

export function BotMemoryTab(props: BotMemoryProps) {
  const client = props.environment.client
  const [session, setSession] = useState({ client, key: 0 })
  if (session.client !== client) { setSession({ client, key: session.key + 1 }); return null }
  return <BotMemoryFeed key={JSON.stringify([session.key, props.agent.agentId])} {...props} />
}

function BotMemoryFeed({ environment, agent }: BotMemoryProps) {
  const language = useInterfaceLanguage()
  const generation = useRef(0)
  const pending = useRef(false)
  const [library, setLibrary] = useState<MemoryLibraryView | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<BotMemoryFilter>('all')
  const [forgetTarget, setForgetTarget] = useState<MemoryRecord | null>(null)
  const [forgetNested, setForgetNested] = useState(false)
  const [forgetContainer, setForgetContainer] = useState<HTMLDivElement | null>(null)
  const forgetTrigger = useRef<HTMLElement | null>(null)
  const [editor, setEditor] = useState<BotMemoryEditor>(null)
  const [needsRead, setNeedsRead] = useState(false)
  const [assignment, setAssignment] = useState<{ memory: MemoryRecord; commandId: string | null; needsRefresh: boolean } | null>(null)
  const client = environment.client
  const theme = memoryTheme()
  const [reviews, setReviews] = useState<HearthReviewItem[]>([])
  const settled = useRef(new Map<string, number>())
  const [reviewError, setReviewError] = useState('')
  const [reviewNeedsRead, setReviewNeedsRead] = useState(false)
  const [reviewRetry, setReviewRetry] = useState<(() => Promise<void>) | null>(null)
  const readSequence = useRef(0)
  const readList = useCallback(async (ticket: number) => {
    const order = ++readSequence.current
    const current = () => ticket === generation.current && order === readSequence.current
    await Promise.all([client.request<MemoryLibraryView>('memory.list').then(next => {
      if (current()) { setLibrary(next); setNeedsRead(false) }
    }), client.request<HearthReviewItem[]>('memory.hearthReviewItems.list').then(next => {
      if (current()) {
        setReviews((Array.isArray(next) ? next : []).filter(i => i.sourceAgentId === agent.agentId && i.status === 'pending'))
        setReviewError(''); setReviewNeedsRead(false)
      }
    }, cause => {
      if (current()) { setReviewError(botMemoryErrorMessage(cause)); setReviewNeedsRead(true) }
    })])
  }, [client, agent.agentId])

  useEffect(() => {
    const ticket = ++generation.current
    pending.current = false
    setLibrary(null); setLoading(true); setBusy(null); setError(''); setMessage('')
    setSearch(''); setFilter('all'); setForgetTarget(null); setAssignment(null)
    setEditor(null); setNeedsRead(false)
    void readList(ticket).catch(cause => {
      if (ticket === generation.current) setError(botMemoryErrorMessage(cause))
    }).finally(() => {
      if (ticket === generation.current) setLoading(false)
    })
    return () => { generation.current++ }
  }, [readList])

  const sections = useMemo(
    () => botMemorySections(library?.memories ?? [], agent, filter, search),
    [agent, filter, language, library, search]
  )

  const refresh = async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    const ticket = generation.current
    setBusy('refresh'); setError(''); setMessage('')
    try {
      await readList(ticket)
    } catch (cause) {
      if (ticket === generation.current) setError(botMemoryErrorMessage(cause))
    } finally {
      if (ticket === generation.current) { pending.current = false; setBusy(null) }
    }
  }

  const mutate = async (
    key: string, write: () => Promise<StoredCommandResult>, onApplied?: () => void
  ): Promise<boolean> => {
    if (pending.current || needsRead || assignment) return false
    pending.current = true
    const ticket = generation.current
    setBusy(key); setError(''); setMessage('')
    try {
      const result = await write()
      assertApplied(result)
      if (ticket !== generation.current) return false
      onApplied?.()
      if (result.status === 'accepted') setMessage(uiAttribute('请求已提交，请刷新列表核对结果。'))
      try {
        await readList(ticket)
      } catch {
        if (ticket === generation.current) {
          setNeedsRead(true)
          setError(uiAttribute('更改已提交，列表刷新失败。请刷新后再操作。'))
        }
      }
      return true
    } catch (cause) {
      if (ticket !== generation.current) return false
      if (cause instanceof MemoryCommandRejected && isMemoryConflict(cause.code)) {
        // Never submit the stale confirmation/draft against a newer record version.
        setForgetTarget(null); setEditor(null)
        setError(uiAttribute('记忆版本或归属已变化，请先刷新再确认。'))
        try { await readList(ticket) } catch { if (ticket === generation.current) setNeedsRead(true) }
      } else {
        setError(botMemoryErrorMessage(cause))
      }
      return false
    } finally {
      if (ticket === generation.current) { pending.current = false; setBusy(null) }
    }
  }

  const review = async (item: HearthReviewItem, action: SuggestionAction, body?: string) => {
    if (pending.current || needsRead || reviewNeedsRead || reviewRetry || assignment || item.status !== 'pending'
        || item.sourceAgentId !== agent.agentId || (action === 'accept' && (item.stale || agent.removedAt))) return
    const method = action === 'accept' ? 'memory.hearthReviewItems.accept' : 'memory.hearthReviewItems.reject'
    const request = { commandId: newCommandId(), command: suggestionCommand(item, body) }
    const ticket = generation.current
    const submit = async () => {
      if (pending.current || ticket !== generation.current) return
      pending.current = true; setBusy(method); setReviewError(''); setMessage('')
      try {
        const receipt = await client.request<StoredCommandResult>(method, request)
        if (ticket !== generation.current) return
        if (receipt?.commandId !== request.commandId) throw new Error()
        assertApplied(receipt)
        if (!suggestionSettled(receipt, request.commandId, item, action)) throw new Error()
        settled.current.set(item.reviewItemId, item.version)
        setReviewRetry(null)
        setMessage(action === 'accept' ? uiAttribute('已记住这条提议') : uiAttribute('已忽略这条提议'))
        try { await readList(ticket) } catch {
          if (ticket === generation.current) { setNeedsRead(true); setError(uiAttribute('更改已提交，列表刷新失败。请刷新后再操作。')) }
        }
      } catch (cause) {
        if (ticket !== generation.current) return
        if (cause instanceof MemoryCommandRejected) {
          setReviewRetry(null); setReviewError(botMemoryErrorMessage(cause))
          if (isMemoryConflict(cause.code)) setReviewNeedsRead(true)
        } else {
          setReviewRetry(() => submit); setReviewError(uiAttribute('提交结果尚未确认。请刷新列表，或重试同一次提交。'))
        }
      } finally {
        if (ticket === generation.current) { pending.current = false; setBusy(null) }
      }
    }
    await submit()
  }

  const lifecycle = (memory: MemoryRecord) => {
    const method = memory.lifecycle === 'active' ? 'memory.retire' : 'memory.reactivate'
    void mutate(method, () => client.request<StoredCommandResult>(method, {
      commandId: newCommandId(), command: { memoryId: memory.id, expectedVersion: memory.version }
    }))
  }

  const forget = (memory: MemoryRecord) => mutate(`memory.forget:${memory.id}`,
    () => client.request<StoredCommandResult>('memory.forget', {
      commandId: newCommandId(), command: { memoryId: memory.id, expectedVersion: memory.version }
    }), () => setForgetTarget(null))

  const openForget = (memory: MemoryRecord, trigger: HTMLElement | null): void => {
    forgetTrigger.current = trigger
    setForgetNested(Boolean(trigger?.closest('.ln-surface-dialog, .app-dialog, [role="dialog"]')))
    setForgetTarget(memory)
    setError('')
    setMessage('')
  }

  const closeForget = (): void => {
    if (forgetTarget !== null && busy === `memory.forget:${forgetTarget.id}`) return
    setForgetTarget(null); setError('')
    window.requestAnimationFrame(() => {
      if (forgetTrigger.current?.isConnected) forgetTrigger.current.focus({ preventScroll: true })
    })
  }

  const openEditor = (memory?: MemoryRecord) => {
    if (pending.current || needsRead || assignment) return
    setError(''); setMessage('')
    setEditor(memory ? { kind: 'revise', memory } : { kind: 'create' })
  }

  const save = (bodyInput: string, kind: MemoryKind, memory?: MemoryRecord): Promise<boolean> => {
    const body = bodyInput.trim()
    if (!body || new TextEncoder().encode(body).length > 2048) return Promise.resolve(false)
    if (memory && (!memory.currentRevisionId || memoryOwnerId(memory) !== agent.agentId)) return Promise.resolve(false)
    const unchanged = memory && body.replace(/\r\n?/g, '\n') === memory.currentBody?.trim().replace(/\r\n?/g, '\n')
    const retrievalKeys = resolveSubmissionRetrievalKeys(body, unchanged ? memory?.currentRetrievalKeys : undefined)
    return mutate(memory ? `memory.revise:${memory.id}` : 'memory.create', () => memory
      ? client.request<StoredCommandResult>('memory.revise', {
          commandId: newCommandId(), command: {
            memoryId: memory.id, expectedVersion: memory.version, baseRevisionId: memory.currentRevisionId,
            body, retrievalKeys, reviewAfter: memory.reviewAfter
          }
        })
      : client.request<StoredCommandResult>('memory.create', {
          commandId: newCommandId(), command: {
            scope: 'companion', companionAgentId: agent.agentId, kind, body, retrievalKeys,
            relationshipAgentIds: [], directedActorAgentId: null, direction: null, reviewAfter: null
          }
        }), () => { setEditor(null); setMessage(uiAttribute('记忆已保存')) })
  }

  // 未分配旧记忆只能交给一个明确的助手，目标就是当前页的 Bot，所以没有第二个选择框。
  const assign = async (retry = false): Promise<void> => {
    const current = assignment
    if (!current || pending.current) return
    if (!retry && current.needsRefresh) return
    let request: { commandId: string; command: AssignMemoryCommand } | null = null
    try {
      request = retry
        ? memoryAssignmentRetryRequest(current.memory, agent.agentId, current.commandId)
        : memoryAssignmentRequest(current.memory, agent.agentId, current.commandId ?? newCommandId())
    } catch (cause) {
      // 归属在打开这一栏之后变过：请求体不再合法，先刷新而不是硬发一条越权的命令。
      setError(botMemoryErrorMessage(cause))
      setAssignment({ ...current, commandId: null, needsRefresh: true })
      return
    }
    if (!request) return
    pending.current = true
    const ticket = generation.current
    setBusy('memory.assign'); setError(''); setMessage('')
    setAssignment({ ...current, commandId: request.commandId })
    try {
      const result = await client.request<StoredCommandResult>('memory.assign', request)
      assertApplied(result)
      if (ticket !== generation.current) return
      if (result.status === 'accepted') {
        setAssignment({ ...current, commandId: request.commandId, needsRefresh: true })
        setMessage(uiAttribute('请求已提交，请刷新列表核对结果。'))
        return
      }
      setAssignment(null); setMessage(uiAttribute('记忆已交给所选助手。'))
      try { await readList(ticket) } catch {
        if (ticket === generation.current) {
          setNeedsRead(true)
          setError(uiAttribute('更改已提交，列表刷新失败。请刷新后再操作。'))
        }
      }
    } catch (cause) {
      if (ticket !== generation.current) return
      const rejection = cause instanceof MemoryCommandRejected ? cause : null
      // 明确的拒绝等于没写：丢掉这个命令编号。响应丢失则保留原编号，只允许重试同一请求。
      setAssignment(value => value ? { ...value, commandId: rejection ? null : value.commandId, needsRefresh: true } : value)
      setError(rejection && isMemoryConflict(rejection.code)
        ? uiAttribute('记忆版本或归属已变化，请先刷新再确认。')
        : rejection ? botMemoryErrorMessage(cause) : uiAttribute('分配结果尚未确认。可以刷新核对，或重试同一请求；不会更换目标或请求编号。{0}', botMemoryErrorMessage(cause)))
    } finally {
      if (ticket === generation.current) {
        pending.current = false
        setBusy(null)
      }
    }
  }

  const reconcileAssignment = async (): Promise<void> => {
    const current = assignment
    if (!current || pending.current) return
    pending.current = true
    const ticket = generation.current
    setBusy('memory.assign.refresh'); setError(''); setMessage('')
    try {
      const next = await client.request<MemoryLibraryView>('memory.list')
      if (ticket !== generation.current) return
      const latest = next.memories.find(memory => memory.id === current.memory.id)
      if (memoryAssignmentUnresolved(current.memory, latest, current.commandId)) {
        // 没有变化的读取不能替在飞的命令下结论：保留原编号和原目标。
        setError(uiAttribute('分配结果尚未确认。可以刷新核对，或重试同一请求；不会更换目标或请求编号。{0}', ''))
        return
      }
      setLibrary(next)
      if (!latest || !isUnassignedMemory(latest)) {
        setAssignment(null)
        setMessage(latest && memoryOwnerId(latest) === agent.agentId ? uiAttribute('记忆已交给所选助手。') : uiAttribute('记忆归属已变化，请查看最新列表。'))
        return
      }
      // A changed body/lifecycle can move the refreshed row outside the old search.
      if (!botMemorySections([latest], agent, filter, search).unassigned.length) { setSearch(''); setFilter('all') }
      setAssignment({ memory: latest, commandId: latest.version === current.memory.version ? current.commandId : null, needsRefresh: false })
      setError(uiAttribute('已刷新记忆状态，请核对后明确重试。'))
    } catch (cause) {
      if (ticket === generation.current) setError(botMemoryErrorMessage(cause))
    } finally {
      if (ticket === generation.current) {
        pending.current = false
        setBusy(null)
      }
    }
  }

  const working = busy !== null || loading
  const disabled = working || !library || needsRead || Boolean(assignment || reviewRetry)
  const forgetBusy = forgetTarget !== null && busy === `memory.forget:${forgetTarget.id}`
  const emptyCopy = search.trim() ? uiAttribute('没有找到匹配的记忆。')
    : filter === 'all' ? uiAttribute('这个助手还没有记忆。') : uiAttribute('当前筛选下没有记忆。')

  const card = (memory: MemoryRecord, unassigned: boolean) => {
    const current = assignment?.memory.id === memory.id ? assignment : null
    return <MemoryFeedCard key={memory.id} memory={memory} agents={[agent]}
      showOwner={false} testIdPrefix="bot-memory" unassigned={unassigned} busy={disabled}
      onSaveRevise={unassigned ? undefined : (row, body) => save(body, row.kind ?? 'preference', row)}
      onOpenReviseModal={unassigned ? undefined : openEditor}
      onToggleLifecycle={unassigned ? undefined : lifecycle}
      onForget={openForget}
      onAssign={unassigned ? row => {
        if (pending.current || assignment || needsRead) return
        setAssignment({ memory: row, commandId: null, needsRefresh: false }); setError(''); setMessage('')
      } : undefined}
      assignmentSlot={current && <div className="ln-mem-assignment" role="group" aria-label={uiAttribute('待分配')}>
        <p>{current.needsRefresh
          ? current.commandId
            ? <UiText zh="分配结果尚未确认。可以刷新核对，或重试同一请求；不会更换目标或请求编号。" />
            : <UiText zh="记忆版本或归属已变化，请先刷新再确认。" />
          : <UiText zh="只有你选择的助手能读取这条记忆，不会复制给其他助手。原有版本、来源和沿用状态保留。" />}</p>
        <div className="ln-mem-card-actions">
          {!current.commandId && <button type="button" className="ln-action" disabled={working}
            onClick={() => { setAssignment(null); setError(''); setMessage('') }}><UiText zh="取消" /></button>}
          {current.needsRefresh && <button type="button" className="ln-action" data-testid={`bot-memory-assign-refresh-${memory.id}`}
            disabled={working} onClick={() => { void reconcileAssignment() }}><UiText zh="刷新列表" /></button>}
          {current.needsRefresh
            ? current.commandId && <button type="button" className="ln-action is-primary" data-testid={`bot-memory-assign-retry-${memory.id}`}
                disabled={working} onClick={() => { void assign(true) }}><UiText zh="重试同一请求" /></button>
            : <button type="button" className="ln-action is-primary" data-testid={`bot-memory-assign-confirm-${memory.id}`}
                disabled={working} onClick={() => { void assign() }}><UiText zh="确认交给这个助手" /></button>}
        </div>
      </div>}
    />
  }

  const ambientClient = useOptionalThreadClient()
  const content = <section className="ln-bot-memory ln-mem-feed-page" aria-label={uiAttribute('记忆')} aria-busy={working} data-bot-memory={agent.agentId}>
    <header className="ln-mem-header">
      <p><UiText zh="这个助手可在相关对话中参考自己的记忆，不会把记忆共享给其他助手。" /></p>
      <div className="ln-member-row-actions">
        <button type="button" className="ln-action" data-testid="bot-memory-refresh" disabled={working}
          onClick={() => { void (assignment ? reconcileAssignment() : refresh()) }}><Icon name="refresh" size={14}/><UiText zh="刷新" /></button>
        <button type="button" className="ln-action is-primary" data-testid="bot-memory-create" disabled={disabled}
          onClick={() => openEditor()}><Icon name="plus" size={14}/><UiText zh="记一条" /></button>
      </div>
    </header>
    <MemoryDistillBar client={client} globalHint disabled={disabled} onRefresh={() => readList(generation.current)} />
    <MemorySuggestionsBanner items={reviews.filter(i => (settled.current.get(i.reviewItemId) ?? -1) < i.version)} agents={[agent]}
      busyId={busy ?? (assignment || loading ? 'busy' : null)} error={reviewError}
      needsRefresh={Boolean(reviewRetry || reviewNeedsRead || (needsRead && reviews.length))}
      onRefresh={refresh} onApprove={(item, body) => review(item, 'accept', body)} onReject={item => review(item, 'reject')} />
    {reviewRetry && <button type="button" className="ln-action" disabled={working} onClick={() => void reviewRetry()}><UiText zh="重试同一次提交" /></button>}
    <div className="ln-mem-toolbar">
      <label className="ln-cap-search"><Icon name="search" size={15}/>
        <input type="search" data-testid="bot-memory-search" aria-label={uiAttribute('搜索记忆')} placeholder={uiAttribute('搜索记忆')}
          value={search} disabled={working || Boolean(assignment)} onChange={event => setSearch(event.target.value)}/>
      </label>
      <div className="ln-segment-tabs" role="group" aria-label={uiAttribute('记忆列表')}>
        {(['all', 'active', 'retired'] as const).map(value => <button type="button" key={value} data-testid={`bot-memory-filter-${value}`}
          className={filter === value ? 'is-selected' : ''} aria-pressed={filter === value} disabled={working || Boolean(assignment)} onClick={() => setFilter(value)}>
          {value === 'all' ? <UiText zh="全部" /> : value === 'active' ? <UiText zh="正在沿用" /> : <UiText zh="已停止" />}
        </button>)}
      </div>
    </div>
    {error && !forgetTarget && !editor && <FormMessage error>{error}</FormMessage>}
    {message && <FormMessage>{message}</FormMessage>}

    <section className="ln-mem-list" aria-label={uiAttribute('助手私有记忆')} data-testid="bot-memory-own">
      {loading && <p role="status"><UiText zh="正在读取记忆…" /></p>}
      {!loading && error && !library && <p><UiText zh="暂时无法读取记忆。" /> <button type="button" className="ln-action" disabled={working}
        onClick={() => { void refresh() }}><UiText zh="重试" /></button></p>}
      {!loading && library && !sections.own.length && <p className="ln-mem-empty">{emptyCopy}</p>}
      {sections.own.map(memory => card(memory, false))}
    </section>

    {sections.unassigned.length > 0 && <section className="ln-mem-list" aria-label={uiAttribute('待分配')} data-testid="bot-memory-unassigned">
      <header className="ln-mem-section-head"><h3><UiText zh="待分配" /></h3>
        <p><UiText zh="任何助手都不能读取；你可以交给一个助手，或删除。" /></p></header>
      {sections.unassigned.map(memory => card(memory, true))}
    </section>}

    {editor && <MemoryQuickCreateDialog key={editor.kind === 'revise' ? editor.memory.id : 'create'}
      open theme={theme} testIdPrefix="bot-memory" initialAgentId={agent.agentId}
      memory={editor.kind === 'revise' ? editor.memory : null} busy={working} error={error}
      onClose={() => { if (!pending.current) { setEditor(null); setError('') } }}
      onSave={({ body, kind }) => save(body, kind, editor.kind === 'revise' ? editor.memory : undefined)}
    />}

    {forgetTarget && (forgetNested
      ? <ConfirmDialog
          open
          theme={theme}
          title={uiAttribute('永久遗忘这条记忆？')}
          description={error || uiAttribute('将清除正文、检索词与受控候选内容，且无法恢复。')}
          danger
          busy={forgetBusy}
          confirmLabel={forgetBusy ? uiAttribute('正在遗忘…') : uiAttribute('永久遗忘')}
          onCancel={closeForget}
          onConfirm={() => { void forget(forgetTarget) }}
        />
      : <MemoryForgetConfirmDialog
          memory={forgetTarget}
          busy={forgetBusy}
          theme={theme}
          error={error || undefined}
          container={forgetContainer ?? undefined}
          onCancel={closeForget}
          onConfirm={() => { void forget(forgetTarget) }}
        />)}
    <div className="ln-portal memory-dialog-host" data-theme={theme} ref={setForgetContainer}/>
  </section>
  return ambientClient ? content : <ThreadClientProvider client={client}>{content}</ThreadClientProvider>
}
