import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AgentProfile, CoreMethod, CreateMemoryCommand, HearthReviewItem, MemoryKind, MemoryLibraryView, MemoryRecord, StoredCommandResult } from '@contracts'
import { newCommandId } from '../../shared/command-id'
import { useThreadClient } from './camp-client'
import type { MemoryNavigationTarget } from './desktop-navigation'
import { readErrorMessage } from './error-message'
import { UiText, uiAttribute, useInterfaceLanguage } from './interface-language'
import { agentName, kindLabel } from './memory-presentation'
import { localizeExecutionEngineTerms } from './product-copy'
import { Avatar } from './loom-native/Avatar'
import { ConfirmDialog, FormMessage, SurfaceDialog } from './loom-native/Controls'
import { MemoryFeedCard, MemoryQuickCreateDialog, MemorySuggestionsBanner } from './loom-native/MemoryFeedPrimitives'
import { SettingsLoading } from './loom-native/SettingsPrimitives'
import { buildMemoryOwnerPills, countRetiredMemories, filterMemoryFeed, resolveSubmissionRetrievalKeys, type MemoryLifecycleFilter, type MemoryOwnerFilter } from './loom-native/memory-feed-model'
import { isUnassignedMemory, memoryAssignmentRequest, memoryAssignmentRetryRequest, memoryAssignmentUnresolved, memoryOwnerId } from './loom-native/memory-ownership'
import './loom-native/memory-native.css'

interface Props {
  agents: AgentProfile[]
  topNotices?: ReactNode
  refreshSignal?: number
  focusMemoryId?: string | null
  navigationTarget?: MemoryNavigationTarget
  onNavigate?(target: MemoryNavigationTarget, mode: 'push' | 'replace'): void
  reviewDrawerSignal?: number
  onReviewDrawerSignalConsumed?(): void
  onPendingCountChange?(count: number): void
  onReady?(): void
  startupFeedbackVisible?: boolean
}

interface Snapshot { library: MemoryLibraryView; items: HearthReviewItem[] }
interface Assignment { memory: MemoryRecord; agentId: string; commandId: string | null }
interface Recovery { kind: 'receipt' | 'edit'; body?: string; resume(): Promise<void> }
type Draft = { agentId: string; kind: MemoryKind; body: string }
const message = (e: unknown) => localizeExecutionEngineTerms(readErrorMessage(e))
const canonical = (body: string) => body.replace(/\r\n?/g, '\n').trim()
const pending = (item: HearthReviewItem) => item.status === 'pending'
const createCommand = (draft: Draft): CreateMemoryCommand => ({
  scope: 'companion', kind: draft.kind, body: canonical(draft.body), retrievalKeys: resolveSubmissionRetrievalKeys(canonical(draft.body)),
  companionAgentId: draft.agentId, relationshipAgentIds: [], direction: null, directedActorAgentId: null, reviewAfter: null
})

function reviseCommand(memory: MemoryRecord, body: string) {
  if (!memory.currentRevisionId) throw new Error(uiAttribute('这条记忆暂时无法修订'))
  const next = canonical(body)
  return { memoryId: memory.id, expectedVersion: memory.version, baseRevisionId: memory.currentRevisionId,
    body: next, retrievalKeys: resolveSubmissionRetrievalKeys(next, next === canonical(memory.currentBody ?? '') ? memory.currentRetrievalKeys : undefined), reviewAfter: memory.reviewAfter }
}

class Rejected extends Error {
  constructor(readonly code: string, detail: unknown, method?: CoreMethod) {
    super(method === 'memory.hearthReviewItems.accept' && code === 'memory.scope_forbidden' ? uiAttribute('当前服务不允许直接采纳这条旧共享提议。原提议未被忽略，也没有新建记忆。')
      : typeof detail === 'string' ? detail : code)
  }
}
const assertApplied = (r: StoredCommandResult, method?: CoreMethod) => {
  if (r.status === 'rejected') throw new Rejected(r.code, r.payload.message, method)
  if (r.status !== 'applied' && r.status !== 'accepted') throw new Error(uiAttribute('暂时无法确认提交结果'))
}

export function MemoryLibrary(props: Props): React.JSX.Element {
  const client = useThreadClient()
  // Changing hosts must not carry drafts, receipts or the old host's memory into the new one.
  const [session, setSession] = useState({ client, key: 0 })
  if (session.client !== client) {
    setSession({ client, key: session.key + 1 })
    return <></>
  }
  return <MemoryFeedSession key={session.key} {...props}/>
}

function MemoryFeedSession({ agents, topNotices, refreshSignal = 0, focusMemoryId = null, navigationTarget, onNavigate,
  reviewDrawerSignal = 0, onReviewDrawerSignalConsumed, onPendingCountChange, onReady, startupFeedbackVisible = true }: Props) {
  const client = useThreadClient()
  const language = useInterfaceLanguage()
  const root = useRef<HTMLElement>(null)
  const alive = useRef(true)
  const seq = useRef(0)
  const lastRead = useRef<Promise<Snapshot> | null>(null)
  const agentsRef = useRef(agents)
  useLayoutEffect(() => { agentsRef.current = agents }, [agents])
  const settled = useRef(new Map<string, number>())
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [recovery, setRecovery] = useState<Recovery | null>(null)
  const [retainedBody, setRetainedBody] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const lock = useRef(false)
  const [editor, setEditor] = useState(false)
  const [forgetTarget, setForgetTarget] = useState<MemoryRecord | null>(null)
  const [assignment, setAssignment] = useState<Assignment | null>(null)
  const [assignmentNeedsRefresh, setAssignmentNeedsRefresh] = useState(false)
  const assignTrigger = useRef<HTMLButtonElement | null>(null)
  const [ownerChoice, setOwner] = useState<MemoryOwnerFilter>('all')
  const [lifecycleChoice, setLifecycle] = useState<MemoryLifecycleFilter>('all')
  const [localSearch, setLocalSearch] = useState('')
  const search = navigationTarget?.search ?? localSearch
  const setSearch = (value: string) => {
    setLocalSearch(value)
    if (onNavigate) onNavigate({ kind: 'memory', ...navigationTarget, memoryId: null, search: value }, 'replace')
  }

  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; seq.current++ } }, [client])
  const load = useCallback((): Promise<Snapshot> => {
    const ticket = ++seq.current
    const promise: Promise<Snapshot> = Promise.all([client.request<MemoryLibraryView>('memory.list'),
      client.request<HearthReviewItem[]>('memory.hearthReviewItems.list')]).then(([library, items]) => {
      if (!alive.current) throw new Error('Memory view closed')
      if (ticket !== seq.current && lastRead.current) return lastRead.current
      const next = { library, items }
      setSnapshot(next)
      setReadError(null)
      return next
    }, (reason: unknown) => {
      if (alive.current && ticket !== seq.current && lastRead.current) return lastRead.current
      if (alive.current) setReadError(message(reason))
      throw reason
    })
    lastRead.current = promise
    return promise
  }, [client])
  const refresh = useCallback(() => { void load().catch(() => { /* load displays the read error */ }) }, [load])
  useEffect(() => { refresh() }, [refresh, refreshSignal])
  useEffect(() => client.onInvalidated?.(refresh), [client, refresh])
  useEffect(() => client.onEvent?.(event => {
    if (event.method === 'runtime.state' && (event.params as { status?: string } | null)?.status === 'ready') refresh()
  }), [client, refresh])
  useEffect(() => { if (snapshot) onReady?.() }, [snapshot, onReady])
  const suggestions = (snapshot?.items ?? []).filter(i => pending(i) && (settled.current.get(i.reviewItemId) ?? -1) < i.version)
  useEffect(() => { if (snapshot) onPendingCountChange?.(suggestions.length) }, [snapshot, suggestions.length, onPendingCountChange])
  const signalled = useRef(0)
  useEffect(() => {
    if (!reviewDrawerSignal) { signalled.current = 0; return }
    if (!snapshot || reviewDrawerSignal === signalled.current) return
    signalled.current = reviewDrawerSignal
    const target = root.current?.querySelector<HTMLElement>('.ln-mem-suggestions button, [data-testid="memory-create-button"]')
    const banner = root.current?.querySelector<HTMLElement>('.ln-mem-suggestions')
    if (banner) { banner.tabIndex = -1; banner.focus(); banner.scrollIntoView?.({ block: 'nearest' }) }
    else target?.focus()
    onReviewDrawerSignalConsumed?.()
  }, [reviewDrawerSignal, onReviewDrawerSignalConsumed, snapshot])

  const memories = snapshot?.library.memories
  const pills = useMemo(() => buildMemoryOwnerPills(memories ?? [], agents, { all: uiAttribute('全部'), unassigned: uiAttribute('待分配'), unknown: uiAttribute('归属待确认'), fallbackAgent: id => agentName(id, agents) }),
    [memories, agents, language])
  const owner = pills.some(p => p.key === ownerChoice) ? ownerChoice : 'all'
  const retired = countRetiredMemories(memories ?? [], owner, agents)
  const lifecycle = retired ? lifecycleChoice : 'all'
  const feed = useMemo(() => filterMemoryFeed(memories ?? [], agents, { owner, lifecycle, search, kindLabel }), [memories, agents, owner, lifecycle, search, language])

  const focusId = navigationTarget ? navigationTarget.memoryId : focusMemoryId
  const focused = useRef<string | null>(null)
  useEffect(() => {
    if (!focusId) { focused.current = null; return }
    if (focused.current === focusId || !memories?.some(m => m.id === focusId && m.lifecycle !== 'forgotten')) return
    const row = Array.from(root.current?.querySelectorAll<HTMLElement>('[data-memory-anchor]') ?? []).find(el => el.dataset.memoryAnchor === focusId)
    if (!row) {
      setOwner('all'); setLifecycle('all'); setLocalSearch('')
      if (navigationTarget?.search && onNavigate) onNavigate({ ...navigationTarget, search: '' }, 'replace')
      return
    }
    focused.current = focusId; row.focus({ preventScroll: true }); row.scrollIntoView?.({ block: 'nearest' })
  }, [focusId, memories, feed, navigationTarget, onNavigate])

  // A lock covers all mutating surfaces, including two clicks before React can render 'busy'.
  const run = async (key: string, operation: () => Promise<void>, area: 'page' | 'review' = 'page') => {
    if (lock.current || !alive.current) return false
    lock.current = true; setBusy(key); setError(null); setReviewError(null); setFeedback(null)
    try { await operation(); return true }
    catch (e) {
      if (alive.current) {
        if (e instanceof Rejected && /conflict|stale/.test(e.code)) {
          setReadError(uiAttribute('记忆版本或归属已变化，请先刷新再确认。'))
        }
        ;(area === 'review' ? setReviewError : setError)(message(e))
      }
      return false
    } finally { lock.current = false; if (alive.current) setBusy(null) }
  }
  const afterWrite = async (notice: string) => {
    setRecovery(null); setFeedback(notice)
    try { await load() } catch {
      if (alive.current) setReadError(uiAttribute('已处理，但列表刷新失败。请刷新列表，不用重新提交。'))
    }
  }
  // Explicit receipt recovery reuses this exact method, commandId and payload. A list refresh
  // never calls submit(), starts the next stage or silently repeats a mutation.
  const write = async (method: CoreMethod, command: unknown, then: (r: StoredCommandResult) => Promise<void>,
    body?: string, partial: Recovery | null = null) => {
    const envelope = { commandId: newCommandId(), command }
    let lostReceipt = false
    const submit = async (): Promise<void> => {
      if (!alive.current) return
      let result: StoredCommandResult
      try {
        result = await client.request<StoredCommandResult>(method, envelope)
        assertApplied(result, method)
      } catch (e) {
        if (!alive.current) return
        if (e instanceof Rejected) {
          setRecovery(partial)
          if (lostReceipt && body && !partial) setRetainedBody(body)
          throw e
        }
        lostReceipt = true
        setEditor(false); setForgetTarget(null)
        setRecovery({ kind: 'receipt', body, resume: submit })
        throw new Error(uiAttribute('提交结果尚未确认。请刷新列表，或重试同一次提交。'))
      }
      if (!alive.current) return
      setRecovery(partial)
      await then(result)
    }
    await submit()
  }
  const activeAgent = (id: string) => agentsRef.current.some(a => a.agentId === id && !a.removedAt)
  const blocked = Boolean(busy || recovery || readError)
  const create = async (draft: Draft) => {
    if (blocked || !activeAgent(draft.agentId)) return false
    return run('create', () => write('memory.create', createCommand(draft), async () => {
      setEditor(false); setOwner(`agent:${draft.agentId}`); setLifecycle('all'); setSearch('')
      await afterWrite(uiAttribute('记忆已保存'))
    }, draft.body))
  }
  const revise = async (m: MemoryRecord, body: string) => {
    if (blocked || !memoryOwnerId(m)) return false
    return run('revise:' + m.id, () => write('memory.revise', reviseCommand(m, body), () => afterWrite(uiAttribute('记忆已保存')), body))
  }
  const toggle = (m: MemoryRecord) => {
    if (blocked) return
    const method = m.lifecycle === 'active' ? 'memory.retire' : 'memory.reactivate'
    void run(method, () => write(method, { memoryId: m.id, expectedVersion: m.version }, () => afterWrite(uiAttribute('记忆状态已更新'))))
  }
  const forget = (m: MemoryRecord) => {
    if (blocked) return
    void run('forget', () => write('memory.forget', { memoryId: m.id, expectedVersion: m.version }, async () => {
      setForgetTarget(null)
      setSnapshot(prev => prev && { library: { ...prev.library, memories: prev.library.memories.filter(x => x.id !== m.id) },
        items: prev.items.filter(x => x.targetMemoryId !== m.id && x.acceptedMemoryId !== m.id) })
      await afterWrite(uiAttribute('记忆已永久遗忘'))
    })).then(ok => { if (!ok && alive.current) setForgetTarget(null) })
  }

  const review = async (item: HearthReviewItem, action: 'accept' | 'reject', editedBody?: string) => {
    if (blocked || !pending(item) || (action === 'accept' && item.stale)) return
    if (action === 'accept' && !activeAgent(item.sourceAgentId)) { setReviewError(uiAttribute('提议来源已变化，未写入微调内容。')); return }
    const body = editedBody === undefined ? undefined : canonical(editedBody)
    const edited = body !== undefined && body !== canonical(item.candidateBody ?? '')
    const decision = { reviewItemId: item.reviewItemId, expectedReviewItemVersion: item.version }
    const remove = () => { settled.current.set(item.reviewItemId, item.version) }
    await run(item.reviewItemId, () => write(action === 'accept' ? 'memory.hearthReviewItems.accept' : 'memory.hearthReviewItems.reject', decision, async receipt => {
      remove()
      if (action === 'reject' || !edited || body === undefined) {
        await afterWrite(action === 'reject' ? uiAttribute('已忽略这条提议') : uiAttribute('已记住这条提议'))
        return
      }
      // Accept is terminal once acknowledged. Recover only the remaining edit, never accept twice.
      const edit: Recovery = { kind: 'edit', body, resume: async () => {
        const state = await load()
        if (!alive.current) return
        const latest = state.items.find(i => i.reviewItemId === item.reviewItemId)
        if (!activeAgent(item.sourceAgentId) || (latest && latest.sourceAgentId !== item.sourceAgentId)) throw new Error(uiAttribute('提议来源已变化，未写入微调内容。'))
        const id = typeof receipt.payload.acceptedMemoryId === 'string' ? receipt.payload.acceptedMemoryId : latest?.acceptedMemoryId
        if (id) {
          const m = state.library.memories.find(candidate => candidate.id === id)
          const rev = typeof receipt.payload.acceptedRevisionId === 'string' ? receipt.payload.acceptedRevisionId : latest?.acceptedRevisionId
          if (!m || m.lifecycle !== 'active' || !m.currentRevisionId || memoryOwnerId(m) !== item.sourceAgentId) throw new Error(uiAttribute('无法确认正式记忆的归属或版本，未写入微调内容。'))
          if (canonical(m.currentBody ?? '') === body) { await afterWrite(uiAttribute('记忆已保存')); return }
          if (rev ? rev !== m.currentRevisionId : canonical(m.currentBody ?? '') !== canonical(item.candidateBody ?? '')) throw new Error(uiAttribute('记忆版本或归属已变化，请先刷新再确认。'))
          await write('memory.revise', reviseCommand(m, body), () => afterWrite(uiAttribute('记忆已保存')), body, edit)
          return
        }
        // A missing ID is not permission to duplicate or discard a terminal record. Only the
        // same still-pending candidate can be rejected and explicitly migrated to its owner.
        if (!latest || !pending(latest) || latest.stale || latest.version !== item.version || !item.candidateKind) throw new Error(uiAttribute('未找到可核对的正式记忆，已保留微调内容。'))
        const draft: Draft = { body, agentId: item.sourceAgentId, kind: item.candidateKind }
        const createRemainder: Recovery = { kind: 'edit', body, resume: async () => {
          if (!activeAgent(draft.agentId)) throw new Error(uiAttribute('提议来源已变化，未写入微调内容。'))
          await write('memory.create', createCommand(draft), () => afterWrite(uiAttribute('记忆已保存')), body, createRemainder)
        } }
        await write('memory.hearthReviewItems.reject', decision, async () => {
          setRecovery(createRemainder); await createRemainder.resume()
        }, body, edit)
      } }
      setRecovery(edit); await edit.resume()
    }, body), 'review')
  }

  const refreshAssignment = async () => {
    if (!assignment) return
    await run('assign-refresh', async () => {
      const latest = (await load()).library.memories.find(m => m.id === assignment.memory.id)
      if (!alive.current) return
      if (memoryAssignmentUnresolved(assignment.memory, latest, assignment.commandId)) {
        setError(uiAttribute('还没确认记忆是否已交给助手。请刷新列表，或重试这次分配。'))
        return
      }
      setAssignmentNeedsRefresh(false)
      if (!latest || !isUnassignedMemory(latest)) {
        setAssignment(null)
        setFeedback(latest && memoryOwnerId(latest) === assignment.agentId ? uiAttribute('记忆已交给所选助手') : uiAttribute('记忆归属有变化，请查看最新列表'))
      } else {
        setAssignment({ ...assignment, memory: latest, commandId: null })
        setError(uiAttribute('记忆已刷新，请核对后再试'))
      }
    })
  }
  const assign = async (retry = false) => {
    if (!assignment || (!retry && (assignmentNeedsRefresh || !activeAgent(assignment.agentId)))) return
    const env = retry ? memoryAssignmentRetryRequest(assignment.memory, assignment.agentId, assignment.commandId)
      : memoryAssignmentRequest(assignment.memory, assignment.agentId, newCommandId())
    if (!env) return
    await run('assign', async () => {
      setAssignment({ ...assignment, commandId: env.commandId })
      try { assertApplied(await client.request<StoredCommandResult>('memory.assign', env)) }
      catch (e) {
        if (!alive.current) return
        setAssignmentNeedsRefresh(true)
        if (e instanceof Rejected) { setAssignment({ ...assignment, commandId: null }); throw e }
        throw new Error(uiAttribute('还没确认记忆是否已交给助手：{0}。请刷新列表，或重试这次分配。', message(e)))
      }
      if (!alive.current) return
      setAssignment(null); setAssignmentNeedsRefresh(false)
      await afterWrite(uiAttribute('记忆已交给所选助手'))
    })
  }

  const loading = !snapshot && !readError
  const visible = startupFeedbackVisible || Boolean(error || readError)
  const activeAgents = agents.filter(a => !a.removedAt)
  const openCreate = () => { if (!blocked) { setError(null); setFeedback(null); setEditor(true) } }
  const theme = (root.current?.closest('[data-theme]')?.getAttribute('data-theme') ?? (typeof document === 'undefined' ? undefined : document.documentElement.dataset.theme)) === 'night' ? 'night' : 'day'
  const filtered = owner !== 'all' || lifecycle !== 'all' || Boolean(search.trim())
  const stateLabel = (f: MemoryLifecycleFilter) => f === 'all' ? uiAttribute('全部') : f === 'active' ? uiAttribute('正在沿用') : uiAttribute('已停止')
  const refreshReview = async () => {
    try { await load(); if (alive.current) setReviewError(null) } catch { /* load displays the read error */ }
  }

  return <section ref={root} className={`memory-library memory-workspace ln-memory-library ln-mem-feed-page${visible ? '' : ' startup-feedback-suppressed'}`}
    aria-label={uiAttribute('记忆')} aria-busy={loading} aria-hidden={visible ? undefined : true}
    data-startup-route="memory" data-startup-status={loading ? 'loading' : !snapshot ? 'waiting' : 'ready'}>
    <header className="ln-mem-header"><p><UiText zh="每个助手各自记住你的习惯与约定，互不串台。" /></p>
      <button type="button" className="ln-action is-primary" data-testid="memory-create-button" disabled={!snapshot || blocked || !activeAgents.length} onClick={openCreate}>
        <span aria-hidden="true">+</span> <UiText zh="记一条" /></button>
    </header>
    {topNotices}
    {readError && <FormMessage error>{readError} <button type="button" className="ln-action" disabled={Boolean(busy)} onClick={refresh}><UiText zh="刷新列表" /></button></FormMessage>}
    {error && !editor && !assignment && <FormMessage error>{error}</FormMessage>}
    {feedback && <FormMessage>{feedback}</FormMessage>}
    {retainedBody && <div className="ln-mem-empty"><p><UiText zh="已保留草稿" /></p><p className="ln-mem-card-body">{retainedBody}</p>
      <button type="button" className="ln-action" onClick={() => setRetainedBody(null)}><UiText zh="关闭" /></button></div>}
    {recovery && <div className="ln-mem-empty" role="status"><p>{recovery.kind === 'receipt' ? uiAttribute('提交结果尚未确认。请刷新列表，或重试同一次提交。') : uiAttribute('提议已处理，微调内容尚未全部保存。')}</p>
      {recovery.body && <p className="ln-mem-card-body">{recovery.body}</p>}
      <button type="button" className="ln-action" disabled={Boolean(busy)} onClick={refresh}><UiText zh="刷新列表" /></button>
      <button type="button" className="ln-action" disabled={Boolean(busy)} onClick={() => void run('recover', recovery.resume)}>{recovery.kind === 'receipt' ? uiAttribute('重试同一次提交') : uiAttribute('继续保存微调')}</button>
      {recovery.kind === 'edit' && <button type="button" className="ln-action" disabled={Boolean(busy)} onClick={() => { setRecovery(null); setReviewError(null); setError(null) }}><UiText zh="不再保存微调" /></button>}
    </div>}
    <MemorySuggestionsBanner items={suggestions} agents={agents} busyId={busy} error={reviewError}
      needsRefresh={Boolean(suggestions.length && (readError || recovery))} onRefresh={refreshReview}
      onApprove={(item, body) => review(item, 'accept', body)} onReject={item => review(item, 'reject')}/>
    {loading && <SettingsLoading label={uiAttribute('正在加载记忆…')} rows={4}/>}
    {snapshot && <>
      <div className="ln-mem-toolbar">
        <div className="ln-mem-owner-pills" role="group" aria-label={uiAttribute('选择助手')}>{pills.map(pill =>
          <button type="button" key={pill.key} className="ln-mem-owner-pill" aria-pressed={owner === pill.key} data-memory-owner={pill.agentId ?? pill.key} onClick={() => setOwner(pill.key)}>
            {pill.agent && <Avatar agent={pill.agent} size={22}/>}<span>{pill.label}</span><small>{pill.count}</small></button>)}</div>
        <label className="ln-cap-search"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></svg>
          <input type="search" aria-label={uiAttribute('搜索记忆')} placeholder={uiAttribute('搜索记忆')} value={search} onChange={e => setSearch(e.target.value)}/></label>
        {retired > 0 && <div className="ln-segment-tabs" role="group" aria-label={uiAttribute('状态')}>{(['active', 'all', 'retired'] as const).map(f =>
          <button type="button" key={f} aria-pressed={f === lifecycle} className={f === lifecycle ? 'is-selected' : ''} onClick={() => setLifecycle(f)}>{stateLabel(f)}</button>)}</div>}
      </div>
      <div className="ln-mem-list" aria-label={uiAttribute('记忆列表')}>{feed.map(memory => <div key={memory.id} data-memory-anchor={memory.id} tabIndex={-1}>
        <MemoryFeedCard memory={memory} agents={agents} showOwner testIdPrefix="memory" unassigned={isUnassignedMemory(memory)} busy={blocked}
          onSaveRevise={memoryOwnerId(memory) ? revise : undefined} onToggleLifecycle={memoryOwnerId(memory) ? toggle : undefined}
          onForget={m => { setError(null); setForgetTarget(m) }}
          onAssign={(m, trigger) => { assignTrigger.current = trigger; setError(null); setAssignmentNeedsRefresh(false); setAssignment({ memory: m, agentId: '', commandId: null }) }}/>
      </div>)}
        {!feed.length && <div className="ln-mem-empty">{filtered ? <>
          <h3><UiText zh="没找到相关记忆" /></h3><button type="button" className="ln-action" onClick={() => { setOwner('all'); setLifecycle('all'); setSearch('') }}><UiText zh="清除筛选" /></button>
        </> : <>
          <h3><UiText zh="还没有让助手记住的习惯" /></h3><p><UiText zh="写下一句你的偏好或工作约定，助手每次对话都会照着做。" /></p>
          <button type="button" className="ln-action" disabled={blocked || !activeAgents.length} onClick={openCreate}><span aria-hidden="true">+</span> <UiText zh="记第一条" /></button>
        </>}</div>}
      </div>
    </>}
    <MemoryQuickCreateDialog open={editor} theme={theme} agents={activeAgents} initialAgentId={owner.startsWith('agent:') ? owner.slice(6) : null}
      busy={Boolean(busy)} error={error ?? readError} onClose={() => setEditor(false)} onSave={create}/>
    <ConfirmDialog open={Boolean(forgetTarget)} theme={theme} danger busy={Boolean(busy)} title={uiAttribute('永久遗忘这条记忆？')}
      description={uiAttribute('将清除正文、检索词与受控候选内容，且无法恢复。')} confirmLabel={uiAttribute('永久遗忘')}
      onCancel={() => setForgetTarget(null)} onConfirm={() => { if (forgetTarget) forget(forgetTarget) }}/>
    <SurfaceDialog open={Boolean(assignment)} theme={theme} className="ln-mem-create-dialog ln-mem-assign-dialog" title={uiAttribute('交给某个助手')}
      description={uiAttribute('只有选中的助手能读取这条记忆。版本、来源和沿用状态不变。')}
      onClose={() => { if (!busy && !assignmentNeedsRefresh && !assignment?.commandId) setAssignment(null) }}
      onCloseAutoFocus={event => { if (assignTrigger.current?.isConnected) { event.preventDefault(); assignTrigger.current.focus() } }}>
      {assignment && <div className="ln-mem-create-form">
        <label><UiText zh="选择助手" /><select value={assignment.agentId} disabled={Boolean(busy || assignment.commandId || assignmentNeedsRefresh)}
          onChange={e => setAssignment({ ...assignment, agentId: e.target.value })}>
          <option value="">{uiAttribute('请选择')}</option>{pills.filter(p => p.agent && !p.agent.removedAt).map(p => <option value={p.agentId!} key={p.key}>{p.label}</option>)}
        </select></label>
        {(error || readError) && <FormMessage error>{error ?? readError}</FormMessage>}
        <footer className="ln-mem-create-footer">
          <button type="button" className="ln-action" disabled={Boolean(busy || assignmentNeedsRefresh || assignment.commandId)} onClick={() => setAssignment(null)}><UiText zh="取消" /></button>
          {assignmentNeedsRefresh ? <>
            <button type="button" className="ln-action" disabled={Boolean(busy)} onClick={() => void refreshAssignment()}><UiText zh="刷新列表" /></button>
            {assignment.commandId && <button type="button" className="ln-action" disabled={Boolean(busy)} onClick={() => void assign(true)}><UiText zh="重试这次分配" /></button>}
          </> : <button type="button" className="ln-action is-primary" disabled={Boolean(busy) || !activeAgent(assignment.agentId)} onClick={() => void assign()}><UiText zh="确认交给这个助手" /></button>}
        </footer>
      </div>}
    </SurfaceDialog>
  </section>
}
