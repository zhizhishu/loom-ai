// X01–X04 — 成员自导出验收。复用 cases-w 导出的 api/click/fill 与其既有 UI 语义，
// 其余为本文件薄本地适配（不改 cases-w）。缺业务夹具/前置状态 → unrun(blocked)；
// 依赖 W 段既有状态（W05 邀请、W06 注册、W07 房间）；X01 观测到的导出请求供 X03 复放。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { api, click, fill } from './cases-w.mjs'
import { SECRET_MARKERS } from './manifest.mjs'

const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
const quoted = JSON.stringify
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
function requireValue(value, message) { if (!value) blocked(message); return value }
// 每个用例入口守卫：无上下文/无 secrets 容器一律 blocked，绝不抛裸 TypeError。
const guard = c => { if (!c || typeof c !== 'object' || !Array.isArray(c.secrets)) throw blocked('Evidence context c with a secrets[] array is required') }

// —— 薄本地适配（语义与 cases-w 同名私有助手一致）——
async function navigate(c, suffix = '') { await c.browser.navigate(c.fixture.origin + '/' + suffix) }
async function account(c) { await navigate(c, '?section=account'); await c.browser.wait('document.querySelector("#settings-auth-account")') }
async function identity(c, role) {
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  await account(c)
  await c.browser.wait(`(document.querySelector("#settings-auth-account")?.innerText || '').includes(${quoted(role === 'owner' ? '管理员' : '成员')})`)
  c.identity = role
}
async function logout(c) {
  await account(c); await click(c, '退出当前连接'); await c.browser.wait('document.querySelector(".web-login")'); c.identity = null
}
async function owner(c) {
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === 'owner') return
  if (c.identity) await logout(c)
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
async function downloads(c, action) {
  const dir = join(c.fixture.root, 'downloads'); await mkdir(dir, { recursive: true })
  await c.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true })
  const before = new Set(await readdir(dir)); await action()
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const names = (await readdir(dir)).filter(name => !before.has(name))
    if (names.length && !names.some(name => name.endsWith('.crdownload'))) {
      const path = join(dir, names[0]); if ((await stat(path)).size) return path
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Browser download completion unproven')
}
async function inspectMemberA(c) {
  await owner(c); await account(c)
  const row = `[...document.querySelectorAll('section[aria-label=用户] article')].find(e => e.textContent.includes(${quoted(c.aAccount)}))`
  await c.browser.click(`[...(${row}).querySelectorAll('button')].find(e => (e.textContent || '').trim() === '检查业务原文' || e.getAttribute('aria-label') === '检查业务原文')`)
  await c.browser.wait('document.querySelector("#settings-admin-tables")')
}

// X01：本人登录 → 账户页「导出我的数据」→ 确认 → 真实下载；被动 CDP 观测导出请求供 X03 复放。
export async function X01(c) {
  guard(c)
  if (!c.fixture) blocked('W-segment business fixture required for the X segment')
  requireValue(c.aRegistered, 'W06 member registration prerequisite missing')
  requireValue(c.aUserId, 'W08 member id prerequisite missing (needed to identify the A-targeted export request)')
  await loginAs(c, c.aAccount, c.aPassword, 'a')
  await account(c)
  const exportButton = `[...document.querySelectorAll('#settings-auth-account button, section[aria-labelledby=settings-auth-account] button')].find(e => /导出/.test(e.textContent || ''))`
  if (!await c.browser.evaluate(`!!(${exportButton})`)) {
    await c.shots('self-export-missing')
    throw Error('Account page has no member self-export control')
  }
  const seen = []
  const off = c.browser.on('Network.requestWillBeSent', ({ request }) => {
    try {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/v1/') && !url.pathname.startsWith('/api/v1/downloads')) seen.push({ method: request.method, path: url.pathname, body: request.postData ?? null })
    } catch { /* ignore unparseable URLs */ }
  })
  try {
    const file = await downloads(c, async () => {
      await c.browser.click(exportButton)
      // 确认提示是验收标准的一部分：必须出现并确认；缺失即 fail，不吞。
      try {
        await c.browser.wait('!!document.querySelector("[role=alertdialog]")', 10000)
      } catch {
        await c.shots('self-export-confirm-missing')
        throw Error('The self-export confirmation prompt must appear and be confirmed (acceptance requirement)')
      }
      await click(c, '确认', 'document.querySelector("[role=alertdialog]")')
      await c.browser.wait(`[...document.querySelectorAll('a[download]')].some(a => !a.closest('.ln-message-files'))`, 20000)
      await c.browser.click(`[...document.querySelectorAll('a[download]')].find(a => !a.closest('.ln-message-files'))`)
    })
    const bytes = await readFile(file)
    assert.equal(bytes[0] === 0x50 && bytes[1] === 0x4b, true, 'Member self-export must download as a ZIP archive')
    c.selfExportFile = file
    c.selfExportSha256 = sha(bytes)
    // 导出请求必须明确指向 A 本人且是导出形状的端点（可由非敏感配置 export.requestMatch 指定），
    // 不能取最后任意请求（含 A id 的审计请求也必须被排除）。
    const match = c.options.export?.requestMatch ?? {}
    const method = typeof match.method === 'string' ? match.method.toUpperCase() : null
    const needle = typeof match.pathIncludes === 'string' && match.pathIncludes ? match.pathIncludes : 'export'
    const candidates = seen.filter(entry => !['/api/v1/login', '/api/v1/capabilities'].includes(entry.path))
    const targeted = candidates.find(entry => entry.path.includes(needle) && (!method || entry.method === method)
      && (entry.path.includes(c.aUserId) || String(entry.body ?? '').includes(c.aUserId)))
    if (!targeted) blocked('No A-targeted export request observed; the self-export API must address the member own data explicitly for X03')
    c.selfExportFile = file
    c.selfExportSha256 = sha(bytes)
    c.selfExportPath = targeted.path.replace(/^\/api\/v1\//, '')
    c.selfExportMethod = targeted.method
    try { c.selfExportBody = targeted.body ? JSON.parse(targeted.body) : undefined } catch { c.selfExportBody = undefined }
    await c.receipt('self-export', { sha256: c.selfExportSha256, bytes: bytes.length, exportRequest: { path: targeted.path, method: targeted.method, userTargeted: true } })
    await c.shots('self-export-downloaded', true)
  } finally { off() }
}

// X02：终端 unzip/jq 严格检查导出包：两根、9 表、本人房间标题、零凭据。
export async function X02(c) {
  guard(c)
  requireValue(c.selfExportFile, 'X01 downloaded self-export required')
  requireValue(c.roomCreated, 'W07 room prerequisite missing for scope proof')
  requireValue(c.aUserId, 'W08 member id prerequisite missing for the own-data scope proof')
  const inspection = c.options.export?.zipInspection ?? c.options.zipInspection
  if (!inspection || typeof inspection.entry !== 'string' || typeof inspection.jqFilter !== 'string') blocked('Supply export.zipInspection {entry, jqFilter} describing the actual export ZIP schema')
  await c.terminalCommand('unzip', ['-l', c.selfExportFile], 'ZIP-LIST')
  await c.terminalCommand('unzip', ['-t', c.selfExportFile], 'ZIP-TEST')
  const listing = await c.exec('unzip', ['-Z1', c.selfExportFile]); assert.equal(listing.code, 0)
  const entries = listing.stdout.trim().split(/\r?\n/).filter(Boolean)
  assert.ok(entries.every(entry => !entry.startsWith('/') && !entry.split('/').includes('..')), 'Unsafe ZIP path')
  const roots = [...new Set(entries.filter(entry => entry.includes('/')).map(entry => entry.split('/')[0]))]
  assert.equal(roots.length, 2, 'Member self export must match the two-root business export layout')
  const extracted = await c.exec('unzip', ['-p', c.selfExportFile, inspection.entry]); assert.equal(extracted.code, 0)
  const jq = await c.exec('jq', ['-e', inspection.jqFilter], { input: extracted.stdout })
  assert.equal(jq.code, 0, 'Supplied schema assertion must validate the export contents')
  const data = JSON.parse(extracted.stdout), business = data.sqlite?.tables ?? data.tables
  assert.ok(Array.isArray(business), 'Business table snapshot missing')
  const tables = ['camp', 'camp_member', 'conversation', 'camp_message', 'conversation_message', 'memory', 'memory_revision', 'task', 'message_attachment']
  assert.deepEqual(business.map(table => table.table ?? table.name).sort(), [...tables].sort(), 'Self export scope must equal the nine-table business export')
  assert.ok(business.some(table => (table.table ?? table.name) === 'camp' && (table.rows ?? []).some(row => row.title === '验收房间 A')), 'Export must contain the member own room title')
  // 只含 A 本人数据：云用户引用只允许 userId/user_id（九表里 member_id 是助手 ID，不是 cloudUserId），
  // 必须存在 A 的引用（空集合不能证明范围）且不得出现任何其他成员。
  const referenced = new Set()
  for (const table of business) for (const row of table.rows ?? []) {
    for (const key of ['userId', 'user_id']) if (row[key] != null) referenced.add(String(row[key]))
  }
  assert.ok(referenced.size > 0, 'No cloud-user references found; the export scope cannot be proven')
  assert.ok(referenced.has(String(c.aUserId)), 'The export must contain member A own data')
  assert.equal([...referenced].filter(id => id !== String(c.aUserId)).length, 0, 'Member-referencing rows must address only member A own data')
  assert.equal(extracted.stdout.includes('acceptance-b'), false, 'The self export must not contain other member data')
  const needles = [...SECRET_MARKERS, ...c.secrets, 'password_hash', 'web_auth', 'runtime_common_environment']
  for (const entry of entries.filter(entry => !entry.endsWith('/'))) {
    const payload = await c.exec('unzip', ['-p', c.selfExportFile, entry]); assert.equal(payload.code, 0)
    assert.ok(!needles.some(needle => payload.stdout.includes(needle)), 'Credential-free archive required')
  }
  await c.receipt('self-export-scope', { roots, tableCount: business.length, campTitlePresent: true, credentialMatches: 0 })
  await c.shots('self-export-inspected')
}

// X03：成员 B 复放 X01 观测到的导出请求 → 必须 403。
export async function X03(c) {
  guard(c)
  requireValue(c.selfExportPath, 'X01 observed self-export request required')
  requireValue(c.inviteB, 'W05 member B invitation missing')
  if (!c.fixture) blocked('W-segment business fixture required for the X segment')
  // 复放的必须是 X01 观测到的那个指向 A 的具体导出资源，不能是任意导出端点。
  assert.ok(c.selfExportPath.includes(String(c.aUserId)) || JSON.stringify(c.selfExportBody ?? '').includes(String(c.aUserId)),
    'X03 must replay the concrete A-targeted export resource observed in X01')
  try { await loginAs(c, 'acceptance-b', c.bPassword, 'b') }
  catch { throw blocked('Member B is not available; run W11 first') }
  await statusEvidence(c, 'b-self-export-forbidden',
    (await api(c, c.selfExportPath, { method: c.selfExportMethod ?? 'GET', ...(c.selfExportBody !== undefined ? { body: c.selfExportBody } : {}) })).status, 403)
}

// X04：管理台审计必须出现成员自导出记录；空审计或缺失类别即 fail。
export async function X04(c) {
  guard(c)
  if (!c.fixture) blocked('W-segment business fixture required for the X segment')
  requireValue(c.aRegistered, 'W06 member A prerequisite missing')
  await owner(c); await inspectMemberA(c)
  const audit = await c.browser.evaluate('document.querySelector("#settings-admin-audit")?.closest("section")?.innerText')
  if (!audit) throw Error('Audit UI missing') // 实际控件不存在 → fail，不降级为 unrun
  const rows = await c.browser.evaluate('[...document.querySelectorAll("section[aria-labelledby=settings-admin-audit] .ln-settings-row-description")].map(e => e.textContent)')
  await c.shots('audit-self-export')
  const action = c.options.auditActions?.selfExport ?? 'member.export'
  assert.ok(rows.length > 0, 'Audit must not be empty')
  assert.ok(audit.includes(action), `Audit must contain the member self-export entry (${action})`)
  await c.receipt('audit-self-export', { action, rows: rows.length })
}

export const casesX = { X01, X02, X03, X04 }
