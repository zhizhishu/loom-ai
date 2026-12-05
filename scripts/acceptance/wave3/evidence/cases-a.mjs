// A01–A15（含 A04b/A04c）— 三种登录 + 忘记密码/重置/验证验收。
// A 段自管可重启夹具（自管现成 launchHost，不依赖不存在的 c.fixture.restart）：
//   首个 A 用例在 <out>/repo-a 自建夹具：startProviderFixture()（复用 cloud-fixture 回环 OAuth 模拟）
//   + launchHost（scripts/lib/host-test-client.mjs），binary=--host、uiDirectory=--ui（run-all 既有参数）。
//   fixture.restart(nextMailEnv) 只 close 当前 Host 并按新邮件环境重启；provider 与数据目录保持，
//   返回 {origin, administratorToken}——只内存更新并推入 c.secrets；重启后 c.identity 一律清空，
//   后续流程按新 origin 真实重新登录。清理经 c.cleanups（finally 逆序）。
// 配置（非敏感，inputs JSON）：auth.mailSink {origin, smtpPort?, security?, sslCertFile?}、
//   auth.resetTtl {env, value}（A07 专用）。httpKey 不从配置注入（mail-sink 固定一次性键，禁止真实秘密进 JSON）。
// 前置次序：A01 先做标记性 owner claim + 打开成员登录总开关，再在真实成员登录页断言三种登录。
// 缺失任一前提 → unrun(blocked)；实际控件不存在/呈现语义不符 → fail。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { api, click, fill } from './cases-w.mjs'
import { SECRET_MARKERS } from './manifest.mjs'
import { startProviderFixture, inside, cleanupFixture, freeLoopbackPort } from './cloud-fixture.mjs'
import { launchHost, within } from '../../../lib/host-test-client.mjs'
import { coreDataDirectoryArguments } from '../../../lib/runtime-camp-files-root.mjs'

const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
const quoted = JSON.stringify
function requireValue(value, message) { if (!value) blocked(message); return value }
// 每个用例入口守卫：无上下文/无 secrets 容器一律 blocked，绝不抛裸 TypeError。
const guard = c => { if (!c || typeof c !== 'object' || !Array.isArray(c.secrets)) throw blocked('Evidence context c with a secrets[] array is required') }

// —— 邮件环境构造（唯一出口；键值只进 Host env，不进日志/回执/配置 JSON）——
export function buildMailEnv(mailSink, mode) {
  if (mode === 'none') return {}
  if (!mailSink?.origin) throw blocked('Supply auth.mailSink {origin} for the A-segment mail fixture')
  const from = { LOOM_MAIL_FROM: 'loom-acceptance@fixture.test' }
  const httpKey = 'disposable-test-key' // mail-sink 契约固定一次性键；不从配置读取，避免真实秘密进入配置 JSON
  if (mode === 'http') return { ...from, LOOM_MAIL_TRANSPORT: 'http', LOOM_MAIL_API_URL: `${mailSink.origin}/emails`, LOOM_MAIL_API_KEY: httpKey }
  if (mode === 'smtp') {
    if (!mailSink.sslCertFile) throw blocked('auth.mailSink.sslCertFile is required for SMTP; verified TLS is mandatory')
    return { ...from, LOOM_MAIL_TRANSPORT: 'smtp', LOOM_SMTP_HOST: '127.0.0.1', LOOM_SMTP_PORT: String(mailSink.smtpPort ?? 1587), LOOM_SMTP_SECURITY: mailSink.security ?? 'starttls', SSL_CERT_FILE: mailSink.sslCertFile }
  }
  if (mode === 'smtp-broken') return { ...from, LOOM_MAIL_TRANSPORT: 'smtp', LOOM_SMTP_HOST: '127.0.0.1', LOOM_SMTP_PORT: '1', LOOM_SMTP_SECURITY: 'starttls' }
  if (mode === 'auto-broken') return { ...from, LOOM_MAIL_TRANSPORT: 'auto', LOOM_SMTP_HOST: '127.0.0.1', LOOM_SMTP_PORT: '1', LOOM_SMTP_SECURITY: 'starttls', LOOM_MAIL_API_URL: `${mailSink.origin}/emails`, LOOM_MAIL_API_KEY: httpKey }
  throw blocked(`Unknown mail transport mode: ${mode}`)
}

// —— 自管可重启夹具（复制 cloud-fixture 启动骨架 + restart 只换 Host 进程）——
export async function startAFixture({ out, binary, uiDirectory, mailEnv = {} } = {}) {
  if (process.platform !== 'linux') throw blocked('The A-segment fixture requires the Linux acceptance runner')
  if (!binary || !uiDirectory) throw blocked('Supply --host and --ui (packaged Host and UI directory) for the restartable A-segment fixture')
  const root = inside(out, join(out, 'repo-a'))
  if ((await readdir(root).catch(() => null))?.length) throw blocked('repo-a must be a fresh empty directory; use a fresh evidence output')
  let provider
  try {
    await mkdir(join(root, 'home'), { recursive: true, mode: 0o700 })
    await mkdir(join(root, 'core'), { mode: 0o700 })
    provider = await startProviderFixture()
  } catch (error) {
    await cleanupFixture(root) // 目录/provider 阶段失败也不遗留 repo-a
    throw error
  }
  const home = join(root, 'home'), data = join(root, 'core')
  let host
  const close = async () => { try { await host?.close() } finally { try { await provider.close() } finally { await cleanupFixture(root) } } }
  try {
    const launch = async env => {
      const next = launchHost(binary, [...coreDataDirectoryArguments(data, { homeDirectory: home }), '--skill-library-root', join(data, 'skills'), '--mcp-config-path', join(data, 'mcp.json')], {
        cwd: root, requestTimeoutMs: 60000,
        env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
          LOOM_DEPLOYMENT_MODE: 'server', LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1', LOOM_OWNER_GITHUB_ID: '4242', LOOM_OWNER_GITHUB_LOGIN: 'fixture-owner',
          LOOM_GITHUB_CLIENT_ID: provider.clients.github.id, LOOM_GITHUB_CLIENT_SECRET: provider.clients.github.secret,
          LOOM_GITHUB_OAUTH_BASE_URL: provider.origin, LOOM_GITHUB_API_BASE_URL: provider.origin,
          LOOM_GOOGLE_CLIENT_ID: provider.clients.google.id, LOOM_GOOGLE_CLIENT_SECRET: provider.clients.google.secret,
          LOOM_GOOGLE_OAUTH_BASE_URL: provider.origin, LOOM_GOOGLE_API_BASE_URL: provider.origin, ...env }
      })
      host = next // 先赋值：readiness 失败也必须能被 close() 杀掉，不泄漏 Host 进程
      await within(next.ready, 90000, 'Host readiness')
      return next
    }
    host = await launch(mailEnv)
    const port = await freeLoopbackPort()
    const web = await within(host.request('host.web.start', { listen: `127.0.0.1:${port}`, publicOrigin: `http://127.0.0.1:${port}`, uiDirectory }), 90000, 'Host web start')
    if (new URL(web.origin).hostname !== '127.0.0.1') throw Error('Non-loopback Host refused')
    const claimCode = await within((async () => {
      const deadline = Date.now() + 29000
      while (Date.now() < deadline) {
        const match = /one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(host.stderr())
        if (match) return match[1]
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw Error('Claim code unavailable')
    })(), 30000, 'claim readiness')
    const fixture = { root, home, data, origin: web.origin, claimCode, legacyToken: web.administratorToken, provider,
      async restart(nextMailEnv = {}) {
        await host.close()
        host = await launch(nextMailEnv)
        const nextPort = await freeLoopbackPort()
        const nextWeb = await within(host.request('host.web.start', { listen: `127.0.0.1:${nextPort}`, publicOrigin: `http://127.0.0.1:${nextPort}`, uiDirectory }), 90000, 'Host web start')
        if (new URL(nextWeb.origin).hostname !== '127.0.0.1') throw Error('Non-loopback Host refused')
        fixture.origin = nextWeb.origin
        fixture.legacyToken = nextWeb.administratorToken
        return { origin: fixture.origin, administratorToken: fixture.legacyToken }
      }, close }
    return fixture
  } catch (error) {
    await close()
    throw error?.blocked ? error : Error('A-segment fixture startup failed (raw diagnostics suppressed)')
  }
}

async function ensureAFixture(c) {
  if (c.fixture?.aManaged) return c.fixture
  const mailSink = c.options.auth?.mailSink
  if (!mailSink?.origin) blocked('Supply auth.mailSink {origin}; the A segment runs against its own mail-enabled fixture (see restart contract)')
  const fixture = await startAFixture({ out: c.out, binary: c.options.host, uiDirectory: c.options.ui, mailEnv: buildMailEnv(mailSink, 'http') })
  fixture.aManaged = true
  ;(c.cleanups ??= []).push(() => fixture.close())
  c.secrets.push(fixture.claimCode, fixture.legacyToken)
  c.fixture = fixture
  c.identity = null
  return fixture
}
async function restartWithMail(c, mailEnv) {
  const fixture = c.fixture
  if (!fixture?.aManaged || typeof fixture.restart !== 'function') blocked('The A-segment restartable fixture is unavailable (needs --host/--ui on Linux; see the restart contract)')
  const next = await fixture.restart(mailEnv)
  c.identity = null // 重启后 origin 已变：旧会话键不再适用
  if (next?.administratorToken && !c.secrets.includes(next.administratorToken)) c.secrets.push(next.administratorToken)
  await navigate(c) // 真实打开新 origin：旧页面/旧会话不得参与任何后续判断，后续登录都是真实登录
  return next
}
async function ensureABrowser(c) {
  if (c.aBrowser) { c.browser = c.aBrowser; return c.aBrowser }
  c.aBrowser = await c.newBrowser('a-main', { maskSelectors: ['article pre span[data-wave3-masked-url]'] })
  c.browser = c.aBrowser
  c.identity = null
  await registerSinkUrlMask(c.aBrowser) // 收信箱 article pre 内的一次性 URL 先遮罩，transport/有效期文字保持可见
  return c.aBrowser
}

// 收信箱网页遮罩：把 article pre 内的 URL 子串包进带 data-wave3-masked-url 属性的 span；
// 视觉遮罩复用 browser.mjs 的既有 maskSelectors 机制（newBrowser 已注册该选择器，新页面导航立即生效），
// transport 标题与有效期等其余正文保持可见。这是截图书 1.3 认可的“脚本在截图前给 DOM 加遮罩”，
// 不删除或伪造任何内容。document_start 时 documentElement 可能为 null：先等 root，再监听 document。
export const SINK_URL_MASK_SCRIPT = [
  "(() => {",
  "  const wrap = root => {",
  "    for (const pre of root.querySelectorAll('article pre')) {",
  "      for (const node of [...pre.childNodes]) {",
  "        if (node.nodeType !== Node.TEXT_NODE || !node.textContent || !node.textContent.includes('http')) continue",
  "        const fragment = document.createDocumentFragment()",
  "        for (const part of node.textContent.split(/(https?:\\/\\/[^\\s\"'<>)]+)/)) {",
  "          if (/^https?:\\/\\//.test(part)) {",
  "            const span = document.createElement('span')",
  "            span.setAttribute('data-wave3-masked-url', '')",
  "            span.textContent = part",
  "            fragment.append(span)",
  "          } else if (part) fragment.append(part)",
  "        }",
  "        node.replaceWith(fragment)",
  "      }",
  "    }",
  "  }",
  "  const apply = () => { if (document.documentElement) wrap(document) }",
  "  apply()",
  "  new MutationObserver(apply).observe(document, { childList: true, subtree: true })",
  "})()"
].join('\n')
export const SINK_URL_MASK_SELECTOR = 'article pre span[data-wave3-masked-url]'
async function registerSinkUrlMask(browser) {
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: SINK_URL_MASK_SCRIPT })
  await browser.evaluate(SINK_URL_MASK_SCRIPT)
}

// —— 薄本地适配（语义与 cases-w 同名私有助手一致）——
async function navigate(c, suffix = '') { await c.browser.navigate(c.fixture.origin + '/' + suffix) }
async function account(c) { await navigate(c, '?section=account'); await c.browser.wait('document.querySelector("#settings-auth-account")') }
async function identity(c, role) {
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  await account(c)
  await c.browser.wait(`(document.querySelector("#settings-auth-account")?.closest("section")?.innerText || '').includes(${quoted(role === 'owner' ? '管理员' : '成员')})`)
  c.identity = role
}
async function logout(c) {
  await account(c); await click(c, '退出当前连接'); await c.browser.wait('document.querySelector(".web-login")'); c.identity = null
}
async function owner(c) {
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === 'owner') return
  if (c.identity) await logout(c)
  await navigate(c, '')
  c.fixture.provider.select('owner')
  if (await c.browser.evaluate(`[...document.querySelectorAll('button')].some(e => (e.textContent || '').includes('使用 GitHub 登录'))`)) await click(c, '使用 GitHub 登录')
  else {
    requireValue(c.fixture.claimCode, 'Owner claim code unavailable')
    await fill(c, '.web-login input[type=password]', c.fixture.claimCode)
    await click(c, '使用 GitHub 认领并绑定管理员')
  }
  await identity(c, 'owner')
}
async function loginAs(c, account2, password, tag) {
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === tag) return
  if (c.identity) await logout(c)
  await navigate(c)
  await fill(c, '#web-login-account', account2); await fill(c, '#web-login-password', password)
  await c.browser.click('document.querySelector(".web-login form button[type=submit]")')
  await identity(c, 'member'); c.identity = tag
}
async function statusEvidence(c, name, status, wanted) {
  await c.receipt(name, { status, expectedStatus: wanted })
  await c.terminalStatus(name, status, wanted)
  assert.equal(status, wanted, 'Unexpected HTTP status')
}
async function fillByIndex(c, selector, index, value) {
  await c.browser.evaluate(`(() => { const e = document.querySelectorAll(${quoted(selector)})[${index}]; if (!e) throw Error('Missing input'); const setter = Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set; setter.call(e, ${quoted(value)}); e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); })()`)
}
async function invite(c, note) {
  await owner(c); await account(c)
  const scope = 'document.querySelector("section[aria-label=邀请]")'
  await fill(c, 'section[aria-label="邀请"] input', note)
  await fill(c, 'section[aria-label="邀请"] input[inputmode="numeric"]', '1')
  await click(c, '生成邀请', scope)
  await c.browser.wait('document.querySelector("section[aria-label=邀请] .ln-review-card pre")?.textContent?.length > 0')
  const token = await c.browser.evaluate('document.querySelector("section[aria-label=邀请] .ln-review-card pre")?.textContent')
  assert.ok(typeof token === 'string' && token.length > 0, 'UI invitation token absent')
  c.secrets.push(token)
  return token
}
async function inspectMemberA(c) {
  await owner(c); await account(c)
  const row = `[...document.querySelectorAll('section[aria-label=用户] article')].find(e => e.textContent.includes(${quoted(c.aAccount)}))`
  await c.browser.click(`[...(${row}).querySelectorAll('button')].find(e => (e.textContent || '').trim() === '查看成员内容' || e.getAttribute('aria-label') === '查看成员内容')`)
  await c.browser.wait('document.querySelector("#settings-admin-tables")')
}

// —— 收信箱（只读 /messages；sink 由外部按 mail-sink README 提供）——
async function sinkMessages(c) {
  const origin = c.options.auth?.mailSink?.origin
  if (!origin) blocked('Supply auth.mailSink {origin}')
  const reply = await fetch(origin + '/messages', { signal: AbortSignal.timeout(10000) })
  assert.equal(reply.status, 200, 'Mail sink /messages unavailable')
  const messages = await reply.json()
  assert.ok(Array.isArray(messages), 'Mail sink returned no message list')
  return messages
}
const forRecipient = (messages, recipient) => messages.filter(message => Array.isArray(message?.to) && message.to.includes(recipient))
async function sinkCountFor(c, recipient) { return forRecipient(await sinkMessages(c), recipient).length }
// 无邮件断言：有界稳定窗口（默认 3s，每 250ms 采样），不接受瞬时单次查询当作证明。
async function assertNoMailFor(c, recipient, before, seconds = 3) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(await sinkCountFor(c, recipient), before, 'No mail may arrive for this address')
  }
}
async function waitForNewMail(c, recipient, before) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const mine = forRecipient(await sinkMessages(c), recipient)
    if (mine.length > before) return mine[mine.length - 1]
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw Error('No mail arrived for the requested address within 30s')
}
async function waitForNewMailCount(c, before) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const all = await sinkMessages(c)
    if (all.length > before) return all[all.length - 1]
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw Error('No test mail arrived within 30s')
}

// —— 邮件内容断言：同源一次性链接 + 有效期说明 + 无任何密钥；链接令牌先入 secrets ——
function extractSameOriginLink(c, mail) {
  const link = /https?:\/\/[^\s"'<>)]+/.exec(mail?.text || '')?.[0]
  assert.ok(link, 'Mail must contain a one-time link')
  const parsed = new URL(link)
  assert.equal(parsed.origin, c.fixture.origin, 'Mail link must point at the product origin')
  const hashParams = new URLSearchParams(parsed.hash.slice(1))
  const token = parsed.searchParams.get('token')
    || hashParams.get('reset-token')
    || hashParams.get('verify-token')
    || link.split('?')[0].split('#')[0].split('/').pop()
  ;(c.aTokens ??= [])
  if (token && !c.secrets.includes(token)) { c.secrets.push(token); c.aTokens.push(token) }
  return link
}
function assertResetMail(c, mail) {
  const text = typeof mail?.text === 'string' ? mail.text : ''
  assert.ok(/有效期|内有效|失效|过期/.test(text), 'Reset mail must state the validity period')
  assert.ok(![...SECRET_MARKERS, ...c.secrets].some(secret => text.includes(secret)), 'Reset mail must not contain passwords or other secrets')
  const link = extractSameOriginLink(c, mail)
  c.aLastResetLink = link
  return link
}

// —— 登录页忘记密码流（真实 UI 提交；被动 CDP 观测请求供 A09 状态证据）——
async function captureNotice(c) {
  return c.browser.evaluate(`(() => { const el = document.querySelector(".web-login [role=alert], .web-login [role=status], .web-login output, .web-login .notice"); return el ? el.textContent.trim() : (document.querySelector(".web-login")?.innerText || "").trim() })()`)
}
async function forgotPassword(c, email) {
  if (c.identity) await logout(c)
  await navigate(c)
  const forgot = `[...document.querySelectorAll('.web-login a, .web-login button')].find(e => /忘记密码/.test(e.textContent || ''))`
  if (!await c.browser.evaluate(`!!(${forgot})`)) throw Error('Login page has no 忘记密码 entry')
  const seen = []
  const off = c.browser.on?.('Network.requestWillBeSent', ({ request }) => {
    try {
      const url = new URL(request.url)
      if (request.method === 'POST' && url.pathname.startsWith('/api/v1/')) seen.push({ path: url.pathname, body: request.postData ?? null })
    } catch { /* ignore unparseable URLs */ }
  })
  try {
    await c.browser.click(forgot)
    await c.browser.wait(`!!(document.querySelector('.web-login input[type=email]') || document.querySelector('#web-login-account'))`)
    const emailInput = (await c.browser.evaluate('!!document.querySelector(".web-login input[type=email]")')) ? '.web-login input[type=email]' : '#web-login-account'
    await fill(c, emailInput, email)
    await c.browser.click(`document.querySelector('.web-login form button[type=submit]') || [...document.querySelectorAll('.web-login button')].find(e => /提交|发送|确定|重置/.test(e.textContent || ''))`)
    await c.browser.wait(`!!document.querySelector('.web-login [role=alert], .web-login [role=status]') || (document.querySelector('.web-login')?.innerText || '').includes('邮件')`, 15000)
    if (seen.length) {
      c.forgotPath ??= seen[seen.length - 1].path.replace(/^\/api\/v1\//, '')
      try { c.forgotBody ??= seen[seen.length - 1].body ? JSON.parse(seen[seen.length - 1].body) : undefined } catch { c.forgotBody ??= undefined }
    }
    return await captureNotice(c)
  } finally { off?.() }
}

// —— 一次性链接消费（真实导航即真实使用）——
async function completeReset(c, link, newPassword) {
  await c.browser.navigate(link)
  await c.browser.wait(`document.querySelectorAll('input[type=password]').length >= 1`, 20000)
  const inputs = await c.browser.evaluate(`document.querySelectorAll('form input[type=password]').length`)
  assert.ok(inputs >= 1, 'Set-new-password form missing')
  await fillByIndex(c, 'form input[type=password]', 0, newPassword)
  if (inputs >= 2) await fillByIndex(c, 'form input[type=password]', 1, newPassword)
  await c.browser.click(`document.querySelector('form button[type=submit]') || [...document.querySelectorAll('form button')].find(e => /重置|设置|保存|确定/.test(e.textContent || ''))`)
  await c.browser.wait(`!!document.querySelector('.web-authenticated-shell:not([hidden])') || /成功|已重置|已设置|已更新/.test(document.body.innerText)`, 20000)
}
async function assertInvalidLinkPage(c) {
  const alreadyInvalid = await c.browser.evaluate(`(document.body.innerText || '').includes('失效') || (document.body.innerText || '').includes('无效')`)
  if (!alreadyInvalid && await c.browser.evaluate(`document.querySelectorAll('form input[type=password]').length >= 1`)) {
    const candidate = randomUUID(); c.secrets.push(candidate)
    const inputs = await c.browser.evaluate(`document.querySelectorAll('form input[type=password]').length`)
    await fillByIndex(c, 'form input[type=password]', 0, candidate)
    if (inputs >= 2) await fillByIndex(c, 'form input[type=password]', 1, candidate)
    await c.browser.click(`document.querySelector('form button[type=submit]') || [...document.querySelectorAll('form button')].find(e => /重置|设置|保存|确定/.test(e.textContent || ''))`)
  }
  await c.browser.wait(`(document.body.innerText || '').includes('失效') || (document.body.innerText || '').includes('无效')`, 15000)
  assert.equal(await c.browser.evaluate('!!document.querySelector(".web-authenticated-shell:not([hidden])")'), false, 'A spent link must not authenticate')
}

// —— 段内准备（标记为 labeled setup 的真实操作）：owner claim + 成员登录总开关 ——
async function ensureGateOpen(c) {
  if (c.aGateOpen) return
  await owner(c); await account(c)
  await click(c, '开启成员登录')
  await c.browser.wait(`[...document.querySelectorAll('[role=alertdialog]')].some(e => (e.getAttribute('aria-label') || '') === '确认管理操作')`)
  await click(c, '确认', 'document.querySelector("[role=alertdialog]")')
  await c.browser.wait(`(document.querySelector("#settings-admin-scope")?.closest("section")?.innerText || document.body.innerText || '').includes('关闭成员登录')`)
  assert.equal((await api(c, 'admin/settings')).json.settings.allowMemberLogin, true, 'Member login gate must be enabled')
  c.aGateOpen = true
  await c.receipt('labeled-setup', { action: 'claimed owner and enabled the member-login gate on the A-segment fixture' })
}
async function registerMember(c, { account: account2, password, email, invite }) {
  await navigate(c, '#invite=' + encodeURIComponent(invite))
  await c.browser.wait('document.querySelector("#web-login-password-confirm")')
  const emailInput = '.web-login input[type=email], #web-login-email'
  const hasSeparateEmail = await c.browser.evaluate(`!!document.querySelector(${quoted(emailInput)})`)
  const loginIdentifier = hasSeparateEmail ? account2 : (email || account2)
  await fill(c, '#web-login-account', loginIdentifier); await fill(c, '#web-login-password', password); await fill(c, '#web-login-password-confirm', password)
  if (hasSeparateEmail) await fill(c, emailInput, email)
  await click(c, '注册并登录')
  await identity(c, 'member')
  return loginIdentifier
}
async function verifyEmailViaUi(c, { email }) {
  await account(c)
  await c.browser.wait(`(document.querySelector("#settings-auth-account")?.closest("section")?.innerText || '').includes('未验证')`, 15000)
  const before = await sinkCountFor(c, email)
  const resend = `[...document.querySelectorAll('#settings-auth-account button, section[aria-labelledby=settings-auth-account] button')].find(e => /重新发送/.test(e.textContent || ''))`
  if (!await c.browser.evaluate(`!!(${resend})`)) throw Error('Account page has no resend-verification control')
  await c.browser.click(resend)
  const mail = await waitForNewMail(c, email, before)
  const link = extractSameOriginLink(c, mail)
  await c.browser.navigate(c.options.auth.mailSink.origin + '/')
  await c.browser.wait(`document.body.innerText.includes('HTTP') || document.body.innerText.includes('SMTP')`)
  await c.shots('verification-mail-sink-simulated')
  await c.browser.navigate(link)
  if (await c.browser.evaluate(`!!document.querySelector('.web-login form button[type=submit]')`)) {
    await c.browser.click(`document.querySelector('.web-login form button[type=submit]')`)
    await c.browser.wait(`(document.querySelector('.web-login')?.innerText || '').includes('已验证')`, 15000)
  }
  await account(c)
  await c.browser.wait(`(document.querySelector("#settings-auth-account")?.closest("section")?.innerText || '').includes('已验证')`, 20000)
}
async function ensureMemberA(c) {
  await ensureAFixture(c); await ensureABrowser(c)
  if (c.aRegisteredA) { await loginAs(c, c.aAccount, c.aPassword, 'a'); return }
  await ensureGateOpen(c) // 注册成员前必须先开总开关（A01 已建则跳过）
  await owner(c)
  c.inviteA2 = await invite(c, '验收成员A')
  if (c.identity) await logout(c)
  c.aEmail ??= 'acceptance-a@fixture.test'
  c.aAccount = await registerMember(c, { account: c.aAccount, password: c.aPassword, email: c.aEmail, invite: c.inviteA2 })
  c.aRegisteredA = true
  await c.receipt('labeled-setup-member-registered', { action: 'registered member A on the A-segment fixture', account: c.aAccount })
}

// A01：先标记性 owner claim + 打开总开关，再在真实成员登录页断言三种登录与忘记密码；
// OAuth provider 集合实抓并严格等于 {GitHub, Google}。
export async function A01(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  if (c.identity) await logout(c)
  await navigate(c)
  const unclaimed = await c.browser.evaluate(`[...document.querySelectorAll('button')].some(e => (e.textContent || '').includes('使用 GitHub 认领并绑定管理员'))`)
  if (unclaimed || !c.aGateOpen) {
    await ensureGateOpen(c)
    await logout(c)
  }
  await navigate(c)
  const text = await c.browser.evaluate('(document.querySelector(".web-login")?.innerText || "")')
  assert.ok(text.includes('GitHub') && text.includes('Google'), 'Login page must offer GitHub and Google')
  assert.equal(await c.browser.evaluate('!!document.querySelector("#web-login-password")'), true, 'Password login must be offered')
  assert.ok(/忘记密码/.test(text), '忘记密码 entry must be present while mail is configured')
  // 实抓 OAuth 按钮 provider 集合：任何第三方（LinuxDO 或其它）都会让集合不等于 {github, google}。
  const oauthProviders = await c.browser.evaluate(`[...document.querySelectorAll('.web-login button, .web-login a')]
    .map(e => ((e.textContent || '') + ' ' + (e.getAttribute('aria-label') || '')).trim())
    .filter(t => /使用/.test(t) && /登录|绑定/.test(t))
    .map(t => { const m = /使用\\s*([^\\s（(]+)/.exec(t); return m ? m[1].toLowerCase() : '' }).filter(Boolean)`)
  assert.deepEqual([...new Set(oauthProviders)].sort(), ['github', 'google'], 'The login page must offer exactly GitHub and Google OAuth, no third-party provider')
  await c.receipt('login-methods', { github: true, google: true, password: true, forgotPassword: true, oauthProviders: [...new Set(oauthProviders)].sort() })
  await c.shots('three-login-methods', true)
}

// A02：已注册并验证过的邮箱申请找回（验证为标记性真实前置），记录提示原文。
export async function A02(c) {
  guard(c)
  await ensureMemberA(c)
  if (!c.aVerifiedA) {
    await verifyEmailViaUi(c, { email: c.aEmail })
    c.aVerifiedA = true
    await c.receipt('labeled-setup-email-verified', { action: 'verified member A email via the real account-page flow before A02' })
  }
  if (c.identity) await logout(c)
  const before = await sinkCountFor(c, c.aEmail)
  const notice = await forgotPassword(c, c.aEmail)
  // 中性防枚举句是验收标准：必须包含「如果这个邮箱注册过」；且这封重置邮件必须真实到达收信箱。
  assert.ok(notice.includes('如果这个邮箱注册过'), 'The reset request must show the neutral anti-enumeration notice from the acceptance book')
  const mail = await waitForNewMail(c, c.aEmail, before)
  assertResetMail(c, mail)
  c.aResetNotice = notice
  await c.receipt('registered-email-notice', { notice, mailArrived: true, transport: mail.transport })
  await c.shots('forgot-registered', true)
}

// A03：未注册邮箱 → 同一句提示 + 收信箱无新邮件。
export async function A03(c) {
  guard(c)
  requireValue(c.aResetNotice, 'A02 registered-email notice missing')
  await ensureAFixture(c); await ensureABrowser(c)
  const unregistered = 'nobody@fixture.test'
  const before = await sinkCountFor(c, unregistered)
  const notice = await forgotPassword(c, unregistered)
  assert.equal(notice, c.aResetNotice, 'Unregistered email must show exactly the same notice')
  await assertNoMailFor(c, unregistered, before, 3)
  await c.receipt('unregistered-email', { sameNotice: true, mailsSent: 0, stableWindowMs: 3000 })
  await c.shots('forgot-unregistered')
}

// A04：SMTP 与 HTTP 各发一次（切换 LOOM_MAIL_TRANSPORT 后重启），收信箱网页截图标注两种来源（URL 已遮罩）。
export async function A04(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  const mailSink = c.options.auth?.mailSink
  if (!mailSink?.sslCertFile) blocked('auth.mailSink.sslCertFile (sink CA PEM) is required for the SMTP round; verified TLS is mandatory')
  requireValue(c.aEmail, 'A02 member A email setup missing')
  await restartWithMail(c, buildMailEnv(mailSink, 'smtp'))
  await c.receipt('labeled-setup-transport-smtp', { action: 'restarted the A fixture with LOOM_MAIL_TRANSPORT=smtp' })
  if (c.identity) await logout(c)
  let before = await sinkCountFor(c, c.aEmail)
  await forgotPassword(c, c.aEmail)
  const smtpMail = await waitForNewMail(c, c.aEmail, before)
  assert.equal(smtpMail.transport, 'SMTP', 'The SMTP round must deliver via SMTP')
  assertResetMail(c, smtpMail)
  await restartWithMail(c, buildMailEnv(mailSink, 'http'))
  await c.receipt('labeled-setup-transport-http', { action: 'restarted the A fixture with LOOM_MAIL_TRANSPORT=http' })
  if (c.identity) await logout(c)
  before = await sinkCountFor(c, c.aEmail)
  await forgotPassword(c, c.aEmail)
  const httpMail = await waitForNewMail(c, c.aEmail, before)
  assert.equal(httpMail.transport, 'HTTP', 'The HTTP round must deliver via HTTP')
  assertResetMail(c, httpMail)
  await c.browser.navigate(mailSink.origin + '/')
  await c.browser.wait(`document.body.innerText.includes('SMTP') && document.body.innerText.includes('HTTP')`)
  await c.shots('mail-sink-simulated-both-transports')
  await c.receipt('mail-transports', { smtp: true, http: true, oneTimeLinksMasked: true, fixture: 'mail-sink (simulated)' })
}

// A04b：管理台「发一封测试邮件」→ 必须是成功语义的提示 + 收信箱真实收到；错误语义一律 fail。
export async function A04b(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  const mailSink = requireValue(c.options.auth?.mailSink, 'auth.mailSink config required')
  await owner(c); await account(c)
  const testMail = `[...document.querySelectorAll('button')].find(e => /测试邮件/.test(e.textContent || ''))`
  if (!await c.browser.evaluate(`!!(${testMail})`)) throw Error('Admin console has no send-test-mail control')
  const testEmailInput = '#settings-admin-mail input[type=email], section[aria-labelledby=settings-admin-mail] input[type=email]'
  if (await c.browser.evaluate(`!!document.querySelector(${quoted(testEmailInput)})`)) {
    await fill(c, testEmailInput, c.aEmail ?? 'owner@fixture.test')
  }
  const before = (await sinkMessages(c)).length
  await c.browser.click(testMail)
  const notice = await presentedNotice(c)
  assert.ok(/成功|已发送|已由发信服务接受|已接受/.test(notice), 'The test-mail result must present success; a failure notice cannot pass A04b')
  assert.ok(![...SECRET_MARKERS, ...c.secrets].some(secret => notice.includes(secret)), 'The notice must not contain secrets')
  const mail = await waitForNewMailCount(c, before)
  await c.receipt('admin-test-mail', { transport: mail.transport, successNotice: true, delivered: true })
  await c.shots('admin-test-mail-success') // 产品侧成功提示截图，不能只交收信箱
  await c.browser.navigate(mailSink.origin + '/')
  await c.shots('admin-test-mail-sink-simulated')
}

// A04c：两轮——先 smtp-only 死端点证明 UI 呈现失败且零投递；再 auto 死 SMTP + HTTP 收到降级信。
export async function A04c(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  const mailSink = requireValue(c.options.auth?.mailSink, 'auth.mailSink config required')
  await owner(c); await account(c)
  const testMail = `[...document.querySelectorAll('button')].find(e => /测试邮件/.test(e.textContent || ''))`
  if (!await c.browser.evaluate(`!!(${testMail})`)) throw Error('Admin console has no send-test-mail control')
  const testEmailInput = '#settings-admin-mail input[type=email], section[aria-labelledby=settings-admin-mail] input[type=email]'
  await restartWithMail(c, buildMailEnv(mailSink, 'smtp-broken'))
  await c.receipt('labeled-setup-smtp-broken', { action: 'restarted the A fixture with a dead SMTP endpoint, transport=smtp only, HTTP unconfigured' })
  await owner(c); await account(c)
  if (await c.browser.evaluate(`!!document.querySelector(${quoted(testEmailInput)})`)) {
    await fill(c, testEmailInput, c.aEmail ?? 'owner@fixture.test')
  }
  const beforeAny = (await sinkMessages(c)).length
  await c.browser.click(testMail)
  const failure = await presentedNotice(c)
  assert.ok(failure.length > 0 && (!/成功|已发送|已由发信服务接受|已接受/.test(failure) || /没有.*成功|未.*成功|失败/.test(failure)), 'The dead-SMTP round must present a human-readable failure, not a success claim')
  assert.ok(![...SECRET_MARKERS, ...c.secrets].some(secret => failure.includes(secret)), 'The failure presentation must not contain secrets')
  {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250))
      assert.equal((await sinkMessages(c)).length, beforeAny, 'No mail may be delivered while SMTP is dead and HTTP is unconfigured')
    }
  }
  await c.shots('smtp-failure-presented')
  await restartWithMail(c, buildMailEnv(mailSink, 'auto-broken'))
  await c.receipt('labeled-setup-auto-broken', { action: 'restarted the A fixture with the same dead SMTP endpoint and LOOM_MAIL_TRANSPORT=auto' })
  await owner(c); await account(c)
  if (await c.browser.evaluate(`!!document.querySelector(${quoted(testEmailInput)})`)) {
    await fill(c, testEmailInput, c.aEmail ?? 'owner@fixture.test')
  }
  const beforeHttp = (await sinkMessages(c)).filter(message => message.transport === 'HTTP').length
  await c.browser.click(testMail)
  const deadline = Date.now() + 30000
  let httpMail = null
  while (Date.now() < deadline && !httpMail) {
    httpMail = (await sinkMessages(c)).filter(message => message.transport === 'HTTP').slice(beforeHttp)[0] ?? null
    if (!httpMail) await new Promise(resolve => setTimeout(resolve, 500))
  }
  assert.ok(httpMail, 'auto mode must fall back to HTTP and deliver the test mail')
  await c.shots('smtp-failure-http-fallback')
  await c.receipt('auto-fallback', { smtpFailurePresented: true, smtpRoundDelivered: 0, httpDelivered: true, transport: httpMail.transport })
}
async function presentedNotice(c) {
  await c.browser.wait(`!document.querySelector('section[aria-labelledby=settings-admin-mail] form[aria-busy=true]')`, 30000)
  const selector = `[role=alert]:not([data-loading-placeholder]), section[aria-labelledby=settings-admin-mail] [role=status]:not([data-loading-placeholder]), [role=status]:not([data-loading-placeholder]), [role=alertdialog]`
  await c.browser.wait(`!!document.querySelector(${quoted(selector)})`, 30000)
  return c.browser.evaluate(`(document.querySelector('[role=alert]:not([data-loading-placeholder])') || document.querySelector('section[aria-labelledby=settings-admin-mail] [role=status]:not([data-loading-placeholder])') || document.querySelector('[role=status]:not([data-loading-placeholder]), [role=alertdialog]') || {}).textContent?.trim() || ''`)
}

// A05：点链接 → 设新密码 → 新密码登录成功（截图为进入工作台）→ 旧密码被拒。
export async function A05(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  requireValue(c.aEmail, 'A02 member A email setup missing')
  const oldPassword = c.aPassword
  if (c.identity) await logout(c)
  const before = await sinkCountFor(c, c.aEmail)
  await forgotPassword(c, c.aEmail)
  const mail = await waitForNewMail(c, c.aEmail, before)
  const link = assertResetMail(c, mail)
  const newPassword = randomUUID(); c.secrets.push(newPassword)
  await completeReset(c, link, newPassword)
  if (await c.browser.evaluate('!!document.querySelector(".web-authenticated-shell:not([hidden])")')) await logout(c)
  await loginAs(c, c.aAccount, newPassword, 'a')
  await c.shots('new-password-login', true) // 这张截图是新密码成功登录、进入工作台的真实状态
  if (c.identity) await logout(c)
  await fill(c, '#web-login-account', c.aAccount); await fill(c, '#web-login-password', oldPassword)
  await c.browser.click('document.querySelector(".web-login form button[type=submit]")')
  await c.browser.wait(`!!document.querySelector('.web-login [role=alert]') || /失败|错误|不正确/.test((document.querySelector('.web-login') || {}).innerText || '')`, 15000)
  assert.equal(await c.browser.evaluate('!!document.querySelector(".web-authenticated-shell:not([hidden])")'), false, 'The old password must not log in')
  c.aPassword = newPassword
  await c.receipt('password-reset', { oldRejected: true, newAccepted: true })
  await c.shots('old-password-rejected')
}

// A06：同一链接再点一次 → 已失效页。
export async function A06(c) {
  guard(c)
  requireValue(c.aLastResetLink, 'A05 reset link missing')
  await ensureAFixture(c); await ensureABrowser(c)
  if (c.identity) await logout(c)
  await c.browser.navigate(c.aLastResetLink)
  await assertInvalidLinkPage(c)
  await c.receipt('link-replay', { reused: true, rejected: true })
  await c.shots('link-already-used')
}

// A07：等过期（TTL 钩子由 auth.resetTtl 配置注入重启环境）→ 已失效页。
export async function A07(c) {
  guard(c)
  const ttl = c.options.auth?.resetTtl
  if (!ttl?.env || !ttl?.value) blocked('Supply auth.resetTtl {env, value} (Host test-only TTL override env); expiry cannot be fabricated')
  const ttlMs = Number(ttl.value)
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 120000) blocked('auth.resetTtl.value must be 1000..120000 ms')
  await ensureAFixture(c); await ensureABrowser(c)
  const mailSink = requireValue(c.options.auth?.mailSink, 'auth.mailSink config required')
  requireValue(c.aEmail, 'A02 member A email setup missing')
  await restartWithMail(c, { ...buildMailEnv(mailSink, 'http'), [ttl.env]: String(ttl.value) })
  await c.receipt('labeled-setup-ttl-override', { action: `restarted the A fixture with ${ttl.env}=${ttl.value}` })
  if (c.identity) await logout(c)
  const before = await sinkCountFor(c, c.aEmail)
  await forgotPassword(c, c.aEmail)
  const mail = await waitForNewMail(c, c.aEmail, before)
  const link = assertResetMail(c, mail)
  await new Promise(resolve => setTimeout(resolve, ttlMs + 5000))
  await c.browser.navigate(link)
  await assertInvalidLinkPage(c)
  await c.receipt('link-expired', { ttlMs })
  await c.shots('link-expired')
}

// A08：重置前另一台设备已登录 → 重置后那台设备回到登录页。
export async function A08(c) {
  guard(c)
  const fixture = await ensureAFixture(c); await ensureABrowser(c)
  requireValue(c.aEmail, 'A02 member A email setup missing')
  await restartWithMail(c, buildMailEnv(c.options.auth?.mailSink, 'http'))
  await c.receipt('labeled-setup-clear-windows-a08', { action: 'restarted the A fixture to clear in-memory rate windows before A08' })
  await loginAs(c, c.aAccount, c.aPassword, 'a')
  const main = c.browser, mainIdentity = c.identity
  const second = await c.newBrowser('a08-second-device')
  c.browser = second; c.identity = null
  try { await loginAs(c, c.aAccount, c.aPassword, 'a') } finally { c.browser = main; c.identity = mainIdentity }
  if (c.identity) await logout(c)
  const before = await sinkCountFor(c, c.aEmail)
  await forgotPassword(c, c.aEmail)
  const mail = await waitForNewMail(c, c.aEmail, before)
  const link = assertResetMail(c, mail)
  const newPassword = randomUUID(); c.secrets.push(newPassword)
  await completeReset(c, link, newPassword)
  c.browser = second; c.identity = null
  try {
    try { await c.browser.wait('document.querySelector(".web-login")', 15000) }
    catch { await c.browser.navigate(fixture.origin + '/'); await c.browser.wait('document.querySelector(".web-login")', 15000) }
    await c.shots('reset-kicked-other-device')
  } finally { c.browser = main; c.identity = null }
  c.aPassword = newPassword
  await c.receipt('reset-revokes-sessions', { otherDeviceBackAtLogin: true })
}

// A09：同一邮箱连续 5 次；第 4 次起限流（UI 文案 + 观测端点 429 状态证据）；只发前 3 封。
export async function A09(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  requireValue(c.aEmail, 'A02 member A email setup missing')
  await restartWithMail(c, buildMailEnv(c.options.auth?.mailSink, 'http'))
  await c.receipt('labeled-setup-clear-windows-a09', { action: 'restarted the A fixture to clear in-memory rate windows before the 5-request sequence' })
  if (c.identity) await logout(c)
  const before = await sinkCountFor(c, c.aEmail)
  for (let i = 1; i <= 5; i++) {
    const notice = await forgotPassword(c, c.aEmail)
    if (i < 4) assert.ok(!/稍后再试|频繁/.test(notice), `Request ${i} must not be rate-limited yet`)
    else assert.ok(/稍后再试|频繁/.test(notice), `Request ${i} must be rate-limited with a visible notice`)
  }
  requireValue(c.forgotPath, 'forgot-password endpoint was not observed; status evidence unavailable')
  await statusEvidence(c, 'rate-limit', (await api(c, c.forgotPath, { method: 'POST', body: c.forgotBody, token: '' })).status, 429)
  assert.equal((await sinkCountFor(c, c.aEmail)) - before, 3, 'Exactly the first three requests may send mail')
  await c.receipt('rate-limit-summary', { requests: 5, mailsSent: 3 })
  await c.shots('rate-limited', true)
}

// A10：未验证邮箱的账号申请找回 → 无重置邮件（成员 C 为标记性真实注册，保持未验证）。
export async function A10(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  await owner(c)
  c.inviteC = await invite(c, '验收成员C')
  if (c.identity) await logout(c)
  c.cPass ??= randomUUID(); c.secrets.push(c.cPass)
  const email = 'acceptance-c@fixture.test'
  const registeredC = await registerMember(c, { account: 'acceptance-c', password: c.cPass, email, invite: c.inviteC })
  if (c.identity) await logout(c)
  const before = await sinkCountFor(c, email)
  await forgotPassword(c, email)
  await assertNoMailFor(c, email, before, 3)
  c.memberC = { account: registeredC, password: c.cPass, email, verified: false }
  await c.receipt('unverified-email', { mailsSent: 0 })
  await c.shots('unverified-no-reset-mail')
}

// A11：未验证 → 重发验证邮件 → 点信内链接 → 已验证（成员 C）。
export async function A11(c) {
  guard(c)
  requireValue(c.memberC, 'A10 unverified member C missing')
  await ensureAFixture(c); await ensureABrowser(c)
  await loginAs(c, c.memberC.account, c.memberC.password, 'c')
  await verifyEmailViaUi(c, { email: c.memberC.email })
  c.memberC.verified = true
  await c.receipt('email-verified', { account: c.memberC.account })
  await c.shots('email-verified', true)
}

// A12：只用 GitHub 登录、没设密码的账号申请找回 → 提示用 GitHub 登录 + 无邮件。
export async function A12(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  if (c.identity) await logout(c)
  const email = 'owner@fixture.test'
  const before = await sinkCountFor(c, email)
  const notice = await forgotPassword(c, email)
  const pageText = await c.browser.evaluate('(document.querySelector(".web-login")?.innerText || "")')
  assert.ok(/GitHub/.test(notice) || /GitHub/.test(pageText), 'A GitHub-only account must be pointed at GitHub login')
  await assertNoMailFor(c, email, before, 3)
  await c.receipt('github-only-account', { mailsSent: 0 })
  await c.shots('github-only-account', true)
}

// A13：去掉发信配置重启 → 登录页无忘记密码，改为联系管理员。
export async function A13(c) {
  guard(c)
  await ensureAFixture(c); await ensureABrowser(c)
  await restartWithMail(c, buildMailEnv(c.options.auth?.mailSink, 'none'))
  await c.receipt('labeled-setup-no-mail', { action: 'restarted the A fixture without any mail configuration' })
  if (c.identity) await logout(c)
  await navigate(c)
  const text = await c.browser.evaluate('(document.querySelector(".web-login")?.innerText || "")')
  assert.equal(/忘记密码/.test(text), false, '忘记密码 must be hidden without mail configuration')
  await c.browser.wait(`(document.querySelector(".web-login")?.innerText || '').includes('联系管理员')`, 15000)
  await c.receipt('no-mail-config', { forgotHidden: true, contactAdminShown: true })
  await c.shots('no-mail-config', true)
}

// A14：存储证据——令牌经 stdin 交给受控只读扫描脚本；明文必须 0 命中，
// 且一次性令牌的 sha256 摘要必须能在存储中观察到（仅零明文不能证明“只存哈希”）。
const STORAGE_SCAN_SCRIPT = [
  "const { readdirSync, readFileSync } = require('node:fs')",
  "const { join } = require('node:path')",
  "const { createHash } = require('node:crypto')",
  "const tokens = readFileSync(0, 'utf8').split('\\n').filter(Boolean)",
  "const digests = tokens.map(token => createHash('sha256').update(token).digest('hex'))",
  "let plaintextHits = 0, digestHits = 0, filesScanned = 0",
  "const hashFormats = {}",
  "const note = format => { hashFormats[format] = (hashFormats[format] ?? 0) + 1 }",
  "const walk = directory => {",
  "  let entries; try { entries = readdirSync(directory, { withFileTypes: true }) } catch (e) { if (e && e.code === 'EACCES') return; throw e }",
  "  for (const entry of entries) {",
  "    const path = join(directory, entry.name)",
  "    if (entry.isDirectory()) { walk(path); continue }",
  "    if (!entry.isFile()) continue",
  "    filesScanned++",
  "    const bytes = readFileSync(path)",
  "    for (const token of tokens) if (bytes.includes(Buffer.from(token))) plaintextHits++",
  "    for (const digest of digests) if (bytes.includes(Buffer.from(digest))) digestHits++",
  "    for (const match of bytes.toString('latin1').matchAll(/\\$2[aby]\\$|\\$argon2(id|d|i)\\$/g)) note(match[0].startsWith('$2') ? 'bcrypt' : 'argon2')",
  "  }",
  "}",
  "  const dir = process.argv[process.argv.length - 1]",
  "  if (!dir) { process.stderr.write('storage directory missing'); process.exit(2) }",
  "  walk(dir)",
  "process.stdout.write(JSON.stringify({ tokensChecked: tokens.length, filesScanned, plaintextHits, digestHits, hashFormats }, null, 2) + '\\n')"
].join('\n')
export async function A14(c) {
  guard(c)
  requireValue((c.aTokens ?? []).length, 'A05/A07/A11 collected no one-time tokens to check')
  const fixture = await ensureAFixture(c)
  const reply = await c.exec(process.execPath, ['-e', STORAGE_SCAN_SCRIPT, fixture.data], { input: c.aTokens.join('\n') })
  assert.equal(reply.code, 0, 'The controlled read-only storage scan must succeed')
  const report = JSON.parse(reply.stdout)
  const terminal = await c.terminalCommand(process.execPath, ['-e', `console.log(${JSON.stringify(JSON.stringify(report, null, 2))})`], 'TOKEN-STORAGE')
  await c.terminalScreenshot([terminal.logPath], 'token-storage')
  const rendered = await readFile(terminal.logPath, 'utf8')
  const nonEmptyLines = rendered.split('\n').filter(line => line.trim()).length
  await c.receipt('token-storage', { tokensChecked: report.tokensChecked, filesScanned: report.filesScanned, plaintextHits: report.plaintextHits, digestHits: report.digestHits, hashFormats: report.hashFormats, reportLines: nonEmptyLines, digestObservable: report.digestHits > 0 })
  assert.equal(report.plaintextHits, 0, 'One-time tokens must never appear in plaintext in storage')
  assert.ok(nonEmptyLines >= 3, 'The storage report must render non-empty lines')
  if (report.digestHits === 0) blocked('One-time token digests are not observable on disk (memory-only storage?); the storage contract must expose read-only digest material for A14')
}

// A15：审计页必须有申请找回、重置成功、邮箱验证三类记录；空审计即 fail。
export async function A15(c) {
  guard(c)
  await ensureMemberA(c)
  await inspectMemberA(c)
  const audit = await c.browser.evaluate('[document.querySelector("#settings-admin-audit")?.closest("section")?.innerText, document.querySelector("#settings-admin-global-audit")?.closest("section")?.innerText].filter(Boolean).join("\\n") || null')
  if (!audit) throw Error('Audit UI missing') // 实际控件不存在 → fail，不降级为 unrun
  const rows = await c.browser.evaluate('[...document.querySelectorAll("section[aria-labelledby=settings-admin-audit] .ln-settings-row-description")].map(e => e.textContent)')
  await c.shots('audit-account-events')
  const actions = {
    passwordRequest: c.options.auditActions?.passwordRequest ?? 'password.request',
    passwordReset: c.options.auditActions?.passwordReset ?? 'password.reset',
    emailVerify: c.options.auditActions?.emailVerify ?? 'email.verify'
  }
  assert.ok(rows.length > 0, 'Audit must not be empty')
  const missing = Object.entries(actions).filter(([, action]) => !audit.includes(action)).map(([key]) => key)
  await c.receipt('audit-account', { actions, missing, rows: rows.length })
  assert.deepEqual(missing, [], 'Required account audit categories absent; empty audit is a failure')
}

export const casesA = { A01, A02, A03, A04, A04b, A04c, A05, A06, A07, A08, A09, A10, A11, A12, A13, A14, A15 }
