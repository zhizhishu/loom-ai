// @vitest-environment happy-dom
/**
 * 独立记忆 Tab：本 Bot 的记忆只来自 memory.list 加 memory-ownership.ts 的分组口径；
 * 未分配旧记忆只能显式 memory.assign 交给当前 Bot；暂停/恢复/删除分别走
 * memory.retire / memory.reactivate / memory.forget。
 *
 * 分组、筛选和搜索是纯函数，直接用 `botMemorySections` 钉住（和 memory-ownership.test.mjs 同一手法）；
 * 「什么时候发哪条命令、命令体长什么样、响应丢了保留哪个编号」只有真挂载才看得见，
 * 所以这里用 `createRoot` + `act` 在 happy-dom 里跑同一份组件（与 ThinkingBubble.test.tsx 同一做法）。
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile, HearthReviewItem, MemoryLibraryView, MemoryRecord, StoredCommandResult } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { BotMemoryTab, botMemorySections } from './BotMemoryTab'

// React 19 的 `act` 需要这个全局声明（与 AgentChart.test.tsx 同一做法）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = '2026-12-01T10:00:00.000Z'
const bot: AgentProfile = {
  agentId: 'bot-a', displayName: 'Nova', avatarRef: null, accent: null, teamRole: '助手',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 1, createdAt: at, updatedAt: at, removedAt: null
}

const memory = (patch: Partial<MemoryRecord> & { id: string }): MemoryRecord => ({
  scope: 'companion', kind: 'preference', creationOrigin: 'user',
  companionAgentId: 'bot-a', relationshipAgentIds: [], direction: null, directedActorAgentId: null,
  lifecycle: 'active', currentRevisionId: 'revision-1', currentBody: '初始正文', currentBodyUtf8Bytes: 12,
  currentRetrievalKeys: [], reviewAfter: null, reviewDue: false,
  outgoingSuccessorIds: [], incomingPredecessorIds: [],
  version: 3, createdAt: at, updatedAt: at, retiredAt: null, forgottenAt: null, revisions: [],
  ...patch
})

const ownMemory = memory({ id: 'own-1', currentBody: '这个助手自己的偏好', currentRetrievalKeys: ['沟通风格'] })
const retiredMemory = memory({ id: 'own-retired', lifecycle: 'retired', retiredAt: at, currentBody: '已经停用的旧约定' })
const legacyMemory = memory({ id: 'legacy-1', scope: 'hearth', companionAgentId: null, version: 4, currentBody: '未分配的旧共享记忆' })
const otherMemory = memory({ id: 'other-1', companionAgentId: 'bot-b', currentBody: '别的助手的记忆' })
const forgottenMemory = memory({ id: 'gone-1', lifecycle: 'forgotten', currentBody: '已遗忘的正文' })
const library: MemoryLibraryView = { memories: [ownMemory, retiredMemory, legacyMemory, otherMemory, forgottenMemory], capacities: [] }
const applied = (method: string): StoredCommandResult => ({
  commandId: 'command', commandType: method, status: 'applied', code: 'ok', payload: {}, resultEntity: null, recordedAt: at
})

const mounted: Array<{ root: Root; host: HTMLElement }> = []
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
/** 只承诺 Tab 真正用到的那一小块 client：request(method, params?)。 */
type RequestMock = ((method: string, params?: unknown) => Promise<unknown>) & {
  mock: { calls: Array<[string, unknown?]> }
}

async function mount(request: RequestMock): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(createElement(BotMemoryTab, { environment: { client: { request } } as unknown as BusinessEnvironment, agent: bot }))
    await flush()
  })
  return host
}

async function click(host: HTMLElement, testId: string): Promise<void> {
  const element = host.querySelector(`[data-testid="${testId}"]`)
  if (!element) throw new Error(`missing ${testId}`)
  await act(async () => {
    ;(element as HTMLElement).click()
    await flush()
  })
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => { root.unmount() })
    host.remove()
  }
})

describe('botMemorySections 只挑本 Bot 与未分配两组', () => {
  it('别的助手、无法核对归属和已遗忘的记忆都不进入这一栏', () => {
    const sections = botMemorySections([ownMemory, retiredMemory, legacyMemory, otherMemory, forgottenMemory], bot)
    expect(sections.own.map(row => row.id)).toEqual(['own-1', 'own-retired'])
    expect(sections.unassigned.map(row => row.id)).toEqual(['legacy-1'])
  })

  it('生命周期筛选分开正在沿用与已停止', () => {
    const rows = [ownMemory, retiredMemory, legacyMemory]
    expect(botMemorySections(rows, bot, 'active').own.map(row => row.id)).toEqual(['own-1'])
    expect(botMemorySections(rows, bot, 'active').unassigned.map(row => row.id)).toEqual(['legacy-1'])
    expect(botMemorySections(rows, bot, 'retired').own.map(row => row.id)).toEqual(['own-retired'])
    expect(botMemorySections(rows, bot, 'retired').unassigned).toEqual([])
  })

  it('搜索覆盖正文、检索词与类型，且不跨助手命中', () => {
    const rows = [ownMemory, legacyMemory, otherMemory]
    expect(botMemorySections(rows, bot, 'all', '旧共享').unassigned.map(row => row.id)).toEqual(['legacy-1'])
    expect(botMemorySections(rows, bot, 'all', '沟通').own.map(row => row.id)).toEqual(['own-1'])
    expect(botMemorySections(rows, bot, 'all', '偏好').own.map(row => row.id)).toEqual(['own-1'])
    const other = botMemorySections(rows, bot, 'all', '别的助手')
    expect([...other.own, ...other.unassigned]).toEqual([])
  })
})

describe('挂载后的独立记忆 Tab', () => {
  it('只列出本 Bot 的记忆与未分配旧记忆，不展示别的助手的资料', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(request)
    const readOnlyMountMethods = new Set(['memory.list', 'memory.hearthReviewItems.list', 'memory.distill.get', 'preferences.tasks.get'])
    expect(request.mock.calls.every(([m]) => readOnlyMountMethods.has(m))).toBe(true)
    expect(request.mock.calls.some(([m]) => m === 'memory.list')).toBe(true)
    expect(host.textContent).toContain('这个助手自己的偏好')
    expect(host.textContent).toContain('未分配的旧共享记忆')
    expect(host.textContent).not.toContain('别的助手的记忆')
    expect(host.textContent).not.toContain('已遗忘的正文')
    expect(host.querySelector('[data-testid="bot-memory-unassigned"]')?.textContent).toContain('任何助手都不能读取')
    expect(host.querySelector('[data-testid="bot-memory-own"]')?.textContent).toContain('这个助手自己的偏好')
  })

  it('编辑时来源失效，保留草稿但禁止批准，忽略只提交当前版本', async () => {
    const card: HearthReviewItem = {
      reviewItemId: 'source-gone', requestedAction: 'add', status: 'pending', stale: false, version: 1,
      candidateKind: 'preference', candidateBody: '合成偏好', candidateRetrievalKeys: ['合成'],
      sourceAgentId: bot.agentId, sourceThreadId: 'thread-fixture', sourceAgentRunId: 'run-fixture', sourceExecutionEpoch: 1,
      targetMemoryId: null, baseRevisionId: null, acceptedMemoryId: null, acceptedRevisionId: null,
      resolvedByUserId: null, invalidationReason: null, editedBeforeAcceptance: null, createdAt: at, resolvedAt: null
    }
    const reject = 'memory.hearthReviewItems.reject'
    let stale = false, dismissed = false
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'memory.list') return library
      if (method === 'memory.hearthReviewItems.list') return dismissed ? [] : [{ ...card, stale, version: stale ? 2 : 1 }]
      if (method === reject) {
        dismissed = true
        return { ...applied(method), commandId: (params as { commandId: string }).commandId, payload: { reviewItemId: card.reviewItemId, status: 'rejected' } }
      }
      return applied(method)
    })
    const host = await mount(request)
    await click(host, 'memory-suggestion-edit-source-gone')
    const input = host.querySelector<HTMLTextAreaElement>('[aria-label="编辑提议内容"]')!
    expect(input.disabled).toBe(false)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '合成草稿')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    stale = true
    await click(host, 'bot-memory-refresh')
    const row = host.querySelector<HTMLElement>('[data-testid="memory-suggestion-source-gone"]')!
    expect(row.querySelector('textarea')?.value).toBe('合成草稿')
    expect(row.querySelector('textarea')?.disabled).toBe(true)
    expect(row.querySelector<HTMLButtonElement>('[data-testid="memory-suggestion-accept-source-gone"]')?.disabled).toBe(true)
    expect(row.querySelector<HTMLButtonElement>('[data-testid="memory-suggestion-reject-source-gone"]')?.disabled).toBe(false)
    await click(host, 'memory-suggestion-accept-source-gone')
    await click(host, 'memory-suggestion-reject-source-gone')
    expect(request.mock.calls.filter(([m]) => m === reject || m === 'memory.hearthReviewItems.accept')).toEqual([
      [reject, { commandId: expect.any(String), command: { reviewItemId: card.reviewItemId, expectedReviewItemVersion: 2 } }]
    ])
    expect(host.querySelector('[data-testid="memory-suggestion-source-gone"]')).toBeNull()
  })

  it('暂停沿用只提交 memoryId 与 expectedVersion', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(request)
    await click(host, 'bot-memory-retire-own-1')
    const call = request.mock.calls.find(([method]) => method === 'memory.retire')
    expect(call?.[1]).toEqual({ commandId: expect.any(String), command: { memoryId: 'own-1', expectedVersion: 3 } })
  })

  it('永久遗忘必须先确认，确认后才发 memory.forget', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(request)
    await click(host, 'bot-memory-forget-own-1')
    const readOnlyMethods = new Set(['memory.list', 'memory.hearthReviewItems.list', 'memory.distill.get', 'preferences.tasks.get'])
    expect(request.mock.calls.every(([m]) => readOnlyMethods.has(m))).toBe(true)
    expect(host.textContent).toContain('将清除正文、检索词与受控候选内容，且无法恢复。')
    await click(host, 'bot-memory-confirm-forget-own-1')
    const call = request.mock.calls.find(([method]) => method === 'memory.forget')
    expect(call?.[1]).toEqual({ commandId: expect.any(String), command: { memoryId: 'own-1', expectedVersion: 3 } })
  })

  it('把未分配旧记忆交给当前 Bot 时，命令体就是 AssignMemoryCommand', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(request)
    await click(host, 'bot-memory-assign-legacy-1')
    await click(host, 'bot-memory-assign-confirm-legacy-1')
    const call = request.mock.calls.find(([method]) => method === 'memory.assign')
    expect(call?.[1]).toEqual({
      commandId: expect.any(String),
      command: { memoryId: 'legacy-1', expectedVersion: 4, companionAgentId: 'bot-a' }
    })
    expect(host.textContent).toContain('记忆已交给所选助手。')
  })

  it('分配响应丢失时保留同一个命令编号，只允许重试同一请求', async () => {
    let attempts = 0
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'memory.list') return library
      if (method === 'memory.assign') {
        attempts += 1
        if (attempts === 1) throw new Error('network lost')
      }
      return applied(method)
    })
    const host = await mount(request)
    await click(host, 'bot-memory-assign-legacy-1')
    await click(host, 'bot-memory-assign-confirm-legacy-1')
    expect(host.textContent).toContain('分配结果尚未确认')
    const first = request.mock.calls.find(([method]) => method === 'memory.assign')?.[1] as { commandId: string }
    await click(host, 'bot-memory-assign-retry-legacy-1')
    const calls = request.mock.calls.filter(([method]) => method === 'memory.assign').map(([, params]) => params as { commandId: string })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.commandId).toBe(first.commandId)
  })

  it('a6_f30_2 分配响应丢失时保留同一个命令编号，只允许重试同一请求', async () => {
    let attempts = 0
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'memory.list') return library
      if (method === 'memory.assign') {
        attempts += 1
        if (attempts === 1) throw new Error('simulated A')
      }
      return applied(method)
    })
    const host = await mount(request)
    await click(host, 'bot-memory-assign-legacy-1')
    await click(host, 'bot-memory-assign-confirm-legacy-1')
    expect(host.textContent).toContain('分配结果尚未确认')
    const first = request.mock.calls.find(([method]) => method === 'memory.assign')?.[1] as { commandId: string }
    await click(host, 'bot-memory-assign-retry-legacy-1')
    const calls = request.mock.calls.filter(([method]) => method === 'memory.assign').map(([, params]) => params as { commandId: string })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.commandId).toBe(first.commandId)
  })

  it('a6_f30_0 分配响应丢失时保留同一个命令编号，只允许重试同一请求', async () => {
    let attempts = 0
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'memory.list') return library
      if (method === 'memory.assign') {
        attempts += 1
        if (attempts === 1) throw new Error('timeout')
      }
      return applied(method)
    })
    const host = await mount(request)
    await click(host, 'bot-memory-assign-legacy-1')
    await click(host, 'bot-memory-assign-confirm-legacy-1')
    expect(host.textContent).toContain('分配结果尚未确认')
    const first = request.mock.calls.find(([method]) => method === 'memory.assign')?.[1] as { commandId: string }
    await click(host, 'bot-memory-assign-retry-legacy-1')
    const calls = request.mock.calls.filter(([method]) => method === 'memory.assign').map(([, params]) => params as { commandId: string })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.commandId).toBe(first.commandId)
  })

  it('a6_f30_1 分配响应丢失时保留同一个命令编号，只允许重试同一请求', async () => {
    let attempts = 0
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'memory.list') return library
      if (method === 'memory.assign') {
        attempts += 1
        if (attempts === 1) throw new Error('connection closed')
      }
      return applied(method)
    })
    const host = await mount(request)
    await click(host, 'bot-memory-assign-legacy-1')
    await click(host, 'bot-memory-assign-confirm-legacy-1')
    expect(host.textContent).toContain('分配结果尚未确认')
    const first = request.mock.calls.find(([method]) => method === 'memory.assign')?.[1] as { commandId: string }
    await click(host, 'bot-memory-assign-retry-legacy-1')
    const calls = request.mock.calls.filter(([method]) => method === 'memory.assign').map(([, params]) => params as { commandId: string })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.commandId).toBe(first.commandId)
  })

  it('冲突被拒绝时不虚构成功，刷新权威列表并说明要先核对', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'memory.list') return library
      return { ...applied(method), status: 'rejected', code: 'memory.version_conflict', payload: { message: 'memory version conflict' } }
    })
    const host = await mount(request)
    await click(host, 'bot-memory-retire-own-1')
    expect(host.textContent).toContain('记忆版本或归属已变化，请先刷新再确认。')
    expect(host.textContent).not.toContain('记忆已交给所选助手。')
    expect(request.mock.calls.filter(([method]) => method === 'memory.list')).toHaveLength(2)
  })

  it('筛选按钮把已停止的记忆挡在外面，切回全部再出现', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => method === 'memory.list' ? library : applied(method))
    const host = await mount(request)
    expect(host.textContent).toContain('已经停用的旧约定')
    await click(host, 'bot-memory-filter-active')
    expect(host.textContent).not.toContain('已经停用的旧约定')
    await click(host, 'bot-memory-filter-all')
    expect(host.textContent).toContain('已经停用的旧约定')
  })
})
