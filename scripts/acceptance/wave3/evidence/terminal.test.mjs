import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { recordTerminal } from './terminal.mjs'
import { writeFileSync, existsSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { SECRET_MARKERS } from './manifest.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
async function fixture(t) {
  const out = await mkdtemp(join(here, '.terminal-test-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  return out
}
const cast = (events = [[0.1, 'o', 'hello\r\n']], extra = {}) => [
  { version: 2, width: 80, height: 24, timestamp: 100, ...extra }, ...events
].map(value => JSON.stringify(value)).join('\n') + '\n'
const statusPathFrom = args => args[args.indexOf('--command') + 1].match(/ > '([^']+)'; exit/)[1]
function fakeSpawn(text, code = 0, check = () => {}, signal = null, status = `${code}\n`, recorderCode = 0) {
  return (command, args, options) => {
    check(command, args, options)
    const child = new EventEmitter()
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.kill = () => { child.killed = true }
    queueMicrotask(() => {
      const bytes = Buffer.from(text), middle = Math.floor(bytes.length / 2)
      child.stdout.write(bytes.subarray(0, middle)); child.stdout.end(bytes.subarray(middle))
      child.stderr.end('diagnostics must never be published')
      if (status !== null) writeFileSync(statusPathFrom(args), status)
      else unlinkSync(statusPathFrom(args))
      child.emit('close', recorderCode, signal)
    })
    return child
  }
}

for (const exitCode of [0, 7, 126, 255]) test(`preserves command exit ${exitCode} independently of evidence`, async t => {
  const out = await fixture(t)
  const result = await recordTerminal({ out, caseId: 'S01', command: '/path with space/tool', args: ["a'b", '$HOME; echo no', '', '日本語'], cwd: out,
    spawn: fakeSpawn(cast(), exitCode, (command, args, options) => {
      assert.equal(command, 'asciinema')
      const statusPath = statusPathFrom(args)
      assert.ok(statusPath.startsWith(join(tmpdir(), 'loom-terminal-')))
      if (process.platform !== 'win32') assert.equal(statSync(statusPath).mode & 0o777, 0o600)
      assert.deepEqual(args, ['rec', '--quiet', '--command', `set +x; ( '/path with space/tool' 'a'"'"'b' '$HOME; echo no' '' '日本語' ); _loom_status=$?; printf '%s\\n' "$_loom_status" > '${statusPath}'; exit "$_loom_status"`, '--env', '', '-'])
      t.after(() => assert.equal(existsSync(statusPath), false))
      assert.equal(options.shell, false); assert.equal(options.cwd, out)
      assert.equal(options.env.SHELL, '/bin/sh'); assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe'])
    }) })
  assert.equal(result.exitCode, exitCode); assert.equal(result.evidenceStatus, 'pass')
  assert.equal(await readFile(result.logPath, 'utf8'), 'hello\n')
  assert.equal(result.castPath.replace(/\.cast$/, '.log'), result.logPath)
})

for (const caseId of ['A04b', 'A04c']) test(`records canonical lowercase-suffix case ${caseId}`, async t => {
  const out = await fixture(t)
  const recorded = await recordTerminal({ out, caseId, command: 'tool', cwd: out, spawn: fakeSpawn(cast()) })
  assert.equal(recorded.caseId, caseId)
  assert.equal(recorded.exitCode, 0)
  assert.equal(recorded.evidenceStatus, 'pass')
  assert.equal(recorded.castPath, join(out, 'terminal', `${caseId}.cast`))
  assert.equal(recorded.logPath, join(out, 'terminal', `${caseId}.log`))
  assert.equal(await readFile(recorded.logPath, 'utf8'), 'hello\n')
})

test('drops command/environment/header secrets without writing raw cast', async t => {
  const out = await fixture(t), secret = 'runtime-sensitive-value'
  const result = await recordTerminal({ out, caseId: 'S01', command: 'tool', args: [secret], cwd: out,
    sensitiveValues: [secret], spawn: fakeSpawn(cast(undefined, { command: `tool ${secret}`, env: { TOKEN: secret }, title: SECRET_MARKERS[0] })) })
  const text = await readFile(result.castPath, 'utf8')
  assert.deepEqual(JSON.parse(text.split('\n')[0]), { version: 2, width: 80, height: 24, timestamp: 100 })
  assert.ok(!text.includes(secret)); assert.ok(!text.includes(SECRET_MARKERS[0]))
})

for (const secret of [...SECRET_MARKERS, 'runtime-sensitive-value']) test(`redacts sensitive output pattern ${[...SECRET_MARKERS, 'runtime-sensitive-value'].indexOf(secret)} and keeps the recording`, async t => {
  const out = await fixture(t)
  const events = [[0, 'o', secret.slice(0, 2)], [1, 'o', secret.slice(2) + 'not-a-real-credential']]
  const result = await recordTerminal({ out, caseId: 'S01', command: 'tool', cwd: out,
    sensitiveValues: ['runtime-sensitive-value'], spawn: fakeSpawn(cast(events), 4) })
  // The real exit code survives; the recording is retained and only the matched value removed.
  assert.equal(result.exitCode, 4); assert.equal(result.evidenceStatus, 'pass')
  const text = await readFile(result.castPath, 'utf8'), log = await readFile(result.logPath, 'utf8')
  if (secret === 'runtime-sensitive-value') {
    assert.ok(!text.includes(secret)); assert.ok(!log.includes(secret)); assert.ok(result.redactions > 0)
  } else assert.ok(log.includes(secret), 'pattern-only strings must remain intact')
})

test('checks rendered output and writes ANSI-free plain log', async t => {
  const out = await fixture(t)
  const clean = await recordTerminal({ out, caseId: 'S01', command: 'tool', cwd: out,
    spawn: fakeSpawn(cast([[0, 'o', '\u001b[31mred\u001b[0m\r\n']])) })
  assert.equal(await readFile(clean.logPath, 'utf8'), 'red\n')
  const masked = await recordTerminal({ out, caseId: 'S02', command: 'tool', cwd: out,
    spawn: fakeSpawn(cast([[0, 'o', 'Bear\u001b[31mer hidden']])) })
  // A marker-shaped line remains reviewable; it is not an actual known credential.
  assert.equal(masked.evidenceStatus, 'pass')
  assert.equal(await readFile(masked.logPath, 'utf8'), 'Bearer hidden')
})

for (const text of ['not-json', cast([[0, 'i', 'typed input']]), cast([[2, 'o', 'later'], [1, 'o', 'earlier']])])
  test('invalid recording cannot become evidence even on exit zero', async t => {
    const out = await fixture(t)
    const result = await recordTerminal({ out, caseId: 'S01', command: 'tool', cwd: out, spawn: fakeSpawn(text) })
    assert.equal(result.exitCode, 0); assert.equal(result.evidenceStatus, 'fail'); assert.equal(result.reason, 'invalid-cast')
  })

test('spawn errors and signals have no fabricated command status', async t => {
  const out = await fixture(t)
  const result = await recordTerminal({ out, caseId: 'S01', command: 'tool', cwd: out, spawn() { throw new Error('private details') } })
  assert.equal(result.exitCode, null); assert.equal(result.reason, 'recorder-unavailable')
  const signal = await recordTerminal({ out, caseId: 'S02', command: 'tool', cwd: out, spawn: fakeSpawn(cast(), null, () => {}, 'SIGTERM') })
  assert.equal(signal.exitCode, null); assert.equal(signal.reason, 'command-completion-unproven')
})

for (const status of [null, '', 'garbage\n', '1.5\n', '-1\n', '256\n', '0\n0\n', '00\n']) test(`unproven private status fails closed: ${JSON.stringify(status)}`, async t => {
  const out = await fixture(t)
  let path
  const result = await recordTerminal({ out, caseId: 'S01', command: 'tool', cwd: out,
    spawn: fakeSpawn(cast(), 0, (_command, args) => { path = statusPathFrom(args) }, null, status) })
  assert.equal(result.exitCode, null); assert.equal(result.reason, 'command-completion-unproven')
  assert.equal(existsSync(path), false)
  // De-blinded contract: an unproven status publishes no accepted cast/log evidence, but the
  // raw capture, recorder stderr and redacted failure diagnostics stay reviewable.
  assert.deepEqual((await readdir(join(out, 'terminal'))).sort(), ['S01.capture.log', 'S01.diag.json', 'S01.stderr.log'])
  const diagnostics = JSON.parse(await readFile(join(out, 'terminal', 'S01.diag.json'), 'utf8'))
  assert.equal(diagnostics.exitCode, null); assert.equal(diagnostics.signal, null)
  assert.equal(diagnostics.reason, 'command-completion-unproven'); assert.equal(diagnostics.evidenceStatus, 'fail')
  // Recorder stderr is retained for diagnosis, but only inside terminal evidence, never published as output.
  assert.equal(diagnostics.recorder.stderrTail, 'diagnostics must never be published')
  assert.equal(result.castPath, null); assert.equal(result.logPath, null)
})

test('recorder failure cannot use a private zero as completion proof', async t => {
  const out = await fixture(t)
  const result = await recordTerminal({ out, caseId: 'S01', command: 'tool', cwd: out, spawn: fakeSpawn(cast(), 0, () => {}, null, '0\n', 2) })
  assert.equal(result.exitCode, null); assert.equal(result.reason, 'command-completion-unproven')
})

test('rejects duplicate output, path injection, and symlink output directory', async t => {
  const out = await fixture(t), options = { out, caseId: 'S01', command: 'tool', cwd: out, spawn: fakeSpawn(cast()) }
  const first = await recordTerminal(options)
  assert.equal((await recordTerminal(options)).reason, 'evidence-write-failed')
  assert.equal(await readFile(first.logPath, 'utf8'), 'hello\n')
  await assert.rejects(recordTerminal({ ...options, caseId: '../escape' }), /Invalid terminal/)
  const target = join(out, 'link')
  await symlink(join(out, 'terminal'), target, 'junction')
  await assert.rejects(recordTerminal({ ...options, out: target }), /Unsafe evidence directory/)
})
