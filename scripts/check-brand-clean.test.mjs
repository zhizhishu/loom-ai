import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  BRAND_TOKENS,
  CATEGORIES,
  isExcludedPath,
  loadTrackedPaths,
  main,
  scanRepository,
  validateAllowlist
} from './check-brand-clean.mjs'

// Fixture text is derived from the guard's decoded vocabulary so this file stays
// clean under its own raw scan; the first test proves the decoding is right.
const NL = String.fromCharCode(10)

const WORD = Object.freeze({
  primary: BRAND_TOKENS[0],
  second: BRAND_TOKENS[1],
  third: BRAND_TOKENS[2],
  fourth: BRAND_TOKENS[3]
})

function makeRepo(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brand-clean-'))
  const written = []
  const write = (relativePath, content) => {
    const absolute = join(root, relativePath)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
    written.push(relativePath)
    return relativePath
  }
  for (const [relativePath, content] of Object.entries(files)) write(relativePath, content)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, write, tracked: [...written] }
}

function makeEntry(overrides = {}) {
  return {
    path: 'docs/note.md',
    exactText: WORD.primary,
    expectedCount: 1,
    category: 'upstream_attribution',
    reason: 'Upstream MIT attribution kept verbatim.',
    sourceRef: 'PLAN_2C_RENAME_MAP.md section 4 (P)',
    ...overrides
  }
}

function scan({ root, tracked, entries = [], scope = null }) {
  const validation = validateAllowlist({ document: { version: 1, entries }, trackedPaths: tracked, root })
  if (validation.problems.length > 0) return { problems: validation.problems }
  return {
    result: scanRepository({ root, trackedPaths: tracked, allowlist: { entries: validation.entries }, scope })
  }
}

function runCli(argv, { root, tracked, entries = [], pathsFile = null }) {
  const stdout = []
  const stderr = []
  const code = main(argv, {
    root,
    trackedPaths: tracked,
    allowlistDocument: { version: 1, entries },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...(pathsFile ? { allowlistPath: pathsFile } : {})
  })
  return { code, stdout, stderr }
}

test('brand vocabulary decodes to the four retired words', () => {
  const expected = [
    [114, 111, 118, 97, 105],
    [114, 118, 99, 97, 109, 112],
    [108, 117, 109, 101, 110],
    [104, 111, 114, 105, 122, 111, 110, 119, 97, 114, 100]
  ]
  assert.deepEqual(BRAND_TOKENS.map((token) => [...token].map((character) => character.charCodeAt(0))), expected)
  assert.deepEqual([...CATEGORIES].sort(), [
    'guard_self_test',
    'immutable_source_evidence',
    'third_party_standard',
    'upstream_attribution'
  ])
})

test('content match is case-insensitive for every retired word', (t) => {
  const repo = makeRepo(t, {
    'docs/mixed.md': [
      `${WORD.primary.toUpperCase()} appears upper-cased.`,
      `${WORD.primary[0].toUpperCase()}${WORD.primary.slice(1)} appears title-cased.`,
      `${WORD.second.toUpperCase()} appears upper-cased.`,
      `${WORD.third} and ${WORD.fourth.toUpperCase()} appear in one line.`
    ].join('\n')
  })
  const { result } = scan({ root: repo.root, tracked: repo.tracked })
  assert.equal(result.ok, false)
  assert.equal(result.productResidual.length, 1)
  assert.equal(result.productResidual[0].count, 5)
  assert.equal(result.productResidual[0].samples.length, 3, 'samples are capped but the count is not')
  assert.deepEqual(result.productResidual[0].samples.map((sample) => sample.line), [1, 2, 3])
})

test('a retired name in a tracked path is a finding that no entry can waive', (t) => {
  const legacyPath = `docs/legacy/${WORD.primary}-architecture.md`
  const repo = makeRepo(t, { [legacyPath]: `The file still says ${WORD.primary}.\n` })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: legacyPath, expectedCount: 1 })]
  })
  assert.equal(result.problems.length, 0)
  assert.deepEqual(result.pathResidual, [legacyPath])
  assert.equal(result.productResidual.length, 0)
  assert.equal(result.ok, false)
})

test('an allowed span covers exactly its occurrences and reports category stats', (t) => {
  const repo = makeRepo(t, {
    'legal/NOTICE.md': `NOTICE: original work prepared for ${WORD.primary}.\n`,
    'docs/notes.md': 'Nothing to see here.\n'
  })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/NOTICE.md', category: 'upstream_attribution' })]
  })
  assert.equal(result.ok, true)
  assert.equal(result.productResidual.length, 0)
  assert.equal(result.allowlist.allowedOccurrences, 1)
  assert.deepEqual(result.allowlist.categories.upstream_attribution, { entries: 1, occurrences: 1, files: 1 })
  assert.deepEqual(result.allowlist.categories.guard_self_test, { entries: 0, occurrences: 0, files: 0 })
})

test('guard_self_test entries are supported and counted separately', (t) => {
  const repo = makeRepo(t, { 'scripts/check-brand-clean.mjs': `const tokens = ['${WORD.primary}']
` })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'scripts/check-brand-clean.mjs', category: 'guard_self_test' })]
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.allowlist.categories.guard_self_test, { entries: 1, occurrences: 1, files: 1 })
  assert.deepEqual(result.allowlist.categories.upstream_attribution, { entries: 0, occurrences: 0, files: 0 })
})

test('an injected product word inside an allowlisted file trips the exact count', (t) => {
  const repo = makeRepo(t, {
    'legal/NOTICE.md': `NOTICE: original work prepared for ${WORD.primary}.\nProduct text: ${WORD.primary} pipeline.\n`
  })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/NOTICE.md', expectedCount: 1 })]
  })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /count drifted/u)
})

test('a product sentence next to an allowed span is unexempted residue', (t) => {
  const repo = makeRepo(t, {
    'legal/NOTICE.md': `Copyright (c) 2026 ${WORD.primary}-ai contributors\nShip the ${WORD.primary} widget today.\n`
  })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/NOTICE.md', exactText: `Copyright (c) 2026 ${WORD.primary}-ai contributors` })]
  })
  assert.equal(result.ok, false)
  assert.equal(result.productResidual[0].count, 1)
  assert.equal(result.productResidual[0].samples[0].line, 2)
})

test('the original author line cannot be replaced by the new brand', (t) => {
  const copyright = `Copyright (c) 2026 ${WORD.primary}-ai contributors`
  const repo = makeRepo(t, { LICENSE: `${copyright}\n\nPermission is hereby granted...\n` })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'LICENSE', exactText: copyright })]
  })
  assert.equal(result.ok, true)

  repo.write('LICENSE', 'Copyright (c) 2026 LOOM contributors\n\nPermission is hereby granted...\n')
  const rewritten = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'LICENSE', exactText: copyright })]
  })
  assert.equal(rewritten.result.ok, false)
  assert.match(rewritten.result.problems.join('\n'), /expired/u)
})

test('exactText matching is case-sensitive so the stored spelling is pinned', (t) => {
  const repo = makeRepo(t, { 'legal/NOTICE.md': `Prepared for ${WORD.primary}.${NL}` })
  const otherCase = `${WORD.primary[0].toUpperCase()}${WORD.primary.slice(1)}`
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/NOTICE.md', exactText: otherCase })]
  })
  assert.equal(result.ok, false)
  assert.match(result.problems.join(NL), /expired/u)
  assert.equal(result.productResidual[0].count, 1)
})

test('mutating the original author spelling expires the allowance', (t) => {
  const copyright = `Copyright (c) 2026 ${WORD.primary}-ai contributors`
  const repo = makeRepo(t, { LICENSE: `${copyright}${NL}` })
  const entry = makeEntry({ path: 'LICENSE', exactText: copyright })
  assert.equal(scan({ root: repo.root, tracked: repo.tracked, entries: [entry] }).result.ok, true)

  const mutated = `Copyright (c) 2026 ${WORD.primary[0].toUpperCase()}${WORD.primary.slice(1)}-ai contributors`
  repo.write('LICENSE', `${mutated}${NL}`)
  const after = scan({ root: repo.root, tracked: repo.tracked, entries: [entry] })
  assert.equal(after.result.ok, false)
  assert.match(after.result.problems.join(NL), /expired/u, 'the author line must not survive a spelling change')
})

test('tracked symlinks are refused instead of followed or allowlisted', (t) => {
  const repo = makeRepo(t, { 'docs/note.md': `clean${NL}` })
  const outside = mkdtempSync(join(tmpdir(), 'brand-clean-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'outside.md'), `${WORD.primary} lives outside the root${NL}`)
  try {
    symlinkSync(join(outside, 'outside.md'), join(repo.root, 'docs/outside-link.md'), 'file')
  } catch (error) {
    t.skip(`symlink creation unsupported here: ${error.code}`)
    return
  }
  repo.tracked.push('docs/outside-link.md')
  const { result } = scan({ root: repo.root, tracked: repo.tracked })
  assert.equal(result.ok, false)
  assert.match(result.problems.join(NL), /symlink or non-regular file is not followed/u)
  assert.equal(result.productResidual.length, 0, 'the link target must never be read')

  const withEntry = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'docs/outside-link.md' })]
  })
  assert.match(withEntry.problems.join(NL), /symlink; symlinks are never followed/u)
})

test('an expired entry (zero occurrences) fails loudly', (t) => {
  const repo = makeRepo(t, { 'legal/NOTICE.md': 'The source text was cleaned up.\n' })
  const { result } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/NOTICE.md', expectedCount: 2 })]
  })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /expired/u)
})

test('an entry for a missing or untracked file fails validation', (t) => {
  const repo = makeRepo(t, { 'docs/note.md': 'clean\n' })
  const { problems } = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/gone.md' })]
  })
  assert.match(problems.join('\n'), /not a tracked file/u)

  const untracked = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'docs/unstaged.md' })]
  })
  assert.match(untracked.problems.join('\n'), /not a tracked file/u)
})

test('digest pinning accepts the exact bytes and rejects drift', (t) => {
  const repo = makeRepo(t, { 'qualification/evidence.json': `{"product":"${WORD.primary}","run":1}` })
  const bytes = Buffer.from(`{"product":"${WORD.primary}","run":1}`)
  const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`

  const pinned = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({
      path: 'qualification/evidence.json',
      category: 'immutable_source_evidence',
      optionalContentSha256: sha256
    })]
  })
  assert.equal(pinned.result.ok, true)

  const drifted = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({
      path: 'qualification/evidence.json',
      category: 'immutable_source_evidence',
      optionalContentSha256: `sha256:${'0'.repeat(64)}`
    })]
  })
  assert.match(drifted.problems.join('\n'), /digest drifted/u)
})

test('allowlist rejects glob, directory, absolute, line-number and unknown-field shapes', (t) => {
  const repo = makeRepo(t, {
    'legal/NOTICE.md': `${WORD.primary}\n`,
    'docs/note.md': `${WORD.primary}\n`
  })
  const invalid = [
    makeEntry({ path: 'legal/**' }),
    makeEntry({ path: 'legal/' }),
    makeEntry({ path: 'C:/legal/NOTICE.md' }),
    makeEntry({ path: 'legal\\NOTICE.md' }),
    makeEntry({ path: 'legal/NOTICE.md', line: 3 }),
    makeEntry({ path: 'legal/NOTICE.md', selector: 'line:3' }),
    makeEntry({ path: 'legal/NOTICE.md', category: 'product_residual' }),
    makeEntry({ path: 'legal/NOTICE.md', expectedCount: 0 }),
    makeEntry({ path: 'legal/NOTICE.md', exactText: 'MIT License' }),
    makeEntry({ path: 'legal/NOTICE.md', exactText: `${WORD.primary}\nsecond line` }),
    { path: 'legal/NOTICE.md', exactText: WORD.primary, expectedCount: 1, category: 'upstream_attribution', sourceRef: 'x' }
  ]
  const { problems } = scan({ root: repo.root, tracked: repo.tracked, entries: invalid })
  const joined = problems.join('\n')
  assert.match(joined, /glob\/wildcard/u)
  assert.match(joined, /must name a file, not a directory/u)
  assert.match(joined, /repository-relative/u)
  assert.match(joined, /unknown field\(s\) line/u)
  assert.match(joined, /unknown field\(s\) selector/u)
  assert.match(joined, /unknown category/u)
  assert.match(joined, /expectedCount must be a positive integer/u)
  assert.match(joined, /must contain the brand token/u)
  assert.match(joined, /one line/u)
  assert.match(joined, /missing required field\(s\) reason/u)
  assert.ok(problems.length >= 11, `expected a problem per malformed entry, got ${problems.length}`)
})

test('duplicate and overlapping entries are rejected', (t) => {
  const repo = makeRepo(t, { 'docs/note.md': `${WORD.primary}-ai one line\n` })
  const duplicate = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry(), makeEntry()]
  })
  assert.match(duplicate.problems.join('\n'), /duplicate of entry/u)

  const overlap = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [
      makeEntry({ exactText: WORD.primary, expectedCount: 1 }),
      makeEntry({ exactText: `${WORD.primary}-ai`, expectedCount: 1 })
    ]
  })
  assert.match(overlap.result.problems.join('\n'), /overlap/u)
})

test('allowlist metadata cannot carry retired words', (t) => {
  const repo = makeRepo(t, { 'docs/note.md': `${WORD.primary}\n` })
  const viaReason = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ reason: `Kept because ${WORD.primary} owns the copyright.` })]
  })
  assert.match(viaReason.problems.join('\n'), /reason\/sourceRef metadata must stay token-free/u)

  const viaSourceRef = scan({
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ sourceRef: `docs/${WORD.primary}-plan.md` })]
  })
  assert.match(viaSourceRef.problems.join('\n'), /reason\/sourceRef metadata must stay token-free/u)
})

test('policy exclusions are never read and reference/UPSTREAMS.md still is', (t) => {
  const token = WORD.primary
  const repo = makeRepo(t, {
    'docs/loom/archive/old.md': token,
    'archive/old.md': token,
    'nested/archive/old.md': token,
    'Cargo.lock': token,
    'pnpm-lock.yaml': token,
    'apps/mobile/package-lock.json': token,
    '.env.loom-local': token,
    'reference/mirror/README.md': token,
    'a/b/node_modules/pkg/index.js': token,
    'node_modules/pkg/index.js': token,
    '_artifacts/run/log.txt': token,
    '_worktrees/w/file.txt': token,
    '_secrets/key.txt': token,
    'reference/UPSTREAMS.md': `upstream ${token}-ai snapshot\n`,
    'docs/kept.md': 'clean\n'
  })
  const { result } = scan({ root: repo.root, tracked: repo.tracked, entries: [makeEntry({ path: 'reference/UPSTREAMS.md' })] })
  assert.equal(result.ok, true)
  assert.equal(result.scannedFiles, 2)
  assert.equal(result.excludedFiles, 13)
  assert.deepEqual(result.pathResidual, [])
})

test('the allowlist file has no self-exemption', (t) => {
  const rawAllowlist = `{"version":1,"entries":[],"note":"${WORD.primary} pasted raw"}\n`
  const repo = makeRepo(t, { 'scripts/brand-clean-allowlist.json': rawAllowlist })
  const { result } = scan({ root: repo.root, tracked: repo.tracked })
  assert.equal(result.ok, false)
  assert.deepEqual(result.productResidual.map((item) => item.path), ['scripts/brand-clean-allowlist.json'])
})

test('scoped run intersects the manifest with the tracked set', (t) => {
  const repo = makeRepo(t, {
    'docs/in-scope.md': `${WORD.primary} stays\n`,
    'docs/out-of-scope.md': `${WORD.second} stays\n`
  })
  const manifest = join(repo.root, 'manifest.txt')
  writeFileSync(manifest, ['docs/in-scope.md', 'docs/renamed-away.md', '# comment', ''].join('\n'))
  const { code, stdout } = runCli(['--paths-file', manifest], { root: repo.root, tracked: repo.tracked })
  assert.equal(code, 1)
  const printed = stdout.join('\n')
  assert.match(printed, /docs\/in-scope\.md:1/u)
  assert.doesNotMatch(printed, /out-of-scope/u)
  assert.match(printed, /1 not tracked \(renamed away or not staged\) and skipped/u)
})

test('a scoped run still fails on a stale allowlist entry outside the scope', (t) => {
  const repo = makeRepo(t, {
    'docs/in-scope.md': 'clean\n',
    'legal/NOTICE.md': 'the protected sentence moved elsewhere\n'
  })
  const manifest = join(repo.root, 'manifest.txt')
  writeFileSync(manifest, 'docs/in-scope.md\n')
  const { code, stdout } = runCli(['--paths-file', manifest], {
    root: repo.root,
    tracked: repo.tracked,
    entries: [makeEntry({ path: 'legal/NOTICE.md' })]
  })
  assert.equal(code, 1)
  assert.match(stdout.join('\n'), /expired/u)
})

test('CLI usage errors exit 2', (t) => {
  const repo = makeRepo(t, { 'docs/note.md': 'clean\n' })
  const unknown = runCli(['--strict'], { root: repo.root, tracked: repo.tracked })
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr.join('\n'), /unknown argument: --strict/u)

  const missingValue = runCli(['--paths-file'], { root: repo.root, tracked: repo.tracked })
  assert.equal(missingValue.code, 2)
  assert.match(missingValue.stderr.join('\n'), /requires a path argument/u)
})

test('a tracked file missing from the working tree fails instead of crashing', (t) => {
  const repo = makeRepo(t, { 'docs/note.md': 'clean\n' })
  rmSync(join(repo.root, 'docs/note.md'))
  const { result } = scan({ root: repo.root, tracked: repo.tracked })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /cannot be read from the working tree/u)
})

test('isExcludedPath encodes the whole policy', () => {
  for (const excluded of [
    'docs/loom/archive/legacy.md',
    'nested/archive/file.md',
    '_artifacts/x.json',
    '_worktrees/w3/file.txt',
    '_secrets/token.txt',
    'apps/desktop/node_modules/pkg/index.js',
    'Cargo.lock',
    'pnpm-lock.yaml',
    'apps/mobile/package-lock.json',
    '.env.loom-local',
    'reference/mikka-current/README.md'
  ]) {
    assert.equal(isExcludedPath(excluded), true, excluded)
  }
  for (const scanned of [
    'reference/UPSTREAMS.md',
    'docs/README.md',
    'scripts/lib/doc-decisions.mjs',
    'legal/licenses/rust/sqlite-3.51.1/PUBLIC-DOMAIN.md',
    'resources/dsh-runtime/license-sources.json'
  ]) {
    assert.equal(isExcludedPath(scanned), false, scanned)
  }
})

test('loadTrackedPaths reports a clear failure outside a repository', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'brand-clean-nogit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => loadTrackedPaths(root), /git ls-files failed/u)
})
