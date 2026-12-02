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
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
const ATTACHMENT_TEXT = 'fixture attachment body registered by member A\n'
const ATTACHMENT_NAME = 'fixture-attachment.txt'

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
  const home = join(root, 'home'), data = join(root, 'core'), scratch = join(root, 'scratch')
  let host, provider, stage = 'fixture setup'
  const status = (reply, wanted) => {
    if (reply.status !== wanted) throw new Error(`unexpected HTTP status ${reply.status}, wanted ${wanted}`)
    return reply
  }
  try {
    for (const dir of [data, home, scratch]) await mkdir(dir, { mode: 0o700 })
    provider = await startProviderFixture()
    stage = 'fixture setup'
    const attachmentPath = join(scratch, ATTACHMENT_NAME)
    await writeFile(attachmentPath, ATTACHMENT_TEXT)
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
    const ownerLogin = status(await signIn(ownerDone.ticket), 200)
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
    const closedRedemption = await signIn(closedInviteDone.ticket)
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
    const aLogin = status(await signIn(aDone.ticket), 200)
    const aToken = aLogin.json.token
    assert.equal(aLogin.json.cloudUser.role, 'member')
    assert.deepEqual(aLogin.json.fileTransfers, { enabled: false, reason: 'tenant_file_transfers_unavailable' })
    const aCaps = status(await capable(aToken), 200).json
    assert.equal(aCaps.uploads, false)
    assert.equal(aCaps.fileTransfers.enabled, false)

    stage = 'invite B admits its verified Google address'
    const inviteB = status(await call('admin/invites', { method: 'POST', token: ownerToken, body: { note: 'Fixture member B', ttlSecs: 600, allowedEmail: 'b@fixture.test' } }), 201).json
    const restrictedInvite = status(await call('admin/invites', { method: 'POST', token: ownerToken, body: { note: 'Fixture restricted invite', ttlSecs: 600, allowedEmail: 'someone-else@fixture.test' } }), 201).json
    const bStart = await startOAuth('google', { intent: 'invite', inviteToken: inviteB.token })
    assert.equal(bStart.redirect.pathname, PROVIDER_PATHS.google.authorize)
    assert.equal(bStart.redirect.searchParams.get('scope'), 'openid email profile')
    const bGrant = await authorize(bStart.redirect, 'b')
    const bDone = await complete('google', bGrant, bStart.cookie)
    assert.equal(bDone.error, undefined)
    const bLogin = status(await signIn(bDone.ticket), 200)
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
      commandId: randomUUID(), name: 'Member A private camp', workspace: null,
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

    stage = 'member B cannot open member A camp'
    const bOpen = status(await request(bToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(bOpen.result, null)
    assert.ok(bOpen.error, 'another tenant never sees the camp')

    stage = 'the owner core cannot open a member camp'
    const ownerOpen = status(await request(ownerToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(ownerOpen.result, null)
    assert.ok(ownerOpen.error, 'the owner business never runs on a member tenant')

    stage = 'member A registers an attachment in its tenant'
    const attachment = { id: randomUUID(), sourcePath: attachmentPath, displayName: ATTACHMENT_NAME, kind: 'file', mediaType: 'text/plain', observedByteSize: Buffer.byteLength(ATTACHMENT_TEXT) }
    const sent = status(await request(aToken, 'camp.messages.send', {
      commandId: randomUUID(), threadId: campId,
      content: { version: 2, segments: [{ kind: 'text', text: 'Fixture business text from member A' }] },
      sourceAttachments: [attachment], quotes: [], replyToThreadMessageId: null, execution: null
    }), 200).json
    assert.equal(sent.error, null)
    assert.notEqual(sent.result.commandResult.status, 'rejected')

    stage = 'owner inspects member A business read-only'
    const userIdA = (await status(await call('admin/users', { token: ownerToken }), 200).json).users.find(user => user.displayName === 'Fixture A')
    assert.ok(userIdA, 'member A is listed by display name')
    const inspect = status(await call(`admin/users/${userIdA.id}/inspect`, { token: ownerToken }), 200).json
    assert.equal(inspect.user.id, userIdA.id)
    assert.equal(inspect.user.role, 'member')
    assert.ok(Array.isArray(inspect.credentials) && inspect.credentials.some(credential => credential.kind === 'github'))
    assert.equal(typeof inspect.devices.userId, 'string')
    assert.ok(Array.isArray(inspect.devices.devices))
    assert.ok(Array.isArray(inspect.audit) && inspect.audit.some(row => row.action === 'auth.login'))
    assert.ok(inspect.files.count >= 1, 'the registered attachment is in the manifest')
    const filesBeforeDisable = inspect.files.count
    const registered = inspect.files.entries.find(entry => entry.path.endsWith(`/${ATTACHMENT_NAME}`))
    assert.ok(registered, 'the attachment register names the file that was sent')
    assert.match(registered.path, /^attachments\/[A-Za-z0-9_-]+\/fixture-attachment\.txt$/)
    assert.equal(registered.size, Buffer.byteLength(ATTACHMENT_TEXT))
    assert.match(inspect.unavailable.sqliteRawDump, /^raw sqlite export is disabled/)

    stage = 'raw database export is refused'
    const rawExport = await call(`admin/users/${userIdA.id}/export/sqlite`, { token: ownerToken })
    status(rawExport, 503)
    assert.equal(rawExport.json.error.code, 'export_unavailable')
    const whitelist = status(await call(`admin/users/${userIdA.id}/export`, { token: ownerToken }), 200)
    assert.equal(whitelist.json.kind, 'admin_user_whitelist_export')
    assert.equal(whitelist.json.schemaVersion, 1)
    assert.equal(whitelist.json.userId, userIdA.id)
    assert.equal(whitelist.json.files.count, filesBeforeDisable)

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
    assert.equal((await call('uploads', { method: 'POST', token: aToken })).status, 404, 'member uploads stay closed')
    assert.equal((await call('nodes')).status, 401, 'an anonymous caller never reaches a Host route')
    status(await call('nodes', { token: ownerToken }), 200)

    stage = 'disabling member A revokes its session immediately'
    const disabled = status(await call(`admin/users/${userIdA.id}/status`, { method: 'POST', token: ownerToken, body: { status: 'disabled' } }), 200).json
    assert.equal(disabled.user.status, 'disabled')
    const aAfterDisable = await call('capabilities', { token: aToken })
    status(aAfterDisable, 401)
    assert.equal(aAfterDisable.json.error.code, 'session_required')
    assert.equal((await request(aToken, 'members.list', {})).status, 401)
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
    const againLogin = status(await signIn(againDone.ticket), 200)
    const againToken = againLogin.json.token
    assert.equal(againLogin.json.cloudUser.id, userIdA.id)
    const retainedAgain = status(await request(againToken, 'camps.open', { threadId: campId, traceId: randomUUID() }), 200).json
    assert.equal(retainedAgain.error, null, 'the retained tenant camp reopens for its own member')

    stage = 'closing the gate ends member sessions'
    const closed = status(await call('admin/settings', { method: 'PATCH', token: ownerToken, body: { allowMemberLogin: false } }), 200).json
    assert.equal(closed.settings.allowMemberLogin, false)
    assert.equal(closed.lockdownActive, true)
    const bAfterClose = await call('capabilities', { token: bToken })
    status(bAfterClose, 401)
    assert.equal(bAfterClose.json.error.code, 'session_required')
    assert.equal((await call('capabilities', { token: cToken })).status, 401)
    status(await capable(ownerToken), 200)

    stage = 'owner reads the registered attachment'
    const bytes = await call(`admin/users/${userIdA.id}/inspect/file?path=${encodeURIComponent(registered.path)}`, { token: ownerToken })
    status(bytes, 200)
    assert.equal(bytes.headers.get('content-type'), 'application/octet-stream')
    assert.equal(bytes.headers.get('content-disposition'), `attachment; filename="${ATTACHMENT_NAME}"`)
    assert.equal(bytes.text, ATTACHMENT_TEXT)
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
    await rm(root, { recursive: true, force: true })
  }
})
