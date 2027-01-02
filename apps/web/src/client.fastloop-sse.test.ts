import { describe, expect, it, vi } from 'vitest'
import { ConsoleClient, InvalidationDecoder } from './client'

function payload(delta: string) {
  return { threadId: 'thread-1', sidecar: true, sidecarId: 'ask-1', agentId: 'agent-1', kind: 'text', delta }
}

function frame(delta: string): string {
  return `event: fastloop\r\ndata: ${JSON.stringify(payload(delta))}\r\n\r\n`
}

describe('fastloop SSE', () => {
  it('drains previews independently at every frame split, without moving the invalidation cursor', () => {
    const preview = `id: other:99\r\n${frame('你')}${frame('好\n！')}`
    for (let split = 0; split <= preview.length; split++) {
      const decoder = new InvalidationDecoder()
      expect(decoder.push('id: host:7\nevent: invalidate\ndata: {"tasksChanged":true}\n\n')).toBe(true)
      expect(decoder.push(preview.slice(0, split))).toBe(false)
      expect(decoder.push(preview.slice(split))).toBe(false)
      expect(decoder.cursor()).toBe('host:7')
      expect(decoder.takeChanges()).toEqual([{ messages: [], tasksChanged: true }])
      expect(decoder.takeFastloopDeltas()).toEqual([payload('你'), payload('好\n！')])
      expect(decoder.takeFastloopDeltas()).toEqual([])
    }
  })

  it('skips malformed previews and handles mixed resync, invalidation and multiline data', () => {
    const decoder = new InvalidationDecoder()
    expect(decoder.push('event: fastloop\ndata: {bad}\n\nevent: fastloop\ndata: null\n\n')).toBe(false)
    expect(decoder.cursor()).toBeNull()
    expect(decoder.push('event: resync\ndata: {}\n\nevent:fastloop\ndata: {"threadId":"t",\ndata: "delta":"A"}\n\n'
      + 'id: host:2\nevent: invalidate\ndata: {}\n\n')).toBe(true)
    expect(decoder.takeFastloopDeltas()).toEqual([{ threadId: 't', delta: 'A' }])
    expect(decoder.takeChanges()).toEqual([{ resync: true }, { messages: [] }])
    expect(decoder.cursor()).toBe('host:2')
  })

  it('dispatches split UTF-8 from the existing subscription to onEvent and the Web renderer port', async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const headers: Array<string | null> = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/login')) return Response.json({
        protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user'
      })
      if (String(url).endsWith('/events')) {
        headers.push(new Headers(init?.headers).get('Last-Event-ID'))
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller) } }))
      }
      return Response.json({ result: {} })
    })
    const client = new ConsoleClient('http://127.0.0.1:4317', fetcher)
    await client.login('b'.repeat(64))
    const direct = vi.fn()
    const renderer = vi.fn()
    const invalidate = vi.fn()
    const offBroken = client.onEvent(() => { throw new Error('broken consumer') })
    const offDirect = client.onEvent(direct)
    const offRenderer = client.workbench.onEvent(renderer)
    const stop = client.subscribe(invalidate, () => undefined)
    try {
      await vi.waitFor(() => expect(streams).toHaveLength(1))
      const encoder = new TextEncoder()
      for (const byte of encoder.encode(frame('你'))) streams[0]!.enqueue(Uint8Array.of(byte))
      await vi.waitFor(() => expect(renderer).toHaveBeenCalledTimes(1))
      expect(direct).toHaveBeenCalledWith({ method: 'muse.fastloop.delta', params: payload('你') })
      expect(renderer.mock.calls).toEqual(direct.mock.calls)
      expect(invalidate).not.toHaveBeenCalled()
      offDirect()
      streams[0]!.enqueue(encoder.encode('id: host:8\nevent: invalidate\ndata: {}\n\nid: other:9\r\n' + frame('好')))
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1))
      expect(renderer).toHaveBeenLastCalledWith({ method: 'muse.fastloop.delta', params: payload('好') })
      expect(direct).toHaveBeenCalledTimes(1)
      streams[0]!.close()
      await vi.waitFor(() => { client.wakeLive(); expect(streams).toHaveLength(2) })
      expect(headers).toEqual([null, 'host:8'])
      offRenderer()
      streams[1]!.enqueue(encoder.encode(frame('迟到') + 'event: resync\ndata: {}\n\n'))
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2))
      expect(renderer).toHaveBeenCalledTimes(2)
    } finally {
      offBroken(); offDirect(); offRenderer(); stop(); client.clear()
    }
  }, 10_000)
})
