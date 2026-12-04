import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { casesU, U01, U02, U03, U04, U02_PAGES, findForbiddenTerms, assertErrorPresentation, compileExpectations, assertBilingualEvidence, runPageActions } from './cases-u.mjs'

const simplePattern = term => new RegExp(term, 'g')

test('four canonical named U cases', () => {
  assert.deepEqual(Object.keys(casesU), ['U01', 'U02', 'U03', 'U04'])
  for (const [id, fn] of Object.entries(casesU)) assert.equal(fn.name, id)
  assert.deepEqual(U02_PAGES, ['admin', 'account', 'assistant-wizard', 'assistant-settings', 'board', 'computer', 'error'])
})

test('U01 blocks when the U-line scanner is absent, before any terminal command', async () => {
  const out = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  try {
    let terminalCalled = false
    await assert.rejects(
      U01({ options: {}, cwd: out, secrets: [], receipt: async () => {}, terminalCommand: async () => { terminalCalled = true; return { exitCode: 0, logPath: join(out, 'x.log') } }, terminalScreenshot: async () => {} }),
      error => error.blocked === true && /not present in this build/.test(error.message))
    assert.equal(terminalCalled, false, 'a missing scanner must not be executed as a business failure')
  } finally { await rm(out, { recursive: true, force: true }) }
})

test('U01 passes only on a real zero-hit scan and fails on hits or nonzero exit', async () => {
  const out = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  const scannerDir = join(out, 'scripts', 'acceptance', 'wave3')
  await mkdir(scannerDir, { recursive: true })
  await writeFile(join(scannerDir, 'ui-term-scan.mjs'), 'export {} // scanner stand-in for the pure test\n')
  const logFor = async text => { const logPath = join(out, 'scan.log'); await writeFile(logPath, text); return logPath }
  try {
    const receipt = async (name, data) => data
    const run = async (exitCode, text) => {
      const logPath = await logFor(text)
      const terminalArgs = []
      await U01({ options: {}, cwd: out, secrets: [], receipt, terminalCommand: async (command, args) => { terminalArgs.push({ command, args }); return { exitCode, logPath } }, terminalScreenshot: async () => {} })
      return terminalArgs[0]
    }
    const args = await run(0, 'UI terminology scan: 0 hit(s)\n')
    assert.equal(args.command, process.execPath)
    assert.ok(args.args[0].endsWith('ui-term-scan.mjs'), 'U01 must run the U-line scanner')
    await assert.rejects(run(0, 'a.ts:1: forbidden "运行端"\nUI terminology scan: 3 hit(s)\n'), /zero forbidden terms/)
    await assert.rejects(run(1, 'UI terminology scan: 0 hit(s)\n'), /must exit 0/)
    await assert.rejects(run(2, 'unparsable output'), /must exit 0/)
  } finally { await rm(out, { recursive: true, force: true }) }
})

test('findForbiddenTerms and assertErrorPresentation enforce real plain-language checks', () => {
  assert.equal(findForbiddenTerms('选择助手的“大脑”与执行位置', ['运行端', 'Host'], simplePattern).length, 0)
  assert.equal(findForbiddenTerms('选择执行引擎与运行端', ['运行端'], simplePattern).length, 1)
  const good = { found: true, text: '文件权限不足，请到电脑页重新授权；详见诊断详情', codes: [], outside: [], hasDiagnostics: true, diagnosticLength: 42 }
  assertErrorPresentation(good, { reason: /权限/, next: /电脑页/ })
  assert.throws(() => assertErrorPresentation({ found: false }), /No visible error/)
  assert.throws(() => assertErrorPresentation({ found: true, text: '', hasDiagnostics: true, diagnosticLength: 1, codes: [], outside: [] }), /carry text/)
  // 代码名出现在详情外必须失败（在 hasDiagnostics 之前也要拦截）。
  assert.throws(() => assertErrorPresentation({ found: true, text: 'pi_purge_requires_file_grant 详见诊断', codes: ['pi_purge_requires_file_grant'], outside: ['pi_purge_requires_file_grant'], hasDiagnostics: true, diagnosticLength: 30 }), /诊断详情/)
  // 无诊断详情或空详情必须失败（不能因代码缺失而 pass）。
  assert.throws(() => assertErrorPresentation({ found: true, text: '文件权限不足', codes: [], outside: [], hasDiagnostics: false, diagnosticLength: 0 }), /must expose a 诊断详情/)
  assert.throws(() => assertErrorPresentation({ found: true, text: '文件权限不足', codes: [], outside: [], hasDiagnostics: true, diagnosticLength: 0 }), /non-empty/)
  assert.throws(() => assertErrorPresentation({ found: true, text: 'error only english', codes: [], outside: [], hasDiagnostics: true, diagnosticLength: 10 }), /human-readable Chinese/)
})

test('compileExpectations accepts JSON-shaped string patterns, never RegExp objects from config', () => {
  // JSON 往返后仍是字符串；编译层负责变 RegExp。
  const fromJson = JSON.parse(JSON.stringify({ wrongPassword: { reason: '/密码.+(重试|重新输入)/', next: '请重新输入密码' } }))
  const compiled = compileExpectations(fromJson)
  assert.ok(compiled.wrongPassword.reason instanceof RegExp)
  assert.ok(compiled.wrongPassword.reason.test('密码错误，请重试'))
  assert.ok(compiled.wrongPassword.next instanceof RegExp)
  assert.ok(compiled.wrongPassword.next.test('请重新输入密码后重试'))
  assert.ok(!compiled.wrongPassword.next.test('联系管理员'))
  // 纯文本按字面编译，不做正则展开。
  const literal = compileExpectations({ uploadLimit: { reason: '文件大小', next: '上限' } })
  assert.ok(literal.uploadLimit.reason.test('上传的文件大小超出上限'))
  assert.ok(!literal.uploadLimit.reason.test('文件太大了')) // 字面「文件大小」未出现
  assert.deepEqual(compileExpectations(undefined), {})
  assert.deepEqual(compileExpectations({ broken: 'not-an-object' }), {})
})

test('U02 blocks without before-dir, provenance commit, complete page config, external origin or scanner', async () => {
  const pages = U02_PAGES.map(name => ({ name, path: `/${name}`, expect: '页面' }))
  await assert.rejects(U02({ options: {}, secrets: [] }), error => error.blocked === true)
  await assert.rejects(U02({ options: { u02BeforeDir: 'x' }, secrets: [] }), error => error.blocked === true)
  // 改前基线必须带独立 expected before commit（同 W09 provenance），只有 PNG 头不够。
  await assert.rejects(U02({ options: { u02BeforeDir: 'x', copy: { pages } }, secrets: [] }), error => error.blocked === true && /u02BeforeCommit/.test(error.message))
  await assert.rejects(U02({ options: { u02BeforeDir: 'x', u02BeforeCommit: 'not-hex' }, secrets: [] }), error => error.blocked === true)
  await assert.rejects(U02({ options: { u02BeforeDir: 'x', u02BeforeCommit: 'a'.repeat(40), copy: { pages: pages.slice(0, 3) } }, secrets: [] }), error => error.blocked === true)
  await assert.rejects(U02({ options: { u02BeforeDir: 'x', u02BeforeCommit: 'a'.repeat(40), copy: { pages }, externalFixture: { origin: 'http://127.0.0.1:9', sessionEnv: { owner: 'LOOM_SESSION_OWNER' } }, secrets: [], sessionFromEnv: async name => JSON.stringify({ token: 't', ownerId: 'u', expiresAt: null }), addFile: async () => {} } }),
    error => error.blocked === true)
})

test('U03 blocks without the business fixture or a registered member', async () => {
  await assert.rejects(U03({ options: {}, secrets: [] }), error => error.blocked === true)
  await assert.rejects(U03({ options: {}, secrets: [], fixture: { origin: 'http://x' } }), error => error.blocked === true)
})

test('U04 blocks like U02, requires the named bilingual test config and drives the real UI language radio', async () => {
  await assert.rejects(U04({ options: {}, secrets: [] }), error => error.blocked === true)
  await assert.rejects(U04({ options: { secrets: [], copy: { pages: U02_PAGES.map(name => ({ name, path: `/${name}` })) } } }), error => error.blocked === true)
  // expectEn 缺失即 unrun：英文页必须用英文预期文案断言语言真实切换。
  const pages = U02_PAGES.map(name => ({ name, path: `/${name}` }))
  await assert.rejects(U04({ options: { secrets: [], copy: { pages }, externalFixture: { origin: 'http://127.0.0.1:9' } } }), error => error.blocked === true)
  await assert.rejects(U04({ options: { secrets: [], copy: { pages, bilingualTest: { command: 'node', args: ['-v'], passCountPattern: 'v(\\d+)' } }, externalFixture: { origin: 'http://127.0.0.1:9' } } }), error => error.blocked === true)
  await assert.rejects(U04({ options: { secrets: [], copy: { pages: U02_PAGES.map(name => ({ name, path: `/${name}`, expectEn: 'Page' })), bilingualTest: { command: 'node', args: ['-v'], passCountPattern: 'v(\\d+)' } }, externalFixture: { origin: 'http://127.0.0.1:9' } } }),
    error => error.blocked === true && /testName/.test(error.message))
})

test('assertBilingualEvidence requires the named test in the output, exit 0 and a positive pass count', () => {
  const bilingual = { command: 'npx', args: ['vitest', 'run', 'interface-language-catalog.test.ts'], passCountPattern: '(\\d+) passed', testName: 'interface-language-catalog.test.ts' }
  const reply = { exitCode: 0 }
  assert.equal(assertBilingualEvidence(reply, 'interface-language-catalog.test.ts\n 42 passed', bilingual), 42)
  assert.throws(() => assertBilingualEvidence({ exitCode: 0 }, 'some-other-suite 42 passed', bilingual), /actually run the named bilingual test/)
  assert.throws(() => assertBilingualEvidence({ exitCode: 1 }, `interface-language-catalog.test.ts\n 42 passed`, bilingual), /must exit 0/)
  assert.throws(() => assertBilingualEvidence(reply, 'interface-language-catalog.test.ts\n 0 passed', bilingual), /positive pass count/)
  assert.throws(() => assertBilingualEvidence(reply, 'interface-language-catalog.test.ts\n no counts here', bilingual), /positive pass count/)
})

// —— page.actions（U02/U04 页内导航动作）：脚本化 fake browser，按真实调用次序断言，不读源码文本 ——
function scriptedBrowser(calls, evaluate = () => null) {
  return {
    async navigate(url) { calls.push({ op: 'navigate', expression: url }) },
    async wait(expression, timeoutMs) { calls.push({ op: 'wait', expression, timeoutMs }) },
    async click(expression) { calls.push({ op: 'click', expression }) },
    async evaluate(expression) { calls.push({ op: 'evaluate', expression }); return evaluate(expression) }
  }
}
const ops = calls => calls.map(call => call.op)

// 本 worktree 没有 node_modules，真 ui-term-scan.mjs 依赖 typescript，在这里 import 不了。所以把仓库里
// 真实的 cases-u.mjs 原文逐字复制到临时目录，只替换两个依赖桩（U 线扫描器 + cases-w 的 fill 助手）：
// 下面的顺序断言针对实际发布的用例代码，而不是另一份重写的复制品。
async function loadShippedCasesWithStandIns(root) {
  const source = await readFile(fileURLToPath(new URL('./cases-u.mjs', import.meta.url)), 'utf8')
  const evidence = join(root, 'scripts', 'acceptance', 'wave3', 'evidence')
  await mkdir(evidence, { recursive: true })
  await writeFile(join(root, 'scripts', 'acceptance', 'wave3', 'ui-term-scan.mjs'),
    "export function readConfig() { return { forbiddenTerms: ['stand-in-forbidden-term'] } }\nexport function termPattern(term) { return new RegExp(term, 'gi') }\n")
  await writeFile(join(evidence, 'cases-w.mjs'),
    "export async function api() { throw Error('api is unused in this harness') }\nexport async function click() { throw Error('click is unused in this harness') }\nexport async function fill(c, selector, value) { await c.browser.evaluate(`fill ${selector} = ${value}`) }\n")
  await writeFile(join(evidence, 'cases-u.mjs'), source)
  return import(pathToFileURL(join(evidence, 'cases-u.mjs')).href)
}
async function standInGlossary(root) {
  await mkdir(join(root, 'docs', 'loom'), { recursive: true })
  await writeFile(join(root, 'docs', 'loom', 'ui-glossary.md'), '# stand-in glossary (readConfig is stubbed in this harness)\n')
}

test('runPageActions executes only the allowlisted shapes, in order, with quoted values', async () => {
  const calls = []
  await runPageActions(scriptedBrowser(calls), [
    { type: 'waitSelector', selector: '#ready' },
    { type: 'clickSelector', selector: '#open', timeoutMs: 4000 },
    { type: 'clickButton', text: 'Save' },
    { type: 'clickButton', text: ['发布', 'Publish'], match: 'includes', timeoutMs: 2000 },
    { type: 'fill', selector: '#name', value: '' },
    { type: 'scrollIntoView', selector: '#footer' }
  ])
  assert.deepEqual(ops(calls), ['wait', 'wait', 'click', 'wait', 'click', 'wait', 'click', 'wait', 'evaluate', 'wait', 'evaluate'])
  assert.equal(calls[0].expression, `!!document.querySelector(${JSON.stringify('#ready')})`)
  assert.equal(calls[0].timeoutMs, 15000, 'waitSelector defaults to 15000 ms')
  assert.equal(calls[1].expression, `!!document.querySelector(${JSON.stringify('#open')})`)
  assert.equal(calls[1].timeoutMs, 4000)
  assert.equal(calls[2].expression, `document.querySelector(${JSON.stringify('#open')})`)
  // clickButton 默认 exact：trim 后 textContent 或 aria-label 严格相等，候选值只有 JSON 引号形式。
  assert.match(calls[3].expression, /\["Save"\]\.some\(\(wanted\) => label === wanted \|\| aria === wanted\)/)
  assert.equal(calls[4].expression, calls[3].expression.slice(3, -1), 'clickButton waits for and then clicks the same finder')
  assert.match(calls[5].expression, /\["发布","Publish"\]\.some\(/)
  assert.match(calls[5].expression, /label\.includes\(wanted\) \|\| \(aria \|\| ''\)\.includes\(wanted\)/)
  assert.equal(calls[5].timeoutMs, 2000)
  assert.equal(calls[6].expression, calls[5].expression.slice(3, -1))
  // fill 走现有 cases-w 助手：browser 背书的 value setter + input/change 事件；空值也允许。
  assert.equal(calls[7].expression, `!!document.querySelector(${JSON.stringify('#name')})`)
  assert.equal(calls[7].timeoutMs, 15000)
  assert.ok(calls[8].expression.includes(`document.querySelector(${JSON.stringify('#name')})`))
  assert.ok(calls[8].expression.includes('setter.call(e,"")'))
  assert.ok(calls[8].expression.includes("new Event('input',{bubbles:true})"))
  assert.ok(calls[8].expression.includes("new Event('change',{bubbles:true})"))
  assert.equal(calls[9].expression, `!!document.querySelector(${JSON.stringify('#footer')})`)
  assert.ok(calls[10].expression.includes(`document.querySelector(${JSON.stringify('#footer')})`))
  assert.ok(calls[10].expression.includes("scrollIntoView({ block: 'start' })"))
  // 配置只作为数据出现：没有任何调用把步骤类型或表达式当代码执行。
  assert.equal(calls.filter(call => call.op === 'evaluate').length, 2)
  assert.ok(!calls.some(call => call.expression.includes('"type"')))
})

test('page.actions values stay JSON-quoted data and are never evaluated as code', async () => {
  const calls = []
  const selector = 'document.querySelector("#x")'
  const label = 'A" + alert(1) + "'
  const value = '"); alert(1); //'
  await runPageActions(scriptedBrowser(calls), [
    { type: 'clickSelector', selector },
    { type: 'clickButton', text: label },
    { type: 'fill', selector: '#in', value }
  ])
  assert.equal(calls[0].expression, `!!document.querySelector(${JSON.stringify(selector)})`)
  assert.equal(calls[1].expression, `document.querySelector(${JSON.stringify(selector)})`)
  assert.ok(calls[3].expression.includes(JSON.stringify([label])), 'button labels are injected as a JSON literal')
  assert.ok(calls[5].expression.includes(`setter.call(e,${JSON.stringify(value)})`), 'the fill value is injected as a JSON literal')
})

test('omitted page.actions performs no browser operation at all', async () => {
  const calls = []
  await runPageActions(scriptedBrowser(calls), undefined)
  assert.deepEqual(calls, [])
  // 省略时甚至不碰 browser：没有 browser 对象也不报错。
  await runPageActions(undefined, undefined)
  await runPageActions(null, undefined)
})

test('runPageActions rejects unknown, malformed and JS-like payloads before any step runs', async () => {
  const rejected = [
    ['non-array config', 'document.querySelector("#x").click()'],
    ['empty step list', []],
    ['null step', [null]],
    ['string step', ['document.querySelector("#x").click()']],
    ['array step', [['clickSelector']]],
    ['unknown type', [{ type: 'evaluate', expression: 'alert(1)' }]],
    ['prototype type', [{ type: 'constructor', selector: '#x' }]],
    ['unknown key', [{ type: 'clickSelector', selector: '#x', expression: 'alert(1)' }]],
    ['missing selector', [{ type: 'clickSelector' }]],
    ['empty selector', [{ type: 'clickSelector', selector: '' }]],
    ['blank selector', [{ type: 'waitSelector', selector: '   ' }]],
    ['non-string selector', [{ type: 'clickSelector', selector: 42 }]],
    ['zero timeout', [{ type: 'waitSelector', selector: '#x', timeoutMs: 0 }]],
    ['negative timeout', [{ type: 'clickSelector', selector: '#x', timeoutMs: -1 }]],
    ['fractional timeout', [{ type: 'waitSelector', selector: '#x', timeoutMs: 1500.5 }]],
    ['infinite timeout', [{ type: 'waitSelector', selector: '#x', timeoutMs: Infinity }]],
    ['NaN timeout', [{ type: 'waitSelector', selector: '#x', timeoutMs: Number.NaN }]],
    ['string timeout', [{ type: 'waitSelector', selector: '#x', timeoutMs: '5000' }]],
    ['unreasonably high timeout', [{ type: 'waitSelector', selector: '#x', timeoutMs: 120001 }]],
    ['empty button list', [{ type: 'clickButton', text: [] }]],
    ['empty button label', [{ type: 'clickButton', text: '' }]],
    ['blank button label', [{ type: 'clickButton', text: ['Save', ' '] }]],
    ['non-string button label', [{ type: 'clickButton', text: ['Save', 7] }]],
    ['bad match mode', [{ type: 'clickButton', text: 'Save', match: 'regex' }]],
    ['missing fill value', [{ type: 'fill', selector: '#x' }]],
    ['non-string fill value', [{ type: 'fill', selector: '#x', value: 5 }]],
    ['timeout on fill', [{ type: 'fill', selector: '#x', value: 'v', timeoutMs: 1000 }]],
    ['timeout on scrollIntoView', [{ type: 'scrollIntoView', selector: '#x', timeoutMs: 1000 }]]
  ]
  for (const [label, actions] of rejected) {
    const calls = []
    await assert.rejects(runPageActions(scriptedBrowser(calls), actions), error => error.blocked === true, `${label} must be rejected as unrun`)
    assert.deepEqual(calls, [], `${label}: no step may run before the complete list validates`)
  }
  // 完整列表先校验：合法的第一步 + 非法的第二步 ⇒ 一步都不执行。
  const calls = []
  await assert.rejects(runPageActions(scriptedBrowser(calls), [{ type: 'clickSelector', selector: '#ok' }, { type: 'clickButton', text: 'Save', match: 'typeof' }]), error => error.blocked === true)
  assert.deepEqual(calls, [])
  // 配置校验先于 browser 能力：坏配置在无 browser 时也必须是 unrun，不是 TypeError。
  await assert.rejects(runPageActions(undefined, [{ type: 'evaluate' }]), error => error.blocked === true)
})

test('U02 and U04 reject malformed page.actions before any browser or capture exists', async () => {
  const pages = U02_PAGES.map(name => ({ name, path: `/${name}`, expect: '页面', expectEn: 'Page', actions: [{ type: 'clickSelector', selector: '#x', expression: 'alert(1)' }] }))
  const created = []
  const externalFixture = { origin: 'http://fixture.invalid' }
  const c02 = {
    cwd: 'unused', out: 'unused', secrets: [], addFile: async () => {},
    newBrowser: async () => { created.push('u02'); return scriptedBrowser([]) },
    options: { u02BeforeDir: 'unused', u02BeforeCommit: 'a'.repeat(40), copy: { pages }, externalFixture }
  }
  await assert.rejects(U02(c02), error => error.blocked === true && /copy\.pages\[admin\]\.actions\[0\]/.test(error.message))
  const c04 = {
    cwd: 'unused', secrets: [],
    newBrowser: async () => { created.push('u04'); return scriptedBrowser([]) },
    options: { copy: { pages }, externalFixture }
  }
  await assert.rejects(U04(c04), error => error.blocked === true && /copy\.pages\[admin\]\.actions\[0\]/.test(error.message))
  assert.deepEqual(created, [], 'a malformed action list must be rejected before any browser is created')
})

test('U02 runs page.actions after navigate and before the expect wait, term scan and capture', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  try {
    const shipped = await loadShippedCasesWithStandIns(root)
    await standInGlossary(root)
    const before = join(root, 'before')
    await mkdir(before, { recursive: true })
    const png = Buffer.from('89504e470d0a1a0a', 'hex')
    const pages = U02_PAGES.map(name => ({ name, path: `/${name}`, expect: `页面${name}` }))
    pages[0].actions = [{ type: 'clickSelector', selector: '#admin-tab' }, { type: 'clickButton', text: ['展开', 'Expand'], match: 'includes' }]
    for (const page of pages) await writeFile(join(before, `${page.name}.png`), png)
    const calls = []
    const browser = scriptedBrowser(calls, expression => expression === 'document.body.innerText' ? '管理员 界面语言' : null)
    const c = {
      cwd: root, out: join(root, 'out'), secrets: [],
      options: { u02BeforeDir: before, u02BeforeCommit: 'a'.repeat(40), copy: { pages }, externalFixture: { origin: 'http://fixture.invalid' } },
      newBrowser: async name => { calls.push({ op: 'newBrowser', expression: name }); return browser },
      addFile: async () => {}, receipt: async () => {},
      shots: async name => { calls.push({ op: 'shot', expression: name }) }
    }
    await shipped.U02(c)
    assert.equal(calls[0].op, 'newBrowser')
    const admin = calls.findIndex(call => call.op === 'navigate' && call.expression === 'http://fixture.invalid/admin')
    assert.ok(admin > 0)
    const withActions = calls.slice(admin + 1, admin + 8)
    assert.deepEqual(ops(withActions), ['wait', 'click', 'wait', 'click', 'wait', 'evaluate', 'shot'],
      'actions must run after navigate and before the expect wait, the term scan and the capture')
    assert.equal(withActions[0].expression, `!!document.querySelector(${JSON.stringify('#admin-tab')})`)
    assert.equal(withActions[0].timeoutMs, 15000)
    assert.equal(withActions[1].expression, `document.querySelector(${JSON.stringify('#admin-tab')})`)
    assert.match(withActions[2].expression, /^!!\(\[\.\.\.document\.querySelectorAll\('button'\)\]\.find\(/)
    assert.match(withActions[2].expression, /\["展开","Expand"\]\.some\(/)
    assert.match(withActions[2].expression, /label\.includes\(wanted\) \|\| \(aria \|\| ''\)\.includes\(wanted\)/)
    assert.equal(withActions[3].expression, withActions[2].expression.slice(3, -1))
    assert.equal(withActions[4].expression, `(document.body.innerText || '').includes(${JSON.stringify('页面admin')})`)
    assert.equal(withActions[5].expression, 'document.body.innerText')
    assert.equal(withActions[6].expression, 'admin-after')
    // 未配置 actions 的页面：navigate → expect 等待 → 禁用词扫描 → 抓拍，一个多余调用都没有。
    const plain = calls.findIndex(call => call.op === 'navigate' && call.expression === 'http://fixture.invalid/account')
    assert.ok(plain > admin)
    assert.deepEqual(ops(calls.slice(plain + 1, plain + 4)), ['wait', 'evaluate', 'shot'])
    assert.equal(calls[plain + 4].op, 'navigate', 'omitted page.actions must not add any call')
    assert.equal(calls.filter(call => call.op === 'shot').length, U02_PAGES.length)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('U04 switches the English radio before page.actions and before the expectEn wait', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  try {
    const shipped = await loadShippedCasesWithStandIns(root)
    await standInGlossary(root)
    const pages = U02_PAGES.map(name => ({ name, path: `/${name}`, expectEn: `Page ${name}` }))
    pages[0].actions = [{ type: 'clickSelector', selector: '#admin-tab' }]
    const calls = []
    const browser = scriptedBrowser(calls, expression => {
      if (expression === 'document.body.innerText') return 'Admin Page English'
      if (expression.includes('web-login-language')) return true
      return null
    })
    const logPath = join(root, 'bilingual.log')
    await writeFile(logPath, 'interface-language-catalog.test.ts\n 42 passed\n')
    const bilingualTest = { command: 'npx', args: ['vitest', 'run', 'interface-language-catalog.test.ts'], passCountPattern: '(\\d+) passed', testName: 'interface-language-catalog.test.ts' }
    const c = {
      cwd: root, out: join(root, 'out'), secrets: [],
      options: { copy: { pages, bilingualTest }, externalFixture: { origin: 'http://fixture.invalid' } },
      newBrowser: async name => { calls.push({ op: 'newBrowser', expression: name }); return browser },
      receipt: async () => {}, shots: async name => { calls.push({ op: 'shot', expression: name }) },
      terminalCommand: async (command, args, name) => { calls.push({ op: 'terminalCommand', expression: name }); return { exitCode: 0, logPath } },
      terminalScreenshot: async () => {}
    }
    await shipped.U04(c)
    // 登录页语言切换必须发生在第一个页面导航之前。
    const login = calls.findIndex(call => call.op === 'navigate' && call.expression === 'http://fixture.invalid/')
    const firstRadio = calls.findIndex(call => call.op === 'click' && call.expression.includes('web-login-language'))
    assert.ok(login > 0 && firstRadio > login)
    const admin = calls.findIndex(call => call.op === 'navigate' && call.expression === 'http://fixture.invalid/admin')
    assert.ok(admin > firstRadio)
    const withActions = calls.slice(admin + 1, admin + 9)
    assert.deepEqual(ops(withActions), ['evaluate', 'click', 'wait', 'wait', 'click', 'wait', 'evaluate', 'shot'],
      'the English radio must be switched before page.actions and before the expectEn wait')
    assert.ok(withActions[0].expression.includes('web-login-language'))
    assert.ok(withActions[1].expression.includes('web-login-language'))
    assert.ok(withActions[2].expression.includes(':checked'))
    assert.equal(withActions[3].expression, `!!document.querySelector(${JSON.stringify('#admin-tab')})`)
    assert.equal(withActions[4].expression, `document.querySelector(${JSON.stringify('#admin-tab')})`)
    assert.equal(withActions[5].expression, `(document.body.innerText || '').includes(${JSON.stringify('Page admin')})`)
    assert.equal(withActions[6].expression, 'document.body.innerText')
    assert.equal(withActions[7].expression, 'admin-en')
    // 无 actions 的英文页：切换单选 → expectEn 断言 → 禁用词扫描 → 抓拍，没有动作调用。
    const plain = calls.findIndex(call => call.op === 'navigate' && call.expression === 'http://fixture.invalid/account')
    assert.deepEqual(ops(calls.slice(plain + 1, plain + 7)), ['evaluate', 'click', 'wait', 'wait', 'evaluate', 'shot'])
    assert.equal(calls.filter(call => call.op === 'shot').length, U02_PAGES.length)
    assert.equal(calls.at(-1).op, 'terminalCommand', 'the named bilingual test still runs last')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('sparse action lists, sparse button labels and explicit match:null are rejected before any step runs', async () => {
  const rejected = [
    ['valid step before a hole', [{ type: 'clickSelector', selector: '#ok' }, , { type: 'clickButton', text: 'Save' }]],
    ['holes only', new Array(2)],
    ['valid fill before a hole', [{ type: 'fill', selector: '#in', value: 'v' }, , ]],
    ['valid step after a hole', [, { type: 'waitSelector', selector: '#after' }]],
    ['sparse button labels', [{ type: 'clickButton', text: ['Save', , 'Publish'] }]],
    ['holes only button labels', [{ type: 'clickButton', text: new Array(2) }]],
    ['explicit match:null', [{ type: 'clickButton', text: 'Save', match: null }]]
  ]
  for (const [label, actions] of rejected) {
    const calls = []
    await assert.rejects(runPageActions(scriptedBrowser(calls), actions), error => error.blocked === true, `${label} must be rejected as unrun, never executed`)
    assert.deepEqual(calls, [], `${label}: an empty slot must fail validation before the first step and never reach the page`)
  }
  // 只有真正缺省（undefined）才默认 exact；省略 match 照常执行。
  const calls = []
  await runPageActions(scriptedBrowser(calls), [{ type: 'clickButton', text: 'Save', match: undefined }])
  assert.deepEqual(ops(calls), ['wait', 'click'])
  assert.match(calls[0].expression, /label === wanted \|\| aria === wanted/)
})

test('a sparse copy.pages slot is not dereferenced by the new page-actions preflight', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  try {
    const shipped = await loadShippedCasesWithStandIns(root)
    await standInGlossary(root)
    const before = join(root, 'before')
    await mkdir(before, { recursive: true })
    const png = Buffer.from('89504e470d0a1a0a', 'hex')
    const pages = U02_PAGES.map(name => ({ name, path: `/${name}`, expect: `页面${name}` }))
    for (const page of pages) await writeFile(join(before, `${page.name}.png`), png)
    pages.length = U02_PAGES.length + 1 // 末尾空位：U02 自己的页面循环行为不变，新校验不得先撑死
    const calls = []
    const browser = scriptedBrowser(calls, expression => expression === 'document.body.innerText' ? '管理员' : null)
    const c = {
      cwd: root, out: join(root, 'out'), secrets: [],
      options: { u02BeforeDir: before, u02BeforeCommit: 'a'.repeat(40), copy: { pages }, externalFixture: { origin: 'http://fixture.invalid' } },
      newBrowser: async name => { calls.push({ op: 'newBrowser', expression: name }); return browser },
      addFile: async () => {}, receipt: async () => {},
      shots: async name => { calls.push({ op: 'shot', expression: name }) }
    }
    const outcome = await shipped.U02(c).then(() => null, error => error)
    assert.ok(calls.some(call => call.op === 'newBrowser'), 'the new preflight must not turn an absent page slot into a new early error')
    assert.ok(!outcome || !/\.actions/.test(String(outcome.message)), 'no action-config complaint for an absent page slot')
  } finally { await rm(root, { recursive: true, force: true }) }
})
