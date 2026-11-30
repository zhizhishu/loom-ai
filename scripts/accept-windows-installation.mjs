import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, createReadStream, existsSync, openSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Windows installer acceptance requires a native Windows x64 host')
}

const root = resolve(import.meta.dirname, '..')
const packageMetadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const executableName = packageMetadata.build.win.executableName ?? packageMetadata.build.productName
const installer = join(
  root,
  'dist',
  packageMetadata.build.win.artifactName
    .replaceAll('${productName}', packageMetadata.build.productName)
    .replaceAll('${name}', packageMetadata.name)
    .replaceAll('${version}', packageMetadata.version)
    .replaceAll('${arch}', 'x64')
    .replaceAll('${ext}', 'exe')
)
if (!existsSync(installer)) throw new Error(`Windows installer is missing: ${installer}`)
const baselineInstaller = process.env.ROVAI_WINDOWS_UPGRADE_BASE_INSTALLER
  ? resolve(process.env.ROVAI_WINDOWS_UPGRADE_BASE_INSTALLER)
  : installer
if (!existsSync(baselineInstaller)) {
  throw new Error(`Windows upgrade baseline installer is missing: ${baselineInstaller}`)
}
const crossVersionUpgrade = baselineInstaller.toLocaleLowerCase() !== installer.toLocaleLowerCase()

// The Built-in Tool contract is read from Core's own constants, exactly as
// scripts/verify-windows-release.mjs does, so this acceptance never restates a
// version that Core already owns. The CLI names itself `rovai` on the wire
// (`rovai <version> contract-vN ipc-vM`); only that first field is frozen and
// the two protocol fields follow Core.
const builtinTransportSource = await readFile(
  join(root, 'crates', 'rovai-core', 'src', 'builtin_tool_transport.rs'),
  'utf8'
)
const builtinToolContractVersion = Number(builtinTransportSource.match(
  /BUILTIN_TOOL_CONTRACT_VERSION: u32 = (\d+);/u
)?.[1])
const builtinToolIpcProtocolVersion = Number(builtinTransportSource.match(
  /BUILTIN_TOOL_IPC_PROTOCOL_VERSION: u32 = (\d+);/u
)?.[1])
if (!Number.isSafeInteger(builtinToolContractVersion)
    || !Number.isSafeInteger(builtinToolIpcProtocolVersion)) {
  throw new Error('Current Built-in Tool transport constants were not found')
}

const preexisting = installedRovaiEntries()
if (preexisting.length > 0) {
  throw new Error(`refusing to replace an existing LOOM installation: ${JSON.stringify(preexisting)}`)
}

const programRoot = join(process.env.LOCALAPPDATA ?? '', 'Programs')
const installCandidates = [
  join(programRoot, packageMetadata.build.productName),
  join(programRoot, packageMetadata.name),
  // A program directory left by a pre-rename build must still be refused.
  join(programRoot, 'Rovai AI')
]
if (installCandidates.some((candidate) => existsSync(candidate))) {
  throw new Error('refusing to replace a pre-existing LOOM program directory')
}

const fixtureRoot = await mkdtemp(join(tmpdir(), 'rovai-windows-install-accept-'))
const outputRoot = join(root, 'dist', 'windows-installation-acceptance')
const reportPath = join(outputRoot, 'installation-report.json')
await mkdir(outputRoot, { recursive: true })
const report = {
  schemaVersion: 2,
  installer,
  baselineInstaller,
  crossVersionUpgrade,
  fixtureRoot,
  outputRoot,
  cleanInstall: false,
  onboarding: 'not_run',
  upgrade: false,
  runningAppUpgrade: null,
  defaultUninstallRetainedData: false,
  installedFiles: {},
  result: 'running'
}
let installDirectory = null
let baselineLayout = null
let runningUpgradeApp = null

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`${basename(command)} failed (${result.status}): ${output}`)
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
}

// The uninstall registration is matched by both display-name generations: an
// upgrade baseline installer may be an older Rovai-named build, and the current
// build is LOOM-named. Detect the same entries as before plus the new name, so
// the refusal/cleanup checks never shrink.
function installedRovaiEntries() {
  const script = [
    "$entries = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue",
    "$entries = @($entries | Where-Object { $_.DisplayName -like '*LOOM*' -or $_.DisplayName -like '*Rovai*' } | Select-Object DisplayName, DisplayVersion, InstallLocation, UninstallString)",
    '$entries | ConvertTo-Json -Compress'
  ].join('; ')
  const output = run('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
  ], { env: windowsPowerShellEnvironment() })
  if (!output) return []
  const parsed = JSON.parse(output)
  return Array.isArray(parsed) ? parsed : [parsed]
}

function windowsPowerShellEnvironment(overrides = {}) {
  const environment = { ...process.env, ...overrides }
  for (const key of Object.keys(environment)) {
    if (key.toLowerCase() === 'psmodulepath') delete environment[key]
  }
  return environment
}

async function sha256(path) {
  const hash = createHash('sha256')
  await new Promise((resolveHash, rejectHash) => {
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .once('error', rejectHash)
      .once('end', resolveHash)
  })
  return hash.digest('hex')
}

async function locateInstallation() {
  const registryDirectory = installedRovaiEntries()
    .map((entry) => entry.InstallLocation)
    .find((value) => typeof value === 'string' && value.length > 0)
  const candidates = registryDirectory ? [registryDirectory, ...installCandidates] : installCandidates
  // Either generation is recognised, because the baseline phase may install a
  // pre-rename build and the upgrade phase must land on the same directory.
  return candidates.find((candidate) => (
    Object.values(PROGRAM_LAYOUTS).some((layout) => existsSync(join(candidate, layout.app)))
  )) ?? null
}

// Program names are the one part of an installed layout that depends on the
// build generation. A pre-rename baseline installs an App executable and a
// resources/bin payload under the Rovai spelling; the current build installs the
// LOOM spelling. Both generations are described here once, so the baseline phase
// (which must recognise the old layout completely) and the post-upgrade phase
// (which must demand the new one) never disagree, and neither can hide a missing
// file behind a skipped hash comparison.
const PROGRAM_LAYOUTS = {
  loom: {
    app: 'Loom.exe',
    core: join('resources', 'bin', 'loom-core.exe'),
    host: join('resources', 'bin', 'loom-host.exe'),
    cli: join('resources', 'bin', 'loom.exe')
  },
  rovai: {
    app: 'Rovai AI.exe',
    core: join('resources', 'bin', 'rovai-core.exe'),
    host: join('resources', 'bin', 'rovai-host.exe'),
    cli: join('resources', 'bin', 'rovai.exe')
  }
}

// The layout generation an installer produced is read from the installation it
// actually created, never from a flag or an environment variable. An App
// executable plus a complete resources/bin payload of the same generation is the
// only accepted shape; a mixed or partial tree is an error, because it would
// otherwise let the upgrade step 'fix' a broken baseline silently.
function detectProgramLayout(directory) {
  const matches = Object.entries(PROGRAM_LAYOUTS)
    .filter(([, layout]) => existsSync(join(directory, layout.app)))
    .map(([generation]) => generation)
  if (matches.length === 0) {
    throw new Error(`installed layout is not recognisable in ${directory}: `
      + Object.values(PROGRAM_LAYOUTS).map((layout) => layout.app).join(' or '))
  }
  if (matches.length > 1) {
    throw new Error(`installed directory carries more than one program generation: ${matches.join(', ')}`)
  }
  const generation = matches[0]
  const layout = PROGRAM_LAYOUTS[generation]
  const missing = ['core', 'host', 'cli']
    .filter((name) => !existsSync(join(directory, layout[name])))
  if (missing.length > 0) {
    throw new Error(`installed ${generation} layout is incomplete, missing: `
      + missing.map((name) => layout[name]).join(', '))
  }
  return { generation, layout }
}

// Resolve the four programs of one installed layout. `compareWithCurrentPayload`
// is only ever true for the current generation: an older baseline ships
// different bytes on purpose, so its own layout is still walked in full and
// hashed, and only the comparison against dist/ is skipped.
async function installedFileEvidence(directory, { generation, layout }, { compareWithCurrentPayload = true } = {}) {
  if (generation !== 'loom' && compareWithCurrentPayload) {
    throw new Error(`a ${generation} baseline cannot be compared with the current loom payload`)
  }
  const files = {
    app: join(directory, layout.app),
    core: join(directory, layout.core),
    host: join(directory, layout.host),
    cli: join(directory, layout.cli)
  }
  const unpacked = {
    app: join(root, 'dist', 'win-unpacked', `${executableName}.exe`),
    core: join(root, 'dist', 'win-unpacked', 'resources', 'bin', 'loom-core.exe'),
    host: join(root, 'dist', 'win-unpacked', 'resources', 'bin', 'loom-host.exe'),
    cli: join(root, 'dist', 'win-unpacked', 'resources', 'bin', 'loom.exe')
  }
  const evidence = { generation }
  for (const [name, path] of Object.entries(files)) {
    if (!existsSync(path)) throw new Error(`installed ${name} is missing: ${path}`)
    const installedHash = await sha256(path)
    const unpackedHash = compareWithCurrentPayload ? await sha256(unpacked[name]) : null
    if (unpackedHash && installedHash !== unpackedHash) {
      throw new Error(`installed ${name} differs from verified unpacked payload`)
    }
    evidence[name] = { path, bytes: (await stat(path)).size, sha256: installedHash }
  }
  return evidence
}

// Only the current generation is required to answer the current CLI contract.
// A baseline built before the rename does not speak it, and asking it to would
// turn a legitimate cross-version upgrade into a failure of the wrong phase.
// The CLI path is the resolved one for the directory being inspected, so the
// probe never falls back to a name the layout does not declare.
async function assertCurrentCliContract(cliPath) {
  const version = run(cliPath, ['--version'])
  const expected =
    `rovai ${packageMetadata.version} contract-v${builtinToolContractVersion} ipc-v${builtinToolIpcProtocolVersion}`
  if (version.trim() !== expected) {
    throw new Error(`installed CLI is incompatible: ${version} (expected ${expected})`)
  }
  return version
}

async function waitForUninstall(directory, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!Object.values(PROGRAM_LAYOUTS).some((layout) => existsSync(join(directory, layout.app)))
        && installedRovaiEntries().length === 0) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 200))
  }
  throw new Error('per-user uninstall did not finish within the acceptance timeout')
}

function launchRunningUpgradeApp(executable, corePath, dataRoot, logPath) {
  // The Core bundled next to this App prepares its isolated data root; it is a
  // bundled program path, not a user-visible one, so it is the Core of the
  // installed layout being upgraded. A pre-rename baseline ships rovai-core.exe
  // and has no loom-core.exe at all, so the generation is never assumed here.
  const preparer = corePath
  run(preparer, ['--prepare-windows-data-root', dataRoot])
  const logHandle = openSync(logPath, 'w')
  try {
    const child = spawn(executable, [`--user-data-dir=${dataRoot}`], {
      cwd: dirname(executable),
      env: {
        ...process.env,
        ROVAI_ALLOW_ISOLATED_INSTANCE: '1'
      },
      stdio: ['ignore', 'ignore', logHandle]
    })
    return { child, logPath }
  } finally {
    closeSync(logHandle)
  }
}

async function waitForMainWindow(processId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  const script = [
    '$process = Get-Process -Id ([int]$env:ROVAI_ACCEPT_PID) -ErrorAction SilentlyContinue',
    'if ($null -ne $process -and $process.MainWindowHandle -ne 0) { exit 0 }',
    'exit 1'
  ].join('; ')
  while (Date.now() < deadline) {
    if (!processExists(processId)) throw new Error('installed App exited before creating its main window')
    const result = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
    ], {
      cwd: root,
      env: windowsPowerShellEnvironment({ ROVAI_ACCEPT_PID: String(processId) }),
      windowsHide: true,
      stdio: 'ignore'
    })
    if (!result.error && result.status === 0) return
    await delay(250)
  }
  throw new Error('installed App did not create a main window before the upgrade timeout')
}

async function waitForExpectedProcessTree(parentPid, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let descendants = []
  while (Date.now() < deadline) {
    descendants = descendantProcessIds(parentPid)
    if (descendants.length >= 3) return descendants
    if (!processExists(parentPid)) throw new Error('installed App exited before its process tree was ready')
    await delay(250)
  }
  throw new Error(`installed App did not own the expected process tree: ${descendants.join(', ')}`)
}

function descendantProcessIds(parentPid) {
  const discovered = []
  const queue = [parentPid]
  while (queue.length > 0) {
    const parent = queue.shift()
    const result = spawnSync('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent}' | Select-Object -ExpandProperty ProcessId`
    ], {
      cwd: root,
      encoding: 'utf8',
      env: windowsPowerShellEnvironment(),
      windowsHide: true
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`could not inspect App process tree: ${combinedOutput(result)}`)
    }
    const children = String(result.stdout ?? '')
      .split(/\s+/u)
      .filter(Boolean)
      .map(Number)
      .filter(Number.isFinite)
    for (const child of children) {
      if (discovered.includes(child)) continue
      discovered.push(child)
      queue.push(child)
    }
  }
  return discovered
}

async function waitForProcessesExited(processIds, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (processIds.every((processId) => !processExists(processId))) return
    await delay(50)
  }
  const remaining = processIds.filter(processExists)
  throw new Error(`running-App upgrade left processes alive: ${remaining.join(', ')}`)
}

function processExists(processId) {
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

function parseShutdownResult(log) {
  // The main process writes this prefix; it is the App's log channel, not the
  // packaged program name, so it keeps its existing spelling.
  const prefix = '[rovai-core] controlled shutdown result '
  const line = log.split(/\r?\n/u).findLast((candidate) => candidate.includes(prefix))
  if (!line) return null
  try {
    return JSON.parse(line.slice(line.indexOf(prefix) + prefix.length))
  } catch {
    return null
  }
}

function stopProcessTree(processId) {
  if (!processId || !processExists(processId)) return
  spawnSync('taskkill.exe', ['/PID', String(processId), '/T', '/F'], {
    windowsHide: true,
    stdio: 'ignore'
  })
}

function combinedOutput(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}

function compareReleaseVersions(left, right) {
  const parse = (value) => {
    const match = String(value).match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u)
    if (!match) throw new Error(`installer acceptance could not parse release version: ${value}`)
    return match.slice(1).map(Number)
  }
  const leftParts = parse(left)
  const rightParts = parse(right)
  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index]
  }
  return 0
}

try {
  run(baselineInstaller, ['/S'])
  installDirectory = await locateInstallation()
  if (!installDirectory) throw new Error('clean install did not create the expected per-user program directory')
  const baselineEntry = installedRovaiEntries()
    .find((entry) => resolve(entry.InstallLocation ?? '').toLocaleLowerCase()
      === resolve(installDirectory).toLocaleLowerCase())
  const baselineVersion = baselineEntry?.DisplayVersion ?? null
  if (crossVersionUpgrade
      && (!baselineVersion || compareReleaseVersions(baselineVersion, packageMetadata.version) >= 0)) {
    throw new Error(
      `ROVAI_WINDOWS_UPGRADE_BASE_INSTALLER did not install an older version: ${baselineVersion ?? 'unknown'}`
    )
  }
  report.baselineVersion = baselineVersion
  // The baseline phase recognises one complete installed layout: a same-version
  // run installs the current loom layout, a cross-version run installs the old
  // rovai layout. The generation is read from the tree that was just created,
  // and every program of that generation must be present and hashed. Only the
  // byte-for-byte comparison with dist/ is limited to the same-version case.
  baselineLayout = detectProgramLayout(installDirectory)
  report.baselineLayout = baselineLayout.generation
  report.installedFiles = await installedFileEvidence(installDirectory, baselineLayout, {
    compareWithCurrentPayload: baselineLayout.generation === 'loom'
  })
  if (baselineLayout.generation === 'loom') await assertCurrentCliContract(report.installedFiles.cli.path)
  report.cleanInstall = true

  // The App the onboarding acceptance drives is the one the baseline installer
  // actually placed, by its own name, not the current build's executable name.
  const baselineAppPath = join(installDirectory, baselineLayout.layout.app)
  if (!existsSync(baselineAppPath)) throw new Error(`baseline App is missing: ${baselineAppPath}`)
  // The same installed layout also names the Core that prepares the isolated
  // data root onboarding needs. It is passed explicitly so the driver never
  // assumes a current-generation program name next to a baseline App.
  const baselinePreparerPath = join(installDirectory, baselineLayout.layout.core)
  if (!existsSync(baselinePreparerPath)) {
    throw new Error(`baseline Core is missing: ${baselinePreparerPath}`)
  }
  const onboarding = spawnSync(process.execPath, [
    join(root, 'scripts', 'accept-onboarding-ui.mjs'),
    baselineAppPath,
    // The installed layout is already known here, so the driver is told which
    // generation to assert instead of re-inferring it from a name. The welcome
    // heading, App image and bucketed Core all follow this one decision.
    '--generation', baselineLayout.generation
  ], {
    cwd: root,
    env: {
      ...process.env,
      ROVAI_ONBOARDING_ACCEPT_FIXTURE_ROOT: fixtureRoot,
      ROVAI_ONBOARDING_ACCEPT_OUTPUT_DIR: outputRoot,
      ROVAI_ONBOARDING_ACCEPT_DEBUG_PORT: '9589',
      ROVAI_ONBOARDING_ACCEPT_WINDOWS_CORE: baselinePreparerPath,
      ROVAI_ONBOARDING_ALLOW_PLATFORM_BLOCKED: '1'
    },
    stdio: 'inherit'
  })
  if (onboarding.error) throw onboarding.error
  if (onboarding.status !== 0) throw new Error(`installed App onboarding acceptance failed (${onboarding.status})`)
  const onboardingReport = JSON.parse(await readFile(join(outputRoot, 'report.json'), 'utf8'))
  report.onboarding = onboardingReport.runtime?.platformBlocked
    ? 'blocked_by_runtime_platform_admission'
    : 'completed'

  const persistedOnboarding = join(fixtureRoot, 'user-data', 'Electron', 'User Data', 'onboarding.json')
  if (!existsSync(persistedOnboarding)) throw new Error('installed App did not persist isolated onboarding state')
  const persistedBeforeUpgrade = await sha256(persistedOnboarding)

  const runningUpgradeDataRoot = join(fixtureRoot, 'running-upgrade-data-root')
  const runningUpgradeLog = join(outputRoot, 'running-app-upgrade.log')
  // The prepared data root comes from the Core of the layout that produced this
  // App, not from a hard-coded current-generation path.
  const baselineCorePath = join(installDirectory, baselineLayout.layout.core)
  if (!existsSync(baselineCorePath)) throw new Error(`baseline Core is missing: ${baselineCorePath}`)
  runningUpgradeApp = launchRunningUpgradeApp(
    baselineAppPath,
    baselineCorePath,
    runningUpgradeDataRoot,
    runningUpgradeLog
  )
  await waitForMainWindow(runningUpgradeApp.child.pid)
  const liveDescendantPids = await waitForExpectedProcessTree(runningUpgradeApp.child.pid)
  const liveProcessIds = [runningUpgradeApp.child.pid, ...liveDescendantPids]
  const upgradeStartedAt = Date.now()
  run(installer, ['/S'])
  const upgradeElapsedMs = Date.now() - upgradeStartedAt
  await waitForProcessesExited(liveProcessIds)
  const shutdownResult = parseShutdownResult(await readFile(runningUpgradeLog, 'utf8'))
  if (shutdownResult?.forcedSignal !== null || shutdownResult?.report?.status !== 'completed') {
    throw new Error(`running-App upgrade did not observe a natural Planned Shutdown: ${JSON.stringify(shutdownResult)}`)
  }
  report.runningAppUpgrade = {
    baselineVersion,
    processCount: liveProcessIds.length,
    elapsedMs: upgradeElapsedMs,
    shutdownStatus: shutdownResult.report.status,
    forcedSignal: shutdownResult.forcedSignal
  }
  runningUpgradeApp = null

  const upgradedDirectory = await locateInstallation()
  if (upgradedDirectory !== installDirectory) throw new Error('upgrade changed the per-user install directory')
  // After the upgrade the tree must be the current generation, completely and
  // with the current bytes. A leftover rovai* program is a failure here rather
  // than something the evidence step quietly skips, and a skipped hash
  // comparison can no longer stand in for a file that was never installed.
  const upgradedLayout = detectProgramLayout(installDirectory)
  if (upgradedLayout.generation !== 'loom') {
    throw new Error(`upgrade left the ${upgradedLayout.generation} layout installed`)
  }
  if (upgradedLayout.layout.app !== `${executableName}.exe`) {
    throw new Error(`upgrade installed ${upgradedLayout.layout.app}, expected ${executableName}.exe`)
  }
  report.upgradedLayout = upgradedLayout.generation
  report.installedFiles = await installedFileEvidence(installDirectory, upgradedLayout, {
    compareWithCurrentPayload: true
  })
  report.cliVersion = await assertCurrentCliContract(report.installedFiles.cli.path)
  for (const staleGeneration of Object.keys(PROGRAM_LAYOUTS).filter((name) => name !== 'loom')) {
    const stale = PROGRAM_LAYOUTS[staleGeneration]
    const leftovers = ['app', 'core', 'host', 'cli']
      .map((name) => stale[name])
      .filter((relative) => existsSync(join(installDirectory, relative)))
    if (leftovers.length > 0) {
      throw new Error(`upgrade left stale ${staleGeneration} programs behind: ${leftovers.join(', ')}`)
    }
  }
  if (await sha256(persistedOnboarding) !== persistedBeforeUpgrade) {
    throw new Error('upgrade mutated the isolated onboarding state while the App was closed')
  }
  report.upgrade = true

  const uninstallers = (await readdir(installDirectory))
    .filter((name) => /^Uninstall .+\.exe$/i.test(name))
  if (uninstallers.length !== 1) throw new Error(`expected one uninstaller, found ${uninstallers.length}`)
  run(join(installDirectory, uninstallers[0]), ['/currentuser', '/S'])
  await waitForUninstall(installDirectory)
  for (const layout of Object.values(PROGRAM_LAYOUTS)) {
    if (existsSync(join(installDirectory, layout.app))) {
      throw new Error(`default uninstall left ${layout.app} installed`)
    }
  }
  if (installedRovaiEntries().length > 0) throw new Error('default uninstall left its HKCU uninstall registration')
  if (!existsSync(persistedOnboarding)) throw new Error('default uninstall deleted isolated user data')
  report.defaultUninstallRetainedData = true
  report.result = 'passed'
} catch (error) {
  report.result = 'failed'
  report.error = error instanceof Error ? error.stack ?? error.message : String(error)
  process.exitCode = 1
} finally {
  if (runningUpgradeApp?.child?.pid) {
    stopProcessTree(runningUpgradeApp.child.pid)
    await waitForProcessesExited([runningUpgradeApp.child.pid], 5_000).catch(() => undefined)
    runningUpgradeApp = null
  }
  if (installDirectory && existsSync(installDirectory)) {
    const remaining = await readdir(installDirectory).catch(() => [])
    const uninstaller = remaining.find((name) => /^Uninstall .+\.exe$/i.test(name))
    if (uninstaller) {
      spawnSync(join(installDirectory, uninstaller), ['/currentuser', '/S'])
      await waitForUninstall(installDirectory).catch(() => undefined)
    }
  }
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  if (report.result === 'passed') await rm(fixtureRoot, { recursive: true, force: true })
}

if (process.exitCode) console.error(`Windows installation acceptance failed; report: ${reportPath}`)
else console.log(`Windows installation acceptance passed; report: ${reportPath}`)
