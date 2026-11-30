import { dirname, join } from 'node:path'

// Program spellings of one packaged generation.
//
// The brand rename changed program and bundle names, but not data locations,
// env names or protocols, so an acceptance that drives a packaged App must name
// the programs of the generation it was actually handed: the current package
// ships the LOOM spelling, and a pre-rename baseline package ships the Rovai one.
// The generation is always read from the tree that exists, never from a flag,
// and nothing here is a fallback for "any name".
//
// Layout facts this table encodes:
// * macOS: electron-builder derives `CFBundleExecutable` from the platform
//   `executableName` when the project sets one. The current project sets none
//   for mac, so the binary is `Contents/MacOS/LOOM` inside `LOOM.app`. The
//   pre-rename package set `Rovai AI`, hence `Rovai AI.app/…/Rovai AI`.
// * Windows: the current project sets `build.win.executableName` to `Loom`,
//   so the App image is `Loom.exe`; the pre-rename package produced
//   `Rovai-ai.exe`.
// * The bundled sidecars follow the same rename (`rovai-core` → `loom-core`).
//   Their on-disk data (database, lock file, userData directory) and the
//   `ROVAI_*` environment names are intentionally unchanged.
export const PACKAGE_GENERATIONS = {
  loom: {
    macBundle: 'LOOM.app',
    macExecutable: 'LOOM',
    windowsExecutable: 'Loom.exe',
    core: 'loom-core',
    host: 'loom-host',
    cli: 'loom',
    // The visible product name each generation renders, plus what guide.js
    // displays when `app.getName()` is unset (packaged Apps set it).
    productNames: ['LOOM', 'loom']
  },
  rovai: {
    macBundle: 'Rovai AI.app',
    macExecutable: 'Rovai AI',
    windowsExecutable: 'Rovai-ai.exe',
    core: 'rovai-core',
    host: 'rovai-host',
    cli: 'rovai',
    productNames: ['Rovai AI']
  }
}

export const CURRENT_PACKAGE_GENERATION = 'loom'
export const PACKAGE_GENERATION_NAMES = Object.keys(PACKAGE_GENERATIONS)

function normalizeGeneration(value) {
  const generation = String(value).trim().toLowerCase()
  if (!Object.hasOwn(PACKAGE_GENERATIONS, generation)) {
    throw new Error(
      `unknown package generation ${JSON.stringify(value)}; expected one of `
        + PACKAGE_GENERATION_NAMES.join(', ')
    )
  }
  return generation
}

/** The generation a macOS App bundle or Windows App image name belongs to, else null. */
export function packageGenerationFromName(name) {
  const value = String(name).trim()
  if (value === '') return null
  for (const [generation, layout] of Object.entries(PACKAGE_GENERATIONS)) {
    const candidates = [
      layout.macBundle,
      layout.macBundle.replace(/\.app$/u, ''),
      layout.macExecutable,
      layout.windowsExecutable
    ]
    if (candidates.includes(value)) return generation
  }
  return null
}

/**
 * Resolve the generation to drive and the programs that go with it.
 *
 * `requested` is an explicit caller decision (argv or env) and is authoritative
 * when present. `inferredFrom` is the App bundle or image name that was actually
 * found on disk; it is only consulted when no explicit generation was given, so
 * an unrecognised path can never silently select a generation. With neither,
 * the current package is assumed.
 */
export function resolvePackageGeneration({ platform = process.platform, requested, inferredFrom } = {}) {
  let generation
  if (requested !== undefined && requested !== null && String(requested).trim() !== '') {
    generation = normalizeGeneration(requested)
    const inferred = inferredFrom === undefined || inferredFrom === null
      ? null
      : packageGenerationFromName(inferredFrom)
    if (inferred && inferred !== generation) {
      throw new Error(
        `explicit package generation ${generation} contradicts ${JSON.stringify(String(inferredFrom))}`
      )
    }
  } else if (inferredFrom !== undefined && inferredFrom !== null) {
    generation = packageGenerationFromName(inferredFrom)
    if (!generation) {
      throw new Error(
        `cannot infer the package generation of ${JSON.stringify(String(inferredFrom))}; `
          + `pass an explicit generation (${PACKAGE_GENERATION_NAMES.join(' | ')})`
      )
    }
  } else {
    generation = CURRENT_PACKAGE_GENERATION
  }
  return { generation, layout: PACKAGE_GENERATIONS[generation], platform }
}

/** The App image Electron starts for this generation. */
export function appExecutablePath(appPath, { generation, platform = process.platform }) {
  const { layout } = resolvePackageGeneration({ platform, requested: generation })
  return platform === 'win32'
    ? appPath
    : join(appPath, 'Contents', 'MacOS', layout.macExecutable)
}

/** The Core bundled inside a macOS App bundle for this generation. */
export function bundledMacCorePath(appPath, { generation }) {
  const { layout } = resolvePackageGeneration({ platform: 'darwin', requested: generation })
  return join(appPath, 'Contents', 'Resources', 'bin', layout.core)
}

/** The Core staged next to an unpacked/loose Windows App image. */
export function bundledWindowsCorePath(appPath, { generation }) {
  const { layout } = resolvePackageGeneration({ platform: 'win32', requested: generation })
  return join(dirname(appPath), 'resources', 'bin', `${layout.core}.exe`)
}

/** The Host bundled inside a macOS App bundle for this generation. */
export function bundledMacHostPath(appPath, { generation }) {
  const { layout } = resolvePackageGeneration({ platform: 'darwin', requested: generation })
  return join(appPath, 'Contents', 'Resources', 'bin', layout.host)
}

export function generationProductNames(generation) {
  return PACKAGE_GENERATIONS[normalizeGeneration(generation)].productNames
}
