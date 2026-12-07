// Standalone runtime closure: copy only Canvas production packages, not the checkout's node_modules.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostArch, hostPlatform, verifyBundledPi } from '../package-embedded-pi.mjs'

export function stageCanvasRuntime(repository, destination) {
  const require = createRequire(join(resolve(repository), 'package.json'))
  const modules = join(destination, 'node_modules')
  mkdirSync(modules, { recursive: true })
  function copyPackage(name, resolver = require) {
    const manifest = resolver.resolve(`${name}/package.json`)
    const root = dirname(realpathSync(manifest))
    cpSync(root, join(modules, name), { recursive: true, dereference: true })
    return { root, manifest: JSON.parse(readFileSync(manifest, 'utf8')) }
  }
  const esbuild = copyPackage('esbuild')
  if (esbuild.manifest.version !== '0.28.0') throw new Error('Canvas requires the locked esbuild 0.28.0 runtime')
  const native = `@esbuild/${process.platform}-${process.arch}`
  if (!esbuild.manifest.optionalDependencies?.[native]) throw new Error(`Unsupported Canvas platform: ${native}`)
  const binary = copyPackage(native, createRequire(join(esbuild.root, 'package.json')))
  if (binary.manifest.version !== esbuild.manifest.version) throw new Error('esbuild native package version mismatch')
  copyPackage('react')
  const reactDom = copyPackage('react-dom')
  // ReactDOM's production scheduler is its only non-peer dependency; follow the installed version.
  for (const name of Object.keys(reactDom.manifest.dependencies ?? {})) {
    copyPackage(name, createRequire(join(reactDom.root, 'package.json')))
  }
  cpSync(join(repository, 'scripts/loom-canvas'), join(destination, 'scripts/loom-canvas'), {
    recursive: true, dereference: true,
    filter: source => basename(source) !== '.tmp' && !basename(source).endsWith('.test.mjs'),
  })
  return { nativePackage: native }
}

export async function serverPiRuntime(repository, target, configured = process.env.LOOM_PI_RUNTIME_DIR) {
  const root = resolve(configured || join(repository, 'resources/runtime/pi'))
  if (!existsSync(join(root, 'pi-bundle.json'))) {
    throw new Error('Server requires a pre-staged Pi bundle: run scripts/package-embedded-pi.mjs on the native runner, or set LOOM_PI_RUNTIME_DIR to its verified output')
  }
  // Reuse the existing manifest, closure and secret-path verifier; never launch an agent while packaging.
  const { manifest } = await verifyBundledPi({ root, launchCheck: false })
  // The manifest records the Rust target names (`x86_64`/`aarch64`, `windows`/`macos`) that
  // package-embedded-pi.mjs and Core verify, never Node's `x64`/`arm64`, `win32`/`darwin` spelling.
  const platform = hostPlatform(target.platform)
  const arch = hostArch(target.arch)
  if (manifest.platform !== platform || manifest.arch !== arch || !manifest.closureComplete) {
    throw new Error(`Server Pi bundle must be a complete native-platform closure (bundle ${manifest.platform}-${manifest.arch}, server target ${platform}-${arch})`)
  }
  return root
}

export function stageServerPiRuntime(root, destination) {
  cpSync(root, join(destination, 'runtime/pi'), { recursive: true, dereference: true })
}

// Desktop packaging reuses the Server closure verbatim instead of staging a second
// wheel: electron-builder copies `scripts/` and `node_modules/` into the App's
// Resources root, the same release-root shape the Server package and the container
// image already keep (`scripts/loom-canvas/compile-canvas.mjs` beside
// `node_modules/esbuild`). The compiler resolves esbuild, react and react-dom by
// walking up from `scripts/loom-canvas`, so both directories must stay siblings.
const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (invokedDirectly) {
  stageCanvasRuntimeForPackaging(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}

async function stageCanvasRuntimeForPackaging(arguments_) {
  const usage = 'Usage: node scripts/lib/server-canvas-runtime.mjs --destination out/canvas-runtime [--platform <darwin|win32>] [--arch <arm64|x64>]'
  const options = { destination: undefined, platform: process.platform, arch: process.arch }
  for (let index = 0; index < arguments_.length; index += 2) {
    const name = arguments_[index]
    const value = arguments_[index + 1]
    if (!['--destination', '--platform', '--arch'].includes(name) || value === undefined) {
      throw new Error(`Unknown or incomplete Canvas staging option: ${String(name)}\n${usage}`)
    }
    options[name.slice(2)] = value
  }
  if (options.destination === undefined) throw new Error(`--destination is required\n${usage}`)
  // The esbuild closure is host-native (`@esbuild/${process.platform}-${process.arch}`),
  // so a package for another platform or architecture must fail instead of shipping
  // one machine's binary under another machine's name.
  if (options.platform !== process.platform || options.arch !== process.arch) {
    throw new Error(`Canvas runtime staging must run on its native platform and architecture (@esbuild/${process.platform}-${process.arch}); requested ${options.platform}-${options.arch}`)
  }
  const root = resolve(import.meta.dirname, '..', '..')
  const destination = resolve(root, options.destination)
  // Staging deletes the two subtrees it owns, so the target may only ever be a
  // new directory under `out/`: a build output, never a source tree.
  const inside = relative(join(root, 'out'), destination)
  // `relative` returns the absolute destination itself when the two paths sit on
  // different Windows drives, so an absolute remnant must be rejected as well.
  if (inside === '' || isAbsolute(inside) || inside.startsWith('..')) {
    throw new Error(`--destination must name a subdirectory of out/, such as out/canvas-runtime: ${destination}`)
  }
  rmSync(join(destination, 'node_modules'), { recursive: true, force: true })
  rmSync(join(destination, 'scripts/loom-canvas'), { recursive: true, force: true })
  const { nativePackage } = stageCanvasRuntime(root, destination)
  console.log(`Canvas runtime staged at ${destination} (native ${nativePackage})`)
}
