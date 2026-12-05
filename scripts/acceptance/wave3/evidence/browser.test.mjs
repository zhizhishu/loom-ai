import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { createBrowser } from './browser.mjs'

// All fixtures remain under this worker's evidence folder, never OS tmpdir.
const root = dirname(fileURLToPath(import.meta.url))
const png = (width = 1440, height = 900) => {
  const bytes = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.write('IHDR', 12); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20)
  return bytes
}
async function harness(t, overrides = {}) {
  const out = await mkdtemp(join(root, '.test-browser-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  let clock = 0, metrics = { width: 1440, height: 900, deviceScaleFactor: 1 }
  const calls = [], listeners = new Map(), timers = new Set()
  const state = { ready: true, closed: 0, eventClosed: 0, concat: '', captures: 0, autoFrame: true, firstTimestamp: 10, commandLine: ['--enable-automation', '--remote-debugging-port=9444'] }
  const send = async (method, params) => {
    calls.push({ method, params, channel: 'launcher' })
    if (method === 'Browser.getBrowserCommandLine') return { arguments: state.commandLine }
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'owned-page' } }
    if (method === 'Emulation.setDeviceMetricsOverride') metrics = params
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-' + calls.length }
    return {}
  }
  const launch = async options => {
    state.launchOptions = options
    return {
      send,
      async evaluate(expression) {
        calls.push({ expression })
        if (expression.includes('document.readyState')) return typeof state.ready === 'function' ? state.ready() : state.ready
        if (expression === 'throw secret') throw Error('password must not escape')
        return true
      },
      async capture(path) { state.captures++; await writeFile(path, png(metrics.width * metrics.deviceScaleFactor, metrics.height * metrics.deviceScaleFactor)) },
      async click(...args) { calls.push({ click: args }) },
      async setFiles(...args) { calls.push({ files: args }) },
      async key(...args) { calls.push({ key: args }) },
      async close() { state.closed++ }
    }
  }
  const events = {
    async send(method, params) {
      calls.push({ method, params, channel: 'events' })
      if (state.eventFailure === method) throw Error('fake event failure')
      if (method === 'Page.startScreencast' && state.autoFrame) {
        queueMicrotask(() => { for (const listener of listeners.get('Page.screencastFrame') ?? []) listener(state.firstFrame ?? frame(state.firstTimestamp)) })
      }
      return {}
    },
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, new Set())
      listeners.get(method).add(listener)
      return () => listeners.get(method).delete(listener)
    },
    close() { state.eventClosed++ }
  }
  const emit = async (method, params) => {
    for (const listener of listeners.get(method) ?? []) listener(params)
    // Flush the frame/write/ack queue via a following stop, not a wall-clock wait.
  }
  const run = async (binary, args) => {
    calls.push({ binary, args })
    if (binary === 'ffmpeg') {
      state.concat = await readFile(args[args.indexOf('-i') + 1], 'utf8')
      await writeFile(args.at(-1), Buffer.from('fake encoded video'))
      state.durationMs = Number(args[args.indexOf('-t') + 1]) * 1000
      return { stdout: '' }
    }
    if (state.probeFailure) return { stdout: '{}' }
    return { stdout: JSON.stringify({ streams: [{ codec_name: 'h264', width: 1440, height: 900, avg_frame_rate: '10/1' }], format: { duration: state.durationMs / 1000 } }) }
  }
  const dependencies = {
    launch, connect: async options => { state.connectOptions = options; return events }, run,
    now: () => clock,
    sleep: async ms => { clock += ms },
    setTimer: (callback, ms) => { callback.delay = ms; timers.add(callback); return callback },
    clearTimer: callback => timers.delete(callback),
    ...overrides
  }
  const options = { out, executable: 'fake-chromium' }
  return { out, options, dependencies, state, calls, listeners, timers, emit, advance: ms => { clock += ms }, create: extra => createBrowser({ ...options, ...extra }, dependencies) }
}
const frame = (timestamp, sessionId = 1) => ({ metadata: { timestamp }, data: png().toString('base64'), sessionId })

test('reuses launcher, selects exact owned target and cleans profile; compatibility methods', async t => {
  const h = await harness(t)
  const browser = await h.create({ debuggingPort: 9333 })
  assert.ok(h.state.launchOptions.args.includes('--remote-debugging-port=9333'))
  assert.equal(h.state.connectOptions.targetId, 'owned-page')
  assert.ok(h.state.connectOptions.profileDirectory.startsWith(h.out))
  assert.ok(h.calls.some(call => call.method === 'Network.enable' && call.channel === 'events'))
  await browser.send('Input.insertText', { text: 'test' })
  await browser.evaluate('true'); await browser.wait('document.querySelector("#node")'); await browser.click('button'); await browser.setFiles('input', ['owned.pdf']); await browser.key('Enter')
  assert.ok(h.calls.some(call => call.expression === 'Boolean((document.querySelector("#node")))'))
  await browser.navigate('http://fixture.invalid/')
  await assert.rejects(browser.evaluate('throw secret'), error => !error.message.includes('password'))
  await browser.close(); await browser.close()
  assert.equal(h.state.closed, 1); assert.equal(h.state.eventClosed, 1)
  assert.deepEqual(await readdir(h.out), [])
})

test('screenshots switch mobile DPR, restore desktop, remove badge and return a path', async t => {
  const h = await harness(t), browser = await h.create({ maskSelectors: ['.invitation', '[data-cookie]'] })
  const init = h.calls.find(call => call.method === 'Page.addScriptToEvaluateOnNewDocument').params.source
  assert.ok(init.includes('input[type=\\"password\\"]'))
  assert.ok(init.includes('.invitation')); assert.ok(init.includes('MutationObserver')); assert.ok(init.includes('color:transparent!important'))
  const path = await browser.screenshot({ caseId: 'W01', description: '登录', viewport: 'mobile' })
  assert.equal(path, join(h.out, 'screens', 'W01_登录_mobile.png'))
  const data = await readFile(path)
  assert.equal(data.readUInt32BE(16), 1170); assert.equal(data.readUInt32BE(20), 2532)
  const metrics = h.calls.filter(call => call.method === 'Emulation.setDeviceMetricsOverride')
  assert.deepEqual(metrics.at(-1).params, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  assert.ok(h.calls.some(call => call.expression?.includes('badge("", 0)')))
  await assert.rejects(browser.screenshot({ caseId: 'W01', description: '../escape' }), /Invalid/)
  await browser.close()
})

test('installed masking script hides dynamic content without changing credentials and cleans badge/observers', async t => {
  const h = await harness(t), browser = await h.create({ maskSelectors: ['.token'] })
  const source = h.calls.find(call => call.method === 'Page.addScriptToEvaluateOnNewDocument').params.source
  const elements = [], observers = [], callbacks = new Map(), timers = new Map(), window = {}
  let nextId = 0
  class Element {
    constructor() { this.children = []; this.style = { cssText: '' } }
    setAttribute() {}
    append(child) { child.parent = this; this.children.push(child) }
    contains(child) { return this === child || this.children.some(element => element.contains(child)) }
    get isConnected() { return this === document.documentElement || Boolean(this.parent?.isConnected) }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = undefined }
    getBoundingClientRect() { return { left: 10, top: 20, width: 100, height: 30 } }
  }
  const document = {
    createElement: () => new Element(),
    querySelectorAll: selector => elements.filter(element => element.selector === selector),
    documentElement: new Element()
  }
  window.top = window
  const password = new Element()
  password.selector = 'input[type="password"]'; password.value = 'private-credential'
  elements.push(password)
  const environment = {
    window, document,
    MutationObserver: class { constructor(callback) { this.callback = callback; observers.push(this) } observe() {} disconnect() { this.disconnected = true } },
    requestAnimationFrame: callback => { const id = ++nextId; callbacks.set(id, callback); return id },
    cancelAnimationFrame: id => callbacks.delete(id),
    setTimeout: callback => { const id = ++nextId; timers.set(id, callback); return id },
    clearTimeout: id => timers.delete(id), addEventListener() {}, removeEventListener() {}
  }
  runInNewContext(source, environment)
  const overlayRoot = document.documentElement.children[0]
  assert.equal(password.value, 'private-credential')
  // Stylesheet only: the masked pixels are hidden, no opaque black rectangle is painted
  // over the login field (a screenshot must keep the real form chrome).
  assert.equal(overlayRoot.children.length, 1)
  assert.match(overlayRoot.children[0].textContent, /color:transparent!important/)
  assert.match(overlayRoot.children[0].textContent, /caret-color:transparent!important/)
  assert.ok(!overlayRoot.children[0].textContent.includes('background:#111'))
  const token = new Element(); token.selector = '.token'; elements.push(token)
  observers[0].callback([{ target: token }])
  for (const [id, callback] of [...callbacks]) { callbacks.delete(id); callback() }
  // Refreshing a mask keeps exactly one stylesheet and never adds a cover rectangle.
  assert.equal(overlayRoot.children.length, 1)
  window.__wave3Evidence.badge('W01', Date.now() + 3000)
  assert.equal(overlayRoot.children.at(-1).textContent, 'W01')
  assert.equal(timers.size, 1)
  for (const callback of timers.values()) callback()
  // The badge timer removes only the badge; the single stylesheet stays.
  assert.equal(overlayRoot.children.length, 1)
  window.__wave3Evidence.badge('W02', Date.now() + 3000)
  window.__wave3Evidence.badge('', 0)
  // badge('', 0) clears the badge too, so nothing but the stylesheet may remain.
  assert.equal(overlayRoot.children.length, 1)
  window.__wave3Evidence.close()
  assert.equal(document.documentElement.children.length, 0)
  assert.equal(observers[0].disconnected, true)
  assert.equal(window.__wave3Evidence, undefined)
  await browser.close()
})

test('network quiet tracks failures/redirect IDs, ignores persistent streams and waits for loading DOM', async t => {
  const h = await harness(t), browser = await h.create()
  await h.emit('Network.requestWillBeSent', { requestId: 'a', type: 'Fetch' })
  await h.emit('Network.requestWillBeSent', { requestId: 'a', type: 'Fetch' })
  await assert.rejects(browser.waitForStable({ timeoutMs: 200, quietMs: 50 }), /stability/)
  await h.emit('Network.loadingFailed', { requestId: 'a' })
  await h.emit('Network.requestWillBeSent', { requestId: 'stream', type: 'EventSource' })
  h.state.ready = false
  await assert.rejects(browser.waitForStable({ timeoutMs: 200, quietMs: 50 }), /stability/)
  h.state.ready = true
  await browser.waitForStable({ timeoutMs: 200, quietMs: 50 })
  const expression = h.calls.find(call => call.expression?.includes('document.readyState')).expression
  assert.ok(expression.includes('.spinner')); assert.ok(expression.includes('.skeleton')); assert.ok(expression.includes('getBoundingClientRect'))
  for (const selector of ['.web-login-spinner', '.ln-chat-loading', '.ln-spinner', '.animate-spin', '.animate-pulse']) assert.ok(expression.includes(selector))
  assert.equal(h.state.connectOptions.debuggingPort, 9444)
  assert.ok(h.state.launchOptions.args.includes('--remote-debugging-port=0'))
  assert.ok(h.state.launchOptions.args.includes('--enable-automation'))
  assert.ok(h.calls.some(call => call.method === 'Browser.getBrowserCommandLine'))
  await browser.close()
})

test('fetch SSE becomes quiet after response MIME, ordinary fetch remains pending; on exposes ticket URL', async t => {
  const h = await harness(t), browser = await h.create()
  const seen = []
  const unsubscribe = browser.on('Network.requestWillBeSent', params => seen.push(params.request.url))
  await h.emit('Network.requestWillBeSent', { requestId: 'sse-fetch', type: 'Fetch', request: { url: 'http://fixture.invalid/api/v1/events' } })
  await assert.rejects(browser.waitForStable({ timeoutMs: 200, quietMs: 50 }), /stability/)
  await h.emit('Network.responseReceived', { requestId: 'sse-fetch', response: { mimeType: 'text/event-stream' } })
  await browser.waitForStable({ timeoutMs: 200, quietMs: 50 })
  const ticketUrl = 'http://fixture.invalid/download?ticket=fake-ticket'
  await h.emit('Network.requestWillBeSent', { requestId: 'download', type: 'Fetch', request: { url: ticketUrl } })
  await h.emit('Network.responseReceived', { requestId: 'download', response: { mimeType: 'application/octet-stream' } })
  await assert.rejects(browser.waitForStable({ timeoutMs: 200, quietMs: 50 }), /stability/)
  assert.equal(seen.at(-1), ticketUrl)
  unsubscribe()
  await h.emit('Network.loadingFinished', { requestId: 'download' })
  await browser.waitForStable({ timeoutMs: 200, quietMs: 50 })
  await h.emit('Network.requestWillBeSent', { requestId: 'ignored-by-runner', type: 'EventSource', request: { url: 'http://fixture.invalid/another' } })
  assert.equal(seen.length, 2)
  await browser.close()
})

test('top-level frame navigation drops stale prior-document requests while keeping current-document requests', async t => {
  const h = await harness(t), browser = await h.create()
  await h.emit('Network.requestWillBeSent', { requestId: 'old-fetch', type: 'Fetch', loaderId: 'doc-1' })
  await h.emit('Network.requestWillBeSent', { requestId: 'new-doc', type: 'Document', loaderId: 'doc-2' })
  await h.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'doc-2' } })
  await assert.rejects(browser.waitForStable({ timeoutMs: 200, quietMs: 50 }), /stability/)
  await h.emit('Network.loadingFinished', { requestId: 'new-doc' })
  await browser.waitForStable({ timeoutMs: 200, quietMs: 50 })
  // Subframe navigation must not clear active top-level requests.
  await h.emit('Network.requestWillBeSent', { requestId: 'live-api', type: 'Fetch', loaderId: 'doc-2' })
  await h.emit('Page.frameNavigated', { frame: { id: 'child', parentId: 'main', loaderId: 'sub-1' } })
  await assert.rejects(browser.waitForStable({ timeoutMs: 200, quietMs: 50 }), /stability/)
  await h.emit('Network.loadingFinished', { requestId: 'live-api' })
  await browser.waitForStable({ timeoutMs: 200, quietMs: 50 })
  await browser.close()
})

test('default port is discovered only from actual browser arguments; malformed discovery cleans profile', async t => {
  const h = await harness(t), browser = await h.create()
  assert.ok(h.state.launchOptions.args.includes('--remote-debugging-port=0'))
  assert.ok(h.state.launchOptions.args.includes('--enable-automation'))
  assert.equal(h.state.connectOptions.debuggingPort, 9444)
  await browser.close()
  h.state.commandLine = ['--remote-debugging-port=0']
  await assert.rejects(h.create(), /rewritten DevTools port/)
  assert.deepEqual(await readdir(h.out), [])
})

test('startRecording waits for acknowledged first frame and timeout cleans subscription, timer and frames', async t => {
  const h = await harness(t), browser = await h.create()
  h.state.autoFrame = false
  let settled = false
  const start = browser.startRecording({ name: 'ready', caseId: 'W01' }).then(() => { settled = true })
  while (!h.calls.some(call => call.method === 'Page.startScreencast')) await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  await h.emit('Page.screencastFrame', frame(10))
  await start
  assert.equal(settled, true)
  assert.ok(h.calls.some(call => call.method === 'Page.screencastFrameAck'))
  await browser.screenshot({ caseId: 'W01' })
  await browser.stopRecording()
  const next = browser.startRecording({ name: 'timeout', caseId: 'W02', firstFrameTimeoutMs: 250 })
  const rejected = assert.rejects(next, /first frame timed out/)
  while (![...h.timers].some(callback => callback.delay === 250)) await new Promise(resolve => setImmediate(resolve))
  for (const callback of [...h.timers]) if (callback.delay === 250) callback()
  await rejected
  assert.equal(h.timers.size, 0)
  assert.equal(h.listeners.get('Page.screencastFrame').size, 0)
  await assert.rejects(browser.close(), /first frame timed out/)
  assert.deepEqual((await readdir(h.out)).sort(), ['screens', 'videos'])
})

test('screencast uses event socket, preserves irregular timestamps/static tail and chapters', async t => {
  const h = await harness(t), browser = await h.create()
  h.state.firstTimestamp = 100
  await browser.startRecording({ name: 'W_full-flow', caseId: 'W01' })
  assert.ok(h.calls.some(call => call.method === 'Page.screencastFrameAck'))
  h.advance(3500)
  await browser.setCaseLabel('W02')
  await h.emit('Page.screencastFrame', frame(102.5, 2))
  h.advance(1000)
  const result = await browser.stopRecording()
  assert.equal(result.videoPath, join(h.out, 'videos', 'W_full-flow.mp4'))
  assert.equal(result.chaptersPath, join(h.out, 'videos', 'W_full-flow.chapters.txt'))
  assert.equal(result.durationMs, 4500)
  assert.match(h.state.concat, /duration 2.500000/); assert.match(h.state.concat, /duration 2.000000/)
  assert.equal(await readFile(result.chaptersPath, 'utf8'), '00:00:00.000 W01\n00:00:03.500 W02\n')
  for (const method of ['Page.startScreencast', 'Page.screencastFrameAck', 'Page.stopScreencast']) {
    assert.ok(h.calls.some(call => call.method === method && call.channel === 'events'))
    assert.ok(!h.calls.some(call => call.method === method && call.channel === 'launcher'))
  }
  const encode = h.calls.find(call => call.binary === 'ffmpeg')
  assert.ok(encode.args.includes('libx264')); assert.ok(encode.args.some(arg => arg.includes('fps=10')))
  assert.equal(h.timers.size, 0)
  assert.equal(h.listeners.get('Page.screencastFrame').size, 0)
  await browser.close()
  assert.deepEqual((await readdir(h.out)).sort(), ['videos'])
})

test('screenshot waits out first badge interval and restores viewport during recording', async t => {
  const h = await harness(t), browser = await h.create()
  await browser.startRecording({ name: 'badge', caseId: 'W01' })
  await browser.screenshot({ caseId: 'W01', viewport: 'mobile' })
  const result = await browser.stopRecording()
  assert.ok(result.durationMs >= 3100)
  assert.equal(h.state.captures, 1)
  await browser.close()
})

test('invalid frame timing and failed probe do not publish video, and close still cleans', async t => {
  for (const mode of ['timestamps', 'probe']) {
    const h = await harness(t), browser = await h.create()
    await browser.startRecording({ name: mode, caseId: 'W01' })
    h.advance(4000)
    if (mode === 'timestamps') await h.emit('Page.screencastFrame', frame(9, 2))
    else h.state.probeFailure = true
    await assert.rejects(browser.stopRecording())
    await assert.rejects(browser.close())
    // De-blinded contract: no unverified video is published, and the explicit failure receipt
    // stays in videos/ so the failure is reviewable instead of silently erased.
    assert.deepEqual(await readdir(h.out), ['videos'])
    assert.deepEqual(await readdir(join(h.out, 'videos')), [`${mode}.failure.json`])
    assert.equal(h.state.closed, 1)
  }
})

test('sub-100ms compositor jitter is dropped, while negative stamps and real rewinds stay fatal', async t => {
  const h = await harness(t), browser = await h.create()
  await browser.startRecording({ name: 'jitter', caseId: 'W01' })
  h.advance(3000)
  await h.emit('Page.screencastFrame', frame(10.105, 2))
  await h.emit('Page.screencastFrame', frame(10.1, 3)) // Chrome 158: 5ms compositor reorder
  await h.emit('Page.screencastFrame', frame(10.2, 4))
  const result = await browser.stopRecording()
  assert.equal(result.videoPath, join(h.out, 'videos', 'jitter.mp4'))
  assert.equal(result.durationMs, 3000)
  assert.match(h.state.concat, /duration 0\.105000/)
  assert.match(h.state.concat, /duration 0\.095000/)
  assert.ok(!h.state.concat.includes('000003.png'), 'the jitter frame must never become evidence')
  assert.ok(h.calls.filter(call => call.method === 'Page.screencastFrameAck').length >= 4, 'dropped frames are still acknowledged')
  await browser.close()
  assert.deepEqual(await readdir(h.out), ['videos'])

  // Float-second CDP stamps put an exactly-100ms rewind on 100.00000000000139: that is tolerated
  // jitter, while 100.25ms and 101ms are already real rewinds.
  const edge = await harness(t), bounded = await edge.create()
  await bounded.startRecording({ name: 'boundary', caseId: 'W01' })
  edge.advance(3000)
  await edge.emit('Page.screencastFrame', frame(10.3, 2))
  await edge.emit('Page.screencastFrame', frame(10.2, 3)) // exactly 100ms back -> dropped
  await edge.emit('Page.screencastFrame', frame(10.4, 4))
  const boundedResult = await bounded.stopRecording()
  assert.equal(boundedResult.durationMs, 3000)
  assert.match(edge.state.concat, /duration 0\.100000/)
  assert.match(edge.state.concat, /duration 2\.600000/)
  assert.ok(!edge.state.concat.includes('000003.png'), 'the 100ms boundary frame must never become evidence')
  await bounded.close()
  assert.deepEqual(await readdir(edge.out), ['videos'])

  for (const [mode, previous, next] of [['negative', 9, null], ['rewind', 10.5, 10.2], ['rewind-edge', 10.3, 10.199], ['rewind-fraction', 10.3, 10.19975]]) {
    const bad = await harness(t), failing = await bad.create()
    await failing.startRecording({ name: mode, caseId: 'W01' })
    bad.advance(4000)
    await bad.emit('Page.screencastFrame', frame(previous, 2))
    if (next !== null) await bad.emit('Page.screencastFrame', frame(next, 3)) // 100.25ms, 101ms and 300ms rewinds
    await assert.rejects(failing.stopRecording(), /not increasing/)
    await assert.rejects(failing.close())
    assert.deepEqual(await readdir(bad.out), ['videos'])
    assert.deepEqual(await readdir(join(bad.out, 'videos')), [`${mode}.failure.json`])
  }
})

test('five minute limit is explicit failure, never silent truncated acceptance', async t => {
  const h = await harness(t), browser = await h.create()
  await assert.rejects(browser.startRecording({ name: 'too-long', caseId: 'W01', maxDurationMs: 300001 }), /limits/)
  await browser.startRecording({ name: 'limit', caseId: 'W01' })
  h.advance(300000)
  for (const callback of [...h.timers]) callback()
  await assert.rejects(browser.stopRecording(), /duration limit/)
  await assert.rejects(browser.close())
  // A truncated recording is never presented as acceptance: no mp4 exists, only the receipt.
  assert.deepEqual(await readdir(h.out), ['videos'])
  assert.deepEqual(await readdir(join(h.out, 'videos')), ['limit.failure.json'])
})

test('start failure, missing timestamps, short clips and encoder errors publish no video and keep a failure receipt', async t => {
  for (const mode of ['start', 'timestamp', 'short', 'encoder']) {
    const h = await harness(t)
    if (mode === 'encoder') h.dependencies.run = async () => { throw Error('private encoder stderr') }
    const browser = await h.create()
    if (mode === 'start') {
      h.state.eventFailure = 'Page.startScreencast'
      await assert.rejects(browser.startRecording({ name: mode, caseId: 'W01' }), /Could not start/)
    } else if (mode === 'timestamp') {
      h.state.firstFrame = { ...frame(10), metadata: {} }
      await assert.rejects(browser.startRecording({ name: mode, caseId: 'W01' }), /no timestamp/)
    } else {
      await browser.startRecording({ name: mode, caseId: 'W01' })
      if (mode !== 'short') h.advance(4000)
      await assert.rejects(browser.stopRecording(), error => !error.message.includes('private'))
    }
    await assert.rejects(browser.close())
    assert.equal(h.timers.size, 0)
    assert.equal(h.listeners.get('Page.screencastFrame').size, 0)
    const published = await readdir(join(h.out, 'videos'))
    // Never a fabricated video: only the explicit receipt, plus raw frames for the
    // encoder failure path so the recording stays reconstructable.
    assert.deepEqual(published.filter(name => name.endsWith('.mp4')), [])
    assert.ok(published.includes(`${mode}.failure.json`), 'every failure keeps a reviewable receipt')
    assert.equal(published.includes(`${mode}.frames`), mode === 'encoder', 'only encoder failures retain raw frames')
  }
})

test('profiles must be fresh owned paths; different contexts never share profiles', async t => {
  const h = await harness(t)
  const existing = join(h.out, 'existing')
  await mkdir(existing)
  await writeFile(join(existing, 'keep'), 'not ours')
  await assert.rejects(h.create({ profileDirectory: existing }))
  assert.equal(await readFile(join(existing, 'keep'), 'utf8'), 'not ours')
  await assert.rejects(h.create({ profileDirectory: join(h.out, '..', 'outside') }), /fresh directory/)
  const one = await h.create({ profileDirectory: join(h.out, 'admin') })
  const first = h.state.connectOptions.profileDirectory
  const two = await h.create({ profileDirectory: join(h.out, 'anonymous') })
  assert.notEqual(first, h.state.connectOptions.profileDirectory)
  await one.close(); await two.close()
  assert.deepEqual(await readdir(h.out), ['existing'])
})

test('companion adapter targets owned page and associates request/response events without browser', async t => {
  class Socket extends EventTarget {
    constructor(url) { super(); this.url = url; queueMicrotask(() => this.dispatchEvent(new Event('open'))) }
    send(text) {
      const request = JSON.parse(text)
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: request.id, result: {} }) })))
    }
    close() { this.dispatchEvent(new Event('close')) }
  }
  let fetched
  const h = await harness(t, {
    connect: undefined,
    Socket,
    fetch: async url => { fetched = url; return { ok: true, json: async () => [{ id: 'other', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/other' }, { id: 'owned-page', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/owned' }] } }
  })
  const browser = await h.create({ debuggingPort: 9333 })
  assert.equal(fetched, 'http://127.0.0.1:9333/json/list')
  await browser.close()
})
