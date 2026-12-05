import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateManifest, scanSecrets, SECRET_MARKERS } from './manifest.mjs'
import { registry } from './run-all.mjs'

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
  assert.equal(scan.exitCode, 0); assert.equal(scan.status, 'review'); assert.equal(scan.matchCount, 8)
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
  assert.equal(scan.exitCode, 0)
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
  assert.equal(value.evidenceStatus, 'pass'); assert.equal(value.scan.exitCode, 0); assert.equal(value.scan.status, 'review')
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
  await gitReceipt(out)
  for (const results of [
    [result('S01', ['../escape'])], [result('S01', ['/absolute'])], [result('S01', ['C:\\escape'])],
    [result('S01', ['missing.txt'])], [result('S01', [], { status: 'skipped' })],
    [result('S01', []), result('S01', [])], [result('../S01', [])]
  ]) await assert.rejects(generateManifest({ out, commit, computer, results }))
  // Marker-shaped metadata is redacted in place: the manifest JSON must survive (never be
  // rejected/destroyed), and the final scan still attests to the redacted file.
  const redacted = await generateManifest({ out, commit, computer, results: [result('S01', [], { summary: SECRET_MARKERS[0] + 'fixture' })] })
  assert.equal(redacted.exitCode, 0)
  const manifestText = await readFile(join(out, 'manifest.json'), 'utf8')
  assert.ok(manifestText.includes(SECRET_MARKERS[0]), 'marker-shaped metadata is retained, not rejected')
  assert.equal(redacted.scan.status, 'review')
})

// API/data-path only: proves the existing two-pass finalization merges an already
// copied 109-case Linux tree with 9 external iOS results. It never claims real
// screenshots, real videos or real acceptance.
test('merges an existing 109-case Linux tree with 9 external iOS results into one 118-card manifest', async t => {
  const out = await fixture(t)
  const ids = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(2, '0')}`)
  const canonical109 = [
    ...ids('S', 5), ...ids('G', 1), ...ids('R', 12), ...ids('W', 18), ...ids('X', 4),
    ...ids('A', 15), 'A04b', 'A04c', ...ids('M', 12), ...ids('L', 13), ...ids('C', 12), ...ids('U', 4), ...ids('V', 9), 'U20', 'U21'
  ]
  const ios9 = ids('I', 9), all118 = [...canonical109, ...ios9]
  assert.equal(canonical109.length, 109); assert.equal(all118.length, 118)
  assert.deepEqual([...canonical109].sort(), Object.keys(registry).sort())
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 1)])
  // The C detached-flow video starts at C04 (C05 is recorded outside the C04..C09 span).
  const videos = [['R01', 'R_four-runtimes'], ['W01', 'W_full-flow'], ['M01', 'M_memory'], ['C04', 'C_detached'], ['I01', 'I_flow']]
  const media = new Map(videos.map(([caseId, name]) => [caseId, [`videos/${name}.mp4`, `videos/${name}.chapters.txt`]]))
  const pages = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']
  // iOS viewport is iphone per the acceptance text, every other capture is desktop.
  // W09 additionally needs before/after-desktop/after-mobile; U02 all seven pages
  // before/after. Only these two cases deviate from the one-shot-per-case rule.
  const screensFor = caseId => caseId === 'W09'
    ? ['before_desktop', 'after_desktop', 'after_mobile'].map(view => `screens/W09_fixture_${view}.png`)
    : caseId === 'U02'
      ? pages.flatMap(page => ['before', 'after'].map(stage => `screens/U02_fixture_${page}_${stage}_desktop.png`))
      : [`screens/${caseId}_fixture_${caseId.startsWith('I') ? 'iphone' : 'desktop'}.png`]
  // Single source of truth for each case's files, so no fixture is written twice.
  const filesFor = caseId => [...screensFor(caseId), ...(media.get(caseId) ?? []),
    ...(caseId === 'I01' ? ['receipts/I-sim-runtime.txt'] : [])]
  await gitReceipt(out)
  // I-sim-runtime is referenced before it is copied: the existing API must refuse it.
  await assert.rejects(generateManifest({ out, commit, computer,
    results: [result('I01', ['receipts/I-sim-runtime.txt'])] }), /missing or reserved/)
  // Byte fixtures only: the mp4 is deliberately not a real coded recording.
  const fixtureBytes = (caseId, file) => file.endsWith('.mp4') ? Buffer.from('mp4 fixture bytes; codec not asserted')
    : file.endsWith('.chapters.txt') ? `00:00 ${caseId}`
      : file.endsWith('.txt') ? 'Simulated iOS 9 runtime identity placeholder; not real provenance\n' : png
  for (const caseId of all118) for (const file of filesFor(caseId)) await put(out, file, fixtureBytes(caseId, file))
  const linux109 = canonical109.map(caseId => result(caseId, filesFor(caseId)))
  const first = await generateManifest({ out, commit, computer, results: linux109 })
  assert.equal(first.exitCode, 0); assert.equal(first.evidenceStatus, 'pass')
  assert.equal(first.gitScan, 'pass'); assert.equal(first.scan.exitCode, 0); assert.equal(first.scan.matchCount, 0)
  const prior = JSON.parse(await readFile(first.manifestPath, 'utf8'))
  assert.deepEqual(prior.results.map(item => item.caseId), [...canonical109].sort())
  assert.deepEqual(prior.files.filter(file => file.caseIds[0] !== 'GLOBAL').map(file => file.path), [...canonical109].flatMap(filesFor).sort())
  // The 9 iOS screenshots already sit in the same out from the first pass and stay
  // unattributed (GLOBAL) until the external results arrive.
  assert.equal(prior.files.filter(file => file.caseIds[0] === 'GLOBAL' && file.path.startsWith('screens/I')).length, 9)
  const external = ios9.map(caseId => result(caseId, filesFor(caseId), { simulated: true }))
  const merged = await generateManifest({ out, commit, computer, results: [...prior.results, ...external] })
  assert.equal(merged.exitCode, 0); assert.equal(merged.evidenceStatus, 'pass')
  assert.equal(merged.gitScan, 'pass'); assert.equal(merged.scan.exitCode, 0); assert.equal(merged.scan.matchCount, 0)
  const manifest = JSON.parse(await readFile(merged.manifestPath, 'utf8'))
  // One `computer` for both trees is an existing API limitation, not provenance:
  // the caller must confirm the MAC and Linux runs are the same commit and attach a
  // real provenance receipt. This test does not widen the API to express that.
  assert.ok(Date.parse(manifest.generatedAt) >= Date.parse(prior.generatedAt))
  assert.equal(manifest.results.length, 118)
  assert.deepEqual(manifest.results.map(item => item.caseId), [...all118].sort())
  assert.deepEqual(new Set(manifest.results.map(item => item.caseId)), new Set(all118))
  // The Linux 109 are carried over unchanged; only the external 9 are simulated.
  assert.deepEqual(manifest.results.filter(item => !item.caseId.startsWith('I')), prior.results)
  assert.deepEqual(manifest.results.filter(item => item.caseId.startsWith('I')).map(item => item.simulated), ios9.map(() => true))
  const html = await readFile(merged.indexPath, 'utf8')
  for (const caseId of all118) assert.ok(html.includes(`<h2>${caseId} · pass`))
  assert.equal(html.split('<section>').length - 1, 118)
  for (const caseId of ios9) assert.ok(html.includes(`<h2>${caseId} · pass · SIMULATED / 模拟</h2>`))
  for (const [caseId] of videos) {
    for (const file of media.get(caseId)) assert.ok(html.includes(`href="${file}"`))
  }
  assert.ok(html.includes('href="receipts/I-sim-runtime.txt"'))
  // W09 and U02 multi-capture sets still render as images, not just text links.
  for (const caseId of ['W09', 'U02']) {
    for (const file of screensFor(caseId)) assert.ok(html.includes(`<img loading="lazy" alt="${caseId}" src="${file}">`))
  }
  assert.ok(!html.includes('screens/I01_fixture_desktop'))
  assert.ok(html.includes('width=device-width'))
  assert.ok(html.includes('img{display:block;max-width:100%'))
  assert.ok(html.includes('<img loading="lazy"'))
  const hashed = new Map(manifest.files.map(file => [file.path, file]))
  const iosPaths = ios9.flatMap(caseId => filesFor(caseId).map(path => [path, caseId]))
  for (const [path, caseId] of iosPaths) {
    const entry = hashed.get(path)
    assert.ok(entry, `missing hash for ${path}`)
    assert.deepEqual(entry.caseIds, [caseId])
  }
  // Arbitrary five of the iOS paths, re-hashed here independently of the manifest.
  for (const path of ['screens/I01_fixture_iphone.png', 'screens/I09_fixture_iphone.png', 'videos/I_flow.mp4', 'videos/I_flow.chapters.txt', 'receipts/I-sim-runtime.txt']) {
    const bytes = await readFile(join(out, path))
    const entry = hashed.get(path)
    assert.ok(entry, `missing hash for ${path}`)
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(entry.size, bytes.length)
  }
})
