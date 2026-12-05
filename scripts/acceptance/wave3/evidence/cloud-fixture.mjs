// Internal source: scripts/lib/cloud-member-lifecycle.test.mjs (provider + Host setup).
// OAuth alone is simulated. All business/auth decisions are made by the packaged Host.
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { connect as connectNet, createServer as createNetServer } from 'node:net'
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { launchHost, within } from '../../../lib/host-test-client.mjs'
import { coreDataDirectoryArguments } from '../../../lib/runtime-camp-files-root.mjs'
import { errorDetails, redactText } from './diagnostics.mjs'

export function inside(root, path) {
  const rel = relative(resolve(root), resolve(path))
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) throw Error('Path must be below fixture root')
  return resolve(path)
}

export async function startProviderFixture() {
  const clients = { github: { id: 'fixture-github-client', secret: randomUUID() }, google: { id: 'fixture-google-client', secret: randomUUID() } }
  const profiles = {
    owner: { id: 4242, login: 'fixture-owner', name: 'Fixture Owner', email: 'owner@fixture.test', avatar_url: null },
    a: { id: 5151, login: 'fixture-a', name: 'Fixture A', email: 'a@fixture.test', avatar_url: null }
  }
  const routes = {
    '/login/oauth/authorize': ['github', 'authorize'], '/login/oauth/access_token': ['github', 'token'], '/user': ['github', 'profile'],
    '/o/oauth2/v2/auth': ['google', 'authorize'], '/token': ['google', 'token'], '/oauth2/v3/userinfo': ['google', 'profile']
  }
  const pending = new Map(), tokens = new Map()
  let account = 'owner'
  const server = createServer((req, res) => {
    const send = (status, body = '', headers = {}) => { res.writeHead(status, { 'cache-control': 'no-store', ...headers }); res.end(body) }
    void (async () => {
      const url = new URL(req.url, 'http://fixture.invalid'), route = routes[url.pathname]
      if (!route) return send(404)
      const [provider, kind] = route
      if (kind === 'authorize') {
        const p = url.searchParams, redirect = p.get('redirect_uri')
        if (req.method !== 'GET' || p.get('client_id') !== clients[provider].id || p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.get('code_challenge') ?? '') || !p.get('state') || !redirect || new URL(redirect).hostname !== '127.0.0.1') return send(400)
        const code = randomUUID()
        pending.set(code, { provider, redirect, challenge: p.get('code_challenge'), account })
        return send(302, '', { location: `${redirect}?code=${code}&state=${encodeURIComponent(p.get('state'))}` })
      }
      if (kind === 'token') {
        if (req.method !== 'POST') return send(405)
        let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 16384) return send(413) }
        const p = new URLSearchParams(body), record = pending.get(p.get('code'))
        if (!record || record.provider !== provider || p.get('grant_type') !== 'authorization_code' || p.get('client_id') !== clients[provider].id || p.get('client_secret') !== clients[provider].secret || p.get('redirect_uri') !== record.redirect || createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url') !== record.challenge) return send(400)
        pending.delete(p.get('code'))
        const token = randomUUID(); tokens.set(token, { provider, account: record.account })
        return send(200, JSON.stringify({ access_token: token, token_type: 'bearer' }), { 'content-type': 'application/json' })
      }
      const entry = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''))
      if (req.method !== 'GET' || !entry || entry.provider !== provider) return send(401)
      const profile = provider === 'github' ? profiles[entry.account] : { sub: 'fixture-google', email: 'google@fixture.test', email_verified: true, name: 'Fixture Google' }
      send(200, JSON.stringify(profile), { 'content-type': 'application/json' })
    })().catch(() => { if (!res.headersSent) send(500); else res.end() })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { origin: `http://127.0.0.1:${server.address().port}`, clients,
    select(value) { if (!profiles[value]) throw Error('Unknown fixture account'); account = value },
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }) }
}

export async function cleanupFixture(root) {
  // Internal lifecycle fixture cleanup: restore traverse-only tenant directories,
  // never follow symlinks. The runner supplies only its own out/repo root.
  async function relax(path) {
    const st = await lstat(path).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return
    await chmod(path, 0o700)
    for (const name of await readdir(path)) await relax(join(path, name))
  }
  await relax(root)
  await rm(root, { recursive: true, force: true })
}

export async function freeLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(err => err ? rejectPort(err) : resolvePort(port))
    })
  })
}

async function startLoopbackShaper(targetPort) {
  let serverToClientBps = 0
  const sockets = new Set()
  const server = createNetServer(client => {
    const upstream = connectNet(targetPort, '127.0.0.1')
    sockets.add(client); sockets.add(upstream)
    let sent = 0
    const cleanup = () => { sockets.delete(client); sockets.delete(upstream); client.destroy(); upstream.destroy() }
    client.on('error', cleanup); upstream.on('error', cleanup)
    client.on('close', () => { sockets.delete(client); upstream.end() })
    upstream.on('close', () => { sockets.delete(upstream); client.end() })
    client.pipe(upstream)
    upstream.on('data', chunk => {
      if (client.destroyed) return
      sent += chunk.length
      const bps = serverToClientBps
      if (bps > 0 && sent > 1024 * 1024) {
        upstream.pause()
        const delayMs = Math.max(1, Math.round((chunk.length / bps) * 1000))
        const written = client.write(chunk)
        const resume = () => { if (!upstream.destroyed) upstream.resume() }
        if (written) setTimeout(resume, delayMs)
        else client.once('drain', () => setTimeout(resume, delayMs))
      } else if (!client.write(chunk)) {
        upstream.pause()
        client.once('drain', () => { if (!upstream.destroyed) upstream.resume() })
      }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    setServerToClientBps(bps) { serverToClientBps = Number.isFinite(bps) && bps > 0 ? bps : 0 },
    close: () => new Promise(resolve => { for (const s of sockets) s.destroy(); server.close(() => resolve()) })
  }
}

export async function startCloudFixture({ out, binary, uiDirectory, uploadMaxBytes, mailSink }) {
  if (process.platform !== 'linux' || !binary || !uiDirectory) throw Object.assign(Error('Linux packaged Host and UI required'), { blocked: true })
  binary = await realpath(binary); uiDirectory = await realpath(uiDirectory)
  const root = inside(out, join(out, 'repo')), home = join(root, 'home'), data = join(root, 'core')
  await mkdir(home, { recursive: true, mode: 0o700 }); await mkdir(data, { mode: 0o700 })
  let provider, host, shaper
  const close = async () => { try { await shaper?.close() } finally { try { await host?.close() } finally { try { await provider?.close() } finally { await cleanupFixture(root) } } } }
  try {
    provider = await startProviderFixture()
    const mailEnv = mailSink?.origin ? { LOOM_MAIL_FROM: 'loom-acceptance@fixture.test', LOOM_MAIL_TRANSPORT: 'http', LOOM_MAIL_API_URL: `${mailSink.origin}/emails`, LOOM_MAIL_API_KEY: 'disposable-test-key' } : {}
    host = launchHost(binary, [...coreDataDirectoryArguments(data, { homeDirectory: home }), '--skill-library-root', join(data, 'skills'), '--mcp-config-path', join(data, 'mcp.json')], {
      cwd: root, requestTimeoutMs: 60000,
      env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
        LOOM_DEPLOYMENT_MODE: 'server', LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1', LOOM_OWNER_GITHUB_ID: '4242', LOOM_OWNER_GITHUB_LOGIN: 'fixture-owner',
        LOOM_GITHUB_CLIENT_ID: provider.clients.github.id, LOOM_GITHUB_CLIENT_SECRET: provider.clients.github.secret,
        LOOM_GITHUB_OAUTH_BASE_URL: provider.origin, LOOM_GITHUB_API_BASE_URL: provider.origin,
        LOOM_GOOGLE_CLIENT_ID: provider.clients.google.id, LOOM_GOOGLE_CLIENT_SECRET: provider.clients.google.secret,
        LOOM_GOOGLE_OAUTH_BASE_URL: provider.origin, LOOM_GOOGLE_API_BASE_URL: provider.origin,
        ...mailEnv,
        ...(Number.isSafeInteger(uploadMaxBytes) && uploadMaxBytes > 0 ? { ROVAI_WEB_UPLOAD_MAX_BYTES: String(uploadMaxBytes) } : {}) }
    })
    await within(host.ready, 90000, 'Host readiness')
    const webPort = await freeLoopbackPort()
    shaper = await startLoopbackShaper(webPort)
    const web = await host.request('host.web.start', { listen: `127.0.0.1:${webPort}`, publicOrigin: shaper.origin, uiDirectory })
    if (new URL(web.origin).hostname !== '127.0.0.1') throw Error('Non-loopback Host refused')
    const claimCode = await within((async () => { const deadline = Date.now() + 29000; while (Date.now() < deadline) {
      const match = /one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(host.stderr())
      if (match) return match[1]
      await new Promise(resolve => setTimeout(resolve, 25))
    } throw Error('Claim code unavailable') })(), 30000, 'claim readiness')
    return { root, home, data, origin: shaper.origin, claimCode, legacyToken: web.administratorToken, provider, setServerToClientBps: shaper.setServerToClientBps, close }
  } catch (error) {
    // Startup diagnostics are retained locally instead of suppressed: the packaged Host's
    // stderr tail, the real error name/message/stack and any HTTP/exit facts are written to
    // a redacted JSON file BEFORE teardown. Only exact credential values and the one-time
    // claim code are replaced; the manifest inventories this file as GLOBAL evidence.
    const fixtureSecrets = [provider?.clients?.github?.secret, provider?.clients?.google?.secret]
      .filter(value => typeof value === 'string' && value)
    const claimCodePattern = /(one-time Owner GitHub claim code:\s*)[A-Za-z0-9_-]+/g
    let hostStderrTail = ''
    try {
      hostStderrTail = redactText(String(host?.stderr?.() ?? '').slice(-8192), fixtureSecrets)
        .replace(claimCodePattern, '$1[REDACTED]')
    } catch { /* the Host stderr is diagnostic only */ }
    let details
    try {
      details = JSON.parse(JSON.stringify(errorDetails(error, fixtureSecrets)).replace(claimCodePattern, '$1[REDACTED]'))
    } catch { details = { name: 'Error', message: 'Cloud fixture startup failed' } }
    let diagnosticsPath = null
    try {
      await mkdir(join(out, 'logs'), { recursive: true })
      diagnosticsPath = join(out, 'logs', 'cloud-fixture-startup.json')
      await writeFile(diagnosticsPath, JSON.stringify({ at: new Date().toISOString(), fixture: 'cloud', error: details, hostStderrTail }, null, 2) + '\n')
    } catch { diagnosticsPath = null }
    await close().catch(() => {})
    throw Object.assign(Error(`Cloud fixture startup failed${diagnosticsPath ? `; diagnostics: ${diagnosticsPath}` : ''}`), { details, diagnosticsPath, cause: error })
  }
}
