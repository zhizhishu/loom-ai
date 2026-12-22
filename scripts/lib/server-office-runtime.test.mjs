import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stageOfficeRuntime } from './server-office-runtime.mjs'
import { discoverSkillDirectories, validateSkillDirectory } from './skill-authoring.mjs'

const root = resolve(import.meta.dirname, '../..')
test('staged Office CLI runs outside the checkout, without pnpm or ambient packages', { timeout: 240000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-office-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }))
  const release = join(dir, 'release'), work = join(dir, 'workspace')
  mkdirSync(work)
  const { cliPath, packageCount } = stageOfficeRuntime(root, release)
  const from = createRequire(cliPath)
  t.diagnostic('Staged ' + packageCount + ' package directories with Node ' + process.versions.node)
  assert.ok(packageCount > 4)
  for (const name of ['exceljs','docx','pptxgenjs','pdf-lib']) assert.ok(from.resolve(name).startsWith(release))
  assert.equal(existsSync(join(release, 'node_modules', '.pnpm')), false)
  const pending = [release]
  while (pending.length) {
    const dir = pending.pop()
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      assert.ok(e.isFile() || e.isDirectory(), 'links must not be shipped')
      if (e.isDirectory()) pending.push(join(dir, e.name))
    }
  }
  const cli = (...args) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: work, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }, encoding: 'utf8', shell: false, timeout: 60000 })
  const generate = (ext, data) => {
    const spec = ext + '.json', out = 'result.' + ext
    writeFileSync(join(work, spec), JSON.stringify({ title: 'Quarterly progress', ...data }))
    const run = cli('create', spec, out)
    assert.equal(run.status, 0, run.stderr)
    const bytes = readFileSync(join(work, out))
    assert.ok(bytes.length > 256)
    assert.equal(ext === 'pdf' ? bytes.subarray(0,5).toString() : bytes.subarray(0,4).toString('hex'), ext === 'pdf' ? '%PDF-' : '504b0304')
    return bytes
  }
  const zip = createRequire(from.resolve('exceljs'))('jszip')
  await t.test('resolves both installed versions of a same-name dependency in the staged release', () => {
    const original = createRequire(join(root,'package.json'))
    function version(r, parent) {
      const local = createRequire(r.resolve(parent))
      for (const nodePath of local.resolve.paths('__lookup__')) {
        const manifest = join(nodePath, '@types', 'node', 'package.json')
        if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, 'utf8')).version
      }
      assert.fail('Missing @types/node from ' + parent)
    }
    for (const name of ['docx','pptxgenjs']) assert.equal(version(from, name), version(original, name))
    assert.notEqual(version(from,'docx'), version(from,'pptxgenjs'))
  })
  await t.test('XLSX preserves typed values, header, frozen row, and editable formula', async () => {
    const data = generate('xlsx', { sheets: [{ name: 'Ledger', columns: [{ header: 'Item' }, { header: 'Units', numFmt: '#,##0' }],
      rows: [['Q1', 12], ['Q2', 15], ['Total', { formula: 'SUM(B2:B3)' }], ['Literal', '=1+1']] }] })
    const book = new (from('exceljs').Workbook)()
    await book.xlsx.load(data)
    const sheet = book.getWorksheet('Ledger')
    assert.equal(sheet.getCell('B2').value, 12); assert.equal(sheet.getCell('B4').formula, 'SUM(B2:B3)')
    assert.equal(sheet.getCell('B5').value, '=1+1'); assert.equal(sheet.getRow(1).getCell(1).font.bold, true)
    assert.equal(sheet.views[0].ySplit, 1); assert.equal(sheet.getCell('B2').numFmt, '#,##0')
  })
  await t.test('DOCX contains a real table, outline heading, and East Asian text', async () => {
    const data = generate('docx', { sections: [{ heading: '进度', paragraphs: ['晴天'], table: [['Week', 'Units'], ['W1', '12']] }] })
    const xml = await (await zip.loadAsync(data)).file('word/document.xml').async('string')
    assert.match(xml, /<w:tbl>/); assert.match(xml, /晴天/); assert.match(xml, /w:eastAsia="Noto Sans CJK SC"/)
  })
  await t.test('PPTX contains two 16:9 slides with editable claim and metric', async () => {
    const data = generate('pptx', { slides: [{ title: 'First', metric: '27', metricLabel: 'units', points: ['12 in Q1'] }, { title: 'Second', points: ['15 in Q2'] }] })
    const z = await zip.loadAsync(data)
    assert.match(await z.file('ppt/slides/slide1.xml').async('string'), />27</)
    assert.match(await z.file('ppt/slides/slide2.xml').async('string'), /15 in Q2/)
    const p = await z.file('ppt/presentation.xml').async('string')
    assert.match(p, /cx="12192000" cy="6858000"/)
  })
  await t.test('PDF reopens with two pages and the source title', async () => {
    const data = generate('pdf', { pages: [{ heading: 'Summary', lines: ['First page'] }, { heading: 'Notes', lines: ['Second page'] }] })
    const doc = await from('pdf-lib').PDFDocument.load(data)
    assert.equal(doc.getPageCount(), 2); assert.equal(doc.getTitle(), 'Quarterly progress')
  })
  await t.test('native private conversion, formula cache and page PNG on a provisioned Linux runner',
    { skip: process.platform !== 'linux' || !existsSync('/usr/bin/soffice') || !existsSync('/usr/bin/pdftoppm') }, async () => {
      const recalc = cli('recalculate','result.xlsx','recalculated.xlsx')
      assert.equal(recalc.status, 0, recalc.stderr)
      const book = new (from('exceljs').Workbook)()
      await book.xlsx.readFile(join(work,'recalculated.xlsx'))
      assert.equal(book.getWorksheet('Ledger').getCell('B4').result, 27)
      const render = cli('render','result.docx','proof','1')
      assert.equal(render.status, 0, render.stderr)
      const pngs = readdirSync(join(work,'proof')).filter(n => n.endsWith('.png'))
      assert.equal(pngs.length, 1)
      assert.equal(readFileSync(join(work,'proof',pngs[0])).subarray(0,8).toString('hex'), '89504e470d0a1a0a')
      writeFileSync(join(work,'cjk.json'), JSON.stringify({ title:'简报', pages:[{ heading:'本周', lines:['晴天'] }] }))
      const cjk = cli('create','cjk.json','cjk.pdf')
      assert.equal(cjk.status, 0, cjk.stderr)
      assert.equal((await from('pdf-lib').PDFDocument.load(readFileSync(join(work,'cjk.pdf')))).getPageCount(), 1)
    })
  await t.test('preserves existing output; never writes outside the workspace', () => {
    const path = join(work, 'result.pdf'), before = readFileSync(path)
    assert.notEqual(cli('create','pdf.json','result.pdf').status, 0)
    assert.deepEqual(readFileSync(path), before)
    assert.notEqual(cli('create','pdf.json','../outside.pdf').status, 0)
    assert.equal(existsSync(join(dir,'outside.pdf')), false)
  })
  await t.test('rejects malformed input and out-of-range rendering without partial output', () => {
    writeFileSync(join(work,'bad.json'), JSON.stringify({ title: 'Bad', sheets: [{ name: 'X', columns: [{ header: 'N' }], rows: [[{ formula: 'UNKNOWN(1)' }]] }] }))
    assert.notEqual(cli('create','bad.json','bad.xlsx').status, 0)
    assert.equal(existsSync(join(work,'bad.xlsx')), false)
    assert.notEqual(cli('render','result.pdf','images','0','3').status, 0)
    assert.equal(existsSync(join(work,'images')), false)
  })
})

test('all shipped skill bundles pass the same authoring rules as skills:check', async t => {
  const dirs = await discoverSkillDirectories(join(root,'skills'))
  t.diagnostic('Validated ' + dirs.length + ' bundled skills')
  assert.ok(dirs.includes(join(root,'skills','office-pdf')))
  for (const dir of dirs) {
    assert.deepEqual(await validateSkillDirectory(dir), [], dir)
  }
})
