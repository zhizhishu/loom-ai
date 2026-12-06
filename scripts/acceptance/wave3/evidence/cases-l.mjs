// L01–L13 — 分享链接验收（线 S 的 w3-s 落地合同；只在本文件内写证据用例）。
//
// 合同正本（只读参考，未复制源代码）：
// - `_worktrees/w3-s/crates/loom-web/src/shares.rs`：`/api/v1/shares` CRUD、公开元数据、
//   `/s/<token>` 页面、沙箱 frame 与冻结文件；失效/撤销/未知统一 404 `share_unavailable`。
// - `_worktrees/w3-s/apps/web/src/shares-client.ts`：`ShareRow` 字段与 `/s/lo_` 链接形状。
// - `crates/loom-core/src/db_shares.rs` / `crates/loom-core/src/shares.rs`：`share` 表直接
//   并入 zero-migration baseline；表里只有 `token_hash`，没有明文 token，也没有升级/回退。
// - `_worktrees/w3-s/_artifacts/wave3-s/s1-contract.md`：路由与字段的唯一合同文本。
//
// 分段夹具（缺一即 unrun，绝不伪造通过）：
// - L01/L02/L03/L07/L08/L09/L11/L12 使用 W 段已建的云夹具与成员 A/B 状态（W06/W08/W11）；
//   W18 结束时身份可能是管理员，所以每个用例入口都显式重新登录 A（见 ensureA）。
// - L04/L05/L06/L10 使用操作员准备好的外部 Host（`options.l.endpoint` + 真实 owner session），
//   因为新建的 W 夹具里没有 mission/camp 工作区，也没有可复用的 page share。
//   L04 只接受配置里的 `options.l.pageShare`，不依赖 L10 的先后顺序。
// - L13 自己起一个一次性 Host：先把 Wave2 旧库复制进 `<out>/repo-l13` 并证明当前 Host 明确
//   拒绝它（数据库字节不变、没有自动升级备份目录），再在干净目录里直接初始化
//   zero-migration baseline（投影 189、唯一 245 回执、share 表）；真实 UI 认领 Owner、
//   建群并上传附件、用真实分享对话框创建分享、访客读取公开页；最后重启 Host 复读同一份
//   数据与同一条分享。
//
// 敏感信息：明文 token 只进 `c.secrets`，不进回执、终端日志或截图；分享链接在截图前由
// `L_MASK_SELECTORS`（以及本文件内的文本包裹脚本）遮罩。浏览器永远用全新 profile 当访客。
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { api, click, fill } from './cases-w.mjs'
import { writeEvidenceFile } from './manifest.mjs'
import { cleanupFixture, inside, startProviderFixture } from './cloud-fixture.mjs'
import { launchHost, within } from '../../../lib/host-test-client.mjs'
import { coreDataDirectoryArguments } from '../../../lib/runtime-camp-files-root.mjs'

const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
const quoted = JSON.stringify
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex')
const MODEL = 'deepseek-v4.1-flash'
// Allowed, non-safety-blocked loopback probe port for L04 (port 1 is refused by
// Chrome itself with ERR_UNSAFE_PORT and would prove nothing about CSP).
export const L04_PROBE_PORT = 18765

// The share link mask selectors this segment needs. The runner's base masks already
// include `[data-share-url]`; `newBrowser` must additionally accept these:
// - `input[data-testid="share-link"]` (the dialog's once-only link)
// - `input[readonly][aria-label="分享链接"]` (same control, label fallback)
// - `a[href*="/s/"]` (public page file anchors and any rendered share link)
// This module also wraps link text in `span[data-share-url]`, so L10's chat transcript
// is covered by the already-present `[data-share-url]` selector.
/** The public page's real ready container; the outer data-testid also exists while loading/error. */
export const L13_READY_SELECTOR = '[data-testid=public-share] .public-share-content'

/** Pure ready assertion: no loading/error container, no empty placeholder, title matches metadata. */
export function assertPublicShareReady(snapshot) {
  if (!snapshot || snapshot.ready !== true) throw Error('public share content is not ready')
  const text = typeof snapshot.text === 'string' ? snapshot.text.trim() : ''
  const expected = snapshot.metadataTitle === '' ? '分享的内容' : snapshot.metadataTitle
  if (snapshot.heading !== expected) throw Error('public share title does not match the anonymous metadata')
  if (!snapshot.hasFrame && text.length === 0 && !(snapshot.entries > 0)) throw Error('public share content is empty')
  if (text === '这份分享没有可显示的内容。') throw Error('public share shows the empty placeholder')
  return snapshot
}

/** A failed readiness/web-start must close the child before the error escapes (no orphan Host). */
export async function withLaunchCleanup(child, work) {
  try {
    return await work()
  } catch (error) {
    try {
      await child.close()
    } catch (cleanupError) {
      try { child.child?.kill?.('SIGKILL') } catch { /* process already gone */ }
      const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      if (error && typeof error === 'object') error.message = `${error.message ?? error}; failed launch cleanup: ${detail}`
      else throw Error(`${String(error)}; failed launch cleanup: ${detail}`)
    }
    throw error
  }
}

export const L_MASK_SELECTORS = Object.freeze([
  'input[data-testid="share-link"]',
  'input[readonly][aria-label="分享链接"]',
  'a[href*="/s/"]',
  '[data-share-url]'
])

/** Exact w3-s link shape: `/s/` + `lo_` + 32 lowercase hex. */
export const SHARE_PATH_PATTERN = /^\/s\/lo_[0-9a-f]{32}$/
const SHARE_TOKEN_PATTERN = /^lo_[0-9a-f]{32}$/
const SHARE_LINK_TEXT_PATTERN = /\/s\/lo_[0-9a-f]{32}/

export function parseSharePath(value) {
  if (typeof value !== 'string' || !SHARE_PATH_PATTERN.test(value)) throw Error('share path must be /s/lo_ + 32 lowercase hex')
  return { path: value, token: value.slice(3) }
}

export function parseShareUrl(value) {
  let url
  try { url = new URL(value) } catch { throw Error('share link is not a URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw Error('share link must be http(s)')
  const parsed = parseSharePath(url.pathname)
  return { ...parsed, url: value, origin: url.origin }
}

/** Expiry is exactly 1/7/30 days or never (null). */
/**
 * S1 answers a relative site path (`{share, url:'/s/<token>'}`); accept that exact
 * shape and also an absolute URL, resolving relative paths against the fixture origin.
 */
export function readCreationShare(json, origin) {
  const raw = json?.url
  if (typeof raw === 'string' && raw.startsWith('/')) {
    const parsed = parseSharePath(raw.split('?')[0])
    return { ...parsed, url: origin + parsed.path, origin }
  }
  return parseShareUrl(raw)
}

/** S2 ShareSource = OpenFilePreviewRequest | {kind:'artifact',missionId,artifactId}. */
export function validateShareSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw Error('share source must be an object')
  if (typeof source.kind !== 'string' || !source.kind) throw Error('share source needs a kind')
  if (source.kind === 'artifact') {
    if (typeof source.missionId !== 'string' || !source.missionId || typeof source.artifactId !== 'string' || !source.artifactId) {
      throw Error('artifact share source needs missionId and artifactId')
    }
  }
  return source
}

export function validateExpiryDays(value) {
  if (value === null) return null
  if (![1, 7, 30].includes(value)) throw Error('expiry must be 1, 7, 30 or null')
  return value
}

export function redactShareToken(text, token) {
  if (typeof text !== 'string' || typeof token !== 'string' || !token) return text
  return text.split(token).join('lo_[redacted]')
}

/** Parse the last HTTP response block from `curl -D -` output (tolerant of PTY `\r\n` -> `\n\n`). */
export function parseResponseHeaders(text) {
  if (typeof text !== 'string') throw Error('header text required')
  const normalized = text.replace(/\r/g, '')
  const blocks = normalized.split(/(?=^HTTP\/\d)/m).filter(block => /^HTTP\/\d/.test(block))
  if (!blocks.length) throw Error('no HTTP response block')
  const block = blocks[blocks.length - 1]
  const lines = block.split('\n')
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(lines[0])?.[1])
  if (!Number.isInteger(status)) throw Error('invalid status line')
  const headers = {}
  let sawHeader = false
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue
    const match = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+):\s*(.*)$/.exec(line)
    if (!match) {
      if (sawHeader) break
      continue
    }
    sawHeader = true
    const name = match[1].toLowerCase()
    const value = match[2].trim()
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`
  }
  return { status, headers }
}

/** The exact public-frame policy S1 installs (`loom-web/src/lib.rs` frame branch). */
export function assertFrameHeaders(headers) {
  const csp = String(headers?.['content-security-policy'] ?? '').toLowerCase()
  if (!csp) throw Error('frame response has no CSP')
  for (const required of ["sandbox allow-scripts", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'self'"]) {
    if (!csp.includes(required)) throw Error(`frame CSP missing ${required}`)
  }
  for (const forbidden of ['allow-same-origin', 'allow-forms', 'allow-popups', 'allow-modals']) {
    if (csp.includes(forbidden)) throw Error(`frame CSP must not include ${forbidden}`)
  }
  if (String(headers?.['x-content-type-options'] ?? '').toLowerCase() !== 'nosniff') throw Error('frame response must be nosniff')
  if (String(headers?.['referrer-policy'] ?? '').toLowerCase() !== 'no-referrer') throw Error('frame response must be no-referrer')
  if (!String(headers?.['cache-control'] ?? '').toLowerCase().includes('no-store')) throw Error('frame response must be no-store')
  return { csp, sandbox: 'allow-scripts', connectSrc: 'none', formAction: 'none' }
}

/** Pure guest-isolation assertion used after a fresh-profile public-page visit. */
export function assertGuestIsolation(snapshot) {
  assert.ok(snapshot && typeof snapshot === 'object', 'guest snapshot required')
  assert.equal(snapshot.cookies.length, 0, 'fresh guest must start with no cookie for the origin')
  assert.equal(snapshot.cookie, '', 'public page must not hold a document cookie')
  assert.deepEqual(snapshot.databases, [], 'fresh guest must have no IndexedDB database')
  assert.equal(snapshot.sessionRecord, null, 'fresh guest must have no stored web auth session')
  assert.equal(snapshot.authShell, false, 'public page must not authenticate')
  assert.equal(snapshot.loginPage, false, 'public page must not be the login page')
  assert.ok(!snapshot.localStorageKeys.some(key => /auth|session|token|credential/i.test(key)), 'no auth material in localStorage')
  assert.ok(!snapshot.sessionStorageKeys.some(key => /auth|session|token|credential/i.test(key)), 'no auth material in sessionStorage')
  assert.ok(snapshot.publicRequests.length > 0, 'the public metadata request must be observed')
  for (const request of snapshot.publicRequests) {
    const names = Object.keys(request.headers ?? {}).map(name => name.toLowerCase())
    assert.ok(!names.includes('authorization'), 'public request must not carry Authorization')
    assert.ok(!names.includes('cookie'), 'public request must not carry Cookie')
    assert.equal(request.associatedCookies, 0, 'public request must not associate any cookie')
  }
  return snapshot
}

/** SQL used only on a disposable Colab fixture DB; share id is strictly shaped. */
export function expirySql(shareId, timestamp = '2000-01-01T00:00:00Z') {
  if (typeof shareId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(shareId)) throw Error('invalid share id for expiry SQL')
  if (typeof timestamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(timestamp)) throw Error('invalid expiry timestamp')
  return `UPDATE share SET expires_at='${timestamp}' WHERE id='${shareId}'`
}

export function insidePath(root, candidate) {
  try { inside(root, candidate); return true } catch { return false }
}

// L13 (zero migration): the two schema markers a Wave 2 fixture may still carry and the
// single baseline a fresh data directory must be created at. These are pure contracts so
// `node --test` proves them without a Host.
export const L13_OLD_SCHEMAS = Object.freeze(['187', '188'])
export const L13_BASELINE = Object.freeze({ projectionSchema: '189', migration: '245' })

/** Pure fresh-baseline contract: 189, exactly one schema_migration receipt (245), share table. */
export function assertL13FreshBaseline(snapshot) {
  const marker = String(snapshot?.marker ?? '').trim()
  if (marker !== L13_BASELINE.projectionSchema) {
    throw Error(`a fresh data directory must initialize at projection schema ${L13_BASELINE.projectionSchema}, got ${marker || 'nothing'}`)
  }
  const receipts = (snapshot?.receipts ?? []).map(value => String(value).trim())
  if (receipts.length !== 1 || receipts[0] !== L13_BASELINE.migration) {
    throw Error(`a fresh data directory must record exactly one schema_migration receipt (${L13_BASELINE.migration}), got ${receipts.join(',') || 'none'}`)
  }
  if (String(snapshot?.shareTable ?? '') !== '1') throw Error('a fresh data directory must contain the share table')
  return snapshot
}

/** Pure refusal contract: the current Host refuses old data instead of upgrading it. */
export function assertL13OldDataRefused(snapshot) {
  if (snapshot?.ready === true) throw Error('the current Host must refuse old data instead of upgrading it')
  if (!Number.isInteger(snapshot?.exitCode) || snapshot.exitCode === 0) {
    throw Error('the current Host must exit non-zero when it refuses old data')
  }
  const before = String(snapshot?.markerBefore ?? '').trim(), after = String(snapshot?.markerAfter ?? '').trim()
  if (!L13_OLD_SCHEMAS.includes(after)) throw Error('the old fixture must stay at projection schema 187 or 188')
  if (before !== after) throw Error('the refused launch changed the old projection marker')
  const shareTable = String(snapshot?.shareTable ?? '').trim()
  const shareTableBefore = String(snapshot?.shareTableBefore ?? shareTable).trim()
  if (shareTable !== shareTableBefore) throw Error('the refused launch must not change the old share table')
  if (after === '187' && shareTable !== '0') throw Error('a 187 fixture must have no share table before or after the refusal')
  if (Number(snapshot?.backupDirectories ?? 0) !== 0) throw Error('the refused launch must not leave an automatic upgrade backup directory')
  if (!snapshot?.databaseHashBefore || snapshot.databaseHashBefore !== snapshot.databaseHashAfter) {
    throw Error('the refused launch must leave the old database bytes unchanged')
  }
  if (typeof snapshot?.refusal !== 'string' || snapshot.refusal.trim() === '') {
    throw Error('the refusal must be reported by the Host, not a silent stop')
  }
  // A missing library, bad arguments or a crash must not pass as a refusal: the
  // Host has to name the zero-migration machine code and the reinstall step.
  if (!/authority_legacy_upgrade_unsupported|authority_database_version_unsupported/.test(snapshot.refusal)) {
    throw Error('the refusal must carry the authority_legacy_upgrade_unsupported (or authority_database_version_unsupported) machine code')
  }
  if (!/reinstall into a new, empty directory|new data directory|\u5168\u65b0\u6570\u636e\u76ee\u5f55\u91cd\u88c5/i.test(snapshot.refusal)) {
    throw Error('the refusal must tell the owner to reinstall into a new data directory')
  }
  return snapshot
}

const guard = c => {
  if (!c || typeof c !== 'object' || typeof c.options !== 'object' || c.options === null || !Array.isArray(c.secrets)) {
    blocked('Evidence context with options and secrets[] is required')
  }
}
function requireValue(value, message) { if (!value) blocked(message); return value }
function requireW(c, ...keys) {
  if (!c.fixture) blocked('W-segment cloud fixture is required')
  for (const key of keys) if (!c[key]) blocked(`W prerequisite missing: ${key}`)
}
function loopback(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint) blocked('l.endpoint is required')
  let url
  try { url = new URL(endpoint) } catch { blocked('l.endpoint must be a URL') }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) blocked('l.endpoint must be loopback')
  if (url.protocol !== 'http:' && url.protocol !== 'https:') blocked('l.endpoint must be http(s)')
  return url.origin
}
function requireExternal(c, label) {
  const config = c.options?.l
  if (!config || typeof config !== 'object') blocked(`${label} requires options.l (external prepared Host)`)
  const endpoint = loopback(config.endpoint)
  return { config, endpoint }
}
function ownerSession(c, name = 'LOOM_ACCEPTANCE_OWNER_SESSION') {
  if (typeof c.sessionFromEnv !== 'function') blocked('Runner sessionFromEnv is unavailable; a real owner session is required')
  const raw = c.sessionFromEnv(name)
  let parsed
  try { parsed = JSON.parse(raw) } catch { blocked('owner session env must be JSON {token,ownerId}') }
  if (typeof parsed?.token !== 'string' || !parsed.token || typeof parsed?.ownerId !== 'string' || !parsed.ownerId) {
    blocked('owner session env must be JSON {token,ownerId}')
  }
  if (!c.secrets.includes(parsed.token)) c.secrets.push(parsed.token)
  return parsed
}

async function apiAt(endpoint, path, { method = 'GET', body, token } = {}) {
  const headers = { origin: endpoint }
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${endpoint}/api/v1/${path}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(60000), headers,
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  let json
  try { json = JSON.parse(bytes.toString('utf8')) } catch { json = undefined }
  return { status: response.status, json, bytes, text: bytes.toString('utf8'), headers: response.headers }
}
async function requestAt(endpoint, token, operation, params = {}) {
  const response = await fetch(`${endpoint}/api/v1/request`, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { origin: endpoint, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ operation, params })
  })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  if (!response.ok || json?.error) throw Error(`RPC ${operation} failed: ${json?.error?.code ?? response.status}`)
  return json?.result
}

async function navigateAt(c, origin, suffix = '') { await c.browser.navigate(`${origin}/${suffix}`) }
async function navigateW(c, suffix = '') { return navigateAt(c, c.fixture.origin, suffix) }
async function accountAt(c, origin) {
  await navigateAt(c, origin, '?section=account')
  await c.browser.wait('document.querySelector("#settings-auth-account")')
}
async function account(c) { return accountAt(c, c.fixture.origin) }
async function waitIdentityAt(c, origin, role) {
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  await accountAt(c, origin)
  await c.browser.wait(`(document.querySelector("#settings-auth-account")?.closest("section")?.innerText || '').includes(${quoted(role === 'owner' ? '管理员' : '成员')})`)
}
async function waitIdentity(c, role) { return waitIdentityAt(c, c.fixture.origin, role) }
async function logout(c) {
  await account(c)
  await click(c, '退出当前连接')
  await c.browser.wait('document.querySelector(".web-login")')
  c.identity = null
}
async function loginMember(c, accountName, password, tag) {
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === tag) return
  if (c.identity) await logout(c)
  await navigateW(c)
  await fill(c, '#web-login-account', accountName)
  await fill(c, '#web-login-password', password)
  await c.browser.click('document.querySelector(".web-login form button[type=submit]")')
  await waitIdentity(c, 'member')
  c.identity = tag
}
async function browserSession(browser) {
  return browser.evaluate(`new Promise((resolve,reject)=>{const r=indexedDB.open('loom-web-auth-v1',1);r.onerror=()=>reject(Error('Session storage unavailable'));r.onsuccess=()=>{const db=r.result;const q=db.transaction('sessions').objectStore('sessions').get(location.origin);q.onsuccess=()=>{db.close();resolve(q.result?.token ?? null)};q.onerror=()=>{db.close();reject(Error('Session read failed'))}}})`)
}
async function currentToken(c) {
  const token = await browserSession(c.browser)
  if (typeof token !== 'string' || !token) blocked('Actual authenticated browser session required')
  if (!c.secrets.includes(token)) c.secrets.push(token)
  return token
}
async function ensureA(c) {
  requireW(c, 'aRegistered', 'roomCreated', 'uploaded')
  if (!c.aAccount || !c.aPassword) blocked('W06 member A credentials are missing')
  // W18 ends on the owner page: this is an explicit, real re-login as A.
  await loginMember(c, c.aAccount, c.aPassword, 'a')
  await c.browser.send('Browser.grantPermissions', { origin: c.fixture.origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {})
  await c.browser.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
  let me = await api(c, 'auth/me')
  if (me.status !== 200) {
    // A stale in-memory identity is not trusted: perform the real password login again.
    c.identity = null
    await loginMember(c, c.aAccount, c.aPassword, 'a')
    me = await api(c, 'auth/me')
  }
  assert.equal(me.status, 200, 'member A session must be readable')
  const id = me.json?.user?.id ?? me.json?.user?.userId
  if (c.aUserId) assert.equal(id, c.aUserId, 'member A identity changed')
  assert.notEqual(me.json?.user?.role, 'owner', 'member A must not be the owner')
  return currentToken(c)
}
async function ensureB(c) {
  requireW(c, 'inviteB')
  if (!c.bPassword) blocked('W06/W11 member B password is missing')
  await loginMember(c, 'acceptance-b', c.bPassword, 'b')
  const me = await api(c, 'auth/me')
  assert.equal(me.status, 200)
  assert.notEqual(me.json?.user?.role, 'owner', 'member B must not be the owner')
  return currentToken(c)
}
/** Sidebar.tsx:105-110: the `.ln-conversation-row` DIV has NO click handler; only the nested
 * `button.ln-conversation-main` calls onSelect and carries aria-current="page". Exact title
 * first (the row title is the product's formatted title), substring only as the fallback. */
export const lRoomButton = title => `(() => { const want = ${quoted(title)}
  const buttons = [...document.querySelectorAll('button.ln-conversation-main')]
  return buttons.find(e => e.getAttribute('title') === want) ?? buttons.find(e => (e.getAttribute('title') ?? e.textContent ?? '').includes(want)) ?? null })()`
/** A stale composer belongs to the room that was already open, so selection is proven by
 * aria-current on the clicked row, the rendered room heading (ConversationView.tsx:409) and
 * the composer before anything is sent. */
export const lRoomSelected = title => `(() => { const want = ${quoted(title)}
  const current = [...document.querySelectorAll('button.ln-conversation-main[aria-current="page"]')]
    .find(e => (e.getAttribute('title') ?? e.textContent ?? '').includes(want))
  const heading = (document.querySelector('.ln-identity-pill strong')?.textContent ?? '').includes(want)
  return Boolean(current) && heading && Boolean(document.querySelector('.ln-composer textarea')) })()`
export async function openRoom(c, title, origin = c.fixture.origin) {
  await navigateAt(c, origin)
  // The row only exists after the conversation list has loaded; clicking before that races the render.
  const button = lRoomButton(title)
  await c.browser.wait(button, 20000)
  await c.browser.click(button)
  await c.browser.wait(lRoomSelected(title), 20000)
}
async function openAttachmentShare(c) {
  const name = basename(requireValue(c.options.pdf, 'Supply --pdf (W08 attachment) for the L segment'))
  await openRoom(c, c.roomTitle ?? '验收房间 A')
  await c.browser.wait(`[...document.querySelectorAll('.ln-message-file')].some(e => e.textContent.includes(${quoted(name)}))`, 20000)
  await c.browser.click(`(() => { const card = [...document.querySelectorAll('.ln-message-file')].find(e => e.textContent.includes(${quoted(name)})); return card?.querySelector('[data-testid=message-attachment-share]') ?? null })()`)
  await c.browser.wait('document.querySelector(".ln-share-dialog")', 15000)
  return name
}
async function shareDialogState(c) {
  return c.browser.evaluate(`(() => { const dialog = document.querySelector('.ln-share-dialog'); return dialog ? {
    text: dialog.innerText || '',
    link: dialog.querySelector('input[data-testid=share-link]')?.value ?? null,
    stop: !!dialog.querySelector('[data-testid=share-stop]'),
    create: !!dialog.querySelector('[data-testid=share-create]'),
    stopped: !!dialog.querySelector('[data-testid=share-stopped]')
  } : null })()`)
}
async function chooseExpiry(c, label) {
  await c.browser.click('document.querySelector("[data-testid=share-expiry]")')
  await c.browser.wait(`[...document.querySelectorAll('.ln-choice-item')].some(e => e.textContent.includes(${quoted(label)}))`, 10000)
  await c.browser.click(`[...document.querySelectorAll('.ln-choice-item')].find(e => e.textContent.includes(${quoted(label)}))`)
  await c.browser.wait(`(document.querySelector('[data-testid=share-expiry]')?.textContent || '').includes(${quoted(label)})`, 10000)
}
async function createShareViaDialog(c, expiryLabel) {
  await maskShareLinks(c.browser)
  // A remembered link is first re-checked against the owner list; wait for the
  // settled state (stop control or create control) instead of racing that check.
  await c.browser.wait(`document.querySelector('[data-testid=share-stop]') || document.querySelector('[data-testid=share-create]') || document.querySelector('[data-testid=share-stopped]') || document.querySelector('.ln-share-error')`, 15000)
  const before = await shareDialogState(c)
  if (before?.link) {
    if (!before.stop) throw Error('A remembered share is in an unconfirmed state; refuse to create')
    await c.browser.click('document.querySelector("[data-testid=share-stop]")')
    await c.browser.wait('document.querySelector("[data-testid=share-stopped]")', 15000)
  }
  if (expiryLabel) await chooseExpiry(c, expiryLabel)
  await c.browser.click('document.querySelector("[data-testid=share-create]")')
  await c.browser.wait(`document.querySelector('input[data-testid=share-link]')?.value || document.querySelector('.ln-share-error')`, 30000)
  const state = await shareDialogState(c)
  if (!state?.link) throw Error('Share creation failed (product error text suppressed)')
  const parsed = parseShareUrl(state.link)
  if (!c.secrets.includes(parsed.token)) c.secrets.push(parsed.token)
  return parsed
}
async function listShares(c) {
  const token = await currentToken(c)
  const reply = await api(c, 'shares', { token })
  assert.equal(reply.status, 200, 'GET /api/v1/shares must answer 200')
  assert.ok(Array.isArray(reply.json?.shares), 'GET /api/v1/shares must return shares[]')
  return reply.json.shares
}
function newestRow(rows, title, kind) {
  return rows.filter(row => (!title || row.title === title) && (!kind || row.kind === kind))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null
}
async function attachShare(c, expiryLabel) {
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, expiryLabel)
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  if (!row) throw Error('The newly created share is absent from the owner list')
  const share = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  c.lShare = share
  return share
}
async function closeDialog(c) {
  if (await c.browser.evaluate('!!document.querySelector(".ln-share-dialog")')) {
    await c.browser.click('document.querySelector("[data-testid=surface-dialog-close]")')
    await c.browser.wait('!document.querySelector(".ln-share-dialog")', 10000)
  }
}
async function maskShareLinks(browser) {
  const source = `(() => {
    if (window.__loomShareMask) return
    const mark = () => {
      for (const element of document.querySelectorAll('input[data-testid=share-link], input[aria-label="分享链接"], a[href*="/s/"], [data-share-url]')) {
        if (!element.hasAttribute('data-share-url')) element.setAttribute('data-share-url', '')
      }
      const wrap = root => {
        for (const node of root.querySelectorAll('p, span, code, pre, li, td, div, small, strong')) {
          for (const child of [...node.childNodes]) {
            if (child.nodeType !== Node.TEXT_NODE || !/\\/s\\/lo_[0-9a-f]{32}/.test(child.textContent || '')) continue
            if (child.parentElement?.closest('[data-share-url]')) continue
            const fragment = document.createDocumentFragment()
            for (const part of child.textContent.split(/(\\/s\\/lo_[0-9a-f]{32})/)) {
              if (/^\\/s\\/lo_[0-9a-f]{32}$/.test(part)) {
                const span = document.createElement('span')
                span.setAttribute('data-share-url', '')
                span.textContent = part
                fragment.append(span)
              } else if (part) fragment.append(part)
            }
            child.replaceWith(fragment)
          }
        }
      }
      if (document.documentElement) wrap(document)
    }
    mark()
    new MutationObserver(mark).observe(document, { childList: true, subtree: true, attributes: true })
    window.__loomShareMask = true
  })()`
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => {})
  await browser.evaluate(source).catch(() => {})
}
async function withGuest(c, name, fn) {
  const browser = await c.newBrowser(name, { maskSelectors: [...L_MASK_SELECTORS] })
  await maskShareLinks(browser)
  const savedBrowser = c.browser, savedIdentity = c.identity
  c.browser = browser
  c.identity = null
  try { return await fn(browser) } finally {
    c.browser = savedBrowser
    c.identity = savedIdentity
    await browser.close().catch(() => {})
  }
}
async function guestIsolation(c, guest, { origin, path, title, forbidden = [] }) {
  const host = new URL(origin).hostname
  const cookiesBefore = await guest.send('Network.getAllCookies')
    .then(reply => (reply.cookies ?? []).filter(cookie => cookie.domain.includes(host)))
    .catch(() => null)
  const publicRequests = []
  const off = guest.on('Network.requestWillBeSent', ({ requestId, request }) => {
    try {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/v1/shares/public/')) {
        publicRequests.push({ requestId, path: url.pathname, headers: request.headers ?? {}, associatedCookies: 0 })
      }
    } catch { /* ignore unparseable URLs */ }
  })
  const offExtra = guest.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers, associatedCookies }) => {
    const entry = publicRequests.find(item => item.requestId === requestId)
    if (!entry) return
    entry.headers = { ...entry.headers, ...(headers ?? {}) }
    entry.associatedCookies = Array.isArray(associatedCookies) ? associatedCookies.length : 0
  })
  try {
    await guest.navigate(origin + path)
    await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
    await guest.wait('(document.querySelector("[data-testid=public-share]")?.innerText || "").includes("只读页面") || !!document.querySelector("[data-testid=public-share-unavailable]")', 25000)
    const snapshot = await guest.evaluate(`(async () => {
      const databases = (await indexedDB.databases()).map(database => database.name)
      const sessionRecord = databases.includes('loom-web-auth-v1') ? await new Promise((resolve, reject) => {
        const open = indexedDB.open('loom-web-auth-v1', 1)
        open.onerror = () => reject(Error('session read failed'))
        open.onsuccess = () => { const db = open.result; const request = db.transaction('sessions').objectStore('sessions').get(location.origin); request.onsuccess = () => { db.close(); resolve(request.result?.token ?? null) }; request.onerror = () => { db.close(); reject(Error('session read failed')) } }
      }) : null
      return {
        cookie: document.cookie,
        localStorageKeys: Object.keys(localStorage),
        sessionStorageKeys: Object.keys(sessionStorage),
        databases, sessionRecord,
        authShell: !!document.querySelector('.web-authenticated-shell:not([hidden])'),
        loginPage: !!document.querySelector('.web-login'),
        text: document.querySelector('[data-testid=public-share]')?.innerText ?? document.body.innerText
      }
    })()`)
    const report = {
      cookies: cookiesBefore ?? [], cookie: snapshot.cookie, databases: snapshot.databases,
      sessionRecord: snapshot.sessionRecord, authShell: snapshot.authShell, loginPage: snapshot.loginPage,
      localStorageKeys: snapshot.localStorageKeys, sessionStorageKeys: snapshot.sessionStorageKeys,
      publicRequests, text: snapshot.text
    }
    assertGuestIsolation(report)
    assert.ok(!report.text.includes('这个链接已经失效'), 'the share must be live')
    if (title) assert.ok(report.text.includes(title), 'the public page must show the shared title')
    for (const value of forbidden) assert.ok(!report.text.includes(value), `public page leaks the sharer's other content: ${value}`)
    for (const selector of ['.ln-conversation-row', '[data-testid=my-shares]', '[data-testid=message-attachment-share]', '#settings-auth-account']) {
      assert.equal(await guest.evaluate(`!!document.querySelector(${quoted(selector)})`), false, `public page must not render ${selector}`)
    }
    return report
  } finally { off(); offExtra() }
}
async function expectUnavailable(guest, origin, path) {
  await guest.navigate(origin + path)
  await guest.wait('document.querySelector("[data-testid=public-share-unavailable]")', 25000)
  const text = await guest.evaluate('document.querySelector("[data-testid=public-share-unavailable]")?.innerText ?? ""')
  assert.ok(/失效|过期|停止/.test(text), 'the unavailable page must say the link is no longer available')
  return text
}
async function publicMetadata(guest, origin, token) {
  return guest.evaluate(`fetch('/api/v1/shares/public/${token}', { cache: 'no-store', credentials: 'omit' }).then(async response => ({ status: response.status, body: await response.json().catch(() => null) }))`)
}
async function statusEvidence(c, name, status, wanted) {
  await c.receipt(name, { status, expectedStatus: wanted })
  await c.terminalStatus(name, status, wanted)
}
async function hashOf(c, path, suffix) {
  const result = await c.terminalCommand('sha256sum', [path], suffix)
  const text = await readFile(result.logPath, 'utf8')
  const hash = text.trim().split(/\s/)[0]
  assert.match(hash, /^[a-f0-9]{64}$/, 'sha256sum must produce a digest')
  return hash
}

async function assertCleanTree(root) {
  const info = await lstat(root).catch(() => null)
  if (!info) blocked(`Fixture data path is unavailable: ${basename(root)}`)
  if (info.isSymbolicLink() || !info.isDirectory()) blocked('Fixture data roots must be plain directories (no symlinks)')
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) blocked('Fixture data tree contains a symlink')
    if (entry.isDirectory()) await assertCleanTree(path)
    else if (entry.isFile() && /-(wal|shm)$/.test(entry.name)) blocked('Fixture databases must be cleanly closed (no -wal/-shm files)')
  }
}

async function copyTree(source, target) {
  const info = await lstat(source).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) blocked('Fixture data root must be a plain directory')
  await mkdir(target, { recursive: true, mode: 0o700 })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(target, entry.name)
    if (entry.isSymbolicLink()) blocked('Fixture data tree contains a symlink')
    if (entry.isDirectory()) await copyTree(from, to)
    else if (entry.isFile()) await copyFile(from, to)
  }
}

/** One read-only SQLite scalar from a disposable fixture database (sqlite3 CLI). */
async function sqliteValue(c, database, sql) {
  const reply = await c.exec('sqlite3', ['-readonly', database, sql])
  assert.equal(reply.code, 0, 'the read-only fixture query must succeed')
  return reply.stdout.trim()
}

/** One read-only SQLite column as trimmed strings (empty result -> []). */
async function sqliteColumn(c, database, sql) {
  const value = await sqliteValue(c, database, sql)
  return value === '' ? [] : value.split('\n').map(line => line.trim()).filter(Boolean)
}

/** Launch the current Host once against old data and capture how it refuses to open it. */
async function refuseHost(binary, args, options) {
  const child = launchHost(binary, args, options)
  let becameReady = false
  let readyError = null
  child.ready.then(() => { becameReady = true }, error => { readyError = error?.message ?? String(error) })
  try {
    const closed = await within(child.closed, 120000, 'L13 current Host refusal')
    return { becameReady, exitCode: closed.code, readyError, stderr: child.stderr() }
  } finally {
    await child.close().catch(() => {})
  }
}

async function l13ClaimCode(host) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const match = /one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(host.stderr())
    if (match) return match[1]
    await sleep(100)
  }
  throw Error('L13 Host did not print the one-time Owner claim code')
}

/** Real session in the NEW Host: claim the owner or log in through the loopback provider. */
async function l13OwnerLogin(c, { browser, origin, host, provider }) {
  await browser.navigate(origin + '/')
  const hasClaim = await browser.evaluate(`[...document.querySelectorAll('button')].some(e => (e.textContent || '').includes('使用 GitHub 认领并绑定管理员'))`)
  provider.select('owner')
  if (hasClaim) {
    const code = await l13ClaimCode(host)
    if (!c.secrets.includes(code)) c.secrets.push(code)
    await fill(c, '.web-login input[type=password]', code)
    await click(c, '使用 GitHub 认领并绑定管理员')
  } else {
    await click(c, '使用 GitHub 登录')
  }
  await waitIdentityAt(c, origin, 'owner')
  const token = await browserSession(browser)
  if (typeof token !== 'string' || !token) blocked('L13 real owner session was not stored after claim/login')
  if (!c.secrets.includes(token)) c.secrets.push(token)
  return token
}

// L01: dialog has 1/7/30/never, then copy + stop; desktop and mobile screenshots.
export async function L01(c) {
  guard(c)
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const state = await shareDialogState(c)
  assert.ok(state?.text.includes('分享文件'), 'the copy share dialog must be present')
  assert.ok(state.text.includes('有效期'), 'the dialog must show an expiry control')
  await c.browser.click('document.querySelector("[data-testid=share-expiry]")')
  await c.browser.wait('[...document.querySelectorAll(".ln-choice-item")].length >= 4', 10000)
  const labels = await c.browser.evaluate('[...document.querySelectorAll(".ln-choice-item")].map(e => e.textContent.trim())')
  for (const label of ['1 天后失效', '7 天后失效', '30 天后失效', '永不过期']) {
    assert.ok(labels.some(value => value.includes(label)), `expiry option missing: ${label}`)
  }
  await c.browser.click(`[...document.querySelectorAll('.ln-choice-item')].find(e => e.textContent.includes('30 天后失效'))`)
  await c.browser.wait('(document.querySelector("[data-testid=share-expiry]")?.textContent || "").includes("30 天后失效")', 10000)
  const created = await createShareViaDialog(c, null)
  const after = await shareDialogState(c)
  assert.ok(after.text.includes('已复制'), 'creating must present the real copied notice')
  assert.ok(after.stop, 'the stop control must be present after creation')
  assert.ok(after.text.includes('复制链接'), 'the copy control must be present after creation')
  assert.match(created.url, /^https?:\/\/[^/]+\/s\/lo_[0-9a-f]{32}$/)
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row, 'the share row must exist in the owner list')
  assert.ok(row.expiresAt && Date.parse(row.expiresAt) - Date.parse(row.createdAt) > 29 * 86400000, '30-day expiry must be stored')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  await c.receipt('dialog-labels', { expiryLabels: labels, copyNotice: '已复制', hasCopy: true, hasStop: true })
  await c.shots('share-dialog', true)
}

// L02: choose 7 days, create, copied notice, My Shares row with expiry.
export async function L02(c) {
  guard(c)
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, '7 天后失效')
  const state = await shareDialogState(c)
  assert.ok(state.text.includes('已复制'), '7-day creation must present 已复制')
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row, 'the share row must exist in the owner list')
  assert.ok(row.expiresAt, '7-day share must have an expiry time')
  const span = Date.parse(row.expiresAt) - Date.parse(row.createdAt)
  assert.ok(span > 6.9 * 86400000 && span < 7.1 * 86400000, '7-day expiry must be computed by the server')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  await closeDialog(c)
  await account(c)
  await c.browser.wait('document.querySelector("[data-testid=my-shares]")', 15000)
  const uiRows = await c.browser.evaluate('[...document.querySelectorAll("[data-testid=my-share-row]")].map(row => ({ text: row.innerText, state: row.getAttribute("data-state") }))')
  const uiRow = uiRows.find(item => item.text.includes(title))
  assert.ok(uiRow, 'My Shares must list the new share')
  assert.ok(uiRow.text.includes('到期时间'), 'My Shares must show the expiry time')
  assert.ok(uiRow.text.includes('副本分享'), 'My Shares must name the copy kind')
  assert.equal(uiRow.state, 'active')
  await c.receipt('my-shares', { title, expiresAt: row.expiresAt, state: uiRow.state, expiryVisible: true })
  await c.shots('my-shares-7d')
}

// L03: fresh guest, no session/cookie/IndexedDB, read-only public page.
export async function L03(c) {
  guard(c)
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, '7 天后失效')
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row, 'the share row must exist')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  await closeDialog(c)
  const report = await withGuest(c, 'l03-guest', async guest => {
    const isolation = await guestIsolation(c, guest, {
      origin: c.fixture.origin, path: created.path, title,
      forbidden: [c.roomTitle ?? '验收房间 A', basename(c.options.image ?? ''), c.aAccount, '验收消息 A'].filter(Boolean)
    })
    await c.shots('guest-readonly', true)
    return isolation
  })
  await c.receipt('guest-isolation', { title, path: '/s/lo_[redacted]', cookies: 0, databases: 0, sessionRecord: false, publicRequests: report.publicRequests.length })
}

// L04: real curl headers + sandbox/CSP + real console/network block probe.
// The single-file HTML fixture is supplied by the PRODUCT, never by a runner-owned HTTP
// server: it is written into a real Mission workspace, registered through
// loom.artifact.register (or a supplied register command) and shared through
// POST /api/v1/shares. The Host answers the CSP/headers that curl and the guest probe read.
// A pre-existing options.l.pageShare stays supported; L10 is never required.
export const L04_FIXTURE_HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>LOOM L04 CSP fixture</title><style>body{font:16px system-ui;margin:2rem}</style><h1>LOOM L04 CSP fixture</h1><p>Independent single-file page registered through the real Host artifact/share path.</p><script>document.documentElement.dataset.fixtureScript='ran'</script></html>`
/** Resolve and contain the fixture target inside the authorized disposable workspace. */
export function l04FixtureTarget(workspaceRoot, relativePath = 'l04-csp-fixture.html') {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot) throw Error('l04Fixture.workspaceRoot is required')
  if (typeof relativePath !== 'string' || !relativePath || isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes('..')) {
    throw Error('l04Fixture.relativePath must stay inside the workspace')
  }
  const root = resolve(workspaceRoot), target = resolve(root, relativePath)
  if (!insidePath(root, target)) throw Error('l04Fixture target escapes the workspace')
  return { workspaceRoot: root, relativePath, target }
}
/** Write + register + share the independent HTML fixture through the real Host. */
async function l04FixtureShare(c, config, endpoint) {
  const fixture = requireValue(config.l04Fixture, 'L04 requires options.l.l04Fixture {workspaceRoot, missionId, relativePath?}')
  requireValue(fixture.missionId, 'L04 l04Fixture.missionId is required (a real Mission workspace)')
  const plan = l04FixtureTarget(fixture.workspaceRoot, fixture.relativePath)
  if (!(await stat(plan.workspaceRoot).catch(() => null))?.isDirectory()) blocked('L04 l04Fixture.workspaceRoot is unavailable; supply a disposable real Mission workspace root')
  const bytes = Buffer.from(L04_FIXTURE_HTML, 'utf8'), digest = sha256(bytes)
  await writeFile(plan.target, bytes, { flag: 'w' })
  const session = ownerSession(c, config.ownerSessionEnv ?? 'LOOM_ACCEPTANCE_OWNER_SESSION')
  let registered
  if (fixture.registerCommand) {
    const cmd = fixture.registerCommand
    if (typeof cmd.command !== 'string' || !Array.isArray(cmd.args)) blocked('L04 l04Fixture.registerCommand requires {command, args}')
    const args = cmd.args.map(arg => String(arg).replaceAll('{missionId}', fixture.missionId)
      .replaceAll('{relativePath}', plan.relativePath).replaceAll('{contentType}', 'text/html'))
    const reply = await c.exec(cmd.command, args)
    assert.equal(reply.code, 0, 'L04 host artifact register command must succeed')
    registered = JSON.parse(String(reply.stdout ?? '').trim())
  } else {
    registered = await requestAt(endpoint, session.token, 'loom.artifact.register', {
      missionId: fixture.missionId, relativePath: plan.relativePath, contentType: 'text/html' })
  }
  const artifact = registered?.artifact ?? {}
  assert.ok(typeof artifact.artifactId === 'string' && artifact.artifactId, 'artifact registration must return a real artifactId')
  assert.equal(artifact.sha256, digest, 'the Host must hash the fixture bytes on disk (never a client digest)')
  const creation = await apiAt(endpoint, 'shares', { method: 'POST', token: session.token,
    body: { source: { kind: 'artifact', missionId: fixture.missionId, artifactId: artifact.artifactId }, expiresInDays: null } })
  assert.equal(creation.status, 200, 'artifact share creation must succeed')
  const share = readCreationShare(creation.json, endpoint)
  if (!c.secrets.includes(share.token)) c.secrets.push(share.token)
  return { fixture: 'artifact-registration', token: share.token, path: share.path, expectedKind: 'artifact',
    artifactId: artifact.artifactId, sha256: artifact.sha256, workspaceFile: plan.target, shareId: creation.json?.share?.id ?? null }
}
export async function L04(c) {
  guard(c)
  const { config, endpoint } = requireExternal(c, 'L04')
  let provenance
  if (config.pageShare !== undefined) {
    const configured = requireValue(config.pageShare, 'L04 requires options.l.pageShare (an existing kind=page share)')
    const parsed = typeof configured === 'string' && configured.startsWith('http')
      ? (() => { const url = new URL(configured); assert.equal(url.origin, endpoint, 'pageShare must belong to l.endpoint'); return parseSharePath(url.pathname) })()
      : parseSharePath(configured)
    if (!c.secrets.includes(parsed.token)) c.secrets.push(parsed.token)
    provenance = { fixture: 'pageShare', token: parsed.token, path: parsed.path, expectedKind: 'page', shareId: null }
  } else if (config.l04Fixture !== undefined) {
    provenance = await l04FixtureShare(c, config, endpoint)
  } else {
    blocked('L04 requires options.l.pageShare (existing page share) or options.l.l04Fixture {workspaceRoot,missionId,relativePath?}: an independent HTML fixture must be registered and shared by the real Host')
  }
  const token = provenance.token, pagePath = provenance.path
  const metadata = await apiAt(endpoint, `shares/public/${token}`, { token: '' })
  if (metadata.status !== 200) blocked('L04 configured share is not live on l.endpoint; L04 stays unrun')
  assert.equal(metadata.json?.kind, provenance.expectedKind, `L04 needs a ${provenance.expectedKind} share`)
  const framePath = requireValue(metadata.json?.framePath, 'Configured share must expose framePath (text/html object)')
  const frameUrl = endpoint + framePath
  const metadataCurl = await c.terminalCommand('curl', ['-sS', '--max-time', '20', '-D', '-', '-o', '/dev/null', endpoint + `/api/v1/shares/public/${token}`], 'L04-CURL-METADATA')
  const frameCurl = await c.terminalCommand('curl', ['-sS', '--max-time', '20', '-D', '-', '-o', '/dev/null', frameUrl], 'L04-CURL-FRAME')
  const metadataHeaders = parseResponseHeaders(await readFile(metadataCurl.logPath, 'utf8'))
  const frameHeaders = parseResponseHeaders(await readFile(frameCurl.logPath, 'utf8'))
  assert.equal(metadataHeaders.status, 200)
  assert.equal(frameHeaders.status, 200)
  // The frame body must be the registered fixture, served by the product itself.
  const frameBody = await fetch(frameUrl, { signal: AbortSignal.timeout(30000) })
  assert.equal(frameBody.status, 200, 'the product must serve the fixture frame')
  assert.ok(Buffer.from(await frameBody.arrayBuffer()).toString('utf8').includes('LOOM L04 CSP fixture'),
    'the frame must be the registered fixture bytes')
  assert.ok(String(metadataHeaders.headers['cache-control'] ?? '').includes('no-store'), 'public metadata must be no-store')
  const policy = assertFrameHeaders(frameHeaders.headers)
  const report = await withGuest(c, 'l04-guest', async guest => {
    await guest.send('Log.enable').catch(() => {})
    await guest.send('Runtime.enable').catch(() => {})
    const consoleEntries = []
    const probeRequests = new Map()
    const cspBlocked = new Set(), completed = new Set(), blockedReasons = []
    const isProbe = value => {
      try { const url = new URL(value); return url.hostname === '127.0.0.1' && url.port === String(L04_PROBE_PORT) && url.pathname === '/loom-l04-probe' } catch { return false }
    }
    const offLog = guest.on('Log.entryAdded', ({ entry }) => {
      if (entry?.text) consoleEntries.push({ source: entry.source, level: entry.level, text: entry.text })
    })
    const offConsole = guest.on('Runtime.consoleAPICalled', event => {
      const text = (event.args ?? []).map(arg => arg.value ?? arg.description ?? '').join(' ')
      if (text) consoleEntries.push({ source: 'console', level: event.type, text })
    })
    // requestWillBeSent can also fire for a CSP-blocked attempt; correlate by
    // requestId with loadingFailed(blockedReason=csp) and response/loadingFinished.
    const offNetwork = guest.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (isProbe(request.url)) probeRequests.set(requestId, request.url)
    })
    const offFailed = guest.on('Network.loadingFailed', ({ requestId, blockedReason, errorText }) => {
      if (!probeRequests.has(requestId)) return
      blockedReasons.push({ blockedReason: blockedReason ?? null, errorText: errorText ?? null })
      if (blockedReason === 'csp') cspBlocked.add(requestId)
    })
    const offResponse = guest.on('Network.responseReceived', ({ requestId }) => {
      if (probeRequests.has(requestId)) completed.add(requestId)
    })
    const offFinished = guest.on('Network.loadingFinished', ({ requestId }) => {
      if (probeRequests.has(requestId)) completed.add(requestId)
    })
    const probeBase = `http://127.0.0.1:${L04_PROBE_PORT}`
    try {
      await guest.navigate(endpoint + pagePath)
      await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
      assert.equal(await guest.evaluate('document.querySelector(".public-share-frame")?.getAttribute("sandbox")'), 'allow-scripts', 'the public page must embed the frame with sandbox=allow-scripts')
      await c.shots('public-page', true)
      await guest.navigate(frameUrl)
      const fetchOutcome = await guest.evaluate(`fetch('${probeBase}/loom-l04-probe', { mode: 'no-cors' }).then(() => 'allowed', error => 'blocked:' + error.name)`)
      const socketOutcome = await guest.evaluate(`(() => { try { const socket = new WebSocket('ws://127.0.0.1:${L04_PROBE_PORT}/'); socket.close(); return 'constructed' } catch (error) { return 'blocked:' + error.name } })()`)
      const beforeForm = await guest.evaluate('location.href')
      await guest.evaluate(`(() => { const form = document.createElement('form'); form.method = 'POST'; form.action = '${probeBase}/loom-l04-form'; document.body.append(form); form.submit(); return true })()`)
      await sleep(1500)
      const afterForm = await guest.evaluate('location.href')
      assert.equal(fetchOutcome, 'blocked:TypeError', 'connect-src none must reject fetch')
      assert.equal(beforeForm, afterForm, 'form-action none must block navigation')
      const scriptRan = await guest.evaluate("document.documentElement.dataset.fixtureScript === 'ran'")
      assert.equal(scriptRan, true, 'sandbox allow-scripts must really run the fixture inline script')
      const consoleText = redactShareToken(consoleEntries.map(entry => entry.text).join('\n'), token)
      assert.ok(/Content Security Policy|CSP/i.test(consoleText), 'the browser console must record a real CSP violation')
      assert.ok(/connect-src|form-action|sandbox/i.test(consoleText), 'the recorded violation must name the blocking directive')
      // Only claim the network was not sent when a probe request was observable AND
      // the same requestId was failed with blockedReason=csp; otherwise report honestly.
      const correlated = probeRequests.size > 0
      if (correlated) {
        assert.ok(cspBlocked.size >= 1, 'the observable probe request must fail with blockedReason=csp')
        assert.equal(completed.size, 0, 'a CSP-blocked probe must not receive a response/finish')
      }
      await maskShareLinks(guest)
      return { fetchOutcome, socketOutcome, formBlocked: beforeForm === afterForm, consoleEntries: consoleEntries.length, consoleText,
        probeRequests: probeRequests.size, cspBlocked: cspBlocked.size, completed: completed.size, blockedReasons, correlated, policy }
    } finally { offLog(); offConsole(); offNetwork(); offFailed(); offResponse(); offFinished() }
  })
  const logPath = join(c.out, 'terminal', 'L04-csp-console.log')
  await writeEvidenceFile(logPath, `${report.consoleText}\n`, true)
  c.addFile?.(logPath)
  await c.terminalScreenshot([logPath], 'csp-console-transcript')
  await c.receipt('csp-frame', {
    fixture: provenance.fixture, productServedFrame: true, artifactId: provenance.artifactId ?? null,
    artifactSha256: provenance.sha256 ?? null, shareId: provenance.shareId ?? null,
    status: frameHeaders.status, csp: policy.csp, cacheControl: frameHeaders.headers['cache-control'],
    fetchOutcome: report.fetchOutcome, socketOutcome: report.socketOutcome,
    formBlocked: report.formBlocked, probePort: L04_PROBE_PORT, probeRequests: report.probeRequests,
    cspBlocked: report.cspBlocked, completedProbeResponses: report.completed,
    correlated: report.correlated, blockedReasons: report.blockedReasons, consoleEntries: report.consoleEntries
  })
  await c.terminalScreenshot([metadataCurl.logPath, frameCurl.logPath], 'curl-headers')
}

// L05: artifact share shows the latest version after the artifact is re-registered.
// Requires options.l {endpoint, artifact:{missionId,artifactId,relativePath,workspaceRoot,contentType?}}
export async function L05(c) {
  guard(c)
  const { config, endpoint } = requireExternal(c, 'L05')
  const artifact = requireValue(config.artifact, 'L05 requires options.l.artifact')
  for (const key of ['missionId', 'artifactId', 'relativePath', 'workspaceRoot']) requireValue(artifact[key], `L05 artifact.${key} required`)
  if (isAbsolute(artifact.relativePath) || artifact.relativePath.split(/[\\/]/).includes('..')) blocked('L05 artifact.relativePath must stay inside the workspace')
  const workspaceRoot = resolve(artifact.workspaceRoot)
  const target = resolve(workspaceRoot, artifact.relativePath)
  if (!insidePath(workspaceRoot, target)) blocked('L05 artifact target escapes the workspace')
  if (!(await stat(workspaceRoot).catch(() => null))?.isDirectory()) blocked('L05 artifact.workspaceRoot is unavailable')
  const contentType = artifact.contentType ?? 'text/markdown'
  const session = ownerSession(c, config.ownerSessionEnv ?? 'LOOM_ACCEPTANCE_OWNER_SESSION')
  const creation = await apiAt(endpoint, 'shares', {
    method: 'POST', token: session.token,
    body: { source: { kind: 'artifact', missionId: artifact.missionId, artifactId: artifact.artifactId }, expiresInDays: null }
  })
  assert.equal(creation.status, 200, 'artifact share creation must succeed')
  const share = readCreationShare(creation.json, endpoint)
  if (!c.secrets.includes(share.token)) c.secrets.push(share.token)
  const marker = `LOOM-L05-${randomUUID()}`
  const result = await withGuest(c, 'l05-guest', async guest => {
    await guest.navigate(endpoint + share.path)
    await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
    const before = await publicMetadata(guest, endpoint, share.token)
    assert.equal(before.status, 200)
    assert.ok(typeof before.body?.markdown === 'string', 'L05 needs a text artifact whose latest body is inline')
    assert.ok(!before.body.markdown.includes(marker), 'the pre-update artifact must not contain the new marker')
    await writeFile(target, `${marker}\n\n# L05 updated artifact\n`, 'utf8')
    let registered
    if (artifact.registerCommand) {
      const cmd = artifact.registerCommand
      if (typeof cmd.command !== 'string' || !Array.isArray(cmd.args)) blocked('L05 artifact.registerCommand requires {command, args}')
      const args = cmd.args.map(arg => String(arg)
        .replaceAll('{missionId}', artifact.missionId)
        .replaceAll('{relativePath}', artifact.relativePath)
        .replaceAll('{contentType}', contentType))
      const reply = await c.exec(cmd.command, args)
      assert.equal(reply.code, 0, 'L05 host artifact register command must succeed')
      registered = JSON.parse(reply.stdout.trim())
    } else {
      registered = await requestAt(endpoint, session.token, 'loom.artifact.register', {
        missionId: artifact.missionId, relativePath: artifact.relativePath, contentType
      })
    }
    const digest = registered?.artifact?.sha256
    assert.match(String(digest ?? ''), /^[a-f0-9]{64}$/, 'artifact register must return a real digest')
    await guest.navigate(endpoint + share.path)
    await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
    const after = await publicMetadata(guest, endpoint, share.token)
    assert.equal(after.status, 200, 'share must stay live after the artifact update')
    assert.ok(after.body?.markdown?.includes(marker), 'guest refresh must show the latest artifact version')
    await c.shots('latest-version')
    return { before: before.body.markdown, after: after.body.markdown, digest }
  })
  const rows = await apiAt(endpoint, 'shares', { token: session.token })
  const row = (rows.json?.shares ?? []).find(item => item.id === creation.json?.share?.id)
  assert.ok(row && row.revokedAt === null, 'artifact share must remain active')
  await c.receipt('latest-version', { shareId: row.id, artifactDigest: result.digest, updated: true })
}

// L06: frozen directory copy; mutate the original and prove the copy/hash is unchanged.
// Requires options.l.copy {threadId,rawReference,workspaceRoot,originalFile[,frozenFile]}
export async function L06(c) {
  guard(c)
  const { config, endpoint } = requireExternal(c, 'L06')
  const copy = requireValue(config.copy, 'L06 requires options.l.copy')
  for (const key of ['threadId', 'rawReference', 'workspaceRoot', 'originalFile']) requireValue(copy[key], `L06 copy.${key} required`)
  if (!String(copy.rawReference).endsWith('/')) blocked('L06 copy.rawReference must name a directory (trailing /)')
  const workspaceRoot = resolve(copy.workspaceRoot)
  const original = resolve(workspaceRoot, copy.originalFile)
  if (!insidePath(workspaceRoot, original)) blocked('L06 original file escapes the workspace')
  if (!(await stat(original).catch(() => null))?.isFile()) blocked('L06 original file is unavailable')
  const session = ownerSession(c, config.ownerSessionEnv ?? 'LOOM_ACCEPTANCE_OWNER_SESSION')
  const beforeOriginal = await hashOf(c, original, 'L06-ORIGINAL-BEFORE')
  const creation = await apiAt(endpoint, 'shares/copy', {
    method: 'POST', token: session.token,
    body: { source: { kind: 'camp_workspace', threadId: copy.threadId, rawReference: copy.rawReference }, expiresInDays: 7 }
  })
  assert.equal(creation.status, 200, 'copy share creation must succeed')
  const share = readCreationShare(creation.json, endpoint)
  if (!c.secrets.includes(share.token)) c.secrets.push(share.token)
  const row = creation.json?.share
  assert.equal(row?.kind, 'copy')
  assert.match(String(row?.snapshotDigest ?? ''), /^[a-f0-9]{64}$/, 'copy share must expose the frozen manifest digest')
  assert.ok(Number(row?.fileCount ?? 0) >= 1, 'copy share must freeze at least one file')
  const frozen = await withGuest(c, 'l06-guest', async guest => {
    await guest.navigate(endpoint + share.path)
    await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
    const metadata = await publicMetadata(guest, endpoint, share.token)
    assert.equal(metadata.status, 200)
    const entries = metadata.body?.entries ?? []
    assert.ok(entries.length > 0, 'copy share must list frozen entries')
    const entry = entries.find(item => item.name === copy.frozenFile) ?? entries.find(item => !item.directory)
    assert.ok(entry?.href, 'copy share must expose a frozen file href')
    const response = await fetch(endpoint + entry.href, { signal: AbortSignal.timeout(30000) })
    assert.equal(response.status, 200)
    const bytes = Buffer.from(await response.arrayBuffer())
    const digest = sha256(bytes)
    const frozenPath = join(c.out, 'receipts', `L06-frozen-${basename(entry.name).replace(/[^A-Za-z0-9_.-]/g, '_')}`)
    await writeEvidenceFile(frozenPath, bytes, true)
    c.addFile?.(frozenPath)
    const frozenTerminal = await hashOf(c, frozenPath, 'L06-FROZEN-SHA')
    assert.equal(frozenTerminal, digest, 'terminal hash must match the frozen bytes')
    const beforeOriginalBytes = await readFile(original)
    await writeFile(original, Buffer.concat([beforeOriginalBytes, Buffer.from(`\nLOOM-L06-MUTATED-${randomUUID()}\n`)]))
    await guest.navigate(endpoint + share.path)
    await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
    const after = await publicMetadata(guest, endpoint, share.token)
    assert.deepEqual(after.body?.entries, entries, 'frozen entry list must not change with the original')
    const again = await fetch(endpoint + entry.href, { signal: AbortSignal.timeout(30000) })
    assert.equal(again.status, 200)
    const againBytes = Buffer.from(await again.arrayBuffer())
    assert.equal(sha256(againBytes), digest, 'frozen bytes must not change with the original')
    await c.shots('frozen-copy')
    return { name: entry.name, digest, entries: entries.length }
  })
  const afterOriginal = await hashOf(c, original, 'L06-ORIGINAL-AFTER')
  assert.notEqual(afterOriginal, beforeOriginal, 'mutating the original must change its digest')
  await c.receipt('frozen-copy', { snapshotDigest: row.snapshotDigest, fileCount: row.fileCount, frozenFile: frozen.name, frozenSha256: frozen.digest, originalChanged: true })
}

// L07: stop via the product control; the old link is immediately unavailable.
export async function L07(c) {
  guard(c)
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, '7 天后失效')
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row, 'the share row must exist')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  const state = await shareDialogState(c)
  assert.ok(state.stop, 'the stop control must be present')
  await c.browser.click('document.querySelector("[data-testid=share-stop]")')
  await c.browser.wait('document.querySelector("[data-testid=share-stopped]")', 15000)
  const afterRows = await listShares(c)
  const after = afterRows.find(item => item.id === row.id)
  assert.ok(after?.revokedAt, 'revoke must be recorded immediately')
  const metadata = await apiAt(c.fixture.origin, `shares/public/${created.token}`, { token: '' })
  assert.equal(metadata.status, 404)
  assert.equal(metadata.json?.error?.code, 'share_unavailable')
  await statusEvidence(c, 'revoked-public', metadata.status, 404)
  const unavailable = await withGuest(c, 'l07-guest', async guest => {
    const text = await expectUnavailable(guest, c.fixture.origin, created.path)
    await c.shots('link-revoked', true)
    return text
  })
  await c.receipt('revoke', { shareId: row.id, revokedAt: after.revokedAt, publicStatus: 404, unavailableText: unavailable })
}

// L08: approved Colab test SQL moves one share's expiry into the past; guest sees 404.
export async function L08(c) {
  guard(c)
  const approved = c.options.l?.expiry?.approved === true
  if (!approved) blocked('L08 SQL expiry requires options.l.expiry.approved=true (Colab-only test hook)')
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, '30 天后失效')
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row?.expiresAt, 'the share row must have an expiry')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  await closeDialog(c)
  const version = await c.exec('sqlite3', ['-version'])
  if (version.code !== 0) blocked('sqlite3 is required for the approved L08 expiry SQL')
  const dataRoot = c.fixture.data
  // Only a previous LOOM data root is inspected; a pre-rename root has no
  // loom.sqlite and is refused instead of being renamed or migrated.
  const candidates = [join(dataRoot, 'loom.sqlite')]
  for (const user of await readdir(join(dataRoot, 'users'), { withFileTypes: true }).catch(() => [])) {
    if (user.isDirectory()) candidates.push(join(dataRoot, 'users', user.name, 'core', 'loom.sqlite'))
  }
  let database = null
  for (const candidate of candidates) {
    if (!insidePath(dataRoot, candidate) || !(await stat(candidate).catch(() => null))?.isFile()) continue
    const found = await c.exec('sqlite3', ['-readonly', candidate, `SELECT id FROM share WHERE id='${row.id}'`])
    if (found.code === 0 && found.stdout.trim() === row.id) { database = candidate; break }
  }
  if (!database) blocked('The created share row is not in a fixture database; L08 cannot apply its approved SQL')
  const sql = expirySql(row.id)
  await c.terminalCommand('sqlite3', [database, sql], 'L08-EXPIRY-SQL')
  const stored = await c.exec('sqlite3', ['-readonly', database, `SELECT expires_at FROM share WHERE id='${row.id}'`])
  assert.equal(stored.code, 0)
  assert.equal(stored.stdout.trim(), '2000-01-01T00:00:00Z')
  const metadata = await apiAt(c.fixture.origin, `shares/public/${created.token}`, { token: '' })
  assert.equal(metadata.status, 404)
  await statusEvidence(c, 'expired-public', metadata.status, 404)
  const unavailable = await withGuest(c, 'l08-guest', async guest => {
    const text = await expectUnavailable(guest, c.fixture.origin, created.path)
    await c.shots('link-expired', true)
    return text
  })
  await c.receipt('expiry-sql', { shareId: row.id, expiresAtBefore: row.expiresAt, expiresAtAfter: '2000-01-01T00:00:00Z', publicStatus: 404, unavailableText: unavailable })
}

// L09: never-expiring share shows 永不过期, opens, and dies only on manual stop.
export async function L09(c) {
  guard(c)
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, '永不过期')
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row, 'the share row must exist')
  assert.equal(row.expiresAt, null, 'never share must store expiresAt=null')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  await closeDialog(c)
  await account(c)
  await c.browser.wait('document.querySelector("[data-testid=my-shares]")', 15000)
  const uiRows = await c.browser.evaluate('[...document.querySelectorAll("[data-testid=my-share-row]")].map(row => ({ text: row.innerText, state: row.getAttribute("data-state") }))')
  const uiRow = uiRows.find(item => item.text.includes(title))
  assert.ok(uiRow, 'My Shares must list the never share')
  assert.ok(uiRow.text.includes('永不过期'), 'My Shares must say 永不过期')
  assert.equal(uiRow.state, 'active')
  await withGuest(c, 'l09-guest', async guest => {
    await guest.navigate(c.fixture.origin + created.path)
    await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
    assert.ok(!(await guest.evaluate('!!document.querySelector("[data-testid=public-share-unavailable]")')), 'never share must open')
    await c.shots('never-expires', true)
  })
  await c.receipt('never-expires', { shareId: row.id, expiresAt: null, label: '永不过期', opened: true })
  const token = await currentToken(c)
  const revoked = await api(c, `shares/${row.id}`, { method: 'DELETE', token })
  assert.equal(revoked.status, 200)
  const metadata = await apiAt(c.fixture.origin, `shares/public/${created.token}`, { token: '' })
  assert.equal(metadata.status, 404)
  await withGuest(c, 'l09-guest-after-stop', async guest => {
    await expectUnavailable(guest, c.fixture.origin, created.path)
    await c.shots('never-stopped', true)
  })
}

/**
 * L10 prompt carrier. The live failure (run 1d13b95d) was a real-model run that answered a bare
 * "make this week's summary a page" request by asking for the summary in plain text and never
 * opening the share-page tool, so the case must SUPPLY the material. The bullets below are
 * test-provided example content, not a claim that real project acceptance has completed;
 * `marker` is the run-unique fingerprint the guest fetch later proves.
 */
export function l10SharePrompt(marker) {
  return [
    '【以下是测试提供的示例素材，不代表真实项目验收已经完成】请只用这三条本周总结要点生成一个完整的单文件网页：',
    '1. 集成工作：本周把分享链接的创建、公开读取和停止分享串成一条完整链路。',
    '2. 验证组织：浏览器验收按 L01–L13 分段执行，每段只保留可复现的操作和证据。',
    '3. 验收产物：截图、回执和公开页帧文件按用例编号归档，失败项保持未通过。',
    '素材已经够用，请直接使用上面三条内容，不要再向我索取源材料或先反问。',
    `页面必须是一个完整的 .html 文件，写到本次运行允许的当前运行临时目录里；页面里必须原样出现这个标记：${marker}（逐字照抄，不要改写、加空格或转义）。`,
    '然后调用真实的 share-page 工具（loom_share_page）提交这个页面，标题用「这周的总结」，有效期选 7 天（7d）。',
    '发布前必须先弹出真实的人工工具确认对话框并等我确认（在聊天里问我文字不算）；确认后把工具返回的真实分享链接原样回复给我，只回复链接，不要编造或改写链接。',
    '再次说明：上面是测试提供的示例素材，不是真实项目验收已完成的事实。'
  ].join('\n')
}

// L10: real Pi page generation + human confirmation + guest open.
// Requires options.l {endpoint, pi:{threadId,roomTitle[,model]}} and a real owner session.
export async function L10(c) {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; L10 real-model case unrun')
  const { config, endpoint } = requireExternal(c, 'L10')
  const pi = requireValue(config.pi, 'L10 requires options.l.pi')
  requireValue(pi.threadId, 'L10 pi.threadId required')
  requireValue(pi.roomTitle, 'L10 pi.roomTitle required')
  const model = pi.model ?? MODEL
  const session = ownerSession(c, config.ownerSessionEnv ?? 'LOOM_ACCEPTANCE_OWNER_SESSION')
  const browser = await c.newBrowser('l10-main', { maskSelectors: [...L_MASK_SELECTORS] })
  const saved = c.browser
  c.browser = browser
  try {
    await maskShareLinks(browser)
    await browser.navigate(endpoint + '/')
    await browser.evaluate(`(session => new Promise((resolve, reject) => {
      const request = indexedDB.open('loom-web-auth-v1', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('sessions')
      request.onerror = () => reject(Error('session storage unavailable'))
      request.onsuccess = () => { const db = request.result
        try { const tx = db.transaction('sessions', 'readwrite')
          tx.objectStore('sessions').put({ version: 1, origin: location.origin, token: session.token, ownerId: session.ownerId, expiresAt: session.expiresAt ?? null }, location.origin)
          tx.oncomplete = () => { db.close(); resolve(true) }
          tx.onerror = () => { db.close(); reject(Error('session seed failed')) }
        } catch (error) { db.close(); reject(error) } }
    }))(${JSON.stringify({ token: session.token, ownerId: session.ownerId, expiresAt: null })})`)
    await browser.navigate(endpoint + '/')
    await browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
    await openRoom(c, pi.roomTitle, endpoint) // real sidebar-button click + proven selection wait
    const baseline = await requestAt(endpoint, session.token, 'threads.open', { threadId: pi.threadId, traceId: randomUUID() })
    const baselineIds = new Set((baseline.agentRuns ?? []).map(run => run.id))
    const marker = `LOOM-L10-${randomUUID()}`
    const startedAt = new Date().toISOString()
    const prompt = l10SharePrompt(marker)
    await fill(c, '.ln-composer textarea', prompt)
    await click(c, '发送消息')
    const question = `[...document.querySelectorAll('section.ln-question-request')].find(e => (e.textContent || '').includes('loom-share-confirm:'))`
    await browser.wait(`!!(${question})`, (pi.confirmTimeoutSeconds ?? 300) * 1000)
    const questionText = await browser.evaluate(`(${question})?.innerText ?? ''`)
    assert.ok(questionText.includes('loom-share-confirm:'), 'the human confirmation dialog must carry the share marker')
    const transcriptBefore = await browser.evaluate('document.querySelector(".ln-transcript")?.innerText ?? ""')
    assert.ok(!SHARE_LINK_TEXT_PATTERN.test(transcriptBefore), 'no public link may exist before human confirmation')
    await maskShareLinks(browser)
    await browser.wait('!document.querySelector("[aria-busy=true]")', 30000).catch(() => {})
    await c.shots('share-confirm', false, { quietMs: 0 })
    await browser.click(`[...(${question}).querySelectorAll('button')].find(e => e.textContent.trim() === '是')`)
    await browser.wait(`/${'\\/s\\/lo_[0-9a-f]{32}'}/.test(document.querySelector('.ln-transcript')?.innerText || '')`, 180000)
    const transcript = await browser.evaluate('document.querySelector(".ln-transcript")?.innerText ?? ""')
    const link = SHARE_LINK_TEXT_PATTERN.exec(transcript)?.[0]
    assert.ok(link, 'the confirmed share tool must return a public link')
    const share = parseSharePath(link)
    if (!c.secrets.includes(share.token)) c.secrets.push(share.token)
    await maskShareLinks(browser)
    await c.shots('confirmed-link')
    let run = null
    const deadline = Date.now() + (pi.runTimeoutSeconds ?? 240) * 1000
    do {
      const snapshot = await requestAt(endpoint, session.token, 'threads.open', { threadId: pi.threadId, traceId: randomUUID() })
      const fresh = (snapshot.agentRuns ?? []).filter(item => !baselineIds.has(item.id))
      run = fresh.find(item => ['succeeded', 'failed', 'cancelled'].includes(item.status)) ?? null
      if (!run) assert.ok(Date.now() < deadline, 'L10 real model run did not settle')
      if (!run) await sleep(1000)
    } while (!run)
    assert.equal(run.status, 'succeeded', 'L10 real model run must succeed')
    assert.ok(
      run.runtimeModel?.modelId === model || String(run.runtimeModel?.modelId ?? '').endsWith(`id=${model}`),
      `L10 must run the real deepseek model (got ${run.runtimeModel?.modelId})`
    )
    const ownerRows = await apiAt(endpoint, 'shares', { token: session.token })
    const row = (ownerRows.json?.shares ?? []).find(item => item.kind === 'page' && Date.parse(item.createdAt) >= Date.parse(startedAt) - 60000)
    assert.ok(row, 'the confirmed page share must be listed')
    const guest = await withGuest(c, 'l10-guest', async guest => {
      await guest.navigate(endpoint + share.path)
      await guest.wait('document.querySelector("[data-testid=public-share]")', 25000)
      const metadata = await publicMetadata(guest, endpoint, share.token)
      assert.equal(metadata.status, 200)
      assert.equal(metadata.body?.kind, 'page')
      const frame = await fetch(endpoint + metadata.body.framePath, { signal: AbortSignal.timeout(30000) })
      assert.equal(frame.status, 200)
      const html = Buffer.from(await frame.arrayBuffer()).toString('utf8')
      assert.ok(html.includes(marker), 'the guest page must be the model-generated page with the marker')
      await c.shots('guest-shared-page', true)
      return { frameStatus: frame.status, markerPresent: true }
    })
    await c.receipt('pi-page-share', { model, runId: run.id, confirmationSeen: true, shareId: row.id, expiresAt: row.expiresAt, guestFrameStatus: guest.frameStatus })
  } finally {
    c.browser = saved
    await browser.close().catch(() => {})
  }
}

// L11: member B replays member A's real create request; 403/404 and no new share.
export async function L11(c, runtime = {}) {
  guard(c)
  const ensureA_ = runtime.ensureA ?? ensureA
  const openAttachmentShare_ = runtime.openAttachmentShare ?? openAttachmentShare
  const createShareViaDialog_ = runtime.createShareViaDialog ?? createShareViaDialog
  const listShares_ = runtime.listShares ?? listShares
  const closeDialog_ = runtime.closeDialog ?? closeDialog
  const ensureB_ = runtime.ensureB ?? ensureB
  const post = runtime.fetch ?? fetch
  await ensureA_(c)
  const title = await openAttachmentShare_(c)
  const captured = []
  const off = c.browser.on('Network.requestWillBeSent', ({ request }) => {
    try {
      const url = new URL(request.url)
      if (request.method === 'POST' && (url.pathname === '/api/v1/shares' || url.pathname === '/api/v1/shares/copy')) captured.push({ path: url.pathname, body: request.postData ?? null })
    } catch { /* ignore unparseable URLs */ }
  })
  let created
  try { created = await createShareViaDialog_(c, '7 天后失效') } finally { off() }
  assert.ok(captured.length > 0, 'A real create request must be observed')
  const capturedReq = captured[captured.length - 1]
  const body = capturedReq.body
  assert.ok(body, 'the captured create request must carry a body')
  const parsedBody = JSON.parse(body)
  assert.ok(parsedBody.source, 'the captured request must carry the source')
  const rowsA = await listShares_(c)
  const row = newestRow(rowsA, title, 'copy')
  assert.ok(row, 'A share row must exist')
  c.lShare = { ...created, id: row.id, title }
  await closeDialog_(c)
  const bToken = await ensureB_(c)
  const response = await post(`${c.fixture.origin}${capturedReq.path}`, {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { origin: c.fixture.origin, authorization: `Bearer ${bToken}`, 'content-type': 'application/json' },
    body
  })
  assert.ok([403, 404].includes(response.status), `B sharing A's object must be 403 or 404, got ${response.status}`)
  await c.receipt('b-share-a', { status: response.status, expected: '403 or 404' })
  await c.terminalStatus('B-SHARE-A', response.status, '403/404')
  await ensureA_(c)
  const afterRows = await listShares_(c)
  const after = afterRows.find(item => item.id === row.id)
  assert.ok(after && after.revokedAt === null, "A's share must remain active after B's replay")
  assert.equal(afterRows.filter(item => item.title === title).length, rowsA.filter(item => item.title === title).length, 'B replay must not create a share in A space')
  await c.receipt('foreign-share-rejected', { status: response.status, aShareStillActive: true })
  return { created, row, status: response.status }
}

// L12: DB/storage holds only sha256(token); no plaintext token anywhere in the fixture data.
export async function L12(c) {
  guard(c)
  await ensureA(c)
  const title = await openAttachmentShare(c)
  const created = await createShareViaDialog(c, '7 天后失效')
  const rows = await listShares(c)
  const row = newestRow(rows, title, 'copy')
  assert.ok(row, 'the share row must exist')
  c.lShare = { ...created, id: row.id, title, expiresAt: row.expiresAt, createdAt: row.createdAt }
  await closeDialog(c)
  const token = created.token
  const script = [
    "const { readdirSync, readFileSync } = require('node:fs')",
    "const { join } = require('node:path')",
    "const { createHash } = require('node:crypto')",
    "const token = readFileSync(0, 'utf8').trim()",
    "const digest = createHash('sha256').update(token).digest('hex')",
    "let filesScanned = 0, plaintextHits = 0, digestHits = 0, schema = false",
    "const walk = directory => {",
    "  let entries; try { entries = readdirSync(directory, { withFileTypes: true }) } catch (e) { if (e && e.code === 'EACCES') return; throw e }",
    "  for (const entry of entries) {",
    "    const path = join(directory, entry.name)",
    "    if (entry.isDirectory()) { walk(path); continue }",
    "    if (!entry.isFile()) continue",
    "    filesScanned++",
    "    const bytes = readFileSync(path)",
    "    if (bytes.includes(Buffer.from(token))) plaintextHits++",
    "    if (bytes.includes(Buffer.from(digest))) digestHits++",
    "    if (bytes.includes(Buffer.from('CREATE TABLE share')) && bytes.includes(Buffer.from('token_hash'))) schema = true",
    "  }",
    "}",
    "walk(process.argv[process.argv.length - 1])",
    "process.stdout.write(JSON.stringify({ filesScanned, plaintextHits, digestHits, schema }) + '\\n')"
  ].join('\n')
  const reply = await c.exec(process.execPath, ['-e', script, c.fixture.data], { input: token })
  assert.equal(reply.code, 0, 'the controlled read-only storage scan must succeed')
  const report = JSON.parse(reply.stdout)
  assert.equal(report.plaintextHits, 0, 'plaintext share tokens must never appear in fixture storage')
  assert.ok(report.digestHits > 0, 'sha256(token) must be observable in storage')
  assert.equal(report.schema, true, 'the share table with token_hash must exist')
  const listJson = JSON.stringify(await listShares(c))
  assert.ok(!listJson.includes(token), 'the owner share list must never contain the plaintext token')
  const terminal = await c.terminalCommand(process.execPath, ['-e', `console.log(${JSON.stringify(JSON.stringify(report, null, 2))})`], 'L12-TOKEN-STORAGE')
  await c.terminalScreenshot([terminal.logPath], 'token-storage')
  await c.receipt('token-storage', { filesScanned: report.filesScanned, plaintextHits: report.plaintextHits, digestHits: report.digestHits, tokenHashColumn: report.schema })
}

// L13: the Wave 3 zero-migration boundary, proven end to end on one disposable Host.
// - The authorized Wave 2 data directory is copied into <out>/repo-l13/old-core; the current
//   Host must explicitly refuse that old database (187/188) without upgrading it: the bytes
//   stay identical and no automatic upgrade backup directory appears.
// - A clean directory initializes directly at the baseline (projection 189, exactly one
//   schema_migration receipt 245, share table present).
// - The real UI claims the Owner, creates a room with an uploaded fixture attachment, and
//   creates the public share through the real share dialog; a fresh guest reads
//   `.public-share-content` with anonymous metadata 200.
// - The Host is restarted on the same data directory and the same data rows plus the same
//   share (owner list and public page) are read again.
// Requires options.host/--ui, options.l13 {wave2DataDir, ownerGithubId?, ownerGithubLogin?}
// and --pdf (a real attachment). Every fixture stays inside <out>/repo-l13.
export async function L13(c) {
  guard(c)
  const config = requireValue(c.options.l13, 'L13 requires options.l13')
  const wave2DataDir = requireValue(config.wave2DataDir, 'L13 l13.wave2DataDir required (authorized old data directory, not a single DB)')
  const hostBinary = requireValue(c.options.host, 'L13 needs --host')
  const uiDirectory = requireValue(c.options.ui, 'L13 needs --ui')
  const attachment = requireValue(c.options.pdf, 'L13 needs --pdf: a real attachment for the fresh share')
  if (process.platform !== 'linux') blocked('L13 requires the Linux acceptance runner')
  if (!(await stat(hostBinary).catch(() => null))?.isFile()) blocked('L13 host binary is unavailable')
  if (!(await stat(uiDirectory).catch(() => null))?.isDirectory()) blocked('L13 UI directory is unavailable')
  if (!(await stat(attachment).catch(() => null))?.isFile()) blocked('L13 --pdf attachment is unavailable')
  if (!(await stat(wave2DataDir).catch(() => null))?.isDirectory()) blocked('L13 wave2DataDir is unavailable')
  if (!(await stat(join(wave2DataDir, 'loom.sqlite')).catch(() => null))?.isFile()) blocked('L13 wave2DataDir must contain loom.sqlite')
  if (resolve(wave2DataDir) === resolve(c.out) || insidePath(wave2DataDir, c.out)) blocked('L13 wave2DataDir must not contain the evidence output')
  const root = inside(c.out, join(c.out, 'repo-l13'))
  if ((await readdir(root).catch(() => null))?.length) blocked('L13 repo-l13 must be fresh; use a fresh evidence output')
  const home = join(root, 'home'), oldData = join(root, 'old-core'), freshData = join(root, 'fresh-core')
  const oldDatabase = join(oldData, 'loom.sqlite'), freshDatabase = join(freshData, 'loom.sqlite')
  const attachmentName = basename(attachment)
  const roomTitle = 'L13 验收房间'
  let provider = null, host = null, browser = null
  const savedBrowser = c.browser
  try {
    await mkdir(home, { recursive: true, mode: 0o700 })
    await mkdir(oldData, { recursive: true, mode: 0o700 })
    await mkdir(freshData, { recursive: true, mode: 0o700 })
    await assertCleanTree(wave2DataDir)
    // The authorized fixture is only ever read: the Host sees a copy, never the original.
    await copyTree(wave2DataDir, oldData)
    const oldest = await sqliteValue(c, oldDatabase, 'SELECT projection_schema_version FROM loom_data_contract WHERE singleton=1')
    assert.ok(L13_OLD_SCHEMAS.includes(oldest), `L13 wave2DataDir must be an old 187/188 database, got ${oldest || 'nothing'}`)
    const originalBefore = await hashOf(c, join(wave2DataDir, 'loom.sqlite'), 'L13-ORIGINAL-SHA-BEFORE')
    const databaseHashBefore = await hashOf(c, oldDatabase, 'L13-OLD-SHA-BEFORE')
    const markerBefore = oldest
    const shareTableBefore = await sqliteValue(c, oldDatabase, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='share'")
    if (markerBefore === '187') assert.equal(shareTableBefore, '0', 'a 187 Wave 2 fixture must predate the share table')
    provider = await startProviderFixture()
    const env = () => ({
      HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
      LOOM_DEPLOYMENT_MODE: 'server', LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1', LOOM_OWNER_GITHUB_ID: String(config.ownerGithubId ?? 4242), LOOM_OWNER_GITHUB_LOGIN: config.ownerGithubLogin ?? 'fixture-owner',
      LOOM_GITHUB_CLIENT_ID: provider.clients.github.id, LOOM_GITHUB_CLIENT_SECRET: provider.clients.github.secret,
      LOOM_GITHUB_OAUTH_BASE_URL: provider.origin, LOOM_GITHUB_API_BASE_URL: provider.origin,
      LOOM_GOOGLE_CLIENT_ID: provider.clients.google.id, LOOM_GOOGLE_CLIENT_SECRET: provider.clients.google.secret,
      LOOM_GOOGLE_OAUTH_BASE_URL: provider.origin, LOOM_GOOGLE_API_BASE_URL: provider.origin
    })
    const launchOptions = () => ({
      cwd: root, requestTimeoutMs: 60000, env: env()
    })
    const coreArguments = dataDirectory => [...coreDataDirectoryArguments(dataDirectory, { homeDirectory: home }),
      '--skill-library-root', join(dataDirectory, 'skills'), '--mcp-config-path', join(dataDirectory, 'mcp.json')]
    // 1. The current Host must refuse the old database, not migrate it.
    //    The legacy desktop arg path returns Ok on a blocked startup (exit 0), so the
    //    refusal is probed through the non-desktop lifecycle: `run` waits for Core
    //    readiness and bails non-zero with the structured block on stderr.
    const refused = await refuseHost(hostBinary, ['run', ...coreArguments(oldData)], launchOptions())
    const markerAfter = await sqliteValue(c, oldDatabase, 'SELECT projection_schema_version FROM loom_data_contract WHERE singleton=1')
    const databaseHashAfter = await hashOf(c, oldDatabase, 'L13-OLD-SHA-AFTER')
    const originalAfter = await hashOf(c, join(wave2DataDir, 'loom.sqlite'), 'L13-ORIGINAL-SHA-AFTER')
    assert.equal(originalAfter, originalBefore, 'the authorized Wave 2 fixture itself must stay untouched')
    const backupDirectories = (await readdir(oldData, { withFileTypes: true })).filter(entry => entry.isDirectory() && /backup|migration/i.test(entry.name)).length
    const shareTableAfter = await sqliteValue(c, oldDatabase, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='share'")
    const refusal = {
      ready: refused.becameReady, exitCode: refused.exitCode,
      markerBefore, markerAfter, shareTableBefore, shareTable: shareTableAfter,
      backupDirectories, databaseHashBefore, databaseHashAfter,
      refusal: `${refused.readyError ?? ''}\n${refused.stderr ?? ''}`.trim()
    }
    assertL13OldDataRefused(refusal)
    await c.receipt('old-data-refused', refusal)
    // 2. A clean directory initializes directly at the zero-migration baseline.
    assert.deepEqual(await readdir(freshData), [], 'L13 fresh-core must start empty')
    const launch = async web => {
      const child = launchHost(hostBinary, coreArguments(freshData), launchOptions())
      return withLaunchCleanup(child, async () => {
        await within(child.ready, 120000, 'L13 Host readiness')
        let nextOrigin = null
        if (web) {
          const started = await within(child.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory }), 90000, 'L13 web start')
          if (new URL(started.origin).hostname !== '127.0.0.1') throw Error('L13 non-loopback Host refused')
          nextOrigin = started.origin
        }
        return { host: child, origin: nextOrigin }
      })
    }
    const fresh = await launch(true)
    host = fresh.host
    let origin = fresh.origin
    // The fresh Host is driven through the legacy stdio adapter (the only path that
    // speaks JSON-RPC on stdout). That adapter initializes only when Core confirms the
    // authority is absent unless --require-existing-authority is passed; the next
    // assertions prove the initialization landed on the 189/245 baseline.
    const freshBaseline = {
      marker: await sqliteValue(c, freshDatabase, 'SELECT projection_schema_version FROM loom_data_contract WHERE singleton=1'),
      receipts: await sqliteColumn(c, freshDatabase, 'SELECT version FROM schema_migration ORDER BY version'),
      shareTable: await sqliteValue(c, freshDatabase, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='share'"),
      shareRows: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM share')
    }
    assertL13FreshBaseline(freshBaseline)
    assert.equal(freshBaseline.shareRows, '0', 'a fresh baseline must start with no share row')
    // 3. Real UI Owner claim/login on the fresh baseline.
    browser = await c.newBrowser('l13-main', { maskSelectors: [...L_MASK_SELECTORS] })
    c.browser = browser
    await maskShareLinks(browser)
    const token = await l13OwnerLogin(c, { browser, origin, host, provider })
    const listed = await apiAt(origin, 'shares', { token })
    assert.equal(listed.status, 200, 'the fresh owner session must read the share list')
    assert.deepEqual(listed.json?.shares, [], 'a fresh baseline must list no shares yet')
    // 4. Real UI business content: a second member (accepted setup helper, recorded apart),
    //    a room, and the fixture attachment sent through the composer.
    const memberSetup = await apiAt(origin, 'request', { method: 'POST', token, body: {
      operation: 'members.create',
      params: { commandId: randomUUID(), command: { displayName: 'L13 同伴', teamRole: '助手', professionalResponsibilities: '协助验收。', personalityTraits: ['严谨'], workingPrinciples: '如实回应。', growthTopic: '' } }
    } })
    assert.equal(memberSetup.status, 200, 'the owner must be able to create the room companion through the product API')
    await c.browser.navigate(origin + '/')
    await click(c, '新建群聊')
    await c.browser.wait('document.querySelector("[data-testid=room-mode-group]")', 20000)
    await c.browser.wait('document.querySelectorAll(".ln-room-person input").length >= 2', 20000)
    await c.browser.click('document.querySelector("[data-testid=room-mode-group]")')
    await fill(c, 'input[aria-label="群聊名称"]', roomTitle)
    await c.browser.evaluate(`(() => { const boxes = [...document.querySelectorAll('.ln-room-person input')]; for (const box of boxes) { if (document.querySelectorAll('.ln-room-person input:checked').length >= 2) break; if (!box.checked) box.click() } })()`)
    await c.browser.click('document.querySelector("[data-testid=room-submit]")')
    await c.browser.wait(`(document.querySelector(".ln-chat-header")?.innerText ?? '').includes(${quoted(roomTitle)})`, 30000)
    await c.browser.setFiles('.ln-composer input[type=file]', [attachment])
    await c.browser.wait('document.querySelectorAll(".ln-pending-attachment").length >= 1', 60000)
    await click(c, '发送消息')
    await c.browser.wait(`[...document.querySelectorAll('.ln-message-file')].some(e => e.textContent.includes(${quoted(attachmentName)}))`, 120000)
    await c.browser.wait('!!document.querySelector(".ln-message-file [data-testid=message-attachment-share]")', 30000)
    // 5. Real share dialog: the public link comes from the product, not from a request body.
    await c.browser.click(`(() => { const card = [...document.querySelectorAll('.ln-message-file')].find(e => e.textContent.includes(${quoted(attachmentName)})); return card?.querySelector('[data-testid=message-attachment-share]') ?? null })()`)
    await c.browser.wait('document.querySelector(".ln-share-dialog")', 20000)
    const share = await createShareViaDialog(c, '7 天后失效')
    const rows = (await apiAt(origin, 'shares', { token })).json?.shares ?? []
    const row = rows.filter(item => item.kind === 'copy' && item.title === attachmentName)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? rows[0]
    assert.ok(row, 'the real share dialog must create an owner share row')
    assert.match(String(row.id), /^[A-Za-z0-9_-]{1,64}$/, 'the share row id must be bounded before any diagnostic SQL')
    const sharedId = row.id
    assert.equal(row.revokedAt, null, 'the fresh share must stay active')
    if (!c.secrets.includes(share.token)) c.secrets.push(share.token)
    await closeDialog(c)
    // 6. Fresh guest: the real public page and anonymous metadata.
    let publicMetadataBefore = null
    await withGuest(c, 'l13-guest', async guest => {
      await guest.navigate(origin + share.path)
      await guest.wait(`document.querySelector(${quoted(L13_READY_SELECTOR)})`, 25000)
      const metadata = await apiAt(origin, `shares/public/${share.token}`, { token: '' })
      assert.equal(metadata.status, 200, 'anonymous metadata must answer 200 for the fresh share')
      publicMetadataBefore = metadata.json
      const snapshot = await guest.evaluate(`(() => {
        const section = document.querySelector(${quoted(L13_READY_SELECTOR)})
        return {
          ready: !!section,
          heading: (document.querySelector('[data-testid=public-share] h1')?.innerText || '').trim(),
          text: (section?.innerText || '').trim(),
          hasFrame: !!section?.querySelector('iframe'),
          entries: section?.querySelectorAll('.public-share-entry').length ?? 0
        }
      })()`)
      assertPublicShareReady({ ...snapshot, metadataTitle: metadata.json?.title ?? '' })
      await c.shots('fresh-share', true)
    })
    const beforeRestart = {
      marker: await sqliteValue(c, freshDatabase, 'SELECT projection_schema_version FROM loom_data_contract WHERE singleton=1'),
      receipts: await sqliteColumn(c, freshDatabase, 'SELECT version FROM schema_migration ORDER BY version'),
      shareTable: await sqliteValue(c, freshDatabase, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='share'"),
      shareRows: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM share'),
      camps: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM camp'),
      attachments: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM message_attachment'),
      shareKind: await sqliteValue(c, freshDatabase, `SELECT kind FROM share WHERE id='${sharedId}'`),
      shareHasExpiry: await sqliteValue(c, freshDatabase, `SELECT expires_at IS NOT NULL FROM share WHERE id='${sharedId}'`),
      shareTokenHash: await sqliteValue(c, freshDatabase, `SELECT token_hash FROM share WHERE id='${sharedId}'`),
      attachmentDigests: await sqliteColumn(c, freshDatabase, 'SELECT content_digest FROM message_attachment ORDER BY id'),
      campTitles: await sqliteColumn(c, freshDatabase, 'SELECT title FROM camp ORDER BY id'),
      shareMetadata: sha256(Buffer.from(JSON.stringify(publicMetadataBefore), 'utf8'))
    }
    assertL13FreshBaseline(beforeRestart)
    assert.equal(beforeRestart.shareRows, '1', 'exactly one fresh share must exist before the restart')
    assert.ok(Number(beforeRestart.camps) >= 1, 'the real room must exist in the fresh database')
    assert.ok(Number(beforeRestart.attachments) >= 1, 'the real attachment must exist in the fresh database')
    assert.equal(beforeRestart.shareKind, 'copy', 'the fresh share row must stay a copy')
    assert.equal(beforeRestart.shareHasExpiry, '1', 'the 7-day fresh share must keep an expiry')
    // Material metadata, not just counts: the token digest, content-addressed
    // attachment digests, room titles and the public metadata body are compared.
    assert.match(beforeRestart.shareTokenHash, /^[a-f0-9]{64}$/, 'the share row must carry a sha256 token digest')
    assert.ok(beforeRestart.attachmentDigests.length >= 1, 'the attachment must carry a content digest')
    for (const digest of beforeRestart.attachmentDigests) assert.match(digest, /^[a-f0-9]{64}$/, 'every attachment digest must be sha256')
    assert.ok(beforeRestart.campTitles.includes(roomTitle), 'the room title must be stored')
    // 7. Restart the Host on the same data directory: data and the public share stay readable.
    await host.close()
    host = null
    const restarted = await launch(true)
    host = restarted.host
    origin = restarted.origin
    const metadataAfter = await apiAt(origin, `shares/public/${share.token}`, { token: '' })
    assert.equal(metadataAfter.status, 200, 'the public metadata must stay 200 after the restart')
    const afterRestart = {
      marker: await sqliteValue(c, freshDatabase, 'SELECT projection_schema_version FROM loom_data_contract WHERE singleton=1'),
      receipts: await sqliteColumn(c, freshDatabase, 'SELECT version FROM schema_migration ORDER BY version'),
      shareTable: await sqliteValue(c, freshDatabase, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='share'"),
      shareRows: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM share'),
      camps: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM camp'),
      attachments: await sqliteValue(c, freshDatabase, 'SELECT COUNT(*) FROM message_attachment'),
      shareKind: await sqliteValue(c, freshDatabase, `SELECT kind FROM share WHERE id='${sharedId}'`),
      shareHasExpiry: await sqliteValue(c, freshDatabase, `SELECT expires_at IS NOT NULL FROM share WHERE id='${sharedId}'`),
      shareTokenHash: await sqliteValue(c, freshDatabase, `SELECT token_hash FROM share WHERE id='${sharedId}'`),
      attachmentDigests: await sqliteColumn(c, freshDatabase, 'SELECT content_digest FROM message_attachment ORDER BY id'),
      campTitles: await sqliteColumn(c, freshDatabase, 'SELECT title FROM camp ORDER BY id'),
      shareMetadata: sha256(Buffer.from(JSON.stringify(metadataAfter.json), 'utf8'))
    }
    assert.deepEqual(afterRestart, beforeRestart, 'a Host restart must preserve the same baseline, business rows, token digest, content digests and share metadata')
    assert.deepEqual(metadataAfter.json, publicMetadataBefore, 'the public share metadata body must be identical after the restart')
    const relisted = await apiAt(origin, 'shares', { token })
    assert.equal(relisted.status, 200, 'the same owner session must read its shares after the restart')
    assert.ok((relisted.json?.shares ?? []).some(item => item.id === row.id && item.revokedAt === null),
      'the same share row must still be listed after the restart')
    await withGuest(c, 'l13-guest-after-restart', async guest => {
      await guest.navigate(origin + share.path)
      await guest.wait(`document.querySelector(${quoted(L13_READY_SELECTOR)})`, 25000)
      const snapshot = await guest.evaluate(`(() => {
        const section = document.querySelector(${quoted(L13_READY_SELECTOR)})
        return {
          ready: !!section,
          heading: (document.querySelector('[data-testid=public-share] h1')?.innerText || '').trim(),
          text: (section?.innerText || '').trim(),
          hasFrame: !!section?.querySelector('iframe'),
          entries: section?.querySelectorAll('.public-share-entry').length ?? 0
        }
      })()`)
      assertPublicShareReady({ ...snapshot, metadataTitle: metadataAfter.json?.title ?? '' })
      await c.shots('restarted-share', true)
    })
    await c.receipt('fixture-setup', { memberCreated: true, room: roomTitle, attachment: attachmentName, ownerSessionVia: 'provider-claim-login-ui' })
    await c.receipt('zero-migration', {
      wave2Marker: markerBefore, wave2Refused: true, wave2RefusalExit: refusal.exitCode,
      wave2DatabaseUnchanged: databaseHashBefore === databaseHashAfter, originalFixtureUnchanged: originalBefore === originalAfter,
      automaticUpgradeBackups: backupDirectories,
      freshMarker: freshBaseline.marker, freshMigrationReceipts: freshBaseline.receipts, freshShareTable: freshBaseline.shareTable,
      shareCreatedVia: 'message-attachment-dialog', shareId: row.id, shareKind: row.kind,
      publicMetadataStatus: 200, restarted: true, restartMarker: afterRestart.marker,
      restartShareRows: afterRestart.shareRows, restartCamps: afterRestart.camps, restartAttachments: afterRestart.attachments
    })
  } finally {
    let clean = true, firstCleanupError = null
    const attempt = async action => { try { await action() } catch (error) { clean = false; firstCleanupError ??= error } }
    await attempt(() => browser?.close())
    c.browser = savedBrowser
    await attempt(() => host?.close())
    await attempt(() => provider?.close())
    await attempt(() => cleanupFixture(root))
    if (!clean) throw Error(`L13 cleanup incomplete; evidence refused${firstCleanupError ? `; first cause: ${firstCleanupError.message}` : ''}`)
  }
}

export const casesL = { L01, L02, L03, L04, L05, L06, L07, L08, L09, L10, L11, L12, L13 }
export const L_CASES = Object.keys(casesL)
