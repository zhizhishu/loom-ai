// @vitest-environment happy-dom
/**
 * Wave 9 Memory Web regression: the settings Memory panel must expose create, revise, review
 * schedule and the pending-review dialog on the native Web entry; the assistant Memory tab must
 * create/revise through the same RPC contract and confirm forget through a real centered alert
 * dialog. Radix dialogs portal, so the MemoryLibrary assertions query `document`; the independent
 * BotMemoryTab mount keeps its local forget dialog inside its own host (the historical contract).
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
import { BotMemoryTab, suggestedRetrievalKeys } from './BotMemoryTab'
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
const library: MemoryLibraryView = { memories: [ownMemory, retiredMemory], capacities: [] }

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

function memoryRequests(overrides?: (method: string) => Promise<unknown> | null): ReturnType<typeof vi.fn> {
  return vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'memory.list') return library
    if (method === 'memory.hearthReviewItems.list') return [reviewItem]
    return overrides?.(method) ?? applied(method)
  })
}

async function chooseMemoryOption(trigger: HTMLButtonElement, value: string): Promise<void> {
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await flush()
  })
  let item = document.querySelector<HTMLElement>(`[data-memory-choice-value="${value}"]`)
  if (!item) {
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      trigger.click()
      await flush()
    })
    item = document.querySelector<HTMLElement>(`[data-memory-choice-value="${value}"]`)
  }
  if (!item) throw new Error(`missing memory choice ${value}`)
  await act(async () => {
    item!.focus()
    item!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
  })
  if (item!.isConnected) {
    await act(async () => {
      item!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
      item!.click()
      await flush()
    })
  }
}

describe('MemorySection/MemoryLibrary wiring', () => {
  it('mounts the lazy Memory panel inside the settings section', async () => {
    const request = memoryRequests()
    const host = await mount(
      <ThreadClientProvider client={memoryClient(request)}>
        <MemorySection
          agents={[agent]}
          environment={{ client: memoryClient(request) } as unknown as BusinessEnvironment}
          theme="day"
          onTheme={() => {}}
          onConnections={() => {}}
          onRuntime={() => {}}
        />
      </ThreadClientProvider>
    )
    await waitFor(() => host.textContent?.includes('这个助手自己的偏好') === true)
  })
})

describe('MemoryLibrary Web surfaces', () => {
  it('creates, revises, schedules a review and shows the pending review dialog inside MemorySection', async () => {
    const request = memoryRequests()
    const host = await mount(
      <ThreadClientProvider client={memoryClient(request)}>
        <MemorySection
          agents={[agent]}
          environment={{ client: memoryClient(request) } as unknown as BusinessEnvironment}
          theme="day"
          onTheme={() => {}}
          onConnections={() => {}}
          onRuntime={() => {}}
        />
      </ThreadClientProvider>
    )
    await waitFor(() => host.textContent?.includes('这个助手自己的偏好') === true)

    // Create stays disabled until an assistant is chosen, then submits a companion memory with
    // the user-entered retrieval key. The create dialog closes before the next interaction.
    const create = host.querySelector<HTMLButtonElement>('.ln-settings-section-action .ln-action.is-primary')
    expect(create?.textContent).toContain('新增')
    await clickElement(create)
    const createDialog = document.querySelector<HTMLElement>('.memory-editor-dialog')
    expect(createDialog).not.toBeNull()
    expect(createDialog?.textContent).toContain('新增记忆')
    await setValue(createDialog!.querySelector<HTMLTextAreaElement>('#memory-body-input'), '新增的助手偏好正文')
    const createSave = createDialog!.querySelector<HTMLButtonElement>('.app-dialog-footer .ln-action.is-primary')
    expect(createSave?.disabled).toBe(true)
    const triggers = createDialog!.querySelectorAll<HTMLButtonElement>('.memory-choice-trigger')
    await chooseMemoryOption(triggers[triggers.length - 1], 'bot-a')
    await setValue(createDialog!.querySelector<HTMLInputElement>('#memory-key-input'), '新增检索词')
    await waitFor(() => createSave?.disabled === false)
    await clickElement(createSave)
    const createCall = request.mock.calls.find(([method]) => method === 'memory.create')
    expect(createCall?.[1]).toMatchObject({
      commandId: expect.any(String),
      command: {
        scope: 'companion', kind: 'preference', body: '新增的助手偏好正文',
        retrievalKeys: ['新增检索词'], companionAgentId: 'bot-a',
        relationshipAgentIds: [], direction: null, directedActorAgentId: null, reviewAfter: null
      }
    })
    expect(document.querySelector('.memory-editor-dialog')).toBeNull()

    // Revise uses the exact current identity and leaves the memory identity locked.
    const revise = host.querySelector<HTMLButtonElement>('[data-memory-revise]')
    expect(revise).not.toBeNull()
    await clickElement(revise)
    const reviseDialog = document.querySelector<HTMLElement>('.memory-editor-dialog')
    expect(reviseDialog).not.toBeNull()
    expect(reviseDialog?.querySelector<HTMLTextAreaElement>('#memory-body-input')?.value).toBe('这个助手自己的偏好')
    await setValue(reviseDialog!.querySelector<HTMLTextAreaElement>('#memory-body-input'), '修订后的助手偏好')
    await clickElement(reviseDialog!.querySelector<HTMLButtonElement>('.app-dialog-footer .ln-action.is-primary'))
    const reviseCall = request.mock.calls.find(([method]) => method === 'memory.revise')
    expect(reviseCall?.[1]).toMatchObject({
      commandId: expect.any(String),
      command: {
        memoryId: 'own-1', expectedVersion: 3, baseRevisionId: 'revision-1',
        body: '修订后的助手偏好', retrievalKeys: ['沟通风格'], reviewAfter: null
      }
    })

    // The maintenance row owns review scheduling; the default 90-day choice must submit a real
    // memory.review.schedule command with the current version.
    await clickElement(buttonWithText(host, '未设置'))
    const schedule = document.querySelector<HTMLElement>('.memory-review-schedule-dialog')
    expect(schedule).not.toBeNull()
    const scheduleSave = schedule!.querySelector<HTMLButtonElement>('.app-dialog-footer button[type="submit"]')
    expect(scheduleSave?.disabled).toBe(false)
    await clickElement(scheduleSave)
    const scheduleCall = request.mock.calls.find(([method]) => method === 'memory.review.schedule')
    expect(scheduleCall?.[1]).toMatchObject({
      commandId: expect.any(String),
      command: { memoryId: 'own-1', expectedVersion: 3, reviewAfter: expect.any(String) }
    })

    // The review workbench opens from the pending entry and rejects through the versioned RPC.
    await clickElement(host.querySelector('[data-memory-review-entry]'))
    const review = document.querySelector<HTMLElement>('.memory-review-dialog')
    expect(review).not.toBeNull()
    expect(review?.textContent).toContain('候选正文')
    await clickElement(buttonWithText(review!, '拒绝'))
    const rejectCall = request.mock.calls.find(([method]) => method === 'memory.hearthReviewItems.reject')
    expect(rejectCall?.[1]).toMatchObject({
      commandId: expect.any(String),
      command: { reviewItemId: 'review-1', expectedReviewItemVersion: 1 }
    })
  })
})

describe('BotMemoryTab create / revise / forget', () => {
  it('creates a companion memory with generated retrieval keys when the optional keys are blank', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(
      <BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />
    )
    await clickElement(host.querySelector('[data-testid="bot-memory-create"]'))
    const dialog = document.querySelector<HTMLElement>('.memory-editor-dialog')
    expect(dialog).not.toBeNull()
    await setValue(dialog!.querySelector<HTMLTextAreaElement>('#bot-memory-body-input'), '每周先给结论，回答尽量简短')
    expect(dialog!.querySelector('[data-testid="bot-memory-auto-keys"]')?.textContent).toContain('每周先给结论')
    await clickElement(dialog!.querySelector('[data-testid="bot-memory-save"]'))
    const call = request.mock.calls.find(([method]) => method === 'memory.create')
    const command = (call?.[1] as { command?: Record<string, unknown> } | undefined)?.command
    expect(command).toMatchObject({
      scope: 'companion', kind: 'preference', body: '每周先给结论，回答尽量简短',
      companionAgentId: 'bot-a', relationshipAgentIds: [], direction: null,
      directedActorAgentId: null, reviewAfter: null
    })
    expect(Array.isArray(command?.retrievalKeys)).toBe(true)
    expect((command?.retrievalKeys as string[]).length).toBeGreaterThan(0)
  })

  it('revises an owned memory with its base revision and current retrieval keys', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(
      <BotMemoryTab environment={{ client: { request } } as unknown as BusinessEnvironment} agent={agent} />
    )
    await clickElement(host.querySelector('[data-testid="bot-memory-revise-own-1"]'))
    const dialog = document.querySelector<HTMLElement>('.memory-editor-dialog')
    expect(dialog).not.toBeNull()
    expect(dialog!.querySelector<HTMLTextAreaElement>('#bot-memory-body-input')?.value).toBe('这个助手自己的偏好')
    await setValue(dialog!.querySelector<HTMLTextAreaElement>('#bot-memory-body-input'), '修订后的助手偏好')
    await clickElement(dialog!.querySelector('[data-testid="bot-memory-save"]'))
    const call = request.mock.calls.find(([method]) => method === 'memory.revise')
    expect(call?.[1]).toMatchObject({
      commandId: expect.any(String),
      command: {
        memoryId: 'own-1', expectedVersion: 3, baseRevisionId: 'revision-1',
        body: '修订后的助手偏好', retrievalKeys: ['沟通风格'], reviewAfter: null
      }
    })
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

describe('suggestedRetrievalKeys', () => {
  it('always emits one to three Core-legal keys', () => {
    for (const body of ['x', '|', 'memory | memory | important', '记忆 | 重要', 'a'.repeat(40), '']) {
      const keys = suggestedRetrievalKeys(body)
      expect(keys.length).toBeGreaterThanOrEqual(1)
      expect(keys.length).toBeLessThanOrEqual(3)
      for (const key of keys) {
        const bytes = new TextEncoder().encode(key).length
        expect(bytes).toBeGreaterThanOrEqual(2)
        expect(bytes).toBeLessThanOrEqual(24)
        expect(key).not.toContain('|')
        expect(['memory', 'remember', 'important', 'general', 'note', 'thing', 'stuff', '记忆', '重要', '通用', '其他']).not.toContain(key)
      }
      expect(keys.reduce((total, key) => total + new TextEncoder().encode(key).length, 0)).toBeLessThanOrEqual(48)
    }
  })
})
