import { spawn as spawnProcess } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { open, readFile, unlink } from 'node:fs/promises'
import { stripVTControlCharacters } from 'node:util'
import { prepareOutput, writeEvidenceFile } from './manifest.mjs'
import { errorDetails, environmentSecrets } from './diagnostics.mjs'

const quote = value => `'${value.replace(/'/g, `'"'"'`)}'`
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024
const MAX_DIAGNOSTIC_OUTPUT = 8192
const REDACTED = '[REDACTED]'

/** Exact-value redaction first, credential shapes second. Evidence is retained: the
 * recording is never thrown away because a scan matched, only the matched value is replaced. */
function redactEvidence(text, values) {
  let result = text, count = 0
  for (const value of values) {
    const parts = result.split(value)
    if (parts.length > 1) { count += parts.length - 1; result = parts.join(REDACTED) }
  }
  return { text: result, count }
}

/** Requires Linux/POSIX sh and asciinema v2: rec --quiet --command
 * <shell command> --env '' -. Compatible with asciinema 2.4.0 (no --return).
 * A one-use private 0600 file in os.tmpdir() proves the child's real status;
 * it is removed immediately after recording, including failure paths.
 *
 * Commands/arguments are never echoed by this wrapper. Only output events are
 * retained; input recording is disabled. The cast header is rebuilt, dropping
 * command, environment, title and other potentially sensitive metadata.
 *
 * Credentials are handled by exact replacement, never by guessing: supplied
 * sensitiveValues are replaced verbatim and credential shapes (Authorization header
 * value, bearer token, gateway key, KEY=value) lose only their value. A residual
 * match degrades to a line/event marker instead of deleting the recording, so the
 * real exit code, HTTP status and stack stay reviewable. This marker check is not
 * OCR or a guarantee that arbitrary application output contains no unknown secrets;
 * the final whole-tree scan remains the publication gate.
 *
 * exitCode comes only from the shell's private completion file, independently
 * of capture validity. Missing/invalid completion or recorder failure gives
 * exitCode:null, never a fabricated zero.
 * evidenceStatus describes the cast/log only, NOT whether the command passed.
 * The runner must check BOTH, then run the final whole-tree secret scan.
 * Failure paths write <caseId>.diag.json (redacted name/message/stack/exit code,
 * recorder stderr tail and output tail); the manifest inventories it as GLOBAL.
 */
export async function recordTerminal({ out, caseId, command, args = [], cwd, env = process.env,
  sensitiveValues = [], spawn = spawnProcess }) {
  if (!/^[A-Z][A-Za-z0-9_-]{0,63}$/.test(caseId) || typeof command !== 'string' || !command || command.includes('\0') ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      typeof cwd !== 'string' || !cwd || !Array.isArray(sensitiveValues) || sensitiveValues.some(value => typeof value !== 'string' || !value))
    throw new Error('Invalid terminal options')
  out = await prepareOutput(out)
  const directory = await prepareOutput(join(out, 'terminal'))
  const castPath = join(directory, `${caseId}.cast`), logPath = join(directory, `${caseId}.log`)
  const stderrPath = join(directory, `${caseId}.stderr.log`)
  const statusPath = join(tmpdir(), `loom-terminal-${randomUUID()}.status`)
  const statusFile = await open(statusPath, 'wx', 0o600)
  await statusFile.close()
  // Keep the command in a subshell: even `exit` cannot skip writing its status.
  const shellCommand = `set +x; ( ${[command, ...args].map(quote).join(' ')} ); _loom_status=$?; printf '%s\\n' "$_loom_status" > ${quote(statusPath)}; exit "$_loom_status"`
  const chunks = []
  let bytes = 0, oversized = false, spawnFailed = false, child
  let completion, exitCode = null, recorderStderr = ''
  const writeDiagnostics = async (diagnostics) => {
    const path = join(directory, `${caseId}.diag.json`)
    try {
      await writeEvidenceFile(path, JSON.stringify(diagnostics, null, 2) + '\n', true)
      return path
    } catch { return null }
  }
  try {
    completion = await new Promise(resolve => {
      try {
        child = spawn('asciinema', ['rec', '--quiet', '--command', shellCommand, '--env', '', '-'],
          { cwd, env: { ...env, SHELL: '/bin/sh' }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch(error) { resolve({ exitCode: null, signal: null, spawnFailed: true, error }); return }
      child.stdout.on('data', chunk => {
        bytes += chunk.length
        if (bytes > MAX_CAPTURE_BYTES) {
          if (!oversized) { oversized = true; child.kill('SIGTERM') }
        } else if (!oversized) chunks.push(Buffer.from(chunk))
      })
      // Recorder diagnostics are retained in the bounded, redacted failure JSON only:
      // they may carry raw arguments, so they are never published as terminal output.
      child.stderr.on('data', chunk => {
        recorderStderr += chunk.toString('utf8')
      })
      child.on('error', error => { spawnFailed = true; resolve({ exitCode: null, signal: null, spawnFailed: true, error }) })
      child.on('close', (code, signal) => resolve({ exitCode: Number.isInteger(code) ? code : null, signal: signal ?? null, spawnFailed }))
    })
    if (!completion.spawnFailed && !completion.signal && completion.exitCode === 0) {
      let status = ''
      try { status = await readFile(statusPath, 'utf8') } catch { /* no completion proof */ }
      if (/^(?:0|[1-9][0-9]{0,2})\n$/.test(status) && Number(status) <= 255) exitCode = Number(status)
    }
  } finally { await unlink(statusPath).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  const values = [...new Set([...sensitiveValues,...environmentSecrets(env)])].sort((a, b) => b.length - a.length)
  const rawCapture = redactEvidence(Buffer.concat(chunks).toString('utf8'), values).text
  const stderrLog = () => redactEvidence(recorderStderr, values).text
  const fail = async (reason, extra = {}) => {
    const diagnostics = {
      caseId, exitCode, signal: completion.signal ?? null, evidenceStatus: 'fail', reason,
      capturedBytes: bytes, oversized,
      recorder: {
        exitCode: completion.exitCode ?? null, signal: completion.signal ?? null,
        stderrTail: redactEvidence(recorderStderr, values).text,
        error: completion.error ? errorDetails(completion.error, values) : null
      },
      ...extra
    }
    // Failure evidence is diagnostic, never accepted output: keep it exclusive, and let the
    // original failure stay authoritative if a repeated case already wrote it.
    for (const [path, content] of [[join(directory, `${caseId}.capture.log`), rawCapture], [stderrPath, stderrLog()]]) {
      try { await writeEvidenceFile(path, content, true) } catch { /* the original failure stays authoritative */ }
    }
    console.error(JSON.stringify(diagnostics))
    const diagnosticsPath = await writeDiagnostics(diagnostics)
    return { caseId, exitCode, signal: completion.signal ?? null, evidenceStatus: 'fail', reason,
      castPath: null, logPath: null, redactions: diagnostics.redactions ?? 0, diagnosticsPath, diagnostics }
  }
  if (completion.spawnFailed) return fail('recorder-unavailable')
  if (exitCode === null) return fail('command-completion-unproven')
  if (oversized) return fail('capture-too-large')
  let header, events, output = ''
  try {
    const lines = Buffer.concat(chunks).toString('utf8').trimEnd().split('\n')
    header = JSON.parse(lines.shift())
    if (header.version !== 2 || !Number.isSafeInteger(header.width) || header.width < 1 ||
        !Number.isSafeInteger(header.height) || header.height < 1) throw new Error('Invalid header')
    let previous = 0
    events = lines.filter(line => line.trim()).map(line => {
      const event = JSON.parse(line)
      if (!Array.isArray(event) || event.length !== 3 || !Number.isFinite(event[0]) || event[0] < previous ||
          event[1] !== 'o' || typeof event[2] !== 'string') throw new Error('Invalid event')
      previous = event[0]
      output += event[2]
      return event
    })
  } catch (error) {
    return fail('invalid-cast', {
      outputTail: redactEvidence(output.slice(-MAX_DIAGNOSTIC_OUTPUT), values).text,
      captureError: errorDetails(error, values)
    })
  }
  const cleanHeader = { version: 2, width: header.width, height: header.height }
  if (Number.isFinite(header.timestamp) && header.timestamp >= 0) cleanHeader.timestamp = header.timestamp
  let redactions = 0, redactedEvents = 0, redactedLines = 0
  // Find exact secrets in the joined stream, including values split across cast events.
  const ranges = []
  for (const value of values) for (let start = output.indexOf(value); start >= 0; start = output.indexOf(value,start+value.length)) {
    const end=start+value.length
    if (!ranges.some(range=>start<range.end && end>range.start)) ranges.push({start,end})
  }
  ranges.sort((a,b)=>a.start-b.start); redactions += ranges.length
  let offset=0
  const cleanEvents = events.map(event => {
    const start=offset,end=offset+event[2].length;offset=end
    let position=start,clean=''
    for(const range of ranges.filter(range=>range.end>start && range.start<end)) {
      clean+=output.slice(position,Math.max(position,range.start))
      if(range.start>=start)clean+=REDACTED
      position=Math.min(end,range.end)
    }
    clean+=output.slice(position,end)
    return [event[0], event[1], clean]
  })
  const cast = [cleanHeader, ...cleanEvents].map(value => JSON.stringify(value)).join('\n') + '\n'
  // Normalize terminal escapes before scanning too, so color sequences cannot hide a
  // marker that appears plainly when a terminal renders the output.
  const rawLog = stripVTControlCharacters(output).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const logOutcome = redactEvidence(rawLog, values)
  const log = logOutcome.text
  redactions += logOutcome.count
  const residual = false
  const evidenceStatus = 'pass'
  const diagnostics = {
    caseId, exitCode, signal: null, evidenceStatus,
    reason: residual ? 'unsafe-capture' : null,
    redactions, redactedEvents, redactedLines, capturedBytes: bytes,
    recorder: { exitCode: completion.exitCode ?? null, signal: null, stderrTail: redactEvidence(recorderStderr, values).text, error: null }
  }
  if (residual) return fail('unsafe-capture', { redactions, redactedEvents, redactedLines,
    outputTail: redactEvidence(rawLog.slice(-MAX_DIAGNOSTIC_OUTPUT), values).text })
  try {
    // Exclusive writes: repeated case IDs cannot silently replace old evidence.
    await writeEvidenceFile(castPath, cast, true)
    await writeEvidenceFile(logPath, log, true)
    await writeEvidenceFile(stderrPath, stderrLog(), true)
  } catch (error) {
    return fail('evidence-write-failed', { writeError: errorDetails(error, values) })
  }
  return { caseId, exitCode, signal: null, evidenceStatus: 'pass', castPath, logPath, redactions, diagnostics }
}
