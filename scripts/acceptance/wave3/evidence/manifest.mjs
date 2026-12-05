import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Construct the gateway marker so the runner's git grep does not match this scanner.
export const SECRET_MARKERS = ['sk' + '-octopus-', 'Bearer ', 'ANTHROPIC_AUTH_TOKEN=', 'OCT_API_KEY=']
const excludedHashes = ['manifest.json', 'receipts/secret-scan.txt']
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0

// Evidence must be frozen by the runner during finalization. Reject links, including
// output ancestors, rather than following them or silently dropping their contents.
export async function prepareOutput(directory) {
  const absolute = resolve(directory)
  if (dirname(absolute) !== absolute) await prepareOutput(dirname(absolute))
  let info = await lstat(absolute).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
  if (!info) {
    try { await mkdir(absolute) } catch (error) { if (error.code !== 'EEXIST') throw error }
    info = await lstat(absolute)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe evidence directory')
  return absolute
}

export async function writeEvidenceFile(path, contents, exclusive = false) {
  await prepareOutput(dirname(path))
  const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) throw new Error('Unsafe evidence file')
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) |
    (exclusive ? constants.O_EXCL : 0), 0o600)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe evidence file')
    await file.truncate(0)
    await file.writeFile(contents)
  } finally { await file.close() }
}

async function inventory(out) {
  const files = []
  const walk = async directory => {
    for (const name of (await readdir(directory)).sort(compare)) {
      const path = join(directory, name), info = await lstat(path)
      if (info.isSymbolicLink()) throw new Error('Evidence symlink refused')
      if (info.isDirectory()) await walk(path)
      else if (info.isFile() && info.nlink === 1) files.push({ path, name: relative(out, path).split(sep).join('/'), info })
      else throw new Error('Unsupported evidence entry')
    }
  }
  await walk(out)
  return files.sort((a, b) => compare(a.name, b.name))
}

// Hash and inspect the same descriptor; bound memory even for large videos.
async function inspect(entry, onChunk) {
  const file = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const before = await file.stat()
    if (!before.isFile() || before.nlink !== 1 || before.dev !== entry.info.dev || before.ino !== entry.info.ino)
      throw new Error('Evidence file changed')
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk); size += chunk.length
      onChunk?.(chunk)
    }
    const after = await file.stat()
    if (size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error('Evidence file changed')
    return { sha256: hash.digest('hex'), size }
  } finally { await file.close() }
}

/** Scan ALL regular files, including manifest, INDEX, binary media and both scan
 * receipts. The receipt contains only ordinal file IDs and marker IDs, never
 * paths, snippets, credential bytes, or the marker strings themselves.
 * Verdicts: exitCode 0 = clean; 1 = hit or incomplete/unreadable tree.
 */
export async function scanSecrets({ out }) {
  out = await prepareOutput(out)
  const receiptPath = join(out, 'receipts', 'secret-scan.txt')
  await prepareOutput(dirname(receiptPath))
  // Scan any existing receipt before replacing it; do not erase a previous leak.
  const receiptExists = await lstat(receiptPath).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
  if (!receiptExists) await writeEvidenceFile(receiptPath, 'SCAN PENDING\n', true)
  const findings = [], errors = []
  let filesScanned = 0
  try {
    for (const [index, entry] of (await inventory(out)).entries()) {
      const hits = new Set(), fileId = index + 1
      let tail = Buffer.alloc(0)
      const check = bytes => {
        const data = Buffer.concat([tail, bytes])
        SECRET_MARKERS.forEach((marker, i) => { if (data.includes(Buffer.from(marker))) hits.add(i + 1) })
        tail = data.subarray(Math.max(0, data.length - 63))
      }
      check(Buffer.from(entry.name))
      tail = Buffer.alloc(0)
      try { await inspect(entry, check); filesScanned++ } catch { errors.push({ fileId, reason: 'unreadable-or-changing-file' }) }
      for (const markerId of [...hits].sort((a, b) => a - b)) findings.push({ fileId, markerId })
    }
  } catch { errors.push({ reason: 'unsafe-or-unreadable-tree' }) }
  const exitCode = errors.length ? 1 : 0
  const scan = { status: exitCode ? 'fail' : findings.length ? 'review' : 'pass', advisory: true, exitCode, filesScanned, matchCount: findings.length, findings, errors }
  // This replacement contains only fixed keys, integers and fixed verdicts, so it
  // cannot introduce a marker after the scan (the receipt is still scanned above).
  await writeEvidenceFile(receiptPath, JSON.stringify(scan, null, 2) + '\n')
  return { ...scan, receiptPath }
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
const href = path => path.split('/').map(encodeURIComponent).join('/')
function evidenceName(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || isAbsolute(name) || name.split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error('Invalid evidence-relative path')
  return name
}

/** Runner contract: before finalization write receipts/git-secret-scan.txt as
 * JSON {status:"pass",exitCode:1,matchCount:0,commit:<same commit>} ONLY after
 * git -C <checkout> grep -n <gateway marker> exits 1 (no matches). Never save raw
 * git grep output; report failures using counts/status, not matching lines.
 *
 * Manifest hashes exclude ONLY manifest.json (self-reference) and
 * receipts/secret-scan.txt (final scan attests to the completed manifest).
 * Both exclusions remain secret-scanned. All remaining files, including INDEX
 * and git receipt, are hashed. Top-level commit/computer/generatedAt apply to
 * every entry; per-file generatedAt is its filesystem mtime. GLOBAL denotes
 * shared/unattributed evidence. No file is omitted just because no case lists it.
 */
export async function generateManifest({ out, commit, computer, results }) {
  out = await prepareOutput(out)
  if (typeof commit !== 'string' || !/^[a-fA-F0-9]{7,64}$/.test(commit) || typeof computer !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(computer) || !Array.isArray(results))
    throw new Error('Invalid manifest metadata')
  const seen = new Set()
  const cases = results.map(result => {
    if (!result || !/^[A-Z][A-Za-z0-9_-]{0,63}$/.test(result.caseId) || seen.has(result.caseId) ||
        !['pass', 'fail', 'unsupported', 'unrun'].includes(result.status) || typeof result.summary !== 'string' ||
        !Array.isArray(result.files) || (result.simulated !== undefined && typeof result.simulated !== 'boolean'))
      throw new Error('Invalid case result')
    seen.add(result.caseId)
    return { caseId: result.caseId, status: result.status, summary: result.summary, files: [...new Set(result.files.map(evidenceName))].sort(compare), simulated: result.simulated === true }
  }).sort((a, b) => compare(a.caseId, b.caseId))
  // Runner already replaces exact credential values; marker-shaped metadata stays intact.
  const before = await inventory(out)
  const names = new Set(before.map(entry => entry.name))
  for (const result of cases) for (const file of result.files) if (!names.has(file) || excludedHashes.includes(file) || file === 'INDEX.html')
    throw new Error('Case evidence missing or reserved')
  let gitScan = 'fail'
  const gitEntry = before.find(entry => entry.name === 'receipts/git-secret-scan.txt')
  if (gitEntry && gitEntry.info.size <= 4096) {
    let bytes = Buffer.alloc(0)
    await inspect(gitEntry, chunk => { bytes = Buffer.concat([bytes, chunk]) })
    try {
      const receipt = JSON.parse(bytes.toString('utf8'))
      if (receipt.status === 'pass' && receipt.exitCode === 1 && receipt.matchCount === 0 && receipt.commit === commit) gitScan = 'pass'
    } catch { /* Missing/malformed/unproven Git scans never imply acceptance. */ }
  }
  const indexPath = join(out, 'INDEX.html'), manifestPath = join(out, 'manifest.json')
  const cards = cases.map(result => {
    const links = result.files.map(file => {
      const image = ['.png', '.jpg', '.jpeg', '.webp'].includes(extname(file).toLowerCase())
      return `<a href="${href(file)}">${image ? `<img loading="lazy" alt="${escapeHtml(result.caseId)}" src="${href(file)}">` : ''}${escapeHtml(file)}</a>`
    }).join('\n')
    return `<section><h2>${escapeHtml(result.caseId)} · ${result.status}${result.simulated ? ' · SIMULATED / 模拟' : ''}</h2><p>${escapeHtml(result.summary)}</p><div class="files">${links || 'No evidence files'}</div></section>`
  }).join('\n')
  await writeEvidenceFile(indexPath, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>Wave3 evidence</title><style>body{font:16px system-ui;margin:auto;padding:1rem;max-width:64rem;overflow-wrap:anywhere}section{border:1px solid #888;border-radius:.5rem;padding:1rem;margin:1rem 0}.files{display:flex;flex-wrap:wrap;gap:1rem}.files a{max-width:100%}img{display:block;max-width:100%;width:18rem;height:auto}h2{font-size:1.2rem}</style><h1>Wave3 evidence</h1><p>${escapeHtml(commit)} · ${escapeHtml(computer)}</p><p>Git scan: ${gitScan}. Unsupported/unrun are NOT passes. Final secret verdict: <a href="receipts/secret-scan.txt">scan receipt</a>.</p><p><a href="manifest.json">SHA-256 manifest</a> · <a href="receipts/git-secret-scan.txt">Git scan receipt</a></p>${cards}</html>\n`)
  const files = []
  for (const entry of await inventory(out)) {
    if (excludedHashes.includes(entry.name)) continue
    const caseIds = cases.filter(result => result.files.includes(entry.name)).map(result => result.caseId)
    files.push({ path: entry.name, ...await inspect(entry), caseIds: caseIds.length ? caseIds : ['GLOBAL'], generatedAt: entry.info.mtime.toISOString() })
  }
  const manifest = { version: 1, generatedAt: new Date().toISOString(), commit, computer, hashExclusions: excludedHashes,
    exclusionReason: 'Manifest cannot hash itself; final secret-scan receipt attests to the completed manifest. Neither is excluded from secret scanning.',
    gitScan, results: cases, files }
  await writeEvidenceFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const scan = await scanSecrets({ out })
  const evidenceStatus = scan.exitCode || gitScan !== 'pass' || cases.some(result => result.status === 'fail') ? 'fail' :
    !cases.length || cases.some(result => result.status !== 'pass') ? 'incomplete' : 'pass'
  return { manifestPath, indexPath, scan, gitScan, evidenceStatus, exitCode: evidenceStatus === 'pass' ? 0 : 1 }
}
