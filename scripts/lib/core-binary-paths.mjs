import { basename, dirname, join, resolve } from 'node:path'

import {
  CURRENT_PACKAGE_GENERATION,
  PACKAGE_GENERATIONS,
  PACKAGE_GENERATION_NAMES,
  bundledMacCorePath,
  bundledWindowsCorePath,
  packageGenerationFromName,
  resolvePackageGeneration
} from './package-generation.mjs'
import { hostSidecarTargetKey, sidecarTarget, stagedSidecarPath } from './sidecar-targets.mjs'

// One owner for "where is the Core program for this generation".
//
// The brand rename changed the Core program name (`rovai-core` -> `loom-core`)
// but nothing else, so every caller that needs a Core path — debug builds,
// staged sidecars, packaged App bundles — asks this module instead of spelling
// a program name of its own. `PACKAGE_GENERATIONS` stays the only name table:
// this module never restates a Core, Host or CLI spelling, and it never keeps a
// second LOOM/Rovai mapping.
//
// Contract:
// * Pure path arithmetic. Nothing here reads the environment, spawns a process,
//   creates a file or probes for existence: a path is a decision about where a
//   program belongs, not a claim that it was built. Callers that need existence
//   facts ask the filesystem themselves.
// * No existence-based fallback. A `rovai-core` that happens to sit next to a
//   missing `loom-core` never rescues a current-generation lookup, and vice
//   versa. Only an explicit `generation`, an App name that is one of the two
//   shipped spellings, or the shipped Core file name a caller actually selected
//   selects the pre-rename generation.
// * The current generation is the default, so an unnamed lookup is LOOM's.
// * Unknown names are refused, never mapped to the current generation.

export const DEBUG_CORE_DIRECTORY = Object.freeze(['target', 'debug'])

/**
 * The generation every Core lookup uses unless a caller asks for Rovai.
 *
 * An explicit `generation` is authoritative. Otherwise `inferredFrom` — the App
 * bundle or image name that was actually found on disk — decides, and an
 * unrecognised name is an error rather than a silent current-generation pick.
 */
function resolveCoreGeneration({ generation, inferredFrom } = {}) {
  return resolvePackageGeneration({ requested: generation, inferredFrom })
}

function hostTargetKey(platform, arch) {
  return hostSidecarTargetKey(platform, arch)
}

function coreProgramName(generation, suffix) {
  return `${PACKAGE_GENERATIONS[generation].core}${suffix}`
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
 *
 * `generation` selects the pre-rename spelling when a caller explicitly drives a
 * Rovai baseline build; without it the current generation is used.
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
  if (generation !== undefined && generation !== null && String(generation).trim() !== '') {
    // Report an unknown generation before anything else looks wrong.
    resolvePackageGeneration({ requested: generation })
  }
  if (override !== undefined && override !== null && String(override).trim() !== '') {
    return resolve(String(override))
  }
  const { generation: resolved } = resolveCoreGeneration({ generation })
  const suffix = executableSuffixFor({ platform })
  return resolve(repositoryRoot, ...DEBUG_CORE_DIRECTORY, coreProgramName(resolved, suffix))
}

/**
 * The Core staged next to the App: `<repositoryRoot>/resources/bin/<target>/<core>[.exe]`.
 *
 * `targetKey` defaults to this host's sidecar target, and the suffix follows the
 * target rather than the host so a staged Windows Core keeps `.exe` on any
 * developer machine. A `generation` selects the pre-rename Core spelling.
 */
export function stagedCorePath({ repositoryRoot, targetKey, generation, platform, arch } = {}) {
  if (repositoryRoot === undefined || repositoryRoot === null || String(repositoryRoot).trim() === '') {
    throw new Error('stagedCorePath requires the repositoryRoot of the staging tree')
  }
  const { generation: resolved } = resolveCoreGeneration({ generation })
  const resolvedTarget = targetKey === undefined || targetKey === null || String(targetKey).trim() === ''
    ? hostTargetKey(platform, arch)
    : targetKey
  return stagedSidecarPath(repositoryRoot, PACKAGE_GENERATIONS[resolved].core, resolvedTarget)
}

/**
 * The Core inside a packaged App.
 *
 * macOS reads `<appPath>/Contents/Resources/bin/<core>`; Windows reads the loose
 * App image beside `resources/bin/<core>.exe`. The generation comes from the App
 * basename of the path that was handed in, so the answer always names the
 * programs of the package that will actually run; an App that is neither shipped
 * spelling is refused, and an explicit `generation` that contradicts the App
 * name is refused as well.
 */
export function packagedCorePath({
  appPath,
  generation,
  platform
} = {}) {
  if (appPath === undefined || appPath === null || String(appPath).trim() === '') {
    throw new Error('packagedCorePath requires the App bundle or App image path')
  }
  if (generation !== undefined && generation !== null && String(generation).trim() !== '') {
    // An unknown explicit generation fails on its own name, not on the App.
    resolvePackageGeneration({ requested: generation })
  }
  const name = basename(String(appPath))
  const resolvedPlatform = platform === undefined || platform === null || String(platform).trim() === ''
    ? (name.toLowerCase().endsWith('.exe') ? 'win32' : 'darwin')
    : platform
  if (resolvedPlatform !== 'darwin' && resolvedPlatform !== 'win32') {
    throw new Error(`a packaged Core only exists for darwin or win32, not ${JSON.stringify(resolvedPlatform)}`)
  }
  const { generation: resolved } = resolveCoreGeneration({ generation, inferredFrom: name })
  if (resolvedPlatform === 'win32') {
    // One image path owns both the layout and the generation. A separate Core
    // path parameter could point into another package generation's tree, so the
    // helper deliberately has no such escape hatch.
    return bundledWindowsCorePath(appPath, { generation: resolved })
  }
  return bundledMacCorePath(appPath, { generation: resolved })
}

/**
 * The generation whose Core program `name` is, else null.
 *
 * A harness may select a Core by absolute path (`ROVAI_QUALIFICATION_CORE_BIN`)
 * instead of letting this module build one, so the generation is read back from
 * the file name that was actually chosen. Only the two shipped Core spellings
 * qualify: an unknown name is unknown, never the current generation.
 */
export function coreGenerationFromName(name) {
  const value = basename(String(name ?? '').trim())
  if (value === '') return null
  return PACKAGE_GENERATION_NAMES.find((generation) => {
    const core = PACKAGE_GENERATIONS[generation].core
    return value === core || value.toLowerCase() === `${core}.exe`
  }) ?? null
}

/**
 * The builtin CLI that ships beside the Core at `corePath`.
 *
 * Core runs the Agent CLI that sits next to its own executable (it injects it as
 * `ROVAI_AGENT_CLI`), so a harness that hands Core one specific build must name
 * that build's CLI instead of the current one. The CLI follows the Core's
 * generation and the Core file's own suffix, so a pre-rename Core keeps
 * `rovai(.exe)` and a current Core keeps `loom(.exe)`. A Core file name that is
 * neither shipped spelling has no generation to follow and keeps the current
 * one, and an explicit `generation` (or a CLI override in the caller) still
 * wins.
 */
export function cliBesideCore(corePath, { generation } = {}) {
  return siblingBesideCore(corePath, 'cli', 'cliBesideCore', { generation })
}

/** The Host from the same generation as the selected Core. */
export function hostBesideCore(corePath, { generation } = {}) {
  return siblingBesideCore(corePath, 'host', 'hostBesideCore', { generation })
}

function siblingBesideCore(corePath, programKey, callerName, { generation } = {}) {
  if (corePath === undefined || corePath === null || String(corePath).trim() === '') {
    throw new Error(`${callerName} requires the path of the Core program it runs beside`)
  }
  const program = resolve(String(corePath))
  const file = basename(program)
  const requested = generation !== undefined && generation !== null && String(generation).trim() !== ''
    ? generation
    : coreGenerationFromName(file)
  const { generation: resolved } = resolvePackageGeneration({ requested })
  const suffix = file.toLowerCase().endsWith('.exe') ? '.exe' : ''
  return join(dirname(program), `${PACKAGE_GENERATIONS[resolved][programKey]}${suffix}`)
}

/** The debug program names of a generation: the Core and the builtin CLI. */
export function debugProgramPaths({ repositoryRoot, generation, platform = process.platform } = {}) {
  const { generation: resolved } = resolveCoreGeneration({ generation })
  const suffix = platform === 'win32' ? '.exe' : ''
  const directory = resolve(String(repositoryRoot), ...DEBUG_CORE_DIRECTORY)
  return {
    generation: resolved,
    core: join(directory, coreProgramName(resolved, suffix)),
    cli: join(directory, `${PACKAGE_GENERATIONS[resolved].cli}${suffix}`)
  }
}

export { CURRENT_PACKAGE_GENERATION, PACKAGE_GENERATION_NAMES, packageGenerationFromName }
