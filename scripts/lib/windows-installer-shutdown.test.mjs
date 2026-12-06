import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..', '..')
const installerIncludePath = join(root, 'build', 'installer.nsh')
const coordinatorPath = join(root, 'build', 'installer-process-coordinator.ps1')
const acceptancePath = join(root, 'scripts', 'accept-windows-installer-shutdown.mjs')
const installationAcceptancePath = join(root, 'scripts', 'accept-windows-installation.mjs')

test('Windows installer grants Planned Shutdown its full budget before bounded force close', async () => {
  const [installerInclude, coordinator, acceptance, installationAcceptance] = await Promise.all([
    readFile(installerIncludePath, 'utf8'),
    readFile(coordinatorPath, 'utf8'),
    readFile(acceptancePath, 'utf8'),
    readFile(installationAcceptancePath, 'utf8')
  ])
  const pollMs = nsisDefineNumber(installerInclude, 'LOOM_SHUTDOWN_POLL_MS')
  const gracefulMs = nsisDefineNumber(installerInclude, 'LOOM_GRACEFUL_SHUTDOWN_MS')
  const forceMs = nsisDefineNumber(installerInclude, 'LOOM_FORCE_SHUTDOWN_MS')
  const gracefulTicks = nsisDefineNumber(installerInclude, 'LOOM_GRACEFUL_SHUTDOWN_TICKS')
  const forceTicks = nsisDefineNumber(installerInclude, 'LOOM_FORCE_SHUTDOWN_TICKS')

  assert.equal(gracefulMs, 20_000)
  assert.equal(forceMs, 5_000)
  assert.equal(pollMs * gracefulTicks, 20_000)
  assert.equal(pollMs * forceTicks, 5_000)
  assert.match(installerInclude, /!macro customCheckAppRunning/u)
  assert.match(installerInclude, /LOOM_REQUEST_GRACEFUL_CLOSE/u)
  assert.match(installerInclude, /LOOM_WAIT_FOR_QUIESCENCE \$\{LOOM_GRACEFUL_SHUTDOWN_MS\} \$\{LOOM_GRACEFUL_SHUTDOWN_TICKS\}/u)
  assert.match(
    installerInclude,
    /\$loomShutdownTicks >= \$\{TICKS\}[\s\S]+Sleep \$\{LOOM_SHUTDOWN_POLL_MS\}[\s\S]+IntOp \$loomShutdownTicks \$loomShutdownTicks \+ 1/u
  )
  assert.match(installerInclude, /LOOM_FORCE_CLOSE/u)
  assert.match(installerInclude, /!macro customUnInstallCheck/u)
  assert.match(installerInclude, /previous uninstaller may have failed/u)
  assert.match(installerInclude, /Refusing to force-close a process whose installation path could not be verified/u)
  assert.doesNotMatch(installerInclude, /!insertmacro KILL_PROCESS/u)

  assert.match(coordinator, /\[ValidateSet\('Status', 'RequestClose', 'WaitForExit', 'ForceClose'\)\]/u)

  // Detection is limited to this product's own image names. The
  // installation-path check stays the authority for every one of them, so the
  // force-close scope is not widened.
  for (const imageName of ['Loom.exe', 'loom-host.exe', 'loom-core.exe', 'loom.exe']) {
    assert.ok(
      installerInclude.includes(`FIND_PROCESS "${imageName}"`),
      `installer fallback is missing FIND_PROCESS for ${imageName}`
    )
    assert.ok(
      coordinator.includes(`'${imageName}'`),
      `coordinator is missing the managed image name ${imageName}`
    )
  }
  // The managed set is closed: an undeclared spelling may never ride along.
  const managed = new Set(['Loom.exe', 'loom-host.exe', 'loom-core.exe', 'loom.exe'])
  const coordinatorNames = (coordinator.match(/^\s*'([A-Za-z0-9._-]+\.exe)',$/gmu) ?? [])
    .map(line => line.trim().slice(1, -2))
  for (const name of coordinatorNames) {
    assert.ok(managed.has(name), `coordinator manages an undeclared image name: ${name}`)
  }
  const fallbackNames = [...installerInclude.matchAll(/FIND_PROCESS "([^"]+)"/gu)].map(match => match[1])
  for (const name of fallbackNames) {
    assert.ok(name === '${APP_EXECUTABLE_FILENAME}' || managed.has(name),
      `installer fallback polls an undeclared image name: ${name}`)
  }
  assert.match(coordinator, /Test-PathInsideInstallDirectory/u)
  assert.match(coordinator, /ExecutablePath -and/u)

  // The opt-in uninstall section deletes exactly the one managed LOOM data root,
  // and nothing else: a parallel installation keeps its own directory and data.
  assert.match(installerInclude, /RMDir \/r "\$LOCALAPPDATA\\LOOM"/u)
  assert.equal(installerInclude.match(/RMDir \/r "\$LOCALAPPDATA\\/gu)?.length, 1,
    'exactly one managed data root may be removed')
  assert.match(coordinator, /System\.Diagnostics\.Stopwatch/u)
  assert.match(coordinator, /\.CloseMainWindow\(\)/u)
  assert.match(coordinator, /Stop-Process -Id \$processId -Force/u)
  assert.match(coordinator, /Test-ManagedProcessIdentity -ProcessInfo \$current/u)
  assert.match(coordinator, /GetFullPath\(\$CandidatePath\)/u)
  assert.match(coordinator, /StringComparison\]::OrdinalIgnoreCase/u)
  assert.doesNotMatch(coordinator, /StartsWith\(\$normalizedInstallDirectory/u)

  assert.match(acceptance, /--prepare-windows-data-root/u)
  assert.match(acceptance, /runCoordinator\('RequestClose'\)/u)
  assert.match(acceptance, /shutdown\?\.report\?\.status !== 'completed'/u)
  assert.match(acceptance, /runCoordinator\('WaitForExit', 20_000\)/u)

  // A same-product upgrade is still accepted, but only from a LOOM installer and
  // only over the same newly derived product identity.
  assert.match(installationAcceptance, /LOOM_WINDOWS_UPGRADE_BASE_INSTALLER/u)
  assert.match(installationAcceptance, /compareReleaseVersions\(baselineVersion, packageMetadata\.version\) >= 0/u)
  assert.match(installationAcceptance, /running-App upgrade did not observe a natural Planned Shutdown/u)
  // The acceptance drives one program layout and never adopts another product's.
  assert.equal((installationAcceptance.match(/PROGRAM_LAYOUTS/gu) ?? []).length, 0,
    'the installer acceptance must not describe a second program layout')
})

test('Windows installer coordinator targets an exact installation tree', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'loom-installer-process-'))
  const installDirectory = join(fixtureRoot, 'LOOM')
  // A different, already-present product installation that happens to ship an
  // identically named App image. It is outside this installation tree, so the
  // coordinator must never act on it.
  const foreignDirectory = join(fixtureRoot, 'Other Suite')
  await Promise.all([
    mkdir(installDirectory),
    mkdir(foreignDirectory)
  ])

  const systemPing = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ping.exe')
  const installedExecutable = join(installDirectory, 'Loom.exe')
  const unrelatedExecutable = join(installDirectory, 'unrelated.exe')
  const foreignExecutable = join(foreignDirectory, 'Loom.exe')
  await Promise.all([
    copyFile(systemPing, installedExecutable),
    copyFile(systemPing, unrelatedExecutable),
    copyFile(systemPing, foreignExecutable)
  ])

  const installedProcess = spawn(installedExecutable, ['-t', '127.0.0.1'], {
    windowsHide: true,
    stdio: 'ignore'
  })
  const unrelatedProcess = spawn(unrelatedExecutable, ['-t', '127.0.0.1'], {
    windowsHide: true,
    stdio: 'ignore'
  })
  const foreignProcess = spawn(foreignExecutable, ['-t', '127.0.0.1'], {
    windowsHide: true,
    stdio: 'ignore'
  })

  context.after(async () => {
    for (const child of [installedProcess, unrelatedProcess, foreignProcess]) {
      if (isProcessAlive(child.pid)) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      }
    }
    await waitForProcessExit(installedProcess.pid, 5_000).catch(() => undefined)
    await waitForProcessExit(unrelatedProcess.pid, 5_000).catch(() => undefined)
    await waitForProcessExit(foreignProcess.pid, 5_000).catch(() => undefined)
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  await waitForCoordinatorStatus(installDirectory, 10)
  await waitForCoordinatorStatus(foreignDirectory, 10)

  const waiting = runCoordinator('WaitForExit', installDirectory, 100)
  assert.equal(waiting.status, 10, combinedOutput(waiting))

  const forced = runCoordinator('ForceClose', installDirectory)
  assert.equal(forced.status, 0, combinedOutput(forced))
  await waitForProcessExit(installedProcess.pid, 5_000)
  assert.equal(isProcessAlive(unrelatedProcess.pid), true, 'same-directory unrelated process was force-closed')
  assert.equal(isProcessAlive(foreignProcess.pid), true, 'a parallel installation outside this tree was force-closed')

  await waitForCoordinatorStatus(installDirectory, 0)
  await waitForCoordinatorStatus(foreignDirectory, 10)
})

function nsisDefineNumber(source, name) {
  const match = source.match(new RegExp(`^!define ${name} (\\d+)$`, 'mu'))
  assert.ok(match, `missing NSIS numeric define ${name}`)
  return Number(match[1])
}

function runCoordinator(action, installDirectory, timeoutMilliseconds = null) {
  const arguments_ = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-File',
    coordinatorPath,
    '-Action',
    action,
    '-InstallDirectory',
    `${installDirectory}\\.`,
    '-ExecutableName',
    'Loom.exe',
    '-ExcludeProcessId',
    '0'
  ]
  if (timeoutMilliseconds !== null) {
    arguments_.push('-TimeoutMilliseconds', String(timeoutMilliseconds))
  }
  return spawnSync('powershell.exe', arguments_, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true
  })
}

async function waitForCoordinatorStatus(installDirectory, expectedStatus, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let result = null
  while (Date.now() < deadline) {
    result = runCoordinator('Status', installDirectory)
    if (!result.error && result.status === expectedStatus) return
    await delay(100)
  }
  if (result?.error) throw result.error
  assert.equal(result?.status, expectedStatus, combinedOutput(result))
}

async function waitForProcessExit(processId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(processId)) return
    await delay(50)
  }
  throw new Error(`process ${processId} did not exit within ${timeoutMs}ms`)
}

function isProcessAlive(processId) {
  if (!processId) return false
  try {
    process.kill(processId, 0)
    return true
  } catch {
    return false
  }
}

function combinedOutput(result) {
  return `${result?.stdout ?? ''}${result?.stderr ?? ''}`.trim()
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}
