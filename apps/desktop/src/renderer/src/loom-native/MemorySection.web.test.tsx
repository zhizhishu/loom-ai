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

type RequestParams = { enabled?: boolean; autoApply?: boolean; commandId?: string; command?: Record<string, unknown> }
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

async function mountSettings(request: ReturnType<typeof fixture>, readySelector = '[data-testid="memory-row-own-1"]'): Promise<HTMLElement> {
  const client = memoryClient(request)
  const host = await mount(
    <ThreadClientProvider client={client}>
      <MemorySection agents={[agent, otherAgent]} environment={{ client } as unknown as BusinessEnvironment}
        theme="day" onTheme={() => {}} onConnections={() => {}} onRuntime={() => {}} />
    </ThreadClientProvider>
  )
  await waitFor(() => Boolean(host.querySelector(readySelector)))
  return host
}

describe('Memory settings: single-column feed', () => {
  it('offers an empty library as a reference, not a promise to follow memory in every chat', async () => {
    const host = await mountSettings(fixture(method => method === 'memory.list' ? { memories: [], capacities: [] } : undefined), '.ln-mem-empty')
    expect(host.querySelector('.ln-mem-header p')?.textContent).toBe('每位助手的记忆相互独立。')
    expect(host.querySelector('.ln-mem-empty h3')?.textContent).toBe('还没有记忆')
    expect(host.querySelector('.ln-mem-empty')?.textContent).toContain('写下偏好，供助手在相关对话中参考。')
    expect(host.textContent).not.toContain('每次对话都会照着做')
  })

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

describe('Per-assistant suggestions (fixture receipts)', () => {
  const writes = (calls: Array<[string, RequestParams?]>) => calls.filter(([m]) =>
    [acceptReview, rejectReview, 'memory.revise', 'memory.create'].includes(m))
  const accepted = (id: string) => ({ ...applied(acceptReview), commandId: id, payload: {
    reviewItemId: reviewItem.reviewItemId, status: 'accepted', memoryId: 'settled', revisionId: 'r2', companionAgentId: agent.agentId
  } })
  const foreign = { ...reviewItem, reviewItemId: 'foreign', sourceAgentId: otherAgent.agentId }
  for (const surface of ['settings', 'assistant'] as const) {
    it(`${surface}: a pending add with a stale source can only be dismissed`, async () => {
      let dismissed = false
      const request = fixture((method, params) => {
        if (method === listReviews) return dismissed ? [] : [{ ...reviewItem, stale: true }]
        if (method === rejectReview) {
          dismissed = true
          return { ...applied(method), commandId: params.commandId, payload: { reviewItemId: reviewItem.reviewItemId, status: 'rejected' } }
        }
      })
      const host = surface === 'settings' ? await mountSettings(request)
        : await mount(<BotMemoryTab environment={{ client: memoryClient(request) } as BusinessEnvironment} agent={agent} />)
      const row = id(host, 'memory-suggestion-review-1')!
      expect(row.textContent).toContain('提议来源不可用')
      for (const action of ['accept', 'edit'] as const) {
        const button = id(row, `memory-suggestion-${action}-review-1`) as HTMLButtonElement
        expect(button.disabled).toBe(true)
        await clickElement(button)
      }
      expect(row.querySelector('textarea')).toBeNull()
      expect(writes(request.mock.calls)).toHaveLength(0)
      const dismiss = id(row, 'memory-suggestion-reject-review-1') as HTMLButtonElement
      expect(dismiss.disabled).toBe(false)
      await clickElement(dismiss)
      await waitFor(() => !id(host, 'memory-suggestion-review-1'))
      expect(writes(request.mock.calls)).toEqual([[rejectReview, {
        commandId: expect.any(String), command: { reviewItemId: reviewItem.reviewItemId, expectedReviewItemVersion: reviewItem.version }
      }]])
    })

    for (const action of ['accept', 'edit', 'reject'] as const) {
      it(`${surface} / ${action}: scopes suggestions and settles the displayed card with a single RPC`, async () => {
        let saved: MemoryRecord | null = null, resolved = false
        const request = fixture((method, params) => {
          if (method === listReviews) return resolved ? [foreign] : [reviewItem, foreign]
          if (method === 'memory.list') return { ...library, memories: saved ? [...library.memories, saved] : library.memories }
          if (method === acceptReview) {
            resolved = true
            saved = memory({ id: 'settled', currentRevisionId: 'r2', currentBody: String(params.command?.finalBody ?? reviewItem.candidateBody) })
            return accepted(params.commandId!)
          }
          if (method === rejectReview) {
            resolved = true
            return { ...applied(method), commandId: params.commandId, payload: { reviewItemId: reviewItem.reviewItemId, status: 'rejected' } }
          }
        })
        const host = surface === 'settings' ? await mountSettings(request)
          : await mount(<BotMemoryTab environment={{ client: memoryClient(request) } as BusinessEnvironment} agent={agent} />)
        if (surface === 'settings') {
          expect(id(host, 'memory-suggestion-foreign')?.textContent).toContain(otherAgent.displayName)
          await clickElement(host.querySelector('[data-memory-owner="bot-a"]'))
        }
        expect(id(host, 'memory-suggestion-foreign')).toBeNull()
        const row = id(host, 'memory-suggestion-review-1')!
        expect(row.textContent).toContain(agent.displayName)
        if (action === 'edit') {
          await clickElement(id(row, 'memory-suggestion-edit-review-1'))
          await setValue(row.querySelector('textarea'), ' 先写结论，再给依据 ')
        }
        await clickElement(id(row, `memory-suggestion-${action === 'reject' ? 'reject' : 'accept'}-review-1`))
        await waitFor(() => !id(host, 'memory-suggestion-review-1'))
        const actual = writes(request.mock.calls)
        expect(actual.map(([m]) => m)).toEqual([action === 'reject' ? rejectReview : acceptReview])
        const cmd = actual[0]?.[1]?.command
        expect(cmd).toMatchObject({ reviewItemId: reviewItem.reviewItemId, expectedReviewItemVersion: reviewItem.version })
        if (action === 'edit') { expect(cmd?.finalBody).toBe('先写结论，再给依据'); assertLegalKeys(cmd?.finalRetrievalKeys) }
        else expect(cmd?.finalBody).toBeUndefined()
        const card = id(host, surface === 'settings' ? 'memory-row-settled' : 'bot-memory-row-settled')
        if (action === 'reject') expect(card).toBeNull()
        else expect(card?.textContent).toContain(action === 'edit' ? '先写结论，再给依据' : reviewItem.candidateBody)
      })
    }
  }

  it.each(['missing IDs', 'other owner', 'queued', 'wrong command'])('%s: retains the draft and reuses the original command only on explicit retry', async problem => {
    const request = fixture((method, params) => {
      if (method === listReviews) return [reviewItem]
      if (method !== acceptReview) return
      const receipt = accepted(params.commandId!)
      return problem === 'queued' ? { ...receipt, status: 'accepted' } : problem === 'wrong command' ? { ...receipt, commandId: 'different' }
        : { ...receipt, payload: problem === 'other owner' ? { ...receipt.payload, companionAgentId: otherAgent.agentId } : {} }
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-edit-review-1'))
    await setValue(id(host, 'memory-suggestion-review-1')!.querySelector('textarea'), '原位草稿')
    await clickElement(id(host, 'memory-suggestion-accept-review-1'))
    expect(host.textContent).toContain('提交结果尚未确认')
    expect(host.textContent).not.toContain('已记住这条提议')
    await clickElement(buttonWithText(host, '刷新列表'))
    expect(writes(request.mock.calls)).toHaveLength(1)
    await clickElement(buttonWithText(host, '重试同一次提交'))
    const attempts = writes(request.mock.calls)
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toEqual(attempts[0])
  })

  it('does not repeat a confirmed acceptance if its list refresh fails', async () => {
    let acceptedOnce = false, failRead = true
    const request = fixture((method, params) => {
      if (method === listReviews) return acceptedOnce ? [] : [reviewItem]
      if (method === acceptReview) { acceptedOnce = true; return accepted(params.commandId!) }
      if (method === 'memory.list' && acceptedOnce) {
        if (failRead) { failRead = false; throw Error('list unavailable') }
        return { ...library, memories: [...library.memories, memory({ id: 'settled', currentBody: reviewItem.candidateBody })] }
      }
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-accept-review-1'))
    expect(host.textContent).toContain('已处理，但列表刷新失败')
    expect(id(host, 'memory-suggestion-review-1')).toBeNull()
    await clickElement(buttonWithText(host, '刷新列表'))
    expect(id(host, 'memory-row-settled')?.textContent).toContain(reviewItem.candidateBody)
    expect(writes(request.mock.calls).map(([method]) => method)).toEqual([acceptReview])
  })

  it('a6_f31_0 does not repeat a confirmed acceptance if its list refresh fails', async () => {
    let acceptedOnce = false, failRead = true
    const request = fixture((method, params) => {
      if (method === listReviews) return acceptedOnce ? [] : [reviewItem]
      if (method === acceptReview) { acceptedOnce = true; return accepted(params.commandId!) }
      if (method === 'memory.list' && acceptedOnce) {
        if (failRead) { failRead = false; throw Error('read deferred') }
        return { ...library, memories: [...library.memories, memory({ id: 'settled', currentBody: reviewItem.candidateBody })] }
      }
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-accept-review-1'))
    expect(host.textContent).toContain('已处理，但列表刷新失败')
    expect(id(host, 'memory-suggestion-review-1')).toBeNull()
    await clickElement(buttonWithText(host, '刷新列表'))
    expect(id(host, 'memory-row-settled')?.textContent).toContain(reviewItem.candidateBody)
    expect(writes(request.mock.calls).map(([method]) => method)).toEqual([acceptReview])
  })

  it('a6_f31_1 does not repeat a confirmed acceptance if its list refresh fails', async () => {
    let acceptedOnce = false, failRead = true
    const request = fixture((method, params) => {
      if (method === listReviews) return acceptedOnce ? [] : [reviewItem]
      if (method === acceptReview) { acceptedOnce = true; return accepted(params.commandId!) }
      if (method === 'memory.list' && acceptedOnce) {
        if (failRead) { failRead = false; throw Error('temporary list failure') }
        return { ...library, memories: [...library.memories, memory({ id: 'settled', currentBody: reviewItem.candidateBody })] }
      }
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-accept-review-1'))
    expect(host.textContent).toContain('已处理，但列表刷新失败')
    expect(id(host, 'memory-suggestion-review-1')).toBeNull()
    await clickElement(buttonWithText(host, '刷新列表'))
    expect(id(host, 'memory-row-settled')?.textContent).toContain(reviewItem.candidateBody)
    expect(writes(request.mock.calls).map(([method]) => method)).toEqual([acceptReview])
  })

  it('a6_f31_2 does not repeat a confirmed acceptance if its list refresh fails', async () => {
    let acceptedOnce = false, failRead = true
    const request = fixture((method, params) => {
      if (method === listReviews) return acceptedOnce ? [] : [reviewItem]
      if (method === acceptReview) { acceptedOnce = true; return accepted(params.commandId!) }
      if (method === 'memory.list' && acceptedOnce) {
        if (failRead) { failRead = false; throw Error('模拟读取失败') }
        return { ...library, memories: [...library.memories, memory({ id: 'settled', currentBody: reviewItem.candidateBody })] }
      }
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-accept-review-1'))
    expect(host.textContent).toContain('已处理，但列表刷新失败')
    expect(id(host, 'memory-suggestion-review-1')).toBeNull()
    await clickElement(buttonWithText(host, '刷新列表'))
    expect(id(host, 'memory-row-settled')?.textContent).toContain(reviewItem.candidateBody)
    expect(writes(request.mock.calls).map(([method]) => method)).toEqual([acceptReview])
  })

  it('keeps the row and edited draft when Core explicitly rejects it', async () => {
    const request = fixture((method, params) => method === listReviews ? [reviewItem] : method === acceptReview
      ? { ...applied(method), commandId: params.commandId, status: 'rejected', code: 'memory.capacity_exceeded', payload: { message: 'No room' } } : undefined)
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-suggestion-edit-review-1'))
    await setValue(id(host, 'memory-suggestion-review-1')!.querySelector('textarea'), '保留这份草稿')
    await clickElement(id(host, 'memory-suggestion-accept-review-1'))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('No room')
    expect(id(host, 'memory-suggestion-review-1')?.querySelector('textarea')?.value).toBe('保留这份草稿')
    expect(writes(request.mock.calls).map(([m]) => m)).toEqual([acceptReview])
  })
})

describe('Automatic distillation (fixture RPCs)', () => {
  const defaults = { enabled: true, autoApply: false, lastRunAt: null, lastProposedCount: 0, lastAppliedCount: 0, lastError: null }
  it('shows the same promotion conditions in Settings and the assistant tab', async () => {
    const request = fixture(method => method === 'memory.distill.get' ? defaults : undefined)
    const settings = await mountSettings(request)
    const assistant = await mount(<BotMemoryTab environment={{ client: memoryClient(request) } as BusinessEnvironment} agent={agent} />)
    const rule = (host: HTMLElement) => [...host.querySelectorAll('.ln-mem-distill-bar p')]
      .map(node => node.textContent).find(text => text?.includes('提议仍有效'))
    expect(rule(settings)).toMatch(/同一项目目录的另一段对话.*同一助手.*相同的原话.*才可能自动记住/)
    expect(rule(assistant)).toBe(rule(settings))
  })

  it('saves each switch or mode change and loads newly proposed rows from the host', async () => {
    let settings = { ...defaults }, ran = false
    const request = fixture((method, params) => {
      if (method === 'memory.distill.get') return settings
      if (method === 'memory.distill.set') { settings = { ...settings, enabled: params.enabled!, autoApply: params.autoApply! }; return settings }
      if (method === 'memory.distill.run') { ran = true; return { status: { ...settings, lastProposedCount: 1 }, proposedCount: 1, appliedCount: 0 } }
      if (method === listReviews) return ran ? [reviewItem] : []
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-distill-toggle'))
    expect(id(host, 'memory-distill-toggle')?.getAttribute('aria-checked')).toBe('false')
    expect(id(host, 'memory-distill-mode')).toBeNull()
    await clickElement(id(host, 'memory-distill-toggle'))
    const mode = id(host, 'memory-distill-mode')!
    await clickElement(buttonWithText(mode, '直接记住')); await clickElement(buttonWithText(mode, '先让我确认'))
    expect(request.mock.calls.filter(([m]) => m === 'memory.distill.set').map(([, p]) => p)).toEqual([
      { enabled: false, autoApply: false }, { enabled: true, autoApply: false },
      { enabled: true, autoApply: true }, { enabled: true, autoApply: false }
    ])
    await clickElement(id(host, 'memory-distill-run'))
    expect(id(host, 'memory-suggestion-review-1')).not.toBeNull()
    expect(host.textContent).toContain('已提炼 1 条新候选')
    expect(request.mock.calls.filter(([m]) => m === 'memory.distill.run')).toEqual([['memory.distill.run', {}]])
  })

  it('does not invent settings on unsupported hosts or repeat an ambiguous run on refresh', async () => {
    const old = await mountSettings(fixture(method => { if (method === 'memory.distill.get') throw Error('Unknown method') }))
    expect(id(old, 'memory-distill-toggle')).toBeNull()
    const request = fixture(method => {
      if (method === 'memory.distill.get') return defaults
      if (method === 'memory.distill.run') throw Error('connection lost')
    })
    const host = await mountSettings(request)
    await clickElement(id(host, 'memory-distill-run'))
    expect((id(host, 'memory-distill-run') as HTMLButtonElement).disabled).toBe(true)
    await clickElement(buttonWithText(host.querySelector('.ln-mem-distill-bar')!, '刷新'))
    expect(request.mock.calls.filter(([m]) => m === 'memory.distill.run')).toHaveLength(1)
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
    expect(request.mock.calls.some(([method]) => method === 'memory.forget')).toBe(false)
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
