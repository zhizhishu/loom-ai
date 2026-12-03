import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateManifest, scanSecrets, SECRET_MARKERS } from './manifest.mjs'

const here = fileURLToPath(new URL('.', import.meta.url)), commit = 'abc1234', computer = 'loom-b1'
async function fixture(t) {
  const out = await mkdtemp(join(here, '.manifest-test-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  return out
}
async function put(out, name, value) {
  await mkdir(dirname(join(out, name)), { recursive: true })
  await writeFile(join(out, name), value)
}
const gitReceipt = (out, extra = {}) => put(out, 'receipts/git-secret-scan.txt', JSON.stringify({ status: 'pass', exitCode: 1, matchCount: 0, commit, ...extra }))
const result = (caseId, files, extra = {}) => ({ caseId, files, status: 'pass', summary: '<script>not markup</script>', ...extra })

async function tree(out, prefix = '') {
  const files = []
  for (const entry of await readdir(join(out, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...await tree(out, name))
    else files.push(name)
  }
  return files.sort()
}

test('finalizes canonical A04b/A04c cases with preserved IDs and sorted index', async t => {
  const out = await fixture(t)
  await gitReceipt(out)
  for (const caseId of ['A04b', 'A04c']) await put(out, `terminal/${caseId}.log`, 'plain output')
  const generated = await generateManifest({ out, commit, computer, results: [
    result('A04c', ['terminal/A04c.log']), result('A04b', ['terminal/A04b.log'])
  ] })
  assert.equal(generated.exitCode, 0)
  assert.equal(generated.evidenceStatus, 'pass')
  const manifest = JSON.parse(await readFile(generated.manifestPath, 'utf8'))
  assert.deepEqual(manifest.results.map(item => item.caseId), ['A04b', 'A04c'])
  for (const caseId of ['A04b', 'A04c']) {
    assert.deepEqual(manifest.files.find(file => file.path === `terminal/${caseId}.log`).caseIds, [caseId])
  }
  const html = await readFile(generated.indexPath, 'utf8')
  assert.ok(html.includes('A04b · pass'))
  assert.ok(html.includes('A04c · pass'))
  assert.ok(html.indexOf('A04b · pass') < html.indexOf('A04c · pass'))
})

test('hashes every nested file except documented circular exclusions; deterministic case/file ordering', async t => {
  const out = await fixture(t)
  await put(out, 'videos/Z01.mp4', Buffer.from([0, 1, 255, 0]))
  await put(out, 'screens/A01_mobile.png', 'image fixture')
  await put(out, 'receipts/nested/unattributed.bin', 'also evidence')
  await put(out, 'videos/Z01.chapters.txt', '00:00 Z01')
  await gitReceipt(out)
  const results = [result('Z01', ['videos/Z01.mp4', 'videos/Z01.chapters.txt']), result('A01', ['screens/A01_mobile.png'], { simulated: true })]
  const first = await generateManifest({ out, commit, computer, results })
  assert.equal(first.exitCode, 0); assert.equal(first.scan.exitCode, 0)
  const manifest = JSON.parse(await readFile(first.manifestPath, 'utf8'))
  assert.deepEqual(manifest.results.map(item => item.caseId), ['A01', 'Z01'])
  assert.equal(manifest.commit, commit); assert.equal(manifest.computer, computer)
  assert.ok(Number.isFinite(Date.parse(manifest.generatedAt)))
  assert.deepEqual(manifest.hashExclusions, ['manifest.json', 'receipts/secret-scan.txt'])
  const names = manifest.files.map(file => file.path)
  assert.deepEqual(names, (await tree(out)).filter(name => !manifest.hashExclusions.includes(name)))
  for (const entry of manifest.files) {
    const bytes = await readFile(join(out, entry.path))
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(entry.size, bytes.length)
    assert.ok(Number.isFinite(Date.parse(entry.generatedAt)))
  }
  assert.deepEqual(manifest.files.find(file => file.path.endsWith('unattributed.bin')).caseIds, ['GLOBAL'])
  assert.equal(first.scan.filesScanned, (await tree(out)).length)
  const html = await readFile(first.indexPath, 'utf8')
  assert.ok(html.includes('width=device-width'))
  assert.ok(html.indexOf('A01 · pass') < html.indexOf('Z01 · pass'))
  assert.ok(html.includes('SIMULATED / 模拟')); assert.ok(html.includes('<img loading="lazy"'))
  assert.ok(html.includes('href="videos/Z01.mp4"')); assert.ok(!html.includes('<script>'))
  const second = await generateManifest({ out, commit, computer, results: [...results].reverse() })
  const again = JSON.parse(await readFile(second.manifestPath, 'utf8'))
  assert.deepEqual(again.files.map(({ generatedAt, ...file }) => file), manifest.files.map(({ generatedAt, ...file }) => file))
  assert.equal(await readFile(second.indexPath, 'utf8'), html)
})

test('pass, fail, unsupported and unrun remain distinct; no evidence implies no acceptance', async t => {
  const out = await fixture(t)
  await gitReceipt(out)
  const cases = ['pass', 'unsupported', 'unrun', 'fail'].map((status, i) => result(`S0${i}`, [], { status }))
  const mixed = await generateManifest({ out, commit, computer, results: cases })
  assert.equal(mixed.evidenceStatus, 'fail'); assert.equal(mixed.exitCode, 1)
  const html = await readFile(mixed.indexPath, 'utf8')
  for (const status of ['pass', 'unsupported', 'unrun', 'fail']) assert.ok(html.includes(`· ${status}`))
  assert.equal((await generateManifest({ out, commit, computer, results: cases.slice(0, 3) })).evidenceStatus, 'incomplete')
  assert.equal((await generateManifest({ out, commit, computer, results: [] })).evidenceStatus, 'incomplete')
})

test('missing, failed, malformed or wrong-commit Git scan cannot pass', async t => {
  const out = await fixture(t)
  assert.equal((await generateManifest({ out, commit, computer, results: [] })).gitScan, 'fail')
  for (const receipt of [{ exitCode: 0 }, { commit: 'def5678' }, { status: 'fail' }, { matchCount: 1 }]) {
    await gitReceipt(out, receipt)
    const value = await generateManifest({ out, commit, computer, results: [result('S01', [])] })
    assert.equal(value.gitScan, 'fail'); assert.equal(value.exitCode, 1)
  }
  await put(out, 'receipts/git-secret-scan.txt', 'not json')
  assert.equal((await generateManifest({ out, commit, computer, results: [] })).gitScan, 'fail')
})

test('secret scan covers binary chunks, exclusions, nested files and safe existing receipt', async t => {
  const out = await fixture(t)
  const privateValue = 'DO_NOT_PRINT_CREDENTIAL'
  for (const [i, marker] of SECRET_MARKERS.entries()) {
    const bytes = Buffer.concat([Buffer.alloc(65536 - 3, 0), Buffer.from(marker + privateValue), Buffer.from([0, 255])])
    await put(out, `videos/deep/${i}.bin`, bytes)
  }
  await put(out, 'manifest.json', SECRET_MARKERS[0] + privateValue)
  await put(out, 'INDEX.html', SECRET_MARKERS[1] + privateValue)
  await put(out, 'receipts/git-secret-scan.txt', SECRET_MARKERS[2] + privateValue)
  await put(out, 'receipts/secret-scan.txt', SECRET_MARKERS[3] + privateValue)
  const scan = await scanSecrets({ out })
  assert.equal(scan.exitCode, 1); assert.equal(scan.matchCount, 8)
  assert.equal(scan.filesScanned, 8)
  const receipt = await readFile(scan.receiptPath, 'utf8')
  for (const secret of [...SECRET_MARKERS, privateValue]) {
    assert.ok(!receipt.includes(secret)); assert.ok(!JSON.stringify(scan).includes(secret))
  }
})

test('secret filenames fail without disclosing names in findings', async t => {
  const out = await fixture(t), name = SECRET_MARKERS[0] + 'sensitive-name'
  await put(out, name, 'safe content')
  const scan = await scanSecrets({ out })
  assert.equal(scan.exitCode, 1)
  assert.ok(!JSON.stringify(scan.findings).includes(name))
})

test('clean final scan includes generated manifest and both receipts', async t => {
  const out = await fixture(t)
  await gitReceipt(out)
  await put(out, 'terminal/S01.log', 'plain output')
  const value = await generateManifest({ out, commit, computer, results: [result('S01', ['terminal/S01.log'])] })
  assert.equal(value.scan.matchCount, 0); assert.equal(value.scan.filesScanned, 5)
  assert.equal((await scanSecrets({ out })).exitCode, 0)
})

test('does not silently skip secret-containing evidence or convert scan failure into pass', async t => {
  const out = await fixture(t)
  await gitReceipt(out)
  await put(out, 'receipts/unlisted.txt', SECRET_MARKERS[0] + 'fixture-only')
  const value = await generateManifest({ out, commit, computer, results: [result('S01', [])] })
  assert.equal(value.evidenceStatus, 'fail'); assert.equal(value.scan.exitCode, 1)
})

test('symlink escape fails scan and manifest without reading outside evidence', async t => {
  const out = await fixture(t)
  await symlink(here, join(out, 'escape'), 'junction')
  const scan = await scanSecrets({ out })
  assert.equal(scan.exitCode, 1); assert.ok(scan.errors.length)
  await assert.rejects(generateManifest({ out, commit, computer, results: [] }), /symlink/)
})

test('refuses symlink destinations without overwriting target', async t => {
  const out = await fixture(t)
  await put(out, 'target.txt', 'unchanged')
  await symlink(join(out, 'target.txt'), join(out, 'INDEX.html'), 'file')
  await assert.rejects(generateManifest({ out, commit, computer, results: [] }), /symlink/)
  assert.equal(await readFile(join(out, 'target.txt'), 'utf8'), 'unchanged')
})

test('validates case identities, statuses and evidence-relative paths', async t => {
  const out = await fixture(t)
  for (const results of [
    [result('S01', ['../escape'])], [result('S01', ['/absolute'])], [result('S01', ['C:\\escape'])],
    [result('S01', ['missing.txt'])], [result('S01', [], { status: 'skipped' })],
    [result('S01', []), result('S01', [])], [result('../S01', [])],
    [result('S01', [], { summary: SECRET_MARKERS[0] + 'fixture' })]
  ]) await assert.rejects(generateManifest({ out, commit, computer, results }))
})
