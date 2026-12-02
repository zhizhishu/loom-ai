// Strictly local protocol verifier for the Octopus gateway that cospan targets.
//
// What this proves: the four HTTP surfaces cospan relies on — `openai-completions`
// (`/v1/chat/completions`), `openai-responses` (`/v1/responses`), `anthropic-messages`
// (`/v1/messages`) and the model listing (`/v1/models`) — answer for the one model the
// product selects by default (`deepseek-v4.1-flash`). These are HTTP protocol checks.
// They are NOT a real CLI run, not a Pi/DSH/Codex session and not a model quality test.
//
// Three modes, and no fourth:
// * no flag               -> refuse (exit 2). No file is read, no socket is opened.
// * `--self-test`         -> owned loopback HTTP server (`127.0.0.1:0`) with an invented
//                            credential and synthetic answers shaped like each surface.
//                            No file is read, so an ambient credential cannot be used.
// * `--live --env-file X` -> the exact HTTPS origin `https://oct.agent-ai.vip`, the
//                            credential read from that one file only, 15 s per request,
//                            redirects refused and never followed.
//
// One Node-cli detail is load-bearing: `--env-file` is also a Node option (Node >= 20.6).
// With an existing file Node merely preloads it (this script still never reads
// `process.env`); with a *missing* file Node aborts first with its own error and exit 9,
// so this refusal never runs. Put `--` before the flag to keep the argument for this
// script alone — `node scripts/verify-cospan-octopus-local.mjs --live -- --env-file X` —
// which is the form that exercises the missing-file refusal below.
//
// Destination policy (every request, both the live and the self-test route):
// * the origin must equal the mode's documented origin exactly — no other host, port,
//   scheme, path, query or fragment is accepted;
// * a URL carrying credentials (`https://user:pass@host`) is rejected before dialing;
// * `redirect: 'manual'` plus an explicit 3xx check; a redirect is a failure, never a
//   second request.
//
// Output contract: one line per protocol holding only `protocol`, `status`, `latency_ms`,
// `ok`, `reason` and the verified model, plus one `summary` line. Provider bodies,
// provider error text, prompts, request/response headers and the credential are never
// printed. `reason` is always this file's own code: unrecognised values degrade to
// `unknown`, so text received from the network cannot reach stdout. Refusals print a
// code only (never the env-file path, never a traceback) and use exit code 2.
//
// Run: node scripts/verify-cospan-octopus-local.mjs --self-test
// Test: node --test scripts/lib/verify-cospan-octopus-local.test.mjs

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

/** The only destination real mode may dial. Kept as an origin, so paths are added below. */
export const LIVE_ORIGIN = 'https://oct.agent-ai.vip'
/** The model cospan and the LOOM defaults select; the listing must contain exactly this id. */
export const TARGET_MODEL = 'deepseek-v4.1-flash'
/** Per-request budget in real and synthetic mode. */
export const REQUEST_TIMEOUT_MS = 15_000
/** Hard cap on a response body this verifier is willing to parse. */
export const MAX_BODY_BYTES = 64 * 1024
/** Tiny prompt: a protocol check must not become a model call. */
export const PROBE_PROMPT = 'ping'
/** Invented credential for `--self-test`; never a real provider secret. */
export const SELF_TEST_CREDENTIAL = 'invented-self-test-credential'
/** Env-file variables that may carry the real credential; nothing else is honoured. */
export const API_KEY_VARIABLES = Object.freeze(['OCT_API_KEY', 'OCTOPUS_API_KEY'])

export const PROTOCOLS = Object.freeze(['chat', 'responses', 'messages', 'models'])
export const REQUEST_PATHS = Object.freeze({
  chat: '/v1/chat/completions',
  responses: '/v1/responses',
  messages: '/v1/messages',
  models: '/v1/models'
})
/** Every failure reason is one of these; anything else prints as `unknown`. */
export const REASONS = Object.freeze([
  'ok',
  'body_too_large',
  'json',
  'model_mismatch',
  'model_missing',
  'network',
  'redirect',
  'refused',
  'shape',
  'status',
  'timeout',
  'unknown_protocol',
  'url_credentials'
])
/** Refusal codes the CLI may print. A refusal never carries provider or file content. */
export const REFUSAL_CODES = Object.freeze([
  'ambiguous_mode',
  'confirmation_required',
  'credential_missing',
  'env_file_missing',
  'env_file_required',
  'env_file_unreadable',
  'env_file_without_live',
  'origin_credentials',
  'origin_invalid',
  'origin_mismatch',
  'origin_not_https',
  'origin_not_loopback',
  'origin_path',
  'origin_query',
  'unknown_argument'
])
export const EXIT = Object.freeze({ ok: 0, failed: 1, refused: 2 })

/** Token budgets stay tiny on purpose: this is a shape check, not a completion. */
const MAX_TOKEN_BUDGET = 16
/** The synthetic server refuses anything larger than this, so a probe cannot grow teeth. */
const SYNTHETIC_REQUEST_LIMIT = 8 * 1024
const ANTHROPIC_VERSION = '2023-06-01'

const USAGE = Object.freeze([
  'usage: node scripts/verify-cospan-octopus-local.mjs --self-test',
  '       node scripts/verify-cospan-octopus-local.mjs --live --env-file <path>',
  '       node scripts/verify-cospan-octopus-local.mjs --live -- --env-file <path>',
  'no flag refuses: real mode is opt-in and reads one explicitly named env file.',
  'Node also owns --env-file: a missing file aborts Node (exit 9) unless `--` precedes it.'
])
const REFUSAL_HINT = 'hint: --self-test runs an owned loopback synthetic server; --live needs --env-file.'

/** A control-flow refusal carrying one of this file's own codes, never a message. */
export class Refusal extends Error {
  constructor (code) {
    super(String(code))
    this.name = 'Refusal'
    this.code = String(code)
  }
}

/** The origin a refusal or a failure may name. */
function asRefusalCode (error) {
  return error instanceof Refusal && REFUSAL_CODES.includes(error.code) ? error.code : 'refused'
}

export function refusalLine (error) {
  return `refused reason=${asRefusalCode(error)}`
}

/**
 * Origin policy for real mode: exact HTTPS origin, no credentials, no port, no path
 * beyond the documented gateway, no query and no fragment.
 */
export function resolveLiveOrigin (input = LIVE_ORIGIN) {
  let url
  try {
    url = new URL(String(input))
  } catch {
    throw new Refusal('origin_invalid')
  }
  if (url.username !== '' || url.password !== '') throw new Refusal('origin_credentials')
  if (url.protocol !== 'https:') throw new Refusal('origin_not_https')
  if (url.origin !== LIVE_ORIGIN) throw new Refusal('origin_mismatch')
  if (url.search !== '' || url.hash !== '') throw new Refusal('origin_query')
  if (!['', '/', '/v1', '/v1/'].includes(url.pathname)) throw new Refusal('origin_path')
  return LIVE_ORIGIN
}

/** Origin policy for `--self-test`: an owned loopback HTTP server, nothing else. */
export function resolveLoopbackOrigin (input) {
  let url
  try {
    url = new URL(String(input))
  } catch {
    throw new Refusal('origin_invalid')
  }
  if (url.username !== '' || url.password !== '') throw new Refusal('origin_credentials')
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Refusal('origin_not_loopback')
  if (!/^[0-9]{1,5}$/u.test(url.port)) throw new Refusal('origin_invalid')
  if (!['', '/'].includes(url.pathname)) throw new Refusal('origin_path')
  if (url.search !== '' || url.hash !== '') throw new Refusal('origin_query')
  return `http://127.0.0.1:${url.port}`
}

/** One request URL, re-checked against its origin so no path can escape the destination. */
function requestUrl (origin, path) {
  let base
  try {
    base = new URL(String(origin))
  } catch {
    throw new Refusal('origin_invalid')
  }
  if (base.username !== '' || base.password !== '') throw new Refusal('url_credentials')
  let url
  try {
    url = new URL(path, base)
  } catch {
    throw new Refusal('origin_invalid')
  }
  if (url.username !== '' || url.password !== '') throw new Refusal('url_credentials')
  if (url.origin !== base.origin) throw new Refusal('origin_mismatch')
  if (url.pathname !== path) throw new Refusal('origin_path')
  return url
}

/**
 * The exact four requests. Credentials travel only in the header each protocol documents
 * (`Authorization: Bearer` for the OpenAI-shaped surfaces, `x-api-key` for messages), and
 * every body is bounded by `MAX_TOKEN_BUDGET` and a one-word prompt.
 */
export function buildRequest (protocol, { origin, apiKey, model = TARGET_MODEL } = {}) {
  if (!PROTOCOLS.includes(protocol)) throw new Refusal('unknown_protocol')
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new Refusal('credential_missing')
  if (typeof model !== 'string' || model.length === 0) throw new Refusal('model_missing')
  const url = requestUrl(origin, REQUEST_PATHS[protocol])
  const accept = 'application/json'
  if (protocol === 'models') {
    return {
      url,
      init: { method: 'GET', headers: { accept, authorization: `Bearer ${apiKey}` } }
    }
  }
  if (protocol === 'messages') {
    return {
      url,
      init: {
        method: 'POST',
        headers: {
          accept,
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION
        },
        body: JSON.stringify({
          model,
          max_tokens: MAX_TOKEN_BUDGET,
          stream: false,
          messages: [{ role: 'user', content: PROBE_PROMPT }]
        })
      }
    }
  }
  const payload = protocol === 'chat'
    ? {
        model,
        max_tokens: MAX_TOKEN_BUDGET,
        stream: false,
        messages: [{ role: 'user', content: PROBE_PROMPT }]
      }
    : {
        model,
        max_output_tokens: MAX_TOKEN_BUDGET,
        stream: false,
        input: PROBE_PROMPT
      }
  return {
    url,
    init: {
      method: 'POST',
      headers: { accept, 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload)
    }
  }
}

/**
 * Read at most `maxBodyBytes` of a response and parse it. The declared length is only a
 * fast path; the streaming count is what enforces the bound.
 */
async function readBoundedJson (response, maxBodyBytes) {
  const headers = response?.headers
  const declared = headers && typeof headers.get === 'function' ? Number(headers.get('content-length')) : Number.NaN
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    try {
      await response.body?.cancel()
    } catch { /* the transport is already gone */ }
    throw new Refusal('body_too_large')
  }
  const stream = response?.body ?? null
  if (stream === null) throw new Refusal('json')
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || typeof value.byteLength !== 'number') continue
      total += value.byteLength
      if (total > maxBodyBytes) throw new Refusal('body_too_large')
      chunks.push(Buffer.from(value))
    }
  } finally {
    try {
      await reader.cancel()
    } catch { /* the stream already finished or was aborted */ }
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text === '') throw new Refusal('json')
  try {
    return JSON.parse(text)
  } catch {
    throw new Refusal('json')
  }
}

/**
 * Shape check per protocol. Returns the model the provider reported (or the listed model
 * for `/v1/models`) and throws one of this file's codes otherwise. Only booleans are read
 * out of the body — content itself is never returned to the caller or printed.
 */
export function verifyResponse (protocol, body, { model = TARGET_MODEL } = {}) {
  if (protocol === 'models') {
    if (!Array.isArray(body?.data)) throw new Refusal('shape')
    if (!body.data.some(entry => entry?.id === TARGET_MODEL)) throw new Refusal('model_missing')
    return TARGET_MODEL
  }
  const reported = typeof body?.model === 'string' ? body.model : null
  if (protocol === 'chat') {
    const choice = Array.isArray(body?.choices) ? body.choices[0] : null
    const content = choice?.message?.content ?? choice?.text
    if (reported === null || typeof content !== 'string' || content.length === 0) throw new Refusal('shape')
  } else if (protocol === 'responses') {
    const output = Array.isArray(body?.output) ? body.output : []
    const text = typeof body?.output_text === 'string' ? body.output_text : ''
    if (reported === null || (output.length === 0 && text.length === 0)) throw new Refusal('shape')
  } else if (protocol === 'messages') {
    const content = Array.isArray(body?.content) ? body.content : []
    if (reported === null || body?.type !== 'message' || content.length === 0) throw new Refusal('shape')
  } else {
    throw new Refusal('unknown_protocol')
  }
  if (reported !== model) throw new Refusal('model_mismatch')
  return reported
}

/** Map a thrown value onto a whitelisted reason without ever reading its message. */
function classifyFailure (error) {
  if (error instanceof Refusal) return REASONS.includes(error.code) ? error.code : 'refused'
  const name = String(error?.name ?? '')
  const causeName = String(error?.cause?.name ?? '')
  if (name === 'TimeoutError' || name === 'AbortError' || causeName === 'TimeoutError' || causeName === 'AbortError') return 'timeout'
  return 'network'
}

/**
 * Run the four checks sequentially against one origin. Never throws: each failure becomes
 * a result row with one of this file's reason codes, so callers can print safely.
 */
export async function runProtocolChecks ({
  origin,
  originMode = 'live',
  apiKey,
  model = TARGET_MODEL,
  protocols = PROTOCOLS,
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBodyBytes = MAX_BODY_BYTES,
  clock = () => performance.now()
} = {}) {
  if (!['live', 'loopback'].includes(originMode)) throw new Refusal('origin_invalid')
  const validatedOrigin = originMode === 'loopback' ? resolveLoopbackOrigin(origin) : resolveLiveOrigin(origin)
  const results = []
  for (const protocol of protocols) {
    const startedAt = clock()
    let status = null
    let reason = 'ok'
    let verifiedModel = ''
    try {
      const { url, init } = buildRequest(protocol, { origin: validatedOrigin, apiKey, model })
      const response = await fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      })
      status = Number.isInteger(response?.status) ? response.status : null
      if (response?.type === 'opaqueredirect' || status === 0) throw new Refusal('redirect')
      if (status === null) throw new Refusal('network')
      if (status >= 300 && status < 400) throw new Refusal('redirect')
      if (status < 200 || status >= 300) throw new Refusal('status')
      verifiedModel = verifyResponse(protocol, await readBoundedJson(response, maxBodyBytes), { model })
    } catch (error) {
      reason = classifyFailure(error)
      verifiedModel = ''
    }
    results.push({
      protocol: PROTOCOLS.includes(protocol) ? protocol : 'unknown',
      status,
      latencyMs: Math.max(0, Math.round(clock() - startedAt)),
      ok: reason === 'ok',
      reason,
      verifiedModel: reason === 'ok' ? verifiedModel : ''
    })
  }
  return results
}

/**
 * The only line format this tool prints per protocol. Every field is re-derived from a
 * closed set, so an unexpected value from the network degrades instead of passing through.
 */
export function formatResultLine (result) {
  const protocol = PROTOCOLS.includes(result?.protocol) ? result.protocol : 'unknown'
  const status = Number.isInteger(result?.status) && result.status >= 100 && result.status <= 599 ? result.status : 'none'
  const latencyMs = Number.isInteger(result?.latencyMs) && result.latencyMs >= 0 ? result.latencyMs : 0
  const ok = result?.ok === true
  const reason = REASONS.includes(result?.reason) ? result.reason : 'unknown'
  const fields = [`protocol=${protocol}`, `status=${status}`, `latency_ms=${latencyMs}`, `ok=${ok}`, `reason=${reason}`]
  if (ok && result?.verifiedModel === TARGET_MODEL) fields.push(`verified_model=${TARGET_MODEL}`)
  return fields.join(' ')
}

export function summaryLine (results) {
  const rows = Array.isArray(results) ? results : []
  const ok = rows.filter(row => row?.ok === true).length
  return `summary protocols=${rows.length} ok=${ok} failed=${rows.length - ok}`
}

/**
 * Parse one explicitly named env file. Only `KEY=VALUE` lines are read, only
 * `API_KEY_VARIABLES` are honoured, quotes are stripped, nothing is expanded and the
 * value never appears in an error.
 */
export function readCredentialFromEnvText (text) {
  const values = new Map()
  for (const rawLine of String(text ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const name = line.slice(0, separator).trim()
    let value = line.slice(separator + 1).trim()
    if (value.length >= 2) {
      const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
      if (quoted) value = value.slice(1, -1)
    }
    values.set(name, value)
  }
  for (const name of API_KEY_VARIABLES) {
    const value = values.get(name)
    if (typeof value === 'string' && value.length > 0) return value
  }
  throw new Refusal('credential_missing')
}

/** Read the credential from the one file `--env-file` named. No default path exists. */
export async function readCredentialFromFile (file, { readTextFile = readFile, fileExists = existsSync } = {}) {
  if (typeof file !== 'string' || file.trim() === '') throw new Refusal('env_file_required')
  if (fileExists(file) !== true) throw new Refusal('env_file_missing')
  let text
  try {
    text = await readTextFile(file, 'utf8')
  } catch {
    throw new Refusal('env_file_unreadable')
  }
  return readCredentialFromEnvText(text)
}

/**
 * Argument parsing. The default answer to everything is a refusal: real mode is opt-in,
 * and `--env-file` is meaningless (and therefore refused) outside `--live`.
 */
export function parseArguments (argv) {
  const args = Array.isArray(argv) ? argv.map(value => String(value)) : []
  let selfTest = false
  let live = false
  let envFile = null
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--self-test') {
      selfTest = true
    } else if (argument === '--live') {
      live = true
    } else if (argument === '--') {
      // End-of-options marker. Present so a caller can keep `--env-file` away from Node's
      // own identical option; it carries no meaning of its own here.
      continue
    } else if (argument === '--help' || argument === '-h') {
      return { mode: 'help' }
    } else if (argument === '--env-file') {
      const next = args[index + 1]
      if (typeof next !== 'string' || next === '' || next.startsWith('--')) throw new Refusal('env_file_required')
      envFile = next
      index += 1
    } else if (argument.startsWith('--env-file=')) {
      const inline = argument.slice('--env-file='.length)
      if (inline === '' || inline.startsWith('--')) throw new Refusal('env_file_required')
      envFile = inline
    } else {
      throw new Refusal('unknown_argument')
    }
  }
  if (selfTest && live) throw new Refusal('ambiguous_mode')
  if (selfTest) {
    if (envFile !== null) throw new Refusal('env_file_without_live')
    return { mode: 'self-test' }
  }
  if (live) {
    if (envFile === null) throw new Refusal('env_file_required')
    return { mode: 'live', envFile }
  }
  throw new Refusal('confirmation_required')
}

/** Collect a request body with a hard cap; the synthetic server must stay bounded too. */
function collectBody (request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    request.on('error', reject)
    request.on('data', chunk => {
      total += chunk.length
      if (total > limit) {
        reject(new Refusal('body_too_large'))
        request.destroy()
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/**
 * The owned loopback server used by `--self-test`. It validates the request it receives
 * (credential placement, model, tiny budgets, one-word prompt) and answers with the
 * documented shape for each surface. It never echoes a credential back.
 */
export async function startSyntheticServer ({ credential = SELF_TEST_CREDENTIAL, model = TARGET_MODEL } = {}) {
  const seen = []
  const server = createServer((request, response) => {
    const send = (status, payload = null) => {
      const body = payload === null ? '' : JSON.stringify(payload)
      response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      })
      response.end(body)
    }
    const route = async () => {
      let path = '/'
      try {
        path = new URL(String(request.url ?? '/'), 'http://127.0.0.1').pathname
      } catch {
        return send(400)
      }
      const method = String(request.method ?? '').toUpperCase()
      seen.push({ method, path })
      const authorization = request.headers.authorization
      const apiKey = request.headers['x-api-key']
      if (!Object.values(REQUEST_PATHS).includes(path)) return send(404)
      const expectedMethod = path === REQUEST_PATHS.models ? 'GET' : 'POST'
      if (method !== expectedMethod) return send(405)
      if (path === REQUEST_PATHS.models) {
        if (authorization !== `Bearer ${credential}`) return send(401)
        return send(200, { object: 'list', data: [{ id: model, object: 'model' }] })
      }
      if (path === REQUEST_PATHS.messages) {
        if (apiKey !== credential || typeof request.headers['anthropic-version'] !== 'string') return send(401)
      } else if (authorization !== `Bearer ${credential}`) {
        return send(401)
      }
      let payload = null
      try {
        payload = JSON.parse(await collectBody(request, SYNTHETIC_REQUEST_LIMIT))
      } catch {
        return send(400)
      }
      if (payload === null || payload.model !== model || payload.stream !== false) return send(400)
      const budget = payload.max_tokens ?? payload.max_output_tokens
      if (!Number.isInteger(budget) || budget < 1 || budget > MAX_TOKEN_BUDGET) return send(400)
      const prompt = path === REQUEST_PATHS.responses
        ? payload.input
        : payload.messages?.[0]?.content
      if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > 64) return send(400)
      if (path === REQUEST_PATHS.chat) {
        return send(200, {
          id: 'chatcmpl-selftest',
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }]
        })
      }
      if (path === REQUEST_PATHS.responses) {
        return send(200, {
          id: 'resp-selftest',
          object: 'response',
          model,
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }],
          output_text: 'pong'
        })
      }
      return send(200, {
        id: 'msg-selftest',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'pong' }],
        stop_reason: 'end_turn'
      })
    }
    route().catch(() => {
      try {
        send(500)
      } catch { /* the socket is already closed */ }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const origin = `http://127.0.0.1:${address.port}`
  return {
    origin,
    port: address.port,
    seen,
    async close () {
      server.closeAllConnections?.()
      await new Promise(done => server.close(done))
    }
  }
}

async function runSelfTest ({ write, fetchImpl }) {
  const server = await startSyntheticServer()
  try {
    const origin = resolveLoopbackOrigin(server.origin)
    write('scope=http_protocol_only_not_native_cli')
    const results = await runProtocolChecks({ origin, originMode: 'loopback', apiKey: SELF_TEST_CREDENTIAL, fetchImpl })
    for (const result of results) write(formatResultLine(result))
    write(summaryLine(results))
    return results.every(result => result.ok) ? EXIT.ok : EXIT.failed
  } finally {
    await server.close()
  }
}

async function runLive ({ write, envFile, fetchImpl }) {
  let origin
  let apiKey
  try {
    origin = resolveLiveOrigin(LIVE_ORIGIN)
    apiKey = await readCredentialFromFile(envFile)
  } catch (error) {
    write(refusalLine(error))
    return EXIT.refused
  }
  write('scope=http_protocol_only_not_native_cli')
  const results = await runProtocolChecks({ origin, originMode: 'live', apiKey, fetchImpl })
  for (const result of results) write(formatResultLine(result))
  write(summaryLine(results))
  return results.every(result => result.ok) ? EXIT.ok : EXIT.failed
}

/** CLI entry point. Resolves to an exit code and never throws for user input. */
export async function main (argv, { stdout = process.stdout, fetchImpl = globalThis.fetch } = {}) {
  const write = line => { stdout.write(`${line}\n`) }
  let plan
  try {
    plan = parseArguments(argv)
  } catch (error) {
    write(refusalLine(error))
    write(REFUSAL_HINT)
    return EXIT.refused
  }
  if (plan.mode === 'help') {
    for (const line of USAGE) write(line)
    return EXIT.ok
  }
  if (plan.mode === 'self-test') return runSelfTest({ write, fetchImpl })
  return runLive({ write, envFile: plan.envFile, fetchImpl })
}

/** True only when this file is the Node entry point, so importing it never runs a check. */
export function isDirectInvocation (argv = process.argv, moduleUrl = import.meta.url) {
  const entry = argv?.[1]
  if (typeof entry !== 'string' || entry === '') return false
  try {
    return pathToFileURL(entry).href === moduleUrl
  } catch {
    return false
  }
}

if (isDirectInvocation()) {
  process.exitCode = await main(process.argv.slice(2))
}
