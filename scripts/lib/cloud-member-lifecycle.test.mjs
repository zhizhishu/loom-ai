// Linux: ROVAI_HOST_BIN=/pkg/loom-host ROVAI_WEB_UI=/pkg/web node --test scripts/lib/cloud-member-lifecycle.test.mjs
//
// One real packaged Host on a synthetic Server deployment. The Desktop control
// pipe starts Web; GitHub and Google are loopback fixtures that enforce the S256
// PKCE exchange for real, so a different verifier can never mint a session. Every
// credential in this file is a fixture value; nothing here reaches a network, a
// daily data directory or a real provider.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { setTimeout as pause } from 'node:timers/promises'
import { launchHost, within } from './host-test-client.mjs'
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs'

// Exact provider paths `crates/loom-web/src/oauth.rs` joins onto each base URL.
const PROVIDER_PATHS = {
  github: { authorize: '/login/oauth/authorize', token: '/login/oauth/access_token', profile: '/user' },
  google: { authorize: '/o/oauth2/v2/auth', token: '/token', profile: '/oauth2/v3/userinfo' }
}
const CLIENTS = {
  github: { id: 'fixture-github-client', secret: 'fixture-github-secret' },
  google: { id: 'fixture-google-client', secret: 'fixture-google-secret' }
}
// One fixed GitHub id is pinned for the Owner; the stranger is a different id.
const OWNER_GITHUB_ID = 4242
const OWNER_GITHUB_LOGIN = 'fixture-owner'
const PROFILES = {
  owner: { provider: 'github', profile: { id: OWNER_GITHUB_ID, login: OWNER_GITHUB_LOGIN, name: 'Fixture Owner', email: 'owner@fixture.test', avatar_url: null } },
  stranger: { provider: 'github', profile: { id: 9999, login: 'fixture-stranger', name: 'Fixture Stranger', email: 'stranger@fixture.test', avatar_url: null } },
  a: { provider: 'github', profile: { id: 5151, login: 'fixture-a', name: 'Fixture A', email: 'a@fixture.test', avatar_url: null } },
  b: { provider: 'google', profile: { sub: 'google-fixture-b', email: 'b@fixture.test', email_verified: true, name: 'Fixture B', picture: null } },
  outsider: { provider: 'google', profile: { sub: 'google-fixture-outsider', email: 'outsider@fixture.test', email_verified: true, name: 'Fixture Outsider', picture: null } }
}
const MEMBER_C_PASSWORD = 'fixture-member-c-password'
const ATTACHMENT_TEXT = 'controlled fixture business file placed in the tenant camp-files root\n'
const ATTACHMENT_NAME = 'fixture-attachment.txt'
const BUSINESS_TEXT = 'Fixture business text from member A'
const ROOM_NAME = 'Member A private camp'
// The shipped nine-table business allowlist, in `crates/loom-web/src/tenants.rs`
// order. A table outside it is refused by construction, never merely absent.
const BUSINESS_TABLES = ['camp', 'camp_member', 'conversation', 'camp_message', 'conversation_message', 'memory', 'memory_revision', 'task', 'message_attachment']
// System and credential shapes that must never leave a tenant export.
const SYSTEM_TABLE_MARKERS = ['runtime_common_environment', 'web_auth', 'web-identities', 'administrator_token', 'password_hash']

function routeOf(pathname) {
  for (const name of Object.keys(PROVIDER_PATHS)) {
    for (const kind of ['authorize', 'token', 'profile']) {
      if (PROVIDER_PATHS[name][kind] === pathname) return { name, kind }
    }
  }
  return undefined
}

/** Loopback GitHub/Google. The token exchange checks the real S256 verifier. */
async function startProviderFixture() {
  const pending = new Map()
  const tokens = new Map()
  const seen = { authorize: [], tokenExchanges: 0, profiles: 0 }
  let account = 'owner'
  const handle = async (request, response) => {
    const send = (status, headers = {}, body = '') => {
      response.writeHead(status, { 'cache-control': 'no-store', ...headers })
      response.end(body)
    }
    const url = new URL(request.url ?? '/', 'http://fixture.invalid')
    const route = routeOf(url.pathname)
    if (!route) return send(404)
    if (route.kind === 'authorize') {
      if (request.method !== 'GET') return send(405)
      const params = url.searchParams
      if (params.get('response_type') !== 'code' || params.get('client_id') !== CLIENTS[route.name].id) return send(400)
      // A code is only issued for a real S256 challenge and a bound redirect.
      if (params.get('code_challenge_method') !== 'S256' || (params.get('code_challenge') ?? '').length !== 43) return send(400)
      const redirect = params.get('redirect_uri')
      const state = params.get('state')
      if (!redirect || !state) return send(400)
      const code = randomUUID().replaceAll('-', '')
      pending.set(code, { provider: route.name, challenge: params.get('code_challenge'), redirect, account })
      seen.authorize.push({ provider: route.name, state, challenge: params.get('code_challenge'), method: params.get('code_challenge_method'), scope: params.get('scope'), redirect, url: url.toString() })
      return send(302, { location: `${redirect}?code=${code}&state=${encodeURIComponent(state)}` })
    }
    if (route.kind === 'token') {
      if (request.method !== 'POST') return send(405)
      let raw = ''
      for await (const chunk of request) raw += chunk
      const form = new URLSearchParams(raw)
      const json = (status, value) => send(status, { 'content-type': 'application/json' }, JSON.stringify(value))
      const record = pending.get(form.get('code'))
      if (form.get('grant_type') !== 'authorization_code' || !record || record.provider !== route.name) return json(400, { error: 'invalid_grant' })
      if (form.get('client_id') !== CLIENTS[route.name].id || form.get('client_secret') !== CLIENTS[route.name].secret) return json(401, { error: 'invalid_client' })
      if (form.get('redirect_uri') !== record.redirect) return json(400, { error: 'invalid_grant' })
      // PKCE is enforced, not described: a wrong verifier cannot exchange the code.
      if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== record.challenge) return json(400, { error: 'invalid_grant' })
      pending.delete(form.get('code'))
      const token = randomUUID().replaceAll('-', '')
      tokens.set(token, { provider: route.name, profile: PROFILES[record.account].profile })
      seen.tokenExchanges += 1
      return json(200, { access_token: token, token_type: 'bearer' })
    }
    if (request.method !== 'GET') return send(405)
    const bearer = (request.headers.authorization ?? '').replace(/^Bearer /, '')
    const entry = tokens.get(bearer)
    if (!entry || entry.provider !== route.name) return send(401)
    seen.profiles += 1
    return send(200, { 'content-type': 'application/json' }, JSON.stringify(entry.profile))
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => { try { response.writeHead(500); response.end() } catch { /* the peer already closed */ } })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin, seen,
    select(key) { account = key },
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })
  }
}

test('packaged Host: claim, invite gate, three member logins, tenant isolation and read-only admin retention', { timeout: 180_000 }, async () => {
  assert.equal(process.platform, 'linux', 'requires the Linux package')
  assert.ok(process.env.ROVAI_HOST_BIN && process.env.ROVAI_WEB_UI, 'set ROVAI_HOST_BIN and ROVAI_WEB_UI to the packaged assets')
  const binary = await realpath(process.env.ROVAI_HOST_BIN)
  const uiDirectory = await realpath(process.env.ROVAI_WEB_UI)
  const index = await readFile(join(uiDirectory, 'index.html'), 'utf8')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-member-lifecycle-')))
  const home = join(root, 'home'), data = join(root, 'core')
  let host, provider, stage = 'fixture setup'
  const status = (reply, wanted) => {
    if (reply.status !== wanted) throw new Error(`unexpected HTTP status ${reply.status}, wanted ${wanted}`)
    return reply
  }
  try {
    for (const dir of [data, home]) await mkdir(dir, { mode: 0o700 })
    provider = await startProviderFixture()
    stage = 'fixture setup'
    host = launchHost(binary, [...coreDataDirectoryArguments(data, { homeDirectory: home }),
      '--skill-library-root', join(data, 'skills'), '--mcp-config-path', join(data, 'mcp.json')], {
      cwd: root,
      // A synthetic Server: the fixed Owner must claim through GitHub, the legacy
      // Desktop Token door is closed, and members only exist through an invite.
      env: {
        HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root,
        LOOM_DEPLOYMENT_MODE: 'server',
        LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1',
        LOOM_OWNER_GITHUB_ID: String(OWNER_GITHUB_ID),
        LOOM_OWNER_GITHUB_LOGIN: OWNER_GITHUB_LOGIN,
        LOOM_GITHUB_CLIENT_ID: CLIENTS.github.id,
        LOOM_GITHUB_CLIENT_SECRET: CLIENTS.github.secret,
        LOOM_GITHUB_OAUTH_BASE_URL: provider.origin,
        LOOM_GITHUB_API_BASE_URL: provider.origin,
        LOOM_GOOGLE_CLIENT_ID: CLIENTS.google.id,
        LOOM_GOOGLE_CLIENT_SECRET: CLIENTS.google.secret,
        LOOM_GOOGLE_OAUTH_BASE_URL: provider.origin,
        LOOM_GOOGLE_API_BASE_URL: provider.origin
      },
      requestTimeoutMs: 60_000
    })
    stage = 'Host readiness'
    await within(host.ready, 90_000, stage)
    const web = await host.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory })
    const url = new URL(web.origin)
    assert.ok(url.hostname === '127.0.0.1' && url.protocol === 'http:')
    const origin = url.origin
    const call = async (route, { method = 'GET', token, body } = {}) => {
      const reply = await fetch(`${origin}/api/v1/${route}`, {
        method, redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: {
          Origin: origin,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      })
      const text = await reply.text()
      let parsed
      try { parsed = text ? JSON.parse(text) : undefined } catch { parsed = undefined }
      return { status: reply.status, headers: reply.headers, text, json: parsed }
    }
    // A browser navigation carries no Origin; the callback is admitted by its own
    // bounded query allowlist.
    const navigate = async (path, cookie) => fetch(origin + path, {
      redirect: 'manual', signal: AbortSignal.timeout(20_000),
      ...(cookie ? { headers: { Cookie: `${cookie.name}=${cookie.value}` } } : {})
    })
    const cookieOf = header => {
      assert.ok(header, 'the start response must set the state cookie')
      const [pair, ...attributes] = header.split(';').map(part => part.trim())
      const [name, value] = pair.split('=')
      return { name, value, attributes }
    }
    const startOAuth = async (providerName, body) => {
      const reply = status(await call(`auth/oauth/${providerName}/start`, { method: 'POST', body }), 200)
      const redirect = new URL(reply.json.redirectUrl)
      return { redirect, cookie: cookieOf(reply.headers.get('set-cookie')) }
    }
    const authorize = async (redirect, account) => {
      provider.select(account)
      const reply = status(await fetch(redirect, { redirect: 'manual', signal: AbortSignal.timeout(20_000) }), 302)
      const location = new URL(reply.headers.get('location'))
      return { code: location.searchParams.get('code'), state: location.searchParams.get('state') }
    }
    const complete = async (providerName, grant, cookie) => {
      const reply = await navigate(`/api/v1/auth/oauth/${providerName}/callback?code=${encodeURIComponent(grant.code)}&state=${encodeURIComponent(grant.state)}`, cookie)
      status(reply, 302)
      const location = reply.headers.get('location')
      return {
        location,
        ticket: /^\/#login-ticket=([0-9a-f]{64})$/.exec(location)?.[1],
        error: /^\/#login-error=([a-z0-9_]+)$/.exec(location)?.[1]
      }
    }
    const signIn = ticket => call('login-ticket', { method: 'POST', body: { protocolVersion: 5, ticket } })
    // Binary archive reads: `export` and `export/sqlite` answer gzip bytes.
    const download = async (route, token) => {
      const reply = await fetch(`${origin}/api/v1/${route}`, {
        redirect: 'manual', signal: AbortSignal.timeout(30_000),
        headers: { Origin: origin, Authorization: `Bearer ${token}` }
      })
      return { status: reply.status, headers: reply.headers, bytes: Buffer.from(await reply.arrayBuffer()) }
    }
    // One successful provider round trip always ends in the single-use fragment.
    const ticketOf = done => { assert.match(done.location, /^\/#login-ticket=[0-9a-f]{64}$/); return done.ticket }
    const capable = token => call('capabilities', { token })
    const request = (token, operation, params) => call('request', { method: 'POST', token, body: { operation, params } })

    stage = 'packaged web index'
    const page = await fetch(origin + '/', { redirect: 'error', signal: AbortSignal.timeout(15_000) })
    assert.ok(page.status === 200 && page.headers.get('content-type') === 'text/html; charset=utf-8')
    // The Host substitutes only its public presentation kind in the package entry.
    const served = await page.text()
    assert.ok(['desktop', 'server'].some(kind => served === index.replaceAll('__ROVAI_HOST_KIND__', kind)))

    stage = 'anonymous identity policy'
    const policy = status(await call('auth/status'), 200).json
    assert.equal(policy.deployment, 'server')
    assert.equal(policy.publicRegistration, false)
    assert.equal(policy.settings.publicRegistration, false)
    assert.equal(policy.settings.ownerGithubRequired, true)
    assert.equal(policy.settings.ownerGithubBound, false)
    assert.equal(policy.settings.hasBootstrapCode, true)
    assert.equal(policy.settings.allowMemberLogin, false)
    assert.equal(policy.lockdownActive, true)
    assert.equal(policy.ownerClaimRequired, true)
    assert.deepEqual(policy.providers, { github: true, google: true })
    assert.deepEqual(policy.ownerLogin, { github: true })
    assert.deepEqual(policy.memberLogin, { password: false, github: false, google: false, inviteRequired: true })
    assert.equal((await call('capabilities')).status, 401, 'no anonymous Session')

    stage = 'desktop token door is closed on a server'
    const legacy = await call('login', { method: 'POST', body: { protocolVersion: 5, administratorToken: web.administratorToken } })
    status(legacy, 404)
    assert.equal(legacy.json.error.code, 'resource_not_found')
    assert.equal((await call('cloud/users')).status, 404, 'the personal cloud surface is not mounted on a Server')

    stage = 'owner claim code is issued once'
    const claimCode = await within((async () => {
      for (;;) {
        const match = /loom-web: one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(host.stderr())
        if (match) return match[1]
        await pause(25)
      }
    })(), 30_000, stage)

    stage = 'a foreign pinned identity cannot claim'
    const strangerStart = await startOAuth('github', { intent: 'claimOwner', bootstrapCode: claimCode })
    const strangerGrant = await authorize(strangerStart.redirect, 'stranger')
    const strangerDone = await complete('github', strangerGrant, strangerStart.cookie)
    assert.equal(strangerDone.ticket, undefined)
    assert.equal(strangerDone.error, 'identity_owner_mismatch')

    stage = 'a wrong one-time code cannot claim'
    const wrongCodeStart = await startOAuth('github', { intent: 'claimOwner', bootstrapCode: 'fixture-wrong-claim-code' })
    const wrongCodeGrant = await authorize(wrongCodeStart.redirect, 'owner')
    const wrongCodeDone = await complete('github', wrongCodeGrant, wrongCodeStart.cookie)
    assert.equal(wrongCodeDone.ticket, undefined)
    assert.equal(wrongCodeDone.error, 'identity_invalid_bootstrap_code')

    stage = 'a foreign browser cannot complete the round trip'
    const pkce = await startOAuth('github', { intent: 'claimOwner', bootstrapCode: claimCode })
    assert.equal(pkce.redirect.origin, provider.origin)
    assert.equal(pkce.redirect.pathname, PROVIDER_PATHS.github.authorize)
    const pkceQuery = pkce.redirect.searchParams
    assert.equal(pkceQuery.get('client_id'), CLIENTS.github.id)
    assert.equal(pkceQuery.get('response_type'), 'code')
    assert.equal(pkceQuery.get('code_challenge_method'), 'S256')
    assert.match(pkceQuery.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/)
    assert.match(pkceQuery.get('state'), /^[A-Za-z0-9_-]{43}$/)
    assert.equal(pkceQuery.get('redirect_uri'), `${origin}/api/v1/auth/oauth/github/callback`)
    assert.match(pkce.cookie.name, /^loom_oauth_[A-Za-z0-9_-]{43}$/)
    assert.match(pkce.cookie.value, /^[A-Za-z0-9_-]{43}$/)
    assert.deepEqual([...pkce.cookie.attributes].sort(), ['HttpOnly', 'Max-Age=600', 'Path=/api/v1/auth/oauth', 'SameSite=Lax'], 'loopback http keeps the cookie without Secure')
    const foreignGrant = await authorize(pkce.redirect, 'owner')
    const foreignDone = await complete('github', foreignGrant, undefined)
    assert.equal(foreignDone.ticket, undefined)
    assert.equal(foreignDone.error, 'oauth_invalid_state')
    const replayDone = await complete('github', foreignGrant, { name: `loom_oauth_${'A'.repeat(43)}`, value: 'B'.repeat(43) })
    assert.equal(replayDone.error, 'oauth_invalid_state', 'a mismatched state cookie is refused')

    stage = 'owner claims the fixed identity'
    const ownerStart = await startOAuth('github', { intent: 'claimOwner', bootstrapCode: claimCode })
    const ownerGrant = await authorize(ownerStart.redirect, 'owner')
    const ownerDone = await complete('github', ownerGrant, ownerStart.cookie)
    assert.equal(ownerDone.error, undefined)
    assert.match(ownerDone.location, /^\/#login-ticket=[0-9a-f]{64}$/)
    const ownerLogin = status(await signIn(ticketOf(ownerDone)), 200)
    const ownerToken = ownerLogin.json.token
    assert.ok(typeof ownerToken === 'string' && ownerToken.length > 0)
    assert.equal(ownerLogin.json.cloudUser.id, 'owner')
    assert.equal(ownerLogin.json.cloudUser.role, 'owner')

    stage = 'owner session and claimed policy'
    status(await capable(ownerToken), 200)
    const me = status(await call('auth/me', { token: ownerToken }), 200).json
    assert.equal(me.user.id, 'owner')
    assert.equal(me.user.role, 'owner')
    assert.equal(me.deployment, 'server')
    assert.deepEqual(me.providers, { github: true, google: true })
    const claimed = status(await call('auth/status'), 200).json
    assert.equal(claimed.settings.ownerGithubBound, true)
    assert.equal(claimed.settings.ownerGithubId, String(OWNER_GITHUB_ID))
    assert.equal(claimed.settings.ownerGithubLogin, OWNER_GITHUB_LOGIN)
    assert.equal(claimed.settings.hasBootstrapCode, false)
    assert.equal(claimed.ownerClaimRequired, false)
    const reclaim = await call('auth/oauth/github/start', { method: 'POST', body: { intent: 'claimOwner', bootstrapCode: claimCode } })
    status(reclaim, 409)
    assert.equal(reclaim.json.error.code, 'identity_owner_already_bound')

    stage = 'owner creates the invitation for member A'
    const inviteA = status(await call('admin/invites', { method: 'POST', token: ownerToken, body: { note: 'Fixture member A', ttlSecs: 600, allowedGithubLogin: 'fixture-a' } }), 201).json
    assert.equal(inviteA.invite.note, 'Fixture member A')
    assert.equal(inviteA.invite.allowedGithubLogin, 'fixture-a')
    assert.equal(inviteA.invite.usedAt, null)
    assert.match(inviteA.token, /^[0-9a-f]{64}$/)
    const inviteTokenA = inviteA.token

    stage = 'a closed gate refuses the redeemed invite session'
    const closedInviteStart = await startOAuth('github', { intent: 'invite', inviteToken: inviteTokenA })
    const closedInviteGrant = await authorize(closedInviteStart.redirect, 'a')
    const closedInviteDone = await complete('github', closedInviteGrant, closedInviteStart.cookie)
    assert.equal(closedInviteDone.error, undefined, 'the invitation itself is admitted while the gate is closed')
    const closedRedemption = await signIn(ticketOf(closedInviteDone))
    status(closedRedemption, 401)
    assert.equal(closedRedemption.json.error.code, 'login_ticket_invalid')

    stage = 'a closed gate refuses the member login'
    const closedLoginStart = await startOAuth('github', { intent: 'login' })
    const closedLoginGrant = await authorize(closedLoginStart.redirect, 'a')
    const closedLoginDone = await complete('github', closedLoginGrant, closedLoginStart.cookie)
    assert.equal(closedLoginDone.ticket, undefined)
    assert.equal(closedLoginDone.error, 'identity_member_login_disabled')

    stage = 'the closed gate keeps every other door shut'
    const unknownPassword = await call('auth/login', { method: 'POST', body: { identifier: 'fixture-nobody', password: MEMBER_C_PASSWORD } })
    status(unknownPassword, 401)
    assert.equal(unknownPassword.json.error.code, 'identity_invalid_credentials')
    const unknownInvite = await call('auth/invite/redeem', { method: 'POST', body: { token: 'c'.repeat(64), displayName: 'Fixture Nobody', identifier: 'fixture-nobody', password: MEMBER_C_PASSWORD } })
    status(unknownInvite, 401)
    assert.equal(unknownInvite.json.error.code, 'identity_invite_invalid')
    assert.equal(status(await call('auth/status'), 200).json.publicRegistration, false)

    stage = 'owner opens the gate'
    const opened = status(await call('admin/settings', { method: 'PATCH', token: ownerToken, body: { allowMemberLogin: true } }), 200).json
    assert.equal(opened.settings.allowMemberLogin, true)
    assert.equal(opened.lockdownActive, false)
    const openedPolicy = status(await call('auth/status'), 200).json
    assert.deepEqual(openedPolicy.memberLogin, { password: true, github: true, google: true, inviteRequired: true })

    stage = 'member A logs in with GitHub'
    const aStart = await startOAuth('github', { intent: 'login' })
    const aGrant = await authorize(aStart.redirect, 'a')
    const aDone = await complete('github', aGrant, aStart.cookie)
    assert.equal(aDone.error, undefined)
    const aLogin = status(await signIn(ticketOf(aDone)), 200)
    const aToken = aLogin.json.token
    assert.equal(aLogin.json.cloudUser.role, 'member')
    assert.equal(aLogin.json.fileTransfers.nativeDownload, true)
    assert.equal(aLogin.json.fileTransfers.uploadMaxBytes, 30 * 1024 * 1024)
    const aCaps = status(await capable(aToken), 200).json
    assert.equal(aCaps.uploads, true)
    assert.equal(aCaps.fileTransfers.nativeDownload, true)
    for (const capability of ['workspaces', 'nodes', 'updates']) assert.equal(aCaps[capability], false)
    assert.equal(aCaps.channels, 'unsupported')

    stage = 'invite B admits its verified Google address'
    const inviteB = status(await call('admin/invites', { method: 'POST', token: ownerToken, body: { note: 'Fixture member B', ttlSecs: 600, allowedEmail: 'b@fixture.test' } }), 201).json
    const restrictedInvite = status(await call('admin/invites', { method: 'POST', token: ownerToken, body: { note: 'Fixture restricted invite', ttlSecs: 600, allowedEmail: 'someone-else@fixture.test' } }), 201).json
    const bStart = await startOAuth('google', { intent: 'invite', inviteToken: inviteB.token })
    assert.equal(bStart.redirect.pathname, PROVIDER_PATHS.google.authorize)
    assert.equal(bStart.redirect.searchParams.get('scope'), 'openid email profile')
    const bGrant = await authorize(bStart.redirect, 'b')
    const bDone = await complete('google', bGrant, bStart.cookie)
    assert.equal(bDone.error, undefined)
    const bLogin = status(await signIn(ticketOf(bDone)), 200)
    const bToken = bLogin.json.token
    assert.equal(bLogin.json.cloudUser.role, 'member')

    stage = 'a restricted invite refuses another verified address'
    const outsiderStart = await startOAuth('google', { intent: 'invite', inviteToken: restrictedInvite.token })
    const outsiderGrant = await authorize(outsiderStart.redirect, 'outsider')
    const outsiderDone = await complete('google', outsiderGrant, outsiderStart.cookie)
    assert.equal(outsiderDone.ticket, undefined)
    assert.equal(outsiderDone.error, 'identity_invite_invalid')

    stage = 'member C registers and logs in with a password invite'
    const inviteC = status(await call('admin/invites', { method: 'POST', token: ownerToken, body: { note: 'Fixture member C', ttlSecs: 600 } }), 201).json
    const cRedeem = status(await call('auth/invite/redeem', {
      method: 'POST',
      body: { token: inviteC.token, displayName: 'Fixture Member C', identifier: 'fixture-c', password: MEMBER_C_PASSWORD }
    }), 200).json
    assert.match(cRedeem.user.id, /^u-[A-Za-z0-9_-]+$/)
    assert.equal(cRedeem.user.role, 'member')
    assert.equal(cRedeem.user.status, 'active')
    assert.equal((await signIn(cRedeem.ticket)).status, 200)
    const cLogin = status(await call('auth/login', { method: 'POST', body: { identifier: 'fixture-c', password: MEMBER_C_PASSWORD } }), 200).json
    const cToken = status(await signIn(cLogin.ticket), 200).json.token
    assert.equal(cLogin.user.id, cRedeem.user.id)
    const replayInvite = await call('auth/invite/redeem', {
      method: 'POST',
      body: { token: inviteC.token, displayName: 'Fixture Member C', identifier: 'fixture-c-replay', password: MEMBER_C_PASSWORD }
    })
    status(replayInvite, 401)
    assert.equal(replayInvite.json.error.code, 'identity_invite_invalid')

    stage = 'member A creates its own tenant business data'
    let roster = status(await request(aToken, 'members.list', {}), 200).json
    assert.equal(roster.error, null)
    if (!Array.isArray(roster.result) || roster.result.length === 0) {
      const created = status(await request(aToken, 'members.create', {
        commandId: randomUUID(),
        command: { displayName: 'Fixture Tenant Builder', teamRole: 'Builder', professionalResponsibilities: 'Builds the fixture tenant.', personalityTraits: ['Careful'], workingPrinciples: 'Keep it minimal.', growthTopic: '' }
      }), 200).json
      assert.equal(created.error, null)
      roster = status(await request(aToken, 'members.list', {}), 200).json
    }
    assert.ok(roster.result.length >= 1, 'the tenant owns at least one agent')
    const agentId = roster.result[0].agentId
    const campCreated = status(await request(aToken, 'camps.create', {
      commandId: randomUUID(), name: ROOM_NAME, workspace: null,
      memberAgentIds: [agentId], defaultLeadAgentId: agentId, collaborationMode: 'peer'
    }), 200).json
    assert.equal(campCreated.error, null)
    assert.equal(campCreated.result.status, 'applied')
    const campId = campCreated.result.payload.threadId
    assert.ok(typeof campId === 'string' && campId.length > 0)

    stage = 'member A opens its own camp'
    const aOpen = status(await request(aToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(aOpen.error, null)
    assert.ok(aOpen.result.thread, 'the tenant returns its own camp projection')
    assert.ok(Number.isSafeInteger(aOpen.result.thread.version) && aOpen.result.thread.version >= 1)
    // `camp.title` is deliberately not in the nine-column allowlist, so the room
    // name is verified here, at the room projection, and the exports below are
    // checked for the room row and its business text instead.
    assert.equal(aOpen.result.thread.title, ROOM_NAME, 'the room keeps the name its creator gave it')

    stage = 'member B cannot open member A camp'
    const bOpen = status(await request(bToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(bOpen.result, null)
    assert.ok(bOpen.error, 'another tenant never sees the camp')

    stage = 'the owner core cannot open a member camp'
    const ownerOpen = status(await request(ownerToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(ownerOpen.result, null)
    assert.ok(ownerOpen.error, 'the owner business never runs on a member tenant')

    stage = 'member A uploads real multipart bytes into its own tenant'
    const uploadCommand = randomUUID()
    const uploadIntent = { commandId: uploadCommand, threadId: campId, expectedRevision: 0,
      displayName: 'uploaded-member-a.txt', byteSize: Buffer.byteLength(ATTACHMENT_TEXT),
      sha256: createHash('sha256').update(ATTACHMENT_TEXT).digest('hex') }
    const multipart = new FormData()
    multipart.append('intent', JSON.stringify(uploadIntent))
    multipart.append('file', new Blob([ATTACHMENT_TEXT], { type: 'text/plain' }), uploadIntent.displayName)
    const uploaded = status(await fetch(`${origin}/api/v1/uploads`, {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${aToken}`, 'x-rovai-upload-command-id': uploadCommand },
      body: multipart, signal: AbortSignal.timeout(30_000)
    }), 200)
    const uploadedSource = (await uploaded.json()).draft
    assert.equal(uploadedSource.id, uploadCommand)
    const userIdFromLogin = aLogin.json.cloudUser.id
    const tenantUploads = join(data, 'users', userIdFromLogin, 'core', 'uploads')
    assert.equal(uploadedSource.sourcePath.startsWith(`${tenantUploads}/`), true)
    assert.equal((await lstat(tenantUploads)).mode & 0o777, 0o700)
    assert.equal(await readFile(uploadedSource.sourcePath, 'utf8'), ATTACHMENT_TEXT)

    stage = 'only A reconciles and downloads its uploaded attachment'
    assert.equal(status(await call('uploads/reconcile', { method: 'POST', token: aToken, body: uploadIntent }), 200).json.draft.id, uploadCommand)
    const bReconcile = status(await call('uploads/reconcile', { method: 'POST', token: bToken, body: uploadIntent }), 200).json
    assert.equal(bReconcile.draft, undefined)
    const attachmentSource = { kind: 'attachment', threadId: campId,
      locator: { owner: 'composer', threadId: campId, attachmentRefId: uploadCommand } }
    const prepareAttachment = token => call('downloads', { method: 'POST', token, body: { kind: 'source', source: attachmentSource } })
    const aTicket = status(await prepareAttachment(aToken), 200).json
    const ticketRoute = aTicket.url.replace('/api/v1/', '')
    assert.equal(status(await download(ticketRoute, aToken), 200).bytes.toString('utf8'), ATTACHMENT_TEXT)
    // Native browser `<a href>` downloads carry no Authorization header and rely on the live-session ticket.
    const nativeBrowserGet = await fetch(`${origin}${aTicket.url}`, { redirect: 'manual', signal: AbortSignal.timeout(30_000) })
    assert.equal(nativeBrowserGet.status, 200)
    assert.equal(await nativeBrowserGet.text(), ATTACHMENT_TEXT)
    status(await fetch(`${origin}${aTicket.url}`, { method: 'HEAD', headers: { Origin: origin, Authorization: `Bearer ${aToken}` } }), 200)
    status(await prepareAttachment(bToken), 403)
    status(await download(ticketRoute, bToken), 403)
    status(await call('attachments', { method: 'POST', token: bToken, body: attachmentSource.locator }), 404)
    assert.equal(status(await call('attachments', { method: 'POST', token: aToken, body: attachmentSource.locator }), 200).text, ATTACHMENT_TEXT)
    for (const source of [{ kind: 'child_of_handle', parentHandleId: 'foreign', rawReference: '/etc/passwd' }, { kind: 'camp_workspace', threadId: campId, rawReference: '/etc/passwd' }]) {
      status(await call('downloads', { method: 'POST', token: aToken, body: { kind: 'source', source } }), 403)
    }
    status(await call('downloads', { method: 'POST', token: aToken, body: { kind: 'preview', handleId: 'foreign' } }), 403)

    stage = 'member A creates a real long-text paste attachment of at least 20000 characters'
    // Follow the existing host-web-pasted-text.mjs multipart path, not an ordinary upload.
    const pastedText = 'Member A paste 中文 😀\r\n'.repeat(1200)
    assert.ok(Array.from(pastedText).length >= 20_000)
    const pastedBytes = Buffer.from(pastedText)
    const pasteCommand = randomUUID()
    const pasteIntent = { commandId: pasteCommand, threadId: campId, expectedRevision: 0,
      displayName: 'member-a-long-paste.txt', byteSize: pastedBytes.length,
      sha256: createHash('sha256').update(pastedBytes).digest('hex'), target: { kind: 'pasted_text' } }
    const pasteMultipart = new FormData()
    pasteMultipart.append('intent', JSON.stringify(pasteIntent))
    pasteMultipart.append('file', new Blob([pastedBytes], { type: 'text/plain;charset=utf-8' }), pasteIntent.displayName)
    const pasted = await fetch(`${origin}/api/v1/uploads`, {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${aToken}`, 'x-rovai-upload-command-id': pasteCommand },
      body: pasteMultipart, signal: AbortSignal.timeout(30_000)
    })
    if (pasted.status !== 200) console.error('long-text paste upload failed:', await pasted.clone().text())
    status(pasted, 200)
    const pastedSource = (await pasted.json()).draft
    assert.equal(pastedSource.id, pasteCommand)
    assert.equal(pastedSource.generatedBy, 'long_text_paste')
    const tenantPasteRoot = join(data, 'users', userIdFromLogin, 'attachments', campId)
    assert.equal(pastedSource.sourcePath.startsWith(`${tenantPasteRoot}/`), true, 'Core chooses A own Thread output directory')
    assert.match(pastedSource.sourcePath.slice(tenantPasteRoot.length), /^\/[0-9a-f-]{36}\.txt$/)
    assert.deepEqual(await readFile(pastedSource.sourcePath), pastedBytes, 'the generated file preserves every UTF-8 byte')
    assert.equal(status(await call('uploads/reconcile', { method: 'POST', token: aToken, body: pasteIntent }), 200).json.draft.id, pasteCommand)
    assert.equal(status(await call('uploads/reconcile', { method: 'POST', token: bToken, body: pasteIntent }), 200).json.draft, undefined)

    stage = 'only member A reads and downloads its generated long-text paste'
    const pasteLocator = { owner: 'composer', threadId: campId, attachmentRefId: pasteCommand }
    const preparePaste = token => call('downloads', { method: 'POST', token,
      body: { kind: 'source', source: { kind: 'attachment', threadId: campId, locator: pasteLocator } } })
    const pasteTicket = status(await preparePaste(aToken), 200).json
    const pasteRoute = pasteTicket.url.replace('/api/v1/', '')
    assert.deepEqual(status(await download(pasteRoute, aToken), 200).bytes, pastedBytes)
    assert.equal(status(await call('attachments', { method: 'POST', token: aToken, body: pasteLocator }), 200).text, pastedText)
    status(await capable(bToken), 200)
    status(await preparePaste(bToken), 403)
    status(await download(pasteRoute, bToken), 403)
    status(await call('attachments', { method: 'POST', token: bToken, body: pasteLocator }), 404)

    stage = 'members cannot submit a host absolute path as a source'
    const forged = await request(aToken, 'camp.messages.send', {
      commandId: randomUUID(), threadId: campId,
      content: { version: 2, segments: [{ kind: 'text', text: 'forged host path' }] },
      sourceAttachments: [{ ...uploadedSource, sourcePath: join(data, 'mcp.json') }], quotes: [], execution: null
    })
    status(forged, 403)
    assert.equal(forged.json.error.code, 'source_not_authorized')
    status(await request(bToken, 'camp.messages.send', {
      commandId: randomUUID(), threadId: campId,
      content: { version: 2, segments: [{ kind: 'text', text: 'foreign source' }] },
      sourceAttachments: [uploadedSource], quotes: [], execution: null
    }), 403)

    stage = 'member A sends business text with its uploaded source in its own room'
    const sent = status(await request(aToken, 'camp.messages.send', {
      commandId: randomUUID(), threadId: campId,
      content: { version: 2, segments: [{ kind: 'text', text: BUSINESS_TEXT }] },
      sourceAttachments: [uploadedSource], quotes: [], replyToThreadMessageId: null, execution: null
    }), 200).json
    assert.equal(sent.error, null)
    assert.notEqual(sent.result.commandResult.status, 'rejected')

    stage = 'host files remain refused to members'
    for (const route of ['files', 'files/bytes']) {
      const refused = await call(route, { method: 'POST', token: aToken })
      status(refused, 404)
      assert.equal(refused.json.error.code, 'resource_not_found', `${route} stays Owner-only`)
    }

    stage = 'owner console lists member A'
    const userIdA = (await status(await call('admin/users', { token: ownerToken }), 200).json).users.find(user => user.displayName === 'Fixture A')
    assert.ok(userIdA, 'member A is listed by display name')

    stage = 'a controlled business file is pre-placed in the tenant camp-files root'
    // Keep the original camp-files read/export fixture as well as the actual
    // multipart upload above; neither expands the business export roots.
    const tenantCampFiles = join(data, 'users', userIdA.id, 'camp-files')
    await mkdir(tenantCampFiles, { recursive: true, mode: 0o700 })
    await writeFile(join(tenantCampFiles, ATTACHMENT_NAME), ATTACHMENT_TEXT)

    stage = 'owner inspects member A business read-only'
    const inspect = status(await call(`admin/users/${userIdA.id}/inspect`, { token: ownerToken }), 200).json
    assert.equal(inspect.user.id, userIdA.id)
    assert.equal(inspect.user.role, 'member')
    assert.ok(Array.isArray(inspect.credentials) && inspect.credentials.some(credential => credential.kind === 'github'))
    assert.ok(Array.isArray(inspect.devices), 'the device projection is an array')
    assert.ok(Array.isArray(inspect.audit) && inspect.audit.some(row => row.action === 'auth.login'))
    assert.equal(inspect.businessScope, 'nine allowlisted business tables')
    const inspectTables = inspect.tables.map(table => table.table)
    assert.ok(inspectTables.length > 0 && inspectTables.length <= BUSINESS_TABLES.length, 'the snapshot never exceeds the nine tables')
    assert.deepEqual(inspectTables.filter(name => !BUSINESS_TABLES.includes(name)), [], 'no table outside the nine-table allowlist')
    for (const required of ['camp', 'camp_member', 'camp_message']) assert.ok(inspectTables.includes(required), `${required} is part of the business snapshot`)
    assert.ok(inspect.tables.find(table => table.table === 'camp').rows.some(row => row.id === campId && row.title === ROOM_NAME), 'the room and its title exist in the business snapshot')
    assert.ok(inspect.tables.find(table => table.table === 'camp_message').rows.some(row => row.body === BUSINESS_TEXT), 'raw business text survives unmodified')
    assert.ok(inspect.files.count >= 2, 'the controlled file and sent upload are in the manifest')
    const sentUpload = inspect.files.entries.find(entry => entry.path.startsWith('attachments/') && entry.path.endsWith(`/${uploadIntent.displayName}`))
    assert.ok(sentUpload, 'the sent upload is exported through camp_message source attachment registration')
    assert.equal(sentUpload.size, uploadIntent.byteSize)
    const filesBeforeDisable = inspect.files.count
    const registered = inspect.files.entries.find(entry => entry.path === `camp-files/${ATTACHMENT_NAME}`)
    assert.ok(registered, 'the tenant listing names the file that was placed')
    assert.equal(registered.size, Buffer.byteLength(ATTACHMENT_TEXT))
    assert.deepEqual(Object.keys(inspect.unavailable).sort(), ['decryptedConfig', 'fileContents', 'originalDatabase', 'thoughtRawText'])

    stage = 'owner reads the registered business file'
    const bytes = await call(`admin/users/${userIdA.id}/inspect/file?path=camp-files/${ATTACHMENT_NAME}`, { token: ownerToken })
    status(bytes, 200)
    assert.equal(bytes.headers.get('content-type'), 'application/octet-stream')
    assert.equal(bytes.headers.get('content-disposition'), `attachment; filename="${ATTACHMENT_NAME}"`)
    assert.equal(bytes.text, ATTACHMENT_TEXT, 'the owner reads the original bytes')
    assert.equal(status(await call(`admin/users/${userIdA.id}/inspect/file?path=${encodeURIComponent(sentUpload.path)}`, { token: ownerToken }), 200).text, ATTACHMENT_TEXT)

    stage = 'the gzipped business export carries only the nine tables'
    const bundleReply = await download(`admin/users/${userIdA.id}/export`, ownerToken)
    status(bundleReply, 200)
    assert.equal(bundleReply.headers.get('content-type'), 'application/gzip')
    const bundle = JSON.parse(gunzipSync(bundleReply.bytes).toString('utf8'))
    assert.equal(bundle.kind, 'tenant_bundle')
    assert.equal(bundle.schemaVersion, 1)
    assert.equal(bundle.userId, userIdA.id)
    assert.deepEqual(bundle.businessTables.map(table => table.table), BUSINESS_TABLES)
    const bundleTables = bundle.sqlite.tables.map(table => table.table)
    assert.deepEqual(bundleTables.filter(name => !BUSINESS_TABLES.includes(name)), [], 'the bundle carries no table outside the allowlist')
    assert.deepEqual([...bundleTables].sort(), [...inspectTables].sort(), 'the bundle snapshot matches the inspected one')
    assert.ok(bundle.sqlite.tables.find(table => table.table === 'camp').rows.some(row => row.id === campId && row.title === ROOM_NAME))
    assert.ok(bundle.sqlite.tables.find(table => table.table === 'camp_message').rows.some(row => row.body === BUSINESS_TEXT))
    const bundleText = JSON.stringify(bundle)
    for (const marker of SYSTEM_TABLE_MARKERS) assert.equal(bundleText.includes(marker), false, `${marker} never leaves a tenant export`)
    const exported = bundle.files.find(entry => entry.path === `camp-files/${ATTACHMENT_NAME}`)
    assert.ok(exported, 'the exported file list carries the controlled business file')
    assert.equal(Buffer.from(exported.inlineBase64, 'base64').toString('utf8'), ATTACHMENT_TEXT)
    const uploadedExport = bundle.files.find(entry => entry.path === sentUpload.path)
    assert.ok(uploadedExport)
    assert.equal(uploadedExport.sha256, uploadIntent.sha256)
    assert.equal(Buffer.from(uploadedExport.inlineBase64, 'base64').toString('utf8'), ATTACHMENT_TEXT)

    stage = 'the gzipped sqlite export holds only the nine business tables'
    const sqliteReply = await download(`admin/users/${userIdA.id}/export/sqlite`, ownerToken)
    status(sqliteReply, 200)
    assert.equal(sqliteReply.headers.get('content-type'), 'application/gzip')
    const sqlite = gunzipSync(sqliteReply.bytes)
    assert.equal(sqlite.subarray(0, 16).toString('latin1'), 'SQLite format 3\u0000', 'the export is a real SQLite database')
    const sqliteText = sqlite.toString('latin1')
    const declared = [...sqliteText.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map(match => match[1])
    assert.deepEqual([...new Set(declared)].filter(name => !BUSINESS_TABLES.includes(name)), [], 'the fresh database declares no table outside the allowlist')
    assert.deepEqual([...new Set(declared)].sort(), [...inspectTables].sort(), 'the exported database declares exactly the inspected business tables')
    for (const marker of SYSTEM_TABLE_MARKERS) assert.equal(sqliteText.includes(marker), false, `${marker} is absent from the exported database`)
    assert.equal(sqliteText.includes(campId), true, 'the room row is in the exported database')
    assert.equal(sqliteText.includes(ROOM_NAME), true, 'the room title is in the exported database')
    assert.equal(sqliteText.includes(BUSINESS_TEXT), true, 'the business text is in the exported database')

    stage = 'members are refused host and owner routes'
    const memberNodes = await call('nodes', { token: aToken })
    status(memberNodes, 404)
    assert.equal(memberNodes.json.error.code, 'resource_not_found')
    const memberAdmin = await call('admin/settings', { token: aToken })
    status(memberAdmin, 404)
    assert.equal(memberAdmin.json.error.code, 'resource_not_found')
    const memberUsers = await call('admin/users', { token: aToken })
    status(memberUsers, 404)
    assert.equal(memberUsers.json.error.code, 'resource_not_found')
    assert.equal((await call('nodes')).status, 401, 'an anonymous caller never reaches a Host route')
    status(await call('nodes', { token: ownerToken }), 200)

    stage = 'disabling member A revokes its session immediately'
    const disabled = status(await call(`admin/users/${userIdA.id}/status`, { method: 'POST', token: ownerToken, body: { status: 'disabled' } }), 200).json
    assert.equal(disabled.user.status, 'disabled')
    const aAfterDisable = await call('capabilities', { token: aToken })
    status(aAfterDisable, 401)
    assert.equal(aAfterDisable.json.error.code, 'session_required')
    assert.equal((await request(aToken, 'members.list', {})).status, 401)
    status(await download(ticketRoute, aToken), 401)
    status(await capable(bToken), 200)

    stage = 'disabled member data stays inspectable'
    const retained = status(await call(`admin/users/${userIdA.id}/inspect`, { token: ownerToken }), 200).json
    assert.equal(retained.user.status, 'disabled')
    assert.equal(retained.files.count, filesBeforeDisable, 'disable keeps every registered byte')
    assert.equal((await request(ownerToken, 'camps.open', { threadId: campId, traceId: randomUUID() })).status, 200)

    stage = 'a re-enabled member logs in again onto retained data'
    status(await call(`admin/users/${userIdA.id}/status`, { method: 'POST', token: ownerToken, body: { status: 'active' } }), 200)
    const againStart = await startOAuth('github', { intent: 'login' })
    const againGrant = await authorize(againStart.redirect, 'a')
    const againDone = await complete('github', againGrant, againStart.cookie)
    assert.equal(againDone.error, undefined)
    const againLogin = status(await signIn(ticketOf(againDone)), 200)
    const againToken = againLogin.json.token
    assert.equal(againLogin.json.cloudUser.id, userIdA.id)
    status(await download(ticketRoute, againToken), 401)
    const retainedAgain = status(await request(againToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(retainedAgain.error, null, 'the retained tenant camp reopens for its own member')

    stage = 'retained message attachments download after relogin but not after logout'
    const sentMessage = inspect.tables.find(table => table.table === 'camp_message').rows.find(row => row.body === BUSINESS_TEXT)
    const retainedTicket = status(await call('downloads', { method: 'POST', token: againToken,
      body: { kind: 'source', source: { kind: 'attachment', threadId: campId,
        locator: { owner: 'message', threadId: campId, messageId: sentMessage.id, attachmentRefId: uploadCommand } } } }), 200).json
    const retainedRoute = retainedTicket.url.replace('/api/v1/', '')
    assert.equal(status(await download(retainedRoute, againToken), 200).bytes.toString('utf8'), ATTACHMENT_TEXT)
    status(await call('logout', { method: 'POST', token: againToken }), 204)
    status(await download(retainedRoute, againToken), 401)

    stage = 'closing the gate ends member sessions'
    const closed = status(await call('admin/settings', { method: 'PATCH', token: ownerToken, body: { allowMemberLogin: false } }), 200).json
    assert.equal(closed.settings.allowMemberLogin, false)
    assert.equal(closed.lockdownActive, true)
    const bAfterClose = await call('capabilities', { token: bToken })
    status(bAfterClose, 401)
    assert.equal(bAfterClose.json.error.code, 'session_required')
    assert.equal((await call('capabilities', { token: cToken })).status, 401)
    status(await capable(ownerToken), 200)

    stage = 'provider fixture counters'
    assert.ok(provider.seen.tokenExchanges >= 4)
    assert.ok(provider.seen.profiles >= 4)
  } catch (error) {
    // Never include Host stderr, provider bodies, tickets, cookies or credentials in TAP.
    const http = /^unexpected HTTP status \d{3}, wanted \d{3}$/.test(error?.message ?? '') ? `: ${error.message}` : ''
    throw new Error(`cloud member lifecycle failed at ${stage}${http}`)
  } finally {
    await host?.close()
    await provider?.close()
    await removeEphemeralRuntimeCampFilesRoot(data, { homeDirectory: home })
    // Tenant Core sets `users/<id>/camp-files/camps` to 0o100 (traverse-only);
    // restore owner-rwx without following symlinks before rm so non-root cleanup succeeds.
    const relaxTree = async (dir) => {
      let entries
      try {
        const st = await lstat(dir)
        if (st.isSymbolicLink() || !st.isDirectory()) return
        await chmod(dir, 0o700)
        entries = await readdir(dir)
      } catch {
        return
      }
      for (const name of entries) await relaxTree(join(dir, name))
    }
    await relaxTree(join(data, 'users'))
    await rm(root, { recursive: true, force: true })
  }
})
