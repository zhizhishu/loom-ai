// @vitest-environment happy-dom
/** Exercise the actual lazy Web settings entry and the standalone assistant tab.
 * RPCs below are fixtures; real phone Host round-trips live in scripts/lib/memory-web-ui.test.mjs.
 */
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentProfile,
  HearthReviewItem,
  MemoryLibraryView,
  MemoryRecord,
  StoredCommandResult
} from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { BotMemoryTab } from './BotMemoryTab'
import { MemorySection } from './SettingsPersonal'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = ((query: string) => ({
  matches: false, media: query, onchange: null,
  addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false
})) as unknown as typeof window.matchMedia

const at = '2026-12-01T10:00:00.000Z'
const agent: AgentProfile = {
  agentId: 'bot-a', displayName: 'Nova', avatarRef: null, accent: null, teamRole: '助手',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 1, createdAt: at, updatedAt: at, removedAt: null
}
const otherAgent: AgentProfile = { ...agent, agentId: 'bot-b', displayName: 'Orion', memberOrder: 1 }

const memory = (patch: Partial<MemoryRecord> & { id: string }): MemoryRecord => ({
  scope: 'companion', kind: 'preference', creationOrigin: 'user',
  companionAgentId: 'bot-a', relationshipAgentIds: [], direction: null, directedActorAgentId: null,
  lifecycle: 'active', currentRevisionId: 'revision-1', currentBody: '初始正文', currentBodyUtf8Bytes: 12,
  currentRetrievalKeys: [], reviewAfter: null, reviewDue: false,
  outgoingSuccessorIds: [], incomingPredecessorIds: [],
  version: 3, createdAt: at, updatedAt: at, retiredAt: null, forgottenAt: null, revisions: [],
  ...patch
})

const ownMemory = memory({
  id: 'own-1', currentBody: '这个助手自己的偏好', currentBodyUtf8Bytes: 27,
  currentRetrievalKeys: ['沟通风格']
})
const retiredMemory = memory({
  id: 'own-retired', lifecycle: 'retired', retiredAt: at, currentBody: '已经停用的旧约定'
})
const otherMemory = memory({ id: 'other-1', companionAgentId: 'bot-b', currentBody: '另一个助手的正文' })
const library: MemoryLibraryView = { memories: [ownMemory, retiredMemory, otherMemory], capacities: [] }

const reviewItem: HearthReviewItem = {
  reviewItemId: 'review-1', requestedAction: 'add', status: 'pending', stale: false, version: 1,
  candidateKind: 'preference', candidateBody: '候选正文', candidateRetrievalKeys: ['候选'],
  targetMemoryId: null, baseRevisionId: null, sourceAgentId: 'bot-a', sourceThreadId: 'thread-1',
  sourceAgentRunId: 'run-1', sourceExecutionEpoch: 1, acceptedMemoryId: null, acceptedRevisionId: null,
  resolvedByUserId: null, invalidationReason: null, editedBeforeAcceptance: null,
  createdAt: at, resolvedAt: null
}

const applied = (method: string): StoredCommandResult => ({
  commandId: 'command', commandType: method, status: 'applied', code: 'ok', payload: {},
  resultEntity: null, recordedAt: at
})

const mounted: Array<{ root: Root; host: HTMLElement }> = []
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => { root.unmount() })
    host.remove()
  }
})

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (check()) return
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  if (check()) return
  throw new Error('timed out waiting for UI')
}

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(element)
    await flush()
    await flush()
  })
  return host
}

async function clickElement(element: Element | null): Promise<void> {
  if (!element) throw new Error('missing clickable element')
  await act(async () => {
    ;(element as HTMLElement).click()
    await flush()
  })
}

async function setValue(element: HTMLInputElement | HTMLTextAreaElement | null, value: string): Promise<void> {
  if (!element) throw new Error('missing input element')
  await act(async () => {
    const prototype = element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
  })
}

function buttonWithText(root: ParentNode, text: string): HTMLButtonElement | null {
  return [...root.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent?.trim() === text) ?? null
}

function memoryClient(request: ReturnType<typeof vi.fn>): ThreadClient {
  return {
    request,
    onEvent: () => () => {},
    onInvalidated: () => () => {}
  } as unknown as ThreadClient
}

const listReviews = 'memory.hearthReviewItems.list'
const acceptReview = 'memory.hearthReviewItems.accept'
const rejectReview = 'memory.hearthReviewItems.reject'
const id = (root: ParentNode, value: string) => root.querySelector<HTMLElement>(`[data-testid="${value}"]`)

type RequestParams = { commandId?: string; command?: Record<string, unknown> }
function fixture(handler?: (method: string, params: RequestParams) => unknown) {
  return vi.fn(async (method: string, params: RequestParams = {}) => handler?.(method, params)
    ?? (method === 'memory.list' ? library : method === listReviews ? [] : applied(method)))
}

function assertLegalKeys(value: unknown): void {
  expect(Array.isArray(value)).toBe(true)
  const keys = value as string[]
  expect(keys.length).toBeGreaterThanOrEqual(1)
  expect(keys.length).toBeLessThanOrEqual(3)
  const encoder = new TextEncoder()
  let total = 0
  for (const key of keys) {
    expect(typeof key).toBe('string')
    expect(key).toBe(key.trim())
    expect(/[|\p{Cc}]/u.test(key)).toBe(false)
    expect(['memory', 'remember', 'important', 'general', 'note', 'thing', 'stuff', '记忆', '重要', '通用', '其他']).not.toContain(key.toLowerCase())
    const bytes = encoder.encode(key).length
    expect(bytes).toBeGreaterThanOrEqual(2)
    expect(bytes).toBeLessThanOrEqual(24)
    total += bytes
  }
  expect(total).toBeLessThanOrEqual(48)
}

async function mountSettings(request: ReturnType<typeof fixture>): Promise<HTMLElement> {
  const client = memoryClient(request)
  const host = await mount(
    <ThreadClientProvider client={client}>
      <MemorySection agents={[agent, otherAgent]} environment={{ client } as unknown as BusinessEnvironment}
        theme="day" onTheme={() => {}} onConnections={() => {}} onRuntime={() => {}} />
    </ThreadClientProvider>
  )
  await waitFor(() => Boolean(id(host, 'memory-row-own-1')))
  return host
}

describe('Memory settings: single-column feed', () => {
  it('filters by assistant, preselects the filtered owner and creates from the body alone', async () => {
    const request = fixture()
    const host = await mountSettings(request)
    expect(id(host, 'memory-suggestions-banner')).toBeNull()
    expect(host.querySelector('[data-memory-owner="unassigned"]')).toBeNull()
    expect(id(host, 'memory-row-other-1')).not.toBeNull()

    await clickElement(host.querySelector('[data-memory-owner="bot-b"]'))
    expect(id(host, 'memory-row-own-1')).toBeNull()
    expect(id(host, 'memory-row-other-1')?.textContent).toContain(otherMemory.currentBody)
    await clickElement(id(host, 'memory-create-button'))
    const form = document.querySelector<HTMLElement>('.memory-editor-dialog')!
    expect(form.querySelector('#memory-key-input')).toBeNull()
    await setValue(form.querySelector('#memory-body-input'), '用条目记录本周进展')
    const save = id(form, 'memory-save') as HTMLButtonElement
    expect(save.disabled).toBe(false)
    await clickElement(save)
    const params = request.mock.calls.find(([method]) => method === 'memory.create')?.[1]
    expect(params).toMatchObject({ commandId: expect.any(String), command: {
      scope: 'companion', kind: 'preference', body: '用条目记录本周进展', companionAgentId: 'bot-b',
      relationshipAgentIds: [], direction: null, directedActorAgentId: null, reviewAfter: null
    } })
    assertLegalKeys(params?.command?.retrievalKeys)
    await waitFor(() => !document.querySelector('.memory-editor-dialog'))
    await clickElement(host.querySelector('[data-memory-owner="all"]'))
    expect(id(host, 'memory-row-own-1')).not.toBeNull()
  })

  it('revises the selected card in place with its authoritative revision and version', async () => {
    const request = fixture()
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-revise-own-1'))
    const row = id(host, 'memory-row-own-1')!
    expect(document.querySelector('.memory-editor-dialog')).toBeNull()
    const input = row.querySelector<HTMLTextAreaElement>('textarea')!
    expect(input.value).toBe(ownMemory.currentBody)
    await setValue(input, '部署后核对冒烟结果')
    await clickElement(id(row, 'memory-inline-save-own-1'))
    const params = request.mock.calls.find(([method]) => method === 'memory.revise')?.[1]
    expect(params).toMatchObject({ commandId: expect.any(String), command: {
      memoryId: 'own-1', expectedVersion: 3, baseRevisionId: 'revision-1', body: '部署后核对冒烟结果'
    } })
    assertLegalKeys(params?.command?.retrievalKeys)
  })

  it('requires the centered alert dialog to confirm before forgetting', async () => {
    const request = fixture()
    const host = await mountSettings(request)
    const open = () => clickElement(id(host, 'memory-forget-own-1'))
    const dialog = () => document.querySelector<HTMLElement>('.ln-confirm-dialog[role="alertdialog"]')!
    await open()
    expect(dialog().textContent).toContain('将清除正文、检索词与受控候选内容，且无法恢复。')
    await clickElement(buttonWithText(dialog(), '取消'))
    expect(request.mock.calls.filter(([method]) => method === 'memory.forget')).toHaveLength(0)
    await open()
    await clickElement(dialog().querySelector('button.is-danger'))
    expect(request.mock.calls.filter(([method]) => method === 'memory.forget')).toEqual([
      ['memory.forget', { commandId: expect.any(String), command: { memoryId: 'own-1', expectedVersion: 3 } }]
    ])
  })
})

describe('Inline suggestion actions (fixture receipts)', () => {
  const memoryWrites = (calls: Array<[string, RequestParams?]>) =>
    calls.filter(([m]) => m.startsWith('memory.') && m !== listReviews && m !== 'memory.list')

  for (const action of ['approve', 'edit', 'reject'] as const) {
    it(`${action}: dispatches only the intended mutations and removes resolved suggestions`, async () => {
      let pending = true
      const accepted = memory({ id: 'accepted-memory', currentBody: reviewItem.candidateBody, version: 4, currentRevisionId: 'accepted-revision' })
      const request = fixture(method => {
        if (method === listReviews) return pending ? [reviewItem] : []
        if (method === 'memory.list') return { ...library, memories: pending ? library.memories : [...library.memories, accepted] }
        if (method === acceptReview || method === rejectReview) {
          pending = false
          return { ...applied(method), payload: method === acceptReview ? { acceptedMemoryId: accepted.id } : {} }
        }
      })
      const host = await mountSettings(request)
      const banner = id(host, 'memory-suggestions-banner')!
      expect(banner.textContent).toContain(reviewItem.candidateBody)
      expect(document.querySelector('.memory-review-dialog')).toBeNull()
      await clickElement(id(banner, `memory-suggestion-${action}-review-1`))
      if (action === 'edit') {
        const row = id(banner, 'memory-suggestion-review-1')!
        const draft = row.querySelector<HTMLTextAreaElement>('textarea')!
        expect(draft.value).toBe(reviewItem.candidateBody)
        await setValue(draft, ' 先写结论，再给依据 ')
        await clickElement(id(row, 'memory-suggestion-save-review-1'))
      }
      await waitFor(() => !id(host, 'memory-suggestions-banner'))
      const writes = memoryWrites(request.mock.calls)
      expect(writes.map(([method]) => method)).toEqual(action === 'edit' ? [acceptReview, 'memory.revise']
        : [action === 'approve' ? acceptReview : rejectReview])
      expect(writes[0][1]).toMatchObject({ commandId: expect.any(String), command: { reviewItemId: 'review-1', expectedReviewItemVersion: 1 } })
      if (action === 'edit') {
        expect(writes[1][1]).toMatchObject({ commandId: expect.any(String), command: {
          memoryId: accepted.id, expectedVersion: 4, baseRevisionId: 'accepted-revision', body: '先写结论，再给依据'
        } })
        assertLegalKeys(writes[1][1]?.command?.retrievalKeys)
      }
    })
  }

  it('only migrates an edited suggestion without an accepted ID if the same version is still pending', async () => {
    let pending = true
    const request = fixture(method => {
      if (method === listReviews) return pending ? [reviewItem] : []
      if (method === rejectReview) pending = false
      return undefined
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-edit-review-1'))
    const row = id(host, 'memory-suggestion-review-1')!
    await setValue(row.querySelector('textarea'), '先给可执行的建议')
    await clickElement(id(row, 'memory-suggestion-save-review-1'))
    const writes = memoryWrites(request.mock.calls)
    expect(writes.map(([m]) => m)).toEqual([acceptReview, rejectReview, 'memory.create'])
    expect(writes[1][1]?.command).toMatchObject({ reviewItemId: reviewItem.reviewItemId, expectedReviewItemVersion: 1 })
    expect(writes[2][1]?.command).toMatchObject({ scope: 'companion', companionAgentId: reviewItem.sourceAgentId, body: '先给可执行的建议' })
    assertLegalKeys(writes[2][1]?.command?.retrievalKeys)
  })

  it('does not turn a real Core-style refusal into a saved or rejected suggestion', async () => {
    const request = fixture(method => method === listReviews ? [reviewItem] : method === acceptReview
      ? { ...applied(method), status: 'rejected', code: 'memory.scope_forbidden' } : undefined)
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-approve-review-1'))
    await waitFor(() => host.querySelector('[role="alert"]')?.textContent?.includes('当前服务不允许直接采纳') === true)
    expect(id(host, 'memory-suggestion-review-1')).not.toBeNull()
    expect(memoryWrites(request.mock.calls).map(([m]) => m)).toEqual([acceptReview])
  })
})

describe('BotMemoryTab create / revise / forget', () => {
  it('creates for the current assistant without showing a retrieval-key field', async () => {
    const request = fixture()
    const host = await mount(<BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />)
    await clickElement(id(host, 'bot-memory-create'))
    const form = document.querySelector<HTMLElement>('.memory-editor-dialog')!
    expect(form.querySelector('#memory-key-input, #bot-memory-key-input')).toBeNull()
    await setValue(form.querySelector('#bot-memory-body-input'), '先写结论')
    await clickElement(id(form, 'bot-memory-save'))
    const params = request.mock.calls.find(([m]) => m === 'memory.create')?.[1]
    expect(params?.command).toMatchObject({ scope: 'companion', kind: 'preference', body: '先写结论', companionAgentId: agent.agentId })
    assertLegalKeys(params?.command?.retrievalKeys)
  })

  it('revises within the current assistant’s own card', async () => {
    const request = fixture()
    const host = await mount(<BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />)
    await clickElement(id(host, 'bot-memory-revise-own-1'))
    const row = id(host, 'bot-memory-row-own-1')!
    const input = row.querySelector<HTMLTextAreaElement>('textarea')!
    expect(input.value).toBe(ownMemory.currentBody)
    await setValue(input, '先附核验路径')
    await clickElement(id(row, 'bot-memory-inline-save-own-1'))
    const params = request.mock.calls.find(([m]) => m === 'memory.revise')?.[1]
    expect(params).toMatchObject({ commandId: expect.any(String), command: {
      memoryId: 'own-1', expectedVersion: 3, baseRevisionId: 'revision-1', body: '先附核验路径'
    } })
    assertLegalKeys(params?.command?.retrievalKeys)
  })

  it('keeps the forget confirmation inside an independent mount and commits only after confirm', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(
      <BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />
    )
    await clickElement(host.querySelector('[data-testid="bot-memory-forget-own-1"]'))
    expect(host.textContent).toContain('将清除正文、检索词与受控候选内容，且无法恢复。')
    expect(request.mock.calls.map(([method]) => method)).toEqual(['memory.list'])
    const dialog = host.querySelector<HTMLElement>('.memory-forget-confirm')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('role')).toBe('alertdialog')
    await clickElement(host.querySelector('[data-testid="bot-memory-confirm-forget-own-1"]'))
    const call = request.mock.calls.find(([method]) => method === 'memory.forget')
    expect(call?.[1]).toMatchObject({
      commandId: expect.any(String),
      command: { memoryId: 'own-1', expectedVersion: 3 }
    })
  })

  it('shows a forget failure inside the dialog instead of closing it', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'memory.list') return library
      if (method === 'memory.forget') throw new Error('network lost')
      return applied(method)
    })
    const host = await mount(
      <BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />
    )
    await clickElement(host.querySelector('[data-testid="bot-memory-forget-own-1"]'))
    await clickElement(host.querySelector('[data-testid="bot-memory-confirm-forget-own-1"]'))
    expect(host.querySelector('.memory-forget-confirm')).not.toBeNull()
    expect(host.querySelector('.memory-forget-error')?.textContent).toContain('network lost')
  })

  it('uses Controls.ConfirmDialog on body when mounted inside an outer surface dialog', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(
      <div className="ln-surface-dialog">
        <BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />
      </div>
    )
    await clickElement(host.querySelector('[data-testid="bot-memory-forget-own-1"]'))
    expect(host.querySelector('.memory-forget-confirm')).toBeNull()
    const confirm = document.querySelector<HTMLElement>('.ln-confirm-dialog:not(.memory-forget-confirm)')
    expect(confirm).not.toBeNull()
    await clickElement(buttonWithText(confirm!, '永久遗忘'))
    expect(request.mock.calls.some(([method]) => method === 'memory.forget')).toBe(true)
  })

  it('closes an open editor when the selected assistant changes', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(<BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />)
      await flush()
    })
    await clickElement(host.querySelector('[data-testid="bot-memory-create"]'))
    expect(document.querySelector('.memory-editor-dialog')).not.toBeNull()
    await act(async () => {
      root.render(<BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={otherAgent} />)
      await flush()
      await flush()
    })
    expect(document.querySelector('.memory-editor-dialog')).toBeNull()
  })
})
