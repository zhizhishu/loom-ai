import { basename, dirname, join, resolve } from 'node:path'

import { PACKAGE_GENERATIONS } from './package-generation.mjs'
import { hostSidecarTargetKey, sidecarTarget, stagedSidecarPath } from './sidecar-targets.mjs'

// One owner for "where is the Core program".
//
// There is exactly one program generation. A LOOM build ships `loom-core`,
// `loom-host` and `loom`; an older product's program names are not a second
// generation, are never resolved and are refused by name. This module never
// keeps a LOOM/foreign mapping and never restates a Core, Host or CLI spelling:
// it reads the one generation table.
//
// Contract:
// * Pure path arithmetic. Nothing here reads the environment, spawns a process,
//   creates a file or probes for existence: a path is a decision about where a
//   program belongs, not a claim that it was built. Callers that need existence
//   facts ask the filesystem themselves.
// * No existence-based fallback. A program of another generation that happens to
//   sit next to a missing `loom-core` never rescues a lookup.
// * An unknown generation name is refused, never mapped to the current one.

export const DEBUG_CORE_DIRECTORY = Object.freeze(['target', 'debug'])

const PROGRAM_LAYOUT = PACKAGE_GENERATIONS.loom

function assertCurrentGeneration({ generation, inferredFrom } = {}) {
  if (generation !== undefined && generation !== null && String(generation).trim() !== '') {
    if (String(generation).trim().toLowerCase() !== 'loom') {
      throw new Error(`unknown package generation ${JSON.stringify(String(generation))}; LOOM is the only generation`)
    }
  }
  if (inferredFrom !== undefined && inferredFrom !== null && String(inferredFrom).trim() !== '') {
    const name = String(inferredFrom).trim()
    const shipped = [PROGRAM_LAYOUT.macBundle, PROGRAM_LAYOUT.macExecutable, PROGRAM_LAYOUT.windowsExecutable]
    if (!shipped.includes(name)) {
      throw new Error(`cannot infer the package generation of ${JSON.stringify(name)}`)
    }
  }
  return 'loom'
}

function hostTargetKey(platform, arch) {
  return hostSidecarTargetKey(platform, arch)
}

/**
 * The executable suffix a target or a host platform requires.
 *
 * The suffix follows the target, never the host: a `windows-x64` Core staged on
 * macOS is still `loom-core.exe`.
 */
function executableSuffixFor({ targetKey, platform }) {
  if (targetKey !== undefined && targetKey !== null && String(targetKey).trim() !== '') {
    return sidecarTarget(targetKey).executableSuffix
  }
  // A debug build is a host build, so the host platform decides the suffix. It
  // never needs a sidecar target: Linux has none, and `cargo build` still writes
  // `loom-core` there.
  return platform === 'win32' ? '.exe' : ''
}

/**
 * The debug Core an un-packaged run starts: `<repositoryRoot>/target/debug/loom-core`
 * (`loom-core.exe` on Windows).
 */
export function debugCorePath({
  repositoryRoot,
  generation,
  platform = process.platform,
  override
} = {}) {
  if (repositoryRoot === undefined || repositoryRoot === null || String(repositoryRoot).trim() === '') {
    throw new Error('debugCorePath requires the repositoryRoot of the build tree')
  }
  assertCurrentGeneration({ generation })
  if (override !== undefined && override !== null && String(override).trim() !== '') {
    return resolve(String(override))
  }
  const suffix = executableSuffixFor({ platform })
  return resolve(repositoryRoot, ...DEBUG_CORE_DIRECTORY, `${PROGRAM_LAYOUT.core}${suffix}`)
}

/**
 * The Core staged next to the App: `<repositoryRoot>/resources/bin/<target>/<core>[.exe]`.
 *
 * `targetKey` defaults to this host's sidecar target, and the suffix follows the
 * target rather than the host so a staged Windows Core keeps `.exe` on any
 * developer machine.
 */
export function stagedCorePath({ repositoryRoot, targetKey, generation, platform, arch } = {}) {
  if (repositoryRoot === undefined || repositoryRoot === null || String(repositoryRoot).trim() === '') {
    throw new Error('stagedCorePath requires the repositoryRoot of the staging tree')
  }
  assertCurrentGeneration({ generation })
  const resolvedTarget = targetKey === undefined || targetKey === null || String(targetKey).trim() === ''
    ? hostTargetKey(platform, arch)
    : targetKey
  return stagedSidecarPath(repositoryRoot, PROGRAM_LAYOUT.core, resolvedTarget)
}

/**
 * The Core inside a packaged App.
 *
 * macOS reads `<appPath>/Contents/Resources/bin/loom-core`; Windows reads the
 * loose App image beside `resources/bin/loom-core.exe`. The App basename must be
 * one of the shipped LOOM names, so an App of another generation is refused
 * instead of being mapped onto this one.
 */
export function packagedCorePath({
  appPath,
  generation,
  platform
} = {}) {
  if (appPath === undefined || appPath === null || String(appPath).trim() === '') {
    throw new Error('packagedCorePath requires the App bundle or App image path')
  }
  const name = basename(String(appPath))
  const resolvedPlatform = platform === undefined || platform === null || String(platform).trim() === ''
    ? (name.toLowerCase().endsWith('.exe') ? 'win32' : 'darwin')
    : platform
  if (resolvedPlatform !== 'darwin' && resolvedPlatform !== 'win32') {
    throw new Error(`a packaged Core only exists for darwin or win32, not ${JSON.stringify(resolvedPlatform)}`)
  }
  assertCurrentGeneration({ generation, inferredFrom: name })
  if (resolvedPlatform === 'win32') {
    // One image path owns both the layout and the generation. A separate Core
    // path parameter could point into another package's tree, so the helper
    // deliberately has no such escape hatch.
    return join(dirname(String(appPath)), 'resources', 'bin', `${PROGRAM_LAYOUT.core}.exe`)
  }
  return join(String(appPath), 'Contents', 'Resources', 'bin', PROGRAM_LAYOUT.core)
}

/**
 * The generation whose Core program `name` is, else null.
 *
 * A harness may select a Core by absolute path instead of letting this module
 * build one, so the generation is read back from the file name that was chosen.
 * Only the one shipped Core spelling qualifies; any other name is unknown.
 */
export function coreGenerationFromName(name) {
  const value = basename(String(name ?? '').trim())
  if (value === '') return null
  return value === PROGRAM_LAYOUT.core || value.toLowerCase() === `${PROGRAM_LAYOUT.core}.exe` ? 'loom' : null
}

/**
 * The builtin CLI that ships beside the Core at `corePath`.
 *
 * Core runs the Agent CLI that sits next to its own executable, so a harness that
 * hands Core one specific build must name that build's CLI instead of the
 * current one. The CLI follows the Core file's own suffix. A Core file name
 * that is not the shipped spelling is refused rather than silently mapped.
 */
export function cliBesideCore(corePath, { generation } = {}) {
  return siblingBesideCore(corePath, 'cli', 'cliBesideCore', { generation })
}

/** The Host that ships beside the selected Core. */
export function hostBesideCore(corePath, { generation } = {}) {
  return siblingBesideCore(corePath, 'host', 'hostBesideCore', { generation })
}

function siblingBesideCore(corePath, programKey, callerName, { generation } = {}) {
  if (corePath === undefined || corePath === null || String(corePath).trim() === '') {
    throw new Error(`${callerName} requires the path of the Core program it runs beside`)
  }
  const program = resolve(String(corePath))
  const file = basename(program)
  if (generation !== undefined && generation !== null && String(generation).trim() !== '') {
    assertCurrentGeneration({ generation })
  } else if (coreGenerationFromName(file) === null) {
    throw new Error(`${callerName} cannot infer the package generation of ${JSON.stringify(file)}`)
  }
  const suffix = file.toLowerCase().endsWith('.exe') ? '.exe' : ''
  return join(dirname(program), `${PROGRAM_LAYOUT[programKey]}${suffix}`)
}

/** The debug program names: the Core and the builtin CLI. */
export function debugProgramPaths({ repositoryRoot, generation, platform = process.platform } = {}) {
  assertCurrentGeneration({ generation })
  const suffix = platform === 'win32' ? '.exe' : ''
  const directory = resolve(String(repositoryRoot), ...DEBUG_CORE_DIRECTORY)
  return {
    generation: 'loom',
    core: join(directory, `${PROGRAM_LAYOUT.core}${suffix}`),
    cli: join(directory, `${PROGRAM_LAYOUT.cli}${suffix}`)
  }
}

// Re-exported for the call sites that made the generation decision here; the
// name table itself lives in package-generation.mjs.
export { CURRENT_PACKAGE_GENERATION, PACKAGE_GENERATION_NAMES, packageGenerationFromName } from './package-generation.mjs'
