import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { access } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { windowsProcessTable } from './windows-process-table.mjs'
import { canonicalJson, runCaptured } from './qualification-common.mjs'
import { coreDataDirectoryArguments } from './runtime-camp-files-root.mjs'

/** Only compare public Runtime configuration, never native auth/environment. */
export function frozenMemberRuntimeDifferences(member, profile) {
  const differences = []
  function compare(field, expected, actual) {
    if (expected === undefined || actual === undefined) {
      if (expected !== actual) differences.push({ field, expected: expected === undefined ? '<missing>' : expected, actual: actual === undefined ? '<missing>' : actual })
      return
    }
    if (expected && actual && typeof expected === 'object' && typeof actual === 'object'
      && !Array.isArray(expected) && !Array.isArray(actual)) {
      for (const key of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
        compare(`${field}.${key}`, expected[key], actual[key])
      }
    } else if (canonicalJson(expected) !== canonicalJson(actual)) {
      differences.push({ field, expected, actual })
    }
  }
  // Member reads are static, even after runtime.product.check succeeds. The
  // Runner checks the real installation separately; this is not model drift.
  if (!['ready', 'installed_unverified'].includes(profile?.runtimeReadiness?.status)) {
    compare('runtimeReadiness.status', 'ready', profile?.runtimeReadiness?.status)
  }
  compare('runtimeReadiness.blockers', [], profile?.runtimeReadiness?.blockers)
  for (const field of ['adapterKind', 'model', 'permissions']) {
    compare(`runtimeConfiguration.${field}`, member[field], profile?.runtimeConfiguration?.[field])
  }
  return differences
}

// A competing App/Core is one exact program image of the current LOOM or the
// pre-rename Rovai generation. Only the program itself is ever matched, never a
// command-line argument, so `tail -f /tmp/loom-core.log` is not an App/Core.
//
// The admitted images are:
// * the Core, `loom-core`/`rovai-core`, optionally with `.exe` on Windows, bare
//   as ps reports it or as an image path such as `target/debug/rovai-core.exe`;
// * the Windows App, `Loom.exe`, `Rovai AI.exe` and the historical
//   `Rovai-ai.exe`;
// * a macOS App bundle binary, `LOOM.app/Contents/MacOS/LOOM` and the Rovai
//   generation's matching binary. The packaged Core that such an App launches is
//   already covered by the first bullet.
//
// Every admission is exact. A Core is admitted by basename alone: it is the Core
// wherever it lives, so the macOS bundle's `bin` copy and a Windows install whose
// command segment is quoted (`"C:\Program Files\…\loom-core.exe"`) or contains
// spaces are reported without depending on bundle-path parsing. A Core helper
// (`loom-core-helper`) or a CLI helper (`loom.exe`) is therefore still never
// reported. Path prefixes are free because a dev build lives in `target/debug` and
// an installed build wherever the owner unpacked it.
//
// The App binary is the only admission that needs its bundle, because `LOOM` is
// not unique on its own: the `.app` directory must name the same generation as
// the binary it runs, so a lookalike App (`NotLOOM.app`) is never reported.
const coreBasename = /^(?:loom-core|rovai-core)(?:\.exe)?$/iu
const windowsAppBasename = /^(?:loom\.exe|rovai ai\.exe|rovai-ai\.exe)$/iu

// A bundle path contains real spaces (`Rovai AI.app`, `Rovai AI`), so both bundle
// forms are matched as a whole path anchored at the start of the command: the
// bundle directory names the generation and the element after `Contents/MacOS` is
// the binary it runs. Each path element is either whitespace-free or is a
// complete `.app` directory, so a lookalike directory such as `NotLOOM.app` can
// never satisfy the `.app` boundary by suffix matching, and an argument that
// merely names a bundle (`tail -f /Applications/LOOM.app/...`) never matches
// because its program segment is not an absolute bundle path.
const bundleSegment = '(?:[^\\/\\s]+\\/|[^\\/]+?\\.app\\/)'
const bundleRoot = `^\\/(?:${bundleSegment})*`
const bundleBinary = new RegExp(`${bundleRoot}(Rovai AI|Rovai-ai|LOOM)\\.app\\/Contents\\/MacOS\\/(Rovai AI|Rovai-ai|LOOM)(?:$|\\s)`, 'u')
const bundledCore = new RegExp(`${bundleRoot}(Rovai AI|Rovai-ai|LOOM)\\.app\\/Contents\\/Resources\\/bin\\/(rovai-core|loom-core)(?:$|\\s)`, 'u')

// The `.app` directory names the generation, and what runs inside it must be
// that generation's own, so `LOOM.app` never reports a Rovai binary by accident.
function sameGeneration(bundle, image) {
  const generation = bundle === 'LOOM' ? 'loom' : 'rovai'
  return image.toLowerCase().startsWith(generation)
}

function bundleImageFor(command) {
  const match = bundleBinary.exec(command)
  return match ? sameGeneration(match[1], match[2]) : false
}

function bundledCoreFor(command) {
  const match = bundledCore.exec(command)
  return match ? sameGeneration(match[1], match[2]) : false
}

function programBasename(path) {
  return path.slice(path.lastIndexOf('/') + 1)
}

// Windows reports a program path with spaces either quoted (handled by
// `programSegment`) or bare. A bare one cannot be split on whitespace, so its
// leading drive path up to the exact Core name is matched instead. `C:\Program
// Files\LOOM\loom-core.exe --x` matches; `grep rovai-core /tmp/ps.txt` and
// `tail -f /tmp/rovai-core.log` do not, because neither starts with a drive path.
const ledDriveCorePath = /^"?[A-Za-z]:[^"\n]*[\\/](?:loom-core|rovai-core)(?:\.exe)?(?=$|[\s"])/iu

// The program segment is `args[0]` as the process table reports it. A path that
// contains spaces cannot be split on whitespace, so the surrounding quotes are
// honored first; everything after the segment is an argument and never makes a
// row a competing App/Core.
function programSegment(command) {
  const trimmed = command.trim()
  if (trimmed.startsWith('"')) {
    const close = trimmed.indexOf('"', 1)
    if (close > 0) return trimmed.slice(1, close)
  }
  return trimmed.split(/\s+/u, 1)[0] ?? ''
}

// A packaged App keeps its CLI and its Core together under `resources/bin`; only
// the Core there is the App's Core, the CLI next to it is a helper.
function isPackagedHelper(path) {
  return /\/resources\/bin\/[^/]+$/iu.test(path)
}

/**
 * True when one process-table row is a LOOM/Rovai App or Core, in either the
 * current or the pre-rename generation. Exported so the exact admission
 * boundary can be asserted without a live process on the test host.
 */
export function isCompetingRovaiProcess(process) {
  // Windows rows carry a dashed executable path; POSIX rows only a ps command.
  const executable = (process.executable ?? '').replaceAll('\\', '/')
  const command = process.command ?? ''
  // The full executable path identifies the program exactly. `loom.exe` is also
  // the CLI under an App's `Resources/bin`, so a Windows App image is only an
  // App when it is a top-level program of a build, not a helper below one.
  const image = programBasename(executable)
  if (windowsAppBasename.test(image) && !isPackagedHelper(executable)) return true
  // A ps command line is reduced to its program segment, i.e. `args[0]`: the
  // rest of the line is arguments and must never make a row a competing
  // App/Core. Windows reports that segment quoted and with backslashes, so the
  // quotes are dropped and the dashes normalized before its basename is taken.
  const program = programBasename(programSegment(command).replaceAll('\\', '/'))
  // An exact Core basename is the Core, wherever it lives: a dev build, a Windows
  // install, or the packaged copy inside a macOS App bundle. It is the Core itself,
  // not a helper, so no bundle has to agree with it.
  if (coreBasename.test(program)) return true
  // A Windows command line that names a Core behind a drive path but carries
  // spaces is not splittable, so its leading path is matched as a whole. The
  // fallback is limited to drive-letter commands, so a POSIX argument such as
  // `cat /Applications/LOOM.app/Contents/Resources/bin/loom-core` stays an argument.
  if (ledDriveCorePath.test(command.trim())) return true
  // A bundle path that contains spaces cannot yield a program segment, so the
  // bundle forms are matched on the whole command instead; the bundle and the
  // binary or Core inside it must name the same generation.
  if (bundleImageFor(command)) return true
  return bundledCoreFor(command)
}

export async function findCompetingRovaiProcesses() {
  return (await processTable()).filter(isCompetingRovaiProcess)
}

export async function processTable() {
  if (process.platform === 'win32') return windowsProcessTable()
  const result = await runCaptured('/bin/ps', ['-axo', 'pid=,ppid=,command='], { timeoutMs: 10_000 })
  if (result.code !== 0) throw new Error(`could not inspect running processes: ${result.stderr}`)
  return parseProcessTable(result.stdout)
}

export function descendantsOf(table, rootPid) {
  const descendants = new Set()
  let changed = true
  while (changed) {
    changed = false
    for (const process of table) {
      if ((process.ppid === rootPid || descendants.has(process.ppid)) && !descendants.has(process.pid)) {
        descendants.add(process.pid)
        changed = true
      }
    }
  }
  return [...descendants]
}

export async function waitForProcessesToExit(pids, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let remaining = [...new Set(pids)]
  while (remaining.length > 0 && Date.now() < deadline) {
    const table = await processTable()
    const live = new Set(table.map((process) => process.pid))
    remaining = remaining.filter((pid) => live.has(pid))
    if (remaining.length > 0) await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  return remaining
}

export async function waitForProcessIdentitiesToExit(processes, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let remaining = [...processes]
  while (remaining.length > 0 && Date.now() < deadline) {
    const table = await processTable()
    const byPid = new Map(table.map((process) => [process.pid, process]))
    remaining = remaining.filter((expected) => {
      const current = byPid.get(expected.pid)
      return current ? sameProcessIdentity(expected, current) : false
    })
    if (remaining.length > 0) await new Promise((resolveWait) => setTimeout(resolveWait, 2_000))
  }
  return remaining
}

export function sameProcessIdentity(expected, current) {
  if (expected.pid !== current.pid) return false
  if (expected.startedAt && current.startedAt) return expected.startedAt === current.startedAt
  return true
}

export function startQualificationCore({
  coreExecutable,
  dataDirectory,
  workingDirectory,
  runtimeCacheDirectory,
  mcpConfigPath = null,
  onNotification = null,
  environmentOverrides = {}
}) {
  const executable = resolve(coreExecutable)
  const dataArguments = coreDataDirectoryArguments(dataDirectory, {homeDirectory: environmentOverrides.HOME})
  const resolvedDataDirectory = dataArguments[1]
  const args = [
    ...dataArguments,
    '--skill-library-root', join(resolvedDataDirectory, 'managed-skill-library')
  ]
  if (mcpConfigPath) args.push('--mcp-config-path', resolve(mcpConfigPath))
  const environment = { ...process.env, ...environmentOverrides }
  for (const key of Object.keys(environment)) {
    if (key.startsWith('ROVAI_QUALIFICATION_')) delete environment[key]
  }
  environment.CARGO_TARGET_DIR = resolve(runtimeCacheDirectory, 'cargo-target')
  environment.npm_config_cache = resolve(runtimeCacheDirectory, 'npm-cache')
  environment.PNPM_HOME = environment.PNPM_HOME ?? ''
  const child = spawn(executable, args, {
    cwd: workingDirectory,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const pending = new Map()
  const stderrHash = createHash('sha256')
  let stderrBytes = 0
  let stderrTail = ''
  let nextId = 1
  let stopping = false
  let closeResult = null
  const closePromise = new Promise((resolveClose) => {
    child.once('close', (code, signal) => {
      closeResult = { code, signal }
      resolveClose(closeResult)
      if (!stopping) rejectPending(new Error(`Core (${executable}) exited early (code=${code}, signal=${signal})`))
    })
  })
  child.stderr.on('data', (chunk) => {
    stderrHash.update(chunk)
    stderrBytes += chunk.length
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-16_384)
  })
  child.once('error', (error) => rejectPending(error))
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch (error) {
      rejectPending(new Error(`Core (${executable}) emitted invalid JSON: ${error.message}`))
      return
    }
    if (message.kind === 'core_startup') {
      if (onNotification) onNotification({ method: 'core.startup', params: { status: message.status, phase: message.phase ?? null, error: message.error ?? null } })
      if (['failed', 'blocked'].includes(message.status)) rejectPending(new Error(`Core startup ${message.status}: ${message.error?.code ?? message.phase ?? 'unknown'}: ${message.error?.message ?? ''}`))
      return
    }
    if (message.method) {
      if (onNotification) {
        try {
          onNotification(message)
        } catch {
          // Runtime diagnostics are supplemental private evidence. A diagnostic
          // sink must never interfere with the authoritative Core request path.
        }
      }
      return
    }
    const request = pending.get(message.id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(message.id)
    if (message.error) request.reject(Object.assign(new Error(message.error.message), {
      code: message.error.code, kind: message.error.kind,
      retryable: message.error.retryable, details: message.error.details
    }))
    else request.resolve(message.result)
  })

  function rejectPending(error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
  }

  return {
    pid: child.pid,
    get stderrTail() { return stderrTail },
    executable,
    request(method, params = {}, timeoutMs = 60_000) {
      if (child.exitCode !== null) return Promise.reject(new Error(`Core (${executable}) is not running: ${method}`))
      const id = nextId++
      return new Promise((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectRequest(new Error(`timed out waiting for ${method}`))
        }, timeoutMs)
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer })
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      })
    },
    async stop(timeoutMs = 30_000) {
      stopping = true
      if (child.exitCode === null) child.stdin.end()
      await Promise.race([
        closePromise,
        unrefTimeout(timeoutMs)
      ])
      if (child.exitCode === null) child.kill('SIGTERM')
      await Promise.race([
        closePromise,
        unrefTimeout(5_000)
      ])
      if (child.exitCode === null) child.kill('SIGKILL')
      await closePromise
      rejectPending(new Error(`Core (${executable}) stopped`))
      return {
        ...closeResult,
        stderrDigest: stderrHash.digest('hex'),
        stderrBytes,
        stderrTail
      }
    }
  }
}

export function qualificationRuntimePrivateDiagnostic(message, observedAt = new Date().toISOString()) {
  if (!message || typeof message.method !== 'string' || !isPlainObject(message.params)) return null
  const { method, params } = message
  const base = {
    schemaVersion: 1,
    observedAt,
    method,
    agentRunId: stringOrNull(params.agentRunId),
    executionEpoch: Number.isSafeInteger(params.executionEpoch) ? params.executionEpoch : null
  }
  if (method === 'core.startup') return { ...base, status: stringOrNull(params.status), phase: stringOrNull(params.phase), error: cloneJson(params.error ?? null) }
  if (method === 'agent_run.log') {
    const text = typeof params.text === 'string' ? params.text : ''
    const retainedText = text.slice(-16_384)
    return {
      ...base,
      stream: stringOrNull(params.stream),
      text: retainedText,
      textBytes: Buffer.byteLength(text),
      truncated: retainedText.length !== text.length
    }
  }
  if (method === 'error') {
    return { ...base, detail: cloneJson(params.payload ?? params) }
  }
  if (method === 'turn.state') {
    const nativeTurn = params.payload?.native?.turn
    if (!isPlainObject(nativeTurn)
        || ['completed', 'inProgress', 'running', 'started'].includes(nativeTurn.status)) return null
    return {
      ...base,
      nativeTurnId: stringOrNull(nativeTurn.id),
      nativeTurnStatus: stringOrNull(nativeTurn.status),
      error: cloneJson(nativeTurn.error ?? null)
    }
  }
  if (method === 'agent_run.recovering' || method === 'agent_run.terminal_deferred') {
    return { ...base, detail: cloneJson(params) }
  }
  if (method === 'agent_run.terminal' && params.result?.code === 'agent_run.failed') {
    return { ...base, detail: cloneJson(params.result) }
  }
  return null
}

function unrefTimeout(milliseconds) {
  return new Promise((resolveTimeout) => {
    const timer = setTimeout(resolveTimeout, milliseconds)
    timer.unref()
  })
}

function parseProcessTable(output) {
  return output.split('\n').flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : []
  })
}

function stringOrNull(value) {
  return typeof value === 'string' ? value : null
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value))
}

export async function assertExecutable(path) {
  await access(path)
  return { path: resolve(path), basename: basename(path) }
}
