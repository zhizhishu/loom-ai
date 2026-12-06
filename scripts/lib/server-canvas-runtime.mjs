// Standalone runtime closure: copy only Canvas production packages, not the checkout's node_modules.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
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
