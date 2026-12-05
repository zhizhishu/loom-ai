// Wave3 evidence diagnostics: exact-value redaction and structured error capture.
//
// Contract (imported by run-all and the segment modules):
//   redactText(text, secrets=[])          -> string with supplied secret VALUES replaced
//   redactValue(value, secrets=[])        -> JSON-safe deep clone with the same replacement
//   errorDetails(error, secrets=[])       -> JSON-safe name/message/stack/cause/status/exit facts
//   environmentSecrets(env=process.env)   -> values of genuinely sensitive environment names
//
// Rules:
// - Only values the caller already knows to be secret are replaced. Nothing is guessed from
//   data shape (no "looks like a key" heuristics), so `*_BASE_URL`, endpoints, paths and
//   switches are never redacted just because they are configuration.
// - Every function is total: hostile input, cycles, BigInt, getters that throw and enormous
//   stacks must never escape as an exception, because a diagnostics failure must not turn a
//   real acceptance failure into a crash without evidence.
// - Nothing here writes files or logs. Callers persist the returned values.
const REDACTED = '[REDACTED]'
const MAX_SECRETS = 256
// Error stacks are retained in full.
const MAX_DEPTH = 8

// A name is sensitive when it names a credential. Endpoints, switches, identifiers and
// locations are configuration: `ANTHROPIC_BASE_URL`/`LOOM_GITHUB_OAUTH_BASE_URL` are never
// secrets, and neither is `LOOM_CLAUDE_RUNTIME_ENABLED=1`.
const SENSITIVE_NAME = /(API[_-]?KEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|SESSION)/i
const NON_SECRET_SUFFIX = /(_BASE_?URL|_URL|_URI|_HOST|_PORT|_DIR|_PATH|_ROOT|_HOME|_MODE|_ENABLED|_DISABLED|_ID|_LOGIN|_USER|_USERNAME|_NAME|_FILE|_TITLE|_LABEL|_TIMEOUT|_TIMEOUT_MS|_INTERVAL|_INTERVAL_MS|_LIMIT|_COUNT|_SIZE|_BYTES)$/i
const NON_SECRET_VALUE = /^(true|false|0|1|yes|no|on|off|none|null|undefined)$/i
const ENDPOINT_VALUE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i

/** True when an environment NAME denotes credential material. Exported so segment modules
 * (cases-c envPassthrough) can reuse exactly the same rule instead of re-implementing it. */
export function isSensitiveEnvName(name) {
  if (typeof name !== 'string' || !name) return false
  if (/(^|_)BASE_?URL$/i.test(name)) return false
  if (NON_SECRET_SUFFIX.test(name)) return false
  return SENSITIVE_NAME.test(name)
}

function normalizeSecrets(secrets) {
  if (!Array.isArray(secrets)) return []
  const values = new Set()
  for (const value of secrets) {
    if (typeof value !== 'string' || !value) continue
    values.add(value)
    if (values.size >= MAX_SECRETS) break
  }
  // Longest first: a secret that contains another secret is fully replaced first.
  return [...values].sort((a, b) => b.length - a.length)
}

function replaceValues(text, values) {
  let result = text
  for (const value of values) if (result.includes(value)) result = result.split(value).join(REDACTED)
  return result
}

/** Replace only supplied secret values; never guess. Non-strings are stringified, nullish is ''. */
export function redactText(text, secrets = []) {
  const source = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)
  const values = normalizeSecrets(secrets)
  if (!values.length || !source) return source
  try { return replaceValues(source, values) } catch { return '' }
}

/** Deep, JSON-safe clone with supplied secret values replaced in both keys and string values.
 * Errors become structured details, cycles and depth overruns become fixed markers, and binary
 * data is reduced to {type,length} so a video buffer never lands in a receipt. */
export function redactValue(value, secrets = []) {
  return describeValue(value, normalizeSecrets(secrets), 0, new WeakSet())
}

function describeValue(value, secrets, depth, seen) {
  try {
    if (value === null) return null
    const type = typeof value
    if (type === 'string') return replaceValues(value, secrets)
    if (type === 'number') return Number.isFinite(value) ? value : String(value)
    if (type === 'boolean') return value
    if (type === 'bigint') return value.toString()
    if (type === 'undefined') return null
    if (type === 'symbol') return '[symbol]'
    if (type === 'function') return '[function]'
    if (depth >= MAX_DEPTH) return '[max-depth]'
    if (seen.has(value)) return '[circular]'
    if (value instanceof Error) return describeError(value, secrets, depth + 1, seen)
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : '[invalid-date]'
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { type: 'Buffer', length: value.length }
    seen.add(value)
    try {
      if (Array.isArray(value)) return value.map(item => describeValue(item, secrets, depth + 1, seen))
      if (value instanceof Map) return { type: 'Map', size: value.size }
      if (value instanceof Set) return { type: 'Set', size: value.size }
      const result = {}
      for (const [key, item] of Object.entries(value)) {
        result[replaceValues(key, secrets)] = describeValue(item, secrets, depth + 1, seen)
      }
      return result
    } finally {
      // Drop the marker so shared references serialize fully; only true cycles collapse.
      seen.delete(value)
    }
  } catch { return '[unserializable]' }
}

/** Structured, redacted facts for one thrown value: name/message/stack/cause plus HTTP status,
 * process exit code and signal when the error actually carries them. Own enumerable fields are
 * kept (redacted) so a product error code or an evidence path is still reviewable. */
export function errorDetails(error, secrets = []) {
  const values = normalizeSecrets(secrets)
  try { return describeError(error, values, 0, new WeakSet()) } catch { return { name: 'Error', message: '' } }
}

function describeError(error, secrets, depth, seen) {
  const details = {}
  if (error === undefined || error === null) return { name: 'Unknown', message: '' }
  if (typeof error !== 'object' && typeof error !== 'function') return { name: 'NonError', message: replaceValues(String(error), secrets) }
  if (seen.has(error) || depth >= MAX_DEPTH) return { name: 'CircularError', message: '[circular]' }
  seen.add(error)
  const text = value => typeof value === 'string' ? replaceValues(value, secrets) : value
  try {
    const name = typeof error.name === 'string' && error.name ? error.name : error.constructor?.name
    if (typeof name === 'string' && name) details.name = text(name)
    if (typeof error.message === 'string') details.message = text(error.message)
    else if (error.message !== undefined) details.message = text(String(error.message))
    if (typeof error.stack === 'string' && error.stack) details.stack = text(error.stack)
    // HTTP / process / signal facts, only when the object actually carries them.
    for (const key of ['status', 'statusCode', 'httpStatus', 'statusText', 'exitCode', 'signal', 'errno', 'syscall']) {
      const value = error[key]
      if (typeof value === 'number' && Number.isFinite(value)) details[key] = value
      else if (typeof value === 'string' && value) details[key] = text(value)
    }
    if (typeof error.code === 'number' && Number.isInteger(error.code)) details.exitCode = error.code
    else if (typeof error.code === 'string' && error.code) details.code = text(error.code)
    if (error.response && typeof error.response === 'object') {
      const response = {}
      for (const key of ['status', 'statusCode', 'statusText']) {
        const value = error.response[key]
        if (typeof value === 'number' && Number.isFinite(value)) response[key] = value
        else if (typeof value === 'string' && value) response[key] = text(value)
      }
      if (Object.keys(response).length) details.response = response
    }
    for (const key of ['blocked', 'unsupported']) if (error[key] === true) details[key] = true
    if (error.cause !== undefined) details.cause = describeValue(error.cause, secrets, depth + 1, seen)
    const handled = new Set(['name', 'message', 'stack', 'cause', 'status', 'statusCode', 'httpStatus', 'statusText',
      'exitCode', 'signal', 'errno', 'syscall', 'code', 'response', 'blocked', 'unsupported'])
    for (const [key, value] of Object.entries(error)) {
      if (handled.has(key)) continue
      details[replaceValues(key, secrets)] = describeValue(value, secrets, depth + 1, seen)
    }
    if (!details.name) details.name = 'Error'
    if (details.message === undefined) details.message = ''
    return details
  } finally { seen.delete(error) }
}

/** Values of genuinely sensitive environment names. `*_BASE_URL` and other endpoint/switch
 * names are configuration, never credentials, so they are excluded before the value is read.
 * Returns de-duplicated VALUES only, ready for `c.secrets.push(...environmentSecrets())`. */
export function environmentSecrets(env = process.env) {
  const values = new Set()
  if (!env || typeof env !== 'object') return []
  for (const [name, raw] of Object.entries(env)) {
    if (!isSensitiveEnvName(name)) continue
    if (typeof raw !== 'string' && typeof raw !== 'number') continue
    const value = typeof raw === 'string' ? raw : String(raw)
    const trimmed = value.trim()
    if (trimmed.length < 8 || NON_SECRET_VALUE.test(trimmed)) continue
    if (ENDPOINT_VALUE.test(trimmed)) continue
    values.add(value)
    if (values.size >= MAX_SECRETS) break
  }
  return [...values]
}
