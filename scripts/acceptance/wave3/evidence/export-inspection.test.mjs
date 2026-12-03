import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { inspectExport, BUSINESS_TABLES, exportFormat } from './export-inspection.mjs'

const bundle = () => ({ files: [{ path: 'camp-files/a.txt', inlineBase64: Buffer.from('safe').toString('base64') }, { path: 'attachments/1/a.txt' }], sqlite: { tables: BUSINESS_TABLES.map(table => ({ table, rows: table === 'camp' ? [{ title: '验收房间 A', userId: 'user-a-1' }] : [] })) } })
async function fixture(t, data = bundle()) {
  const root = await mkdtemp(fileURLToPath(new URL('./.export-test-', import.meta.url)))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'a.export.json.gz'), raw = JSON.stringify(data), calls = []
  await writeFile(path, gzipSync(raw))
  const c = { secrets: ['test-private-value'], terminalCommand: async (...args) => calls.push(args), exec: async (command, args, options) => {
    calls.push([command, args, options])
    return { code: 0, stdout: command === 'gunzip' ? raw : 'true\n' }
  } }
  return { c, path, calls }
}
test('gzip export uses gzip -t, real gunzip-to-jq terminal pipeline, strict built-in jq and no ZIP configuration', async t => {
  const { c, path, calls } = await fixture(t)
  const result = await inspectExport(c, path)
  assert.equal(result.format, 'gzip'); assert.equal(result.business.length, 9)
  assert.deepEqual(result.roots, ['attachments', 'camp-files'])
  assert.deepEqual(calls[0], ['gzip', ['-t', path], 'GZIP-TEST'])
  assert.ok(calls.some(([command, args]) => command === '/bin/sh' && args[1].includes(' | jq -e ')))
  assert.ok(calls.some(([command, args]) => command === 'jq' && args[1].includes('memory_revision')))
})
for (const kind of ['one-root', 'third-root', 'unsafe-path', 'eight-tables', 'tenth-table', 'missing-title', 'plain-secret', 'base64-secret']) {
  test(`gzip strict rejection: ${kind}`, async t => {
    const data = bundle()
    if (kind === 'one-root') data.files.pop()
    if (kind === 'third-root') data.files.push({ path: 'core/db' })
    if (kind === 'unsafe-path') data.files[0].path = 'camp-files/../escape'
    if (kind === 'eight-tables') data.sqlite.tables.pop()
    if (kind === 'tenth-table') data.sqlite.tables.push({ table: 'web_auth', rows: [] })
    if (kind === 'missing-title') data.sqlite.tables[0].rows = []
    if (kind === 'plain-secret') data.note = 'test-private-value'
    if (kind === 'base64-secret') data.files[0].inlineBase64 = Buffer.from('test-private-value').toString('base64')
    const { c, path } = await fixture(t, data)
    await assert.rejects(inspectExport(c, path))
  })
}
for (const tool of ['gunzip', 'jq']) test(`gzip fails closed on ${tool} error`, async t => {
  const { c, path } = await fixture(t), run = c.exec
  c.exec = (command, ...args) => command === tool ? { code: 1, stdout: '' } : run(command, ...args)
  await assert.rejects(inspectExport(c, path))
})
test('ZIP cannot hide a top-level file outside its two business roots', async t => {
  const {c,path} = await fixture(t)
  await writeFile(path,Buffer.from([0x50,0x4b,3,4]))
  c.exec = async () => ({code:0,stdout:'camp-files/a.json\nattachments/b.txt\nstray.txt\n'})
  await assert.rejects(inspectExport(c,path,{entry:'camp-files/a.json',jqFilter:'.'}), /outside the two business file roots/)
})

test('format detection accepts gzip and ZIP, refuses unknown payload', () => {
  assert.equal(exportFormat(Buffer.from([0x1f, 0x8b])), 'gzip')
  assert.equal(exportFormat(Buffer.from([0x50, 0x4b])), 'zip')
  assert.throws(() => exportFormat(Buffer.from('not export')))
})
