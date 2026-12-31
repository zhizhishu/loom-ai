import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
const ts = createRequire(import.meta.url)('typescript')
const root = new URL('../../../', import.meta.url)
const file = name => readFileSync(new URL(`apps/web/src/${name}`, root), 'utf8')
const jsx = (type, props, key) => ({ type, props: props ?? {}, key })
function hooks() {
  let cursor = 0
  const values = [], effects = [], dependencies = [], setups = []
  return {
    begin() { cursor = 0 },
    flush() { while (effects.length) effects.shift()() },
    replay() { for (const setup of setups) setup() },
    api: {
      useState(initial) { const i = cursor++; if (!(i in values)) values[i] = typeof initial === 'function' ? initial() : initial; return [values[i], value => { values[i] = typeof value === 'function' ? value(values[i]) : value }] },
      useRef(initial) { const i = cursor++; return values[i] ??= { current: initial } },
      useEffect(action, deps) { const i = cursor++; if (!dependencies[i] || deps.some((value, n) => value !== dependencies[i][n])) { dependencies[i] = deps; effects.push(action); setups.push(action) } },
      useCallback: callback => callback,
      StrictMode: 'StrictMode',
    }
  }
}
const copy = { useAuthMailText: () => (s, ...args) => s.replace(/\{(\d+)\}/g, (_, i) => args[i]), authMailError: e => e?.code === 'identity_link_invalid' ? 'invalid' : 'network error' }
function load(name, modules = {}, globals = {}) {
  const exports = {}
  const result = ts.transpileModule(file(name), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX }, reportDiagnostics: true })
  assert.deepEqual(result.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error), [], name)
  vm.runInNewContext(result.outputText, {
    exports, require: id => id in modules ? modules[id] : id === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'Fragment' } : {},
    URL, URLSearchParams, TextEncoder, Response, Headers, FormData, AbortController, AbortSignal, DOMException, TypeError, Error,
    fetch: () => { throw new Error('network forbidden') },
    setTimeout, clearTimeout, setInterval, clearInterval, console, ...globals,
  }, { filename: name })
  return exports
}
function nodes(tree, predicate) {
  if (!tree || typeof tree !== 'object') return []
  return [...(predicate(tree) ? [tree] : []), ...[tree.props?.children].flat(Infinity).flatMap(child => nodes(child, predicate))]
}
const text = tree => nodes(tree, () => true).flatMap(n => [n.props.children].flat(Infinity).filter(x => typeof x === 'string')).join(' ')
const formEvent = data => ({ preventDefault() {}, currentTarget: { data, reset() { this.resetCalled = true } } })
class TestFormData { constructor(form) { this.data = form.data } get(key) { return this.data[key] ?? null } }
const settle = () => new Promise(resolve => setImmediate(resolve))

test('fragment routes scrub once, reject ambiguous tokens and preserve unrelated URL state', () => {
  const { takeAuthMailLink } = load('EmailRequestPage.tsx')
  for (const [hash, kind, token] of [
    ['#forgot-password', 'forgot', null], ['#reset-token=abc&tab=x', 'reset', 'abc'], ['#verify-token=v', 'verify', 'v'],
    ['#reset-token=', 'reset', null], ['#reset-token=a&reset-token=b', 'reset', null], ['#reset-token=a&verify-token=b', 'reset', null],
  ]) {
    const location = { hash, pathname: '/', search: '?section=account' }, calls = []
    const history = { state: { entry: 1 }, replaceState(state, _, url) { calls.push(url); location.hash = new URL(url, 'https://loom.test').hash } }
    const link = takeAuthMailLink(location, history)
    assert.equal(link.kind, kind); assert.equal(link.token, token)
    if (kind !== 'forgot') {
      assert.equal(calls.length, 1); assert.ok(calls[0].startsWith('/?section=account')); assert.ok(!calls[0].includes('token'))
      assert.equal(takeAuthMailLink(location, history), null); assert.equal(link.token, token)
      if (hash.includes('tab=x')) assert.ok(calls[0].endsWith('#tab=x'))
    }
  }
})

test('password validation counts Unicode scalar characters and UTF-8 bytes', () => {
  const { newPasswordProblem } = load('ResetPasswordPage.tsx')
  assert.equal(newPasswordProblem('😀'.repeat(12), '😀'.repeat(12)), '')
  assert.notEqual(newPasswordProblem('😀'.repeat(11), '😀'.repeat(11)), '')
  assert.equal(newPasswordProblem('a'.repeat(256), 'a'.repeat(256)), '')
  assert.notEqual(newPasswordProblem('a'.repeat(257), 'a'.repeat(257)), '')
  assert.notEqual(newPasswordProblem('😀'.repeat(65), '😀'.repeat(65)), '')
  assert.notEqual(newPasswordProblem('a'.repeat(12), 'b'.repeat(12)), '')
})

test('request form exposes universal guidance, fails honestly, guards duplicate sends and cools down', async () => {
  const h = hooks(); let fail = true, count = 0
  const { EmailRequestPage } = load('EmailRequestPage.tsx', { react: h.api, './auth-mail-copy': copy }, { FormData: TestFormData })
  const props = { link: { kind: 'forgot', token: null }, mailEnabled: true, request: async email => { assert.equal(email, 'x@example.com'); count++; if (fail) throw new TypeError('offline') }, onLogin() {} }
  const render = () => { h.begin(); return EmailRequestPage(props) }
  let tree = render(); assert.match(text(tree), /GitHub\/Google/)
  nodes(tree, n => n.type === 'form')[0].props.onSubmit(formEvent({ email: ' x@example.com ' })); await settle()
  tree = render(); assert.match(text(tree), /network error/); assert.doesNotMatch(text(tree), /如果这个邮箱注册过/)
  fail = false
  const form = nodes(tree, n => n.type === 'form')[0]
  form.props.onSubmit(formEvent({ email: 'x@example.com' })); form.props.onSubmit(formEvent({ email: 'x@example.com' })); await settle()
  tree = render(); assert.match(text(tree), /如果这个邮箱注册过/); assert.match(text(tree), /GitHub\/Google/); assert.equal(count, 2)
  assert.equal(nodes(tree, n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)
  props.mailEnabled = false; tree = render(); assert.match(text(tree), /请联系管理员重置密码/)
})

test('verification is explicit, retryable on transport failure, and forgets a consumed token', async () => {
  const h = hooks(); let count = 0
  const { EmailRequestPage } = load('EmailRequestPage.tsx', { react: h.api, './auth-mail-copy': copy }, { FormData: TestFormData })
  const link = { kind: 'verify', token: 'verify-secret' }
  const props = { link, mailEnabled: false, verify: async token => { assert.equal(token, 'verify-secret'); if (++count === 1) throw new TypeError('offline') }, onLogin() {} }
  const render = () => { h.begin(); return EmailRequestPage(props) }
  let tree = render(); assert.equal(count, 0)
  nodes(tree, n => n.type === 'form')[0].props.onSubmit(formEvent({})); await settle()
  tree = render(); assert.equal(link.token, 'verify-secret'); assert.match(text(tree), /network error/)
  nodes(tree, n => n.type === 'form')[0].props.onSubmit(formEvent({})); await settle()
  tree = render(); assert.equal(link.token, null); assert.match(text(tree), /邮箱已验证/)
})

test('reset keeps token on connection failure, clears token and fields on success or invalid link', async () => {
  for (const invalid of [false, true]) {
    const h = hooks(); let count = 0
    const { ResetPasswordPage } = load('ResetPasswordPage.tsx', { react: h.api, './auth-mail-copy': copy }, { FormData: TestFormData })
    const link = { kind: 'reset', token: 'reset-secret' }
    const props = { link, reset: async () => { if (++count === 1) throw new TypeError('offline'); if (invalid) throw { code: 'identity_link_invalid' } }, onLogin() {}, onRequest() {} }
    const render = () => { h.begin(); return ResetPasswordPage(props) }
    let tree = render(), event = formEvent({ password: 'a'.repeat(12), confirmation: 'a'.repeat(12) })
    nodes(tree, n => n.type === 'form')[0].props.onSubmit(event); await settle()
    tree = render(); assert.equal(link.token, 'reset-secret'); assert.match(text(tree), /network error/)
    nodes(tree, n => n.type === 'form')[0].props.onSubmit(event); await settle()
    tree = render(); assert.equal(link.token, null); assert.equal(event.currentTarget.resetCalled, true)
    assert.match(text(tree), invalid ? /链接无效/ : /密码已更新/)
  }
})

function client(fetcher, authStorage) {
  const { ConsoleClient } = load('client.ts', {
    './abort': load('abort.ts'),
    './auth-storage': { TAB_AUTH_KEY: 'tab-auth' }, './tab-recovery': { RECOVERY_KEY: 'recovery' },
    './device-storage': { validDeviceId: value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) },
  })
  return new ConsoleClient('https://loom.test', fetcher, undefined, authStorage)
}
const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'owner' }
test('production client rejects the retired v5 session protocol', async () => {
  const c = client(async () => Response.json({ ...session, protocolVersion: 5 }), { write: async () => {}, remove: async () => {} })
  await assert.rejects(c.login('d'.repeat(64)), /版本不一致/)
  assert.equal(c.authenticated, false)
})

test('production client sends exact public API contracts and reset clears stale authentication without logout', async () => {
  const calls = [], removed = []
  const c = client(async (url, init) => {
    calls.push({ path: new URL(url).pathname, init })
    if (url.endsWith('/login')) return Response.json(session)
    if (url.endsWith('/request')) return Response.json({ status: 'accepted', delivery: 'unconfirmed' })
    if (url.endsWith('/verify')) return Response.json({ status: 'verified' })
    if (url.endsWith('/reset')) return Response.json({ status: 'reset' })
    throw new Error('unexpected endpoint')
  }, { write: async () => {}, remove: async token => { removed.push(token) } })
  await c.login('d'.repeat(64)); assert.equal(c.authenticated, true)
  await c.requestPasswordReset('x@example.com'); await c.verifyEmail('verify-secret'); await c.resetPassword('reset-secret', 'a'.repeat(12))
  assert.equal(c.authenticated, false); assert.deepEqual(removed, [session.token])
  assert.deepEqual(calls.slice(1).map(c => [c.path, JSON.parse(c.init.body)]), [
    ['/api/v1/auth/password/request', { email: 'x@example.com' }], ['/api/v1/auth/email/verify', { token: 'verify-secret' }],
    ['/api/v1/auth/password/reset', { token: 'reset-secret', password: 'a'.repeat(12) }],
  ])
  for (const { init } of calls.slice(1)) { assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store'); assert.equal(init.headers.Authorization, undefined) }
})

test('password login and invite redemption send exactly the Host wire bodies, with the default display name derived from the account', async () => {
  const calls = []
  const c = client(async (url, init) => {
    calls.push({ path: new URL(url).pathname, body: JSON.parse(init.body) })
    if (url.endsWith('/auth/login') || url.endsWith('/auth/invite/redeem')) return Response.json({ ticket: 'f'.repeat(64) })
    if (url.endsWith('/login-ticket')) return Response.json(session)
    throw new Error('unexpected endpoint')
  }, { write: async () => {}, remove: async () => {} })
  await c.loginWithPassword({ account: 'guest', password: 'correct horse battery' })
  await c.redeemInvite({ inviteToken: 'invite-secret', account: 'guest@example.com', password: 'correct horse battery' })
  await c.redeemInvite({ inviteToken: 'invite-secret-2', account: 'u'.repeat(64), password: 'correct horse battery' })
  assert.deepEqual(calls.map(call => call.path), [
    '/api/v1/auth/login', '/api/v1/login-ticket',
    '/api/v1/auth/invite/redeem', '/api/v1/login-ticket',
    '/api/v1/auth/invite/redeem', '/api/v1/login-ticket',
  ])
  // 精确对象断言：Host 的 PasswordLogin/InviteRedeem 都是 deny_unknown_fields，多一个字段就是 400。
  assert.deepEqual(calls[0].body, { identifier: 'guest', password: 'correct horse battery' })
  // 邮箱账号的缺省显示名去掉邮箱后缀：guest@example.com → guest。
  assert.deepEqual(calls[2].body, { token: 'invite-secret', displayName: 'guest', identifier: 'guest@example.com', password: 'correct horse battery' })
  // 缺省显示名回归：64 字账号名截到 Host 的 60 字上限（identity_store::MAX_DISPLAY_NAME_CHARS）。
  assert.deepEqual(calls[4].body, { token: 'invite-secret-2', displayName: 'u'.repeat(60), identifier: 'u'.repeat(64), password: 'correct horse battery' })
  for (const index of [1, 3, 5]) assert.equal(calls[index].body.ticket, 'f'.repeat(64))
  assert.equal(c.authenticated, true)
})

test('reset after network-failed restore removes only the attempted durable session', async () => {
  for (const newerLogin of [false, true]) {
    const original = { version: 1, origin: 'https://loom.test', token: session.token, ownerId: 'owner', expiresAt: null }
    const newer = { ...original, token: 'e'.repeat(64) }
    let durable = original
    const removed = [], calls = []
    const c = client(async (url, init) => {
      calls.push(new URL(url).pathname)
      if (url.endsWith('/session')) {
        assert.equal(init.headers.Authorization, `Bearer ${original.token}`)
        throw new TypeError('startup network unavailable')
      }
      assert.ok(url.endsWith('/auth/password/reset'))
      if (newerLogin) durable = newer
      return Response.json({ status: 'reset' })
    }, {
      read: async () => durable,
      remove: async token => { removed.push(token); if (durable?.token === token) durable = null },
    })
    await assert.rejects(c.restore(), error => error instanceof TypeError && error.message === 'startup network unavailable')
    assert.equal(c.authenticated, false)
    assert.equal(durable, original, 'network failure must retain recoverable authentication')
    await c.resetPassword('reset-secret', 'a'.repeat(12))
    assert.equal(c.authenticated, false)
    assert.deepEqual(removed, [original.token], 'cleanup must be conditional on the attempted session, not a new storage read')
    assert.equal(durable, newerLogin ? newer : null)
    assert.deepEqual(calls, ['/api/v1/session', '/api/v1/auth/password/reset'])
  }
})

test('production client validates status, account projection and authenticated mail ports', async () => {
  const calls = []
  const c = client(async (url, init) => {
    calls.push([new URL(url).pathname, init])
    if (url.endsWith('/login')) return Response.json(session)
    if (url.endsWith('/status')) return Response.json({ providers: { github: true, google: false }, bootstrapLocked: true, ownerGithubRequired: false, ownerGithubBound: true, allowMemberLogin: true, mailEnabled: true })
    if (url.endsWith('/auth/me')) return Response.json({ user: { userId: 'owner', account: 'name', role: 'owner', status: 'active' }, credentials: [], devices: [], emailVerification: { email: 'x@example.com', verified: false, available: true } })
    if (url.endsWith('/verification')) return Response.json({ status: 'throttled' })
    if (url.endsWith('/test')) return Response.json({ status: 'accepted' })
    throw new Error('unexpected endpoint')
  })
  assert.equal((await c.authStatus()).mailEnabled, true); await c.login('d'.repeat(64))
  assert.equal((await c.accountSnapshot()).emailVerification.email, 'x@example.com')
  assert.equal(await c.resendEmailVerification(), 'throttled'); await c.testMail('test@example.com')
  const authenticated = calls.filter(([path]) => path.endsWith('/verification') || path.endsWith('/test'))
  assert.deepEqual(authenticated.map(([path, init]) => [path, JSON.parse(init.body)]), [
    ['/api/v1/auth/me/email/verification', {}], ['/api/v1/admin/mail/test', { email: 'test@example.com' }],
  ])
  for (const [, init] of authenticated) assert.equal(init.headers.Authorization, `Bearer ${session.token}`)
  c.clear()
})

test('mail API rejects false success, preserves sanitized error codes and does not depend on local cleanup', async () => {
  for (const body of [{}, { status: 'sent' }, { status: 'accepted', delivery: 'confirmed' }]) {
    const c = client(async () => Response.json(body))
    await assert.rejects(c.requestPasswordReset('x@example.com'), e => e.code === 'auth_mail_invalid')
  }
  const c = client(async () => Response.json({ error: { code: 'mail_delivery_failed', message: 'SECRET SMTP ERROR' } }, { status: 503 }))
  await assert.rejects(c.requestPasswordReset('x@example.com'), e => e.code === 'mail_delivery_failed' && !e.message.includes('SECRET'))
  const reset = client(async url => Response.json(url.endsWith('/login') ? session : { status: 'reset' }), { write: async () => {}, remove: async () => { throw new Error('storage unavailable') } })
  await reset.login('d'.repeat(64)); await reset.resetPassword('token', 'a'.repeat(12)); assert.equal(reset.authenticated, false)
})

test('WebEntry reaches all mail surfaces signed in or out, keeps tokens through effect replay and clears on navigation', async () => {
  for (const restored of [false, true]) for (const [hash, expected] of [['#forgot-password', 'EmailRequestPage'], ['#reset-token=secret', 'ResetPasswordPage'], ['#verify-token=secret', 'EmailRequestPage']]) {
    const h = hooks(), events = new Map(), location = { origin: 'https://loom.test', pathname: '/', search: '', hash }
    const mail = load('EmailRequestPage.tsx')
    let entry, workspaceCalls = 0
    class Transport {
      authenticated = restored
      async restore() { return restored }
      async authStatus() { return { mailEnabled: true } }
      onAuthenticationChanged() { return () => {} }
      onRecovered() { return () => {} }
      subscribe() { return () => {} }
      wakeLive() {}
      async renewIfNeeded() {}
    }
    load('main.tsx', {
      react: h.api, './EmailRequestPage': mail, './ResetPasswordPage': { ResetPasswordPage: 'ResetPasswordPage' },
      './client': { ConsoleClient: Transport }, './auth-storage': { browserAuthStorage() {} },
      './tab-recovery': { acquireTabRecovery: async () => ({ fork: false }) }, './login-ticket': { takeLoginTicket: () => null },
      './login-language': { createLoginLanguagePreferences: () => ({ api: {} }) }, './general-preferences': { browserGeneralPreferences() {} },
      '../../desktop/src/renderer/src/interface-language': { useUiText: () => s => s, observeInterfaceLanguage: (_, ready) => { ready(); return () => {} } },
      '../../desktop/src/renderer/src/WorkspaceProjectTree': { registerWorkspaceTreeLoader() {}, registerWorkspaceFileReader() {} },
      './camp-adapter': { browserPlatform: () => 'web', createThreadAdapter: () => { workspaceCalls++; throw new Error('must not open workspace') } },
      './StartupNotice': { WebErrorBoundary: 'WebErrorBoundary' },
      'react-dom/client': { createRoot: () => ({ render: tree => {
        assert.equal(tree.props.children.type, 'WebErrorBoundary')
        entry = tree.props.children.props.children.type
      } }) },
    }, {
      window: { location, history: { state: null, replaceState(_, __, url) { location.hash = new URL(url, location.origin).hash } }, addEventListener: (n, f) => { const listeners = events.get(n) ?? new Set(); listeners.add(f); events.set(n, listeners) }, removeEventListener: (n, f) => events.get(n)?.delete(f) },
      document: { querySelector: () => null, documentElement: { dataset: {}, style: { setProperty() {} } }, getElementById() {}, addEventListener() {}, removeEventListener() {}, visibilityState: 'hidden' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), sessionStorage: {}, setInterval: () => 0,
    })
    h.begin(); entry(); h.flush(); h.replay(); await settle()
    h.begin(); const tree = entry(); assert.equal(workspaceCalls, 0)
    const page = nodes(tree, n => expected === 'ResetPasswordPage' ? n.type === expected : n.type === mail.EmailRequestPage)[0]
    assert.ok(page)
    if (hash.includes('token')) {
      assert.equal(location.hash, ''); assert.equal(page.props.link.token, 'secret')
      location.hash = '#forgot-password'; for (const listener of events.get('hashchange')) listener(); assert.equal(page.props.link.token, null)
    }
  }
})

test('login hides recovery when mail is unavailable and keeps personal Desktop compatibility', () => {
  for (const hostKind of ['server', 'desktop']) for (const mailEnabled of [false, true]) {
    const h = hooks()
    const { WebLogin } = load('WebLogin.tsx', { react: h.api, './auth-mail-copy': copy, '../../desktop/src/renderer/src/interface-language': { useUiText: () => s => s } })
    h.begin()
    const tree = WebLogin({ hostKind, languageApi: {}, status: null, error: null, onLogin() {}, onForgotPassword() {}, onOAuthLogin() {}, onPasswordLogin() {},
      authStatus: { providers: { github: true, google: true }, mailEnabled, bootstrapLocked: true, ownerGithubRequired: false, ownerGithubBound: true, allowMemberLogin: true } })
    assert.match(text(tree), /使用 GitHub 登录/); assert.match(text(tree), /使用 Google 登录/); assert.doesNotMatch(text(tree), /LinuxDO/)
    assert.match(text(tree), mailEnabled ? /忘记密码/ : /请联系管理员重置密码/)
    assert.equal(text(tree).includes('个人 Desktop 兼容'), hostKind === 'desktop')
  }
})

test('mail copy maps errors without revealing server messages, in Chinese and English', () => {
  for (const language of ['zh-CN', 'en']) {
    const { authMailError, useAuthMailText } = load('auth-mail-copy.ts', {
      '../../desktop/src/renderer/src/interface-language': { useInterfaceLanguage: () => language, useUiText: () => (s, ...args) => s.replace(/\{(\d+)\}/g, (_, i) => args[i]) },
    })
    const t = useAuthMailText()
    for (const code of ['identity_link_invalid', 'identity_invalid_input', 'identity_mail_unavailable', 'mail_delivery_failed']) {
      const error = t(authMailError({ code, message: 'SECRET' }))
      assert.ok(!error.includes('SECRET')); if (language === 'en') assert.doesNotMatch(error, /[\u4e00-\u9fff]/)
    }
    assert.notEqual(t(authMailError(new TypeError('offline'))), t(authMailError(new DOMException('timeout', 'TimeoutError'))))
    assert.ok(t('{0} 秒后可重试', 42).includes('42'))
  }
})

test('account resend uses optional port, reports all statuses, and rereads without touching other sections', async () => {
  for (const result of ['sent', 'unavailable', 'not_applicable', 'throttled']) {
    const h = hooks(); let loads = 0, sends = 0
    const { AuthAccountSection } = load('AuthAccountSection.tsx', { react: h.api, './auth-mail-copy': copy, '../../desktop/src/renderer/src/interface-language': { useUiText: () => s => s } })
    const snapshot = { user: { account: 'name', role: 'member', status: 'active' }, credentials: [], emailVerification: { email: 'x@example.com', verified: false, available: true } }
    const port = { load: async () => { loads++; return snapshot }, resendEmailVerification: async () => { sends++; return result } }
    const render = () => { h.begin(); return AuthAccountSection({ port }) }
    render(); h.flush(); await settle()
    let tree = render(), button = nodes(tree, n => n.type === 'button' && text(n).includes('重新发送验证邮件'))[0]
    assert.ok(button); button.props.onClick(); await settle(); tree = render()
    assert.equal(sends, 1); assert.equal(loads, 2)
    assert.match(text(tree), result === 'sent' ? /验证邮件已发送/ : result === 'throttled' ? /发送过于频繁/ : result === 'not_applicable' ? /没有可验证的邮箱/ : /邮件服务暂不可用/)
    delete port.resendEmailVerification; tree = render()
    assert.equal(nodes(tree, n => n.type === 'button' && text(n).includes('重新发送验证邮件')).length, 0)
  }
})

test('admin mail test respects owner/optional-port gates and reports accepted delivery', async () => {
  const h = hooks(); const sent = []
  const { AdminConsole } = load('AdminConsole.tsx', { react: h.api, './auth-mail-copy': copy, '../../desktop/src/renderer/src/interface-language': { useUiText: () => s => s } })
  const port = { viewer: { role: 'owner', userId: 'owner' }, testMail: async email => { sent.push(email) } }
  const render = () => { h.begin(); return AdminConsole({ port }) }
  render(); h.flush(); await settle()
  let tree = render()
  nodes(tree, n => n.type === 'input' && n.props.type === 'email')[0].props.onChange({ target: { value: 'test@example.com' } })
  tree = render()
  const section = nodes(tree, n => n.props.id === 'settings-admin-mail')[0]
  nodes(section, n => n.type === 'form')[0].props.onSubmit(formEvent({})); await settle()
  assert.deepEqual(sent, ['test@example.com']); assert.match(text(render()), /测试邮件已由发信服务接受/)
  delete port.testMail; assert.equal(nodes(render(), n => n.props.id === 'settings-admin-mail').length, 0)
  port.viewer.role = 'member'; assert.equal(render(), null)
})
