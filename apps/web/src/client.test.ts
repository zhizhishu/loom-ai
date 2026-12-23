import { describe, expect, it, vi } from 'vitest'
import { ConsoleClient, InvalidationDecoder, SessionRequired, readHostSessionCapabilities, readMemberDirectoryPage } from './client'
import { newCommandId } from '../../desktop/src/shared/command-id'

// Owns browser credential routing and connection generations. Host HTTP tests
// cannot detect a client adding cookies, following a redirect, or accepting a
// late response from a replaced session.
describe('console transport', () => {
  it('uses Host channel capabilities and fences a channel reply across reauthentication', async () => {
    let pending: ((value: Response) => void) | undefined
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', channels: 'desktop' })
      return new Promise(resolve => { pending = resolve })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    expect(client.channels).toBe('unsupported')
    await client.login('b'.repeat(64)); expect(client.channels).toBe('desktop')
    const old = client.channel({ operation: 'retry', kind: 'dingtalk', agentId: 'original' })
    await client.login('b'.repeat(64))
    pending!(Response.json({ result: { schemaVersion: 4 } }))
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    for (const [code, expected] of [
      ['channel_session_expired', '请在运行此服务的 LOOM Desktop 中重新连接账号'],
      ['channel_operation_failed', '请重新读取发布状态']
    ]) {
      const next = client.channel({ operation: 'get' })
      pending!(Response.json({ error: { code } }, { status: 503 }))
      await expect(next).rejects.toThrow(expected)
    }
    client.clear()
  })

  it('a6_f42_2 uses Host channel capabilities and fences a channel reply across reauthentication', async () => {
    let pending: ((value: Response) => void) | undefined
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', channels: 'desktop' })
      return new Promise(resolve => { pending = resolve })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    expect(client.channels).toBe('unsupported')
    await client.login('b'.repeat(64)); expect(client.channels).toBe('desktop')
    const old = client.channel({ operation: 'retry', kind: 'dingtalk', agentId: 'old-room' })
    await client.login('b'.repeat(64))
    pending!(Response.json({ result: { schemaVersion: 4 } }))
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    for (const [code, expected] of [
      ['channel_session_expired', '请在运行此服务的 LOOM Desktop 中重新连接账号'],
      ['channel_operation_failed', '请重新读取发布状态']
    ]) {
      const next = client.channel({ operation: 'get' })
      pending!(Response.json({ error: { code } }, { status: 503 }))
      await expect(next).rejects.toThrow(expected)
    }
    client.clear()
  })

  it('a6_f42_0 uses Host channel capabilities and fences a channel reply across reauthentication', async () => {
    let pending: ((value: Response) => void) | undefined
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', channels: 'desktop' })
      return new Promise(resolve => { pending = resolve })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    expect(client.channels).toBe('unsupported')
    await client.login('b'.repeat(64)); expect(client.channels).toBe('desktop')
    const old = client.channel({ operation: 'retry', kind: 'dingtalk', agentId: 'first' })
    await client.login('b'.repeat(64))
    pending!(Response.json({ result: { schemaVersion: 4 } }))
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    for (const [code, expected] of [
      ['channel_session_expired', '请在运行此服务的 LOOM Desktop 中重新连接账号'],
      ['channel_operation_failed', '请重新读取发布状态']
    ]) {
      const next = client.channel({ operation: 'get' })
      pending!(Response.json({ error: { code } }, { status: 503 }))
      await expect(next).rejects.toThrow(expected)
    }
    client.clear()
  })

  it('a6_f42_1 uses Host channel capabilities and fences a channel reply across reauthentication', async () => {
    let pending: ((value: Response) => void) | undefined
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', channels: 'desktop' })
      return new Promise(resolve => { pending = resolve })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    expect(client.channels).toBe('unsupported')
    await client.login('b'.repeat(64)); expect(client.channels).toBe('desktop')
    const old = client.channel({ operation: 'retry', kind: 'dingtalk', agentId: 'alice' })
    await client.login('b'.repeat(64))
    pending!(Response.json({ result: { schemaVersion: 4 } }))
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    for (const [code, expected] of [
      ['channel_session_expired', '请在运行此服务的 LOOM Desktop 中重新连接账号'],
      ['channel_operation_failed', '请重新读取发布状态']
    ]) {
      const next = client.channel({ operation: 'get' })
      pending!(Response.json({ error: { code } }, { status: 503 }))
      await expect(next).rejects.toThrow(expected)
    }
    client.clear()
  })

  it('sends the Lark provider kind unchanged for publish and retry', async () => {
    const bodies: unknown[] = []
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', channels: 'desktop' })
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ result: { schemaVersion: 4 } })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    await client.channel({ operation: 'publish', kind: 'lark', agentId: 'agent-a' })
    await client.channel({ operation: 'retry', kind: 'lark', agentId: 'agent-a' })
    expect(bodies).toEqual([
      { operation: 'publish', kind: 'lark', agentId: 'agent-a' },
      { operation: 'retry', kind: 'lark', agentId: 'agent-a' }
    ])
    client.clear()
  })

  it('rejects an incompatible Host before installing credentials or admitting business requests', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ protocolVersion: 2, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }))
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await expect(client.login('b'.repeat(64))).rejects.toThrow('网页端与服务的版本不一致，请使用同一版本。')
    await expect(client.request('app.info')).rejects.toBeInstanceOf(SessionRequired)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).protocolVersion).toBe(6)
    const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }
    fetcher.mockResolvedValue(Response.json(session))
    await client.login('b'.repeat(64))
    const scope = client.editingScope
    fetcher.mockResolvedValue(Response.json({ ...session, clientId: 'f'.repeat(64) }))
    await expect(client.login('b'.repeat(64))).rejects.toThrow('编辑归属')
    expect(client.authenticated).toBe(false)
    expect(client.editingScope).toBe(scope)
  })

  it('refuses the retired v5 Host protocol instead of negotiating a compatible session', async () => {
    const retired = { protocolVersion: 5, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(retired))
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    // The request itself announces v6; a v5 reply is a foreign Host, not a downgrade.
    await expect(client.login('b'.repeat(64))).rejects.toThrow('网页端与服务的版本不一致，请使用同一版本。')
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).protocolVersion).toBe(6)
    expect(client.authenticated).toBe(false)
    await expect(client.request('app.info')).rejects.toBeInstanceOf(SessionRequired)
    // A ticket exchange is held to the same strict equality, never a range.
    await expect(client.loginTicket('e'.repeat(64))).rejects.toThrow('网页端与服务的版本不一致，请使用同一版本。')
    expect(client.authenticated).toBe(false)
    client.clear()
  })

  it('drops a denied editor resume identity and retries login without it', async () => {
    const first = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }
    const renewed = { protocolVersion: 6, token: 'c'.repeat(64), clientId: 'f'.repeat(64), editorProof: 'f'.repeat(64), ownerId: 'local_user' }
    const loginBodies: Array<{ editor?: unknown }> = []
    let initial = true
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/login')) {
        const body = JSON.parse(String(init?.body))
        loginBodies.push(body)
        if (initial) { initial = false; return Response.json(first) }
        if (body.editor) return Response.json({ error: { code: 'editor_resume_denied' } }, { status: 401 })
        return Response.json(renewed)
      }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    await client.login('b'.repeat(64))
    expect(loginBodies).toHaveLength(3)
    expect(loginBodies[1].editor).toEqual({ clientId: 'd'.repeat(64), proof: 'e'.repeat(64) })
    expect(loginBodies[2].editor).toBeUndefined()
    expect(client.editingScope).toBe(`http://127.0.0.1:4317/local_user/${'f'.repeat(64)}`)
    expect(client.authenticated).toBe(true)
    client.clear()
  })

  it('keeps credentials in explicit headers on the fixed origin and rejects old generations', async () => {
    const token = 'a'.repeat(64)
    let delayed: ((value: Response) => void) | undefined
    let delayedLogout: ((value: Response) => void) | undefined
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async function (this: typeof globalThis, url, options) {
      expect(this).toBe(globalThis)
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token, clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/logout')) return new Promise<Response>(resolve => { delayedLogout = resolve })
      if (String(url).endsWith('/request') && JSON.parse(String(options?.body)).params.delayed) {
        return new Promise<Response>((resolve) => { delayed = resolve })
      }
      return Response.json({ result: { name: 'Loom' } })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await expect(client.request('app.info')).rejects.toBeInstanceOf(SessionRequired)
    await client.login('b'.repeat(64))
    const scope = client.editingScope
    const old = client.request('app.info', { delayed: true })
    await client.login('c'.repeat(64))
    expect(client.editingScope).toBe(scope)
    const resumed = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/login')).at(-1)
    expect(JSON.parse(String(resumed?.[1]?.body)).editor).toEqual({ clientId: 'd'.repeat(64), proof: 'e'.repeat(64) })
    delayed!(new Response('', { status: 401 }))
    await expect(old).rejects.toMatchObject({ name: 'AbortError' })
    await expect(client.request('app.info')).resolves.toEqual({ name: 'Loom' })
    const oldLogout = client.logout()
    await client.login('c'.repeat(64))
    delayedLogout!(new Response(null, { status: 204 }))
    await expect(oldLogout).rejects.toMatchObject({ name: 'AbortError' })
    expect(client.authenticated).toBe(true)
    for (const [url, options] of fetcher.mock.calls) {
      expect(new URL(String(url)).origin).toBe('http://127.0.0.1:4317')
      expect(new URL(String(url)).search).toBe('')
      expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
      const authorization = new Headers(options?.headers).get('Authorization')
      expect(authorization).toBe(String(url).endsWith('/login') ? null : `Bearer ${token}`)
    }
    client.clear()
    await expect(client.request('app.info')).rejects.toBeInstanceOf(SessionRequired)
  })

  it('decodes chunked LF and CRLF invalidations without treating comments or other events as data', () => {
    for (const separator of ['\n', '\r\n']) {
      const source = `:keepalive${separator}${separator}event: resync${separator}data: {}${separator}${separator}event: private${separator}data: secret${separator}${separator}`
      // Every split owns a framing boundary, including the middle of CRLF.
      for (let split = 0; split <= source.length; split++) {
        const decoder = new InvalidationDecoder()
        const first = decoder.push(source.slice(0, split))
        const second = decoder.push(source.slice(split))
        expect(first || second).toBe(true)
        expect(decoder.push(`:keepalive${separator}${separator}`)).toBe(false)
      }
    }
    expect(() => new InvalidationDecoder().push('x'.repeat(65_537))).toThrow('超出限制')
    const scoped = new InvalidationDecoder()
    expect(scoped.push('event: invalidate\ndata: {"messages":[{"threadId":"t","indexChanged":false,"throughGlobalSequence":42}]}\n\n')).toBe(true)
    expect(scoped.takeChanges()).toEqual([{ messages: [{ threadId: 't', indexChanged: false, throughGlobalSequence: 42 }] }])
    expect(scoped.takeChanges()).toEqual([])
    scoped.push('event: invalidate\ndata: {"resync":true,"liveThinking":"private body","subagentActivity":"private payload"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], resync: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], notificationsChanged: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], teamsChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], referencesChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
  })

  it('a6_f43_2 decodes chunked LF and CRLF invalidations without treating comments or other events as data', () => {
    for (const separator of ['\n', '\r\n']) {
      const source = `:${separator}${separator}event: resync${separator}data: {}${separator}${separator}event: private${separator}data: secret${separator}${separator}`
      // Every split owns a framing boundary, including the middle of CRLF.
      for (let split = 0; split <= source.length; split++) {
        const decoder = new InvalidationDecoder()
        const first = decoder.push(source.slice(0, split))
        const second = decoder.push(source.slice(split))
        expect(first || second).toBe(true)
        expect(decoder.push(`:${separator}${separator}`)).toBe(false)
      }
    }
    expect(() => new InvalidationDecoder().push('x'.repeat(65_537))).toThrow('超出限制')
    const scoped = new InvalidationDecoder()
    expect(scoped.push('event: invalidate\ndata: {"messages":[{"threadId":"t","indexChanged":false,"throughGlobalSequence":42}]}\n\n')).toBe(true)
    expect(scoped.takeChanges()).toEqual([{ messages: [{ threadId: 't', indexChanged: false, throughGlobalSequence: 42 }] }])
    expect(scoped.takeChanges()).toEqual([])
    scoped.push('event: invalidate\ndata: {"resync":true,"liveThinking":"private body","subagentActivity":"private payload"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], resync: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], notificationsChanged: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], teamsChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], referencesChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
  })

  it('a6_f43_0 decodes chunked LF and CRLF invalidations without treating comments or other events as data', () => {
    for (const separator of ['\n', '\r\n']) {
      const source = `:abc${separator}${separator}event: resync${separator}data: {}${separator}${separator}event: private${separator}data: secret${separator}${separator}`
      // Every split owns a framing boundary, including the middle of CRLF.
      for (let split = 0; split <= source.length; split++) {
        const decoder = new InvalidationDecoder()
        const first = decoder.push(source.slice(0, split))
        const second = decoder.push(source.slice(split))
        expect(first || second).toBe(true)
        expect(decoder.push(`:abc${separator}${separator}`)).toBe(false)
      }
    }
    expect(() => new InvalidationDecoder().push('x'.repeat(65_537))).toThrow('超出限制')
    const scoped = new InvalidationDecoder()
    expect(scoped.push('event: invalidate\ndata: {"messages":[{"threadId":"t","indexChanged":false,"throughGlobalSequence":42}]}\n\n')).toBe(true)
    expect(scoped.takeChanges()).toEqual([{ messages: [{ threadId: 't', indexChanged: false, throughGlobalSequence: 42 }] }])
    expect(scoped.takeChanges()).toEqual([])
    scoped.push('event: invalidate\ndata: {"resync":true,"liveThinking":"private body","subagentActivity":"private payload"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], resync: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], notificationsChanged: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], teamsChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], referencesChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
  })

  it('a6_f43_1 decodes chunked LF and CRLF invalidations without treating comments or other events as data', () => {
    for (const separator of ['\n', '\r\n']) {
      const source = `:health-ok${separator}${separator}event: resync${separator}data: {}${separator}${separator}event: private${separator}data: secret${separator}${separator}`
      // Every split owns a framing boundary, including the middle of CRLF.
      for (let split = 0; split <= source.length; split++) {
        const decoder = new InvalidationDecoder()
        const first = decoder.push(source.slice(0, split))
        const second = decoder.push(source.slice(split))
        expect(first || second).toBe(true)
        expect(decoder.push(`:health-ok${separator}${separator}`)).toBe(false)
      }
    }
    expect(() => new InvalidationDecoder().push('x'.repeat(65_537))).toThrow('超出限制')
    const scoped = new InvalidationDecoder()
    expect(scoped.push('event: invalidate\ndata: {"messages":[{"threadId":"t","indexChanged":false,"throughGlobalSequence":42}]}\n\n')).toBe(true)
    expect(scoped.takeChanges()).toEqual([{ messages: [{ threadId: 't', indexChanged: false, throughGlobalSequence: 42 }] }])
    expect(scoped.takeChanges()).toEqual([])
    scoped.push('event: invalidate\ndata: {"resync":true,"liveThinking":"private body","subagentActivity":"private payload"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], resync: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], notificationsChanged: true }])
    scoped.push('event: invalidate\ndata: {"notificationsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], teamsChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":true,"private":"ignored"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [], referencesChanged: true }])
    scoped.push('event: invalidate\ndata: {"referencesChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
    scoped.push('event: invalidate\ndata: {"teamsChanged":"true"}\n\n')
    expect(scoped.takeChanges()).toEqual([{ messages: [] }])
  })

  it('tracks SSE ids across LF and CRLF frames and never rewinds on resync or malformed ids', () => {
    const epoch = 'a'.repeat(64)
    for (const separator of ['\n', '\r\n']) {
      const numbered = `id: ${epoch}:7${separator}event: invalidate${separator}data: {"tasksChanged":true}${separator}${separator}`
      for (let split = 0; split <= numbered.length; split++) {
        const decoder = new InvalidationDecoder()
        expect(decoder.cursor()).toBe(null)
        decoder.push(numbered.slice(0, split))
        decoder.push(numbered.slice(split))
        expect(decoder.cursor()).toBe(`${epoch}:7`)
        expect(decoder.takeChanges()).toEqual([{ messages: [], tasksChanged: true }])
      }
      const decoder = new InvalidationDecoder()
      decoder.push(`event: resync${separator}data: {"epoch":"a","revision":0}${separator}${separator}`)
      expect(decoder.cursor()).toBe(null)
      expect(decoder.takeChanges()).toEqual([{ resync: true }])
      decoder.push(numbered)
      decoder.push(`id: ${epoch}:3${separator}event: invalidate${separator}data: {}${separator}${separator}`)
      decoder.push(`id: ${separator}event: invalidate${separator}data: {}${separator}${separator}`)
      expect(decoder.cursor()).toBe(`${epoch}:7`)
    }
  })

  it('replaces the cursor across epochs instead of comparing their sequences', () => {
    const decoder = new InvalidationDecoder()
    decoder.push('id: old-epoch:900\nevent: invalidate\ndata: {}\n\n')
    expect(decoder.cursor()).toBe('old-epoch:900')
    // A restart hands out a fresh epoch whose first sequence is far lower. The
    // retired epoch's numbers say nothing about it, so the cursor is replaced.
    decoder.push('id: new-epoch:1\nevent: invalidate\ndata: {}\n\n')
    expect(decoder.cursor()).toBe('new-epoch:1')
    // Inside one epoch a replayed older frame never rewinds the cursor.
    decoder.push('id: new-epoch:2\nevent: invalidate\ndata: {}\n\n')
    decoder.push('id: new-epoch:2\nevent: invalidate\ndata: {}\n\n')
    decoder.push('id: new-epoch:1\nevent: invalidate\ndata: {}\n\n')
    expect(decoder.cursor()).toBe('new-epoch:2')
    // Legacy bare ids are their own numbering space: entering or leaving them
    // replaces the cursor whole, it is never ordered against an epoch cursor.
    decoder.push('id: 1\nevent: invalidate\ndata: {}\n\n')
    expect(decoder.cursor()).toBe('1')
    decoder.push('id: old-epoch:2\nevent: invalidate\ndata: {}\n\n')
    expect(decoder.cursor()).toBe('old-epoch:2')
    // A legacy bare zero is the SSE default and never a resume point.
    decoder.push('id: 0\nevent: invalidate\ndata: {}\n\n')
    expect(decoder.cursor()).toBe('old-epoch:2')
  })

  it('ignores malformed ids and moves no cursor on a resync frame', () => {
    const decoder = new InvalidationDecoder()
    expect(decoder.cursor()).toBe(null)
    for (const id of ['', ' ', 'abc', 'epoch:', ':7', 'epoch:1:2', 'epoch:-1', 'epoch:1.5', 'epoch:99999999999999999999', 'bad epoch:7'])
      decoder.push(`id: ${id}\nevent: invalidate\ndata: {}\n\n`)
    expect(decoder.cursor()).toBe(null)
    decoder.push('id: a:1\nevent: invalidate\ndata: {}\n\n')
    for (const id of ['', 'nope', 'a:', 'b c:2', 'a:1:2', 'a:99999999999999999999'])
      decoder.push(`id: ${id}\nevent: invalidate\ndata: {}\n\n`)
    expect(decoder.cursor()).toBe('a:1')
    decoder.takeChanges()
    // A snapshot frame delivers the new epoch in its payload, never its cursor.
    decoder.push('id: b:4096\nevent: resync\ndata: {"epoch":"b","revision":0}\n\n')
    expect(decoder.cursor()).toBe('a:1')
    expect(decoder.takeChanges()).toEqual([{ resync: true }])
  })

  it('resumes the event stream with the verbatim cursor and omits the header without one', async () => {
    const epoch = 'c'.repeat(64)
    const headers: Array<string | null> = []
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const changes: Array<{ tasksChanged?: boolean }> = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/events')) {
        headers.push(new Headers(init?.headers).get('Last-Event-ID'))
        return new Response(new ReadableStream({ start(controller) { streams.push(controller) } }))
      }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const unsubscribe = client.subscribe(change => changes.push({ ...(change.tasksChanged === true ? { tasksChanged: true } : {}) }), () => undefined)
    await vi.waitFor(() => expect(streams).toHaveLength(1))
    expect(headers).toEqual([null])
    // A server that never sends ids keeps no cursor: the reconnect is
    // byte-for-byte the legacy request and still receives its own resync.
    streams[0].close()
    await vi.waitFor(() => { client.wakeLive(); expect(streams).toHaveLength(2) })
    expect(headers).toEqual([null, null])
    // A legacy bare id is echoed as the same bare number, never re-encoded.
    streams[1].enqueue(new TextEncoder().encode('id: 41\nevent: invalidate\ndata: {"tasksChanged":true}\n\n'))
    await vi.waitFor(() => expect(changes).toEqual([{ tasksChanged: true }]))
    streams[1].close()
    await vi.waitFor(() => { client.wakeLive(); expect(streams).toHaveLength(3) })
    expect(headers).toEqual([null, null, '41'])
    // An epoch cursor travels unchanged, so the host can compare epochs first.
    streams[2].enqueue(new TextEncoder().encode(`id: ${epoch}:7\nevent: invalidate\ndata: {}\n\n`))
    await vi.waitFor(() => expect(changes).toHaveLength(2))
    streams[2].close()
    await vi.waitFor(() => { client.wakeLive(); expect(streams).toHaveLength(4) })
    expect(headers).toEqual([null, null, '41', `${epoch}:7`])
    // A resync frame moves no cursor, so it never shortens the next request.
    streams[3].enqueue(new TextEncoder().encode('id: other:1\nevent: resync\ndata: {"epoch":"other","revision":0}\n\n'))
    await vi.waitFor(() => expect(changes).toHaveLength(3))
    streams[3].close()
    await vi.waitFor(() => { client.wakeLive(); expect(streams).toHaveLength(5) })
    expect(headers.at(-1)).toBe(`${epoch}:7`)
    // Logging out forgets the cursor; the next session never resumes an old one.
    unsubscribe(); streams[4].close(); client.clear()
    await client.login('b'.repeat(64))
    const second = client.subscribe(() => undefined, () => undefined)
    await vi.waitFor(() => expect(streams).toHaveLength(6))
    expect(headers.at(-1)).toBe(null)
    second(); streams[5].close(); client.clear()
  }, 20_000)

  it('reports the login device the Host assigned, so the list can mark this device', async () => {
    const deviceId = 'c'.repeat(64)
    const fetcher = vi.fn<typeof fetch>(async url => {
      const text = String(url)
      if (text.endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'b'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', deviceId })
      if (text.endsWith('/devices')) return Response.json({ devices: [{ deviceId, label: 'Web 设备', pairedAt: 1, lastUsedAt: 2, revokedAt: null }] })
      throw new Error(`unexpected request: ${text}`)
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    // 未登录不冒充“本机”。
    expect(client.devices.currentDeviceId()).toBeNull()
    await client.login('b'.repeat(64))
    expect(client.devices.currentDeviceId()).toBe(deviceId)
    // 设备端口在列表读前读后都可用，而且不以读取列表为前提。
    expect(client.devices.currentDeviceId()).toBe(deviceId)
    await expect(client.listDevices()).resolves.toMatchObject({ devices: [{ deviceId }] })
    expect(client.devices.currentDeviceId()).toBe(deviceId)
    client.clear()
    expect(client.devices.currentDeviceId()).toBeNull()
  })

  it('never presents a stored device id as this session when the Host did not return one', async () => {
    const origin = 'http://localhost:4317'
    const storedDeviceId = '1'.repeat(64)
    const loginBodies: Array<{ deviceId?: unknown }> = []
    const deviceStorage = {
      read: async () => ({ version: 1 as const, origin, deviceId: storedDeviceId, label: '旧设备' }),
      write: async () => undefined,
      clear: async () => undefined
    }
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const text = String(url)
      if (text.endsWith('/login')) {
        loginBodies.push(JSON.parse(String(init?.body)))
        return Response.json({ protocolVersion: 6, token: 'b'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      }
      if (text.endsWith('/devices')) return Response.json({ devices: [{ deviceId: storedDeviceId, label: '旧设备', pairedAt: 1, lastUsedAt: 2, revokedAt: null, current: true }] })
      throw new Error(`unexpected request: ${text}`)
    })
    const client = new ConsoleClient(origin, fetcher, undefined, undefined, Date.now, deviceStorage)
    await client.login('b'.repeat(64))
    // 持久存储里的旧 id 仍会作为配对声明随登录发出，但这不是 Host 对本会话的确认。
    expect(loginBodies).toHaveLength(1)
    expect(loginBodies[0]).toMatchObject({ deviceId: storedDeviceId })
    expect(client.authenticated).toBe(true)
    // 本次 Host 未回 deviceId：即使列表里有一行同 id 且带 current:true，也不能冒充“本机”。
    expect(client.devices.currentDeviceId()).toBeNull()
    await expect(client.listDevices()).resolves.toMatchObject({ devices: [{ deviceId: storedDeviceId }] })
    expect(client.devices.currentDeviceId()).toBeNull()
    client.clear()
  })

  it('still reads and revokes login devices while the invalidation stream reconnects', async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const deviceId = 'a'.repeat(64)
    const seen: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const text = String(url)
      if (text.endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'b'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (text.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { streams.push(controller) } }))
      seen.push(`${init?.method ?? 'GET'} ${new URL(text).pathname}`)
      if (text.endsWith('/devices')) return Response.json({ devices: [{ deviceId, label: '手机', platform: 'ios', userAgent: 'iphone', pairedAt: 1, lastSeenAt: 2, revokedAt: null, current: true }] })
      return Response.json({ deviceId, revokedAt: 3 })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const states: string[] = []
    const unsubscribe = client.subscribe(() => undefined, state => states.push(state))
    await vi.waitFor(() => expect(streams).toHaveLength(1))
    streams[0].close()
    await vi.waitFor(() => expect(states).toContain('reconnecting'))
    expect(client.connectionState).toBe('live')
    await expect(client.listDevices()).resolves.toMatchObject({ devices: [{ deviceId }] })
    await expect(client.revokeDevice(deviceId)).resolves.toEqual({ deviceId, revokedAt: 3 })
    expect(seen).toEqual([`GET /api/v1/devices`, `POST /api/v1/devices/${deviceId}/revoke`])
    unsubscribe(); client.clear()
  })

  it('retains an unknown command across reauthentication and only looks up its original receipt', async () => {
    let recorded = false
    const params = { commandId: newCommandId(), threadId: 'test', draftRevision: 4, execution: null }
    const result = { commandResult: { status: 'applied', payload: { threadMessageId: 'once' } } }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      const body = JSON.parse(String(options?.body))
      if (body.operation === 'thread.messages.send') throw new TypeError('connection lost after admission')
      expect(body).toEqual({ operation: 'commands.reconcile', params: { operation: 'thread.messages.send', params } })
      return Response.json({ result: recorded ? { state: 'recorded', result } : { state: 'unknown' } })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    let settled = false
    const pending = client.request('thread.messages.send', params).then(value => { settled = true; return value })
    await vi.waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3))
    expect(settled).toBe(false)
    expect(client.pendingCommandCount).toBe(1)
    const scope = client.editingScope
    client.clear()
    recorded = true
    await client.login('b'.repeat(64))
    await client.reconcilePending()
    await expect(pending).resolves.toEqual(result)
    expect(client.editingScope).toBe(scope)
    expect(client.pendingCommandCount).toBe(0)
    expect(fetcher.mock.calls.filter(([, init]) => init?.body && JSON.parse(String(init.body)).operation === 'thread.messages.send')).toHaveLength(1)
  })

  it('hands native downloads only to the current trusted Host and fences late grants', async () => {
    let reply: (value: Response) => void = () => undefined
    let native = true
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => String(url).endsWith('/login')
      ? Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', fileTransfers: { nativeDownload: native, uploadMaxBytes: 30 * 1024 * 1024 } })
      : new Promise(resolve => { reply = resolve }))
    const link = { href: '', download: '', rel: '', referrerPolicy: '', click: vi.fn(), remove: vi.fn() }
    vi.stubGlobal('document', { createElement: () => link, body: { append: vi.fn() } })
    try {
      const client = new ConsoleClient('http://localhost:4317', fetcher)
      await client.login('b'.repeat(64))
      const source = { kind: 'attachment', threadId: 'one', locator: { owner: 'composer', threadId: 'one', attachmentRefId: 'file' } }
      const request = { kind: 'source' as const, source }
      const success = client.download(request)
      reply(Response.json({ url: '/api/v1/downloads/' + 'f'.repeat(64), name: '结果.bin' }))
      await success
      expect(link.click).toHaveBeenCalledOnce()
      expect(link.href).toBe('http://localhost:4317/api/v1/downloads/' + 'f'.repeat(64))
      expect(link.download).toBe('结果.bin')
      expect(new Headers(fetcher.mock.calls.at(-1)![1]?.headers).get('Authorization')).toBe('Bearer ' + 'a'.repeat(64))
      for (const url of ['https://outside.invalid/file', '//outside.invalid/file', '/api/v1/downloads/' + 'f'.repeat(64) + '?token=secret', '/api/v1/request']) {
        const bad = client.download(request); reply(Response.json({ url, name: 'unsafe' }))
        await expect(bad).rejects.toThrow('下载地址无效')
      }
      const late = client.download(request)
      client.clear()
      reply(Response.json({ url: '/api/v1/downloads/' + 'f'.repeat(64), name: 'late' }))
      await expect(late).rejects.toMatchObject({ name: 'AbortError' })
      expect(link.click).toHaveBeenCalledOnce()
      native = false; await client.login('b'.repeat(64))
      await expect(client.download(request)).rejects.toThrow('当前服务还不支持单独下载，请升级后再试。')
    } finally { vi.unstubAllGlobals() }
  })

  it('uses the advertised per-file upload limit and does not clear existing editing data', async () => {
    let modern = true
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', ...(modern ? { fileTransfers: { uploadMaxBytes: 30 * 1024 * 1024 } } : {}) })
      const intent = JSON.parse(String((options?.body as FormData).get('intent')))
      return Response.json({ draft: { id: intent.commandId, kind: 'file', observedByteSize: intent.byteSize } })
    })
    const client = new ConsoleClient('http://localhost:4317', fetcher)
    await client.login('b'.repeat(64))
    const tooLarge = { size: 30 * 1024 * 1024 + 1 } as File
    await expect(client.uploadFile('one', 1, tooLarge)).rejects.toThrow('30 MiB')
    expect(fetcher).toHaveBeenCalledOnce()
    await expect(client.uploadFile('one', 1, new File([new Uint8Array(30 * 1024 * 1024)], 'exact.bin'))).resolves.toMatchObject({ byteSize: 30 * 1024 * 1024 })
    expect(client.uploadProgress).toEqual([])
    modern = false; await client.login('b'.repeat(64))
    await expect(client.uploadFile('one', 1, { size: 21 * 1024 * 1024 } as File)).rejects.toThrow('20 MiB')
  })

  it('cancels an uncertain upload without deleting, redispatching, or attaching its late receipt', async () => {
    let bound = false
    const values = new Map<string, string>()
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url).endsWith('/login') || String(url).endsWith('/session')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/uploads')) throw new TypeError('lost response')
      return Response.json(bound ? { draft: { id: 'received' } } : { state: 'unknown' })
    })
    const client = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await client.login('b'.repeat(64))
    const uploaded = client.uploadFile('one', 1, new File(['bytes'], 'file.bin'))
    const cancelled = expect(uploaded).rejects.toThrow('已取消上传')
    await vi.waitFor(() => expect(client.uploadProgress[0]?.phase).toBe('unknown'))
    const id = client.uploadProgress[0].id
    client.cancelUpload(id); await cancelled
    await client.retryUpload(id)
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/uploads'))).toHaveLength(1)
    bound = true; await client.reconcilePending()
    expect(client.pendingCommandCount).toBe(0)
    expect(client.uploadProgress).toMatchObject([{ id, phase: 'received', cancelled: true }])
    const refreshed = new ConsoleClient('http://localhost:4317', fetcher, storage)
    expect(await refreshed.restore()).toBe(true)
    expect(refreshed.uploadProgress).toMatchObject([{ id, phase: 'received' }])
    await expect(refreshed.uploadFile('one', 2, new File(['bytes'], 'file.bin'))).resolves.toMatchObject({ id: 'received' })
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/uploads'))).toHaveLength(1)
    expect(refreshed.uploadProgress).toEqual([])
  })

  it.each(['request', 'body', 'error body'])('keeps a healthy page usable when cancelling the upload %s with an unknown receipt', async phase => {
    const fetcher = vi.fn<typeof fetch>(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/uploads')) {
        if (phase === 'request') return new Promise((_resolve, reject) => {
          options!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
        return new Response(new ReadableStream({ start(controller) {
          options!.signal!.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
        } }), { status: phase === 'error body' ? 503 : 200 })
      }
      if (String(url).endsWith('/uploads/reconcile')) return Response.json({ state: 'unknown' })
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient('http://localhost:4317', fetcher)
    await client.login('b'.repeat(64))
    const uploaded = client.uploadFile('one', 1, new File(['bytes'], 'file.bin'))
    const cancelled = expect(uploaded).rejects.toThrow('已取消上传')
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/uploads'))).toBe(true))
    client.cancelUpload(client.uploadProgress[0].id)
    await cancelled
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/uploads/reconcile'))).toBe(true))
    expect(client.connectionState).toBe('live')
    expect(client.pendingCommandCount).toBe(1)
    expect(client.uploadProgress[0]).toMatchObject({ cancelled: true, phase: 'unknown' })
    await expect(client.request('app.info')).resolves.toEqual({})
    client.clear()
  })

  it.each(['cancel', 'timeout', 'network', 'replaced'])('classifies %s during receipt body reading without losing the original upload', async cause => {
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    let holdReceipt = false
    let receiptBody: ReadableStreamDefaultController | undefined
    const intents: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/uploads')) return new Promise((_resolve, reject) => {
        options!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
      if (String(url).endsWith('/uploads/reconcile')) {
        intents.push(String(options!.body))
        if (!holdReceipt) return Response.json({ state: 'unknown' })
        return new Response(new ReadableStream({ start(controller) {
          receiptBody = controller
          options!.signal!.addEventListener('abort', () => controller.error(options!.signal!.reason), { once: true })
        } }))
      }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient('http://localhost:4317', fetcher)
    try {
      await client.login('b'.repeat(64))
      const file = new File(['bytes'], 'original.bin')
      const uploaded = client.uploadFile('one', 1, file)
      const cancelled = expect(uploaded).rejects.toThrow('已取消上传')
      await vi.waitFor(() => expect(client.uploadProgress[0]?.phase).toBe('transferring'))
      const originalId = client.uploadProgress[0].id
      client.cancelUpload(originalId)
      await cancelled
      await client.reconcilePending()
      holdReceipt = true
      const reselected = client.uploadFile('one', 1, file)
      const interrupted = expect(reselected).rejects.toBeInstanceOf(Error)
      await vi.waitFor(() => expect(receiptBody).toBeDefined())
      if (cause === 'cancel') client.cancelUpload(client.uploadProgress.find(entry => entry.id !== originalId)!.id)
      else if (cause === 'timeout') deadline.abort(new DOMException('Deadline elapsed', 'TimeoutError'))
      else if (cause === 'replaced') await client.login('b'.repeat(64))
      else receiptBody!.error(new DOMException('Connection lost', 'AbortError'))
      await interrupted
      expect(client.connectionState).toBe(cause === 'timeout' || cause === 'network' ? 'offline' : 'live')
      expect(client.authenticated).toBe(true)
      expect(intents.every(intent => JSON.parse(intent).commandId === originalId)).toBe(true)
      expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/uploads'))).toHaveLength(1)
      expect(client.uploadProgress.filter(entry => entry.id !== originalId)).toEqual([])
      if (cause === 'cancel') {
        expect(client.pendingCommandCount).toBe(1)
        await expect(client.request('app.info')).resolves.toEqual({})
      }
    } finally { client.clear(); timeout.mockRestore() }
  })

  it('cancels an explicitly retried upload with the original operation identity', async () => {
    const intents: string[] = []
    let retrySignal: AbortSignal | null | undefined
    const fetcher = vi.fn<typeof fetch>(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/uploads/reconcile')) return Response.json({ state: 'unknown' })
      intents.push(String((options!.body as FormData).get('intent')))
      if (intents.length === 1) throw new TypeError('connection lost')
      retrySignal = options!.signal
      return new Promise<Response>((_, reject) => retrySignal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
    })
    const client = new ConsoleClient('http://localhost:4317', fetcher)
    await client.login('b'.repeat(64))
    const uploaded = client.uploadFile('one', 1, new File(['bytes'], 'file.bin'))
    const cancelled = expect(uploaded).rejects.toThrow('已取消上传')
    await vi.waitFor(() => expect(client.uploadProgress[0]?.phase).toBe('unknown'))
    const id = client.uploadProgress[0].id
    const retry = client.retryUpload(id)
    await vi.waitFor(() => expect(retrySignal).toBeDefined())
    client.cancelUpload(id)
    await cancelled; await retry
    expect(retrySignal!.aborted).toBe(true)
    expect(intents).toHaveLength(2)
    expect(intents[1]).toBe(intents[0])
    expect(client.uploadProgress[0]).toMatchObject({ id, cancelled: true, phase: 'unknown' })
  })

  it('resumes an unknown source binding without uploading another file', async () => {
    let bound = false
    let intent: unknown
    const draft = { id: 'bound', sourcePath: '/tmp/upload/source', displayName: 'input.txt', kind: 'file', mediaType: null, observedByteSize: 5 }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      if (String(url).endsWith('/uploads')) {
        intent = JSON.parse(String((options?.body as FormData).get('intent')))
        expect(intent).toMatchObject({ threadId: 'test', expectedRevision: 1, displayName: 'input.txt', byteSize: 5 })
        throw new TypeError('response lost after binding')
      }
      expect(String(url)).toMatch(/\/uploads\/reconcile$/)
      expect(JSON.parse(String(options?.body))).toEqual(intent)
      return Response.json(bound ? { draft } : { state: 'unknown' })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const pending = client.uploadFile('test', 1, new File(['input'], 'input.txt'))
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/uploads/reconcile'))).toBe(true))
    client.clear(); bound = true
    await client.login('b'.repeat(64))
    await client.reconcilePending()
    await expect(pending).resolves.toEqual({
      id: 'bound', sourcePath: '/tmp/upload/source', displayName: 'input.txt', kind: 'file',
      mediaType: null, byteSize: 5, fileCount: 1, previewKind: 'none', availability: 'available'
    })
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/uploads'))).toHaveLength(1)
  })

  it('settles a recorded quote rejection after a lost reply without dispatching it twice', async () => {
    let recorded = false
    let sends = 0
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      const body = JSON.parse(String(options?.body))
      if (body.operation === 'messageQuotes.mutateDraft') { sends++; throw new TypeError('reply lost after rejection was recorded') }
      expect(body.operation).toBe('commands.reconcile')
      return Response.json({ result: recorded ? { state: 'recorded', error: { code: 'draft_changed', message: 'draft_changed' } } : { state: 'unknown' } })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const pending = client.request('messageQuotes.mutateDraft', { commandId: newCommandId(), command: {} }).then(() => 'unexpected success', error => error)
    await vi.waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3))
    expect(client.pendingCommandCount).toBe(1)
    recorded = true
    await client.reconcilePending()
    expect(await pending).toMatchObject({ code: 'draft_changed' })
    expect(client.pendingCommandCount).toBe(0)
    expect(sends).toBe(1)
  })

  it('uses secure random bytes when an HTTP LAN browser has no randomUUID', () => {
    const getRandomValues = vi.fn<Crypto['getRandomValues']>().mockImplementation(value => { new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(255); return value })
    expect(newCommandId({ getRandomValues: getRandomValues as Crypto['getRandomValues'] })).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff')
    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(() => newCommandId({} as Crypto)).toThrow('安全随机数')
  })

  it('only an explicit retry can resend an unknown command and reuses its original payload', async () => {
    const params = { commandId: newCommandId(), threadId: 'test', draftRevision: 4, execution: null }
    const original = structuredClone(params)
    let sends = 0
    let allowRetry = false
    const result = { commandResult: { status: 'applied' }, replayed: true }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
      const body = JSON.parse(String(options?.body))
      if (body.operation === 'commands.reconcile') return Response.json({ result: { state: 'unknown' } })
      if (body.operation === 'app.info') return Response.json({ result: {} })
      expect(body).toEqual({ operation: 'thread.messages.send', params: original })
      sends++
      if (!allowRetry) throw new TypeError('connection lost before dispatch or reply')
      return Response.json({ result })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const pending = client.request('thread.messages.send', params)
    await vi.waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3))
    params.draftRevision = 99
    params.threadId = 'later-ui-state'
    await client.login('b'.repeat(64))
    await client.reconcilePending()
    expect(sends).toBe(1)
    allowRetry = true
    await client.retryPending()
    await expect(pending).resolves.toEqual(result)
    expect(sends).toBe(2)
    expect(client.pendingCommandCount).toBe(0)
  })
})

describe('member directory and host capabilities', () => {
  const origin = 'http://127.0.0.1:4317'
  const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }

  it('reads the authenticated capability answer without ever failing open', async () => {
    let reply: unknown = { canAccessLocalComputer: true }
    const fetcher = vi.fn<typeof fetch>(async url => {
      const text = String(url)
      if (text.endsWith('/login')) return Response.json(session)
      if (text.endsWith('/capabilities')) return Response.json(reply)
      throw new Error(`unexpected request: ${text}`)
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('b'.repeat(64))
    await expect(client.capabilities()).resolves.toEqual({ canAccessLocalComputer: true })
    // 共享电脑页读的就是这一个端口（Web workbench），不是另一份形状。
    await expect(client.workbench.capabilities()).resolves.toEqual({ canAccessLocalComputer: true })
    // 只有明确的 true 才算“可以用本机”：false、缺字段、字符串、非对象全部按未知关闭。
    for (const [value, expected] of [
      [{ canAccessLocalComputer: false }, { canAccessLocalComputer: false }],
      [{}, { canAccessLocalComputer: false }],
      [{ canAccessLocalComputer: 'true' }, { canAccessLocalComputer: false }],
      [[], { canAccessLocalComputer: false }]
    ] as const) {
      reply = value
      await expect(client.capabilities()).resolves.toEqual(expected)
    }
    client.clear()
    expect(readHostSessionCapabilities(null)).toEqual({ canAccessLocalComputer: false })
    expect(readHostSessionCapabilities({ canAccessLocalComputer: true })).toEqual({ canAccessLocalComputer: true })
  })

  it('asks the bounded member directory and keeps only the four public fields', async () => {
    const calls: Array<{ url: string; method: string | undefined; authorization: string | null }> = []
    const body = {
      items: [
        { tenantId: 'usr_0001', userId: 'usr_0001', displayName: '小明', username: 'x***@example.com', email: 'xm@example.com', phone: '13800000000', token: 'secret' },
        { tenantId: '   ', userId: 'broken', displayName: '空租户' },
        { userId: 'no-tenant', displayName: '没有租户' },
        { tenantId: 'owner', userId: 'owner', displayName: '', username: null }
      ],
      nextOffset: 8,
      total: 999
    }
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const text = String(url)
      if (text.endsWith('/login')) return Response.json(session)
      calls.push({ url: text, method: init?.method, authorization: new Headers(init?.headers).get('Authorization') })
      return Response.json(body)
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('b'.repeat(64))
    const page = await client.memberDirectory({ q: '  小明  ', limit: 500, offset: 4 })
    // 没有 tenantId 的行不进结果；邮箱/手机号/令牌一概不落地，名字退回租户值。
    expect(page).toEqual({
      items: [
        { tenantId: 'usr_0001', userId: 'usr_0001', displayName: '小明', username: 'x***@example.com' },
        { tenantId: 'owner', userId: 'owner', displayName: 'owner', username: null }
      ],
      nextOffset: 8
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].authorization).toBe(`Bearer ${session.token}`)
    const url = new URL(calls[0].url)
    expect(url.origin + url.pathname).toBe(`${origin}/api/v1/members/directory`)
    expect([...url.searchParams.entries()]).toEqual([['q', '小明'], ['limit', '50'], ['offset', '4']])
    // 目录端口也挂在 Web workbench 上，共享页面读到的是同一形状。
    await expect(client.workbench.memberDirectory({ q: 'a' })).resolves.toMatchObject({
      items: [{ tenantId: 'usr_0001' }, { tenantId: 'owner' }],
      nextOffset: 8
    })
    // 编码后的查询值有 256 字节上限（汉字一字编码后 9 字节），所以长中文搜索词要先剪短，
    // 不能被 Host 当成一次拒绝。
    await client.memberDirectory({ q: '张'.repeat(64) })
    const bounded = new URL(calls.at(-1)!.url).searchParams.get('q') ?? ''
    expect(bounded.length).toBeGreaterThan(0)
    expect(encodeURIComponent(bounded).length).toBeLessThanOrEqual(256)
    client.clear()
    // 读不到 items 就是读不到，不猜空表；0 是第一页，永远不是续页。
    expect(readMemberDirectoryPage({ nextOffset: null })).toBeNull()
    expect(readMemberDirectoryPage({ items: 'nope' })).toBeNull()
    expect(readMemberDirectoryPage({ items: [], nextOffset: 0 })).toEqual({ items: [], nextOffset: null })
    expect(readMemberDirectoryPage(null)).toBeNull()
  })
})

describe('tab session recovery', () => {
  const memory = () => {
    const values = new Map<string, string>()
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  }
  const identity = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'local_user', channels: 'desktop' }
  it('reselects lost bytes after refresh using the original unresolved upload intent', async () => {
    const storage = memory()
    const intents: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, options) => {
      if (String(url).endsWith('/login') || String(url).endsWith('/session')) return Response.json(identity)
      if (String(url).endsWith('/request')) return Response.json({ result: {} })
      if (String(url).endsWith('/uploads/reconcile')) return Response.json({ state: 'unknown' })
      intents.push(String((options!.body as FormData).get('intent')))
      if (intents.length === 1) throw new TypeError('lost response')
      return Response.json({ draft: { id: JSON.parse(intents[0]).commandId, kind: 'file', observedByteSize: 5 } })
    })
    const first = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await first.login('d'.repeat(64))
    const pending = first.uploadFile('camp', 1, new File(['input'], 'input.txt'))
    const cancelled = expect(pending).rejects.toThrow('已取消上传')
    await vi.waitFor(() => expect(first.uploadProgress[0]?.phase).toBe('unknown'))
    first.cancelUpload(first.uploadProgress[0].id); await cancelled
    const refreshed = new ConsoleClient('http://localhost:4317', fetcher, storage)
    expect(await refreshed.restore()).toBe(true)
    expect(await refreshed.retryPending()).toBe(true)
    await expect(refreshed.uploadFile('camp', 9, new File(['input'], 'input.txt'))).resolves.toMatchObject({ id: JSON.parse(intents[0]).commandId })
    expect(intents).toHaveLength(2)
    expect(intents[1]).toBe(intents[0])
    expect(refreshed.pendingCommandCount).toBe(0)
  })
  it('exchanges a scan ticket only in POST and retains this tab editor but never a copied editor', async () => {
    const storage = memory()
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(identity))
    const first = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await first.login('d'.repeat(64))
    storage.setItem('loom.web.edits.v1', 'original unsaved text')
    const next = new ConsoleClient('http://localhost:4317', fetcher, storage)
    const assertTab = vi.fn(async () => undefined)
    fetcher.mockClear()
    await next.restore(false, assertTab, false)
    expect(fetcher).not.toHaveBeenCalled()
    await next.loginTicket('e'.repeat(64))
    expect(next.editingScope).toBe(first.editingScope)
    expect(assertTab).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0][0]).toBe('http://localhost:4317/api/v1/login-ticket')
    const options = fetcher.mock.calls[0][1]!
    expect(options).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' })
    expect(JSON.parse(String(options.body))).toEqual({ protocolVersion: 6, ticket: 'e'.repeat(64), editor: { clientId: identity.clientId, proof: identity.editorProof } })
    expect(storage.getItem('loom.web.session.v1')).not.toContain('e'.repeat(64))
    expect(storage.getItem('loom.web.edits.v1')).toBe('original unsaved text')
    const copy = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await copy.restore(true, async () => undefined, false)
    fetcher.mockResolvedValue(Response.json({ ...identity, token: 'f'.repeat(64), clientId: 'f'.repeat(64) }))
    await copy.loginTicket('e'.repeat(64))
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body)).editor).toBeUndefined()
    expect(copy.editingScope).not.toBe(first.editingScope)
    expect(storage.getItem('loom.web.edits.v1')).toBeNull()
    fetcher.mockResolvedValue(Response.json({ error: { code: 'login_ticket_invalid' } }, { status: 401 }))
    await expect(copy.loginTicket('e'.repeat(64))).rejects.toThrow('过期或已使用')
    expect(copy.authenticated).toBe(false)
  })
  it('clears a revoked device claim and completes the same scan login as a new device', async () => {
    const origin = 'http://localhost:4317'
    const oldDeviceId = '1'.repeat(64)
    const newDeviceId = '2'.repeat(64)
    let stored: { version: 1; origin: string; deviceId: string; label: string } | null = { version: 1, origin, deviceId: oldDeviceId, label: 'iPhone 浏览器' }
    const deviceStorage = {
      read: async () => stored,
      write: async (device: { version: 1; origin: string; deviceId: string; label: string }) => { stored = device },
      clear: async (deviceId?: string) => { if (deviceId === undefined || stored?.deviceId === deviceId) stored = null }
    }
    const loginBodies: Array<{ ticket?: unknown; deviceId?: unknown }> = []
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(String(url)).toBe(`${origin}/api/v1/login-ticket`)
      const body = JSON.parse(String(init?.body))
      loginBodies.push(body)
      if (body.deviceId === oldDeviceId) return Response.json({ error: { code: 'device_revoked' } }, { status: 401 })
      return Response.json({ ...identity, token: 'f'.repeat(64), deviceId: newDeviceId })
    })
    const client = new ConsoleClient(origin, fetcher, undefined, undefined, Date.now, deviceStorage)
    await client.loginTicket('e'.repeat(64))
    expect(loginBodies).toHaveLength(2)
    expect(loginBodies[0]).toMatchObject({ ticket: 'e'.repeat(64), deviceId: oldDeviceId })
    expect(loginBodies[1]).toMatchObject({ ticket: 'e'.repeat(64) })
    expect(loginBodies[1].deviceId).toBeUndefined()
    expect(stored?.deviceId).toBe(newDeviceId)
    expect(client.authenticated).toBe(true)
  })

  it('validates the saved Bearer and proof before restoring the same editor; logout keeps editing but removes authentication', async () => {
    const storage = memory()
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => String(url).endsWith('/logout') ? new Response(null, { status: 204 }) : Response.json(identity))
    const first = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await first.login('d'.repeat(64))
    expect(storage.getItem('loom.web.session.v1')).not.toContain('d'.repeat(64))
    const next = new ConsoleClient('http://localhost:4317', fetcher, storage)
    expect(next.authenticated).toBe(false)
    expect(await next.restore()).toBe(true)
    expect(next.editingScope).toBe(first.editingScope)
    const [, options] = fetcher.mock.calls.at(-1)!
    expect(JSON.parse(String(options?.body))).toEqual({ editor: { clientId: identity.clientId, proof: identity.editorProof }, fork: false })
    expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${identity.token}`)
    await next.logout()
    const loggedOut = new ConsoleClient('http://localhost:4317', fetcher, storage)
    expect(await loggedOut.restore()).toBe(false)
    expect(loggedOut.editingScope).toBe(first.editingScope)
    await loggedOut.login('d'.repeat(64))
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body)).editor.clientId).toBe(identity.clientId)
  })
  it('forks copied recovery materials without retaining the source drafts or revoking its Session, including expired copies', async () => {
    for (const expires of [false, true]) {
      const storage = memory()
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(identity))
      await new ConsoleClient('http://localhost:4317', fetcher, storage).login('d'.repeat(64))
      storage.setItem('loom.web.edits.v1', 'source unsaved text')
      fetcher.mockResolvedValue(expires ? Response.json({}, { status: 401 }) : Response.json({ ...identity, token: 'e'.repeat(64), clientId: 'f'.repeat(64) }))
      const copy = new ConsoleClient('http://localhost:4317', fetcher, storage)
      expect(await copy.restore(true)).toBe(!expires)
      expect(storage.getItem('loom.web.edits.v1')).toBeNull()
      expect(storage.getItem('loom.web.session.v1') ?? '').not.toContain(identity.clientId)
      expect(copy.editingScope).toBe(expires ? null : 'http://localhost:4317/local_user/' + 'f'.repeat(64))
      expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/logout'))).toBe(false)
    }
  })
  it('restores unknown command identities and only reconciles on startup; explicit retry reuses exact payload', async () => {
    const storage = memory()
    let recorded = false
    const dispatches: unknown[] = []
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (!String(url).endsWith('/request')) return Response.json(identity)
      const request = JSON.parse(String(options?.body))
      if (request.operation === 'commands.reconcile') return Response.json({ result: recorded ? { state: 'recorded', result: { ok: true } } : { state: 'unknown' } })
      if (request.operation === 'app.info') return Response.json({ result: {} })
      dispatches.push(request.params)
      throw new TypeError('response lost')
    })
    const first = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await first.login('d'.repeat(64))
    const params = { commandId: newCommandId(), threadId: 'original', draftRevision: 7 }
    void first.request('thread.messages.send', params)
    await vi.waitFor(() => expect(dispatches).toHaveLength(1))
    const next = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await next.restore()
    expect(next.pendingCommandCount).toBe(1)
    expect(dispatches).toHaveLength(1)
    await expect(next.request('thread.messages.send', { ...params, commandId: newCommandId() })).rejects.toThrow('恢复连接')
    await expect(next.request('app.info')).resolves.toEqual({})
    await expect(next.retryPending()).rejects.toThrow('恢复连接')
    expect(dispatches).toEqual([params, params])
    recorded = true
    await vi.waitFor(async () => { await next.reconcilePending(); expect(next.pendingCommandCount).toBe(0) })
    expect(JSON.parse(storage.getItem('loom.web.session.v1')!).pending).toEqual([])
  })
  it('keeps every queued command through a lost reply, a failed retry and a reload', async () => {
    const storage = memory()
    const inFlight: Array<{ request: { operation: string; params: unknown }; fail(error: unknown): void }> = []
    const redispatched: Array<{ operation: string; params: unknown }> = []
    let recover = false
    let lose = true
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (!String(url).endsWith('/request')) return Response.json(identity)
      const request = JSON.parse(String(options?.body)) as { operation: string; params: unknown }
      if (request.operation === 'commands.reconcile') return Response.json({ result: { state: 'unknown' } })
      if (request.operation === 'app.info') {
        if (!recover) throw new TypeError('network down')
        return Response.json({ result: {} })
      }
      if (lose) return new Promise<Response>((_resolve, reject) => { inFlight.push({ request, fail: reject }) })
      redispatched.push(request)
      return Response.json({ result: request })
    })
    const first = new ConsoleClient('http://localhost:4317', fetcher, storage)
    await first.login('d'.repeat(64))
    const sendParams = { commandId: newCommandId(), threadId: 'original', draftRevision: 7 }
    const createParams = { commandId: newCommandId(), command: { title: 'original' } }
    const sendIntent = structuredClone(sendParams)
    const createIntent = structuredClone(createParams)
    void first.request('thread.messages.send', sendParams)
    void first.request('threads.create', createParams)
    await vi.waitFor(() => expect(inFlight).toHaveLength(2))
    sendParams.draftRevision = 99
    createParams.command.title = 'later-ui-state'
    for (const request of inFlight) request.fail(new TypeError('reply lost'))
    await vi.waitFor(() => expect(first.connectionState).toBe('offline'))
    expect(first.pendingCommandCount).toBe(2)
    expect(JSON.parse(storage.getItem('loom.web.session.v1')!).pending).toEqual([
      { operation: 'thread.messages.send', params: sendIntent },
      { operation: 'threads.create', params: createIntent }
    ])

    const next = new ConsoleClient('http://localhost:4317', fetcher, storage)
    // 先让新页面恢复同一份 Bearer/编辑归属，再清理旧页；反过来会擦掉共享标签页认证，
    // restore 只能返回 false，retryPending 就会先抛 SessionRequired，测不到网络失败时的重试。
    expect(await next.restore()).toBe(true)
    expect(next.authenticated).toBe(true)
    first.clear()
    expect(next.pendingCommandCount).toBe(2)
    await expect(next.retryPending()).rejects.toThrow('network down')
    expect(next.pendingCommandCount).toBe(2)
    expect(redispatched).toEqual([])
    expect(JSON.parse(storage.getItem('loom.web.session.v1')!).pending).toEqual([
      { operation: 'thread.messages.send', params: sendIntent },
      { operation: 'threads.create', params: createIntent }
    ])

    recover = true
    lose = false
    await next.retryPending()
    expect(redispatched).toEqual([
      { operation: 'thread.messages.send', params: sendIntent },
      { operation: 'threads.create', params: createIntent }
    ])
    expect(next.pendingCommandCount).toBe(0)
    expect(JSON.parse(storage.getItem('loom.web.session.v1')!).pending).toEqual([])
  })
})

// Extends the browser auth owner with a controlled wall clock and shared durable
// store. No timers, network sockets, real Token or thirty-day waits are involved.
describe('renewable browser authentication', () => {
  const origin = 'http://localhost:4317'
  const day = 86_400_000
  const identity = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'owner' }
  const memory = () => {
    const values = new Map<string, string>()
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  }
  const durable = () => {
    let value: import('./auth-storage').BrowserSession | null = null
    return {
      read: async () => value && structuredClone(value),
      async write(next: import('./auth-storage').BrowserSession, expected?: string, current = () => true) { if (current() && (expected === undefined || value === null || value.token === expected)) value = structuredClone(next) },
      async remove(token: string) { if (value?.token === token) value = null }
    }
  }
  it('renews only inside the seven-day window, keeps the Bearer/editor and coalesces concurrent requests', async () => {
    let now = 1_800_000_000_000
    let expiry = now + 30 * day
    let finish: (() => void) | undefined
    const timing = () => ({ serverTime: now, expiresAt: expiry, renewalWindowSeconds: 604800 })
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) return Response.json({ ...identity, ...timing() })
      if (String(url).endsWith('/session/renew')) {
        await new Promise<void>(resolve => { finish = resolve })
        expiry = now + 30 * day
        return Response.json(timing())
      }
      return Response.json({ result: { name: 'Loom' } })
    })
    const storage = memory(), auth = durable()
    const client = new ConsoleClient(origin, fetcher, storage, auth, () => now)
    await client.login('d'.repeat(64))
    const scope = client.editingScope
    let changes = 0; client.onAuthenticationChanged(() => { changes++ })
    now = expiry - 7 * day - 1
    await client.request('app.info')
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/session/renew'))).toHaveLength(0)
    now++
    const first = client.request('app.info'), second = client.request('app.info')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/session/renew'))).toHaveLength(1)
    finish!()
    await Promise.all([first, second])
    expect(client.editingScope).toBe(scope)
    expect(changes).toBe(0)
    expect(await auth.read()).toMatchObject({ token: identity.token, expiresAt: now + 30 * day })
    expect(storage.getItem('loom.web.session.v1')).not.toContain(identity.token)
    expect(JSON.stringify(await auth.read())).not.toContain('d'.repeat(64))
    expect(JSON.stringify(await auth.read())).not.toContain(identity.editorProof)
    for (const [url, options] of fetcher.mock.calls) {
      if (!String(url).endsWith('/login')) expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${identity.token}`)
    }
  })
  it.each(['network', 'storage'] as const)('keeps a valid Session on %s renewal failure and retries with the same Bearer', async failure => {
    let now = 1_800_000_000_000
    const expiry = now + 30 * day
    let unavailable = true
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) return Response.json({ ...identity, serverTime: now, expiresAt: expiry, renewalWindowSeconds: 604800 })
      if (String(url).endsWith('/session/renew')) {
        if (unavailable) { if (failure === 'network') throw new TypeError('offline'); return Response.json({ error: { code: 'session_storage_unavailable' } }, { status: 503 }) }
        return Response.json({ serverTime: now, expiresAt: now + 30 * day, renewalWindowSeconds: 604800 })
      }
      return Response.json({ result: 'usable' })
    })
    const auth = durable(), client = new ConsoleClient(origin, fetcher, memory(), auth, () => now)
    await client.login('d'.repeat(64)); now = expiry - 7 * day
    await expect(client.request('app.info')).resolves.toBe('usable')
    await client.renewIfNeeded()
    expect(client.authenticated).toBe(true)
    expect((await auth.read())?.token).toBe(identity.token)
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/session/renew'))).toHaveLength(1)
    unavailable = false; now += 60_000
    await client.renewIfNeeded()
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/session/renew'))).toHaveLength(2)
    expect((await auth.read())?.expiresAt).toBe(now + 30 * day)
  })
  it('rejects true expiry, preserves drafts and reauthenticates using the original long Token', async () => {
    let now = 1_800_000_000_000
    const expiry = now + 30 * day
    let logins = 0
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) { logins++; return Response.json({ ...identity, token: logins === 1 ? identity.token : 'e'.repeat(64), serverTime: now, expiresAt: now + 30 * day, renewalWindowSeconds: 604800 }) }
      return Response.json({ error: { code: 'session_required' } }, { status: 401 })
    })
    const storage = memory(), auth = durable(), client = new ConsoleClient(origin, fetcher, storage, auth, () => now)
    await client.login('d'.repeat(64)); const scope = client.editingScope
    storage.setItem('loom.web.edits.v1', 'unsent draft')
    now = expiry
    await expect(client.renewIfNeeded()).rejects.toBeInstanceOf(SessionRequired)
    expect(client.authenticated).toBe(false); expect(await auth.read()).toBeNull()
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/session/renew'))).toBe(false)
    expect(storage.getItem('loom.web.edits.v1')).toBe('unsent draft')
    await client.login('d'.repeat(64)); expect(client.editingScope).toBe(scope)
    const loginsBody = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/login')).map(([, options]) => JSON.parse(String(options?.body)))
    expect(loginsBody[1]).toMatchObject({ administratorToken: loginsBody[0].administratorToken, editor: { clientId: identity.clientId, proof: identity.editorProof } })
  })
  it('names the paired node when the page authorizes an assistant to control its desktop', async () => {
    const bodies: { path: string; body: Record<string, unknown> }[] = []
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const path = String(url).replace('http://127.0.0.1:4317', '')
      if (path.endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user', channels: 'desktop' })
      bodies.push({ path, body: JSON.parse(String(init?.body ?? '{}')) })
      return Response.json({ grantId: 'g'.repeat(64), assistantId: 'agent-a', deviceId: 'sha256:node', scope: 'control', nodeId: 'node_a', serverId: null, expiresAt: 1, validForSeconds: 1, state: 'active' })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const remote = client.workbench.remoteComputer?.('node_a')
    expect(remote?.agents).toBeDefined()
    await remote!.agents!.grant({ assistantId: 'agent-a', deviceId: 'sha256:node', scope: 'control', expectedConfigDigest: 'f'.repeat(64), ttlSeconds: 300 })
    // The device lives on the node while the consent and the standing grant live on the Host,
    // so the grant request must name the node instead of letting the Host guess it.
    expect(bodies.filter(entry => entry.path === '/api/v1/computer/nodes/node_a/agents/grant')).toEqual([
      { path: '/api/v1/computer/nodes/node_a/agents/grant', body: expect.objectContaining({ deviceId: 'sha256:node', consent: true, assistantId: 'agent-a', scope: 'control' }) }
    ])
    await remote!.agents!.decideApproval!('approval-1', 'approve', 'run', 'd'.repeat(64))
    expect(bodies.filter(entry => entry.path === '/api/v1/computer/agents/approvals/decide')).toEqual([
      { path: '/api/v1/computer/agents/approvals/decide', body: { approvalId: 'approval-1', decision: 'approve', scope: 'run', digest: 'd'.repeat(64) } }
    ])
    expect(bodies.map(entry => entry.path)).not.toContain('/api/v1/computer/agents/grant-placeholder')
    client.clear()
  })

  it('opens a fresh browser editor from durable auth and preserves each tab draft through reload and logout', async () => {
    const now = 1_800_000_000_000
    const timing = { serverTime: now, expiresAt: now + 30 * day, renewalWindowSeconds: 604800 }
    const child = { ...identity, token: 'e'.repeat(64), clientId: 'f'.repeat(64), editorProof: '1'.repeat(64) }
    const fetcher = vi.fn<typeof fetch>(async (url, options) => {
      if (String(url).endsWith('/login')) return Response.json({ ...identity, ...timing })
      if (String(url).endsWith('/logout')) return new Response(null, { status: 204 })
      const body = JSON.parse(String(options?.body))
      return Response.json({ ...(body.fork ? child : identity), ...timing })
    })
    const auth = durable(), tabA = memory(), tabB = memory()
    const first = new ConsoleClient(origin, fetcher, tabA, auth, () => now)
    await first.login('d'.repeat(64)); tabA.setItem('loom.web.edits.v1', 'draft A')
    const other = new ConsoleClient(origin, fetcher, tabB, auth, () => now)
    expect(await other.restore()).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ fork: true })
    expect(other.editingScope).not.toBe(first.editingScope)
    expect(tabB.getItem('loom.web.edits.v1')).toBeNull()
    tabB.setItem('loom.web.edits.v1', 'draft B')
    const reload = new ConsoleClient(origin, fetcher, tabA, auth, () => now)
    expect(await reload.restore()).toBe(true)
    expect(reload.editingScope).toBe(first.editingScope)
    expect(tabA.getItem('loom.web.edits.v1')).toBe('draft A')
    // A same-tab restore must not take over the other tab's durable candidate.
    // Logout revokes only this Bearer, never the newer independent tab.
    expect((await auth.read())?.token).toBe(child.token)
    await reload.logout()
    expect((await auth.read())?.token).toBe(child.token)
    expect(other.authenticated).toBe(true); expect(tabB.getItem('loom.web.edits.v1')).toBe('draft B')
    const loggedOut = new ConsoleClient(origin, fetcher, tabA, auth, () => now)
    expect(await loggedOut.restore()).toBe(false)
  })
  it('retains browser credentials after an offline reopen and can retry without a long Token', async () => {
    const auth = durable(), tab = memory()
    const now = 1_800_000_000_000
    await auth.write({ version: 1, origin, token: identity.token, ownerId: identity.ownerId, expiresAt: now + 30 * day })
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValue(Response.json({ ...identity, serverTime: now, expiresAt: now + 30 * day, renewalWindowSeconds: 604800 }))
    const client = new ConsoleClient(origin, fetcher, tab, auth, () => now)
    await expect(client.restore()).rejects.toThrow('offline')
    expect((await auth.read())?.token).toBe(identity.token)
    expect(await client.restore()).toBe(true)
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/login'))).toBe(false)
  })
  it('migrates a legacy tab Bearer before an offline validation without losing its editor or login', async () => {
    const tab = memory(), auth = durable()
    tab.setItem('loom.web.session.v1', JSON.stringify({ version: 1, origin, token: identity.token, editor: { clientId: identity.clientId, proof: identity.editorProof }, ownerId: identity.ownerId }))
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(Response.json(identity))
    const client = new ConsoleClient(origin, fetcher, tab, auth)
    await expect(client.restore()).rejects.toThrow('offline')
    expect(JSON.parse(tab.getItem('loom.web.session.v1')!)).toMatchObject({ version: 2, editor: { clientId: identity.clientId } })
    expect(tab.getItem('loom.web.session.v1')).not.toContain(identity.token)
    const reopened = new ConsoleClient(origin, fetcher, tab, auth)
    expect(await reopened.restore()).toBe(true)
    expect((await auth.read())?.token).toBe(identity.token)
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ editor: { clientId: identity.clientId, proof: identity.editorProof }, fork: false })
  })
  it('notifies logout and removes durable auth even when tab storage becomes unavailable', async () => {
    const tab = memory(), auth = durable()
    const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/login') ? Response.json(identity) : new Response(null, { status: 204 }))
    const client = new ConsoleClient(origin, fetcher, tab, auth)
    await client.login('d'.repeat(64))
    const notified = vi.fn(); client.onAuthenticationChanged(notified)
    tab.setItem = () => { throw new Error('storage unavailable') }
    await expect(client.logout()).rejects.toThrow('storage unavailable')
    expect(client.authenticated).toBe(false); expect(notified).toHaveBeenCalledOnce()
    expect(await auth.read()).toBeNull()
  })
  it('fences a renewal reply after logout and keeps a failed logout retryable', async () => {
    let now = 1_800_000_000_000
    const expiry = now + 30 * day
    let finish: ((value: Response) => void) | undefined
    let offline = true
    let storageFailure = true
    const storageMessage = '无法保存登录状态：操作系统拒绝写入或替换凭据文件。原登录凭据未被修改。'
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/login')) return storageFailure
        ? Response.json({ error: { code: 'session_storage_unavailable', message: storageMessage } }, { status: 503 })
        : Response.json({ ...identity, serverTime: now, expiresAt: expiry, renewalWindowSeconds: 604800 })
      if (String(url).endsWith('/session/renew')) return new Promise(resolve => { finish = resolve })
      if (offline) throw new TypeError('offline')
      if (storageFailure) return Response.json({ error: { code: 'session_storage_unavailable', message: storageMessage } }, { status: 503 })
      return new Response(null, { status: 204 })
    })
    const auth = durable(), client = new ConsoleClient(origin, fetcher, memory(), auth, () => now)
    await expect(client.login('d'.repeat(64))).rejects.toThrow(storageMessage)
    expect(client.authenticated).toBe(false)
    storageFailure = false
    await client.login('d'.repeat(64)); now = expiry - 7 * day
    await expect(client.logout()).rejects.toThrow('退出未完成')
    expect(client.authenticated).toBe(true)
    const renewing = client.renewIfNeeded()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    offline = false; storageFailure = true
    await expect(client.logout()).rejects.toThrow(storageMessage)
    expect(client.authenticated).toBe(true)
    expect((await auth.read())?.token).toBe(identity.token)
    storageFailure = false; await client.logout()
    finish!(Response.json({ serverTime: now, expiresAt: now + 30 * day, renewalWindowSeconds: 604800 }))
    await renewing
    expect(client.authenticated).toBe(false); expect(await auth.read()).toBeNull()
  })
})

describe('web boundary cloud people', () => {
  const origin = 'http://localhost:4317'
  const identity = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'owner' }
  const memory = () => {
    const values = new Map<string, string>()
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  }
  const durable = () => {
    let value: import('./auth-storage').BrowserSession | null = null
    return {
      read: async () => value && structuredClone(value),
      async write(next: import('./auth-storage').BrowserSession, expected?: string, current = () => true) { if (current() && (expected === undefined || value === null || value.token === expected)) value = structuredClone(next) },
      async remove(token: string) { if (value?.token === token) value = null }
    }
  }
  it('keeps the Host-declared cloud identity and signs the fixed cloud routes with the Bearer session', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown; headers: Headers }> = []
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), headers: new Headers(init?.headers) })
      if (String(url).endsWith('/login')) return Response.json({ ...identity, cloudUser: { id: 'u1', displayName: '宝宝', role: 'owner' } })
      if (String(url).endsWith('/cloud/users')) return Response.json({ users: [{ id: 'u1', displayName: '宝宝', role: 'owner' }, { id: 'u2', displayName: '阿明', role: 'member' }] })
      if (String(url).endsWith('/cloud/camp-members/camp-9')) return Response.json({ campId: 'camp-9', memberUserIds: ['u1'] })
      if (String(url).endsWith('/cloud/camp-members')) return Response.json({ ok: true, campId: 'camp-9', userId: 'u2', memberUserIds: ['u1', 'u2'] })
      return Response.json({ result: {} })
    })
    const auth = durable()
    const client = new ConsoleClient(origin, fetcher, memory(), auth)
    await client.login('d'.repeat(64))
    expect(client.cloudUser).toEqual({ id: 'u1', displayName: '宝宝', role: 'owner' })
    expect(await auth.read()).toMatchObject({ cloudUser: { id: 'u1', displayName: '宝宝', role: 'owner' } })
    await expect(client.cloudUsers()).resolves.toEqual([{ id: 'u1', displayName: '宝宝', role: 'owner' }, { id: 'u2', displayName: '阿明', role: 'member' }])
    await expect(client.cloudCampMembers('camp-9')).resolves.toEqual(['u1'])
    await expect(client.addCloudCampMember('camp-9', 'u2')).resolves.toEqual(['u1', 'u2'])
    const cloud = calls.filter(call => call.url.includes('/cloud/'))
    expect(cloud.map(({ url, method }) => `${method} ${url}`)).toEqual([
      `GET ${origin}/api/v1/cloud/users`,
      `GET ${origin}/api/v1/cloud/camp-members/camp-9`,
      `POST ${origin}/api/v1/cloud/camp-members`
    ])
    expect(cloud.at(-1)?.body).toEqual({ campId: 'camp-9', userId: 'u2' })
    for (const call of cloud) expect(call.headers.get('Authorization')).toBe(`Bearer ${identity.token}`)
    // Cloud identities never survive logout; a single-user Host stays null.
    await client.logout()
    expect(client.cloudUser).toBeNull()
  })
  it('restores the cloud identity from durable auth and keeps single-user sessions unchanged', async () => {
    const cloudUser = { id: 'u1', displayName: '宝宝', role: 'owner' }
    const fetcher = vi.fn<typeof fetch>(async url =>
      String(url).endsWith('/session') ? Response.json(identity) : Response.json({ result: {} }))
    const restored = durable()
    await restored.write({ version: 1, origin, token: identity.token, ownerId: 'owner', expiresAt: null, cloudUser })
    const withCloud = new ConsoleClient(origin, fetcher, memory(), restored)
    await expect(withCloud.restore()).resolves.toBe(true)
    expect(withCloud.cloudUser).toEqual(cloudUser)
    const legacy = durable()
    await legacy.write({ version: 1, origin, token: identity.token, ownerId: 'owner', expiresAt: null })
    const withoutCloud = new ConsoleClient(origin, fetcher, memory(), legacy)
    await expect(withoutCloud.restore()).resolves.toBe(true)
    expect(withoutCloud.cloudUser).toBeNull()
    // An invalid stored shape never blocks the ordinary Bearer restore.
    const malformed = durable()
    await malformed.write({ version: 1, origin, token: identity.token, ownerId: 'owner', expiresAt: null, cloudUser: { id: 7 } as never })
    const lenient = new ConsoleClient(origin, fetcher, memory(), malformed)
    await expect(lenient.restore()).resolves.toBe(true)
    expect(lenient.cloudUser).toBeNull()
  })
  it('accepts and restores cloud member sessions without owner editorProof or ownerId and allows switching cloud accounts after logout', async () => {
    const ownerUser = { id: 'u-owner', displayName: '管理员', role: 'owner' as const }
    const memberUser = { id: 'u-member-1', displayName: '成员 A', role: 'member' as const }
    const memberClientId = 'f'.repeat(64)
    const resumeBodies: unknown[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json({ ...identity, cloudUser: ownerUser })
      if (String(url).endsWith('/logout')) return new Response(null, { status: 204 })
      if (String(url).endsWith('/auth/invite/redeem')) return Response.json({ ticket: '9'.repeat(64) })
      if (String(url).endsWith('/login-ticket')) {
        return Response.json({ protocolVersion: 6, token: 'e'.repeat(64), clientId: memberClientId, cloudUser: memberUser, channels: 'unsupported' })
      }
      if (String(url).endsWith('/session')) {
        resumeBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return Response.json({ protocolVersion: 6, clientId: memberClientId, cloudUser: memberUser, channels: 'unsupported' })
      }
      return Response.json({ result: {} })
    })
    const tab = memory(), auth = durable()
    const client = new ConsoleClient(origin, fetcher, tab, auth)
    await client.login('d'.repeat(64))
    await client.logout()
    await client.redeemInvite({ inviteToken: 'inv-1', account: 'member-a', password: 'password-1234' })
    expect(client.authenticated).toBe(true)
    expect(client.cloudUser).toEqual(memberUser)
    expect(client.editingScope).toBe(`${origin}/member:u-member-1/${memberClientId}`)
    expect(await auth.read()).toMatchObject({ token: 'e'.repeat(64), ownerId: 'member:u-member-1', cloudUser: memberUser })
    const reloaded = new ConsoleClient(origin, fetcher, memory(), auth)
    await expect(reloaded.restore()).resolves.toBe(true)
    expect(reloaded.cloudUser).toEqual(memberUser)
    expect(reloaded.editingScope).toBe(`${origin}/member:u-member-1/${memberClientId}`)
    expect(resumeBodies).toEqual([{ fork: false }])
  })
})

// 账号页与管理台的线路契约：路由、方法、body 必须与服务端 deny_unknown_fields 的 schema 一致；
// 检查响应必须按真实的 {table, columns, rows} 解析，形状不对就失败，不画成空名单。
describe('account and admin console wire contracts', () => {
  const origin = 'http://127.0.0.1:4317'
  const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }
  type Call = { url: string; method: string; body: unknown }
  const signIn = async (respond: () => Response): Promise<{ client: ConsoleClient; calls: Call[] }> => {
    const calls: Call[] = []
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith('/login')) return Response.json(session)
      calls.push({ url: String(input), method: String(init?.method ?? 'GET'), body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return respond()
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('b'.repeat(64))
    return { client, calls }
  }
  const member = { id: 'u-1', role: 'member', status: 'active', displayName: '阿明', email: 'm@example.com', createdAt: 1, updatedAt: 2 }

  it('sends a scoped invite, reads revocation and rejects invalid lifetimes before sending', async () => {
    const invite = { id: 'i-1', note: 'design', createdAt: 1, revokedAt: 42 }
    const { client, calls } = await signIn(() => Response.json({ invite, invites: [invite], token: 'test-only' }))
    for (const expiresInHours of [null, 0, 2.5, 721]) {
      await expect(client.adminCreateInvite({ note: 'design', expiresInHours })).rejects.toMatchObject({ code: 'invite_ttl_required' })
    }
    for (const limit of [{ allowedEmail: 'me@example.test' }, { allowedGithubLogin: 'designer' }]) {
      await client.adminCreateInvite({ note: 'design', expiresInHours: 72, ...limit })
      expect(calls.at(-1)?.body).toEqual({ note: 'design', ttlSecs: 259200, ...limit })
    }
    expect(calls).toHaveLength(2)
    expect(await client.adminInvites()).toMatchObject([{ inviteId: 'i-1', revokedAt: 42 }])
  })

  it('reserves 25 seconds only for the SMTP + HTTP send test', async () => {
    const { client, calls } = await signIn(() => Response.json({ source: 'stored', status: 'accepted', mailEnabled: true }))
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      expect(await client.adminMailConfig()).toMatchObject({ source: 'stored' })
      const input = { transport: 'http' as const, from: 'sender@example.test', http: { url: 'https://example.test', key: { action: 'retain' as const } } }
      await client.saveAdminMailConfig(input)
      await client.testMail('me@example.test')
      expect(calls).toEqual([
        { method: 'GET', url: origin + '/api/v1/admin/mail/config', body: undefined },
        { method: 'PATCH', url: origin + '/api/v1/admin/mail/config', body: input },
        { method: 'POST', url: origin + '/api/v1/admin/mail/test', body: { email: 'me@example.test' } }
      ])
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([10_000, 10_000, 25_000])
    } finally { timeout.mockRestore() }
  })

  it('reads the nine-table inspect payload into the console model, including camp titles and message bodies', async () => {
    const { client, calls } = await signIn(() => Response.json({
      user: member,
      credentials: [{ id: 'cred-1', userId: 'u-1', kind: 'password', subject: 'm@example.com', loginOrEmail: null, emailVerified: true, linkedAt: 10 }],
      devices: [],
      audit: [{ ts: 5, action: 'admin.inspect', actorUserId: 'owner', detail: { files: 1 } }],
      tables: [
        { table: 'camp', columns: ['id', 'title'], rows: [{ id: 'camp-1', title: '写作助手' }] },
        { table: 'camp_message', columns: ['id', 'body'], rows: [{ id: 'm-1', body: '第一段' }, { id: 'm-2', body: '第二段' }] }
      ],
      businessScope: 'nine allowlisted business tables',
      files: { count: 1, entries: [{ path: 'camp-files/a.md', size: 3, modifiedAt: 7 }] }
    }))
    const inspected = await client.adminInspect('u-1')
    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([`GET ${origin}/api/v1/admin/users/u-1/inspect`])
    expect(inspected.tables).toEqual([
      { name: 'camp', rowCount: 1, rows: [{ id: 'camp-1', title: '写作助手' }] },
      { name: 'camp_message', rowCount: 2, rows: [{ id: 'm-1', body: '第一段' }, { id: 'm-2', body: '第二段' }] }
    ])
    expect(inspected.files).toEqual([{ path: 'camp-files/a.md', byteSize: 3, updatedAt: 7 }])
    expect(inspected.audit[0]).toMatchObject({ at: 5, action: 'admin.inspect', actorUserId: 'owner' })
    expect(inspected.credentials[0]).toMatchObject({ kind: 'password', identifier: 'm@example.com' })
  })

  it('treats a null table dump as empty and refuses a malformed one instead of painting an empty list', async () => {
    const empty = await signIn(() => Response.json({ user: member, tables: null }))
    await expect(empty.client.adminInspect('u-1')).resolves.toMatchObject({ tables: [] })
    const missingRows = await signIn(() => Response.json({ user: member, tables: [{ table: 'camp' }] }))
    await expect(missingRows.client.adminInspect('u-1')).rejects.toMatchObject({ code: 'admin_unavailable' })
    const notArray = await signIn(() => Response.json({ user: member, tables: 'camp' }))
    await expect(notArray.client.adminInspect('u-1')).rejects.toMatchObject({ code: 'admin_unavailable' })
    const notRow = await signIn(() => Response.json({ user: member, tables: [{ table: 'camp', rows: ['x'] }] }))
    await expect(notRow.client.adminInspect('u-1')).rejects.toMatchObject({ code: 'admin_unavailable' })
  })

  it('sets a password with exactly {identifier, password} on /auth/me/password and never sends an old password', async () => {
    const { client, calls } = await signIn(() => Response.json({ credential: { id: 'cred-1' } }))
    await client.setAccountPassword({ identifier: 'me@example.com', password: 'correct horse battery' })
    expect(calls).toEqual([{ url: `${origin}/api/v1/auth/me/password`, method: 'POST', body: { identifier: 'me@example.com', password: 'correct horse battery' } }])
  })

  it('unbinds by credential id on /auth/me/credentials/{id} and accepts the empty 204 reply', async () => {
    const { client, calls } = await signIn(() => new Response(null, { status: 204 }))
    await expect(client.unbindCredential('cred 1')).resolves.toBeUndefined()
    expect(calls).toEqual([{ url: `${origin}/api/v1/auth/me/credentials/cred%201`, method: 'DELETE', body: undefined }])
  })
})

// 设备共享（租户级）：创建 / 列表（含最近审计）/ 撤销都是节点路由，共享设备列表是
// `computer/shared-nodes`。三条 scope 互不隐含，客户端不替调用方补任何一个。
describe('device sharing wire contracts', () => {
  const origin = 'http://127.0.0.1:4317'
  const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' }
  const OWNER = 'auth::CLOUD_OWNER_ID'
  const grant = {
    grantId: 'grant-1', nodeId: 'node_a', ownerTenantId: OWNER, granteeTenantId: 'tenant-b',
    scopes: ['computer.view'], expiresAt: null, revokedAt: null, revision: 1, grantedBy: OWNER, createdAt: 1767225600000
  }
  const audit = {
    timestamp: 1767225600000, action: 'grant.created', grantId: 'grant-1', revision: 1, result: 'ok',
    actorTenantId: OWNER, deviceOwnerTenantId: OWNER, nodeId: 'node_a'
  }
  type Call = { url: string; method: string; body: unknown }
  const signIn = async (respond: (call: Call) => Response): Promise<{ client: ConsoleClient; calls: Call[] }> => {
    const calls: Call[] = []
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith('/login')) return Response.json(session)
      const call = { url: String(input), method: String(init?.method ?? 'GET'), body: init?.body ? JSON.parse(String(init.body)) : undefined }
      calls.push(call)
      return respond(call)
    })
    const client = new ConsoleClient(origin, fetcher)
    await client.login('b'.repeat(64))
    return { client, calls }
  }

  it('creates a grant with exactly the ticked scopes and never an implied one', async () => {
    const { client, calls } = await signIn(() => Response.json(grant))
    await client.createNodeShare('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.view'] })
    await client.createNodeShare('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.control'] })
    await client.createNodeShare('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.agent_control'], expiresAt: 1767312000000 })
    await client.createNodeShare('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: null })
    expect(calls).toEqual([
      { url: `${origin}/api/v1/nodes/node_a/shares`, method: 'POST', body: { granteeTenantId: 'tenant-b', scopes: ['computer.view'] } },
      { url: `${origin}/api/v1/nodes/node_a/shares`, method: 'POST', body: { granteeTenantId: 'tenant-b', scopes: ['computer.control'] } },
      { url: `${origin}/api/v1/nodes/node_a/shares`, method: 'POST', body: { granteeTenantId: 'tenant-b', scopes: ['computer.agent_control'], expiresAt: 1767312000000 } },
      { url: `${origin}/api/v1/nodes/node_a/shares`, method: 'POST', body: { granteeTenantId: 'tenant-b', scopes: ['computer.view'], expiresAt: null } }
    ])
  })

  it('reads the shares list with the recent audit rows', async () => {
    const { client, calls } = await signIn(() => Response.json({ shares: [grant], audit: [audit] }))
    await expect(client.listNodeShares('node_a')).resolves.toEqual({ shares: [grant], audit: [audit] })
    expect(calls).toEqual([{ url: `${origin}/api/v1/nodes/node_a/shares`, method: 'GET', body: undefined }])
    const empty = await signIn(() => Response.json({ shares: [], audit: [] }))
    await expect(empty.client.listNodeShares('node_a')).resolves.toEqual({ shares: [], audit: [] })
    // Both arrays are the contract: an envelope missing either one is unreadable, not empty.
    for (const body of [{ grants: [] }, { shares: [] }, { audit: [] }, null]) {
      const broken = await signIn(() => body === null ? new Response('null', { headers: { 'Content-Type': 'application/json' } }) : Response.json(body))
      await expect(broken.client.listNodeShares('node_a')).rejects.toMatchObject({ code: 'share_invalid' })
    }
  })

  it('revokes one grant on its own node route and returns the Host receipt', async () => {
    const revoked = { ...grant, revokedAt: 1767225700000, revision: 2 }
    const { client, calls } = await signIn(() => Response.json(revoked))
    await expect(client.revokeNodeShare('node_a', 'grant-1')).resolves.toEqual(revoked)
    expect(calls).toEqual([{ url: `${origin}/api/v1/nodes/node_a/shares/grant-1/revoke`, method: 'POST', body: undefined }])
    // An envelope without a revocation time, a receipt for another grant, or a shapeless
    // body is never a success.
    for (const receipt of [{ grantId: 'grant-1' }, { ...grant, revokedAt: null }, { ...grant, grantId: 'grant-2', revokedAt: 1767225700000 }]) {
      const unconfirmed = await signIn(() => Response.json(receipt))
      await expect(unconfirmed.client.revokeNodeShare('node_a', 'grant-1')).rejects.toMatchObject({ code: 'share_invalid' })
    }
  })

  it('lists the devices other tenants shared with this one and keeps own nodes untouched', async () => {
    const own = { nodeId: 'node_own', displayName: 'Studio', status: 'online', os: 'windows', computer: { advertised: true, version: 1 } }
    const shared = { nodeId: 'node_shared', displayName: '机房电脑', status: 'online', os: 'linux', ownerTenantId: 'tenant-a', scopes: ['computer.view'], computer: { advertised: true, version: 1 } }
    const { client, calls } = await signIn(call => call.url.endsWith('/computer/shared-nodes')
      ? Response.json({ nodes: [shared] })
      : Response.json({ nodes: [own] }))
    await expect(client.workbench.sharing!.sharedNodes()).resolves.toEqual([
      { nodeId: 'node_shared', displayName: '机房电脑', status: 'online', os: 'linux', computerProtocolVersions: [1], shared: true, ownerTenantId: 'tenant-a', scopes: ['computer.view'] }
    ])
    await expect(client.workbench.computerNodes!()).resolves.toEqual([
      { nodeId: 'node_own', displayName: 'Studio', status: 'online', computerProtocolVersions: [1], os: 'windows' }
    ])
    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([
      `GET ${origin}/api/v1/computer/shared-nodes`,
      `GET ${origin}/api/v1/nodes`
    ])
    // The envelope is the contract: a body without a `nodes` array is refused rather than
    // read as "nothing shared", while rows inside a valid array may still be dropped.
    for (const body of [{}, { nodes: 'node_shared' }, { nodeId: 'node_shared' }, null]) {
      const broken = await signIn(() => body === null ? new Response('null', { headers: { 'Content-Type': 'application/json' } }) : Response.json(body))
      await expect(broken.client.sharedComputerNodes()).rejects.toMatchObject({ code: 'share_invalid' })
    }
    const droppable = await signIn(() => Response.json({ nodes: [{ displayName: 'no id' }] }))
    await expect(droppable.client.sharedComputerNodes()).resolves.toEqual([])
  })

  it('routes the workbench sharing port to the same four node calls', async () => {
    const revoked = { ...grant, revokedAt: 1767225700000, revision: 2 }
    const { client, calls } = await signIn(call => call.url.endsWith('/revoke') ? Response.json(revoked)
      : call.method === 'POST' ? Response.json(grant)
        : call.url.endsWith('/shares') ? Response.json({ shares: [grant], audit: [audit] })
          : Response.json({ nodes: [] }))
    const sharing = client.workbench.sharing!
    await sharing.list('node_a')
    await sharing.create('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.view', 'computer.agent_control'] })
    await sharing.revoke('node_a', 'grant-1')
    await sharing.sharedNodes()
    expect(calls).toEqual([
      { url: `${origin}/api/v1/nodes/node_a/shares`, method: 'GET', body: undefined },
      { url: `${origin}/api/v1/nodes/node_a/shares`, method: 'POST', body: { granteeTenantId: 'tenant-b', scopes: ['computer.view', 'computer.agent_control'] } },
      { url: `${origin}/api/v1/nodes/node_a/shares/grant-1/revoke`, method: 'POST', body: undefined },
      { url: `${origin}/api/v1/computer/shared-nodes`, method: 'GET', body: undefined }
    ])
  })
})
