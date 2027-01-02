// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resolveDualBrainSendAction,
  useDualBrainSidecar,
  type DualBrainRouteInput,
  type DualBrainSidecarPreview,
  type UseDualBrainSidecarOptions
} from './dual-brain-sidecar'

const mounted = new Set<ReturnType<typeof createRoot>>()

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type PendingCall = {
  method: string
  params: Record<string, unknown>
  resolve(value: unknown): void
  reject(reason: unknown): void
}

type EventListener = (event: unknown) => void
type SidecarClient = NonNullable<UseDualBrainSidecarOptions['client']>

function createFakeClient() {
  const pending: PendingCall[] = []
  const listeners = new Set<EventListener>()
  const off = vi.fn()
  const request = vi.fn((method: string, params?: unknown) => new Promise((resolve, reject) => {
    pending.push({ method, params: params as Record<string, unknown>, resolve, reject })
  }))
  const onEvent = vi.fn((listener: EventListener) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      off()
    }
  })
  return {
    client: { request, onEvent } as unknown as SidecarClient,
    request,
    pending,
    onEvent,
    off,
    emit(event: unknown) {
      for (const listener of [...listeners]) listener(event)
    },
    listenerCount: () => listeners.size
  }
}

type HookValue = ReturnType<typeof useDualBrainSidecar>

async function mountHook(initial: UseDualBrainSidecarOptions) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  mounted.add(root)
  let value: HookValue | null = null
  function Harness({ options }: { options: UseDualBrainSidecarOptions }) {
    value = useDualBrainSidecar(options)
    return null
  }
  const render = async (options: UseDualBrainSidecarOptions) => {
    await act(async () => { root.render(createElement(Harness, { options })) })
  }
  await render(initial)
  return {
    get current(): HookValue {
      if (!value) throw new Error('hook is not mounted')
      return value
    },
    rerender: render,
    unmount: async () => {
      await act(async () => { root.unmount() })
      mounted.delete(root)
      host.remove()
    }
  }
}

function deltaFor(preview: DualBrainSidecarPreview, delta: string, overrides: Record<string, unknown> = {}) {
  return {
    threadId: 'thread-1',
    sidecar: true,
    sidecarId: preview.sidecarId,
    agentId: preview.agentId,
    kind: 'text',
    delta,
    ...overrides
  }
}

function completionFor(preview: DualBrainSidecarPreview, overrides: Record<string, unknown> = {}) {
  return {
    threadId: 'thread-1',
    text: preview.userText,
    sidecar: true,
    sidecarId: preview.sidecarId,
    agentId: preview.agentId,
    userMessageId: 'user-message-1',
    assistantMessageId: 'assistant-message-1',
    ...overrides
  }
}

afterEach(() => {
  act(() => { for (const root of mounted) root.unmount() })
  mounted.clear()
  document.body.innerHTML = ''
})

const routeBase: DualBrainRouteInput = {
  text: 'status',
  isGroup: false,
  hasFiles: false,
  hasQuote: false,
  hasActiveRun: true,
  canSteer: true,
  hasClient: true
}

const routeCases: ReadonlyArray<readonly [string, boolean, 'sidecar' | 'abort' | 'normal']> = [
  ['status', true, 'sidecar'],
  ['你是谁', true, 'sidecar'],
  ['那我是谁', false, 'sidecar'],
  ['现在进展到哪了', false, 'sidecar'],
  ['stop', true, 'abort'],
  ['停一下', false, 'abort'],
  ['顺便把按钮改成黑色', true, 'normal'],
  ['顺便把按钮改成黑色', false, 'normal'],
  ['ordinary instruction', true, 'normal']
]

describe('resolveDualBrainSendAction', () => {
  for (const [text, canSteer, expected] of routeCases) {
    it(`routes ${JSON.stringify(text)} (canSteer=${canSteer}) to ${expected} through the shared classifier`, () => {
      expect(resolveDualBrainSendAction({ ...routeBase, text, canSteer })).toBe(expected)
    })
  }

  const blockedCases: ReadonlyArray<readonly [string, Partial<DualBrainRouteInput>]> = [
    ['group chat', { isGroup: true }],
    ['files', { hasFiles: true }],
    ['quote', { hasQuote: true }],
    ['no active run', { hasActiveRun: false }],
    ['no client', { hasClient: false }]
  ]
  for (const [label, override] of blockedCases) {
    it(`never diverts ${label} input and does not classify it`, () => {
      for (const text of ['stop', '你是谁', '到哪了']) {
        expect(resolveDualBrainSendAction({ ...routeBase, ...override, text })).toBe('normal')
      }
    })
  }
})

describe('useDualBrainSidecar sending', () => {
  it('shows an optimistic preview immediately, sends the exact sidecar request and ignores duplicate sends', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({
      client: fake.client,
      threadId: 'thread-1',
      agentId: 'agent-1',
      userDisplayName: '小林',
      onSettled
    })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('  你好  ') })

    const preview = hook.current.activePreview
    expect(preview).not.toBeNull()
    expect(preview).toMatchObject({ userText: '你好', streamingText: '', agentId: 'agent-1' })
    expect(typeof preview?.sidecarId).toBe('string')
    expect(preview?.sidecarId.length).toBeGreaterThan(0)
    expect(typeof preview?.startedAt).toBe('number')
    expect(hook.current.sendingSidecar).toBe(true)
    expect(hook.current.sidecarError).toBeNull()
    expect(fake.request).toHaveBeenCalledTimes(1)
    expect(fake.request).toHaveBeenCalledWith('chat.muse.fastloop', {
      threadId: 'thread-1',
      text: '你好',
      sidecar: true,
      sidecarId: preview?.sidecarId,
      agentId: 'agent-1',
      userDisplayName: '小林',
      effort: 'off'
    })

    let duplicate = true
    await act(async () => { duplicate = await hook.current.sendSidecar('第二条') })
    expect(duplicate).toBe(false)
    expect(fake.request).toHaveBeenCalledTimes(1)
    expect(hook.current.activePreview?.userText).toBe('你好')
    expect(hook.current.activePreview?.sidecarId).toBe(preview?.sidecarId)

    let result = false
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview!))
      result = await sending
    })
    expect(result).toBe(true)
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sendingSidecar).toBe(false)
    expect(hook.current.sidecarError).toBeNull()
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('normalizes absent agent and display name to null in preview and request', async () => {
    const fake = createFakeClient()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: undefined })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    expect(hook.current.activePreview?.agentId).toBeNull()
    expect(fake.pending[0]?.params).toEqual({
      threadId: 'thread-1',
      text: '你好',
      sidecar: true,
      sidecarId: hook.current.activePreview?.sidecarId,
      agentId: null,
      userDisplayName: null,
      effort: 'off'
    })
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(hook.current.activePreview!, { agentId: null }))
      await sending
    })
  })

  it.each(['现在到哪一步了', '到哪了？', '进度怎么样', '还在跑吗', 'status please'])('requests the local status path for %s', async text => {
    const fake = createFakeClient()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1' })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar(text) })
    expect(fake.pending[0]?.params).toMatchObject({ text, sidecar: true, kind: 'sidecar_status', effort: 'off' })
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(hook.current.activePreview!))
      expect(await sending).toBe(true)
    })
  })

  it('uses a fresh sidecarId for each send', async () => {
    const fake = createFakeClient()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1' })
    let first!: Promise<boolean>
    await act(async () => { first = hook.current.sendSidecar('第一问') })
    const firstPreview = hook.current.activePreview!
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(firstPreview))
      await first
    })
    let second!: Promise<boolean>
    await act(async () => { second = hook.current.sendSidecar('第二问') })
    const secondPreview = hook.current.activePreview!
    expect(secondPreview.sidecarId).not.toBe(firstPreview.sidecarId)
    await act(async () => {
      fake.pending[1]!.resolve(completionFor(secondPreview))
      await second
    })
  })

  const invalidCases: ReadonlyArray<readonly [string, string, Partial<UseDualBrainSidecarOptions>]> = [
    ['blank text', '   ', {}],
    ['missing client', '你好', { client: null }],
    ['missing thread', '你好', { threadId: null }]
  ]
  for (const [label, text, override] of invalidCases) {
    it(`returns false without a request or preview for ${label}`, async () => {
      const fake = createFakeClient()
      const options = {
        client: fake.client,
        threadId: 'thread-1',
        agentId: 'agent-1',
        ...override
      } as UseDualBrainSidecarOptions
      const hook = await mountHook(options)
      let result = true
      await act(async () => { result = await hook.current.sendSidecar(text) })
      expect(result).toBe(false)
      expect(fake.request).not.toHaveBeenCalled()
      expect(hook.current.activePreview).toBeNull()
      expect(hook.current.sendingSidecar).toBe(false)
      expect(hook.current.sidecarError).toBeNull()
    })
  }
})

describe('useDualBrainSidecar streaming and completion', () => {
  it('accumulates text deltas and unmounts the preview on assistantMessageId completion', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1', onSettled })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!

    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '你')) })
    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '好')) })
    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '！')) })
    expect(hook.current.activePreview?.streamingText).toBe('你好！')

    let result = false
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview))
      result = await sending
    })
    expect(result).toBe(true)
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sendingSidecar).toBe(false)
    expect(onSettled).toHaveBeenCalledTimes(1)

    // A late delta for the settled sidecar must not resurrect or alter a preview.
    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '迟到')) })
    expect(hook.current.activePreview).toBeNull()
  })

  it('uses the resolved agent and retires a matching committed preview before the RPC settles', async () => {
    const fake = createFakeClient()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: null })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('我是谁') })
    const preview = hook.current.activePreview!
    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '你好', { agentId: 'agent-1' })) })
    expect(hook.current.activePreview?.agentId).toBe('agent-1')
    const completion = completionFor(preview, { agentId: 'agent-1' })
    act(() => { hook.current.handleFastloopDelta({ ...completion, sidecarId: 'other' }) })
    expect(hook.current.activePreview?.streamingText).toBe('你好')
    act(() => { hook.current.handleFastloopDelta(completion) })
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sendingSidecar).toBe(true)
    await act(async () => {
      fake.pending[0]!.resolve(completion)
      expect(await sending).toBe(true)
    })
    expect(hook.current.sendingSidecar).toBe(false)
  })

  it('strictly isolates deltas from other threads, sidecars, agents and non-text kinds', async () => {
    const fake = createFakeClient()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1' })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!

    const rejected: unknown[] = [
      null,
      'not-an-object',
      [],
      deltaFor(preview, 'x', { threadId: 'thread-2' }),
      deltaFor(preview, 'x', { sidecar: false }),
      deltaFor(preview, 'x', { sidecar: undefined }),
      deltaFor(preview, 'x', { sidecarId: 'other-sidecar' }),
      deltaFor(preview, 'x', { sidecarId: '' }),
      deltaFor(preview, 'x', { agentId: 'agent-2' }),
      deltaFor(preview, 'x', { kind: 'reasoning' }),
      deltaFor(preview, 'x', { kind: undefined }),
      deltaFor(preview, 'x', { delta: 42 }),
      deltaFor(preview, 'x', { threadId: undefined })
    ]
    for (const payload of rejected) {
      act(() => { hook.current.handleFastloopDelta(payload) })
    }
    expect(hook.current.activePreview?.streamingText).toBe('')

    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '仅此一段')) })
    expect(hook.current.activePreview?.streamingText).toBe('仅此一段')
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview))
      await sending
    })
  })

  it('rolls back the preview, exposes the error and clears it explicitly on failure', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: null, onSettled })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!
    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '部分')) })

    let result = true
    await act(async () => {
      fake.pending[0]!.reject(new Error('网络失败'))
      result = await sending
    })
    expect(result).toBe(false)
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sendingSidecar).toBe(false)
    expect(hook.current.sidecarError).toBe('网络失败')
    expect(onSettled).toHaveBeenCalledTimes(1)

    act(() => { hook.current.handleFastloopDelta(deltaFor(preview, '错误后迟到')) })
    expect(hook.current.activePreview).toBeNull()

    act(() => { hook.current.clearSidecarError() })
    expect(hook.current.sidecarError).toBeNull()
  })

  it('treats a completion without assistantMessageId as failed and keeps no phantom preview', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1', onSettled })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!

    let result = true
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview, { assistantMessageId: undefined }))
      result = await sending
    })
    expect(result).toBe(false)
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sidecarError).toBe('sidecar_failed')
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('rejects a completion from another thread', async () => {
    const fake = createFakeClient()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1' })
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!

    let result = true
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview, { threadId: 'thread-2' }))
      result = await sending
    })
    expect(result).toBe(false)
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sidecarError).toBe('sidecar_failed')
  })
})

describe('useDualBrainSidecar thread switching and client events', () => {
  it('hides old preview on thread switch and ignores stale completion while a new thread is active', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-a', agentId: 'agent-a', onSettled })
    let sendingA!: Promise<boolean>
    await act(async () => { sendingA = hook.current.sendSidecar('A 问题') })
    const previewA = hook.current.activePreview!

    await hook.rerender({ client: fake.client, threadId: 'thread-b', agentId: 'agent-b', onSettled })
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sendingSidecar).toBe(false)
    expect(hook.current.sidecarError).toBeNull()

    act(() => { hook.current.handleFastloopDelta(deltaFor(previewA, '旧线程', { threadId: 'thread-a', agentId: 'agent-a' })) })
    expect(hook.current.activePreview).toBeNull()

    let sendingB!: Promise<boolean>
    await act(async () => { sendingB = hook.current.sendSidecar('B 问题') })
    const previewB = hook.current.activePreview!
    expect(previewB.userText).toBe('B 问题')
    expect(previewB.sidecarId).not.toBe(previewA.sidecarId)
    expect(fake.pending[1]?.params).toMatchObject({ threadId: 'thread-b', agentId: 'agent-b', text: 'B 问题' })

    let resultA = true
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(previewA, { threadId: 'thread-a', agentId: 'agent-a' }))
      resultA = await sendingA
    })
    expect(resultA).toBe(false)
    expect(onSettled).not.toHaveBeenCalled()
    expect(hook.current.activePreview?.sidecarId).toBe(previewB.sidecarId)
    expect(hook.current.sendingSidecar).toBe(true)

    act(() => { hook.current.handleFastloopDelta(deltaFor(previewA, '跨线程迟到', { threadId: 'thread-a', agentId: 'agent-a' })) })
    expect(hook.current.activePreview?.streamingText).toBe('')
    act(() => { hook.current.handleFastloopDelta(deltaFor(previewB, 'B 流', { threadId: 'thread-b', agentId: 'agent-b' })) })
    expect(hook.current.activePreview?.streamingText).toBe('B 流')

    let resultB = false
    await act(async () => {
      fake.pending[1]!.resolve(completionFor(previewB, { threadId: 'thread-b', agentId: 'agent-b' }))
      resultB = await sendingB
    })
    expect(resultB).toBe(true)
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(hook.current.activePreview).toBeNull()
  })

  it('keeps generations distinct when switching A -> B -> A', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-a', agentId: 'agent-a', onSettled })
    let sendingOldA!: Promise<boolean>
    await act(async () => { sendingOldA = hook.current.sendSidecar('旧 A') })
    const oldPreview = hook.current.activePreview!

    await hook.rerender({ client: fake.client, threadId: 'thread-b', agentId: 'agent-b', onSettled })
    await hook.rerender({ client: fake.client, threadId: 'thread-a', agentId: 'agent-a', onSettled })
    expect(hook.current.activePreview).toBeNull()
    expect(hook.current.sendingSidecar).toBe(false)

    let oldResult = true
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(oldPreview, { threadId: 'thread-a', agentId: 'agent-a' }))
      oldResult = await sendingOldA
    })
    expect(oldResult).toBe(false)
    expect(onSettled).not.toHaveBeenCalled()

    act(() => { hook.current.handleFastloopDelta(deltaFor(oldPreview, '旧代迟到', { threadId: 'thread-a', agentId: 'agent-a' })) })
    expect(hook.current.activePreview).toBeNull()

    let sendingNewA!: Promise<boolean>
    await act(async () => { sendingNewA = hook.current.sendSidecar('新 A') })
    const newPreview = hook.current.activePreview!
    expect(newPreview.sidecarId).not.toBe(oldPreview.sidecarId)
    act(() => { hook.current.handleFastloopDelta(deltaFor(oldPreview, '旧 sidecar', { threadId: 'thread-a', agentId: 'agent-a', sidecarId: oldPreview.sidecarId })) })
    expect(hook.current.activePreview?.streamingText).toBe('')
    act(() => { hook.current.handleFastloopDelta(deltaFor(newPreview, '新流', { threadId: 'thread-a', agentId: 'agent-a' })) })
    expect(hook.current.activePreview?.streamingText).toBe('新流')
    await act(async () => {
      fake.pending[1]!.resolve(completionFor(newPreview, { threadId: 'thread-a', agentId: 'agent-a' }))
      await sendingNewA
    })
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('auto-subscribes to real client onEvent deltas and cleans up on unmount', async () => {
    const fake = createFakeClient()
    const onSettled = vi.fn()
    const hook = await mountHook({ client: fake.client, threadId: 'thread-1', agentId: 'agent-1', onSettled })
    expect(fake.onEvent).toHaveBeenCalledTimes(1)

    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!
    act(() => {
      fake.emit({ method: 'muse.fastloop.delta', params: deltaFor(preview, '你') })
      fake.emit({ method: 'muse.fastloop.delta', params: deltaFor(preview, '好') })
      fake.emit({ method: 'agent.thought.delta', params: deltaFor(preview, '不应累加') })
      fake.emit({ method: 'muse.fastloop.delta', params: deltaFor(preview, '不应累加', { threadId: 'thread-2' }) })
    })
    expect(hook.current.activePreview?.streamingText).toBe('你好')

    await hook.unmount()
    expect(fake.off).toHaveBeenCalledTimes(1)
    expect(fake.listenerCount()).toBe(0)

    let result = true
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview))
      result = await sending
    })
    expect(result).toBe(false)
    expect(onSettled).not.toHaveBeenCalled()
  })

  it('streams through the Web workbench when the ThreadClient adapter only forwards requests', async () => {
    const fake = createFakeClient()
    const subscribe = vi.fn()
    const client = { request: fake.client.request, subscribe }
    const options = { client, eventSource: { onEvent: fake.onEvent }, threadId: 'thread-1', agentId: 'agent-1' }
    const hook = await mountHook(options)
    expect(subscribe).not.toHaveBeenCalled()
    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!
    act(() => {
      for (const text of ['你', '好']) fake.emit({ method: 'muse.fastloop.delta', params: deltaFor(preview, text) })
    })
    expect(hook.current.activePreview?.streamingText).toBe('你好')
    await act(async () => {
      fake.pending[0]!.resolve(completionFor(preview))
      expect(await sending).toBe(true)
    })
    await hook.unmount()
    expect(fake.listenerCount()).toBe(0)
  })

  it('prefers client.onEvent over the Web bridge and never subscribes twice', async () => {
    const fake = createFakeClient()
    const bridge = vi.fn()
    const hook = await mountHook({ client: fake.client, eventSource: { onEvent: bridge }, threadId: 'thread-1', agentId: null })
    expect(fake.listenerCount()).toBe(1)
    expect(bridge).not.toHaveBeenCalled()
    await hook.unmount()
    expect(fake.listenerCount()).toBe(0)
  })

  it('falls back to a one-listener subscribe port and unsubscribes on unmount', async () => {
    const listeners: EventListener[] = []
    const off = vi.fn()
    const request = vi.fn(() => new Promise<unknown>(() => undefined))
    const subscribe = vi.fn((listener: EventListener) => {
      listeners.push(listener)
      return () => { off() }
    })
    const client = { request, subscribe } as unknown as SidecarClient
    const hook = await mountHook({ client, threadId: 'thread-1', agentId: 'agent-1' })
    expect(subscribe).toHaveBeenCalledTimes(1)

    let sending!: Promise<boolean>
    await act(async () => { sending = hook.current.sendSidecar('你好') })
    const preview = hook.current.activePreview!
    act(() => { for (const listener of listeners) listener(deltaFor(preview, '流')) })
    expect(hook.current.activePreview?.streamingText).toBe('流')
    expect(sending).toBeInstanceOf(Promise)

    await hook.unmount()
    expect(off).toHaveBeenCalledTimes(1)
  })

  it('never treats ConsoleClient subscribe(invalidate, status) as a delta event stream', async () => {
    const off = vi.fn()
    let called = 0
    // Keep the real two-parameter arity: vi.fn() wrappers erase Function.length.
    const subscribe = (_invalidate: unknown, _status: unknown) => { called += 1; return off }
    const request = vi.fn(() => new Promise<unknown>(() => undefined))
    const client = { request, subscribe } as unknown as SidecarClient
    const hook = await mountHook({ client, threadId: 'thread-1', agentId: 'agent-1' })
    expect(called).toBe(0)
    await hook.unmount()
    expect(off).not.toHaveBeenCalled()
  })
})
