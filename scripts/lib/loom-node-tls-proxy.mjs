// Loopback-only TLS termination in front of a plaintext Host listener.
//
// The acceptance it exists for: the Host admits its node channel on the loopback
// listener, or through the configured https public origin only
// (`crates/rovai-web/src/nodes.rs::node_channel_transport`). A test machine has no
// public certificate and no DNS name, so this proxy is the smallest honest stand-in
// for the TLS reverse proxy a deployment uses: a real TLS handshake, real HTTP/1.1
// and a real WebSocket upgrade over it, and a plaintext hop to the Host that still
// carries the *original* `Host` and `Origin` bytes.
//
// Boundary (read before trusting this file):
//   * It binds `127.0.0.1` only and refuses a non-loopback upstream, so it is a test
//     proxy and never a service.
//   * It adds, drops and rewrites no header. `Host` is forwarded byte for byte,
//     because the Host's own admission compares it against its public origin; a
//     rewritten `Host` would make a test prove a channel the product never sees.
//   * It terminates TLS with a certificate the caller generated at run time in a
//     temporary directory. No key and no certificate is committed or cached here.
//   * It keeps no request body, no credential and no pairing code: only counters and
//     the `Host`/`Origin` authorities it forwarded, so a test can prove the traffic
//     really passed through it.
//   * Until `setUpstream` names a port it answers `502 tls_proxy_upstream_unset`
//     instead of guessing an address. The proxy must be listening before the Host
//     starts (the Host's public origin points at this port) while the Host's own
//     plaintext port only exists after it binds, so this order is required.

import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest } from 'node:http'
import { readFileSync } from 'node:fs'

/** The only address this proxy ever listens on. */
export const PROXY_BIND = '127.0.0.1'

const HEADER_TIMEOUT_MS = 30_000
const SOCKET_TIMEOUT_MS = 120_000
/** Bounded so one long-lived proxy cannot grow without limit during a test. */
const OBSERVATION_LIMIT = 64

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isLoopbackAddress (host) {
  return LOOPBACK_HOSTS.has(String(host ?? '').trim().toLowerCase())
}

function assertLoopback (label, host) {
  if (!isLoopbackAddress(host)) {
    throw new RangeError(`${label} must be a loopback address; this proxy never leaves 127.0.0.1 (got ${String(host)})`)
  }
  return String(host).trim().toLowerCase()
}

function assertPort (value) {
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`upstream port must be an integer in 1..65535 (got ${String(value)})`)
  }
  return port
}

/** Fail closed: both files must exist and be real PEM before a listener is created. */
export function readCertificatePair ({ certificatePath, privateKeyPath } = {}) {
  if (typeof certificatePath !== 'string' || certificatePath === '') throw new TypeError('certificatePath is required')
  if (typeof privateKeyPath !== 'string' || privateKeyPath === '') throw new TypeError('privateKeyPath is required')
  const cert = readFileSync(certificatePath)
  const key = readFileSync(privateKeyPath)
  if (!cert.includes('BEGIN CERTIFICATE')) throw new Error(`${certificatePath} is not a PEM certificate`)
  if (!/BEGIN [A-Z ]*PRIVATE KEY/u.test(key.toString('utf8'))) {
    throw new Error(`${privateKeyPath} is not a PEM private key`)
  }
  return { cert, key }
}

/** Write one HTTP/1.1 head onto a raw socket, verbatim headers included. */
function writeHead (socket, statusCode, statusMessage, headers, extra = []) {
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage ?? ''}`.trimEnd()]
  for (const [name, value] of Object.entries(headers ?? {})) {
    for (const single of Array.isArray(value) ? value : [value]) {
      if (single === undefined) continue
      lines.push(`${name}: ${single}`)
    }
  }
  for (const line of extra) lines.push(line)
  socket.write(`${lines.join('\r\n')}\r\n\r\n`)
}

function refuseUnset (res) {
  const body = JSON.stringify({ error: { code: 'tls_proxy_upstream_unset' } })
  res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' })
  res.end(body)
}

/**
 * Start the proxy. Returns the bound port, the exact `https` origin a client must use,
 * and counters that let a test prove the upgrade really went through this listener.
 */
export async function startLoopbackTlsProxy ({
  certificatePath,
  privateKeyPath,
  targetHost = PROXY_BIND,
  targetPort = null
} = {}) {
  const upstream = { host: assertLoopback('upstream host', targetHost), port: null }
  if (targetPort !== null && targetPort !== undefined) upstream.port = assertPort(targetPort)
  const { cert, key } = readCertificatePair({ certificatePath, privateKeyPath })

  const server = createHttpsServer({ cert, key, minVersion: 'TLSv1.2' })
  server.headersTimeout = HEADER_TIMEOUT_MS
  server.requestTimeout = 0
  server.keepAliveTimeout = 5_000

  const clientSockets = new Set()
  const upstreamSockets = new Set()
  const stats = { requests: 0, upgrades: 0, refusals: 0, unset: 0, hostHeaders: [], origins: [] }
  const observe = (list, value) => {
    if (typeof value !== 'string' || value === '') return
    if (list.includes(value) || list.length >= OBSERVATION_LIMIT) return
    list.push(value)
  }

  const upstreamRequest = req => {
    observe(stats.hostHeaders, req.headers.host)
    observe(stats.origins, req.headers.origin)
    return httpRequest({
      host: upstream.host,
      port: upstream.port,
      method: req.method,
      path: req.url,
      // `setHost: false` plus the copied `headers.host` keeps the front authority
      // exactly as the client wrote it.
      headers: { ...req.headers },
      setHost: false,
      agent: false
    })
  }

  server.on('secureConnection', socket => {
    clientSockets.add(socket)
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy())
    socket.on('close', () => clientSockets.delete(socket))
    socket.on('error', () => socket.destroy())
  })

  server.on('request', (req, res) => {
    stats.requests += 1
    if (upstream.port === null) {
      stats.unset += 1
      refuseUnset(res)
      return
    }
    const forward = upstreamRequest(req)
    forward.on('response', response => {
      const code = response.statusCode ?? 502
      const message = response.statusMessage
      // `writeHead(code, message, headers)` only for a real message; the two
      // argument form is `writeHead(code, headers)`.
      if (typeof message === 'string' && message !== '') res.writeHead(code, message, response.headers)
      else res.writeHead(code, response.headers)
      response.pipe(res)
      response.on('error', () => res.destroy())
    })
    forward.on('error', () => {
      if (!res.headersSent) {
        const body = JSON.stringify({ error: { code: 'tls_proxy_upstream_unreachable' } })
        res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' })
        res.end(body)
        return
      }
      res.destroy()
    })
    req.pipe(forward)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    stats.upgrades += 1
    clientSocket.on('error', () => clientSocket.destroy())
    if (upstream.port === null) {
      stats.unset += 1
      const body = JSON.stringify({ error: { code: 'tls_proxy_upstream_unset' } })
      writeHead(clientSocket, 502, 'Bad Gateway', { 'content-type': 'application/json' }, [
        `content-length: ${Buffer.byteLength(body)}`,
        'connection: close'
      ])
      clientSocket.end(body)
      return
    }
    const forward = upstreamRequest(req)

    forward.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      upstreamSockets.add(upstreamSocket)
      upstreamSocket.setTimeout(SOCKET_TIMEOUT_MS, () => upstreamSocket.destroy())
      upstreamSocket.on('close', () => {
        upstreamSockets.delete(upstreamSocket)
        clientSocket.destroy()
      })
      upstreamSocket.on('error', () => upstreamSocket.destroy())
      // The 101 answer is relayed verbatim (including `sec-websocket-accept`) so the
      // client validates the real handshake instead of a synthesized one.
      writeHead(clientSocket, response.statusCode ?? 101, response.statusMessage, response.headers)
      if (upstreamHead?.length) clientSocket.write(upstreamHead)
      if (head?.length) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })

    // A refused upgrade (for example the Host's own channel admission) is relayed as
    // an ordinary HTTP answer with its body, never turned into a 101.
    forward.on('response', response => {
      stats.refusals += 1
      const chunks = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.on('end', () => {
        const body = Buffer.concat(chunks)
        // Framing headers describe the upstream connection, not this one: they are
        // replaced instead of duplicated.
        const headers = Object.fromEntries(Object.entries(response.headers)
          .filter(([name]) => !['content-length', 'transfer-encoding', 'connection', 'keep-alive'].includes(name)))
        writeHead(clientSocket, response.statusCode ?? 502, response.statusMessage, headers, [
          `content-length: ${body.length}`,
          'connection: close'
        ])
        if (body.length > 0) clientSocket.write(body)
        clientSocket.end()
      })
      response.on('error', () => clientSocket.destroy())
    })

    forward.on('error', () => clientSocket.destroy())
    forward.end()
  })

  server.on('clientError', (error, socket) => {
    server.emit('tlsProxyClientError', error)
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n')
  })

  await new Promise((resolve, reject) => {
    const onError = error => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, PROXY_BIND)
  })
  // After a successful bind an unexpected error must not crash the test process.
  server.on('error', () => {})

  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : null
  if (!Number.isSafeInteger(port) || port < 1) {
    await new Promise(resolve => server.close(resolve))
    throw new Error('the TLS proxy did not bind a port')
  }

  return {
    bind: PROXY_BIND,
    port,
    authority: `${PROXY_BIND}:${port}`,
    origin: `https://${PROXY_BIND}:${port}`,
    get upstream () { return { ...upstream, origin: upstream.port === null ? null : `http://${upstream.host}:${upstream.port}` } },
    stats,
    setUpstream ({ targetHost: host = upstream.host, targetPort } = {}) {
      const nextHost = assertLoopback('upstream host', host)
      const nextPort = assertPort(targetPort)
      upstream.host = nextHost
      upstream.port = nextPort
      return { host: nextHost, port: nextPort, origin: `http://${nextHost}:${nextPort}` }
    },
    async close () {
      const closed = new Promise(resolve => server.close(() => resolve()))
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      for (const socket of clientSockets) {
        try { socket.destroy() } catch { /* already gone */ }
      }
      for (const socket of upstreamSockets) {
        try { socket.destroy() } catch { /* already gone */ }
      }
      await closed
    }
  }
}
