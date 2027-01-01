import { afterEach, describe, expect, it, vi } from 'vitest'
import { anySignal, timeoutSignal, withAbort } from './abort'
import { ConsoleClient } from './client'

const origin = 'https://loom.test'
const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'owner' }

function missing(...methods: string[]): void {
  class WebKitSignal extends AbortSignal {}
  for (const method of methods) Object.defineProperty(WebKitSignal, method, { value: undefined })
  vi.stubGlobal('AbortSignal', WebKitSignal)
  vi.useFakeTimers()
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('WebKit startup without modern abort helpers', () => {
  it.each(['any', 'timeout', 'both'])('reads providers, signs in, restores and independently cancels SSE without %s', async feature => {
    if (feature === 'both') missing('any', 'timeout')
    else missing(feature)
    const rows = new Map<string, string>()
    const storage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value) }, removeItem: (key: string) => { rows.delete(key) } }
    const streams: AbortSignal[] = []
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/auth/status')) return Response.json({ providers: { github: true, google: false }, bootstrapLocked: true, ownerGithubRequired: false, ownerGithubBound: true, allowMemberLogin: true })
      if (String(url).endsWith('/events')) return new Promise<Response>((_, reject) => {
        const signal = init!.signal!
        streams.push(signal)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      return Response.json(session)
    }
    const client = new ConsoleClient(origin, fetcher, storage)
    expect(await client.authStatus()).toMatchObject({
      providers: { github: true, google: false }, ownerLogin: { github: true },
      memberLogin: { password: true, github: true, google: false, inviteRequired: true },
      ownerClaimRequired: false, lockdownActive: false
    })
    await client.login('fixture')
    const first = client.subscribe(vi.fn(), vi.fn())
    const second = client.subscribe(vi.fn(), vi.fn())
    await vi.advanceTimersByTimeAsync(30_000)
    expect(streams.map(signal => signal.aborted)).toEqual([false, false])
    first()
    expect(streams.map(signal => signal.aborted)).toEqual([true, false])
    const restored = new ConsoleClient(origin, fetcher, storage)
    await expect(restored.restore()).resolves.toBe(true)
    client.clear()
    expect(streams[1].aborted).toBe(true)
    second(); restored.clear()
  })

  it('keeps the deployment and explicit login policy, and sends the invite wire intent', async () => {
    missing('any', 'timeout')
    const policy = {
      deployment: 'personal', ownerClaimRequired: false, lockdownActive: true,
      ownerLogin: { github: false }, memberLogin: { password: false, github: false, google: false, inviteRequired: true },
      providers: { github: false, google: false }, bootstrapLocked: false, ownerGithubRequired: false,
      ownerGithubBound: false, allowMemberLogin: false
    }
    let body: unknown
    const client = new ConsoleClient(origin, async (url, init) => {
      if (String(url).endsWith('/auth/status')) return Response.json(policy)
      body = JSON.parse(String(init?.body))
      return Response.json({}, { status: 400 })
    })
    expect(await client.authStatus()).toMatchObject(policy)
    await expect(client.startOAuth('google', 'redeemInvite', { inviteToken: 'fixture' })).rejects.toThrow()
    expect(body).toEqual({ intent: 'invite', inviteToken: 'fixture' })
    client.clear()
  })

  it('propagates the first reason, including pre-abort, and detaches the other inputs', async () => {
    missing('any', 'timeout')
    const caller = new AbortController(), lifetime = new AbortController()
    const remove = vi.spyOn(lifetime.signal, 'removeEventListener')
    const signal = anySignal([caller.signal, lifetime.signal, timeoutSignal(10)])
    const reason = new DOMException('cancelled', 'AbortError')
    caller.abort(reason)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(anySignal([lifetime.signal, caller.signal]).reason).toBe(reason)
    lifetime.abort()
    await vi.advanceTimersByTimeAsync(10)
    expect(signal.reason).toBe(reason)
  })

  it('rejects a stalled ticket body with TimeoutError and never installs its late session', async () => {
    missing('any', 'timeout')
    let complete!: (value: typeof session) => void
    const body = new Promise<typeof session>(resolve => { complete = resolve })
    const client = new ConsoleClient(origin, async url => String(url).endsWith('/login-ticket')
      ? Object.assign(Response.json({}), { json: () => body }) : Response.json({ ...session, clientId: 'd'.repeat(64) }))
    const failure = client.loginTicket('fixture').catch(error => error)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(20_000)
    const error = await failure
    expect(error).toBeInstanceOf(DOMException)
    expect(error.name).toBe('TimeoutError')
    expect(client.authenticated).toBe(false)
    await client.login('retry')
    complete(session)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.editingScope).toBe(`${origin}/owner/${'d'.repeat(64)}`)
    client.clear()
  })

  it('keeps durable login intact when a timed-out restore returns a late 401', async () => {
    missing('any', 'timeout')
    let respond!: (response: Response) => void
    const auth = {
      read: async () => ({ version: 1 as const, origin, token: session.token, ownerId: session.ownerId, expiresAt: null }),
      write: vi.fn(), remove: vi.fn()
    }
    let stalled = true
    const client = new ConsoleClient(origin, async () => stalled
      ? new Promise<Response>(resolve => { respond = resolve }) : Response.json(session), undefined, auth)
    const failed = expect(client.restore()).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(20_000)
    await failed
    stalled = false
    await expect(client.restore()).resolves.toBe(true)
    respond(Response.json({}, { status: 401 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(auth.remove).not.toHaveBeenCalled()
    expect(client.authenticated).toBe(true)
    client.clear()
  })

  it('does not expire a new session on a late /devices 401, even when fetch ignored abort', async () => {
    missing('any', 'timeout')
    let respond!: (response: Response) => void
    const client = new ConsoleClient(origin, async url => {
      if (String(url).endsWith('/devices')) return new Promise<Response>(resolve => { respond = resolve })
      if (String(url).endsWith('/auth/me')) return Response.json({ user: { userId: 'owner', role: 'owner', status: 'active' } })
      return Response.json(session)
    })
    await client.login('fixture')
    const account = client.accountSnapshot()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await account).user.role).toBe('owner')
    await client.login('retry')
    respond(Response.json({}, { status: 401 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(client.authenticated).toBe(true)
    client.clear()
  })

  it('does not attach a late workspace module after a retry', async () => {
    missing('timeout')
    let finish!: (value: string) => void
    const attach = vi.fn()
    const late = new Promise<string>(resolve => { finish = resolve })
    const expired = expect(withAbort(late, timeoutSignal(25_000)).then(attach)).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(25_000)
    await expired
    await withAbort(Promise.resolve('new'), timeoutSignal(25_000)).then(attach)
    finish('old')
    await vi.advanceTimersByTimeAsync(0)
    expect(attach.mock.calls).toEqual([['new']])
  })
})

it('clones nested startup defaults before shared modules load on older WebKit', async () => {
  vi.stubGlobal('structuredClone', undefined)
  await import('./structured-clone')
  const source = { items: [{ value: 1 }], optional: undefined }
  const copy = structuredClone(source)
  copy.items[0].value++
  expect(source.items[0].value).toBe(1)
  expect(copy).toHaveProperty('optional')
})
