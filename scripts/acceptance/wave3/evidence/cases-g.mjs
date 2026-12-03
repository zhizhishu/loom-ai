// G01 — Octopus 网关四种协议首字探测（Chat / Responses / Anthropic / Gemini）。
// 固定 origin 与模型策略复用 scripts/verify-cospan-octopus-local.mjs（不引入其 --env-file 活体路径）。
// 密钥只从 process.env.OCT_API_KEY 读取，绝不进入 argv、查询串、日志、截图或回执；
// 首字 = 流式响应里第一段非空内容，测到即取消，不等整个响应结束。输出只含协议、HTTP 状态与首字耗时。
// 任一协议不通：本用例 fail、置 c.gatewayFailed=true，不换网关不换模型。
import assert from 'node:assert/strict'
import { LIVE_ORIGIN, TARGET_MODEL, resolveLiveOrigin } from '../../../verify-cospan-octopus-local.mjs'

export { LIVE_ORIGIN }

const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
// 每个用例入口守卫：无上下文/无 secrets 容器一律 blocked，绝不抛裸 TypeError 伪装成失败。
const guard = c => { if (!c || typeof c !== 'object' || !Array.isArray(c.secrets)) throw blocked('Evidence context c with a secrets[] array is required') }
export const PROTOCOLS = ['chat', 'responses', 'messages', 'gemini']
const ANTHROPIC_VERSION = '2023-06-01'
const MAX_TOKEN_BUDGET = 16
const PROBE_PROMPT = 'ping'

function gatewayUrl(origin, path, search = '') {
  const url = new URL(resolveLiveOrigin(origin)) // 固定 origin 策略沿用现有校验器
  url.pathname = path
  url.search = search
  return url
}

// 流式请求构造：密钥只进 header；探测体恒为 16 token 上限的一词提示。
export function buildStreamRequest(protocol, { origin = LIVE_ORIGIN, apiKey, model = TARGET_MODEL } = {}) {
  if (!PROTOCOLS.includes(protocol)) throw Error(`Unknown gateway protocol: ${protocol}`)
  if (typeof apiKey !== 'string' || !apiKey) throw Error('Gateway api key missing')
  if (typeof model !== 'string' || !model) throw Error('Gateway model missing')
  if (protocol === 'chat') return {
    url: gatewayUrl(origin, '/v1/chat/completions'),
    init: { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_tokens: MAX_TOKEN_BUDGET, stream: true, messages: [{ role: 'user', content: PROBE_PROMPT }] }) }
  }
  if (protocol === 'responses') return {
    url: gatewayUrl(origin, '/v1/responses'),
    init: { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_output_tokens: MAX_TOKEN_BUDGET, stream: true, input: PROBE_PROMPT }) }
  }
  if (protocol === 'messages') return {
    url: gatewayUrl(origin, '/v1/messages'),
    init: { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      body: JSON.stringify({ model, max_tokens: MAX_TOKEN_BUDGET, stream: true, messages: [{ role: 'user', content: PROBE_PROMPT }] }) }
  }
  return {
    url: gatewayUrl(origin, `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`, 'alt=sse'),
    init: { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents: [{ parts: [{ text: PROBE_PROMPT }] }], generationConfig: { maxOutputTokens: MAX_TOKEN_BUDGET } }) }
  }
}

function extractContent(protocol, event) {
  if (protocol === 'chat') return event?.choices?.[0]?.delta?.content ?? null
  if (protocol === 'responses') return event?.type === 'response.output_text.delta' && typeof event.delta === 'string' ? event.delta : null
  if (protocol === 'messages') return event?.type === 'content_block_delta' && typeof event.delta?.text === 'string' ? event.delta.text : null
  if (protocol === 'gemini') {
    const parts = event?.candidates?.[0]?.content?.parts
    const text = Array.isArray(parts) ? parts.map(part => typeof part?.text === 'string' ? part.text : '').join('') : ''
    return text.length ? text : null
  }
  return null
}

// 逐行提取 SSE 数据行内容；只处理完整行，未完整行由调用方保留。
function extractStreamedContent(protocol, line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (!payload || payload === '[DONE]') return null
  let event; try { event = JSON.parse(payload) } catch { return null }
  const content = extractContent(protocol, event)
  return typeof content === 'string' && content.length > 0 ? content : null
}

const cancelQuietly = async response => { try { await response?.body?.cancel?.() } catch { /* transport already gone */ } }
const classifyProbeError = error => {
  const name = String(error?.name ?? ''), cause = String(error?.cause?.name ?? '')
  return name === 'TimeoutError' || name === 'AbortError' || cause === 'TimeoutError' || cause === 'AbortError' ? 'timeout' : 'network'
}

// 首字探测：读取流直到第一段内容出现即取消。失败原因只用本文件固定码，绝不透传响应体文本。
export async function probeGateway(protocol, { origin = LIVE_ORIGIN, apiKey, model = TARGET_MODEL, fetchImpl = globalThis.fetch, timeoutMs = 30000, now = Date.now } = {}) {
  let request
  try { request = buildStreamRequest(protocol, { origin, apiKey, model }) }
  catch { return { protocol, status: null, firstTokenMs: null, ok: false, reason: 'request' } }
  const started = now()
  try {
    const response = await fetchImpl(request.url, { ...request.init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    const status = Number.isInteger(response?.status) ? response.status : null
    if (status === null) { await cancelQuietly(response); return { protocol, status, firstTokenMs: null, ok: false, reason: 'network' } }
    if (status >= 300 && status < 400) { await cancelQuietly(response); return { protocol, status, firstTokenMs: null, ok: false, reason: 'redirect' } }
    if (status !== 200) { await cancelQuietly(response); return { protocol, status, firstTokenMs: null, ok: false, reason: 'status' } }
    const reader = response.body?.getReader?.()
    if (!reader) return { protocol, status, firstTokenMs: null, ok: false, reason: 'no-stream' }
    const decoder = new TextDecoder()
    // 只保留未完整 SSE 行（64KiB 预算）：完整行即处理即丢，不整段重复解析，也不无界累积。
    const SSE_LINE_BUDGET = 64 * 1024
    let pending = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        if (pending.length > SSE_LINE_BUDGET) return { protocol, status, firstTokenMs: null, ok: false, reason: 'no-first-token' }
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (extractStreamedContent(protocol, line) !== null) {
            const firstTokenMs = Math.max(0, Math.round(now() - started))
            await reader.cancel().catch(() => {})
            return { protocol, status, firstTokenMs, ok: true, reason: 'ok' }
          }
        }
      }
      if (extractStreamedContent(protocol, pending) !== null) {
        const firstTokenMs = Math.max(0, Math.round(now() - started))
        await reader.cancel().catch(() => {})
        return { protocol, status, firstTokenMs, ok: true, reason: 'ok' }
      }
      return { protocol, status, firstTokenMs: null, ok: false, reason: 'no-first-token' }
    } finally { await reader.cancel().catch(() => {}) }
  } catch (error) {
    return { protocol, status: null, firstTokenMs: null, ok: false, reason: classifyProbeError(error) }
  }
}

// 终端展示行：只含协议、状态、首字耗时与 ok。回执另存固定码 reason，供排查。
export function formatProbeRow(result) {
  const status = Number.isInteger(result?.status) ? result.status : 'none'
  const ms = Number.isFinite(result?.firstTokenMs) && result.firstTokenMs !== null ? result.firstTokenMs : 'none'
  return `protocol=${result?.protocol ?? 'unknown'} status=${status} first_token_ms=${ms} ok=${result?.ok === true}`
}

export async function G01(c) {
  guard(c)
  const apiKey = process.env.OCT_API_KEY
  if (typeof apiKey !== 'string' || !apiKey) throw blocked('OCT_API_KEY missing from the runner environment; the gateway key is read from env only')
  if (!c.secrets.includes(apiKey)) c.secrets.push(apiKey)
  const timeoutMs = c.options?.gateway?.timeoutMs ?? 30000
  const results = []
  for (const protocol of PROTOCOLS) results.push(await probeGateway(protocol, { origin: LIVE_ORIGIN, apiKey, model: TARGET_MODEL, timeoutMs }))
  const failed = results.filter(result => !result.ok)
  // 先置标志：后拍 terminal/receipt 若因 recorder 缺失等抛 blocked，也绝不能让后段真模型 case 照跑。
  if (failed.length) c.gatewayFailed = true
  await c.receipt('gateway-first-token', results.map(({ protocol, status, firstTokenMs, ok, reason }) => ({ protocol, status, firstTokenMs, ok, reason })))
  const lines = results.map(formatProbeRow)
  const terminal = await c.terminalCommand(process.execPath, ['-e', `console.log(${JSON.stringify(lines.join('\n'))})`], 'GATEWAY-PROBE')
  await c.terminalScreenshot([terminal.logPath], 'gateway-first-token')
  if (failed.length) {
    assert.fail(`Gateway protocols failed: ${failed.map(result => result.protocol).join(', ')}; no gateway or model fallback is permitted`)
  }
}

export const casesG = { G01 }
