import test from 'node:test'
import assert from 'node:assert/strict'
import { G01, casesG, probeGateway, buildStreamRequest, formatProbeRow, LIVE_ORIGIN } from './cases-g.mjs'

const FAKE_KEY = 'sk-test-secret-value'
const sseBody = lines => {
  const queue = [...lines]
  const cancelled = []
  return {
    cancelled,
    getReader: () => ({
      read: async () => queue.length ? { done: false, value: new TextEncoder().encode(queue.shift()) } : { done: true, value: undefined },
      cancel: async () => { cancelled.push(true) }
    })
  }
}
const firstContentLine = url => {
  const path = new URL(url).pathname
  if (path.includes('/chat/completions')) return 'data: {"choices":[{"delta":{"content":"你"}}]}\n\n'
  if (path.endsWith('/responses')) return 'data: {"type":"response.output_text.delta","delta":"你"}\n\n'
  if (path.endsWith('/messages')) return 'data: {"type":"content_block_delta","delta":{"text":"你"}}\n\n'
  return 'data: {"candidates":[{"content":{"parts":[{"text":"你"}]}}]}\n\n'
}

test('G01 is the single named gateway case', () => {
  assert.deepEqual(Object.keys(casesG), ['G01'])
  assert.equal(casesG.G01.name, 'G01')
})

test('missing OCT_API_KEY blocks before any probe or terminal command', async () => {
  const saved = process.env.OCT_API_KEY
  delete process.env.OCT_API_KEY
  try {
    let terminalRan = false
    await assert.rejects(G01({ options: {}, secrets: [], receipt: async () => {}, terminalCommand: async () => { terminalRan = true } }),
      error => error.blocked === true)
    assert.equal(terminalRan, false)
  } finally { if (saved !== undefined) process.env.OCT_API_KEY = saved }
})

test('streaming probe measures the first content token and cancels instead of draining', async () => {
  const body = sseBody([': keepalive\n\n', 'data: {"choices":[{"delta":{"content":"你"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"后续不读"}}]}\n\n'])
  const ticks = (() => { let t = 0; return () => (t += 5) })()
  const result = await probeGateway('chat', { origin: LIVE_ORIGIN, apiKey: FAKE_KEY, fetchImpl: async () => ({ status: 200, body }), now: ticks })
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(result.firstTokenMs, 5)
  assert.equal(result.reason, 'ok')
  assert.equal(body.cancelled.length >= 1, true, 'the stream must be cancelled at first content')
})

test('each protocol extracts its first streamed content', async () => {
  for (const protocol of ['chat', 'responses', 'messages', 'gemini']) {
    const result = await probeGateway(protocol, { origin: LIVE_ORIGIN, apiKey: FAKE_KEY, fetchImpl: async url => ({ status: 200, body: sseBody([firstContentLine(url)]) }) })
    assert.equal(result.ok, true, `${protocol} must report ok`)
  }
})

test('non-200, redirect and stream-without-content are failures with fixed reasons', async () => {
  // De-blinded: a failed probe keeps status, statusText and body so the real cause stays reviewable.
  const status = await probeGateway('chat', { apiKey: FAKE_KEY, fetchImpl: async () => ({ status: 500, statusText: 'Internal Server Error', text: async () => 'upstream said no', body: sseBody([]) }) })
  assert.deepEqual({ ok: status.ok, reason: status.reason, status: status.status }, { ok: false, reason: 'status', status: 500 })
  assert.equal(status.body, 'upstream said no'); assert.equal(status.statusText, 'Internal Server Error')
  const redirect = await probeGateway('chat', { apiKey: FAKE_KEY, fetchImpl: async () => ({ status: 302, statusText: 'Found', text: async () => 'moved', body: sseBody([]) }) })
  assert.equal(redirect.reason, 'redirect'); assert.equal(redirect.status, 302); assert.equal(redirect.body, 'moved')
  const empty = await probeGateway('chat', { apiKey: FAKE_KEY, fetchImpl: async () => ({ status: 200, body: sseBody(['data: {"choices":[{"delta":{}}]}\\n\\n']) }) })
  assert.equal(empty.reason, 'no-first-token')
  assert.equal(empty.ok, false)
  // 无界累积回归：单个超大非 SSE 块必须在 64KiB 预算处停止并报告 no-first-token，而不是无限等待。
  const huge = await probeGateway('chat', { apiKey: FAKE_KEY, fetchImpl: async () => ({ status: 200, body: sseBody(['x'.repeat(80 * 1024)]) }) })
  assert.equal(huge.ok, false)
  assert.equal(huge.reason, 'no-first-token')
  // 分块到达的完整行只在到达时解析一次（首字在后续 chunk 中仍能被发现）。
  const split = await probeGateway('chat', { apiKey: FAKE_KEY, fetchImpl: async () => ({ status: 200, body: sseBody(['data: {"choices":[{"delta":{"con', 'tent":"你"}}]}\n\ndata: [DONE]\n\n']) }) })
  assert.equal(split.ok, true, 'a first token split across chunks must still be found once the line completes')
})

test('gemini request keeps the key in the header only; origin policy stays fixed', () => {
  const request = buildStreamRequest('gemini', { apiKey: FAKE_KEY, model: 'deepseek-v4.1-flash' })
  assert.equal(request.url.pathname, '/v1beta/models/deepseek-v4.1-flash:streamGenerateContent')
  assert.equal(request.url.search, '?alt=sse')
  assert.equal(request.init.headers['x-goog-api-key'], FAKE_KEY)
  assert.equal(request.url.toString().includes(FAKE_KEY), false)
  assert.equal(request.init.body.includes(FAKE_KEY), false)
  const chat = buildStreamRequest('chat', { apiKey: FAKE_KEY })
  assert.equal(chat.init.headers.authorization, `Bearer ${FAKE_KEY}`)
  assert.equal(JSON.parse(chat.init.body).stream, true)
  assert.throws(() => buildStreamRequest('chat', { origin: 'https://other.example', apiKey: FAKE_KEY }))
  assert.throws(() => buildStreamRequest('nope', { apiKey: FAKE_KEY }))
  assert.throws(() => buildStreamRequest('chat', { apiKey: '' }))
})

test('formatProbeRow prints protocol, status, latency and ok, plus redacted failure diagnostics', () => {
  assert.equal(formatProbeRow({ protocol: 'chat', status: 200, firstTokenMs: 42, ok: true }), 'protocol=chat status=200 first_token_ms=42 ok=true')
  const failure = { protocol: 'gemini', status: 500, statusText: 'Internal Server Error', body: 'upstream said no', firstTokenMs: null, ok: false, reason: 'status' }
  assert.equal(formatProbeRow(failure), `protocol=gemini status=500 first_token_ms=none ok=false diagnostics=${JSON.stringify(failure)}`)
  // The real HTTP status/reason/body stay reviewable instead of collapsing into one fixed short code.
  assert.ok(formatProbeRow(failure).includes('"reason":"status"'))
  assert.ok(formatProbeRow(failure).includes('"body":"upstream said no"'))
})

test('G01 passes on four healthy protocols, records status/latency only and never leaks the key', async () => {
  const saved = process.env.OCT_API_KEY, savedFetch = globalThis.fetch
  process.env.OCT_API_KEY = FAKE_KEY
  const receipts = [], terminalArgs = []
  globalThis.fetch = async url => ({ status: 200, body: sseBody([firstContentLine(url)]) })
  try {
    await G01({ options: {}, secrets: [], gatewayFailed: false,
      receipt: async (name, data) => receipts.push({ name, data }),
      terminalCommand: async (command, args) => { terminalArgs.push(args); return { logPath: 'log' } },
      terminalScreenshot: async () => {} })
  } finally { globalThis.fetch = savedFetch; if (saved !== undefined) process.env.OCT_API_KEY = saved; else delete process.env.OCT_API_KEY }
  assert.equal(receipts[0].name, 'gateway-first-token')
  assert.ok(receipts[0].data.every(row => row.status === 200 && row.ok === true && row.firstTokenMs >= 0))
  const rendered = JSON.stringify(terminalArgs[0])
  assert.equal(rendered.includes(FAKE_KEY), false, 'the key must never reach terminal arguments')
  assert.ok(terminalArgs[0].slice(2).every(line => /^protocol=(chat|responses|messages|gemini) status=200 first_token_ms=\d+ ok=true$/.test(line)),
    'terminal lines carry only protocol/status/latency/ok')
})

test('G01 fails the case, flags gatewayFailed and does not fall back when any protocol is unhealthy', async () => {
  const saved = process.env.OCT_API_KEY, savedFetch = globalThis.fetch
  process.env.OCT_API_KEY = FAKE_KEY
  const c = { options: {}, secrets: [], gatewayFailed: false, receipt: async () => {}, terminalCommand: async () => ({ logPath: 'log' }), terminalScreenshot: async () => {} }
  globalThis.fetch = async url => new URL(url).pathname.endsWith('/responses') ? { status: 503, body: sseBody([]) } : { status: 200, body: sseBody([firstContentLine(url)]) }
  try {
    await assert.rejects(G01(c), /no gateway or model fallback/)
    assert.equal(c.gatewayFailed, true)
  } finally { globalThis.fetch = savedFetch; if (saved !== undefined) process.env.OCT_API_KEY = saved; else delete process.env.OCT_API_KEY }
})

test('gatewayFailed is set before terminal evidence: a blocked recorder must not clear the flag for later real-model cases', async () => {
  const saved = process.env.OCT_API_KEY, savedFetch = globalThis.fetch
  process.env.OCT_API_KEY = FAKE_KEY
  const c = { options: {}, secrets: [], gatewayFailed: false, receipt: async () => {},
    terminalCommand: async () => { throw Object.assign(Error('recorder unavailable'), { blocked: true }) },
    terminalScreenshot: async () => {} }
  globalThis.fetch = async url => new URL(url).pathname.endsWith('/responses') ? { status: 503, body: sseBody([]) } : { status: 200, body: sseBody([firstContentLine(url)]) }
  try {
    await assert.rejects(G01(c), error => error.blocked === true, 'the blocked recorder surfaces as the rejection')
    assert.equal(c.gatewayFailed, true, 'the flag must already be set before the terminal step')
  } finally { globalThis.fetch = savedFetch; if (saved !== undefined) process.env.OCT_API_KEY = saved; else delete process.env.OCT_API_KEY }
})
