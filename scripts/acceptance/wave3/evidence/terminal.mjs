import { spawn as spawnProcess } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { open, readFile, unlink } from 'node:fs/promises'
import { stripVTControlCharacters } from 'node:util'
import { SECRET_MARKERS, prepareOutput, writeEvidenceFile } from './manifest.mjs'

const quote = value => `'${value.replace(/'/g, `'"'"'`)}'`
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024

/** Requires Linux/POSIX sh and asciinema v2: rec --quiet --command
 * <shell command> --env '' -. Compatible with asciinema 2.4.0 (no --return).
 * A one-use private 0600 file in os.tmpdir() proves the child's real status;
 * it is removed immediately after recording, including failure paths.
 *
 * Commands/arguments are never echoed by this wrapper. Only output events are
 * retained; input recording is disabled. The cast header is rebuilt, dropping
 * command, environment, title and other potentially sensitive metadata.
 * Callers must suppress credentials at source and may supply runtime-only
 * sensitiveValues for exact output matching. This marker check is not OCR or
 * a guarantee that arbitrary application output contains no unknown secrets.
 *
 * exitCode comes only from the shell's private completion file, independently
 * of capture validity. Missing/invalid completion or recorder failure gives
 * exitCode:null, never a fabricated zero.
 * evidenceStatus describes the cast/log only, NOT whether the command passed.
 * The runner must check BOTH, then run the final whole-tree secret scan.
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
  const statusPath = join(tmpdir(), `loom-terminal-${randomUUID()}.status`)
  const statusFile = await open(statusPath, 'wx', 0o600)
  await statusFile.close()
  // Keep the command in a subshell: even `exit` cannot skip writing its status.
  const shellCommand = `set +x; ( ${[command, ...args].map(quote).join(' ')} ); _loom_status=$?; printf '%s\\n' "$_loom_status" > ${quote(statusPath)}; exit "$_loom_status"`
  const chunks = []
  let bytes = 0, oversized = false, spawnFailed = false, child
  let completion, exitCode = null
  try {
    completion = await new Promise(resolve => {
      try {
        child = spawn('asciinema', ['rec', '--quiet', '--command', shellCommand, '--env', '', '-'],
          { cwd, env: { ...env, SHELL: '/bin/sh' }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch { resolve({ exitCode: null, signal: null, spawnFailed: true }); return }
      child.stdout.on('data', chunk => {
        bytes += chunk.length
        if (bytes > MAX_CAPTURE_BYTES) {
          if (!oversized) { oversized = true; chunks.length = 0; child.kill('SIGTERM') }
        } else if (!oversized) chunks.push(Buffer.from(chunk))
      })
      // Never publish recorder diagnostics: they may include raw arguments.
      child.stderr.resume()
      child.on('error', () => { spawnFailed = true; resolve({ exitCode: null, signal: null, spawnFailed: true }) })
      child.on('close', (code, signal) => resolve({ exitCode: Number.isInteger(code) ? code : null, signal: signal ?? null, spawnFailed }))
    })
    if (!completion.spawnFailed && !completion.signal && completion.exitCode === 0) {
      let status = ''
      try { status = await readFile(statusPath, 'utf8') } catch { /* no completion proof */ }
      if (/^(?:0|[1-9][0-9]{0,2})\n$/.test(status) && Number(status) <= 255) exitCode = Number(status)
    }
  } finally { await unlink(statusPath).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  const fail = reason => ({ caseId, exitCode, signal: completion.signal,
    evidenceStatus: 'fail', reason, castPath: null, logPath: null })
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
  } catch { return fail('invalid-cast') }
  const cleanHeader = { version: 2, width: header.width, height: header.height }
  if (Number.isFinite(header.timestamp) && header.timestamp >= 0) cleanHeader.timestamp = header.timestamp
  const cast = [cleanHeader, ...events].map(value => JSON.stringify(value)).join('\n') + '\n'
  // Normalize terminal escapes before checking too, so color sequences cannot
  // hide a marker that appears plainly when a terminal renders the output.
  const log = stripVTControlCharacters(output).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const needles = [...SECRET_MARKERS, ...sensitiveValues]
  if (needles.some(marker => cast.includes(marker) || output.includes(marker) || log.includes(marker))) return fail('unsafe-capture')
  try {
    // Exclusive writes: repeated case IDs cannot silently replace old evidence.
    await writeEvidenceFile(castPath, cast, true)
    await writeEvidenceFile(logPath, log, true)
  } catch { return fail('evidence-write-failed') }
  return { caseId, exitCode, signal: null, evidenceStatus: 'pass', castPath, logPath }
}
