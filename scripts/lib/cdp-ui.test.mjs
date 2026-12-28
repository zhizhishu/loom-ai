import assert from 'node:assert/strict'
import test from 'node:test'
import { clickWithPointer, connectCdp, evaluate, waitForTarget } from './cdp-ui.mjs'

function stubCdp(responses) {
  const calls = []
  return {
    calls,
    async send(method, params) {
      calls.push({ method, params })
      return responses.shift()
    }
  }
}

test('evaluate sends Runtime.evaluate params and preserves error branches', async () => {
  const cdp = stubCdp([{ result: { result: { value: 42 } } }])
  assert.equal(await evaluate(cdp, '6 * 7'), 42)
  assert.deepEqual(cdp.calls, [{ method: 'Runtime.evaluate', params: { expression: '6 * 7', awaitPromise: false, returnByValue: true } }])
  const awaited = stubCdp([{ result: { result: { value: 'ok' } } }])
  assert.equal(await evaluate(awaited, 'Promise.resolve("ok")', true), 'ok')
  assert.deepEqual(awaited.calls[0].params, { expression: 'Promise.resolve("ok")', awaitPromise: true, returnByValue: true })
  assert.equal(await evaluate(stubCdp([{}]), 'x'), undefined)
  await assert.rejects(evaluate(stubCdp([{ result: { exceptionDetails: { exception: { description: 'boom' }, text: 'ignored' } } }]), 'x'), { message: 'boom' })
  await assert.rejects(evaluate(stubCdp([{ result: { exceptionDetails: { text: 'bad expr' } } }]), 'x'), { message: 'bad expr' })
  await assert.rejects(evaluate(stubCdp([{ result: { exceptionDetails: {} } }]), 'bad()'), { message: 'Evaluation failed: bad()' })
})

test('clickWithPointer moves, presses, releases and rejects unclickable targets', async () => {
  const expression = `document.querySelector('.target')`
  const cdp = stubCdp([{ result: { result: { value: { x: 10, y: 20 } } } }])
  await clickWithPointer(cdp, expression, 'the target button')
  assert.equal(cdp.calls.length, 4)
  assert.match(cdp.calls[0].params.expression, /const node = document\.querySelector\('\.target'\)/)
  assert.match(cdp.calls[0].params.expression, /node\.disabled/)
  assert.match(cdp.calls[0].params.expression, /box\.width <= 0 \|\| box\.height <= 0/)
  assert.deepEqual(cdp.calls.slice(1), [
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 20 } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 1 } }
  ])
  const blocked = stubCdp([{ result: { result: { value: null } } }])
  await assert.rejects(clickWithPointer(blocked, expression, 'the target button'), { message: 'Could not find the target button' })
  assert.equal(blocked.calls.length, 1)
})

function fakeWebSockets() {
  const sockets = []
  class FakeWebSocket {
    static OPEN = 1
    readyState = FakeWebSocket.OPEN
    constructor(url) {
      this.url = url
      this.sent = []
      this.listeners = new Map()
      this.closed = false
      sockets.push(this)
      queueMicrotask(() => this.emit('open'))
    }
    addEventListener(type, listener, options) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push({ listener, once: options?.once === true })
    }
    emit(type, event = {}) {
      if (type === 'close') this.readyState = 3
      const entries = this.listeners.get(type) ?? []
      this.listeners.set(type, entries.filter((entry) => !entry.once))
      for (const entry of entries) entry.listener(event)
    }
    send(payload) {
      this.sent.push(JSON.parse(payload))
    }
    close() {
      this.closed = true
      this.emit('close')
    }
  }
  return { FakeWebSocket, sockets }
}

test('connectCdp routes concurrent requests and response errors', async (t) => {
  const originalWebSocket = globalThis.WebSocket
  const { FakeWebSocket, sockets } = fakeWebSockets()
  globalThis.WebSocket = FakeWebSocket
  t.after(() => { globalThis.WebSocket = originalWebSocket })
  const cdp = await connectCdp('ws://127.0.0.1:9222/devtools/page/1')
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, 'ws://127.0.0.1:9222/devtools/page/1')
  const first = cdp.send('Runtime.evaluate', { expression: '6 * 7' })
  const second = cdp.send('Page.enable')
  assert.deepEqual(sockets[0].sent, [
    { id: 1, method: 'Runtime.evaluate', params: { expression: '6 * 7' } },
    { id: 2, method: 'Page.enable', params: {} }
  ])
  sockets[0].emit('message', { data: JSON.stringify({ method: 'Runtime.consoleAPICalled' }) })
  sockets[0].emit('message', { data: JSON.stringify({ id: 99, result: {} }) })
  sockets[0].emit('message', { data: JSON.stringify({ id: 2, result: { enabled: true } }) })
  sockets[0].emit('message', { data: JSON.stringify({ id: 1, error: { message: 'evaluation rejected' } }) })
  assert.deepEqual(await second, { id: 2, result: { enabled: true } })
  await assert.rejects(first, { message: 'evaluation rejected' })
})

test('connectCdp rejects both pending and late requests when the socket closes', async (t) => {
  const originalWebSocket = globalThis.WebSocket
  const { FakeWebSocket, sockets } = fakeWebSockets()
  globalThis.WebSocket = FakeWebSocket
  t.after(() => { globalThis.WebSocket = originalWebSocket })
  const cdp = await connectCdp('ws://127.0.0.1:9222/devtools/page/2')
  const pending = cdp.send('Runtime.evaluate', { expression: 'pending' })
  sockets[0].emit('close')
  await assert.rejects(pending, { message: 'CDP connection closed' })
  const late = cdp.send('Page.enable')
  assert.equal(sockets[0].sent.length, 1)
  await assert.rejects(late, { message: 'CDP connection closed' })
  cdp.close()
  assert.equal(sockets[0].closed, true)
})

test('waitForTarget resolves the page target and rejects with stderr after timeout', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const requested = []
  globalThis.fetch = async (url) => {
    requested.push(url)
    return { json: async () => [{ type: 'background_page' }, { type: 'page', webSocketDebuggerUrl: 'ws://target' }] }
  }
  assert.deepEqual(await waitForTarget(9333, ['boot']), { type: 'page', webSocketDebuggerUrl: 'ws://target' })
  assert.deepEqual(requested, ['http://127.0.0.1:9333/json'])

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  globalThis.fetch = async () => ({ json: async () => [] })
  const timedOut = assert.rejects(waitForTarget(9444, ['launch ', 'failed']), {
    message: 'Electron DevTools target did not appear. launch failed'
  })
  for (let tick = 0; tick < 150; tick += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(150)
  }
  await timedOut
})
