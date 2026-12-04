// U01–U04 — 说人话验收。U01 运行 U 线术语扫描脚本并断言 0 命中；U02 七页改前（外部供给）
// /改后（真实抓拍）对比且改后无禁用词；U03 三个真实错误触发的呈现断言（具体原因 + 下一步 +
// 诊断详情展开后代码名只在其内）；U04 真实 UI 语言切换到英文 + expectEn 断言 + 命名双语测试必须绿。
// 缺外部夹具 → unrun(blocked)；控件/呈现缺失 → fail。术语唯一来源：U 线 ui-term-scan.mjs +
// docs/loom/ui-glossary.md（动态引入，缺失即 blocked；绝不复制第二份禁用词表）。
// page.actions：U02/U04 可选的页内导航动作，严格声明式白名单（见 runPageActions），省略即不执行。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { api, click, fill } from './cases-w.mjs'

const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
const guard = c => { if (!c || typeof c !== 'object' || !Array.isArray(c.secrets)) throw blocked('Evidence context c with a secrets[] array is required') }
const quoted = JSON.stringify
export const U02_PAGES = ['admin', 'account', 'assistant-wizard', 'assistant-settings', 'board', 'computer', 'error']

// —— page.actions：U02/U04 页内导航动作。只有下面五种步骤形态，先校验完整列表再执行第一步；
// 所有值只以 JSON 引号形式拼进 document.querySelector/文本比较，配置本身从不 eval。——
const PAGE_ACTION_KEYS = new Map([
  ['waitSelector', ['selector', 'timeoutMs']],
  ['clickSelector', ['selector', 'timeoutMs']],
  ['clickButton', ['text', 'match', 'timeoutMs']],
  ['fill', ['selector', 'value']],
  ['scrollIntoView', ['selector']]
])
const ACTION_TIMEOUT_MS = 15000
// 现有证据等待最长 60s；超过两分钟只会把一次运行挂死，等不出任何证据。
const ACTION_TIMEOUT_MAX_MS = 120000
const actionText = (value, where) => {
  if (typeof value !== 'string' || !value.trim()) blocked(`${where} must be a nonempty string`)
  return value
}
const actionTimeout = (value, where) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > ACTION_TIMEOUT_MAX_MS) blocked(`${where} must be a whole number of milliseconds between 1 and ${ACTION_TIMEOUT_MAX_MS}`)
  return value
}
// 完整列表 → 执行计划；任何一步不合法都在第一步执行前 blocked（配置问题 = unrun）。
function planPageActions(actions, label = 'page') {
  if (actions === undefined) return []
  if (!Array.isArray(actions)) blocked(`${label}.actions must be an array of declarative steps; expressions and functions are never accepted`)
  if (!actions.length) blocked(`${label}.actions must name at least one step; omit the key for a page that needs no page action`)
  // Array.from 逐下标遍历：稀疏数组的空位作为 undefined 进入校验（map 会跳位，让前一步先跑起来）。
  return Array.from(actions, (step, index) => {
    const where = `${label}.actions[${index}]`
    if (!step || typeof step !== 'object' || Array.isArray(step)) blocked(`${where} must be a plain object step`)
    const keys = PAGE_ACTION_KEYS.get(step.type)
    if (!keys) blocked(`${where}.type must be one of ${[...PAGE_ACTION_KEYS.keys()].join(', ')}; config code is never evaluated`)
    const unknown = Object.keys(step).filter(key => key !== 'type' && !keys.includes(key))
    if (unknown.length) blocked(`${where} has unsupported key(s): ${unknown.join(', ')}`)
    const timeoutMs = step.timeoutMs === undefined ? ACTION_TIMEOUT_MS : actionTimeout(step.timeoutMs, `${where}.timeoutMs`)
    if (step.type === 'clickButton') {
      const list = Array.isArray(step.text) ? step.text : [step.text]
      if (!list.length) blocked(`${where}.text must name at least one button label`)
      const text = Array.from(list, (value, at) => actionText(value, Array.isArray(step.text) ? `${where}.text[${at}]` : `${where}.text`))
      // 只有真正缺省（undefined）才取 exact；显式 null/其他值一律拒绝，不静默降级。
      const match = step.match === undefined ? 'exact' : step.match
      if (match !== 'exact' && match !== 'includes') blocked(`${where}.match must be 'exact' or 'includes'`)
      return { type: step.type, text, match, timeoutMs }
    }
    const selector = actionText(step.selector, `${where}.selector`)
    if (step.type !== 'fill') return { type: step.type, selector, timeoutMs }
    if (typeof step.value !== 'string') blocked(`${where}.value must be a string (empty is allowed)`)
    return { type: step.type, selector, value: step.value, timeoutMs }
  })
}
// 与 cases-w 私有 button() 同义（trim 后 textContent 或 aria-label 匹配），另加 includes 与中英候选。
const buttonExpression = ({ text, match }) => `[...document.querySelectorAll('button')].find((element) => { const label = (element.textContent || '').trim(); const aria = element.getAttribute('aria-label'); return ${quoted(text)}.some((wanted) => ${match === 'exact' ? 'label === wanted || aria === wanted' : "label.includes(wanted) || (aria || '').includes(wanted)"}) })`

// U02/U04 的单页动作执行器：navigate（U04 另有英文单选切换）之后、expect/expectEn 断言之前调用。
// 未配置 page.actions ⇒ 连 browser 都不碰：省略的动作绝不产生任何操作。
export async function runPageActions(browser, actions) {
  const steps = planPageActions(actions)
  if (!steps.length) return
  if (!browser || typeof browser.wait !== 'function' || typeof browser.click !== 'function' || typeof browser.evaluate !== 'function') blocked('runPageActions requires the evidence browser API (wait/click/evaluate)')
  for (const step of steps) {
    if (step.type === 'clickButton') {
      const find = buttonExpression(step)
      await browser.wait(`!!(${find})`, step.timeoutMs)
      await browser.click(find)
      continue
    }
    await browser.wait(`!!document.querySelector(${quoted(step.selector)})`, step.timeoutMs)
    if (step.type === 'clickSelector') await browser.click(`document.querySelector(${quoted(step.selector)})`)
    else if (step.type === 'fill') await fill({ browser }, step.selector, step.value)
    else if (step.type === 'scrollIntoView') await browser.evaluate(`(() => { const element = document.querySelector(${quoted(step.selector)}); if (!element) throw Error('Missing scroll target'); element.scrollIntoView({ block: 'start' }) })()`)
  }
}

let termScanPromise
async function loadTermScan() {
  termScanPromise ??= import('../ui-term-scan.mjs').catch(() => null)
  const termScan = await termScanPromise
  if (!termScan) throw blocked('U-line term scanner scripts/acceptance/wave3/ui-term-scan.mjs is not present in this build')
  return termScan
}
async function loadForbiddenTerms(c) {
  const { readConfig } = await loadTermScan()
  const { readFileSync } = await import('node:fs')
  let config
  try { config = readConfig(readFileSync(resolve(join(c.cwd, 'docs', 'loom', 'ui-glossary.md')), 'utf8')) }
  catch { throw blocked('docs/loom/ui-glossary.md with forbiddenTerms is not available in this build') }
  return config.forbiddenTerms
}

// patternFor 注入：生产路径用 U 线 termPattern，测试可注入等价实现（不复制禁用词逻辑到第二处）。
export function findForbiddenTerms(text, terms, patternFor) {
  const hits = []
  for (const term of terms) {
    for (const match of String(text ?? '').matchAll(patternFor(term))) hits.push({ term, index: match.index })
  }
  return hits
}

// U01：先确认扫描脚本存在（缺失 → unrun，不与业务 fail 混淆），再真实运行并断言 exit0+0命中。
export async function U01(c) {
  guard(c)
  const scanner = join(c.cwd, 'scripts/acceptance/wave3/ui-term-scan.mjs')
  const info = await stat(scanner).catch(() => null)
  if (!info?.isFile()) blocked('U-line term scanner scripts/acceptance/wave3/ui-term-scan.mjs is not present in this build')
  const result = await c.terminalCommand(process.execPath, [scanner], 'TERM-SCAN', { allowNonzero: true })
  const log = await readFile(result.logPath, 'utf8')
  const match = /UI terminology scan: (\d+) hit\(s\)/.exec(log.trim().split('\n').pop() ?? '')
  const hits = match ? Number(match[1]) : null
  await c.receipt('term-scan', { exitCode: result.exitCode, reportedHits: hits })
  await c.terminalScreenshot([result.logPath], 'term-scan')
  assert.equal(result.exitCode, 0, 'UI terminology scan must exit 0')
  assert.equal(hits, 0, 'UI strings must contain zero forbidden terms')
}

// —— 外部夹具会话（接线契约：externalFixture.sessionEnv = role→环境变量名（或单个名字字符串）；
// c.sessionFromEnv(name) 读 process.env[name]、值只入内存并推 secrets、返回字符串；
// 值必须为 JSON {token, ownerId, expiresAt?}，与 apps/web/src/auth-storage.ts 的 BrowserSession 一致。
// 必须先 navigate 到目标 origin 再写 IndexedDB（about:blank 的写入会落到不透明域）。——
function sessionEnvName(c, role) {
  const sessionEnv = c.options.externalFixture?.sessionEnv
  const name = typeof sessionEnv === 'string' ? sessionEnv : sessionEnv?.[role]
  if (typeof name !== 'string' || !name) throw blocked(`externalFixture.sessionEnv must name the session env variable for role '${role}'`)
  return name
}
async function adoptSession(c, browser, role, origin) {
  const name = sessionEnvName(c, role)
  const value = await c.sessionFromEnv(name)
  let session; try { session = JSON.parse(value) } catch { session = null }
  if (!session || typeof session !== 'object' || !session.token || !session.ownerId) {
    throw blocked(`Session env ${name} must carry JSON {token, ownerId, expiresAt?} matching the BrowserSession schema`)
  }
  if (!c.secrets.includes(session.token)) c.secrets.push(session.token)
  const record = { version: 1, origin, token: session.token, ownerId: session.ownerId, expiresAt: session.expiresAt ?? null }
  await browser.navigate(origin + '/')
  await browser.evaluate(`(async () => {
    const record = ${JSON.stringify(record)}
    const request = indexedDB.open('rovai-web-auth-v1', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('sessions')
    const db = await new Promise((resolveDb, rejectDb) => { request.onsuccess = () => resolveDb(request.result); request.onerror = () => rejectDb(Error('idb unavailable')) })
    await new Promise((resolveTx, rejectTx) => { const tx = db.transaction('sessions', 'readwrite'); tx.objectStore('sessions').put(record, ${quoted(origin)}); tx.oncomplete = resolveTx; tx.onerror = () => rejectTx(Error('idb put failed')) })
    db.close()
  })()`)
}

function requirePages(c, { withExpect, withExpectEn }) {
  const pages = c.options.copy?.pages
  if (!Array.isArray(pages) || !pages.length) blocked('Supply copy.pages [{name, path, expect, expectEn?, role?}] for the seven U02 pages under the external fixture origin')
  const missing = U02_PAGES.filter(name => !pages.some(page => page.name === name && page.path
    && (!withExpect || page.expect) && (!withExpectEn || page.expectEn)))
  if (missing.length) blocked(`copy.pages is missing required pages or path/expect fields: ${missing.join(', ')}`)
  // 七页动作配置在创建浏览器、抓拍任何一页之前整体校验：配置错误一律 unrun。
  // 只读取可选链字段：稀疏 copy.pages 的空位不得在新增校验里变成新的 TypeError（原有页面循环保持不变）。
  for (const page of pages) planPageActions(page?.actions, `copy.pages[${page?.name}]`)
  const external = c.options.externalFixture
  if (!external?.origin) blocked('Supply externalFixture.origin hosting the product pages')
  if (pages.some(page => page.role) && typeof c.sessionFromEnv !== 'function') blocked('wiring: c.sessionFromEnv(role) is required when copy.pages declare roles')
  return { pages, external }
}

// U02：七页都硬要求——改前外部供给（PNG+sha+前提交 provenance），改后真实抓拍且无禁用词；缺任一即 unrun。
export async function U02(c) {
  guard(c)
  if (!c.options.u02BeforeDir) blocked('Supply --u02-before-dir with genuine pre-change captures (sanitized, real pre-change UI)')
  if (!/^[a-f0-9]{40,64}$/.test(c.options.u02BeforeCommit ?? '')) blocked('Supply u02BeforeCommit (the final pre-U commit) for baseline provenance, like W09')
  const { pages, external } = requirePages(c, { withExpect: true, withExpectEn: false })
  if (typeof c.addFile !== 'function') blocked('wiring: c.addFile is required for U02 before-image registration')
  const { termPattern } = await loadTermScan()
  const terms = await loadForbiddenTerms(c)
  const browser = await c.newBrowser('u02')
  c.browser = browser
  const beforeSha = {}
  for (const page of pages) {
    const beforePath = resolve(join(c.options.u02BeforeDir, `${page.name}.png`))
    const beforeBytes = await readFile(beforePath).catch(() => null)
    if (!beforeBytes || beforeBytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') blocked(`U02 before capture missing or not a genuine PNG: ${page.name}.png`)
    await mkdir(join(c.out, 'screens'), { recursive: true })
    const target = join(c.out, 'screens', `U02_${page.name}_before_desktop.png`)
    await copyFile(beforePath, target)
    c.addFile(target)
    beforeSha[page.name] = createHash('sha256').update(beforeBytes).digest('hex')
    await c.receipt(`before-${page.name}`, { name: page.name, sha256: beforeSha[page.name], bytes: beforeBytes.length, commit: c.options.u02BeforeCommit, imported: true })
    if (page.role) await adoptSession(c, browser, page.role, external.origin)
    await browser.navigate(external.origin + page.path)
    await runPageActions(browser, page.actions)
    await browser.wait(`(document.body.innerText || '').includes(${quoted(page.expect)})`, 20000)
    const hits = findForbiddenTerms(await browser.evaluate('document.body.innerText'), terms, termPattern)
    assert.deepEqual(hits.map(hit => hit.term), [], `Page ${page.name} still presents forbidden terms: ${[...new Set(hits.map(hit => hit.term))].join(', ')}`)
    await c.shots(`${page.name}-after`)
  }
  await c.receipt('before-after', { pages: pages.map(page => page.name), beforeSha256: beforeSha, forbiddenHits: 0, beforeCommit: c.options.u02BeforeCommit })
}

// —— U03：错误呈现断言（具体原因 + 下一步 + 诊断详情非空且展开后代码名只在其内）——
// 覆盖配置只接受字符串（JSON 不可能带 RegExp）：'/pattern/flags' 按正则编译，纯文本按字面编译。
export const U03_DEFAULT_EXPECTATIONS = {
  wrongPassword: { reason: /密码/, next: /重试|再试|重新|检查|忘记密码/ },
  legacyToken: { reason: /令牌|管理员|绑定/, next: /管理员|联系|GitHub|重新/ },
  uploadLimit: { reason: /文件|大小|上限|超过|太大/, next: /压缩|更换|检查|上限|删除/ }
}
const compilePattern = value => {
  if (value instanceof RegExp) return value
  if (typeof value !== 'string' || !value.trim()) return undefined
  const match = /^\/(.+)\/([gimsuy]*)$/.exec(value)
  return match ? new RegExp(match[1], match[2].replace('g', '')) : new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}
export function compileExpectations(raw = {}) {
  const out = {}
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!value || typeof value !== 'object') continue
    out[key] = { reason: compilePattern(value.reason), next: compilePattern(value.next) }
  }
  return out
}
export function assertErrorPresentation(capture, expectation = {}) {
  assert.equal(capture?.found, true, 'No visible error presentation found')
  assert.ok(typeof capture.text === 'string' && capture.text.trim().length > 0, 'Error presentation must carry text')
  assert.deepEqual(capture.outside ?? [], [], 'Raw code names must only appear inside 诊断详情')
  assert.ok(capture.hasDiagnostics === true, 'The presentation must expose a 诊断详情 section')
  assert.ok((capture.diagnosticLength ?? 0) > 0, 'The 诊断详情 section must be non-empty')
  assert.ok(/[\u4e00-\u9fff]/.test(capture.text), 'Error presentation must be human-readable Chinese')
  if (expectation.reason) assert.ok(expectation.reason.test(capture.text), 'The presentation must state the concrete reason')
  if (expectation.next) assert.ok(expectation.next.test(capture.text), 'The presentation must state where to fix it')
}
async function captureErrorRegion(c) {
  // 先展开诊断详情再取样：代码名必须在展开后的详情内。
  await c.browser.evaluate(`(() => { document.querySelectorAll('[role=alert] details, [role=alertdialog] details, [role=status] details').forEach(details => { details.open = true }) })()`)
  return c.browser.evaluate(`(() => {
    const alert = document.querySelector('[role=alert], [role=alertdialog], [role=status]')
    if (!alert) return { found: false }
    const text = (alert.innerText || '').trim()
    const codes = [...new Set((text.match(/[a-z][a-z0-9]*(_[a-z0-9]+)+/g) || []))]
    const outside = codes.filter(code => {
      let node = [...alert.querySelectorAll('*')].find(el => el.childElementCount === 0 && (el.textContent || '').includes(code))
      while (node && node !== alert) {
        if (node.tagName === 'DETAILS') {
          const summary = node.querySelector('summary')
          if (summary && /诊断详情|Diagnostic details/.test(summary.textContent || '')) return false
        }
        node = node.parentElement
      }
      return true
    })
    const details = alert.querySelector('details')
    return { found: true, text: text.slice(0, 400), codes, outside, hasDiagnostics: Boolean(details), diagnosticLength: details ? (details.innerText || '').length : 0 }
  })()`)
}

// U03：三个真实触发（密码错误登录、旧管理员令牌、超限上传）；无呈现/裸代码名/缺原因或下一步即 fail。
export async function U03(c) {
  guard(c)
  if (!c.fixture) blocked('Business fixture required for the U03 error triggers')
  if (!(c.aRegisteredA || c.aRegistered)) blocked('A registered member A (W06 or A-segment setup) is required for the upload trigger')
  const expectations = { ...U03_DEFAULT_EXPECTATIONS, ...compileExpectations(c.options.copy?.u03Expectations) }
  const browser = await c.newBrowser('u03')
  c.browser = browser
  c.identity = null
  const triggers = []
  // 1. 密码错误登录。
  await navigateTo(c)
  await fill(c, '#web-login-account', c.aAccount)
  await fill(c, '#web-login-password', 'definitely-not-the-password-' + randomUUID())
  await c.browser.click('document.querySelector(".web-login form button[type=submit]")')
  await c.browser.wait(`!!document.querySelector('.web-login [role=alert], [role=alertdialog]')`, 15000)
  triggers.push(await captureErrorRegion(c))
  await c.shots('error-wrong-password')
  // 2. 旧管理员令牌。
  await navigateTo(c)
  if (!await c.browser.evaluate('!!document.querySelector(".web-login #administrator-token")')) {
    throw Error('Legacy administrator-token control missing (known W02 finding; still a failure here)')
  }
  await c.browser.evaluate('document.querySelector("#administrator-token").closest("details")?.setAttribute("open", "")')
  await fill(c, '#administrator-token', c.fixture.legacyToken)
  await c.browser.click('document.querySelector("#administrator-token").closest("form").querySelector("button[type=submit]")')
  await c.browser.wait(`!!document.querySelector('.web-login [role=alert], [role=alertdialog]')`, 15000)
  triggers.push(await captureErrorRegion(c))
  await c.shots('error-legacy-token')
  // 3. 超限上传（31 MiB 自建夹具文件，落在夹具根内随清理删除）。
  await loginAs(c, c.aAccount, c.aPassword, 'a')
  await createRoom(c, '验收房间 U03')
  const overLimit = join(c.fixture.root, 'u3-over-limit.bin')
  await writeFile(overLimit, Buffer.alloc(31 * 1024 * 1024))
  await c.browser.setFiles('.ln-composer input[type=file]', [overLimit])
  await click(c, '发送消息')
  await c.browser.wait(`!!document.querySelector('[role=alert], [role=alertdialog]')`, 20000)
  triggers.push(await captureErrorRegion(c))
  await c.shots('error-upload-limit')
  assertErrorPresentation(triggers[0], expectations.wrongPassword)
  assertErrorPresentation(triggers[1], expectations.legacyToken)
  assertErrorPresentation(triggers[2], expectations.uploadLimit)
  const ordered = [expectations.wrongPassword, expectations.legacyToken, expectations.uploadLimit]
  await c.receipt('error-presentations', {
    triggers: triggers.map((capture, index) => ({
      index: index + 1, presented: capture.found,
      reasonMatched: ordered[index].reason ? ordered[index].reason.test(capture.text ?? '') : null,
      nextStepMatched: ordered[index].next ? ordered[index].next.test(capture.text ?? '') : null,
      codeTokens: capture.codes?.length ?? 0, outsideDetails: capture.outside?.length ?? 0,
      diagnosticsExpanded: capture.hasDiagnostics === true, diagnosticLength: capture.diagnosticLength ?? 0
    }))
  })
}

// —— 薄本地适配（语义与 cases-w 同名私有助手一致）——
async function navigateTo(c, suffix = '') { await c.browser.navigate(c.fixture.origin + '/' + suffix) }
async function account(c) { await navigateTo(c, '?section=account'); await c.browser.wait('document.querySelector("#settings-auth-account")') }
async function identity(c, role) {
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  await account(c)
  await c.browser.wait(`(document.querySelector("#settings-auth-account")?.closest("section")?.innerText || '').includes(${quoted(role === 'owner' ? '管理员' : '成员')})`)
  c.identity = role
}
async function logout(c) {
  await account(c); await click(c, '退出当前连接'); await c.browser.wait('document.querySelector(".web-login")'); c.identity = null
}
async function loginAs(c, account2, password, tag) {
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === tag) return
  if (c.identity) await logout(c)
  await navigateTo(c)
  await fill(c, '#web-login-account', account2); await fill(c, '#web-login-password', password)
  await c.browser.click('document.querySelector(".web-login form button[type=submit]")')
  await identity(c, 'member'); c.identity = tag
}
async function createRoom(c, name) {
  await navigateTo(c)
  await click(c, '新建群聊')
  await c.browser.wait('document.querySelector("[data-testid=room-mode-group]")')
  if (await c.browser.evaluate('document.querySelectorAll(".ln-room-person input").length < 2')) {
    const created = await api(c, 'request', { method: 'POST', body: { operation: 'members.create', params: { commandId: randomUUID(), command: { displayName: '验收同伴', teamRole: '助手', professionalResponsibilities: '协助验收。', personalityTraits: ['严谨'], workingPrinciples: '如实回应。', growthTopic: '' } } } })
    assert.equal(created.status, 200)
    await navigateTo(c); await click(c, '新建群聊')
    await c.browser.wait('document.querySelector("[data-testid=room-mode-group]")')
    await c.browser.wait('document.querySelectorAll(".ln-room-person input").length >= 2')
  }
  await c.browser.click('document.querySelector("[data-testid=room-mode-group]")')
  await fill(c, 'input[aria-label="群聊名称"]', name)
  await c.browser.evaluate(`(() => { const boxes = [...document.querySelectorAll('.ln-room-person input')]; for (const box of boxes) { if (document.querySelectorAll('.ln-room-person input:checked').length >= 2) break; if (!box.checked) box.click() } })()`)
  await c.browser.click('document.querySelector("[data-testid=room-submit]")')
  await c.browser.wait(`document.querySelector(".ln-chat-header")?.textContent.includes(${quoted(name)})`)
}

// 命名双语测试证据：退出码 0、输出确实包含该测试名、pass 数为正——三者缺一不可。
export function assertBilingualEvidence(reply, log, bilingual) {
  assert.equal(reply?.exitCode, 0, 'The named bilingual consistency test must exit 0')
  assert.ok(typeof log === 'string' && log.includes(bilingual.testName), 'The output must actually run the named bilingual test, not an arbitrary suite')
  const passed = Number(new RegExp(bilingual.passCountPattern, 'm').exec(log)?.[1])
  assert.ok(Number.isSafeInteger(passed) && passed > 0, 'The named bilingual consistency test must report a positive pass count')
  return passed
}

// U04：同页英文——真实 UI 语言切换（登录页界面语言单选 value=en）+ 每页 expectEn 断言 +
// 命名双语一致性测试必须真实运行：输出须包含 testName 且 pass 数 > 0（S05 同款命令契约）。
export async function U04(c) {
  const { pages, external } = requirePages(c, { withExpect: false, withExpectEn: true })
  const bilingual = c.options.copy?.bilingualTest
  if (!bilingual || typeof bilingual.command !== 'string' || !Array.isArray(bilingual.args)
    || !bilingual.passCountPattern || typeof bilingual.testName !== 'string' || !bilingual.testName.trim()) {
    blocked('Supply copy.bilingualTest {command, args, passCountPattern, testName} naming the real bilingual consistency test (supplied and reviewed, never guessed)')
  }
  const { termPattern } = await loadTermScan()
  const terms = await loadForbiddenTerms(c)
  const browser = await c.newBrowser('u04-en')
  c.browser = browser
  // 真实 UI 语言切换：登录页界面语言单选（LanguagePreferenceControl，value=en），断言偏好生效。
  await browser.navigate(external.origin + '/')
  await browser.wait(`!!document.querySelector('input[name="web-login-language"][value="en"]')`)
  await browser.click(`document.querySelector('input[name="web-login-language"][value="en"]')`)
  await browser.wait(`!!document.querySelector('input[name="web-login-language"][value="en"]:checked')`)
  await browser.wait(`!(document.querySelector('.web-login-language')?.innerText || '').includes('跟随系统') && (document.querySelector('.web-login-language')?.innerText || '').includes('English')`)
  let authLangSet = false
  const orderedPages = [...pages.filter(page => !page.role), ...pages.filter(page => page.role)]
  for (const page of orderedPages) {
    if (page.role) {
      await adoptSession(c, browser, page.role, external.origin)
      if (!authLangSet) {
        await browser.navigate(external.origin + '/?section=preferences')
        await browser.wait(`!!document.querySelector('input[name="ln-settings-language"][value="en"]')`, 20000)
        await browser.click(`document.querySelector('input[name="ln-settings-language"][value="en"]')`)
        await browser.wait(`!!document.querySelector('input[name="ln-settings-language"][value="en"]:checked')`, 15000)
        await browser.wait(`(document.body.innerText || '').includes('Interface language')`, 15000)
        authLangSet = true
      }
    }
    await browser.navigate(external.origin + page.path)
    if (!page.role && await browser.evaluate(`!!document.querySelector('input[name="web-login-language"][value="en"]')`).catch(() => false)) {
      await browser.click(`document.querySelector('input[name="web-login-language"][value="en"]')`)
      await browser.wait(`!!document.querySelector('input[name="web-login-language"][value="en"]:checked')`, 15000)
    }
    await runPageActions(browser, page.actions)
    await browser.wait(`(document.body.innerText || '').includes(${quoted(page.expectEn)})`, 20000)
    const hits = findForbiddenTerms(await browser.evaluate('document.body.innerText'), terms, termPattern)
    assert.deepEqual(hits.map(hit => hit.term), [], `English page ${page.name} still presents forbidden terms`)
    await c.shots(`${page.name}-en`)
  }
  const reply = await c.terminalCommand(bilingual.command, bilingual.args, 'BILINGUAL-CATALOG', { cwd: bilingual.cwd ?? c.cwd, allowNonzero: true })
  const log = await readFile(reply.logPath, 'utf8')
  const passed = assertBilingualEvidence(reply, log, bilingual)
  await c.receipt('english-pages', { locale: 'en-US', pages: pages.map(page => page.name), forbiddenHits: 0, bilingualTest: { command: bilingual.command, testName: bilingual.testName, namedTestInOutput: log.includes(bilingual.testName), exitCode: reply.exitCode, passed } })
  await c.terminalScreenshot([reply.logPath], 'bilingual-catalog')
}

export const casesU = { U01, U02, U03, U04 }
