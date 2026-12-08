// 出处：reference/agenteam/agenteam-web/src/features/memory/components/memory-detail-page.tsx:30-92
// （MIT，reference/agenteam/LICENSE:1-21，全目录见 reference/UPSTREAMS.md）：只借「按 agent 的
// 页头 + 工具栏 + 卡片列表 + 每条动作（编辑/删除）」这一层结构。上游用 Next.js 路由、企业上下文和
// 自己的 REST（`/agents/{id}/memories`、MemoryEditor、MemoryDeleteDialog），这些在 LOOM 都不存在，
// 因此数据一律走本仓既有通道，不新造后端方法：
//   读 memory.list（application.rs:11420-11424 → MemoryService::list）
//   写 memory.assign（web_commands.rs:135 / memory.rs:377-388）、memory.retire、memory.reactivate、
//   memory.forget（web_commands.rs:138-140 / memory.rs:390-392，命令体只有 memoryId + expectedVersion）
// 归属判定全部复用 loom-native/memory-ownership.ts:3-52：isUnassignedMemory / memoryOwnerId /
// memoryOwnershipGroups / memoryAssignmentRequest / memoryAssignmentUnresolved /
// memoryAssignmentRetryRequest。这里只做「本 Bot 自己的记忆 + 未分配旧记忆」两栏，不复制共享记忆页，
// 也不接管 memory.create / memory.revise / 复核排期。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentProfile, AssignMemoryCommand, MemoryKind, MemoryLibraryView, MemoryRecord, StoredCommandResult } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { newCommandId } from '../../../shared/command-id'
import { presentErrorMessage, readErrorMessage } from '../error-message'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'
import { FormMessage } from './Controls'
import { Icon } from './icons'
import {
  isUnassignedMemory,
  memoryAssignmentRequest,
  memoryAssignmentRetryRequest,
  memoryAssignmentUnresolved,
  memoryOwnerId,
  memoryOwnershipGroups
} from './memory-ownership'

/** 生命周期筛选：与 memoryOwnershipGroups 的口径一致，遗忘的记忆从不出现。 */
export type BotMemoryFilter = 'all' | 'active' | 'retired'

export interface BotMemorySections {
  /** 这个 Bot 独立拥有的记忆（含 relationship 中本方发起的记录）。 */
  own: MemoryRecord[]
  /** 任何助手都读不到、只能由用户显式 memory.assign 的旧共享记忆。 */
  unassigned: MemoryRecord[]
}

function botMemoryKindLabel(kind: MemoryKind | null): string {
  return kind === 'preference' ? uiAttribute('偏好') : kind === 'agreement' ? uiAttribute('约定') : kind === 'lesson' ? uiAttribute('经验') : '—'
}

function botMemoryStateLabel(memory: MemoryRecord): string {
  return memory.lifecycle === 'retired' ? uiAttribute('已停止') : memory.reviewDue ? uiAttribute('待复核') : uiAttribute('正在沿用')
}

/**
 * 只挑「本 Bot 的」和「未分配的」两组：其余助手的记忆、归属无法核对的历史记录都不进这一栏，
 * 所以这个 Tab 不会把别的助手的资料带到当前助手的页面上。搜索与生命周期筛选在分组之后应用。
 */
export function botMemorySections(
  memories: readonly MemoryRecord[],
  agent: AgentProfile,
  filter: BotMemoryFilter = 'all',
  search = ''
): BotMemorySections {
  const groups = memoryOwnershipGroups([...memories], [agent])
  const query = search.trim().toLocaleLowerCase()
  const visible = (memory: MemoryRecord): boolean => {
    if (memory.lifecycle === 'forgotten') return false
    if (filter !== 'all' && memory.lifecycle !== filter) return false
    if (!query) return true
    return [memory.currentBody ?? '', memory.currentRetrievalKeys.join(' '), botMemoryKindLabel(memory.kind)]
      .join(' ').toLocaleLowerCase().includes(query)
  }
  return {
    own: (groups.find(group => group.agentId === agent.agentId)?.memories ?? []).filter(visible),
    unassigned: (groups.find(group => group.key === 'unassigned')?.memories ?? []).filter(visible)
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

export function BotMemoryTab({ environment, agent }: { environment: BusinessEnvironment; agent: AgentProfile }) {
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
  const [forgetting, setForgetting] = useState<string | null>(null)
  const [assignment, setAssignment] = useState<{ memory: MemoryRecord; commandId: string | null; needsRefresh: boolean } | null>(null)
  const client = environment.client

  useEffect(() => {
    const ticket = ++generation.current
    pending.current = false
    setLibrary(null); setLoading(true); setBusy(null); setError(''); setMessage('')
    setSearch(''); setFilter('all'); setForgetting(null); setAssignment(null)
    void client.request<MemoryLibraryView>('memory.list').then(next => {
      if (ticket === generation.current) setLibrary(next)
    }).catch(cause => {
      if (ticket === generation.current) setError(botMemoryErrorMessage(cause))
    }).finally(() => {
      if (ticket === generation.current) setLoading(false)
    })
    return () => { generation.current++ }
  }, [client, agent.agentId])

  const sections = useMemo(
    () => botMemorySections(library?.memories ?? [], agent, filter, search),
    [agent, filter, library, search]
  )

  /** 一次只允许一条写入在飞；失败一律以 Core 的说法为准，不假装成功。 */
  const mutate = async (key: string, operation: () => Promise<string | null>): Promise<void> => {
    if (pending.current) return
    pending.current = true
    const ticket = generation.current
    setBusy(key); setError(''); setMessage('')
    try {
      const feedback = await operation()
      const next = await client.request<MemoryLibraryView>('memory.list')
      if (ticket !== generation.current) return
      setLibrary(next)
      if (feedback) setMessage(feedback)
    } catch (cause) {
      if (ticket !== generation.current) return
      if (cause instanceof MemoryCommandRejected && isMemoryConflict(cause.code)) {
        setError(uiAttribute('记忆版本或归属已变化，请先刷新再确认。'))
        try {
          const next = await client.request<MemoryLibraryView>('memory.list')
          if (ticket === generation.current) setLibrary(next)
        } catch { /* 保留上一次权威列表，不假装已经刷新成功 */ }
        return
      }
      setError(botMemoryErrorMessage(cause))
    } finally {
      pending.current = false
      if (ticket === generation.current) setBusy(null)
    }
  }

  const refresh = async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    const ticket = generation.current
    setBusy('refresh'); setError('')
    try {
      const next = await client.request<MemoryLibraryView>('memory.list')
      if (ticket === generation.current) { setLibrary(next); setLoading(false) }
    } catch (cause) {
      if (ticket === generation.current) setError(botMemoryErrorMessage(cause))
    } finally {
      pending.current = false
      if (ticket === generation.current) setBusy(null)
    }
  }

  const lifecycle = (method: 'memory.retire' | 'memory.reactivate', memory: MemoryRecord): Promise<void> =>
    mutate(`${method}:${memory.id}`, async () => {
      const result = await client.request<StoredCommandResult>(method, {
        commandId: newCommandId(),
        command: { memoryId: memory.id, expectedVersion: memory.version }
      })
      assertApplied(result)
      return null
    })

  const forget = (memory: MemoryRecord): Promise<void> => mutate(`memory.forget:${memory.id}`, async () => {
    const result = await client.request<StoredCommandResult>('memory.forget', {
      commandId: newCommandId(),
      command: { memoryId: memory.id, expectedVersion: memory.version }
    })
    assertApplied(result)
    setForgetting(null)
    return null
  })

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
      const next = await client.request<MemoryLibraryView>('memory.list')
      if (ticket !== generation.current) return
      setLibrary(next); setAssignment(null); setMessage(uiAttribute('记忆已交给所选助手。'))
    } catch (cause) {
      if (ticket !== generation.current) return
      const rejection = cause instanceof MemoryCommandRejected ? cause : null
      // 明确的拒绝等于没写：丢掉这个命令编号。响应丢失则保留原编号，只允许重试同一请求。
      setAssignment(value => value ? { ...value, commandId: rejection ? null : value.commandId, needsRefresh: true } : value)
      setError(rejection && isMemoryConflict(rejection.code)
        ? uiAttribute('记忆版本或归属已变化，请先刷新再确认。')
        : uiAttribute('分配结果尚未确认。可以刷新核对，或重试同一请求；不会更换目标或请求编号。{0}', botMemoryErrorMessage(cause)))
    } finally {
      pending.current = false
      if (ticket === generation.current) setBusy(null)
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
      setLibrary(next)
      const latest = next.memories.find(memory => memory.id === current.memory.id)
      if (memoryAssignmentUnresolved(current.memory, latest, current.commandId)) {
        // 没有变化的读取不能替在飞的命令下结论：保留原编号和原目标。
        setError(uiAttribute('分配结果尚未确认。可以刷新核对，或重试同一请求；不会更换目标或请求编号。{0}', ''))
        return
      }
      if (!latest || !isUnassignedMemory(latest)) {
        setAssignment(null)
        setMessage(latest && memoryOwnerId(latest) === agent.agentId ? uiAttribute('记忆已交给所选助手。') : uiAttribute('记忆归属已变化，请查看最新列表。'))
        return
      }
      setAssignment({ memory: latest, commandId: latest.version === current.memory.version ? current.commandId : null, needsRefresh: false })
      setError(uiAttribute('已刷新记忆状态，请核对后明确重试。'))
    } catch (cause) {
      if (ticket === generation.current) setError(botMemoryErrorMessage(cause))
    } finally {
      pending.current = false
      if (ticket === generation.current) setBusy(null)
    }
  }

  const disabled = busy !== null || loading
  const emptyCopy = search.trim()
    ? uiAttribute('没有找到匹配的记忆。')
    : filter === 'all' ? uiAttribute('这个助手还没有记忆。') : uiAttribute('当前筛选下没有记忆。')

  const card = (memory: MemoryRecord, where: 'own' | 'unassigned') => {
    const working = busy !== null
    const pendingAssignment = assignment?.memory.id === memory.id ? assignment : null
    return <article className="ln-review-card" key={memory.id} data-testid={`bot-memory-row-${memory.id}`} data-owner={where}>
      <h3 aria-label={uiAttribute('正文')}>{memory.currentBody ?? uiAttribute('正文已清除')}</h3>
      <p>
        {botMemoryKindLabel(memory.kind)} · {botMemoryStateLabel(memory)} · <UiText zh={"最近更新"} /> {new Date(memory.updatedAt).toLocaleString(language === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}
      </p>
      {memory.currentRetrievalKeys.length > 0 && <p role="group" aria-label={uiAttribute('检索词')}>
        {memory.currentRetrievalKeys.map(key => <span className="ln-artifact-badge" key={key}>{key}</span>)}
      </p>}
      {where === 'own'
        ? <div className="ln-member-row-actions">
            {memory.lifecycle === 'active' && <button type="button" className="ln-action" data-testid={`bot-memory-retire-${memory.id}`} disabled={working} onClick={() => { void lifecycle('memory.retire', memory) }}>{<UiText zh={"停止沿用"} />}</button>}
            {memory.lifecycle === 'retired' && memory.outgoingSuccessorIds.length === 0 && <button type="button" className="ln-action" data-testid={`bot-memory-reactivate-${memory.id}`} disabled={working} onClick={() => { void lifecycle('memory.reactivate', memory) }}>{<UiText zh={"重新沿用"} />}</button>}
            <button type="button" className="ln-action is-danger" data-testid={`bot-memory-forget-${memory.id}`} disabled={working} onClick={() => { setForgetting(memory.id); setError(''); setMessage('') }}>{<UiText zh={"永久遗忘"} />}</button>
          </div>
        : pendingAssignment
          ? <div className="ln-review-card" role="group" aria-label={uiAttribute('未分配')}>
              <p>{pendingAssignment.needsRefresh
                ? <UiText zh={"分配结果尚未确认。可以刷新核对，或重试同一请求；不会更换目标或请求编号。"} />
                : <UiText zh={"只有你选择的助手能读取这条记忆，不会复制给其他助手。原有版本、来源和沿用状态保留。"} />}</p>
              <div className="ln-member-row-actions">
                <button type="button" className="ln-action" disabled={working} onClick={() => { setAssignment(null); setError(''); setMessage('') }}>{<UiText zh={"取消"} />}</button>
                {pendingAssignment.needsRefresh && <button type="button" className="ln-action" data-testid={`bot-memory-assign-refresh-${memory.id}`} disabled={working} onClick={() => { void reconcileAssignment() }}>{<UiText zh={"刷新列表"} />}</button>}
                {pendingAssignment.needsRefresh
                  ? pendingAssignment.commandId && <button type="button" className="ln-action is-primary" data-testid={`bot-memory-assign-retry-${memory.id}`} disabled={working} onClick={() => { void assign(true) }}>{<UiText zh={"重试同一请求"} />}</button>
                  : <button type="button" className="ln-action is-primary" data-testid={`bot-memory-assign-confirm-${memory.id}`} disabled={working} onClick={() => { void assign() }}>{<UiText zh={"确认交给这个助手"} />}</button>}
              </div>
            </div>
          : <div className="ln-member-row-actions">
              <button type="button" className="ln-action is-primary" data-testid={`bot-memory-assign-${memory.id}`} disabled={working} onClick={() => { setAssignment({ memory, commandId: null, needsRefresh: false }); setError(''); setMessage('') }}>{<UiText zh={"交给某个助手"} />}</button>
              <button type="button" className="ln-action is-danger" data-testid={`bot-memory-forget-${memory.id}`} disabled={working} onClick={() => { setForgetting(memory.id); setError(''); setMessage('') }}>{<UiText zh={"永久遗忘"} />}</button>
            </div>}
      {forgetting === memory.id && <div className="ln-review-card" role="group" aria-label={uiAttribute('永久遗忘这条记忆？')}>
        <h3>{<UiText zh={"永久遗忘这条记忆？"} />}</h3>
        <p>{<UiText zh={"将清除正文、检索词与受控候选内容，且无法恢复。"} />} {<UiText zh={"不可撤销"} />}</p>
        <div className="ln-member-row-actions">
          <button type="button" className="ln-action" disabled={working} onClick={() => setForgetting(null)}>{<UiText zh={"取消"} />}</button>
          <button type="button" className="ln-action is-danger" data-testid={`bot-memory-confirm-forget-${memory.id}`} disabled={working} onClick={() => { void forget(memory) }}>{working ? uiAttribute('正在遗忘…') : uiAttribute('永久遗忘')}</button>
        </div>
      </div>}
    </article>
  }

  return <section className="ln-bot-memory" aria-label={uiAttribute('记忆')} aria-busy={loading} data-bot-memory={agent.agentId}>
    <div className="ln-settings-card-stack">
      <section className="ln-settings-card" aria-label={uiAttribute('记忆概览')}>
        <div className="ln-settings-card-head">
          <div><h3>{<UiText zh={"记忆"} />}</h3><p>{<UiText zh={"每个助手只记得自己的事，包括 Pi。同群消息可见，个人资料和长期记忆不共享。"} />}</p></div>
          <button type="button" className="ln-action" data-testid="bot-memory-refresh" disabled={disabled} onClick={() => { void refresh() }}><Icon name="refresh" size={14}/>{<UiText zh={"刷新"} />}</button>
        </div>
        <div className="ln-native-filter">
          <label className="ln-cap-search">
            <Icon name="search" size={15}/>
            <span className="ln-sr-only">{<UiText zh={"搜索记忆"} />}</span>
            <input type="search" data-testid="bot-memory-search" aria-label={uiAttribute('搜索记忆')} placeholder={uiAttribute('搜索记忆')} value={search} disabled={loading} onChange={event => setSearch(event.target.value)}/>
          </label>
        </div>
        <div className="ln-segment-tabs" role="group" aria-label={uiAttribute('记忆列表')}>
          {(['all', 'active', 'retired'] as const).map(value => <button type="button" key={value} data-testid={`bot-memory-filter-${value}`} className={filter === value ? 'is-selected' : ''} aria-pressed={filter === value} onClick={() => setFilter(value)}>{
            value === 'all' ? <UiText zh={"全部"} /> : value === 'active' ? <UiText zh={"正在沿用"} /> : <UiText zh={"已停止"} />
          }</button>)}
        </div>
        {error && <FormMessage error>{error}</FormMessage>}
        {message && <FormMessage>{message}</FormMessage>}
      </section>

      <section className="ln-settings-card" aria-label={uiAttribute('助手私有记忆')} data-testid="bot-memory-own">
        <div className="ln-settings-card-head">
          <div><h3>{<UiText zh={"助手私有记忆"} />}</h3></div>
          <span className="ln-status-pill">{sections.own.length}</span>
        </div>
        {loading && <p className="ln-native-help">{uiAttribute('正在读取记忆…')}</p>}
        {!loading && error && !library && <p className="ln-native-help">{uiAttribute('暂时无法读取记忆。')} <button type="button" className="ln-action" onClick={() => { void refresh() }}>{<UiText zh={"重试"} />}</button></p>}
        {!loading && library && sections.own.length === 0 && <p className="ln-native-help">{emptyCopy}</p>}
        {sections.own.map(memory => card(memory, 'own'))}
      </section>

      {sections.unassigned.length > 0 && <section className="ln-settings-card" aria-label={uiAttribute('未分配')} data-testid="bot-memory-unassigned">
        <div className="ln-settings-card-head">
          <div><h3>{<UiText zh={"未分配"} />}</h3><p>{<UiText zh={"任何助手都不能读取；你可以交给一个助手，或删除。"} />}</p></div>
          <span className="ln-status-pill">{sections.unassigned.length}</span>
        </div>
        {sections.unassigned.map(memory => card(memory, 'unassigned'))}
      </section>}
    </div>
  </section>
}
