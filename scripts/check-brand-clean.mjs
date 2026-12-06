#!/usr/bin/env node
/**
 * LOOM brand-clean guard: the repository must carry zero pre-hard-cut brand
 * residue outside the exact legal/source spans recorded in
 * `scripts/brand-clean-allowlist.json`.
 *
 * Run it with `node scripts/check-brand-clean.mjs` (whole tracked tree) or with
 * `node scripts/check-brand-clean.mjs --paths-file <manifest>` (only the
 * manifest paths that are still tracked, for a single track's local check).
 * Exit codes: 0 clean, 1 finding or invalid allowlist, 2 usage/environment.
 *
 * Scan contract
 * - Only `git ls-files` entries are considered; untracked files are never read.
 * - Paths and contents are matched case-insensitively.
 * - Never scanned, at any depth: `_artifacts/`, `_worktrees/`, `_secrets/`,
 *   `node_modules/`, any `archive/` segment (this is what keeps
 *   `docs/loom/archive/**` out), `.env.loom-local`, `Cargo.lock`,
 *   `pnpm-lock.yaml`, `apps/mobile/package-lock.json`, and every `reference/`
 *   path except `reference/UPSTREAMS.md`.
 * - Any tracked path carrying a brand token is a finding. Paths have no
 *   allowlist escape hatch: they must be renamed.
 *
 * Allowlist contract
 * - `{version: 1, entries: [{path, exactText, expectedCount, category, reason,
 *   sourceRef, optionalContentSha256}]}`, nothing else.
 * - An entry exempts exactly the `expectedCount` occurrences of `exactText`
 *   inside `path`, matched as a literal and **case-sensitively**: the scan is
 *   case-insensitive, but an allowance must not survive a change in the
 *   original author's spelling (a case swap of the same letters), so a spelling
 *   mutation expires the entry and surfaces the text as residue. `exactText` must
 *   itself contain a brand token, so an entry can only ever cover real residue
 *   spans and never an unrelated product sentence.
 * - `expectedCount` is exact: fewer occurrences means the allowance expired or
 *   the protected source text was edited, more means someone smuggled product
 *   wording into a protected file. `optionalContentSha256`
 *   (`sha256:<64 hex>`) pins the whole file for byte-frozen evidence.
 * - Line numbers are never part of the contract. Paths must be exact relative
 *   tracked files: no globs, no directories, no `..`, no backslashes.
 * - The allowlist file has no self-exemption. Its own brand tokens are written
 *   as JSON `\u` escapes so the raw bytes scan clean; this module's token table
 *   uses the same escapes. Decoded `reason`/`sourceRef` metadata must stay
 *   token-free, so a product word cannot hide in prose metadata either.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWLIST_RELATIVE_PATH = 'scripts/brand-clean-allowlist.json'
const MAX_SAMPLES_PER_FILE = 3
const MAX_PROBLEMS_PRINTED = 50

export const CATEGORIES = Object.freeze([
  'upstream_attribution',
  'immutable_source_evidence',
  'third_party_standard',
  'guard_self_test'
])

// Escaped on purpose: this file must stay clean under its own raw scan, and the
// allowlist JSON uses the same convention instead of a self-exemption.
export const BRAND_TOKENS = Object.freeze([
  '\u0072ovai',
  '\u0072vcamp',
  '\u006cumen',
  'ho\u0072izonward'
])

const EXCLUDED_DIRECTORY_SEGMENTS = new Set(['_artifacts', '_worktrees', '_secrets', 'node_modules', 'archive'])
const EXCLUDED_FILE_NAMES = new Set(['Cargo.lock', 'pnpm-lock.yaml', '.env.loom-local'])
const EXCLUDED_EXACT_PATHS = new Set(['apps/mobile/package-lock.json'])
const REFERENCE_PREFIX = 'reference/'
const REFERENCE_SCANNED_PATH = 'reference/UPSTREAMS.md'
const ALLOWED_ENTRY_FIELDS = new Set([
  'path', 'exactText', 'expectedCount', 'category', 'reason', 'sourceRef', 'optionalContentSha256'
])
const REQUIRED_ENTRY_FIELDS = ['path', 'exactText', 'expectedCount', 'category', 'reason', 'sourceRef']
const SHA_PATTERN = /^sha256:[0-9a-f]{64}$/u
const GLOB_CHARACTERS = /[*?[\]{}!]/

class GuardError extends Error {}

/** Exact literal matcher: case-sensitive, reports raw offsets. */
function literalPattern(needle) {
  return new RegExp(needle.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu')
}

function brandPattern() {
  return new RegExp(BRAND_TOKENS.join('|'), 'gi')
}

const normalize = (value) => value.replaceAll('\\', '/').replace(/^\.\//u, '')

/** Single place that decides which tracked paths the guard may look at. */
export function isExcludedPath(relativePath) {
  const path = normalize(relativePath)
  if (path === '' || path.startsWith('/') || /^[A-Za-z]:/u.test(path)) return true
  if (EXCLUDED_EXACT_PATHS.has(path)) return true
  if (EXCLUDED_FILE_NAMES.has(path.slice(path.lastIndexOf('/') + 1))) return true
  if (path.startsWith(REFERENCE_PREFIX) && path !== REFERENCE_SCANNED_PATH) return true
  const segments = path.split('/')
  return segments.slice(0, -1).some((segment) => EXCLUDED_DIRECTORY_SEGMENTS.has(segment))
}

export function pathHasBrandToken(relativePath) {
  return brandPattern().test(relativePath)
}

function tokenSpans(text) {
  const spans = []
  for (const match of text.matchAll(brandPattern())) {
    spans.push({ start: match.index, end: match.index + match[0].length, text: match[0] })
  }
  return spans
}

function literalSpans(text, needle) {
  const spans = []
  for (const match of text.matchAll(literalPattern(needle))) {
    spans.push({ start: match.index, end: match.index + match[0].length })
  }
  return spans
}

function lineNumberAt(text, index) {
  let line = 1
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1
  }
  return line
}

function excerptAt(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const lineEnd = text.indexOf('\n', index)
  const raw = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd).trim()
  return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw
}

function defaultReadBytes(root) {
  return (relativePath) => readFileSync(join(root, relativePath))
}

/** lstat-based probe: symlinks are reported, never followed. */
function statOf(absolutePath) {
  try {
    return lstatSync(absolutePath)
  } catch {
    return null
  }
}

function sha256Of(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/** Tracked set straight from git; the guard never walks the working tree. */
export function loadTrackedPaths(root = DEFAULT_ROOT) {
  const result = spawnSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  })
  if (result.error) throw new GuardError(`git ls-files failed: ${result.error.message}`)
  if (result.status !== 0) {
    throw new GuardError(`git ls-files failed in ${root}: ${(result.stderr || '').trim()}`)
  }
  return result.stdout.split('\0').filter((entry) => entry !== '')
}

export function parseAllowlist(rawText, source = ALLOWLIST_RELATIVE_PATH) {
  let document
  try {
    document = JSON.parse(rawText)
  } catch (error) {
    throw new GuardError(`${source}: invalid JSON: ${error.message}`)
  }
  return document
}

function checkDocumentShape(document) {
  const problems = []
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return [`${ALLOWLIST_RELATIVE_PATH}: expected a JSON object`]
  }
  const keys = Object.keys(document).sort()
  if (keys.join(',') !== 'entries,version') {
    problems.push(`${ALLOWLIST_RELATIVE_PATH}: top level must contain exactly "version" and "entries" (found ${keys.join(', ') || 'nothing'})`)
  }
  if (document.version !== 1) problems.push(`${ALLOWLIST_RELATIVE_PATH}: unsupported version ${JSON.stringify(document.version)}; expected 1`)
  if (!Array.isArray(document.entries)) problems.push(`${ALLOWLIST_RELATIVE_PATH}: "entries" must be an array`)
  return problems
}

function checkPathShape(path) {
  if (typeof path !== 'string' || path === '') return 'path must be a non-empty string'
  if (path !== path.trim()) return 'path must not be padded with whitespace'
  if (path.includes('\\')) return 'path must use "/" separators, not "\\"'
  if (path.startsWith('/') || /^[A-Za-z]:/u.test(path)) return 'path must be repository-relative'
  if (path.endsWith('/')) return 'path must name a file, not a directory'
  if (GLOB_CHARACTERS.test(path)) return 'path must be exact: glob/wildcard characters are not allowed'
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return 'path must be a normalized relative file path'
  }
  return null
}

/**
 * Validates the allowlist contract and pins file digests. Content counts and
 * span overlap are checked during the scan, where file contents are available.
 */
export function validateAllowlist({ document, trackedPaths, root = DEFAULT_ROOT, readBytes = null }) {
  const problems = checkDocumentShape(document)
  if (problems.length > 0) return { entries: [], problems }
  const reader = readBytes ?? defaultReadBytes(root)
  const trackedSet = new Set(trackedPaths)
  const entries = []
  const seen = new Map()
  for (const [index, rawEntry] of document.entries.entries()) {
    const where = `${ALLOWLIST_RELATIVE_PATH}[${index}]`
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      problems.push(`${where}: entry must be an object`)
      continue
    }
    const unknown = Object.keys(rawEntry).filter((key) => !ALLOWED_ENTRY_FIELDS.has(key))
    if (unknown.length > 0) problems.push(`${where}: unknown field(s) ${unknown.join(', ')}`)
    const missing = REQUIRED_ENTRY_FIELDS.filter((key) => !(key in rawEntry))
    if (missing.length > 0) {
      problems.push(`${where}: missing required field(s) ${missing.join(', ')}`)
      continue
    }
    const { path, exactText, expectedCount, category, reason, sourceRef, optionalContentSha256 } = rawEntry
    const pathProblem = checkPathShape(path)
    if (pathProblem) {
      problems.push(`${where}: ${pathProblem}`)
      continue
    }
    if (isExcludedPath(path)) {
      problems.push(`${where}: ${path} is excluded from the scan, so an entry for it can never be verified`)
      continue
    }
    if (!trackedSet.has(path)) {
      problems.push(`${where}: ${path} is not a tracked file (renamed, deleted, or not staged yet)`)
      continue
    }
    const entryStat = statOf(join(root, path))
    if (!entryStat) {
      problems.push(`${where}: ${path} does not exist in the working tree`)
      continue
    }
    if (entryStat.isSymbolicLink()) {
      problems.push(`${where}: ${path} is a symlink; symlinks are never followed and cannot be allowlisted`)
      continue
    }
    if (!entryStat.isFile()) {
      problems.push(`${where}: ${path} is not a regular file`)
      continue
    }
    if (typeof exactText !== 'string' || exactText === '' || exactText.trim() === '') {
      problems.push(`${where}: exactText must be a non-empty string`)
      continue
    }
    if (exactText.includes('\n')) {
      problems.push(`${where}: exactText must stay on one line so it can be located exactly`)
      continue
    }
    if (!brandPattern().test(exactText)) {
      problems.push(`${where}: exactText must contain the brand token it exempts`)
      continue
    }
    if (!Number.isInteger(expectedCount) || expectedCount < 1) {
      problems.push(`${where}: expectedCount must be a positive integer (line counts are not a valid key)`)
      continue
    }
    if (!CATEGORIES.includes(category)) {
      problems.push(`${where}: unknown category ${JSON.stringify(category)}`)
      continue
    }
    if (typeof reason !== 'string' || reason.trim().length < 8) {
      problems.push(`${where}: reason must explain the legal/source basis in at least a sentence fragment`)
      continue
    }
    if (typeof sourceRef !== 'string' || sourceRef.trim() === '') {
      problems.push(`${where}: sourceRef must name the authority for the exemption`)
      continue
    }
    if (brandPattern().test(reason) || brandPattern().test(sourceRef)) {
      problems.push(`${where}: reason/sourceRef metadata must stay token-free; move the word into exactText`)
      continue
    }
    if (optionalContentSha256 !== undefined && !SHA_PATTERN.test(optionalContentSha256)) {
      problems.push(`${where}: optionalContentSha256 must look like sha256:<64 lowercase hex>`)
      continue
    }
    const duplicateKey = `${path}\u0000${exactText}`
    if (seen.has(duplicateKey)) {
      problems.push(`${where}: duplicate of entry ${seen.get(duplicateKey)} for ${path}`)
      continue
    }
    seen.set(duplicateKey, index)
    if (optionalContentSha256 !== undefined) {
      const actual = sha256Of(reader(path))
      if (actual !== optionalContentSha256) {
        problems.push(`${where}: ${path} digest drifted: expected ${optionalContentSha256}, found ${actual}`)
        continue
      }
    }
    entries.push({ path, exactText, expectedCount, category, reason, sourceRef, optionalContentSha256 })
  }
  return { entries, problems }
}

function emptyCategoryReport(entries = []) {
  const stats = categoryStats(entries)
  const report = {}
  for (const [category, bucket] of stats) {
    report[category] = { entries: bucket.entries, occurrences: bucket.occurrences, files: bucket.files.size }
  }
  return report
}

function categoryStats(entries) {
  const stats = new Map(CATEGORIES.map((category) => [category, { entries: 0, occurrences: 0, files: new Set() }]))
  for (const entry of entries) {
    const bucket = stats.get(entry.category)
    bucket.entries += 1
    bucket.occurrences += entry.expectedCount
    bucket.files.add(entry.path)
  }
  return stats
}

/**
 * Scans the tracked set. `scope` (optional Set) narrows the *content* scan to
 * those paths, but allowlist entries are always validated against the repo so a
 * stale exemption still fails a scoped run.
 */
export function scanRepository({ root = DEFAULT_ROOT, trackedPaths, allowlist, scope, readBytes }) {
  const reader = readBytes ?? defaultReadBytes(root)
  const tracked = [...trackedPaths].sort()
  const entries = allowlist.entries
  const problems = []
  const pathResidual = []
  const productResidual = []
  const entriesByPath = new Map()
  for (const entry of entries) {
    if (!entriesByPath.has(entry.path)) entriesByPath.set(entry.path, [])
    entriesByPath.get(entry.path).push(entry)
  }
  // Allowlist entries are verified against the repo even for paths outside the
  // scanned scope: a scoped run must still fail on an entry that went stale.
  const entrySpans = new Map()
  let allowedOccurrences = 0
  for (const [relativePath, pathEntries] of entriesByPath) {
    let text
    try {
      text = reader(relativePath).toString('utf8')
    } catch (error) {
      problems.push(`${relativePath}: allowlisted file cannot be read (${error.code ?? error.message})`)
      continue
    }
    const spansByEntry = []
    const covered = []
    for (const entry of pathEntries) {
      const spans = literalSpans(text, entry.exactText)
      if (spans.length !== entry.expectedCount) {
        const verdict = spans.length === 0 ? 'expired (nothing left to exempt)' : 'count drifted'
        problems.push(`${relativePath}: ${verdict} for ${JSON.stringify(entry.exactText)}: expected ${entry.expectedCount}, found ${spans.length}`)
      }
      spansByEntry.push({ entry, spans })
      covered.push(...spans)
      allowedOccurrences += spans.length
    }
    const timeline = []
    for (const { entry, spans } of spansByEntry) {
      for (const span of spans) timeline.push({ entry, ...span })
    }
    timeline.sort((left, right) => left.start - right.start)
    for (let index = 1; index < timeline.length; index += 1) {
      const previous = timeline[index - 1]
      const current = timeline[index]
      if (current.start < previous.end) {
        problems.push(`${relativePath}: allowlist spans overlap between ${JSON.stringify(previous.entry.exactText)} and ${JSON.stringify(current.entry.exactText)} at offset ${current.start}; narrow them so no occurrence is exempted twice`)
      }
    }
    entrySpans.set(relativePath, covered)
  }
  const scopeSet = scope === null || scope === undefined ? null : new Set([...scope].map(normalize))
  let scanned = 0
  let excluded = 0
  let outOfScope = 0
  let outOfScopePathResidual = 0
  for (const relativePath of tracked) {
    if (isExcludedPath(relativePath)) {
      excluded += 1
      continue
    }
    const inScope = scopeSet === null || scopeSet.has(normalize(relativePath))
    if (!inScope) {
      outOfScope += 1
      if (pathHasBrandToken(relativePath)) outOfScopePathResidual += 1
      continue
    }
    if (pathHasBrandToken(relativePath)) pathResidual.push(relativePath)
    scanned += 1
    const absolutePath = join(root, relativePath)
    const fileStat = statOf(absolutePath)
    if (!fileStat) {
      problems.push(`${relativePath}: tracked file cannot be read from the working tree (missing); stage the rename or restore the file`)
      continue
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      problems.push(`${relativePath}: tracked symlink or non-regular file is not followed; commit a regular file instead`)
      continue
    }
    let bytes
    try {
      bytes = reader(relativePath)
    } catch (error) {
      problems.push(`${relativePath}: tracked file cannot be read from the working tree (${error.code ?? error.message}); stage the rename or restore the file`)
      continue
    }
    const text = bytes.toString('utf8')
    const covered = entrySpans.get(relativePath) ?? []
    let residual = 0
    const samples = []
    for (const token of tokenSpans(text)) {
      if (covered.some((span) => span.start <= token.start && span.end >= token.end)) continue
      residual += 1
      if (samples.length < MAX_SAMPLES_PER_FILE) {
        samples.push({ line: lineNumberAt(text, token.start), text: token.text, excerpt: excerptAt(text, token.start) })
      }
    }
    if (residual > 0) productResidual.push({ path: relativePath, count: residual, samples })
  }
  const categoryReport = emptyCategoryReport(entries)
  return {
    ok: problems.length === 0 && pathResidual.length === 0 && productResidual.length === 0,
    root,
    trackedFiles: tracked.length,
    scannedFiles: scanned,
    excludedFiles: excluded,
    outOfScopeFiles: outOfScope,
    outOfScopePathResidual,
    scoped: scopeSet !== null,
    allowlist: { entries: entries.length, files: entriesByPath.size, categories: categoryReport, allowedOccurrences },
    productResidual,
    pathResidual,
    problems
  }
}

function formatReport(result, { stream = console.log } = {}) {
  const lines = []
  const scopeLabel = result.scoped ? ' (scoped by --paths-file)' : ''
  lines.push(`brand-clean guard${scopeLabel}`)
  lines.push(`  root: ${result.root}`)
  const scopedNote = result.outOfScopeFiles > 0 ? `; outside this scope: ${result.outOfScopeFiles}` : ''
  lines.push(`  tracked: ${result.trackedFiles} files; scanned: ${result.scannedFiles}; skipped by policy: ${result.excludedFiles}${scopedNote}`)
  lines.push(`  allowlist: ${result.allowlist.entries} entries for ${result.allowlist.files} files; allowed occurrences: ${result.allowlist.allowedOccurrences}`)
  for (const category of CATEGORIES) {
    const bucket = result.allowlist.categories[category]
    lines.push(`    ${category}: ${bucket.entries} entries / ${bucket.occurrences} occurrences / ${bucket.files} files`)
  }
  lines.push(`  product_residual: ${result.productResidual.reduce((sum, item) => sum + item.count, 0)} occurrences in ${result.productResidual.length} files`)
  for (const item of result.productResidual) {
    for (const sample of item.samples) {
      lines.push(`    ${item.path}:${sample.line} ${sample.text}${sample.excerpt ? ` | ${sample.excerpt}` : ''}`)
    }
    if (item.count > item.samples.length) lines.push(`    ${item.path}: +${item.count - item.samples.length} more occurrence(s)`)
  }
  lines.push(`  path_residual: ${result.pathResidual.length}`)
  for (const path of result.pathResidual) lines.push(`    ${path}`)
  if (result.outOfScopePathResidual > 0) {
    lines.push(`  path_residual outside scope (not counted as a failure here): ${result.outOfScopePathResidual}`)
  }
  if (result.problems.length > 0) {
    lines.push(`  allowlist_problems: ${result.problems.length}`)
    for (const problem of result.problems.slice(0, MAX_PROBLEMS_PRINTED)) lines.push(`    ${problem}`)
    if (result.problems.length > MAX_PROBLEMS_PRINTED) {
      lines.push(`    ... ${result.problems.length - MAX_PROBLEMS_PRINTED} more`)
    }
  }
  lines.push(result.ok ? 'RESULT: PASS (zero unexempted brand residue)' : 'RESULT: FAIL')
  for (const line of lines) stream(line)
  return lines
}

export function readManifestPaths(manifestPath) {
  const text = readFileSync(manifestPath, 'utf8')
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map(normalize)
}

function parseArguments(argv) {
  const options = { pathsFile: null }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') return { help: true }
    if (argument === '--paths-file') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new GuardError('--paths-file requires a path argument')
      options.pathsFile = value
      index += 1
      continue
    }
    if (argument.startsWith('--paths-file=')) {
      options.pathsFile = argument.slice('--paths-file='.length)
      if (!options.pathsFile) throw new GuardError('--paths-file requires a path argument')
      continue
    }
    throw new GuardError(`unknown argument: ${argument}`)
  }
  return options
}

const USAGE = [
  'usage: node scripts/check-brand-clean.mjs [--paths-file <manifest>]',
  '',
  '  --paths-file <manifest>  scan only manifest paths that are still tracked',
  '                           (single-track local verification; absent paths are',
  '                           reported, not failed)'
].join('\n')

/**
 * CLI entry point with injectable seams for tests. Returns the exit code.
 */
export function main(argv = process.argv.slice(2), {
  root = DEFAULT_ROOT,
  trackedPaths = null,
  allowlistDocument = null,
  allowlistPath = null,
  stdout = (line) => console.log(line),
  stderr = (line) => console.error(line),
  readBytes = null
} = {}) {
  let options
  try {
    options = parseArguments(argv)
  } catch (error) {
    stderr(error.message)
    stderr(USAGE)
    return 2
  }
  if (options.help) {
    stdout(USAGE)
    return 0
  }
  let allowlist
  try {
    const resolvedAllowlistPath = allowlistPath ?? join(root, ALLOWLIST_RELATIVE_PATH)
    allowlist = allowlistDocument ?? parseAllowlist(readFileSync(resolvedAllowlistPath, 'utf8'))
  } catch (error) {
    stderr(`brand-clean: cannot read allowlist: ${error.message}`)
    return 2
  }
  let tracked
  try {
    tracked = trackedPaths ?? loadTrackedPaths(root)
  } catch (error) {
    stderr(`brand-clean: ${error.message}`)
    return 2
  }
  const reader = readBytes ?? defaultReadBytes(root)
  const validation = validateAllowlist({ document: allowlist, trackedPaths: tracked, root, readBytes: reader })
  let scope = null
  let manifestPaths = null
  if (options.pathsFile) {
    try {
      manifestPaths = readManifestPaths(options.pathsFile)
    } catch (error) {
      stderr(`brand-clean: cannot read ${options.pathsFile}: ${error.message}`)
      return 2
    }
    const trackedSet = new Set(tracked)
    scope = new Set(manifestPaths.filter((path) => trackedSet.has(path)))
  }
  const result = scanRepository({
    root,
    trackedPaths: tracked,
    allowlist: { entries: validation.entries },
    scope,
    readBytes: reader
  })
  if (validation.problems.length > 0) {
    result.problems.unshift(...validation.problems)
    result.ok = false
  }
  formatReport(result, { stream: stdout })
  if (manifestPaths !== null) {
    const trackedSet = new Set(tracked)
    const absent = manifestPaths.filter((path) => !trackedSet.has(path))
    if (absent.length > 0) {
      stdout(`paths-file: ${manifestPaths.length} listed, ${absent.length} not tracked (renamed away or not staged) and skipped`)
    }
  }
  return result.ok ? 0 : 1
}

const entryPoint = process.argv[1] ? resolve(process.argv[1]) : ''
if (entryPoint === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main()
}
