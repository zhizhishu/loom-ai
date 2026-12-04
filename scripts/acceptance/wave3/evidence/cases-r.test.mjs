import test from 'node:test'
import assert from 'node:assert/strict'
import { adapters, validateTopology, assertRunShape, assertRemoteBytes, assertReceiptClock, lineHasOwnerProcess, parseProcessRow, fourRuntimesInOneBlock, watchFrames, watchRows, parseOrphanSamples, orphanResidual, unresolvedOrphanRows, parseSessionEnv, rWatchOptions, shQuote, b1PsScript, b1OrphanScript, R_WATCH_LOG, RUNTIME_CLI_COMMS, REFUSAL_PRESENTED, refusalPresented, roomButton, roomSelected, approvalPendingButtons, R01, R06, R10, R11, R12 } from './cases-r.mjs'

const item = { runtime: 'codex', memberId: 'member-c', threadId: 'thread-c', missionId: 'mission-c', workspaceId: 'workspace-c', workspaceRoot: '/home/loom-b1/work' }
const fixture = { aBoundary: 'cloud:A', bBoundary: 'desk:B', nodeId: 'node-B', cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh' }] }
const run = { id: 'run-new', agentId: item.memberId, status: 'succeeded', workspace: { path: item.workspaceRoot }, runtimeModel: { adapterKind: adapters.codex, modelId: 'deepseek-v4.1-flash' } }
const snapshot = () => ({ agentRuns: [run], messages: [{ sourceAgentRunId: run.id, authorType: 'agent', body: ` ${'marker'}\n` }] })

test('adapters are the frozen four-runtime set', () => {
  assert.deepEqual(adapters, { codex: 'codex-cli', claude: 'claude-code-cli', pi: 'pi', dsh: 'deepseek-harness' })
})

test('validateTopology requires every runtime once, distinct boundaries, absolute B workspaces and the required model', () => {
  assert.deepEqual(validateTopology(fixture).map(row => row.runtime), ['codex', 'claude', 'pi', 'dsh'])
  assert.throws(() => validateTopology({ ...fixture, bBoundary: fixture.aBoundary }), /distinct_AB/)
  assert.throws(() => validateTopology({ ...fixture, cases: fixture.cases.slice(1) }), /case_required:codex/)
  assert.throws(() => validateTopology({ ...fixture, cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh', workspaceRoot: 'relative/path' }] }), /absolute/)
  assert.throws(() => validateTopology({ ...fixture, cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh', modelId: 'other-model' }] }), /wrong_model/)
  assert.throws(() => validateTopology({ ...fixture, cases: [item, { ...item, runtime: 'claude' }, { ...item, runtime: 'pi' }, { ...item, runtime: 'dsh' }, { ...item, runtime: 'dsh' }] }), /case_required/)
})

test('assertRunShape enforces owner, workspace, adapter, model and the source-linked marker reply', () => {
  assert.equal(assertRunShape(snapshot(), new Set(['old-run']), item, 'marker').id, run.id)
  for (const change of [
    { status: 'failed' }, { status: 'running' }, { agentId: 'other-member' },
    { workspace: { path: '/A/local' } },
    { runtimeModel: { adapterKind: 'pi', modelId: 'deepseek-v4.1-flash' } },
    { runtimeModel: { adapterKind: adapters.codex, modelId: 'other-model' } }
  ]) assert.throws(() => assertRunShape({ ...snapshot(), agentRuns: [{ ...run, ...change }] }, new Set(['old-run']), item, 'marker'))
  assert.throws(() => assertRunShape({ ...snapshot(), messages: [{ authorType: 'user', body: 'marker' }] }, new Set(['old-run']), item, 'marker'))
  assert.throws(() => assertRunShape({ ...snapshot(), agentRuns: [run, { ...run, id: 'second' }] }, new Set(['old-run']), item, 'marker'))
})

test('assertRemoteBytes verifies truncation flag, size and exact bytes', () => {
  const content = 'hello\n'
  const reply = { truncated: false, data: Buffer.from(content).toString('base64'), size: Buffer.byteLength(content) }
  assertRemoteBytes(reply, content)
  assert.throws(() => assertRemoteBytes({ ...reply, truncated: true }, content))
  assert.throws(() => assertRemoteBytes({ ...reply, size: 99 }, content))
  assert.throws(() => assertRemoteBytes(reply, 'other\n'))
})

test('process evidence matches per ps line only: owner and runtime on the same line, never across lines', () => {
  const ps = 'loom-b1  111     1 0:05 loom-node\nloom-b1  222   111 0:02 codex\nroot      333     1 0:30 node'
  assert.equal(lineHasOwnerProcess(ps, 'loom-b1', 'codex'), true)
  assert.equal(lineHasOwnerProcess(ps, 'root', 'codex'), false, 'cross-line adjacency must not match')
  assert.equal(lineHasOwnerProcess(ps, 'loom-b1', 'deepseek-harness'), false)
  assert.equal(lineHasOwnerProcess(ps, 'loom-b1', '(^|[ /])pi($|[ /])'), false)
  assert.equal(lineHasOwnerProcess('loom-b1  444   111 0:01 pi\n', 'loom-b1', '(^|[ /])pi($|[ /])'), true)
})

test('R06 process evidence still proves ownership when the watch missed a short run but the mid-run ps has the line', () => {
  // Run5 R06 shape: the sampler never landed inside the ~1.5 s claude run, so the delta
  // carries loom-node only; the explicit mid-run ps (artefact log, not a boolean) does.
  const delta = ['=== 2026-12-03 10:11:01 ===', 'loom-b1    900      1 20:14 loom-node', '-- work --', 'hello.md',
    '=== 2026-12-03 10:11:02 ===', 'loom-b1    900      1 20:15 loom-node', '-- work --', 'hello.md'].join('\n')
  const ps = ['USER       PID  PPID COMMAND', 'loom-b1   4242   900 claude', 'root      4243     1 claude'].join('\n')
  assert.equal(lineHasOwnerProcess(delta, 'loom-b1', 'claude'), false, 'the watch delta alone proves nothing here')
  // The runner reduces the watch delta to its framed rows before joining (watchRows), so the
  // mid-run ps rows after a legacy work listing are still evidence; the raw old-style
  // concatenation is not, because everything after `-- work --` sits outside any frame.
  assert.equal(lineHasOwnerProcess(`${watchRows(delta).join('\n')}\n${ps}`, 'loom-b1', 'claude'), true, 'the case joins both captured sources with an explicit newline')
  assert.equal(lineHasOwnerProcess(`${delta}\n${ps}`, 'loom-b1', 'claude'), false, 'rows appended after a legacy work listing belong to no frame')
  assert.equal(lineHasOwnerProcess(`${delta}\n${ps}`, 'loom-b1', 'codex'), false, 'a different runtime comm is never accepted')
})

test('R06 process evidence never accepts another owner or a cross-line join between the two sources', () => {
  const delta = 'loom-b1    900      1 20:14 loom-node'
  assert.equal(lineHasOwnerProcess(`${delta}\nUSER PID PPID COMMAND\nroot 4243 1 claude`, 'loom-b1', 'claude'), false,
    'the claude line under another owner is reported by ps but never accepted')
  assert.equal(lineHasOwnerProcess(`${delta}\n 4244 900 claude`, 'loom-b1', 'claude'), false,
    'the explicit newline keeps the owner and the comm on separate lines')
  // Strengthened (was true): the old comm-only rule matched this collided line through an
  // owner substring plus a free-form word. Rows now have fixed columns, so a collapsed line
  // has no comm column and can never prove a runtime - the separator is still what keeps
  // two captured sources from forming one line at all.
  assert.equal(lineHasOwnerProcess(`${delta} 4244 900 claude`, 'loom-b1', 'claude'), false,
    'a collided line is not a ps row and never proves a runtime')
})

test('R watch cadence samples one ps instant per block at 0.25 s', () => {
  const { script } = rWatchOptions({ b1User: 'loom-b1', bWork: '/home/loom-b1/work' })
  assert.match(script, /\bsleep 0\.25\b/, 'the sampler period must stay at a quarter second')
  assert.equal(/\bsleep 1\b/.test(script), false, 'the one-second period missed short CLI runs')
  assert.equal(/\bsleep 2\b/.test(script), false, 'the 2 s period that missed Run5 R06 must not come back')
  assert.equal(script.split('ps -eo').length, 2, 'exactly one ps sample per `=== ... ===` block, as R07 reads blocks as instants')
  assert.ok(script.includes('user=,pid=,ppid=,etime=,comm='), 'fixed comm-only columns, never argv')
  assert.equal(/cmdline|environ|--forest/.test(script), false, 'the watch never reads argv or /proc/<pid>/cmdline')
  assert.ok(script.includes('readlink "/proc/$pid/exe"'), 'the kernel exe link is read for the sampled pid')
})

test('R watch parameters are fixed and regression-tested (log name never undefined)', () => {
  const topology = { b1User: 'loom-b1', bWork: '/home/loom-b1/work' }
  const options = rWatchOptions(topology)
  assert.equal(options.logName, R_WATCH_LOG)
  assert.equal(R_WATCH_LOG, 'R-b1-live.log')
  assert.equal(options.user, 'loom-b1')
  assert.ok(options.script.includes('comm'), 'watch collects comm only, never argv')
  assert.ok(!options.script.includes('--forest'), 'watch must not collect raw argv via --forest')
  assert.deepEqual(RUNTIME_CLI_COMMS.sort(), ['claude', 'codex', 'deepseek-harness', 'dsh', 'pi'])
})

test('five-sample orphan watch: the LAST sample decides, early in-flight samples do not fail', () => {
  const log = ['12:00:01', ' 111 loom-node', ' 222 codex', '12:00:02', ' 111 loom-node', '12:00:03', ' 111 loom-node', '12:00:04', ' 111 loom-node', '12:00:05', ' 111 loom-node', 'PS-CLEAN-CHECK-END'].join('\n')
  const samples = parseOrphanSamples(log)
  assert.equal(samples.length, 5)
  assert.ok(samples[0].some(row => row.comm === 'codex'), 'the first sample may still show the kill in flight')
  const residual = samples.at(-1).filter(row => RUNTIME_CLI_COMMS.includes(row.comm))
  assert.deepEqual(residual, [], 'vanished process must not fail the five-second check')
  const dirty = parseOrphanSamples(log.replace('12:00:05\n 111 loom-node', '12:00:05\n 111 loom-node\n 333 codex'))
  assert.ok(dirty.at(-1).some(row => row.comm === 'codex'), 'a real residue in the last sample must be detectable')
})

test('ps rows are parsed field by field, so collided or free-form lines are never rows', () => {
  assert.deepEqual(parseProcessRow('loom-b1  111     1 0:05 loom-node'), { owner: 'loom-b1', pid: 111, ppid: 1, comm: 'loom-node' })
  assert.deepEqual(parseProcessRow('loom-b1   4242   900 claude'), { owner: 'loom-b1', pid: 4242, ppid: 900, comm: 'claude' })
  assert.deepEqual(parseProcessRow('loom-b1 900 1 0:01 51 exe=codex'), { owner: 'loom-b1', pid: 900, ppid: 1, comm: '51', exe: 'codex' })
  assert.equal(parseProcessRow('loom-b1    900      1 20:14 loom-node 4244 900 claude'), null, 'the collided old-vulnerability line is not a row')
  assert.equal(parseProcessRow('USER       PID  PPID COMMAND'), null, 'a header is not a row')
  assert.equal(parseProcessRow(' 4244 900 claude'), null, 'a row without the owner column is not a row')
  assert.equal(parseProcessRow('loom-b1 900 1 0:01 deepseek harness'), null, 'a space inside comm is not a valid row (fail closed)')
  assert.equal(parseProcessRow('loom-b1 900 1 0:01 codex exe=codex extra'), null, 'the exe tag may only be the last column')
})

test('a tagged row proves the runtime from the kernel exe tag even when its comm is a bare fd number', () => {
  for (const runtime of ['claude', 'codex']) {
    const row = `loom-b1  777   111 0:03 51 exe=${runtime}\n`
    assert.equal(lineHasOwnerProcess(row, 'loom-b1', runtime), true, `${runtime}: numeric comm plus its exe tag is the live fd-exec shape`)
    assert.equal(lineHasOwnerProcess(row, 'loom-b10', runtime), false, 'the owner column is exact, never a prefix')
    assert.equal(lineHasOwnerProcess(row, 'root', runtime), false, 'another owner never proves the runtime')
  }
  assert.equal(lineHasOwnerProcess('loom-b1  777   111 0:03 51\n', 'loom-b1', 'claude'), false, 'a numeric comm on its own proves nothing')
  assert.equal(lineHasOwnerProcess('loom-b1  777   111 0:03 51 exe=node\n', 'loom-b1', 'claude'), false, 'generic node never proves claude')
  assert.equal(lineHasOwnerProcess('loom-b1  777   111 0:03 51 exe=-\n', 'loom-b1', 'claude'), false, 'an unsafe target is an explicit non-runtime state')
  assert.equal(lineHasOwnerProcess('loom-b1  777   111 0:03 51 exe=unknown\n', 'loom-b1', 'codex'), false, 'an unreadable target never proves a runtime')
  assert.equal(lineHasOwnerProcess('loom-b1  777   111 0:03 51 exe=deleted\n', 'loom-b1', 'codex'), false, 'a deleted target never proves a runtime')
  assert.equal(lineHasOwnerProcess('loom-b1  777   111 0:03 51 exe=codex\n', 'loom-b1', 'claude'), false, 'one runtime tag never proves another runtime')
  assert.equal(lineHasOwnerProcess('loom-b1  111   111 0:03 codex exe=claude\n', 'loom-b1', 'claude'), true, 'a tag decides over a misleading comm')
  assert.equal(lineHasOwnerProcess('loom-b1  111   111 0:03 codex exe=claude\n', 'loom-b1', 'codex'), false, 'the same row never proves the comm it carries')
})

test('generic node and the DSH MainThread legacy comm never widen into a node bypass', () => {
  for (const runtime of ['codex', 'claude', 'pi', 'dsh']) {
    assert.equal(lineHasOwnerProcess('loom-b1  800   111 0:10 node exe=node\n', 'loom-b1', runtime), false, `exe=node never proves ${runtime}`)
  }
  assert.equal(lineHasOwnerProcess('loom-b1  800   111 0:10 node\n', 'loom-b1', 'dsh'), false, 'a comm-only node row never proves dsh')
  // MainThread is the DSH legacy comm for an UNTAGGED row only; a tag always decides.
  assert.equal(lineHasOwnerProcess('loom-b1  801   111 0:10 MainThread\n', 'loom-b1', 'dsh'), true, 'the legacy untagged MainThread row still counts')
  for (const tag of ['node', '-', 'unknown', 'deleted']) {
    assert.equal(lineHasOwnerProcess(`loom-b1  801   111 0:10 MainThread exe=${tag}\n`, 'loom-b1', 'dsh'), false, `exe=${tag} never proves dsh even with the MainThread comm`)
  }
  assert.equal(lineHasOwnerProcess('loom-b1  802   111 0:10 51 exe=dsh\n', 'loom-b1', 'dsh'), true, 'only the dsh tag proves dsh for a numeric comm')
})

test('R07 coexistence needs all four runtimes in one ps instant, never across instants', () => {
  const frame = (header, rows) => [`=== ${header} ===`, ...rows].join('\n')
  const allFour = ['loom-b1  701  111 0:02 51 exe=pi', 'loom-b1  702  111 0:02 51 exe=codex',
    'loom-b1  703  111 0:02 51 exe=claude', 'loom-b1  704  111 0:02 MainThread exe=dsh', '-- work --', 'pi-r07.md']
  assert.equal(fourRuntimesInOneBlock(frame('2026-12-03 10:00:01', allFour), 'loom-b1'), true)
  assert.equal(fourRuntimesInOneBlock(frame('2026-12-03 10:00:01', allFour.filter(row => !row.includes('exe=dsh'))), 'loom-b1'), false, 'a missing runtime is never filled in')
  assert.equal(fourRuntimesInOneBlock(frame('2026-12-03 10:00:01', allFour.map(row => row.replace('loom-b1  703', 'root      703'))), 'loom-b1'), false, 'an owner mismatch never counts')
  assert.equal(fourRuntimesInOneBlock(frame('2026-12-03 10:00:01', allFour.map(row => row.replace(/ 51 exe=\S+/, ' 51 exe=node'))), 'loom-b1'), false, 'generic exe=node rows never stand in for runtimes')
  const split = [frame('2026-12-03 10:00:01', allFour.slice(0, 2)), frame('2026-12-03 10:00:02', allFour.slice(2, 4))].join('\n')
  assert.equal(fourRuntimesInOneBlock(split, 'loom-b1'), false, 'two instants are never one coexistence proof')
  const legacy = ['loom-b1  701  111 0:02 pi', 'loom-b1  702  111 0:02 codex',
    'loom-b1  703  111 0:02 claude.exe', 'loom-b1  704  111 0:02 deepseek-harness']
  assert.equal(fourRuntimesInOneBlock(frame('2026-12-03 10:00:01', legacy), 'loom-b1'), true, 'an untagged comm-only capture stays compatible')
})

test('tagged orphan rows resolve a numeric comm, and legacy two-column rows still parse', () => {
  const log = ['12:00:01', ' 111 loom-node exe=loom-node', ' 900 51 exe=codex', '12:00:02', ' 111 loom-node exe=loom-node',
    '12:00:03', ' 111 loom-node', '12:00:04', ' 111 loom-node exe=loom-node', '12:00:05', ' 111 loom-node exe=loom-node',
    'PS-CLEAN-CHECK-END'].join('\n')
  const samples = parseOrphanSamples(log)
  assert.equal(samples.length, 5)
  assert.deepEqual(samples[0][0], { pid: 111, comm: 'loom-node', exe: 'loom-node' })
  assert.deepEqual(samples[0][1], { pid: 900, comm: '51', exe: 'codex' }, 'the fd-exec shape keeps its kernel tag')
  assert.deepEqual(samples[2][0], { pid: 111, comm: 'loom-node' }, 'a legacy two-column row still parses without an exe field')
  assert.deepEqual(orphanResidual(samples.at(-1)), [], 'the node service itself is never a runtime orphan')
  assert.equal(orphanResidual([{ pid: 900, comm: '51', exe: 'codex' }]).length, 1, 'comm 51 with exe=codex is residual')
  assert.equal(orphanResidual([{ pid: 901, comm: '51', exe: 'claude' }]).length, 1, 'comm 51 with exe=claude is residual')
  assert.equal(orphanResidual([{ pid: 902, comm: 'codex' }]).length, 1, 'the legacy two-column comm stays residual')
  assert.equal(orphanResidual([{ pid: 903, comm: '51', exe: 'node' }]).length, 0, 'exe=node alone is not a runtime tag')
})

test('an unresolved executable identity in the last sample refuses the orphan proof', () => {
  assert.equal(unresolvedOrphanRows([{ pid: 900, comm: '51' }]).length, 1, 'a numeric comm without any tag is unresolved')
  for (const exe of ['unknown', 'deleted', '-', 'node']) {
    assert.equal(unresolvedOrphanRows([{ pid: 900, comm: '51', exe }]).length, 1, `exe=${exe} is not a resolved runtime identity`)
  }
  assert.deepEqual(unresolvedOrphanRows([{ pid: 900, comm: '51', exe: 'codex' }]), [], 'a tagged runtime row is resolved (and separately residual)')
  assert.deepEqual(unresolvedOrphanRows([{ pid: 111, comm: 'loom-node', exe: 'loom-node' }]), [], 'a resolved non-runtime comm is not an unresolved candidate')
  assert.deepEqual(unresolvedOrphanRows([{ pid: 111, comm: '707', exe: 'loom-node' }]), [], 'a numeric comm resolved as the node service is not refused')
  // A recognized legacy runtime comm is a refusal candidate too, not only a numeric comm.
  for (const comm of ['claude.exe', 'MainThread', 'deepseek-harness', 'claude']) {
    for (const exe of ['unknown', 'deleted', '-']) {
      assert.equal(unresolvedOrphanRows([{ pid: 900, comm, exe }]).length, 1, `${comm} with exe=${exe} is an unresolved runtime identity`)
    }
    assert.equal(unresolvedOrphanRows([{ pid: 900, comm }]).length, 1, `${comm} without any tag is unresolved`)
  }
  assert.deepEqual(unresolvedOrphanRows([{ pid: 900, comm: 'claude.exe', exe: 'claude' }]), [], 'a tagged claude.exe row is resolved')
  assert.equal(orphanResidual([{ pid: 900, comm: 'claude.exe', exe: 'claude' }]).length, 1, 'and the tag makes it residual')
  assert.equal(orphanResidual([{ pid: 901, comm: 'MainThread', exe: 'dsh' }]).length, 1, 'MainThread exe=dsh is residual through the tag')
  assert.deepEqual(unresolvedOrphanRows([{ pid: 901, comm: 'MainThread', exe: 'dsh' }]), [], 'and resolved')
})

test('generated shell inputs are POSIX single-quoted, never JSON double quotes', () => {
  assert.equal(shQuote(`a'b`), "'a'\\''b'")
  assert.equal(shQuote('$(id)'), "'$(id)'")
  assert.equal(shQuote('`id`'), "'`id`'")
  assert.equal(shQuote('a;b'), "'a;b'")
  assert.equal(shQuote(''), "''")
  const hostileRoot = `/home/loom-b1/$(touch pwn);\`id\` 'x'`
  const { script } = rWatchOptions({ b1User: 'loom-b1', bWork: hostileRoot })
  assert.ok(script.includes(shQuote(hostileRoot)), 'the workspace path is single-quoted')
  assert.equal(script.includes(JSON.stringify(hostileRoot)), false, 'JSON double quotes are not shell escaping')
  assert.equal(script.includes('ls "'), false, 'the workspace path is not double-quoted')
  const hostileUser = `loom-b1;$(id) \`id\` 'q'`
  const orphan = b1OrphanScript(hostileUser)
  assert.ok(orphan.includes(shQuote(hostileUser)), 'the ps -u owner is single-quoted')
  assert.equal(orphan.includes(JSON.stringify(hostileUser)), false)
  for (const generated of [script, b1PsScript, b1OrphanScript('loom-b1')]) {
    assert.ok(generated.includes('readlink "/proc/$pid/exe"'), 'every capture reads the kernel exe link')
    assert.equal(/cmdline|environ|\bargv\b|--forest/.test(generated), false, 'captures never read argv or /proc/<pid>/cmdline')
    for (const line of generated.split('\n').filter(text => /^\s*(printf|echo)\b/.test(text))) {
      assert.equal(line.includes('$target'), false, 'the executable target itself is never printed')
    }
  }
})

test('only the briefed suffix branches produce a closed exe tag', () => {
  for (const branch of ['*/codex) tag=codex', '*/claude|*/claude.exe) tag=claude',
    '*/runtime-pi/node/node|*/runtime-pi/pi) tag=pi', '*/runtime-dsh/node/node|*/runtime-dsh/dsh) tag=dsh',
    '*/loom-node) tag=loom-node']) {
    assert.ok(b1PsScript.includes(branch), `explicit suffix branch present: ${branch}`)
  }
  assert.ok(b1PsScript.includes("pi|dsh|loom-node) tag='-'"), 'a bare pi/dsh/loom-node basename is never a closed tag')
  assert.ok(b1PsScript.indexOf('*/runtime-pi/node/node') < b1PsScript.indexOf("pi|dsh|loom-node) tag='-'"),
    'the reserve check is the fallback, after the explicit suffix branches')
})

test('process matchers are finite: no arbitrary regex, no substring owner, no generic node alias', () => {
  // The exact historical aliases still identify their runtime through the strict row rule.
  assert.equal(lineHasOwnerProcess('loom-b1  444   111 0:01 pi\n', 'loom-b1', '(^|[ /])pi($|[ /])'), true)
  assert.equal(lineHasOwnerProcess('loom-b1  444   111 0:01 node exe=node\n', 'loom-b1', '(^|[ /])pi($|[ /])'), false, 'the pi alias never accepts a generic node row')
  assert.equal(lineHasOwnerProcess('loom-b1  444   111 0:01 deepseek-harness\n', 'loom-b1', 'deepseek-harness'), true, 'the exact legacy dsh comm still resolves to dsh')
  assert.equal(lineHasOwnerProcess('loom-b1  444   111 0:01 MainThread exe=node\n', 'loom-b1', 'deepseek-harness'), false, 'a tagged node row never resolves through the dsh alias')
  // Malformed owner text, owner prefixes and listing-shaped lines never match.
  assert.equal(lineHasOwnerProcess('loom-b1 loom-node\n', 'loom-b1', 'claude'), false, 'a two-token listing line is not a row')
  assert.equal(lineHasOwnerProcess('loom-b10  700  111 0:01 51 exe=claude\n', 'loom-b1', 'claude'), false, 'an owner prefix is never the owner')
  assert.equal(lineHasOwnerProcess('owner loom-b1  700 111 0:01 51 exe=claude\n', 'loom-b1', 'claude'), false, 'owner text inside another column never counts')
  // The two non-runtime literals parse genuine rows only.
  assert.equal(lineHasOwnerProcess('loom-b1  900   111 20:14 loom-node\n', 'loom-b1', 'loom-node'), true)
  assert.equal(lineHasOwnerProcess('loom-b1  900   111 20:14 node\n', 'loom-b1', 'loom-node'), false, 'another comm never satisfies the loom-node literal')
  assert.equal(lineHasOwnerProcess('loom-b1  900   111 20:14 sleep\n', 'loom-b1', 'touch|denied-should-not-exist'), false)
  assert.equal(lineHasOwnerProcess('loom-b1  900   111 20:14 touch\n', 'loom-b1', 'touch|denied-should-not-exist'), true)
  // Anything else is refused instead of compiled as a regex.
  assert.throws(() => lineHasOwnerProcess('loom-b1  900 111 20:14 touch\n', 'loom-b1', 'touch|.*'), /unsupported process matcher/)
  assert.throws(() => lineHasOwnerProcess('anything', 'loom-b1', '.*'), /unsupported process matcher/)
})

test('a work listing can never masquerade as process rows or as an R07 frame boundary', () => {
  const watch = [
    '=== 2026-12-03 10:00:01 ===',
    'loom-b1  701  111 0:02 51 exe=pi',
    '-- work --',
    'work: loom-b1  702  111 0:02 51 exe=codex',
    'work: === 2026-12-03 10:00:02 ===',
    'loom-b1  703  111 0:02 51 exe=claude',
    '=== 2026-12-03 10:00:03 ===',
    'loom-b1  704  111 0:02 51 exe=codex',
    '-- work --',
    'work: hello.md'
  ].join('\n')
  assert.deepEqual(watchFrames(watch), [['loom-b1  701  111 0:02 51 exe=pi'], ['loom-b1  704  111 0:02 51 exe=codex']],
    'prefixed listing lines never open a frame and unprefixed listing rows are dropped')
  assert.equal(fourRuntimesInOneBlock(watch, 'loom-b1'), false, 'rows outside a frame are never coexistence proof')
  assert.equal(lineHasOwnerProcess(watch, 'loom-b1', 'codex'), true, 'the framed row still counts')
  assert.equal(lineHasOwnerProcess(watch, 'loom-b1', 'claude'), false, 'a listing-shaped claude row never counts')
  const prelude = ['loom-b1  701  111 0:02 51 exe=pi', 'loom-b1  702  111 0:02 51 exe=codex',
    'loom-b1  703  111 0:02 51 exe=claude', 'loom-b1  704  111 0:02 51 exe=dsh'].join('\n')
  assert.equal(fourRuntimesInOneBlock(prelude, 'loom-b1'), false, 'without a === header === there is no instant')
  assert.equal(lineHasOwnerProcess('loom-b1  4242   900 claude\n', 'loom-b1', 'claude'), true, 'a headerless mid-run capture still works')
  assert.deepEqual(watchRows('loom-b1  4242   900 claude\n').filter(line => line.trim()), ['loom-b1  4242   900 claude'])
  // Every listing line is printed with the prefix, ls errors included.
  const { script } = rWatchOptions({ b1User: 'loom-b1', bWork: '/home/loom-b1/work' })
  assert.ok(script.includes("| while IFS= read -r entry; do printf 'work: %s\\n' \"$entry\"; done"),
    'the listing is prefixed line by line, so a row-shaped file name stays inside the listing')
})

test('session env parses the BrowserSession schema and refuses fabricated shapes', () => {
  const session = parseSessionEnv(JSON.stringify({ token: 'tok-1', ownerId: 'owner-1', expiresAt: 123 }))
  assert.deepEqual(session, { token: 'tok-1', ownerId: 'owner-1', expiresAt: 123 })
  assert.deepEqual(parseSessionEnv(JSON.stringify({ token: 'tok-1', ownerId: 'owner-1' })).expiresAt, null)
  assert.throws(() => parseSessionEnv('not-json'), /BrowserSession schema/)
  assert.throws(() => parseSessionEnv(JSON.stringify({ token: 'tok-1' })), /ownerId/)
  assert.throws(() => parseSessionEnv(JSON.stringify({ ownerId: 'owner-1' })), /token/)
})

test('missing prerequisites block, never pass and never reach the network', async () => {
  for (const fn of [R01, R06, R10, R11, R12]) {
    await assert.rejects(fn({ options: {} }), error => error.blocked === true)
  }
})

test('R10 refusal proof reads the product denial node, not only the transcript', async () => {
  // The real conversation DOM: `.ln-approval-result` is a sibling of `.ln-transcript`.
  const page = (...nodes) => ({
    querySelectorAll: selector => nodes.filter(node => node.selector === selector),
    querySelector: selector => nodes.find(node => node.selector === selector) ?? null
  })
  const transcript = { selector: '.ln-transcript', innerText: '' }
  const denied = { selector: '.ln-approval-result[data-state="denied"]', innerText: 'touch denied-should-not-exist 已拒绝' }
  const approved = { selector: '.ln-approval-result[data-state="approved"]', innerText: 'ls work 已同意' }
  const presented = document => Boolean(new Function('document', `return (${REFUSAL_PRESENTED})`)(document))
  assert.equal(presented(page(transcript, denied)), true, 'the sibling denied result IS the refusal presentation')
  assert.equal(presented(page({ ...transcript, innerText: '已拒绝，未执行该命令' })), true, 'transcript wording also stands')
  assert.equal(presented(page(transcript, approved)), false, 'an approved result is never a refusal')
  assert.equal(presented(page(transcript)), false, 'a silent ignore must never pass')
  const browser = { wait: async (expression, timeoutMs) => { assert.equal(expression, REFUSAL_PRESENTED); assert.equal(timeoutMs, 20000); return true } }
  assert.equal(await refusalPresented(browser), true)
  assert.equal(await refusalPresented({ wait: async () => { throw Error('Evidence page condition timed out') } }), false, 'a wait timeout stays a failure')
})

test('R06 needs the explicit claude isolation switch; R12 needs in-session run records and ordered parseable clocks', async () => {
  await assert.rejects(R06({ options: { r: {} } }), error => error.blocked === true)
  await assert.rejects(R12({ options: {} }), error => error.blocked === true && /R03/.test(error.message))
  assertReceiptClock({ caseId: 'R03', startedAt: '2026-01-01T00:00:01Z', finishedAt: '2026-01-01T00:00:02Z' })
  assert.throws(() => assertReceiptClock({ caseId: 'R04', startedAt: null, finishedAt: null }), /not parseable/, 'null clocks never pass')
  assert.throws(() => assertReceiptClock({ caseId: 'R05', startedAt: '2026-01-01T00:00:02Z', finishedAt: '2026-01-01T00:00:01Z' }), /precedes/, 'end-before-start never passes')
})

test('R room opening presses the real sidebar button and proves the switch, never the row DIV', () => {
  // Sidebar.tsx:105-110: the row DIV has no click handler; only the nested button selects.
  const button = roomButton('主助手 · 验收')
  assert.ok(button.includes('button.ln-conversation-main'), 'the click target must be the select button')
  assert.equal(button.includes('ln-conversation-row'), false, 'the handler-less row DIV is never the target')
  assert.ok(button.indexOf("getAttribute('title') === want") < button.indexOf('includes(want)'), 'exact title match comes before the substring fallback')
  const selected = roomSelected('主助手 · 验收')
  assert.ok(selected.includes('button.ln-conversation-main[aria-current="page"]'), 'selection is proven by the product aria-current state')
  assert.ok(selected.includes('.ln-identity-pill strong'), 'the rendered room heading must be that room')
  assert.ok(selected.includes('.ln-composer textarea'), 'the composer must be ready before the send')
})

test('R10 approval buttons are scoped to the pending card and allow-once WINS structurally', () => {
  const allow = approvalPendingButtons(true)
  assert.ok(allow.includes('.ln-approval-request[data-state="pending"]'), 'the pending card scopes the search')
  assert.ok(allow.includes("buttons.filter(e => e.classList.contains('is-once'))"), 'allow-once is selected by its product class')
  assert.ok(allow.includes('return once.length ? once : buttons.filter('), 'the is-once set alone is returned; the label filter is only the empty fallback')
  assert.ok(allow.indexOf("classList.contains('is-once')") < allow.indexOf('允许'), 'structure is decided before any label text')
  assert.equal(/classList\.contains\('is-once'\)\s*\|\|/.test(allow), false, 'never an OR that lets is-persistent into the allow press')
  assert.equal(allow.includes('querySelectorAll("button")'), false, 'never a document-wide 允许 match')
  const deny = approvalPendingButtons(false)
  assert.ok(deny.includes('.ln-approval-request[data-state="pending"]') && deny.includes('拒绝'))
  assert.equal(deny.includes('is-once'), false, 'deny carries no allow class')
  assert.ok(REFUSAL_PRESENTED.includes('.ln-approval-result[data-state="denied"]'), 'the denial presentation check is unchanged')
})

// --- R06 end-to-end wiring: the real R06 -> sharedRuntimeCase path with a cached
// rTopology/rBrowser and real temp terminal logs. Fixtures stay local to the test file; no
// production seam is added for testing. The delta is the Run5 R06 shape (the claude.exe line
// is owned by root, never by loom-b1), so the case can only pass by reading the captured
// B1-PS artefact - reverting the wiring to delta-only fails this test. ---
async function r06Case({ psLines, deltaLines }) {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'loom-r06-wiring-'))
  const calls = []
  const item = { runtime: 'claude', memberId: 'member-claude', threadId: 'thread-claude', missionId: 'mission-claude',
    workspaceId: 'workspace-b1', workspaceRoot: '/home/loom-b1/work', memberName: 'Claude member' }
  // The composer text carries the run marker; the fake product echoes it back as the reply.
  const marker = () => /\bloom-claude-[0-9a-f-]{36}\b/.exec(calls.join('\n'))?.[0]
  const settled = () => ({ id: 'run-r06', agentId: item.memberId, status: 'succeeded', version: 1,
    workspace: { path: item.workspaceRoot }, runtimeModel: { adapterKind: 'claude-code-cli', modelId: 'deepseek-v4.1-flash' } })
  let selection = null, polls = 0
  const rpc = async (operation, params) => {
    calls.push(`rpc:${operation}`)
    if (operation === 'members.executionTarget.get') {
      return { revision: 1, selection, runtimeDescriptors: [{ adapterKind: 'claude-code-cli',
        memberRuntimeDefaults: { permissions: { permission_mode: 'bypassPermissions' } } }] }
    }
    if (operation === 'members.executionTarget.save') { selection = params.selection; return {} }
    if (operation !== 'threads.open') throw Error(`unexpected rpc ${operation}`)
    polls += 1
    if (polls === 1) return { agentRuns: [], messages: [] }
    if (polls === 2) return { agentRuns: [{ ...settled(), status: 'running' }], messages: [] } // the poll that triggers B1-PS
    return { agentRuns: [settled()], messages: [{ sourceAgentRunId: 'run-r06', authorType: 'agent', body: marker() }] }
  }
  const browser = {
    async navigate(url) { calls.push(`navigate:${url}`) },
    async wait(expression) { calls.push(`wait:${String(expression).slice(0, 60)}`); return true },
    async click(selector) { calls.push(`click:${String(selector).slice(0, 60)}`) },
    async evaluate(expression) { calls.push(String(expression)) }, // fill() records the composer text, hence the marker
    async setCaseLabel(caseId) { calls.push(`label:${caseId}`) }
  }
  const terminalCommand = async (command, args, suffix) => {
    calls.push(`terminal:${suffix}`)
    const logPath = join(dir, `${suffix}.log`)
    await writeFile(logPath, suffix === 'B1-PS' ? psLines : suffix === 'B1-CAT' ? `${marker()}\n` : 'ABSENT-FROM-A\n')
    return { exitCode: 0, evidenceStatus: 'pass', logPath }
  }
  const content = () => `${marker()}\n`
  const c = {
    options: {}, out: dir, caseId: 'R06', files: [], secrets: [], cleanups: [],
    rTopology: { endpoint: 'http://127.0.0.1:9', config: { claudeRuntimeEnabled: true, runTimeoutSeconds: 30 }, cases: [item],
      fixture: { nodeId: 'node-B' }, rpc, b1User: 'loom-b1', aUser: 'loom-a', b2User: 'loom-b2',
      client: { workspaceFiles: async () => ({ truncated: false, data: Buffer.from(content()).toString('base64'),
        size: Buffer.byteLength(content()) }) } },
    rBrowser: browser, browser,
    rVideoState: { recording: true, watch: { offset: () => 0, deltaText: async () => deltaLines } },
    shots: async name => { calls.push(`shot:${name}`) },
    receipt: async name => { calls.push(`receipt:${name}`) },
    terminalCommand
  }
  return { c, calls, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('R06 wiring proves ownership from the explicit B1-PS log when the delta has no loom-b1 claude.exe line', async () => {
  const deltaLines = ['=== 2026-12-03 10:11:01 ===', 'loom-b1    900      1 20:14 loom-node', 'root      4243      1 20:15 claude.exe',
    '-- work --', 'hello.md'].join('\n')
  const psLines = ['USER       PID  PPID COMMAND', 'loom-b1   4242   900 claude.exe', 'root      4243     1 claude.exe'].join('\n')
  assert.equal(lineHasOwnerProcess(deltaLines, 'loom-b1', 'claude'), false, 'the Run5 delta shape cannot prove ownership on its own')
  const { c, calls, cleanup } = await r06Case({ psLines, deltaLines })
  try { await R06(c) } finally { await cleanup() }
  assert.ok(calls.includes('terminal:B1-PS'), 'the mid-run ps artefact was captured')
  assert.equal(c.rRuns.length, 1)
  assert.equal(c.rRuns[0].runtime, 'claude')
  assert.ok(calls.includes('terminal:B1-CAT'), 'the run reached the file evidence after the ownership proof')
})

test('R06 wiring fails when only another owner owns the claude.exe ps line', async () => {
  const deltaLines = ['=== 2026-12-03 10:11:01 ===', 'loom-b1    900      1 20:14 loom-node', '-- work --', 'hello.md'].join('\n')
  const psLines = ['USER       PID  PPID COMMAND', 'root      4243      1 claude.exe', 'loom-b1    900      1 loom-node'].join('\n')
  const { c, calls, cleanup } = await r06Case({ psLines, deltaLines })
  try {
    await assert.rejects(() => R06(c), /b1 runtime process evidence missing/)
  } finally { await cleanup() }
  assert.equal(calls.includes('terminal:B1-CAT'), false, 'the failing case never reaches the file evidence')
  assert.equal(c.rRuns, undefined, 'a failed ownership proof records no run')
})
