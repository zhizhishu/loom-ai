import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const postcss = createRequire(require.resolve('vite/package.json'))('postcss')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const config = json(new URL('./css-budget.json', import.meta.url))
const artifacts = resolve('_artifacts/ui-geometry')
const save = (name, data) => writeFileSync(join(artifacts, name), JSON.stringify(data, null, 2) + '\n')
const revision = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()

function measure(root) {
  const dist = join(root, 'out/web')
  const manifest = json(join(dist, '.vite/manifest.json'))
  const keys = Object.keys(manifest)
  const entry = 'index.html'
  if (!manifest[entry]?.isEntry) throw Error('Missing Web HTML entry in Vite manifest')
  function find(suffix) {
    const matches = keys.filter(key => ('/' + key).endsWith(suffix))
    if (matches.length !== 1) throw Error('Expected one manifest entry for ' + suffix)
    return matches[0]
  }
  const dynamicLoom = keys.filter(key => {
    const { isDynamicEntry, src } = manifest[key]
    return isDynamicEntry === true && src?.endsWith('loom-native/LoomApp.tsx')
  })
  const loomRoots = dynamicLoom.length ? dynamicLoom : keys.filter(key => /^_LoomApp-[^/]+\.js$/.test(key))
  if (loomRoots.length !== 1) {
    const related = keys.filter(key => key.includes('LoomApp') || manifest[key].src?.includes('LoomApp'))
    throw Error(`Expected one LoomApp chunk, found ${loomRoots.length}; related manifest keys: ${JSON.stringify(related)}`)
  }
  const [loom] = loomRoots
  const adapter = find('/src/camp-adapter.ts')
  const assets = {}
  function scan(dir = '') {
    for (const item of readdirSync(join(dist, dir), { withFileTypes: true })) {
      const path = dir ? dir + '/' + item.name : item.name
      if (item.isDirectory()) scan(path)
      else if (path.endsWith('.css')) {
        const buf = readFileSync(join(dist, path))
        let rules = 0
        // Count qualified rules (including keyframe steps) and at-rules, not declarations or comments.
        postcss.parse(buf.toString('utf8'), { from: path }).walk(node => {
          if (node.type === 'rule' || node.type === 'atrule') ++rules
        })
        assets[path] = { bytes: buf.length, gzipBytes: gzipSync(buf).length, rules }
      }
    }
  }
  scan()
  if (!Object.keys(assets).length) throw Error('No emitted CSS')
  function filesFor(key, followImports, seen = new Set()) {
    if (seen.has(key)) return []
    seen.add(key)
    const chunk = manifest[key]
    if (!chunk) throw Error('Missing manifest chunk: ' + key)
    return [...(chunk.css ?? []), ...(chunk.file.endsWith('.css') ? [chunk.file] : []),
      ...(followImports ? (chunk.imports ?? []).flatMap(dep => filesFor(dep, true, seen)) : [])]
  }
  function size(paths) {
    const files = [...new Set(paths)].sort()
    const m = { bytes: 0, gzipBytes: 0, rules: 0 }
    for (const path of files) {
      if (!Object.hasOwn(assets, path)) throw Error('Missing emitted CSS: ' + path)
      for (const field of Object.keys(m)) m[field] += assets[path][field]
    }
    return { ...m, files }
  }
  // The authenticated Web entry awaits both imports. Later dynamic imports are not first-screen CSS.
  const groups = {
    entry: size(filesFor(entry, true)),
    loomApp: size(filesFor(loom, true)),
    firstScreen: size([entry, loom, adapter].flatMap(key => filesFor(key, true))),
    total: size(Object.keys(assets)),
  }
  const lazy = keys.filter(key => manifest[key].isDynamicEntry || keys.some(k => manifest[k].dynamicImports?.includes(key)))
  const chunks = [entry, ...new Set([loom, ...lazy])].map(key => ({
    key, direct: size(filesFor(key, false)), withStaticImports: size(filesFor(key, true)),
  }))
  return { revision: revision(root), groups, chunks, assets }
}

function ceilings({ groups }) {
  return Object.fromEntries(Object.entries(groups).map(([group, { files, ...metrics }]) => [group, metrics]))
}

mkdirSync(artifacts, { recursive: true })
const candidate = measure('.')
let { limits } = config
if (limits === null) {
  const base = resolve('_artifacts/css-budget-base')
  if (revision(base) !== config.baselineCommit) throw Error('Bootstrap checkout does not match pinned baseline')
  const reference = measure(base)
  limits = ceilings(reference)
  save('css-budget-reference.json', reference)
  save('css-budget-limits.json', { ...config, limits })
  console.log('基线已实测；请将 css-budget-limits.json 核对后保存为 scripts/ui-geometry/css-budget.json。')
}
const comparisons = []
for (const [group, metrics] of Object.entries(ceilings(candidate))) {
  for (const [metric, actual] of Object.entries(metrics)) {
    const limit = limits?.[group]?.[metric]
    if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Invalid CSS ceiling for ' + group + '.' + metric)
    const status = actual > limit ? 'over' : actual < limit * 0.95 ? '请收紧预算' : 'ok'
    comparisons.push({ group, metric, actual, limit, status })
  }
}
save('css-budget.json', { ...candidate, baselineCommit: config.baselineCommit, comparisons })
console.table(candidate.chunks.map(({ key, direct, withStaticImports: all }) => ({
  chunk: key, directBytes: direct.bytes, directGzip: direct.gzipBytes, withStaticBytes: all.bytes, withStaticGzip: all.gzipBytes,
})))
console.table(comparisons)
if (comparisons.some(c => c.status === 'over')) process.exitCode = 1
