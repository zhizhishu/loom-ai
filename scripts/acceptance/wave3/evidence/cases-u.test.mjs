import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { casesU, U01, U02, U03, U04, U02_PAGES, findForbiddenTerms, assertErrorPresentation, compileExpectations, assertBilingualEvidence } from './cases-u.mjs'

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
