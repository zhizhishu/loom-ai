import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { readConfig, reportFindings, scanText, termPattern } from './ui-term-scan.mjs'

const config = { forbiddenTerms: ['Host', 'Core', 'Node', 'runtime', 'runtimes', '运行端', 'pi_purge_requires_file_grant'], diagnosticAllowlist: [] }
const scan = text => scanText('fixture.tsx', text, config)

test('English whole words, case, punctuation and Chinese context; not code-name substrings', () => {
  assert.equal('Host host HOST 云端Host Host/Core'.match(termPattern('Host')).length, 5)
  assert.equal(termPattern('runtime').test('runtimeKind runtime_id preruntime runtimes'), false)
  assert.equal(termPattern('Node').test('NodeJS node_id nodes'), false)
  assert.equal(termPattern('Pi Purge').test('Pi Purge mode'), true)
  assert.equal(termPattern('a.b').test('a+b'), false)
})

test('only actual UI contexts, never comments, imports, type names or arbitrary constants', () => {
  assert.deepEqual(scan(`
    import Host from 'runtime';
    // <p>Core</p> t('Host')
    /* <UiText zh="运行端" /> */
    type Node = 'Core';
    const runtime = 'Host';
    const settings = { title: 'Core', description: 'Node' };
    arbitrary('Host');
    const view = <div data-testid="runtime" className="Host" id="Core" onClick={() => arbitrary('Node')} />;
  `), [])
})

test('UiText zh, t/uiAttribute, translation helpers and static JSX/accessibility strings', () => {
  const hits = scan(`
    const a = <UiText zh={"运行端"} />;
    const b = <UiText zh="Host" />;
    const c = t('Core');
    const d = uiAttribute('Node');
    const e = <p>runtime</p>;
    const f = <input aria-label="Host" title={'Core'} placeholder="Node" alt="runtime" />;
    const g = translateUi('en', 'Host');
    const h = setupError('runtime', 'Core');
    const i = localError('Node', '运行端');
    const j = <p>{'runtimes'}</p>;
  `)
  assert.equal(hits.length, 13)
  assert.deepEqual(hits.map(hit => hit.line), [2, 3, 4, 5, 6, 7, 7, 7, 7, 8, 9, 10, 11])
})

test('conditional and template UI branches, not condition, interpolation identifiers or arbitrary call args', () => {
  const hits = scan("const a = <p title={flag === 'Host' ? 'Core' : 'Node'}>{ok && '运行端'}{`Host ${runtimeKind}`}{fn('Core')}</p>;")
  assert.deepEqual(hits.map(hit => hit.term), ['Core', 'Node', '运行端', 'Host'])
  assert.equal(scan("t(`Host ${name} runtime`)").length, 2)
  assert.deepEqual(scan("t(variable, 'Host'); translateUi('Host', variable)"), [])
})

test('locale values only, including nested objects/arrays and escaped JSON values', () => {
  const hits = scanText('en.json', '{\n "运行端": "AI engine",\n "Host": {"Core": ["Node", "run\\u0074ime"]}\n}', config)
  assert.deepEqual(hits.map(hit => [hit.term, hit.line]), [['Node', 3], ['runtime', 3]])
  assert.throws(() => scanText('en.json', '{"key":', config))
})

test('real source line for multiline JSX, templates and repeated text', () => {
  const hits = scan('const a = <p>\n  Host\n  Core\n  Host\n</p>;\nconst b = t(`hello\nNode`);')
  assert.deepEqual(hits.map(hit => [hit.term, hit.line]), [['Host', 2], ['Host', 4], ['Core', 3], ['Node', 7]])
})

test('narrow exact-file diagnostic details exception never exempts normal copy', () => {
  const file = 'apps/desktop/src/renderer/src/loom-native/AssistantStudio.tsx'
  const narrow = { ...config, diagnosticAllowlist: [{ file, scope: 'diagnostic-details', text: 'pi_purge_requires_file_grant', reason: 'Original code in diagnostic details only' }] }
  const source = `<><details><summary><UiText zh="诊断详情" /></summary><code>pi_purge_requires_file_grant</code><p>Core</p></details><code>pi_purge_requires_file_grant</code></>`
  assert.deepEqual(scanText(file, source, narrow).map(hit => hit.term), ['Core', 'pi_purge_requires_file_grant'])
  assert.equal(scanText('other.tsx', source, narrow).length, 3)
  assert.equal(scanText(file, source.replace('诊断详情', '帮助'), narrow).length, 3)
  const plain = '<details><summary>Diagnostic details</summary><code>pi_purge_requires_file_grant</code></details>'
  assert.equal(scanText(file, plain, narrow).length, 0)
  assert.equal(scanText(file, '<details><summary title="诊断详情">Help</summary><code>pi_purge_requires_file_grant</code></details>', narrow).length, 1)
})

test('whole-file diagnostic exemption is exact, not directory or sibling matching', () => {
  const allowed = { ...config, diagnosticAllowlist: [{ file: 'diagnostic.tsx', scope: 'file', reason: 'Developer diagnostic page' }] }
  assert.deepEqual(scanText('diagnostic.tsx', '<p>Host</p>', allowed), [])
  assert.equal(scanText('sub/diagnostic.tsx', '<p>Host</p>', allowed).length, 1)
})

test('glossary is sole configuration; reject directory/glob or unreasoned exceptions', () => {
  const markdown = value => '```json\n' + JSON.stringify(value) + '\n```'
  assert.deepEqual(readConfig(markdown(config)), config)
  for (const entry of [
    { file: 'apps/web/src/', scope: 'file', reason: 'x' },
    { file: 'apps/**.tsx', scope: 'file', reason: 'x' },
    { file: '../test.tsx', scope: 'file', reason: 'x' },
    { file: 'test.tsx', scope: 'file' },
    { file: 'test.tsx', scope: 'diagnostic-details', reason: 'x' }
  ]) assert.throws(() => readConfig(markdown({ ...config, diagnosticAllowlist: [entry] })))
  assert.throws(() => readConfig('no config'))
  assert.throws(() => readConfig(markdown({ ...config, forbiddenTerms: [] })))
  const actual = readConfig(readFileSync(new URL('../../../docs/loom/ui-glossary.md', import.meta.url), 'utf8'))
  assert.ok(actual.forbiddenTerms.includes('runtime'))
  assert.ok(actual.forbiddenTerms.includes('导出数据库快照'))
})

test('CLI reporting retains nonzero for deferred hits and prints file:line', () => {
  const output = []
  const findings = [{ file: 'apps/web/src/AdminConsole.tsx', line: 396, term: 'Host', text: 'Host' }]
  assert.equal(reportFindings(findings, line => output.push(line)), 1)
  assert.match(output[0], /^apps\/web\/src\/AdminConsole.tsx:396:/)
  assert.match(output[1], /Deferred\/legacy hits remain failures/)
  assert.equal(reportFindings([], () => {}), 0)
})
