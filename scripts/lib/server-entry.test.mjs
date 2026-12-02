import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile, readdir, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { launchHost } from './host-test-client.mjs'

const root = resolve(import.meta.dirname, '../..')
const executable = process.platform === 'win32' ? 'loom-server.exe' : 'loom-server'
const binary = process.env.ROVAI_SERVER_BIN ?? join(root, 'target/debug', executable)
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version

// Exact provider paths `crates/loom-web/src/oauth.rs` joins onto the base URL.
const GITHUB_PATHS = { authorize: '/login/oauth/authorize', token: '/login/oauth/access_token', profile: '/user' }
const GITHUB_CLIENT = { id: 'fixture-github-client', secret: 'fixture-github-secret' }
// One fixed GitHub id is pinned as the Server Owner, so a first bind can only
// ever become that one identity.
const OWNER_GITHUB_ID = 4242
const OWNER_GITHUB_LOGIN = 'fixture-owner'

/** Loopback GitHub. The token exchange checks the real S256 PKCE verifier. */
async function startGithubProvider() {
  const pending = new Map()
  const tokens = new Map()
  const seen = { authorize: 0, tokenExchanges: 0, profiles: 0 }
  const profile = { id: OWNER_GITHUB_ID, login: OWNER_GITHUB_LOGIN, name: 'Fixture Owner', email: 'owner@fixture.test', avatar_url: null }
  const handle = async (request, response) => {
    const send = (status, headers = {}, body = '') => {
      response.writeHead(status, { 'cache-control': 'no-store', ...headers })
      response.end(body)
    }
    const url = new URL(request.url ?? '/', 'http://fixture.invalid')
    if (url.pathname === GITHUB_PATHS.authorize) {
      if (request.method !== 'GET') return send(405)
      const params = url.searchParams
      if (params.get('response_type') !== 'code' || params.get('client_id') !== GITHUB_CLIENT.id) return send(400)
      // A code is only issued for a real S256 challenge and a bound redirect.
      if (params.get('code_challenge_method') !== 'S256' || (params.get('code_challenge') ?? '').length !== 43) return send(400)
      const redirect = params.get('redirect_uri')
      const state = params.get('state')
      if (!redirect || !state) return send(400)
      const code = randomUUID().replaceAll('-', '')
      pending.set(code, { challenge: params.get('code_challenge'), redirect })
      seen.authorize += 1
      return send(302, { location: `${redirect}?code=${code}&state=${encodeURIComponent(state)}` })
    }
    if (url.pathname === GITHUB_PATHS.token) {
      if (request.method !== 'POST') return send(405)
      let raw = ''
      for await (const chunk of request) raw += chunk
      const form = new URLSearchParams(raw)
      const json = (status, value) => send(status, { 'content-type': 'application/json' }, JSON.stringify(value))
      const record = pending.get(form.get('code'))
      if (form.get('grant_type') !== 'authorization_code' || !record) return json(400, { error: 'invalid_grant' })
      if (form.get('client_id') !== GITHUB_CLIENT.id || form.get('client_secret') !== GITHUB_CLIENT.secret) return json(401, { error: 'invalid_client' })
      if (form.get('redirect_uri') !== record.redirect) return json(400, { error: 'invalid_grant' })
      // PKCE is enforced, not described: a wrong verifier cannot exchange the code.
      if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== record.challenge) return json(400, { error: 'invalid_grant' })
      pending.delete(form.get('code'))
      const token = randomUUID().replaceAll('-', '')
      tokens.set(token, profile)
      seen.tokenExchanges += 1
      return json(200, { access_token: token, token_type: 'bearer' })
    }
    if (url.pathname !== GITHUB_PATHS.profile) return send(404)
    if (request.method !== 'GET') return send(405)
    const entry = tokens.get((request.headers.authorization ?? '').replace(/^Bearer /, ''))
    if (!entry) return send(401)
    seen.profiles += 1
    return send(200, { 'content-type': 'application/json' }, JSON.stringify(entry))
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => { try { response.writeHead(500); response.end() } catch { /* the peer already closed */ } })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })
  }
}

test('Server default root is account scoped and independent of working directory', async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-server-paths-')))
  try {
    assert.match(execFileSync(binary, ['--help'], { cwd: fixture, encoding: 'utf8' }), /\[default: 127\.0\.0\.1:8767\]/)
    const paths = JSON.parse(execFileSync(binary, ['paths'], { cwd: fixture, encoding: 'utf8' }))
    assert.equal(paths.dataDir, join(process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME, '.rovai-server'))
    assert.equal(paths.database, join(paths.dataDir, 'rovai.sqlite'))
    // `paths` retains the frozen bootstrap field across the public Thread rename.
    assert.equal(typeof paths.runtimeCampFilesRoot, 'string')
    assert.ok(paths.runtimeCampFilesRoot.startsWith(join(paths.dataDir, 'instances') + sep))
    assert.deepEqual(await readdir(fixture), [])
    assert.throws(() => execFileSync(binary, ['--data-dir', 'relative', 'paths'], { stdio: 'pipe' }))
  } finally { await rm(fixture, { recursive: true, force: true }) }
})

// Owns the installed-entry -> shared Core -> HTTP -> persistent root seam.
// HOME is overridden only in the isolated child process, never in the test
// runner or user's shell. No Runtime/model is launched.
test('Native Server default and custom roots retain data and token, reject another owner, and never write Desktop resources', {
  timeout: 120_000,
  skip: process.platform === 'win32' ? 'Windows console shutdown requires its native console acceptance; path and installer checks run independently' : false
}, async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-server-entry-')))
  const home = join(fixture, 'account'), install = join(fixture, 'program'), desktop = join(home, '.rovai')
  await mkdir(join(desktop, 'skills'), { recursive: true })
  let installedBinary = join(install, executable)
  if (process.env.ROVAI_SERVER_RELEASE_DIR) {
    const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
    execFileSync('/bin/sh', [join(root, 'scripts/install-server.sh'), '--version', version, '--from-dir', process.env.ROVAI_SERVER_RELEASE_DIR, '--prefix', install, '--bin-dir', join(fixture, 'bin'), '--no-modify-path'], { env: { ...process.env, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, stdio: 'pipe' })
    // Exercise the user-facing PATH symlink, not just the revision binary.
    installedBinary = join(fixture, 'bin', executable)
  } else {
    await mkdir(join(install, 'web-ui'), { recursive: true }); await cp(binary, installedBinary)
    await writeFile(join(install, 'web-ui/index.html'), '<!doctype html><title>Matched package UI</title><h1>Shared Host</h1>')
  }
  const hostBinary = process.env.ROVAI_HOST_BIN ?? join(root, 'target/debug/loom-host')
  const isolatedEnvironment = { ...process.env, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  const desktopPaths = JSON.parse(execFileSync(hostBinary, ['prepare', '--data-dir', join(fixture, 'desktop-data')], { env: isolatedEnvironment, encoding: 'utf8' }))
  console.log(JSON.stringify({ channel: 'automatic_acceptance', name: 'parallel-desktop-host', dataDir: desktopPaths.dataDir, skillLibraryRoot: join(desktop, 'skills'), mcpConfigPath: join(desktop, 'mcp.json'), runtime: false }))
  const desktopHost = launchHost(hostBinary, ['--data-dir', desktopPaths.dataDir, '--skill-library-root', join(desktop, 'skills'), '--mcp-config-path', join(desktop, 'mcp.json'), '--runtime-camp-files-root', desktopPaths.runtimeCampFilesRoot], { cwd: fixture, env: isolatedEnvironment })
  // The standalone Server keeps no administrator Token door, so its single
  // pinned Owner can only be admitted through this loopback S256 PKCE provider.
  // A wrong verifier cannot mint a Session; every value is a fixture.
  const provider = await startGithubProvider()
  const processes = []
  const serverEnvironment = {
    ...process.env, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LOOM_DEPLOYMENT_MODE: 'server',
    LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1',
    LOOM_OWNER_GITHUB_ID: String(OWNER_GITHUB_ID),
    LOOM_OWNER_GITHUB_LOGIN: OWNER_GITHUB_LOGIN,
    LOOM_GITHUB_CLIENT_ID: GITHUB_CLIENT.id,
    LOOM_GITHUB_CLIENT_SECRET: GITHUB_CLIENT.secret,
    LOOM_GITHUB_OAUTH_BASE_URL: provider.origin,
    LOOM_GITHUB_API_BASE_URL: provider.origin
  }
  const start = args => {
    const child = spawn(installedBinary, [...args, '--listen', '127.0.0.1:0'], { cwd: fixture, env: serverEnvironment, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''; let resolveReady, rejectReady
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject }); void ready.catch(() => {})
    const collect = chunk => { output += chunk; if (output.includes('· Ready')) resolveReady() }
    child.stdout.on('data', collect); child.stderr.on('data', collect)
    const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => { rejectReady(new Error(output)); resolve({ code, signal }) }) })
    const host = { child, ready, closed, output: () => output, origin: () => /Address  (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1] }
    processes.push(host); return host
  }
  const wait = promise => Promise.race([promise, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Server entry step timed out')), 20000); timer.unref() })])
  const request = async (host, bearer, operation, params = {}) => {
    const deadline = Date.now() + 15_000
    for (;;) {
      const response = await fetch(`${host.origin()}/api/v1/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ operation, params }) })
      const result = await response.json(); assert.equal(response.status, 200)
      if (result.error?.code === 'subsystem_unavailable' && result.error?.details?.state === 'initializing' && Date.now() < deadline) { await delay(50); continue }
      assert.equal(result.error, null, JSON.stringify(result.error)); return result.result
    }
  }
  // The personal Desktop Host keeps the legacy administrator Token door.
  const call = async (host, token, operation, params = {}) => {
    const login = await loginWithAdministratorToken(host, token)
    assert.equal(login.status, 200)
    const session = await login.json()
    return request(host, session.token, operation, params)
  }
  // A standalone Server admits the Owner's own OAuth Session and nothing else.
  const sessionCall = (host, session, operation, params = {}) => request(host, session.token, operation, params)
  const loginWithAdministratorToken = (host, token) => fetch(`${host.origin()}/api/v1/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ protocolVersion: 5, administratorToken: token }) })
  // The one-time Owner claim code is printed once to the Server's own stderr, so
  // it reaches that instance's diagnostics log. It is read here, never echoed.
  const ownerClaimCode = async (host, data) => {
    const deadline = Date.now() + 15_000
    for (;;) {
      const log = await readFile(join(data, 'logs/server.log'), 'utf8').catch(() => '')
      const match = /loom-web: one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(`${log}\n${host.output()}`)
      if (match) return match[1]
      if (Date.now() >= deadline) throw new Error('the Owner claim code was never issued')
      await delay(50)
    }
  }
  // Owner first bind, exactly as a browser performs it: start (same Origin) ->
  // provider authorize -> callback with its state cookie -> single-use
  // #login-ticket -> login-ticket Session. No administrator Token is involved.
  const ownerSession = async (host, data) => {
    const begin = await fetch(`${host.origin()}/api/v1/auth/oauth/github/start`, { method: 'POST', headers: { Origin: host.origin(), 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: 'claimOwner', bootstrapCode: await ownerClaimCode(host, data) }) })
    assert.equal(begin.status, 200)
    const redirectUrl = (await begin.json()).redirectUrl
    const redirect = new URL(redirectUrl)
    assert.equal(redirect.origin, provider.origin)
    assert.equal(redirect.pathname, GITHUB_PATHS.authorize)
    const query = redirect.searchParams
    assert.equal(query.get('response_type'), 'code')
    assert.equal(query.get('client_id'), GITHUB_CLIENT.id)
    assert.equal(query.get('code_challenge_method'), 'S256')
    assert.match(query.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/)
    const [pair, ...attributes] = (begin.headers.get('set-cookie') ?? '').split(';').map(part => part.trim())
    const [cookie, value] = pair.split('=')
    assert.match(cookie, /^loom_oauth_[A-Za-z0-9_-]{43}$/)
    assert.match(value, /^[A-Za-z0-9_-]{43}$/)
    assert.ok(attributes.includes('HttpOnly') && attributes.includes('Path=/api/v1/auth/oauth'), 'the state cookie stays on the OAuth callback path')
    const grant = await fetch(redirect, { redirect: 'manual' })
    assert.equal(grant.status, 302)
    const granted = new URL(grant.headers.get('location'))
    const code = granted.searchParams.get('code')
    const state = granted.searchParams.get('state')
    assert.match(code, /^[0-9a-f]{32}$/)
    assert.match(state, /^[A-Za-z0-9_-]{43}$/)
    // A browser navigation carries no Origin; the callback is admitted by its own
    // bounded query allowlist plus the state cookie set by the start response.
    const callback = await fetch(`${host.origin()}/api/v1/auth/oauth/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { Cookie: `${cookie}=${value}` } })
    assert.equal(callback.status, 302)
    const ticket = /^\/#login-ticket=([0-9a-f]{64})$/.exec(callback.headers.get('location') ?? '')?.[1]
    assert.ok(ticket, 'a complete provider round trip yields the single-use login ticket')
    const login = await fetch(`${host.origin()}/api/v1/login-ticket`, { method: 'POST', headers: { Origin: host.origin(), 'Content-Type': 'application/json' }, body: JSON.stringify({ protocolVersion: 5, ticket }) })
    assert.equal(login.status, 200)
    const session = await login.json()
    assert.ok(session.token && session.clientId && session.editorProof, 'the Session carries its own Bearer, client id and editor proof')
    assert.ok(Number.isSafeInteger(session.expiresAt))
    assert.equal(session.cloudUser.role, 'owner')
    const policy = await (await fetch(`${host.origin()}/api/v1/auth/status`)).json()
    assert.equal(policy.settings.ownerGithubBound, true)
    assert.equal(policy.settings.ownerGithubId, String(OWNER_GITHUB_ID))
    assert.equal(policy.settings.ownerGithubLogin, OWNER_GITHUB_LOGIN)
    return session
  }
  const desktopCall = async (operation, params = {}) => {
    const deadline = Date.now() + 15_000
    for (;;) {
      try { return await desktopHost.request(operation, params) }
      catch (error) {
        if (error?.code !== 'subsystem_unavailable' || error?.details?.state !== 'initializing' || Date.now() >= deadline) throw error
        await delay(50)
      }
    }
  }
  try {
    await wait(desktopHost.ready)
    const desktopConfig = await desktopCall('mcp.config.get')
    assert.equal((await desktopCall('mcp.servers.create', { expectedConfigDigest: desktopConfig.configDigest, definitionJson: JSON.stringify({ mcpServers: { 'desktop-only': { command: 'not-executed-fixture', args: [] } } }) })).status, 'ok')
    const desktopSource = join(fixture, 'desktop-only-skill'); await mkdir(desktopSource)
    await writeFile(join(desktopSource, 'SKILL.md'), '---\nname: desktop-only-skill\ndescription: Parallel Desktop isolation fixture.\n---\nNever executed.\n')
    const desktopImport = await desktopCall('skills.import.inspect', { path: desktopSource })
    assert.equal(desktopImport.candidates.length, 1, JSON.stringify(desktopImport.rejectedCandidates))
    assert.equal((await desktopCall('skills.import.commit', { commandId: randomUUID(), command: { stagingToken: desktopImport.stagingToken, candidateName: desktopImport.candidates[0].name, expectedDigest: desktopImport.candidates[0].contentDigest, expectedSkillVersion: null, confirmUpdate: false } })).status, 'applied')
    const desktopBaseline = { mcp: await readFile(join(desktop, 'mcp.json'), 'utf8'), skills: await desktopCall('skills.list'), instances: await readdir(join(desktop, 'instances')) }
    const desktopWeb = await desktopHost.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory: join(install, process.env.ROVAI_SERVER_RELEASE_DIR ? 'current/web-ui' : 'web-ui') })
    assert.equal((await call({ origin: () => desktopWeb.origin }, desktopWeb.administratorToken, 'mcp.config.get')).configDigest, (await desktopCall('mcp.config.get')).configDigest)
    await assert.rejects(access(join(home, '.rovai-server')), { code: 'ENOENT' })
    for (const [name, args, data] of [['default', [], join(home, '.rovai-server')], ['custom', ['--data-dir', join(fixture, 'custom')], join(fixture, 'custom')]]) {
      console.log(JSON.stringify({ channel: 'automatic_acceptance', name, dataDir: data, skillLibraryRoot: join(data, 'skills'), mcpConfigPath: join(data, 'mcp.json'), runtime: false }))
      const first = start(args); await wait(first.ready)
      assert.ok(first.origin(), first.output())
      const token = await readFile(join(data, 'server-token'), 'utf8')
      assert.equal(first.output().includes(token), false)
      assert.ok(first.output().includes(`LOOM Server ${version} · Ready`))
      assert.match(first.output(), /Foreground/)
      assert.equal(first.output().includes('Host Core is ready'), false)
      assert.equal(first.output().includes('\x1b['), false)
      assert.ok((await fetch(first.origin())).status === 200)
      // The retained Token still opens nothing on a Server, whatever its value.
      const closedDoor = await loginWithAdministratorToken(first, token)
      assert.equal(closedDoor.status, 404)
      assert.equal((await closedDoor.json()).error.code, 'resource_not_found')
      // The only door is the pinned Owner's own loopback GitHub first bind.
      const session = await ownerSession(first, data)
      const config = await sessionCall(first, session, 'mcp.config.get')
      assert.equal(config.servers.some(server => server.name === 'desktop-only'), false)
      const created = await sessionCall(first, session, 'mcp.servers.create', { expectedConfigDigest: config.configDigest, definitionJson: JSON.stringify({ mcpServers: { 'server-only': { command: 'not-executed-fixture', args: [] } } }) })
      assert.equal(created.status, 'ok')
      const source = join(fixture, `${name}-skill`); await mkdir(source)
      await writeFile(join(source, 'SKILL.md'), `---\nname: ${name}-skill\ndescription: Isolated Server storage acceptance.\n---\nThis skill is stored, never executed.\n`)
      const inspected = await sessionCall(first, session, 'skills.import.inspect', { path: source })
      assert.equal(inspected.candidates.length, 1)
      const imported = await sessionCall(first, session, 'skills.import.commit', { commandId: randomUUID(), command: { stagingToken: inspected.stagingToken, candidateName: inspected.candidates[0].name, expectedDigest: inspected.candidates[0].contentDigest, expectedSkillVersion: null, confirmUpdate: false } })
      assert.equal(imported.status, 'applied', JSON.stringify(imported))
      const skills = await sessionCall(first, session, 'skills.list'); assert.ok(skills.some(skill => skill.name === `${name}-skill`))
      if (process.env.ROVAI_SERVER_RELEASE_DIR) {
        const toolbox = await sessionCall(first, session, 'toolbox.list')
        assert.equal(toolbox.length, 5)
        assert.ok(toolbox.every(skill => skill.sourceError === null), JSON.stringify(toolbox))
      }
      assert.equal(skills.some(skill => skill.name === 'desktop-only-skill'), false)
      assert.equal(desktopHost.child.exitCode, null, 'Desktop Host remains live beside Server')
      assert.equal(await readFile(join(desktop, 'mcp.json'), 'utf8'), desktopBaseline.mcp)
      assert.deepEqual(await desktopCall('skills.list'), desktopBaseline.skills)
      await access(join(data, 'rovai.sqlite')); await access(join(data, 'mcp.json')); await access(join(data, 'skills')); await access(join(data, 'logs/server.log'))
      const instances = await readdir(join(data, 'instances')); assert.equal(instances.length, 1)
      await access(join(data, 'instances', instances[0], 'runtime-files/.runtime-camp-files-root.json'))
      // The durable credential is the Owner's own OAuth Session: a Server never
      // reopens the administrator Token door, not even for its own Token file.
      const loginBeforeExit = await loginWithAdministratorToken(first, token)
      assert.equal(loginBeforeExit.status, 404)
      const durableSession = session
      const before = await sessionCall(first, session, 'navigation.snapshot')
      const second = start(args); assert.equal((await wait(second.closed)).code, 1); assert.match(second.output(), /owned_by_active_core/)
      first.child.kill('SIGTERM'); assert.deepEqual(await wait(first.closed), { code: 0, signal: null }, first.output())
      const reopened = start(args); await wait(reopened.ready)
      assert.equal(await readFile(join(data, 'server-token'), 'utf8'), token)
      assert.equal(execFileSync(installedBinary, [...args, 'token'], { env: isolatedEnvironment, encoding: 'utf8' }).trim(), token)
      const closedAfterRestart = await loginWithAdministratorToken(reopened, token)
      assert.equal(closedAfterRestart.status, 404)
      const restoredSession = await fetch(`${reopened.origin()}/api/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${durableSession.token}` }, body: JSON.stringify({ editor: { clientId: durableSession.clientId, proof: durableSession.editorProof } }) })
      assert.equal(restoredSession.status, 200)
      assert.equal((await restoredSession.json()).expiresAt, durableSession.expiresAt)
      assert.deepEqual(await sessionCall(reopened, durableSession, 'navigation.snapshot'), before)
      assert.equal((await sessionCall(reopened, durableSession, 'mcp.config.get')).configDigest, created.config.configDigest)
      assert.deepEqual(await sessionCall(reopened, durableSession, 'skills.list'), skills)
      reopened.child.kill(name === 'default' ? 'SIGHUP' : 'SIGINT'); assert.deepEqual(await wait(reopened.closed), { code: 0, signal: null }, reopened.output())
      assert.match(await readFile(join(data, 'logs/server.log'), 'utf8'), /Host Core stopped after durable settlement/)
      assert.equal((await readFile(join(data, 'logs/server.log'), 'utf8')).includes(token), false)
      // A previously admitted instance with a lost DB must not become a fresh empty instance.
      await rm(join(data, 'rovai.sqlite'))
      const lostDatabase = start(args); assert.equal((await wait(lostDatabase.closed)).code, 1)
      await assert.rejects(access(join(data, 'rovai.sqlite')), { code: 'ENOENT' })
    }
    // Two independent Servers, two real PKCE exchanges, and no Session ever came
    // from an administrator Token.
    assert.equal(provider.seen.tokenExchanges, 2, JSON.stringify(provider.seen))
    assert.ok(provider.seen.profiles >= 2)
    assert.equal(await readFile(join(desktop, 'mcp.json'), 'utf8'), desktopBaseline.mcp)
    assert.deepEqual(await desktopCall('skills.list'), desktopBaseline.skills)
    assert.deepEqual(await readdir(join(desktop, 'instances')), desktopBaseline.instances)
    const desktopRoot = start(['--data-dir', desktop]); assert.equal((await wait(desktopRoot.closed)).code, 1); assert.match(desktopRoot.output(), /server_legacy_layout/)
    assert.equal(await readFile(join(desktop, 'mcp.json'), 'utf8'), desktopBaseline.mcp)
    await assert.rejects(access(join(desktop, 'server-layout.json')), { code: 'ENOENT' })
    const legacy = join(fixture, 'legacy'); await mkdir(legacy); await writeFile(join(legacy, 'rovai.sqlite'), 'legacy sentinel')
    const refused = start(['--data-dir', legacy]); assert.equal((await wait(refused.closed)).code, 1); assert.match(refused.output(), /server_legacy_layout/)
    assert.equal(await readFile(join(legacy, 'rovai.sqlite'), 'utf8'), 'legacy sentinel')
    assert.deepEqual(await readdir(legacy), ['rovai.sqlite'])
    const outside = join(fixture, 'outside'); await mkdir(outside)
    const alias = join(fixture, 'alias'); await symlink(outside, alias)
    const throughAlias = start(['--data-dir', join(alias, 'new-root')])
    assert.equal((await wait(throughAlias.closed)).code, 1); assert.match(throughAlias.output(), /symlink component/)
    assert.deepEqual(await readdir(outside), [], 'path checks must precede preparation through a symlink ancestor')
    const oldDefault = join(desktop, 'server'); await mkdir(oldDefault); await writeFile(join(oldDefault, 'rovai.sqlite'), 'old preview')
    const oldDefaultHint = start([]); assert.equal((await wait(oldDefaultHint.closed)).code, 1); assert.match(oldDefaultHint.output(), /previous preview data exists/)
    assert.equal(await readFile(join(oldDefault, 'rovai.sqlite'), 'utf8'), 'old preview')
  } finally {
    await desktopHost.close()
    for (const host of processes) { if (host.child.exitCode === null && host.child.signalCode === null) host.child.kill('SIGKILL'); await wait(host.closed).catch(() => {}) }
    await provider.close()
    await rm(fixture, { recursive: true, force: true })
  }
})

// Uses real POSIX controlling terminals. Never prints the fixture credential,
// including on assertion failure; only boolean observations leave the child.
test('interactive Server shows the retained token outside diagnostics and settles terminal hangup', {
  timeout: 90_000,
  skip: process.platform === 'win32' ? 'POSIX PTY evidence; Windows console closure is qualified separately' : false
}, async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-server-terminal-')))
  const ui = join(fixture, 'web-ui'); await mkdir(ui); await writeFile(join(ui, 'index.html'), '<!doctype html><title>Server terminal fixture</title>')
  try {
    for (const mode of ['quiet-hangup', 'verbose', 'redirected-output']) {
      const data = join(fixture, mode)
      console.log(JSON.stringify({ channel: 'automatic_acceptance', dataDir: data, skillLibraryRoot: join(data, 'skills'), mcpConfigPath: join(data, 'mcp.json'), runtime: false, terminal: mode }))
      const result = JSON.parse(execFileSync('python3', ['-c', String.raw`
import os, pty, select, signal, subprocess, sys, time, json
binary, data, ui, mode, version = sys.argv[1:]
args = [binary, '--data-dir', data, '--web-ui', ui, '--listen', '127.0.0.1:0']
if mode == 'verbose': args += ['--verbose']
output = bytearray()
if mode == 'redirected-output':
    master, slave = pty.openpty()
    child = subprocess.Popen(args, stdin=slave, stdout=subprocess.PIPE, stderr=slave)
    pid = child.pid
    stream = child.stdout.fileno()
    os.close(slave)
else:
    pid, master = pty.fork()
    if pid == 0:
        os.environ['TERM'] = 'xterm-256color'
        os.environ.pop('NO_COLOR', None)
        os.execv(binary, args)
    stream = master
try:
    deadline = time.monotonic() + 25
    while b'Foreground' not in output:
        if time.monotonic() > deadline: raise RuntimeError('terminal startup timed out')
        if select.select([stream], [], [], .1)[0]:
            chunk = os.read(stream, 8192)
            if not chunk: raise RuntimeError('terminal closed before ready')
            output.extend(chunk)
    token = open(os.path.join(data, 'server-token'), 'rb').read()
    token_command = subprocess.check_output([binary, '--data-dir', data, 'token']).strip()
    if mode == 'quiet-hangup':
        os.close(master)
        master = None
    else:
        os.kill(pid, signal.SIGINT)
    status = None
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        waited, status = os.waitpid(pid, os.WNOHANG)
        if waited: break
        if master is not None and select.select([stream], [], [], .1)[0]:
            try: output.extend(os.read(stream, 8192))
            except OSError: pass
        time.sleep(.02)
    else: raise RuntimeError('terminal shutdown timed out')
    logs = open(os.path.join(data, 'logs', 'server.log'), 'rb').read()
    print(json.dumps({
        'tokenVisible': token in output,
        'tokenRetained': token == token_command,
        'tokenInLogs': token in logs,
        'color': b'\x1b[' in output,
        'mirrored': b'Host Core is ready' in output,
        'durableStop': b'Host Core stopped after durable settlement' in logs,
        'normalExit': os.waitstatus_to_exitcode(status) == 0,
        'realVersion': ('LOOM Server ' + version).encode() in output,
    }))
finally:
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
    if master is not None: os.close(master)
`, binary, data, ui, mode, version], { encoding: 'utf8', timeout: 45_000 }))
      assert.deepEqual(result, {
        tokenVisible: mode !== 'redirected-output', tokenRetained: true, tokenInLogs: false,
        color: mode !== 'redirected-output', mirrored: mode === 'verbose', durableStop: true, normalExit: true, realVersion: true
      }, mode)
    }
  } finally { await rm(fixture, { recursive: true, force: true }) }
})

// A real Windows console window is closed with WM_CLOSE. No JS platform
// override or simulated Ctrl-C is accepted as native console-close evidence.
test('Windows native console close completes the existing durable shutdown', {
  timeout: 90_000, skip: process.platform !== 'win32' ? 'Requires native Windows console' : false
}, async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-server-console-')))
  const data = join(fixture, 'data'), metadata = join(fixture, 'console.json')
  const launch = join(fixture, 'launch.ps1'), close = join(fixture, 'close.ps1'), config = join(fixture, 'launch.json')
  let launcher, serverPid, closed = false
  try {
    await writeFile(config, JSON.stringify({ binary, args: ['--data-dir', data, '--web-ui', process.env.ROVAI_WEB_UI ?? join(root, 'out/web'), '--listen', '127.0.0.1:0'], metadata }))
    await writeFile(launch, String.raw`
param([string]$Config)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TestConsole {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AllocConsole();
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
}
'@
[void][TestConsole]::FreeConsole()
if (-not [TestConsole]::AllocConsole()) { throw 'Cannot allocate isolated console' }
$c = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
$p = [System.Diagnostics.ProcessStartInfo]::new()
$p.FileName = $c.binary
$p.UseShellExecute = $false
$p.CreateNoWindow = $false
$p.RedirectStandardInput = $true
$p.RedirectStandardOutput = $true
$p.RedirectStandardError = $true
foreach ($argument in $c.args) { $p.ArgumentList.Add($argument) }
$server = [System.Diagnostics.Process]::Start($p)
$stdout = $server.StandardOutput.ReadToEndAsync()
$stderr = $server.StandardError.ReadToEndAsync()
[System.IO.File]::WriteAllText($c.metadata, (@{ serverPid=$server.Id; window=[TestConsole]::GetConsoleWindow().ToInt64() } | ConvertTo-Json -Compress))
$server.WaitForExit()
`)
    await writeFile(close, String.raw`
param([string]$Metadata)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CloseTestConsole {
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessageW(IntPtr window, uint message, UIntPtr w, IntPtr l);
}
'@
$c = Get-Content -Raw -LiteralPath $Metadata | ConvertFrom-Json
$server = [System.Diagnostics.Process]::GetProcessById($c.serverPid)
$handle = $server.Handle
if ($c.window -eq 0) { throw 'No native console window; cannot qualify console close' }
if (-not [CloseTestConsole]::PostMessageW([IntPtr]$c.window, 0x0010, [UIntPtr]::Zero, [IntPtr]::Zero)) { throw 'WM_CLOSE was not delivered' }
if (-not $server.WaitForExit(20000)) { throw 'Server did not exit after native console close' }
@{ exited=$true; code=$server.ExitCode } | ConvertTo-Json -Compress
`)
    console.log(JSON.stringify({ channel: 'automatic_acceptance', nativePlatform: 'win32', dataDir: data, skillLibraryRoot: join(data, 'skills'), mcpConfigPath: join(data, 'mcp.json'), runtime: false, stop: 'native-console-WM_CLOSE' }))
    launcher = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', launch, '-Config', config], { stdio: ['ignore', 'pipe', 'pipe'] })
    let launcherError = ''; launcher.stderr.on('data', chunk => { launcherError += chunk })
    launcher.stdout.resume()
    const deadline = Date.now() + 35_000
    for (;;) {
      try {
        const current = JSON.parse(await readFile(metadata, 'utf8')); serverPid = current.serverPid
        if ((await readFile(join(data, 'logs/server.log'), 'utf8')).includes('Host Core is ready')) break
      } catch { /* Wait only for this fixture's metadata and readiness. */ }
      assert.ok(Date.now() < deadline, `Native console startup timed out: ${launcherError.slice(-1000)}`)
      await delay(100)
    }
    const result = JSON.parse(execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', close, '-Metadata', metadata], { encoding: 'utf8', timeout: 30_000 }))
    closed = result.exited
    assert.deepEqual(result, { exited: true, code: 0 })
    const log = await readFile(join(data, 'logs/server.log'), 'utf8')
    assert.match(log, /Host Core stopped after durable settlement/)
    assert.equal(log.includes(await readFile(join(data, 'server-token'), 'utf8')), false)
  } finally {
    if (!closed && serverPid) { try { process.kill(serverPid) } catch { /* Already exited. */ } }
    launcher?.kill()
    await rm(fixture, { recursive: true, force: true })
  }
})
