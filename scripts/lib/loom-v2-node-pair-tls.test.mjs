// E3-style Host simulation: the real node channel over a real TLS termination.
//
// What this file proves, and what it does not:
//   * It starts the production `rovai-host` binary as a child process on an isolated
//     data root, drives its real HTTP/WebSocket surface (`host.web.start`,
//     `/api/v1/login`, `/api/v1/nodes/pair`, `/api/v1/nodes/connect`,
//     `/api/v1/nodes/{id}/revoke`) and acts as the second machine with a hand written
//     WebSocket client, because the WHATWG WebSocket object exposes neither header control
//     (the `Host`/`Origin` the https channel is admitted on) nor the status of a refused
//     upgrade, which leg L1 has to observe.
//   * The TLS hop is real: a CA and a leaf certificate are generated with `openssl` at
//     run time inside the fixture's temporary directory and used only by this run. No
//     private key and no certificate is committed, cached or written into the repository.
//     Nothing is pre-baked either: a missing `openssl`, Host binary or run-time CA is a
//     failure of the run with a reason, never a skip.
//   * One process, one run, no re-exec and no process-wide trust store. Both TLS clients
//     in this file - `connectWebSocket` over `node:tls.connect` and `httpJson` over
//     `node:https.request` - hand the generated CA to their own connection, so
//     `NODE_EXTRA_CA_CERTS` is neither needed nor read. A secure client without that CA
//     refuses to connect.
//   * Fail closed in every direction. A missing prerequisite, a fixture that will not
//     start or a Host that ignores the TTL knob all fail the run with a reason, and no
//     leg carries a skip option. `LOOM_NODE_PAIR_TLS_REPORT` is printed only once all
//     nine legs recorded PASS; an incomplete run prints a different marker and fails the
//     `after` hook instead, so neither TAP `# fail 0` nor this report can stand in for a
//     leg that never ran - including a leg a `--test-name-pattern` filter dropped.
//   * Legs (one claim each, in order):
//       L0 loopback listener: eight character Base32 code, TTL 600, plaintext ws pair
//       L1 non-loopback listener: a direct plaintext ws channel is refused with
//          `node_channel_requires_https` on every authority this Host advertises,
//          including a raw-port dial that forges the public `Host`/`Origin`,
//          even though the socket is reachable
//       L2 the same channel through the wss proxy: pair -> paired -> hello -> welcome,
//          and `GET /nodes` reports the node online
//       L3 an unknown code -> `pairing_invalid`
//       L4 an expired code (TTL shortened by the documented test knob) -> `pairing_invalid`
//       L5 a redeemed code reused -> `pairing_invalid`
//       L6 after the failed-attempt budget the next valid code -> `pairing_rate_limited`
//          and it is not consumed
//       L7 a member token may not mint a code -> `node_pair_owner_only`
//       L8 revoke: the live socket is told `token_revoked` (or dropped), the old token
//          is refused on a fresh connection, and `GET /nodes` carries `revokedAt`
//   * No pairing code and no node token is printed, stored in the report or written to a
//     file: the report is built from counters and booleans, and its final gate refuses a
//     report that contains a 64-hex token or one of the codes this run issued.
//
// Run: node --test --test-force-exit scripts/lib/loom-v2-node-pair-tls.test.mjs
// Env: ROVAI_HOST_BIN (default target/debug/rovai-host), LOOM_NODE_TLS_OPENSSL.
//      LOOM_CLOUD_USERS and LOOM_TEST_PAIRING_TTL_SECONDS are NOT inherited: this file
//      owns both inputs and never takes them from the operator's environment.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { launchHost, within } from './host-test-client.mjs'
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs'
import { isLoopbackAddress, startLoopbackTlsProxy } from './loom-node-tls-proxy.mjs'

const repository = resolve(import.meta.dirname, '../..')
const hostBinary = process.env.ROVAI_HOST_BIN ??
  join(repository, 'target/debug', process.platform === 'win32' ? 'rovai-host.exe' : 'rovai-host')

const OPENSSL_ENV = 'LOOM_NODE_TLS_OPENSSL'
const PAIRING_TTL_SECONDS = 8
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_CODE = /^[A-Z2-7]{8}$/u
const NODE_TOKEN = /^[0-9a-f]{64}$/u
const CONNECT_PATH = '/api/v1/nodes/connect'
const OWNER_ONLY = 'node_pair_owner_only'
const CHANNEL_HTTPS = 'node_channel_requires_https'
/** What the Web boundary answers before the node channel rule is ever reached. */
const BOUNDARY_DENIED = 'origin_not_allowed'
/** Failed redemptions one peer is allowed inside the Host's window. */
const PAIRING_FAILURE_LIMIT = 8
/** Every leg this file claims, in order. A report without all of them is withheld. */
const LEG_NAMES = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8']
/** The one machine readable line this file prints, and only for a complete run. */
const REPORT_MARKER = 'LOOM_NODE_PAIR_TLS_REPORT'
/** What a failed run prints instead: a different marker, so it cannot be read as success. */
const INCOMPLETE_MARKER = 'LOOM_NODE_PAIR_TLS_INCOMPLETE'

/* ----------------------------------------------------------------- openssl */

function opensslCandidates () {
  const candidates = []
  const override = process.env[OPENSSL_ENV]
  if (typeof override === 'string' && override !== '') candidates.push(override)
  // PATH first, exactly as an operator would provide it.
  candidates.push('openssl')
  if (process.platform === 'win32') {
    // Git for Windows ships the only OpenSSL a plain Windows box usually has.
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)']) {
      if (typeof base !== 'string' || base === '') continue
      candidates.push(join(base, 'Git', 'usr', 'bin', 'openssl.exe'))
    }
  }
  return candidates
}

/** The first openssl that answers, or a refusal: this file never fakes a certificate. */
function resolveOpenssl () {
  const failures = []
  for (const candidate of opensslCandidates()) {
    try {
      const version = execFileSync(candidate, ['version'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
      if (/^OpenSSL\s+\d/u.test(String(version).trim())) return candidate
      failures.push(`${candidate}: unexpected version ${String(version).trim().slice(0, 40)}`)
    } catch (error) {
      failures.push(`${candidate}: ${error.code ?? error.message}`)
    }
  }
  throw new Error(`no usable openssl was found; this acceptance refuses to run without one (${failures.join('; ')})`)
}

function openssl (binary, args) {
  return execFileSync(binary, args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * Generate a throw-away CA and one leaf for `localhost` / `127.0.0.1` inside `root`.
 * The leaf is verified against its CA before it is handed to anybody.
 */
function generateCertificates ({ root, opensslBinary }) {
  const caKey = join(root, 'ca.key')
  const caCertificate = join(root, 'ca.pem')
  const leafKey = join(root, 'leaf.key')
  const leafRequest = join(root, 'leaf.csr')
  const leafCertificate = join(root, 'leaf.pem')
  const leafExtensions = join(root, 'leaf.ext')
  const caArguments = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCertificate,
    '-days', '2', '-sha256', '-subj', '/CN=LOOM Node Channel Test CA']
  try {
    openssl(opensslBinary, [...caArguments, '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  } catch {
    // An older OpenSSL has no `-addext`; those CA flags are hardening, not a requirement.
    openssl(opensslBinary, caArguments)
  }
  writeFileSync(leafExtensions, [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
    'subjectKeyIdentifier=hash',
    'authorityKeyIdentifier=keyid,issuer',
    ''
  ].join('\n'))
  openssl(opensslBinary, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', leafKey, '-out', leafRequest,
    '-subj', '/CN=localhost'])
  openssl(opensslBinary, ['x509', '-req', '-in', leafRequest, '-CA', caCertificate, '-CAkey', caKey,
    '-CAcreateserial', '-out', leafCertificate, '-days', '2', '-sha256', '-extfile', leafExtensions])
  const verification = String(openssl(opensslBinary, ['verify', '-CAfile', caCertificate, leafCertificate])).trim()
  if (!/OK$/u.test(verification)) throw new Error(`the generated leaf did not verify against its CA: ${verification}`)
  for (const path of [caKey, leafKey]) {
    try { chmodSync(path, 0o600) } catch { /* Windows ignores POSIX modes */ }
  }
  return { caCertificate, leafCertificate, leafKey }
}

/* ------------------------------------------------------------- ws/http client */

/**
 * One WebSocket client over a real socket. Hand written because the handshake must carry
 * the exact `Host` and `Origin` the https channel is admitted on, and because a refused
 * (non-101) upgrade has to be observable instead of thrown away. A `wss:` connection takes
 * the run-time CA through `ca`; without it the client refuses instead of trusting the
 * process-wide store, which this run never installs anything into.
 */
function connectWebSocket ({ url, headers = {}, hostHeader = null, timeoutMs = 20_000, ca }) {
  return new Promise((resolveConnection, rejectConnection) => {
    const target = new URL(url)
    const secure = target.protocol === 'wss:'
    if (!secure && target.protocol !== 'ws:') {
      rejectConnection(new Error(`unsupported websocket scheme ${target.protocol}`))
      return
    }
    if (secure && !Buffer.isBuffer(ca)) {
      rejectConnection(new Error('a wss connection needs the run-time CA; the fixture generates it and no other trust store is used'))
      return
    }
    const port = Number(target.port || (secure ? 443 : 80))
    const key = randomBytes(16).toString('base64')
    const socket = secure
      ? tlsConnect({ host: target.hostname, port, minVersion: 'TLSv1.2', ca })
      : netConnect({ host: target.hostname, port })
    let settled = false
    let buffered = Buffer.alloc(0)
    const settle = (error, value) => {
      if (settled) return
      settled = true
      socket.setTimeout(0)
      if (error) {
        try { socket.destroy() } catch { /* already gone */ }
        rejectConnection(error)
        return
      }
      resolveConnection(value)
    }
    socket.setTimeout(timeoutMs, () => settle(new Error(`the websocket handshake to ${target.origin} was not answered in ${timeoutMs}ms`)))
    socket.on('error', error => settle(error))
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      socket.write([
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${hostHeader ?? target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '',
        ''
      ].join('\r\n'))
    })
    const onData = chunk => {
      buffered = Buffer.concat([buffered, chunk])
      const split = buffered.indexOf('\r\n\r\n')
      if (split === -1) {
        if (buffered.length > 64 * 1024) settle(new Error('the websocket handshake answer was too large'))
        return
      }
      socket.removeListener('data', onData)
      const lines = buffered.subarray(0, split).toString('utf8').split('\r\n')
      const rest = buffered.subarray(split + 4)
      const status = Number(/^HTTP\/1\.1 (\d{3})/u.exec(lines[0])?.[1] ?? 0)
      const parsed = {}
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':')
        if (colon < 1) continue
        const name = line.slice(0, colon).trim().toLowerCase()
        const value = line.slice(colon + 1).trim()
        parsed[name] = parsed[name] === undefined ? value : `${parsed[name]}, ${value}`
      }
      if (status !== 101) {
        // A refused upgrade is an ordinary HTTP answer; it is a result, not an error.
        let body = rest
        let finished = false
        const expected = parsed['content-length'] === undefined ? null : Number(parsed['content-length'])
        const cap = setTimeout(() => done(), Math.min(timeoutMs, 5_000))
        cap.unref?.()
        const done = () => {
          if (finished) return
          finished = true
          clearTimeout(cap)
          // Resolve before the socket is destroyed: a destroy can raise an error that
          // would otherwise replace this already-received answer.
          settle(null, { upgraded: false, status, headers: parsed, body: body.toString('utf8') })
          try { socket.destroy() } catch { /* already gone */ }
        }
        if (expected !== null && body.length >= expected) { done(); return }
        socket.on('data', chunk => {
          body = Buffer.concat([body, chunk])
          if (expected !== null && body.length >= expected) done()
        })
        socket.once('close', done)
        return
      }
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      if (parsed['sec-websocket-accept'] !== accept) {
        settle(new Error('the upgrade answer did not prove the handshake (sec-websocket-accept mismatch)'))
        return
      }
      settle(null, createWebSocketSession({ socket, secure, status, headers: parsed, rest }))
    }
    socket.on('data', onData)
  })
}

function encodeFrame (opcode, payload) {
  const mask = randomBytes(4)
  const body = Buffer.from(payload)
  let header
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | body.length])
  } else if (body.length < 65_536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(body.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(body.length), 2)
  }
  const masked = Buffer.from(body)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

function createWebSocketSession ({ socket, secure, status, headers, rest }) {
  let buffer = rest
  let fragments = []
  const queue = []
  const waiters = []
  const observed = []
  let closeReason = null
  let resolveClosed
  const closed = new Promise(resolveClose => { resolveClosed = resolveClose })

  const settleClosed = reason => {
    if (closeReason !== null) return
    closeReason = reason
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    resolveClosed(reason)
  }
  const deliver = text => {
    let message
    try { message = JSON.parse(text) } catch { message = { type: 'unparsable' } }
    if (observed.length < 64) observed.push(message?.type ?? 'unknown')
    const waiter = waiters.shift()
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.resolve(message)
      return
    }
    queue.push(message)
  }
  const handleFrame = frame => {
    if (frame.opcode === 0x1 || frame.opcode === 0x0) {
      fragments.push(frame.payload)
      if (!frame.fin) return
      const text = Buffer.concat(fragments).toString('utf8')
      fragments = []
      deliver(text)
      return
    }
    if (frame.opcode === 0x9) {
      try { socket.write(encodeFrame(0xA, frame.payload)) } catch { /* the peer is gone */ }
      return
    }
    if (frame.opcode === 0x8) {
      try { socket.write(encodeFrame(0x8, Buffer.alloc(0))) } catch { /* the peer is gone */ }
      settleClosed('close_frame')
      try { socket.end() } catch { /* already gone */ }
    }
  }
  const drain = () => {
    for (;;) {
      if (buffer.length < 2) return
      const first = buffer[0]
      const second = buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > 4n * 1024n * 1024n) {
          settleClosed('frame_too_large')
          socket.destroy()
          return
        }
        length = Number(big)
        offset = 10
      }
      const maskOffset = masked ? offset : -1
      if (masked) offset += 4
      if (buffer.length < offset + length) return
      const payload = Buffer.from(buffer.subarray(offset, offset + length))
      if (masked) {
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= buffer[maskOffset + (index % 4)]
      }
      buffer = buffer.subarray(offset + length)
      handleFrame({ fin, opcode, payload })
    }
  }

  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    drain()
  })
  socket.on('close', () => settleClosed('socket_closed'))
  socket.on('end', () => settleClosed('socket_ended'))
  socket.on('error', error => settleClosed(`socket_error:${error.code ?? 'unknown'}`))
  if (buffer.length > 0) drain()

  return {
    upgraded: true,
    status,
    headers,
    observed,
    closed,
    get closeReason () { return closeReason },
    get tls () {
      if (!secure) return null
      return {
        protocol: socket.getProtocol?.() ?? null,
        authorized: socket.authorized === true,
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : null
      }
    },
    send (message) {
      if (closeReason !== null) throw new Error(`the socket is already closed (${closeReason})`)
      socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(message), 'utf8')))
    },
    /** Next decoded message, or null when the socket closed inside the window. */
    next ({ timeoutMs = 10_000 } = {}) {
      if (queue.length > 0) return Promise.resolve(queue.shift())
      if (closeReason !== null) return Promise.resolve(null)
      return new Promise(resolveNext => {
        const waiter = { resolve: resolveNext }
        waiter.timer = setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          resolveNext(null)
        }, timeoutMs)
        waiter.timer.unref?.()
        waiters.push(waiter)
      })
    },
    /** Consume messages until `predicate` matches; null when the socket closes first. */
    async waitFor (predicate, { timeoutMs = 10_000 } = {}) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return null
        const message = await this.next({ timeoutMs: remaining })
        if (message === null) return null
        if (predicate(message)) return message
      }
    },
    close () {
      try { socket.write(encodeFrame(0x8, Buffer.alloc(0))) } catch { /* already gone */ }
      try { socket.end() } catch { /* already gone */ }
      setTimeout(() => { try { socket.destroy() } catch { /* already gone */ } }, 500).unref?.()
    },
    destroy () { try { socket.destroy() } catch { /* already gone */ } }
  }
}

/* --------------------------------------------------------------- http client */

/**
 * One explicit HTTP request; never follows a redirect and never throws on a 4xx. An
 * `https:` request takes the run-time CA through `ca` and refuses without it, so this run
 * never depends on a process-wide trust store.
 */
function httpJson ({ url, method = 'GET', headers = {}, body, timeoutMs = 30_000, ca }) {
  const target = new URL(url)
  const secure = target.protocol === 'https:'
  if (secure && !Buffer.isBuffer(ca)) {
    throw new Error('an https request needs the run-time CA; the fixture generates it and no other trust store is used')
  }
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
  const request = {
    method,
    host: target.hostname,
    port: Number(target.port || (secure ? 443 : 80)),
    path: `${target.pathname}${target.search}`,
    // The whole trust decision of this run: the CA generated into the fixture's temporary
    // directory, handed to this one connection and to no global context.
    ...(secure ? { ca } : {}),
    headers: {
      // One connection per request keeps a stopped listener from leaving a pooled
      // socket behind that would answer a later assertion.
      connection: 'close',
      ...(payload === null
        ? (method === 'GET' || method === 'HEAD' ? {} : { 'content-length': '0' })
        : { 'content-type': 'application/json', 'content-length': String(payload.length) }),
      ...headers
    },
    agent: false,
    timeout: timeoutMs
  }
  return new Promise((resolveResponse, rejectResponse) => {
    const client = secure ? httpsRequest : httpRequest
    const req = client(request, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
        resolveResponse({ status: response.statusCode ?? 0, headers: response.headers, text, json })
      })
      response.on('error', rejectResponse)
    })
    req.on('timeout', () => req.destroy(new Error(`no answer from ${target.origin} within ${timeoutMs}ms`)))
    req.on('error', rejectResponse)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

/* ----------------------------------------------------------------- the fixture */

let fixture = null
/** Why this run cannot prove its legs; repeated by every leg so that none can skip. */
let fixtureFailure = null

/** The one process of this run owns the real Host, the proxy and every socket. */
test.before(async () => {
  const missing = prerequisiteFailure()
  if (missing !== null) {
    // Fail closed. An unmet prerequisite is a broken run and never a reason to skip: a
    // skipped leg would leave the leg map incomplete, which fails here with the reason.
    fixtureFailure = `the node pairing acceptance cannot start: ${missing}`
    throw new Error(fixtureFailure)
  }
  try {
    fixture = await startFixture()
  } catch (error) {
    fixtureFailure = `the isolated Host fixture did not start: ${error?.message ?? error}`
    throw new Error(fixtureFailure)
  }
  if (fixture.ttlKnobHonored !== true) {
    const state = fixture
    fixture = null
    fixtureFailure = `rovai-host ignored LOOM_TEST_PAIRING_TTL_SECONDS=${PAIRING_TTL_SECONDS} (a release build has no test TTL override); the expiry leg cannot be proven`
    await state.stop()
    throw new Error(fixtureFailure)
  }
})

test.after(async () => {
  const state = fixture
  fixture = null
  if (state === null) {
    // No fixture, no legs and therefore no report: the run is a failure and says why.
    throw new Error(fixtureFailure ?? 'no report: the isolated Host fixture never started')
  }
  try {
    const incomplete = LEG_NAMES.filter(name => state.legs[name] !== 'PASS')
    if (incomplete.length > 0) {
      // Never the success marker: the report is built and printed only after every leg
      // recorded PASS, so a leg that did not run or did not pass can never be reported.
      console.error(`${INCOMPLETE_MARKER} ${JSON.stringify({
        scope: 'loom-v2-node-pair-tls',
        legs: { ...state.legs },
        incompleteLegs: incomplete
      })}`)
      assert.fail(`the report was withheld because ${incomplete.join(', ')} did not pass`)
    }
    state.report = buildReport(state)
    // The final gate runs before the line is printed: a report carrying a credential is
    // never emitted at all.
    assertNoSecretInReport(state)
    console.log(`${REPORT_MARKER} ${JSON.stringify(state.report)}`)
  } finally {
    await state.stop()
  }
})

/**
 * A reason is a hard failure of this run, never a skip. It is reported by the `before` hook
 * and repeated by every leg, so one missing input fails the run instead of voiding it.
 */
function prerequisiteFailure () {
  if (!existsSync(hostBinary)) {
    return `a built rovai-host is required at ${hostBinary}; set ROVAI_HOST_BIN (pnpm core:build:debug builds it)`
  }
  try { accessSync(hostBinary, fsConstants.X_OK) } catch { return `${hostBinary} is not executable` }
  return null
}

/**
 * The fixture is a hard precondition: a leg that cannot get its fixture is a failed leg,
 * never a skipped one. A skip would leave the leg map incomplete, so this file turns the
 * missing fixture into a failure carrying the reason.
 */
function requireFixture () {
  if (fixture === null) assert.fail(fixtureFailure ?? 'the isolated Host fixture never started')
  return fixture
}

/**
 * One real Host process, one real TLS proxy and the two logins this acceptance needs.
 * The run-time CA and leaf are generated here into this fixture's temporary directory,
 * and that CA is the only trust input of every TLS client in this file. Every child,
 * socket and temporary directory is owned here and released by `stop()`.
 */
async function startFixture () {
  // A missing openssl is a failure of this run, never a skip.
  const opensslBinary = resolveOpenssl()
  const root = mkdtempSync(join(tmpdir(), 'loom-node-pair-tls-fixture-'))
  const home = join(root, 'home')
  const temporary = join(root, 'tmp')
  const ui = join(root, 'web-ui')
  const tlsDirectory = join(root, 'tls')
  for (const directory of [home, temporary, ui, tlsDirectory, join(root, 'appdata'), join(root, 'localappdata')]) {
    mkdirSync(directory, { recursive: true })
  }
  // A fixture Web shell only satisfies the production "absolute directory with
  // index.html" gate; nothing here asserts anything about rendering.
  writeFileSync(join(ui, 'index.html'), '<!doctype html><title>LOOM node channel fixture</title>\n')
  const memberToken = randomBytes(32).toString('hex')
  const isolated = extra => {
    const environment = { ...process.env }
    for (const name of ['LOOM_CLOUD_USERS', 'LOOM_TEST_PAIRING_TTL_SECONDS']) delete environment[name]
    return {
      ...environment,
      HOME: home,
      USERPROFILE: home,
      TMP: temporary,
      TEMP: temporary,
      TMPDIR: temporary,
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      APPDATA: join(root, 'appdata'),
      LOCALAPPDATA: join(root, 'localappdata'),
      ...extra
    }
  }
  const prepareDataRoot = (name, environment) => {
    if (process.platform !== 'win32') {
      const directory = join(root, name)
      mkdirSync(directory, { recursive: true })
      return directory
    }
    // A Windows data root must be created by the product's own protected DACL path.
    const prepared = JSON.parse(execFileSync(hostBinary, ['--prepare-windows-data-root', join(root, `${name}-formal`)], {
      encoding: 'utf8', env: environment
    }))
    return prepared.core
  }
  const launch = (dataDir, environment) => launchHost(hostBinary, [
    ...coreDataDirectoryArguments(dataDir, { homeDirectory: home }),
    '--skill-library-root', join(dataDir, 'skills'),
    '--mcp-config-path', join(dataDir, 'mcp.json')
  ], { cwd: repository, env: environment, requestTimeoutMs: 120_000 })

  const state = {
    root,
    memberToken,
    /** The run-time CA every TLS client in this file trusts, and nothing else trusts. */
    ca: null,
    legs: {},
    hosts: [],
    sockets: [],
    proxy: null,
    issuedCodes: [],
    pairingFailures: 0,
    liveNode: null,
    revokeSignal: null,
    revokeCloseReason: null,
    report: null,
    ttlKnobHonored: null,
    async stop () {
      for (const socket of this.sockets.splice(0)) {
        try { socket.close() } catch { /* already gone */ }
        try { socket.destroy() } catch { /* already gone */ }
      }
      try { await this.proxy?.close() } catch { /* already closed */ }
      for (const host of this.hosts.splice(0).reverse()) { try { await host.close() } catch { /* already gone */ } }
      for (const name of ['core-a', 'core-b']) {
        try { await removeEphemeralRuntimeCampFilesRoot(join(root, name), { homeDirectory: home }) } catch { /* nothing to clean */ }
      }
      // A Host killed a moment ago can still hold handles inside this root on Windows
      // (database, WAL and log files are released by the OS slightly after the process
      // exits), so the removal retries instead of turning a correct run red. A root that
      // still will not go away throws: cleanup never passes silently.
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
    }
  }

  /* ---- host A: the loopback listener, no test knobs ---------------------------- */
  try {
    // The real TLS hop starts here: a throw-away CA and leaf are generated into this
    // fixture's temporary directory, verified against each other, and the CA bytes are
    // what both TLS clients below are handed through their own `ca` option.
    const material = generateCertificates({ root: tlsDirectory, opensslBinary })
    state.ca = readFileSync(material.caCertificate)
    const environmentA = isolated({})
    const hostA = launch(prepareDataRoot('core-a', environmentA), environmentA)
    state.hosts.push(hostA)
    await within(hostA.ready, 120_000, 'rovai-host (loopback) ready')
    const webA = await hostA.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory: ui })
    if (webA?.enabled !== true) throw new Error('the loopback listener did not start')
    state.loopback = { origin: webA.origin, administratorToken: webA.administratorToken }

    /* ---- the TLS proxy, then host B behind the https public origin --------------- */
    const proxy = await startLoopbackTlsProxy({
      certificatePath: material.leafCertificate,
      privateKeyPath: material.leafKey
    })
    state.proxy = proxy
    const environmentB = isolated({
      // The documented debug-build inputs of this run: a synthetic member identity and a
      // code TTL a test can wait out. Neither value is ever printed.
      LOOM_CLOUD_USERS: `member=${memberToken}`,
      LOOM_TEST_PAIRING_TTL_SECONDS: String(PAIRING_TTL_SECONDS)
    })
    const hostB = launch(prepareDataRoot('core-b', environmentB), environmentB)
    state.hosts.push(hostB)
    await within(hostB.ready, 120_000, 'rovai-host (https public origin) ready')
    const webB = await hostB.request('host.web.start', {
      listen: '0.0.0.0:0',
      publicOrigin: proxy.origin,
      allowInsecureLan: true,
      uiDirectory: ui
    })
    if (webB?.enabled !== true) throw new Error('the https listener did not start')
    const httpAddresses = (Array.isArray(webB.addresses) ? webB.addresses : [])
      .map(address => { try { return new URL(address.origin) } catch { return null } })
      .filter(url => url !== null && url.protocol === 'http:')
    const rawPort = Number(httpAddresses[0]?.port ?? (webB.origin ? new URL(webB.origin).port : ''))
    if (!Number.isSafeInteger(rawPort) || rawPort < 1) {
      throw new Error('the non-loopback listener did not report the plaintext port it bound')
    }
    if (rawPort === proxy.port) throw new Error('the plaintext listener and the TLS proxy share a port')
    proxy.setUpstream({ targetPort: rawPort })
    state.public = {
      origin: proxy.origin,
      administratorToken: webB.administratorToken,
      rawPort,
      addresses: httpAddresses.map(url => url.origin)
    }

    /* ---- the two logins --------------------------------------------------------- */
    const loginWith = async (origin, administratorToken) => {
      const login = await httpJson({
        url: `${origin}/api/v1/login`,
        method: 'POST',
        headers: origin === state.public.origin ? { origin } : {},
        // The https login rides on the run-time CA; the loopback one is plain http.
        ca: state.ca,
        body: { protocolVersion: 5, administratorToken }
      })
      if (login.status !== 200 || typeof login.json?.token !== 'string') {
        throw new Error(`a login on ${origin} answered ${login.status} (${login.json?.error?.code ?? 'no code'})`)
      }
      return login.json.token
    }
    state.loopback.session = await loginWith(state.loopback.origin, state.loopback.administratorToken)
    state.public.session = await loginWith(state.public.origin, state.public.administratorToken)
    const memberLogin = await httpJson({
      url: `${state.public.origin}/api/v1/login`,
      method: 'POST',
      headers: { origin: state.public.origin },
      ca: state.ca,
      body: { protocolVersion: 5, administratorToken: memberToken }
    })
    if (memberLogin.status !== 200 || typeof memberLogin.json?.token !== 'string') {
      throw new Error(`the member login answered ${memberLogin.status}: is LOOM_CLOUD_USERS honoured?`)
    }
    state.member = { session: memberLogin.json.token }

    /* ---- bound helpers ---------------------------------------------------------- */
    state.publicJson = (path, { method = 'GET', body, session = state.public.session } = {}) => httpJson({
      url: `${state.public.origin}${path}`,
      method,
      headers: {
        // This exact Origin plus the forwarded Host is what admits the https channel.
        origin: state.public.origin,
        ...(session === null ? {} : { authorization: `Bearer ${session}` })
      },
      ca: state.ca,
      body
    })
    state.issueCode = async () => {
      const answer = await state.publicJson('/api/v1/nodes/pair', { method: 'POST' })
      if (answer.status !== 200 || typeof answer.json?.pairingCode !== 'string') {
        throw new Error(`POST /nodes/pair answered ${answer.status} (${answer.json?.error?.code ?? 'no code'})`)
      }
      state.issuedCodes.push(answer.json.pairingCode)
      return answer.json
    }
    /** One pairing attempt over the wss proxy; the answer is `paired` or `error`. */
    state.pairOverTls = async code => {
      const socket = await connectWebSocket({
        url: `wss://${state.proxy.authority}${CONNECT_PATH}`,
        headers: { origin: state.public.origin },
        ca: state.ca
      })
      if (socket.upgraded !== true) throw new Error(`the wss upgrade was refused with ${socket.status}`)
      state.sockets.push(socket)
      socket.send({ type: 'pair', pairingCode: code })
      const answer = await socket.waitFor(message => message.type === 'paired' || message.type === 'error', { timeoutMs: 15_000 })
      if (answer === null) throw new Error('the pairing answer never arrived')
      if (answer.type === 'error') {
        if (answer.code === 'pairing_invalid') state.pairingFailures += 1
        socket.close()
        return { ok: false, code: answer.code, socket: null }
      }
      return { ok: true, nodeId: answer.nodeId, token: answer.token, socket }
    }
    state.hello = async (socket, nodeId, token) => {
      socket.send({
        type: 'hello',
        nodeId,
        token,
        os: process.platform,
        arch: process.arch,
        clis: [],
        runs: [],
        hostname: 'loom-tls-fixture'
      })
      const answer = await socket.waitFor(message => message.type === 'welcome' || message.type === 'error', { timeoutMs: 15_000 })
      if (answer === null) throw new Error('the hello answer never arrived')
      return answer
    }

    // The expiry leg needs the documented TTL knob to be honoured; probe it once so an
    // environment that cannot run the leg says so instead of blaming a correct product.
    const probe = await state.issueCode()
    state.ttlKnobHonored = Number(probe.expiresInSeconds) === PAIRING_TTL_SECONDS
    return state
  } catch (error) {
    // A half-started fixture must not leak a Host, a listener or a temporary root.
    await state.stop().catch(() => {})
    throw error
  }
}

/* ------------------------------------------------------------------- L0 */

test('L0: the loopback listener mints an eight character Base32 code with a ten minute TTL and a plaintext ws node pairs', async () => {
  const state = requireFixture()
  const origin = state.loopback.origin
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u, 'the loopback listener advertises only its own loopback origin')

  const issued = await httpJson({
    url: `${origin}/api/v1/nodes/pair`,
    method: 'POST',
    headers: { authorization: `Bearer ${state.loopback.session}` }
  })
  assert.equal(issued.status, 200, 'the Owner mints a code on the loopback listener')
  const code = issued.json?.pairingCode
  assert.match(String(code), BASE32_CODE, 'the code is five random bytes as unpadded RFC 4648 Base32')
  assert.equal(issued.json.expiresInSeconds, 600, 'an unmodified Host keeps the ten minute pairing TTL')
  assert.equal(issued.json.reachabilityWarning, true, 'without a public origin the Host warns that machine B must reach it')
  const connectUrl = String(issued.json.connectUrl)
  assert.match(connectUrl, new RegExp(`^ws://127\\.0\\.0\\.1:${new URL(origin).port}${CONNECT_PATH}$`, 'u'))
  state.issuedCodes.push(code)

  const socket = await connectWebSocket({ url: connectUrl })
  assert.equal(socket.upgraded, true, 'a loopback listener still accepts the plaintext ws development path')
  state.sockets.push(socket)
  socket.send({ type: 'pair', pairingCode: code })
  const paired = await socket.waitFor(message => message.type === 'paired' || message.type === 'error', { timeoutMs: 15_000 })
  assert.equal(paired?.type, 'paired', `the plaintext pairing was refused (${paired?.code ?? 'no answer'})`)
  assert.match(String(paired.nodeId), /^node_[0-9a-f]{32}$/u)
  assert.match(String(paired.token), NODE_TOKEN)
  const welcome = await state.hello(socket, paired.nodeId, paired.token)
  assert.equal(welcome.type, 'welcome')
  assert.equal(welcome.nodeId, paired.nodeId)
  socket.close()
  state.legs.L0 = 'PASS'
})

/* ------------------------------------------------------------------- L1 */

function bodyCode (body) {
  try { return JSON.parse(String(body ?? ''))?.error?.code ?? null } catch { return null }
}

test('L1: direct plaintext ws is refused, including forged public Host/Origin, with node_channel_requires_https', async () => {
  const state = requireFixture()
  // The candidates are the authorities this Host itself advertises for the plaintext
  // all-interfaces listener. Each attempt dials the candidate's own authority and sends
  // that same origin, so the boundary (`Host` plus `Origin`) admits the request on the
  // address it really names; what the node channel rule answers that admitted request is
  // the statement under test. One fixed `ws://127.0.0.1:<port>` dial cannot carry that
  // evidence: `if_addrs` enumerates no loopback interface on Windows, an all-interfaces
  // listener publishes no entry for its own socket address, and the boundary would answer
  // `origin_not_allowed` before the channel rule is ever reached. Loopback is therefore
  // only an extra observation here, never the evidence of this leg.
  const advertised = [...new Set(state.public.addresses)]
  const loopbackObservation = `http://127.0.0.1:${state.public.rawPort}`
  const candidates = [...new Set([...advertised, loopbackObservation])]
  const attempts = []

  // The regression that matters: dial the plaintext port directly, but lie in
  // both authority headers as if the request had arrived through the public
  // https origin. The dial address is a real non-loopback interface, so the
  // Host can see from the accepted TCP peer that no same-host TLS terminator
  // forwarded this request. Header bytes alone must never upgrade it.
  const directLan = advertised
    .map(origin => new URL(origin))
    .find(url => !isLoopbackAddress(url.hostname))
  assert.ok(directLan, `the all-interfaces listener advertised no non-loopback plaintext address: ${JSON.stringify(advertised)}`)
  const publicAuthority = new URL(state.public.origin).host
  const spoofed = await connectWebSocket({
    url: `ws://${directLan.host}${CONNECT_PATH}`,
    hostHeader: publicAuthority,
    headers: { origin: state.public.origin },
    timeoutMs: 15_000
  })
  assert.equal(spoofed.upgraded, false, 'a direct plaintext channel with forged public-origin headers was upgraded')
  assert.equal(spoofed.status, 403, `the forged direct plaintext channel answered ${spoofed.status}`)
  assert.equal(bodyCode(spoofed.body), CHANNEL_HTTPS,
    `the forged direct plaintext channel answered ${bodyCode(spoofed.body) ?? 'no code'}`)

  for (const origin of candidates) {
    // The dial URL carries the same host authority as the Origin it names, port included.
    const authority = new URL(origin).host
    const attempt = { authority, advertised: advertised.includes(origin) }
    attempts.push(attempt)
    let answer
    try {
      answer = await connectWebSocket({
        url: `ws://${authority}${CONNECT_PATH}`,
        headers: { origin },
        timeoutMs: 15_000
      })
    } catch (error) {
      // Nothing answered on this authority: recorded as unproven, never as a refusal.
      attempt.dial = String(error?.code ?? error?.message ?? error)
      continue
    }
    attempt.status = answer.status
    attempt.code = answer.upgraded === true ? 'upgraded' : bodyCode(answer.body)
    if (answer.upgraded === true) {
      // A reachable plaintext LAN channel was upgraded: that fails this leg below.
      state.sockets.push(answer)
      continue
    }
    if (attempt.code === BOUNDARY_DENIED) {
      // Refused by the boundary, so the channel rule was not reached on this authority.
      attempt.boundary = 'refused'
      continue
    }
    // Whatever the boundary admitted has to be refused by the channel rule itself.
    attempt.boundary = 'admitted'
    attempt.channelRefused = attempt.status === 403 && attempt.code === CHANNEL_HTTPS
  }
  assert.deepEqual(attempts.filter(attempt => attempt.code === 'upgraded'), [],
    `a plaintext LAN channel was upgraded: ${JSON.stringify(attempts)}`)
  const admitted = attempts.filter(attempt => attempt.boundary === 'admitted')
  assert.deepEqual(admitted.filter(attempt => attempt.channelRefused !== true), [],
    `an authority the boundary admitted was not refused by the https rule: ${JSON.stringify(attempts)}`)
  const proven = admitted.filter(attempt => attempt.channelRefused === true && attempt.advertised)
  assert.ok(proven.length > 0,
    `no authority this Host advertises was both admitted by the boundary and refused by the https rule: ${JSON.stringify(attempts)}`)
  state.legs.L1 = 'PASS'
})

/* ------------------------------------------------------------------- L2 */

test('L2: through the wss proxy the Owner issues a code and a node pairs, is welcomed and listed online', async () => {
  const state = requireFixture()
  const issued = await state.issueCode()
  assert.match(String(issued.pairingCode), BASE32_CODE)
  assert.equal(issued.expiresInSeconds, PAIRING_TTL_SECONDS,
    'the documented test knob shortens the code lifetime (a release build ignores it)')
  assert.match(String(issued.connectUrl), new RegExp(`^wss://127\\.0\\.0\\.1:${state.proxy.port}${CONNECT_PATH}$`, 'u'),
    'the https public origin is what the Host advertises to machine B')

  const pairing = await state.pairOverTls(issued.pairingCode)
  assert.equal(pairing.ok, true, `the wss pairing was refused (${pairing.code ?? 'no answer'})`)
  const socket = pairing.socket
  assert.ok(socket.tls, 'the node channel really ran over TLS')
  assert.equal(socket.tls.authorized, true, `the TLS peer was not trusted by the run-time CA (${socket.tls.authorizationError})`)
  assert.match(String(socket.tls.protocol), /^TLSv1\.[23]$/u, 'a real TLS handshake completed')
  assert.equal(socket.status, 101)
  assert.deepEqual(state.proxy.stats.hostHeaders, [`127.0.0.1:${state.proxy.port}`],
    'the proxy forwarded the original Host authority instead of rewriting it')

  const welcome = await state.hello(socket, pairing.nodeId, pairing.token)
  assert.equal(welcome.type, 'welcome', `the hello was refused (${welcome.code ?? 'no answer'})`)
  assert.equal(welcome.nodeId, pairing.nodeId)
  state.liveNode = { nodeId: pairing.nodeId, token: pairing.token, socket }

  const listed = await waitForNode(state, pairing.nodeId, row => row.status === 'online')
  assert.equal(listed.role, 'remote')
  assert.equal(listed.status, 'online', 'GET /nodes reports the node the wss channel just attached')
  assert.equal(listed.revokedAt, null)
  assert.ok(state.proxy.stats.upgrades >= 1, 'the upgrade really passed through the proxy')
  state.legs.L2 = 'PASS'
})

/* ------------------------------------------------------------------- L3 */

test('L3: an unknown code is refused as pairing_invalid', async () => {
  const state = requireFixture()
  const attempt = await state.pairOverTls(randomBase32ThatIsNot(state.issuedCodes))
  assert.equal(attempt.ok, false, 'a code the Host never issued must not pair')
  assert.equal(attempt.code, 'pairing_invalid')
  state.legs.L3 = 'PASS'
})

/* ------------------------------------------------------------------- L4 */

test('L4: a code that outlived its TTL is refused as pairing_invalid', async () => {
  const state = requireFixture()
  const issued = await state.issueCode()
  const ttl = Number(issued.expiresInSeconds)
  assert.equal(ttl, PAIRING_TTL_SECONDS)
  // The Host expires the code on its own clock; the wait is the TTL plus a margin.
  await pause((ttl + 2) * 1000)
  const attempt = await state.pairOverTls(issued.pairingCode)
  assert.equal(attempt.ok, false, 'an expired code must not pair')
  assert.equal(attempt.code, 'pairing_invalid')
  state.legs.L4 = 'PASS'
})

/* ------------------------------------------------------------------- L5 */

test('L5: a code that was already redeemed is refused as pairing_invalid', async () => {
  const state = requireFixture()
  const issued = await state.issueCode()
  const first = await state.pairOverTls(issued.pairingCode)
  assert.equal(first.ok, true, `the first redemption was refused (${first.code ?? 'no answer'})`)
  // Keep the redeemed node connected so its credential is a live one.
  const welcome = await state.hello(first.socket, first.nodeId, first.token)
  assert.equal(welcome.type, 'welcome')
  const reused = await state.pairOverTls(issued.pairingCode)
  assert.equal(reused.ok, false, 'a one-time code must not pair twice')
  assert.equal(reused.code, 'pairing_invalid')
  state.legs.L5 = 'PASS'
})

/* ------------------------------------------------------------------- L6 */

test('L6: after the failed-attempt budget the next valid code is refused as pairing_rate_limited', async () => {
  const state = requireFixture()
  // The Host counts failed redemptions per TCP peer inside its own window, and the proxy
  // makes every attempt arrive from one loopback peer. Spend this peer's budget here
  // instead of assuming how many attempts the earlier legs left inside the window: at
  // most `PAIRING_FAILURE_LIMIT` invalid codes are accepted before the limiter engages.
  let limitedAfter = null
  for (let attempt = 0; attempt < PAIRING_FAILURE_LIMIT; attempt += 1) {
    const refused = await state.pairOverTls(randomBase32ThatIsNot(state.issuedCodes))
    if (refused.code === 'pairing_rate_limited') {
      limitedAfter = attempt
      break
    }
    assert.equal(refused.code, 'pairing_invalid', 'an attempt inside the budget is a plain invalid code')
  }
  assert.notEqual(limitedAfter, null,
    `${PAIRING_FAILURE_LIMIT} failed attempts from one peer did not rate limit the next one`)

  const valid = await state.issueCode()
  const nodeCountBefore = (await listNodes(state)).length
  const limited = await state.pairOverTls(valid.pairingCode)
  assert.equal(limited.ok, false, 'a valid code must not be accepted once this peer is rate limited')
  assert.equal(limited.code, 'pairing_rate_limited')
  // Refused means unconsumed: no node row appeared, and a fresh code is refused the same
  // way, so the limit belongs to the peer and not to one code.
  const fresh = await state.issueCode()
  const alsoLimited = await state.pairOverTls(fresh.pairingCode)
  assert.equal(alsoLimited.code, 'pairing_rate_limited')
  assert.equal((await listNodes(state)).length, nodeCountBefore, 'no node was paired by a refused attempt')
  state.legs.L6 = 'PASS'
})

/* ------------------------------------------------------------------- L7 */

test('L7: a member token may not mint a pairing code and is answered node_pair_owner_only', async () => {
  const state = requireFixture()
  const denied = await state.publicJson('/api/v1/nodes/pair', { method: 'POST', session: state.member.session })
  assert.equal(denied.status, 403)
  assert.equal(denied.json?.error?.code, OWNER_ONLY)
  // The same member session may still read the list: only minting a code is Owner-only.
  assert.equal((await state.publicJson('/api/v1/nodes', { session: state.member.session })).status, 200)
  state.legs.L7 = 'PASS'
})

/* ------------------------------------------------------------------- L8 */

test('L8: revoke tells the live socket, refuses the old token and reports revokedAt', async () => {
  const state = requireFixture()
  const live = state.liveNode
  assert.ok(live !== null, 'the node paired in L2 must still be connected')
  const before = await waitForNode(state, live.nodeId, row => row.status === 'online')
  assert.equal(before.status, 'online')

  const revoked = await state.publicJson(`/api/v1/nodes/${live.nodeId}/revoke`, { method: 'POST' })
  assert.equal(revoked.status, 200, 'the Owner revokes the node over the same https channel')
  assert.equal(revoked.json?.nodeId, live.nodeId)

  // The live socket is told and dropped; either signal proves the old channel is dead.
  const frame = await live.socket.waitFor(message => message.type === 'error' && message.code === 'token_revoked', { timeoutMs: 15_000 })
  const closed = frame === null
    ? await Promise.race([live.socket.closed, pause(15_000, null, { ref: false })])
    : null
  if (frame === null) assert.notEqual(closed, null, 'the revoked socket was neither told nor closed')
  state.revokeSignal = frame === null ? 'socket_closed' : 'token_revoked_frame'
  state.revokeCloseReason = frame === null ? String(closed) : null

  // The old credential is refused on a fresh connection, before any pairing.
  const fresh = await connectWebSocket({
    url: `wss://${state.proxy.authority}${CONNECT_PATH}`,
    headers: { origin: state.public.origin },
    ca: state.ca
  })
  assert.equal(fresh.upgraded, true, 'the channel itself still admits a connection; only the token is dead')
  state.sockets.push(fresh)
  const refused = await state.hello(fresh, live.nodeId, live.token)
  assert.equal(refused.type, 'error')
  assert.equal(refused.code, 'token_revoked')
  fresh.close()

  const after = await waitForNode(state, live.nodeId, row => row.status !== 'online')
  assert.match(String(after.revokedAt ?? ''), /^\d{4}-\d{2}-\d{2}T/u, 'GET /nodes keeps the revocation time')
  state.legs.L8 = 'PASS'
})

/* ----------------------------------------------------------------- helpers */

function randomBase32ThatIsNot (known) {
  for (;;) {
    const bytes = randomBytes(5)
    let code = ''
    let accumulator = 0
    let bits = 0
    for (const byte of bytes) {
      accumulator = (accumulator << 8) | byte
      bits += 8
      while (bits >= 5) {
        bits -= 5
        code += BASE32_ALPHABET[(accumulator >> bits) & 0x1f]
      }
      accumulator &= (1 << bits) - 1
    }
    if (bits > 0) code += BASE32_ALPHABET[(accumulator << (5 - bits)) & 0x1f]
    if (!known.includes(code)) return code
  }
}

async function listNodes (state) {
  const answer = await state.publicJson('/api/v1/nodes')
  assert.equal(answer.status, 200, 'GET /nodes answers the Owner')
  return Array.isArray(answer.json?.nodes) ? answer.json.nodes : []
}

/** Presence is written by the attach itself, so a short bounded poll is honest here. */
async function waitForNode (state, nodeId, predicate, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const rows = await listNodes(state)
    last = rows.find(row => row.nodeId === nodeId) ?? null
    if (last !== null && predicate(last)) return last
    await pause(250)
  }
  throw new Error(`node ${nodeId} never reached the expected state: ${JSON.stringify(last)}`)
}

function buildReport (state) {
  return {
    scope: 'loom-v2-node-pair-tls',
    channel: 'https public origin through a loopback TLS proxy',
    legs: { ...state.legs },
    pairingCodeShape: 'eight characters of RFC 4648 Base32 (A-Z2-7)',
    pairingCodeTtlSeconds: PAIRING_TTL_SECONDS,
    pairingTtlKnobHonouredByHost: state.ttlKnobHonored === true,
    pairingFailureBudget: PAIRING_FAILURE_LIMIT,
    pairingFailuresObserved: state.pairingFailures,
    revokeSignal: state.revokeSignal,
    revokeCloseReason: state.revokeCloseReason,
    proxyUpgrades: state.proxy?.stats.upgrades ?? null,
    proxyHttpRequests: state.proxy?.stats.requests ?? null,
    codesIssued: state.issuedCodes.length,
    certificates: 'generated at run time with openssl in the fixture temporary directory; never committed',
    tlsTrust: 'the run-time CA is handed to each TLS client through its own ca option; no NODE_EXTRA_CA_CERTS and no process-wide trust store',
    pairingCodeRedacted: true,
    nodeTokenRedacted: true,
    notes: [
      'the node side is a hand written WebSocket client: the built-in API exposes neither header control nor a refused upgrade',
      'L0 and L2 pair with the same code shape the CLI acceptance now requires',
      'nothing here claims a Runtime load, a model call or an Owner review'
    ]
  }
}

function assertNoSecretInReport (state) {
  const text = JSON.stringify(state.report)
  assert.equal(text.includes(state.memberToken), false, 'the member token must never reach the report')
  for (const code of state.issuedCodes) {
    assert.equal(text.includes(code), false, 'an issued pairing code must never reach the report')
  }
  assert.equal(/\b[0-9a-f]{64}\b/u.test(text), false, 'no 64-hex credential may appear in the report')
}
