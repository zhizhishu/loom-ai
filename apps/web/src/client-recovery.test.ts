import { describe, expect, it, vi } from 'vitest'
import { ConsoleClient, WEB_OPERATIONS } from './client'
import type { ThreadReadInvalidation } from '@contracts'
import { RECOVERY_KEY } from './tab-recovery'
import { newCommandId } from '../../desktop/src/shared/command-id'

const identity = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'owner' }
const origin = 'http://localhost:4317'
const storage = () => {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}
const command = () => ({ commandId: newCommandId(), threadId: 'original', body: 'original text', execution: null })
const unknown = () => Response.json({ result: { state: 'unknown' } })
const rpc = (init?: RequestInit) => JSON.parse(String(init?.body)) as { operation: string; params: ReturnType<typeof command> }

// Owns the client recovery transaction, not Core's idempotency implementation.
// Controlled response loss distinguishes unknown receipts from known failures.
describe('global Web connection recovery', () => {
  it('blocks new operations after a stopped service, preserves the original and explicitly retries it once', async () => {
    let available = true
    const saved = storage()
    const dispatches: unknown[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      if (!available) throw new TypeError('service stopped')
      const request = rpc(init)
      if (request.operation === 'commands.reconcile') return unknown()
      if (request.operation === 'thread.messages.send') dispatches.push(request.params)
      return Response.json({ result: { ok: true } })
    })
    const client = new ConsoleClient(origin, fetcher, saved)
    await client.login('test')
    available = false
    const params = command(), original = structuredClone(params)
    const pending = client.request('thread.messages.send', params)
    await vi.waitFor(() => expect(client.connectionState).toBe('offline'))
    params.body = 'later unsent text'
    const before = fetcher.mock.calls.length
    await expect(client.request('threads.create', command())).rejects.toThrow('恢复连接')
    await expect(client.files('read', {})).rejects.toThrow('恢复连接')
    await expect(client.avatar('save', {})).rejects.toThrow('恢复连接')
    expect(fetcher.mock.calls.length).toBe(before)
    expect(client.pendingCommandCount).toBe(1)
    expect(JSON.parse(saved.getItem(RECOVERY_KEY)!).pending[0].params).toEqual(original)
    await expect(client.retryPending()).rejects.toThrow('service stopped')
    expect(client.authenticated).toBe(true)
    available = true
    await client.retryPending()
    await expect(pending).resolves.toEqual({ ok: true })
    expect(dispatches).toEqual([original])
    expect(client.connectionState).toBe('live')
    expect(client.pendingCommandCount).toBe(0)
    await client.request('thread.messages.send', { ...command(), threadId: 'another conversation' })
    expect(dispatches).toHaveLength(2)
    client.clear()
  })

  it('recovers a recorded result after response loss without resending or clearing unrelated draft storage', async () => {
    const saved = storage()
    saved.setItem('loom.web.edits.v1', 'unsent draft')
    let recorded = false, sends = 0
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      const request = rpc(init)
      if (request.operation === 'thread.messages.send') { sends++; throw new TypeError('reply lost') }
      if (request.operation === 'commands.reconcile') return recorded ? Response.json({ result: { state: 'recorded', result: { id: 'original-result' } } }) : unknown()
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient(origin, fetcher, saved)
    await client.login('test')
    const pending = client.request('thread.messages.send', command())
    await vi.waitFor(() => expect(client.connectionState).toBe('offline'))
    recorded = true
    await client.retryPending()
    await expect(pending).resolves.toEqual({ id: 'original-result' })
    expect(sends).toBe(1)
    expect(saved.getItem('loom.web.edits.v1')).toBe('unsent draft')
    expect(JSON.parse(saved.getItem(RECOVERY_KEY)!).pending).toEqual([])
    client.clear()
  })

  it('settles a definitive Core rejection during retry and releases both the original promise and recovery gate', async () => {
    let sends = 0
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      const request = rpc(init)
      if (request.operation === 'commands.reconcile') return unknown()
      if (request.operation === 'thread.messages.send') {
        if (++sends === 1) throw new TypeError('lost')
        return Response.json({ error: { code: 'draft_changed', message: '草稿已变化' } })
      }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const settled = client.request('thread.messages.send', command()).catch(error => error)
    await vi.waitFor(() => expect(client.connectionState).toBe('offline'))
    await client.retryPending()
    expect(await settled).toMatchObject({ code: 'draft_changed' })
    expect(client.pendingCommandCount).toBe(0)
    expect(client.connectionState).toBe('live')
    await expect(client.request('thread.messages.send', command())).rejects.toThrow('草稿已变化')
    expect(client.pendingCommandCount).toBe(0)
    client.clear()
  })

  it('keeps a LOOM domain rejection typed and live instead of reconciling it as a lost service', async () => {
    const operations: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      const request = rpc(init)
      operations.push(request.operation)
      if (request.operation === 'commands.reconcile') throw new Error('a LOOM command must not be reconciled')
      return Response.json({ error: {
        kind: 'domain_rejection', code: 'LOOM_TASK_NOT_IN_REVIEW',
        message: 'LOOM task t is BLOCKED and cannot be reviewed'
      } })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const rejection = await client.request('loom.review.record', {
      commandId: newCommandId(), missionId: 'm', taskId: 't', candidateId: 'c1'
    }).catch(error => error)
    // 真实领域拒绝必须保留 kind/code/message，不能被降级成未知或断线。
    expect(rejection).toMatchObject({
      kind: 'domain_rejection', code: 'LOOM_TASK_NOT_IN_REVIEW',
      message: 'LOOM task t is BLOCKED and cannot be reviewed'
    })
    expect(operations).toEqual(['loom.review.record'])
    expect(client.connectionState).toBe('live')
    expect(client.pendingCommandCount).toBe(0)
    client.clear()
  })

  // 退回重做（受阻视图写 `loom.task.release`）：只在已登录的 Owner 会话里原样发出
  // Mission 和 Task 两个身份，不带 commandId，也不被当成断线去 reconcile。
  it('sends the Owner task release unchanged and never reconciles it', async () => {
    const bodies: Array<{ operation: string; params: unknown }> = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      const request = JSON.parse(String(init?.body)) as { operation: string; params: unknown }
      bodies.push(request)
      if (request.operation === 'commands.reconcile') throw new Error('a LOOM command must not be reconciled')
      return Response.json({ error: {
        kind: 'domain_rejection', code: 'LOOM_TASK_NOT_RELEASABLE',
        message: 'LOOM task t cannot be released from its current state'
      } })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    expect(WEB_OPERATIONS).toContain('loom.task.release')
    const rejection = await client.request('loom.task.release', { missionId: 'm', taskId: 't' }).catch(error => error)
    // 只发真实身份这两字段：没有 commandId，也不转发任何用户身份字段。
    expect(bodies).toEqual([{ operation: 'loom.task.release', params: { missionId: 'm', taskId: 't' } }])
    expect(rejection).toMatchObject({
      kind: 'domain_rejection', code: 'LOOM_TASK_NOT_RELEASABLE',
      message: 'LOOM task t cannot be released from its current state'
    })
    expect(client.connectionState).toBe('live')
    expect(client.pendingCommandCount).toBe(0)
    client.clear()
  })

  it('waits for an already-running receipt lookup and coalesces repeated recovery clicks', async () => {
    let release: ((response: Response) => void) | undefined
    let sends = 0
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      const request = rpc(init)
      if (request.operation === 'commands.reconcile') return new Promise(resolve => { release = resolve })
      if (request.operation === 'thread.messages.send') { sends++; throw new TypeError('lost after commit') }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const pending = client.request('thread.messages.send', command())
    await vi.waitFor(() => expect(release).toBeDefined())
    const first = client.retryPending(), second = client.retryPending()
    expect(first).toBe(second)
    await Promise.resolve()
    expect(sends).toBe(1)
    release!(Response.json({ result: { state: 'recorded', result: 'original' } }))
    await first
    await expect(pending).resolves.toBe('original')
    expect(sends).toBe(1)
    client.clear()
  })

  it('does not treat rejection of a retry at Host admission as proof that the earlier command failed', async () => {
    let sends = 0, recorded = false
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      const request = rpc(init)
      if (request.operation === 'commands.reconcile') return recorded ? Response.json({ result: { state: 'recorded', result: 'original' } }) : unknown()
      if (request.operation === 'thread.messages.send') {
        if (++sends === 1) throw new TypeError('lost')
        return Response.json({ error: { code: 'request_capacity' } }, { status: 429 })
      }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const pending = client.request('thread.messages.send', command())
    await vi.waitFor(() => expect(client.connectionState).toBe('offline'))
    await expect(client.retryPending()).rejects.toThrow('恢复连接')
    expect(client.pendingCommandCount).toBe(1)
    recorded = true
    await client.retryPending()
    await expect(pending).resolves.toBe('original')
    expect(sends).toBe(2)
    client.clear()
  })

  it('reports SSE disconnects and reconnects promptly on recovery without dispatching a command', async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const states: string[] = []
    const changes: ThreadReadInvalidation[] = []
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      if (String(url).endsWith('/events')) return new Response(new ReadableStream({ start(controller) { streams.push(controller) } }))
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const unsubscribe = client.subscribe(change => changes.push(change), state => states.push(state))
    await vi.waitFor(() => expect(states.at(-1)).toBe('live'))
    streams[0].enqueue(new TextEncoder().encode('event: invalidate\ndata: {"teamsChanged":true,"referencesChanged":true}\n\nevent: invalidate\ndata: {"messages":[]}\n\n'))
    await vi.waitFor(() => expect(changes).toEqual([{ resync: false, teamsChanged: true, referencesChanged: true, messages: [] }]))
    streams[0].close()
    await vi.waitFor(() => expect(states).toContain('reconnecting'))
    expect(client.connectionState).toBe('live')
    await client.retryPending()
    await vi.waitFor(() => expect(streams).toHaveLength(2))
    expect(states.at(-1)).toBe('live')
    streams[1].enqueue(new TextEncoder().encode('event: resync\ndata: {}\n\n'))
    await vi.waitFor(() => expect(changes.at(-1)?.resync).toBe(true))
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/request')).map(([, init]) => rpc(init).operation)).toEqual(['app.info'])
    unsubscribe(); streams[1].close(); client.clear()
  })

  it('requests events again within two seconds of a visible stream closing, without a wake', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const client = new ConsoleClient(origin, async url => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      expect(String(url)).toBe(origin + '/api/v1/events')
      return new Response(new ReadableStream({ start(controller) { streams.push(controller) } }))
    })
    let stop: (() => void) | undefined
    try {
      await client.login('test')
      vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
      stop = client.subscribe(() => undefined, () => undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(streams).toHaveLength(1)
      streams[0]!.close()
      await vi.advanceTimersByTimeAsync(2000)
      expect(streams).toHaveLength(2)
    } finally { stop?.(); vi.unstubAllGlobals(); client.clear(); random.mockRestore(); vi.useRealTimers() }
  })

  it('parks a displaced hidden tab and waits the first retry delay after a wake', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
    const events = new EventTarget()
    const client = new ConsoleClient(origin, async url => String(url).endsWith('/login') ? Response.json(identity)
      : new Response(new ReadableStream({ start(controller) { streams.push(controller) } })))
    let stop: (() => void) | undefined
    try {
      await client.login('test')
      vi.stubGlobal('document', page)
      vi.stubGlobal('window', events)
      stop = client.subscribe(() => undefined, () => undefined)
      await vi.advanceTimersByTimeAsync(0)
      for (const [index, wake] of ['visible', 'online', 'manual'].entries()) {
        page.visibilityState = 'hidden'
        streams[index]!.close()
        await vi.advanceTimersByTimeAsync(0)
        page.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(60_000)
        expect(streams).toHaveLength(index + 1)
        if (wake === 'visible') {
          page.visibilityState = 'visible'
          page.dispatchEvent(new Event('visibilitychange'))
        } else if (wake === 'online') events.dispatchEvent(new Event('online'))
        else client.wakeLive()
        await vi.advanceTimersByTimeAsync(749)
        expect(streams).toHaveLength(index + 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(streams).toHaveLength(index + 2)
      }
      streams[3]!.close()
      await vi.advanceTimersByTimeAsync(0)
      stop()
      events.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(streams).toHaveLength(4)
    } finally { stop?.(); vi.unstubAllGlobals(); client.clear(); random.mockRestore(); vi.useRealTimers() }
  })

  it('opens recovery when a successful HTTP response loses its body', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/login') ? Response.json(identity)
      : new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('truncated body')) } })))
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    await expect(client.request('app.info')).rejects.toThrow('truncated body')
    expect(client.connectionState).toBe('offline')
    client.clear()
  })

  it('keeps ordinary reads available through a 429 and does not bypass Retry-After on wake', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const states: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      if (String(url).endsWith('/events')) {
        attempts++
        return attempts === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': '75' } })
          : new Response(null, { status: 403 })
      }
      expect(rpc(init).operation).toBe('app.info')
      return Response.json({ result: { reachable: true } })
    })
    const client = new ConsoleClient(origin, fetcher)
    let stop: (() => void) | undefined
    try {
      await client.login('test')
      stop = client.subscribe(() => undefined, state => states.push(state))
      await vi.advanceTimersByTimeAsync(0)
      expect(states.at(-1)).toBe('reconnecting')
      expect(client.connectionState).toBe('live')
      await expect(client.request('app.info')).resolves.toEqual({ reachable: true })
      client.wakeLive()
      await vi.advanceTimersByTimeAsync(74_999)
      expect(attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toBe(2)
      client.wakeLive()
      await vi.advanceTimersByTimeAsync(300_000)
      expect(attempts).toBe(2)
      expect(client.connectionState).toBe('live')
      expect(states.at(-1)).not.toBe('reconnecting')
    } finally { stop?.(); client.clear(); vi.useRealTimers() }
  })

  it('keeps new operations blocked after an events fetch network error until an HTTP response arrives', async () => {
    let attempts = 0
    let second: ReadableStreamDefaultController<Uint8Array> | undefined
    let open: ((response: Response) => void) | undefined
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      if (++attempts === 1) throw new TypeError('network offline')
      return new Promise(resolve => { open = resolve })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const unsubscribe = client.subscribe(() => undefined, () => undefined)
    await vi.waitFor(() => expect(client.connectionState).toBe('offline'))
    client.wakeLive()
    await vi.waitFor(() => expect(open).toBeDefined(), { timeout: 2000 })
    expect(client.connectionState).toBe('offline')
    await expect(client.request('threads.create', command())).rejects.toThrow('恢复连接')
    expect(client.pendingCommandCount).toBe(0)
    open!(new Response(new ReadableStream({ start(controller) { second = controller } })))
    await vi.waitFor(() => expect(client.connectionState).toBe('live'))
    unsubscribe(); second!.close(); client.clear()
  })

  it('ignores an old HTTP error body arriving after reauthentication', async () => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined
    const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/login') ? Response.json(identity)
      : new Response(new ReadableStream({ start(controller) { body = controller } }), { status: 503 }))
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const old = client.request('app.info')
    await vi.waitFor(() => expect(body).toBeDefined())
    await client.login('test')
    body!.enqueue(new TextEncoder().encode('{"error":{"code":"core_unavailable"}}')); body!.close()
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    expect(client.connectionState).toBe('live')
    client.clear()
  })

  it('settles a definitive upload rejection on retry instead of trapping the page', async () => {
    let uploads = 0
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) return Response.json(identity)
      if (String(url).endsWith('/uploads')) {
        if (++uploads === 1) throw new TypeError('lost')
        return Response.json({ error: { code: 'draft_changed' } }, { status: 409 })
      }
      return Response.json({ result: {}, state: 'unknown' })
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('test')
    const pending = client.uploadFile('t', 1, new File(['original'], 'test.txt')).catch(error => error)
    await vi.waitFor(() => expect(client.connectionState).toBe('offline'))
    await client.retryPending()
    expect(await pending).toMatchObject({ code: 'draft_changed' })
    expect(client.pendingCommandCount).toBe(0)
    expect(client.connectionState).toBe('live')
    client.clear()
  })

  it.each([undefined, { kind: 'pasted_text' as const }])('keeps an unknown upload intent after refresh and reuses it on exact-file selection (%j)', async target => {
    const saved = storage(), intents: unknown[] = []
    let completed = false
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login') || String(url).endsWith('/session')) return Response.json(identity)
      if (String(url).endsWith('/uploads')) {
        intents.push(JSON.parse(String((init?.body as FormData).get('intent'))))
        if (!completed) throw new TypeError('lost')
        return Response.json({ draft: { id: 'source', displayName: 'test.txt', sourcePath: '/fixture/test.txt', kind: 'file', mediaType: 'text/plain', observedByteSize: 8 } })
      }
      return Response.json({ result: {}, state: 'unknown' })
    })
    const first = new ConsoleClient(origin, fetcher, saved)
    await first.login('test')
    void first.uploadFile('t', 1, new File(['original'], 'test.txt'), target)
    await vi.waitFor(() => expect(first.connectionState).toBe('offline'))
    const restored = new ConsoleClient(origin, fetcher, saved)
    await restored.restore()
    expect(await restored.retryPending()).toBe(true)
    expect(restored.connectionState).toBe('live')
    expect(restored.pendingCommandCount).toBe(1)
    expect(JSON.parse(saved.getItem(RECOVERY_KEY)!).uploads).toEqual(intents)
    completed = true
    await restored.uploadFile('t', 99, new File(['original'], 'test.txt'), target)
    expect(intents).toHaveLength(2)
    expect(intents[1]).toEqual(intents[0])
    expect(restored.pendingCommandCount).toBe(0)
    restored.clear()
  })
})
