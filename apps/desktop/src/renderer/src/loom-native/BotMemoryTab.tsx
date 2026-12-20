// 出处：reference/agenteam/agenteam-web/src/features/memory/components/memory-detail-page.tsx:30-92
// （MIT，reference/agenteam/LICENSE:1-21，全目录见 reference/UPSTREAMS.md）：只借「按 agent 的
// 页头 + 工具栏 + 卡片列表 + 每条动作（编辑/删除）」这一层结构。上游用 Next.js 路由、企业上下文和
// 自己的 REST（`/agents/{id}/memories`、MemoryEditor、MemoryDeleteDialog），这些在 LOOM 都不存在，
// 因此数据一律走本仓既有通道，不新造后端方法：
//   读 memory.list（application.rs:11420-11424 → MemoryService::list）
//   写 memory.assign（web_commands.rs:135 / memory.rs:377-388）、memory.retire、memory.reactivate、
//   memory.forget（web_commands.rs:138-140 / memory.rs:390-392，命令体只有 memoryId + expectedVersion）、
//   memory.create / memory.revise（web_commands.rs:136-137 / memory.rs:824-928）。
// 归属判定全部复用 loom-native/memory-ownership.ts:3-52：isUnassignedMemory / memoryOwnerId /
// memoryOwnershipGroups / memoryAssignmentRequest / memoryAssignmentUnresolved /
// memoryAssignmentRetryRequest。这里只做「本 Bot 自己的记忆 + 未分配旧记忆」两栏，不复制共享记忆页；
// 新增与修订只写当前助手的 companion 记忆，空闲的未分配旧记忆仍只能显式 memory.assign。
import { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { AgentProfile, AssignMemoryCommand, MemoryKind, MemoryLibraryView, MemoryRecord, StoredCommandResult } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { newCommandId } from '../../../shared/command-id'
import { presentErrorMessage, readErrorMessage } from '../error-message'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'
import { MemoryContentFields, splitRetrievalKeys, validateMemoryContent } from '../MemoryContentFields'
import { ConfirmDialog, FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import './memory-native.css'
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

const RETRIEVAL_KEY_MIN_BYTES = 2
const RETRIEVAL_KEY_MAX_BYTES = 24
const RETRIEVAL_KEYS_TOTAL_MAX_BYTES = 48
const RESERVED_RETRIEVAL_KEYS = new Set([
  'memory', 'remember', 'important', 'general', 'note', 'thing', 'stuff',
  '记忆', '重要', '通用', '其他'
])
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length

function truncateToUtf8Bytes(value: string, maximum: number): string {
  let result = ''
  for (const character of value) {
    if (utf8Bytes(result + character) > maximum) break
    result += character
  }
  return result
}

function normalizedRetrievalKey(raw: string): string | null {
  let key = raw.trim().replace(/^[._-]+|[._-]+$/g, '').toLocaleLowerCase()
  if (utf8Bytes(key) > RETRIEVAL_KEY_MAX_BYTES) key = truncateToUtf8Bytes(key, RETRIEVAL_KEY_MAX_BYTES)
  if (utf8Bytes(key) < RETRIEVAL_KEY_MIN_BYTES) return null
  if (RESERVED_RETRIEVAL_KEYS.has(key)) return null
  if (/[\u0000-\u001f|]/.test(key)) return null
  return key
}

/**
 * Core rejects an empty Retrieval Key list (memory.rs:2518-2535), so a user who leaves the
 * optional keys blank still needs a legal request. Extract at most three stable phrases from
 * the body, skipping one-character tokens, generic reserved words, pipes and control values.
 * The fallback keeps even a one-character or entirely generic body renderable without ever
 * sending an empty array.
 */
export function suggestedRetrievalKeys(body: string): string[] {
  const keys: string[] = []
  let totalBytes = 0
  const add = (raw: string): void => {
    if (keys.length >= 3) return
    const key = normalizedRetrievalKey(raw)
    if (!key || keys.includes(key)) return
    const bytes = utf8Bytes(key)
    if (totalBytes + bytes > RETRIEVAL_KEYS_TOTAL_MAX_BYTES) return
    keys.push(key)
    totalBytes += bytes
  }
  const cleaned = body.replace(/[|｜\u0000-\u001f]+/g, ' ')
  for (const match of cleaned.matchAll(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}|[A-Za-z0-9][A-Za-z0-9._-]*/g)) {
    add(match[0])
  }
  if (keys.length > 0) return keys
  const compact = cleaned.replace(/[\s,，。.;；:：!?！？、/\\()[\]{}'"“”‘’<>《》【】—…·]+/g, '')
  let fallback = truncateToUtf8Bytes((compact || '记录').toLocaleLowerCase(), RETRIEVAL_KEY_MAX_BYTES)
  if (utf8Bytes(fallback) < RETRIEVAL_KEY_MIN_BYTES) fallback = fallback ? fallback + fallback : '记录1'
  if (RESERVED_RETRIEVAL_KEYS.has(fallback)) fallback = truncateToUtf8Bytes(`${fallback}1`, RETRIEVAL_KEY_MAX_BYTES)
  return [fallback]
}

interface BotMemoryDraft {
  kind: MemoryKind
  body: string
  retrievalKeys: string
  keyInput: string
}

type BotMemoryEditor = { kind: 'create' } | { kind: 'revise'; memory: MemoryRecord } | null

const emptyBotMemoryDraft: BotMemoryDraft = { kind: 'preference', body: '', retrievalKeys: '', keyInput: '' }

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
  const [forgetTarget, setForgetTarget] = useState<MemoryRecord | null>(null)
  const [forgetNested, setForgetNested] = useState(false)
  const [forgetContainer, setForgetContainer] = useState<HTMLDivElement | null>(null)
  const forgetTrigger = useRef<HTMLElement | null>(null)
  const [editor, setEditor] = useState<BotMemoryEditor>(null)
  const [draft, setDraft] = useState<BotMemoryDraft>(emptyBotMemoryDraft)
  const [assignment, setAssignment] = useState<{ memory: MemoryRecord; commandId: string | null; needsRefresh: boolean } | null>(null)
  const client = environment.client
  const theme = memoryTheme()

  useEffect(() => {
    const ticket = ++generation.current
    pending.current = false
    setLibrary(null); setLoading(true); setBusy(null); setError(''); setMessage('')
    setSearch(''); setFilter('all'); setForgetTarget(null); setAssignment(null)
    setEditor(null); setDraft(emptyBotMemoryDraft)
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
      if (ticket === generation.current) {
        pending.current = false
        setBusy(null)
      }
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
      if (ticket === generation.current) {
        pending.current = false
        setBusy(null)
      }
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

  const forget = (memory: MemoryRecord): Promise<void> => {
    const ticket = generation.current
    return mutate(`memory.forget:${memory.id}`, async () => {
      const result = await client.request<StoredCommandResult>('memory.forget', {
        commandId: newCommandId(),
        command: { memoryId: memory.id, expectedVersion: memory.version }
      })
      assertApplied(result)
      if (ticket === generation.current) setForgetTarget(null)
      return null
    })
  }

  const openForget = (memory: MemoryRecord, trigger: HTMLElement | null): void => {
    forgetTrigger.current = trigger
    setForgetNested(Boolean(trigger?.closest('.ln-surface-dialog, .app-dialog, [role="dialog"]')))
    setForgetTarget(memory)
    setError('')
    setMessage('')
  }

  const closeForget = (): void => {
    if (forgetTarget !== null && busy === `memory.forget:${forgetTarget.id}`) return
    setForgetTarget(null)
    window.requestAnimationFrame(() => {
      if (forgetTrigger.current?.isConnected) forgetTrigger.current.focus({ preventScroll: true })
    })
  }

  const openCreate = (): void => {
    setDraft(emptyBotMemoryDraft)
    setEditor({ kind: 'create' })
    setError('')
    setMessage('')
  }

  const openRevise = (memory: MemoryRecord): void => {
    if (!memory.currentRevisionId) return
    setDraft({
      kind: memory.kind ?? 'preference',
      body: memory.currentBody ?? '',
      retrievalKeys: memory.currentRetrievalKeys.join(', '),
      keyInput: ''
    })
    setEditor({ kind: 'revise', memory })
    setError('')
    setMessage('')
  }

  const closeEditor = (): void => {
    if (busy !== null) return
    setEditor(null)
  }

  const manualKeys = splitRetrievalKeys([draft.retrievalKeys, draft.keyInput].join(','))
  const validation = validateMemoryContent(draft)
  const autoKeys = suggestedRetrievalKeys(draft.body)
  const submitKeys = manualKeys.length > 0 ? manualKeys : autoKeys
  const bodyBytes = utf8Bytes(draft.body)
  const editedMemory = editor?.kind === 'revise' ? editor.memory : null
  const editorUnchanged = editedMemory !== null
    && draft.body.trim() === (editedMemory.currentBody ?? '').trim()
    && submitKeys.map(key => key.toLocaleLowerCase()).join('\u0000')
      === editedMemory.currentRetrievalKeys.map(key => key.toLocaleLowerCase()).join('\u0000')
  const editorValid = Boolean(draft.body.trim()) && bodyBytes <= 2048 && !editorUnchanged
    && (manualKeys.length > 0 ? validation.valid : autoKeys.length > 0)

  const saveEditor = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    const current = editor
    if (!current || pending.current || !editorValid) return
    const ticket = generation.current
    const body = draft.body.trim()
    const retrievalKeys = submitKeys
    pending.current = true
    setBusy(current.kind === 'create' ? 'memory.create' : `memory.revise:${current.memory.id}`)
    setError('')
    setMessage('')
    try {
      try {
        const result = current.kind === 'create'
          ? await client.request<StoredCommandResult>('memory.create', {
              commandId: newCommandId(),
              command: {
                scope: 'companion',
                kind: draft.kind,
                body,
                retrievalKeys,
                companionAgentId: agent.agentId,
                relationshipAgentIds: [],
                direction: null,
                directedActorAgentId: null,
                reviewAfter: null
              }
            })
          : await client.request<StoredCommandResult>('memory.revise', {
              commandId: newCommandId(),
              command: {
                memoryId: current.memory.id,
                expectedVersion: current.memory.version,
                baseRevisionId: current.memory.currentRevisionId,
                body,
                retrievalKeys,
                reviewAfter: current.memory.reviewAfter
              }
            })
        assertApplied(result)
      } catch (cause) {
        if (ticket !== generation.current) return
        if (cause instanceof MemoryCommandRejected && cause.code === 'memory.no_change') {
          setError(uiAttribute('正文和检索词没有变化，无需保存。'))
          return
        }
        if (cause instanceof MemoryCommandRejected && isMemoryConflict(cause.code)) {
          try {
            const next = await client.request<MemoryLibraryView>('memory.list')
            if (ticket !== generation.current) return
            setLibrary(next)
            const latest = current.kind === 'revise'
              ? next.memories.find(memory => memory.id === current.memory.id)
              : undefined
            // Never rebase an old draft onto a newer Revision while the user is still looking at it.
            // Close the editor and require an explicit reopen against the refreshed authority.
            setEditor(null)
            setError(latest && memoryOwnerId(latest) === agent.agentId
              ? uiAttribute('记忆版本已变化，已刷新列表。请重新打开修订并核对最新内容。')
              : uiAttribute('记忆归属已变化，请查看最新列表。'))
          } catch {
            setEditor(null)
            setError(uiAttribute('记忆版本或归属已变化，请先刷新再确认。'))
          }
          return
        }
        setError(botMemoryErrorMessage(cause))
        return
      }
      if (ticket !== generation.current) return
      setEditor(null)
      setMessage(uiAttribute('记忆已保存'))
      try {
        const next = await client.request<MemoryLibraryView>('memory.list')
        if (ticket === generation.current) setLibrary(next)
      } catch {
        if (ticket === generation.current) setError(uiAttribute('已保存，列表刷新失败。'))
      }
    } finally {
      if (ticket === generation.current) {
        pending.current = false
        setBusy(null)
      }
    }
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
      if (ticket === generation.current) {
        pending.current = false
        setBusy(null)
      }
    }
  }

  const disabled = busy !== null || loading
  const forgetBusy = forgetTarget !== null && busy === `memory.forget:${forgetTarget.id}`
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
            {memory.currentRevisionId && <button type="button" className="ln-action" data-testid={`bot-memory-revise-${memory.id}`} disabled={working} onClick={() => openRevise(memory)}>{<UiText zh={"修订"} />}</button>}
            {memory.lifecycle === 'active' && <button type="button" className="ln-action" data-testid={`bot-memory-retire-${memory.id}`} disabled={working} onClick={() => { void lifecycle('memory.retire', memory) }}>{<UiText zh={"停止沿用"} />}</button>}
            {memory.lifecycle === 'retired' && memory.outgoingSuccessorIds.length === 0 && <button type="button" className="ln-action" data-testid={`bot-memory-reactivate-${memory.id}`} disabled={working} onClick={() => { void lifecycle('memory.reactivate', memory) }}>{<UiText zh={"重新沿用"} />}</button>}
            <button type="button" className="ln-action is-danger" data-testid={`bot-memory-forget-${memory.id}`} disabled={working} onClick={event => openForget(memory, event.currentTarget)}>{<UiText zh={"永久遗忘"} />}</button>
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
              <button type="button" className="ln-action is-danger" data-testid={`bot-memory-forget-${memory.id}`} disabled={working} onClick={event => openForget(memory, event.currentTarget)}>{<UiText zh={"永久遗忘"} />}</button>
            </div>}
    </article>
  }

  return <section className="ln-bot-memory" aria-label={uiAttribute('记忆')} aria-busy={loading} data-bot-memory={agent.agentId}>
    <div className="ln-settings-card-stack">
      <section className="ln-settings-card" aria-label={uiAttribute('记忆概览')}>
        <div className="ln-settings-card-head">
          <div><h3>{<UiText zh={"记忆"} />}</h3><p>{<UiText zh={"每个助手只记得自己的事，包括 Pi。同群消息可见，个人资料和长期记忆不共享。"} />}</p></div>
          <div className="ln-member-row-actions bot-memory-head-actions">
            <button type="button" className="ln-action" data-testid="bot-memory-refresh" disabled={disabled} onClick={() => { void refresh() }}><Icon name="refresh" size={14}/>{<UiText zh={"刷新"} />}</button>
            <button type="button" className="ln-action is-primary" data-testid="bot-memory-create" disabled={disabled} onClick={openCreate}><Icon name="plus" size={14}/>{<UiText zh={"新增记忆"} />}</button>
          </div>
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

    <SurfaceDialog
      open={editor !== null}
      title={editor?.kind === 'revise' ? uiAttribute('修订记忆') : uiAttribute('新增记忆')}
      description={uiAttribute('写清楚希望助手记住的事，不要填写密码等敏感信息。检索词只用来帮你查找。')}
      theme={theme}
      onClose={closeEditor}
      className="memory-editor-dialog"
      closeLabel={uiAttribute('关闭')}
    >
      <form className="memory-dialog-form bot-memory-editor-form" onSubmit={event => { void saveEditor(event) }}>
        <div className="memory-dialog-body bot-memory-editor-body">
          {editedMemory
            ? <div className="memory-editor-context"><Icon name="bulb" size={16}/><span>{botMemoryKindLabel(draft.kind)}</span><span>·</span><span>{editedMemory.currentRevisionId ? <UiText zh={"助手私有记忆"} /> : <UiText zh={"正文已清除"} />}</span></div>
            : <div className="bot-memory-kind" role="radiogroup" aria-label={uiAttribute('类型')}>
                {(['preference', 'agreement', 'lesson'] as const).map(value => <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={draft.kind === value}
                  className={draft.kind === value ? 'is-selected' : ''}
                  data-testid={`bot-memory-kind-${value}`}
                  disabled={busy !== null}
                  onClick={() => setDraft(current => ({ ...current, kind: value }))}
                >{botMemoryKindLabel(value)}</button>)}
              </div>}
          <MemoryContentFields
            draft={draft}
            disabled={busy !== null}
            idPrefix="bot-memory"
            onChange={content => setDraft(current => ({ ...current, ...content }))}
          />
          <p className="ln-native-help bot-memory-editor-note">{manualKeys.length === 0
            ? <UiText zh={"不填检索词时，会根据正文自动提取。"} />
            : <UiText zh={"检索词只用来帮你查找这条记忆，不会改变正文。"} />}</p>
          {manualKeys.length === 0 && draft.body.trim() && <p className="bot-memory-auto-keys" data-testid="bot-memory-auto-keys">{uiAttribute('将自动使用检索词：{0}', autoKeys.join('、'))}</p>}
          {editorUnchanged && <p className="bot-memory-editor-note" role="status">{uiAttribute('正文和检索词没有变化，无需保存。')}</p>}
          {error && <FormMessage error>{error}</FormMessage>}
        </div>
        <footer className="memory-dialog-footer bot-memory-editor-footer">
          <button type="button" className="ln-action" disabled={busy !== null} onClick={closeEditor}><UiText zh={"取消"} /></button>
          <button type="submit" className="ln-action is-primary" data-testid="bot-memory-save" disabled={!editorValid || busy !== null}>{busy !== null ? <UiText zh={"正在保存…"} /> : editor?.kind === 'revise' ? <UiText zh={"保存修订"} /> : <UiText zh={"保存记忆"} />}</button>
        </footer>
      </form>
    </SurfaceDialog>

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
}
