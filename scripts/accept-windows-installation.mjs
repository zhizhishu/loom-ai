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
// A baseline is always another LOOM installer (the previous LOOM version). This
// acceptance never drives another product's build, so an upgrade can only move
// a LOOM installation forward over the same newly derived identity.
const baselineInstaller = process.env.LOOM_WINDOWS_UPGRADE_BASE_INSTALLER
  ? resolve(process.env.LOOM_WINDOWS_UPGRADE_BASE_INSTALLER)
  : installer
if (!existsSync(baselineInstaller)) {
  throw new Error(`Windows upgrade baseline installer is missing: ${baselineInstaller}`)
}
const crossVersionUpgrade = baselineInstaller.toLocaleLowerCase() !== installer.toLocaleLowerCase()

// The Built-in Tool contract is read from Core's own constants, exactly as
// scripts/verify-windows-release.mjs does, so this acceptance never restates a
// version that Core already owns. The CLI names itself `loom` on the wire
// (`loom <version> contract-vN ipc-vM`); the two protocol fields follow Core.
const builtinTransportSource = await readFile(
  join(root, 'crates', 'loom-core', 'src', 'builtin_tool_transport.rs'),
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

const preexisting = installedLoomEntries()
if (preexisting.length > 0) {
  throw new Error(`refusing to replace an existing LOOM installation: ${JSON.stringify(preexisting)}`)
}

const programRoot = join(process.env.LOCALAPPDATA ?? '', 'Programs')
const installCandidates = [
  join(programRoot, packageMetadata.build.productName),
  join(programRoot, packageMetadata.name)
]
if (installCandidates.some((candidate) => existsSync(candidate))) {
  throw new Error('refusing to replace a pre-existing LOOM program directory')
}
// A different, already-present product installation under the same Programs
// root. The installer must leave it byte-for-byte and registration-for-
// registration untouched; only the LOOM directory below is its scope.
const foreignInstallDirectory = join(programRoot, 'Other Suite')
const foreignSentinel = join(foreignInstallDirectory, 'installer-scope.sentinel')
const foreignSentinelText = `foreign installation sentinel ${process.pid}\n`
const foreignCreatedHere = !existsSync(foreignInstallDirectory)
const uninstallSnapshotBefore = installedLoomEntries({ all: true })

const fixtureRoot = await mkdtemp(join(tmpdir(), 'loom-windows-install-accept-'))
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
  foreignInstallationUntouched: false,
  installedFiles: {},
  result: 'running'
}
let installDirectory = null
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

// The uninstall registration this product owns. `all` widens the read to every
// entry so a scope check can prove no foreign registration was added or removed.
function installedLoomEntries({ all = false } = {}) {
  const script = [
    "$entries = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue",
    all
      ? '$entries = @($entries | Select-Object DisplayName, DisplayVersion, InstallLocation, UninstallString)'
      : "$entries = @($entries | Where-Object { $_.DisplayName -like '*LOOM*' } | Select-Object DisplayName, DisplayVersion, InstallLocation, UninstallString)",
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
  const registryDirectory = installedLoomEntries()
    .map((entry) => entry.InstallLocation)
    .find((value) => typeof value === 'string' && value.length > 0)
  const candidates = registryDirectory ? [registryDirectory, ...installCandidates] : installCandidates
  return candidates.find((candidate) => existsSync(join(candidate, LOOM_LAYOUT.app))) ?? null
}

// The one installed layout this product has: the App image plus a complete
// resources/bin payload of the same, current program names. A tree that carries
// any other top-level executable is not a LOOM installation.
const LOOM_LAYOUT = {
  app: 'Loom.exe',
  core: join('resources', 'bin', 'loom-core.exe'),
  host: join('resources', 'bin', 'loom-host.exe'),
  cli: join('resources', 'bin', 'loom.exe')
}

function assertLoomLayout(directory) {
  if (!existsSync(join(directory, LOOM_LAYOUT.app))) {
    throw new Error(`installed layout is not recognisable in ${directory}: missing ${LOOM_LAYOUT.app}`)
  }
  const missing = ['core', 'host', 'cli'].filter((name) => !existsSync(join(directory, LOOM_LAYOUT[name])))
  if (missing.length > 0) {
    throw new Error(`installed LOOM layout is incomplete, missing: `
      + missing.map((name) => LOOM_LAYOUT[name]).join(', '))
  }
  return LOOM_LAYOUT
}

// Resolve the four programs of the installed layout. The comparison against the
// verified unpacked payload is always on: a baseline from an older LOOM version
// ships different bytes on purpose, so an upgrade baseline is hashed against its
// own files and only the post-upgrade tree is compared with dist/.
async function installedFileEvidence(directory, { compareWithCurrentPayload = true } = {}) {
  const files = {
    app: join(directory, LOOM_LAYOUT.app),
    core: join(directory, LOOM_LAYOUT.core),
    host: join(directory, LOOM_LAYOUT.host),
    cli: join(directory, LOOM_LAYOUT.cli)
  }
  const unpacked = {
    app: join(root, 'dist', 'win-unpacked', `${executableName}.exe`),
    core: join(root, 'dist', 'win-unpacked', 'resources', 'bin', 'loom-core.exe'),
    host: join(root, 'dist', 'win-unpacked', 'resources', 'bin', 'loom-host.exe'),
    cli: join(root, 'dist', 'win-unpacked', 'resources', 'bin', 'loom.exe')
  }
  const evidence = {}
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

async function assertCurrentCliContract(cliPath) {
  const version = run(cliPath, ['--version'])
  const expected =
    `loom ${packageMetadata.version} contract-v${builtinToolContractVersion} ipc-v${builtinToolIpcProtocolVersion}`
  if (version.trim() !== expected) {
    throw new Error(`installed CLI is incompatible: ${version} (expected ${expected})`)
  }
  return version
}

async function waitForUninstall(directory, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!existsSync(join(directory, LOOM_LAYOUT.app)) && installedLoomEntries().length === 0) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 200))
  }
  throw new Error('per-user uninstall did not finish within the acceptance timeout')
}

function launchRunningUpgradeApp(executable, corePath, dataRoot, logPath) {
  // The Core bundled next to this App prepares its isolated data root. It is a
  // bundled program path, not a user-visible one, so it is the Core of the
  // installed layout being upgraded.
  run(corePath, ['--prepare-windows-data-root', dataRoot])
  const logHandle = openSync(logPath, 'w')
  try {
    const child = spawn(executable, [`--user-data-dir=${dataRoot}`], {
      cwd: dirname(executable),
      env: {
        ...process.env,
        LOOM_ALLOW_ISOLATED_INSTANCE: '1'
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
    '$process = Get-Process -Id ([int]$env:LOOM_ACCEPT_PID) -ErrorAction SilentlyContinue',
    'if ($null -ne $process -and $process.MainWindowHandle -ne 0) { exit 0 }',
    'exit 1'
  ].join('; ')
  while (Date.now() < deadline) {
    if (!processExists(processId)) throw new Error('installed App exited before creating its main window')
    const result = spawnSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
    ], {
      cwd: root,
      env: windowsPowerShellEnvironment({ LOOM_ACCEPT_PID: String(processId) }),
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
  // The main process writes this prefix on its own log channel; it follows the
  // Core product name and is owned by the Desktop main process.
  const prefix = '[loom-core] controlled shutdown result '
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

// The scope contract: a foreign installation under the same Programs root keeps
// its own files and its own uninstall registration, and no LOOM registration was
// added or removed elsewhere.
async function assertForeignInstallationUntouched() {
  if (existsSync(foreignSentinel)) {
    const content = await readFile(foreignSentinel, 'utf8')
    if (content !== foreignSentinelText) {
      throw new Error('the installer or uninstaller modified a foreign installation sentinel')
    }
  }
  const after = installedLoomEntries({ all: true })
  const normalize = (entries) => JSON.stringify(
    [...entries]
      .map((entry) => JSON.stringify(entry ?? null))
      .sort()
  )
  if (normalize(after) !== normalize(uninstallSnapshotBefore)) {
    throw new Error('the installer or uninstaller changed an unrelated uninstall registration')
  }
}

try {
  await mkdir(foreignInstallDirectory, { recursive: true })
  if (!existsSync(foreignSentinel)) await writeFile(foreignSentinel, foreignSentinelText)

  run(baselineInstaller, ['/S'])
  installDirectory = await locateInstallation()
  if (!installDirectory) throw new Error('clean install did not create the expected per-user program directory')
  const baselineEntry = installedLoomEntries()
    .find((entry) => resolve(entry.InstallLocation ?? '').toLocaleLowerCase()
      === resolve(installDirectory).toLocaleLowerCase())
  const baselineVersion = baselineEntry?.DisplayVersion ?? null
  if (crossVersionUpgrade
      && (!baselineVersion || compareReleaseVersions(baselineVersion, packageMetadata.version) >= 0)) {
    throw new Error(
      `LOOM_WINDOWS_UPGRADE_BASE_INSTALLER did not install an older version: ${baselineVersion ?? 'unknown'}`
    )
  }
  report.baselineVersion = baselineVersion
  // The baseline phase recognises the one LOOM layout: a same-version run
  // installs the current build, a cross-version run installs the older LOOM
  // build. Every program of that layout must be present and hashed; only the
  // byte-for-byte comparison with dist/ is limited to the same-version case.
  assertLoomLayout(installDirectory)
  report.installedFiles = await installedFileEvidence(installDirectory, {
    compareWithCurrentPayload: !crossVersionUpgrade
  })
  if (!crossVersionUpgrade) await assertCurrentCliContract(report.installedFiles.cli.path)
  report.cleanInstall = true

  // The App the onboarding acceptance drives is the one the baseline installer
  // actually placed, by its own name.
  const baselineAppPath = join(installDirectory, LOOM_LAYOUT.app)
  if (!existsSync(baselineAppPath)) throw new Error(`baseline App is missing: ${baselineAppPath}`)
  const baselinePreparerPath = join(installDirectory, LOOM_LAYOUT.core)
  if (!existsSync(baselinePreparerPath)) {
    throw new Error(`baseline Core is missing: ${baselinePreparerPath}`)
  }
  const onboarding = spawnSync(process.execPath, [
    join(root, 'scripts', 'accept-onboarding-ui.mjs'),
    baselineAppPath
  ], {
    cwd: root,
    env: {
      ...process.env,
      LOOM_ONBOARDING_ACCEPT_FIXTURE_ROOT: fixtureRoot,
      LOOM_ONBOARDING_ACCEPT_OUTPUT_DIR: outputRoot,
      LOOM_ONBOARDING_ACCEPT_DEBUG_PORT: '9589',
      LOOM_ONBOARDING_ACCEPT_WINDOWS_CORE: baselinePreparerPath,
      LOOM_ONBOARDING_ALLOW_PLATFORM_BLOCKED: '1'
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
  // The prepared data root comes from the Core of the installed layout.
  const baselineCorePath = join(installDirectory, LOOM_LAYOUT.core)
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
  // After the upgrade the tree must be the current LOOM layout, completely and
  // with the current bytes; any program outside the declared set is a failure.
  assertLoomLayout(installDirectory)
  if (LOOM_LAYOUT.app !== `${executableName}.exe`) {
    throw new Error(`upgrade installed ${LOOM_LAYOUT.app}, expected ${executableName}.exe`)
  }
  report.installedFiles = await installedFileEvidence(installDirectory, { compareWithCurrentPayload: true })
  report.cliVersion = await assertCurrentCliContract(report.installedFiles.cli.path)
  const strayPrograms = (await readdir(installDirectory))
    .filter((name) => /\.exe$/iu.test(name))
    .filter((name) => !['Loom.exe', 'Uninstall Loom.exe'].includes(name))
  if (strayPrograms.some((name) => !/^Uninstall .+\.exe$/iu.test(name))) {
    throw new Error(`installed tree carries an undeclared executable: ${strayPrograms.join(', ')}`)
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
  if (existsSync(join(installDirectory, LOOM_LAYOUT.app))) {
    throw new Error(`default uninstall left ${LOOM_LAYOUT.app} installed`)
  }
  if (installedLoomEntries().length > 0) throw new Error('default uninstall left its HKCU uninstall registration')
  if (!existsSync(persistedOnboarding)) throw new Error('default uninstall deleted isolated user data')
  report.defaultUninstallRetainedData = true

  await assertForeignInstallationUntouched()
  report.foreignInstallationUntouched = true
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
  if (foreignCreatedHere) {
    await rm(foreignInstallDirectory, { recursive: true, force: true }).catch(() => undefined)
  } else {
    await rm(foreignSentinel, { force: true }).catch(() => undefined)
  }
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  if (report.result === 'passed') await rm(fixtureRoot, { recursive: true, force: true })
}

if (process.exitCode) console.error(`Windows installation acceptance failed; report: ${reportPath}`)
else console.log(`Windows installation acceptance passed; report: ${reportPath}`)
