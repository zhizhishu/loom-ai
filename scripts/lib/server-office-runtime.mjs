// Stage an offline, regular-file Node tree. pnpm links, including version conflicts,
// are resolved from each importer, not flattened by name or copied from the checkout wholesale.
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const roots = ['exceljs', 'docx', 'pptxgenjs', 'pdf-lib']
const safeName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const within = (parent, child) => {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

export function stageOfficeRuntime(repository, destination) {
  const installed = realpathSync(join(repository, 'node_modules'))
  const modules = resolve(destination, 'node_modules')
  const done = new Map()
  const queue = []
  mkdirSync(modules, { recursive: true })
  function stage(name, importer, targetParent, optional = false) {
    if (!safeName.test(name)) throw new Error('Invalid Office dependency name: ' + name)
    // Search manifest files directly: several packages export no package.json or JS entry.
    const from = createRequire(join(importer, 'package.json'))
    const candidate = from.resolve.paths('__loom_package_lookup__')?.map(p => join(p, name)).find(p => existsSync(join(p, 'package.json')))
    if (!candidate) {
      if (optional) return
      throw new Error('Missing installed Office dependency: ' + name + ' from ' + importer)
    }
    const source = realpathSync(candidate)
    if (!within(installed, source)) throw new Error('Office dependency is outside the installed tree: ' + name)
    const top = join(modules, name)
    const lookups = targetParent ? createRequire(join(targetParent, 'package.json')).resolve.paths('__loom_package_lookup__') : [modules]
    const nearest = lookups.filter(p => within(modules, p)).map(p => join(p, name)).find(p => done.has(p))
    if (nearest && done.get(nearest) === source) return
    const target = nearest ? join(targetParent, 'node_modules', name) : top
    if (existsSync(target)) throw new Error('Office staging will not overwrite ' + target)
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
    if (manifest.name !== name) throw new Error('Unexpected installed package identity: ' + name)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target, { recursive: true, force: false, errorOnExist: true, filter: path => {
      const leaf = basename(path)
      if (path !== source && (leaf === 'node_modules' || leaf === '.git' || leaf === '.npmrc' || /^\.env(?:$|\.)/.test(leaf))) return false
      const st = lstatSync(path)
      if (!st.isDirectory() && !st.isFile()) throw new Error('Non-regular Office package member: ' + path)
      return true
    } })
    done.set(target, source)
    queue.push({ manifest, source, target })
  }
  for (const name of roots) stage(name, resolve(repository), null)
  for (let i = 0; i < queue.length; i++) {
    const { manifest: m, source, target } = queue[i]
    const deps = { ...m.peerDependencies, ...m.dependencies, ...m.optionalDependencies }
    for (const name of Object.keys(deps).sort()) {
      if (isBuiltin(name)) continue
      stage(name, source, target, Object.hasOwn(m.optionalDependencies ?? {}, name)
        || (m.peerDependenciesMeta?.[name]?.optional === true && !Object.hasOwn(m.dependencies ?? {}, name)))
    }
  }
  const cliPath = join(destination, 'scripts', 'loom-office', 'office-cli.mjs')
  mkdirSync(dirname(cliPath), { recursive: true })
  copyFileSync(join(repository, 'scripts/loom-office/office-cli.mjs'), cliPath, 1)
  return { cliPath, packageCount: done.size }
}
