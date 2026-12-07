import test from 'node:test'
import assert from 'node:assert/strict'
import { adapters, validateTopology, assertRunShape, assertRemoteBytes, assertReceiptClock, lineHasOwnerProcess, parseProcessRow, fourRuntimesInOneBlock, watchFrames, watchRows, parseOrphanSamples, orphanResidual, unresolvedOrphanRows, evaluateR08StopProof, b1OrphanSnapshotScript, parseSessionEnv, rWatchOptions, shQuote, b1PsScript, b1OrphanScript, R_WATCH_LOG, RUNTIME_CLI_COMMS, REFUSAL_PRESENTED, refusalPresented, roomButton, roomSelected, approvalPendingButtons, validateR11WorkspaceApproval, settleR11TurnWithApprovals, r11AllowOnceButton, R11_PENDING_CARDS, MAX_R11_TURN_APPROVALS, R11_TURN_TIMEOUT_MS, isR11RuntimeUnavailableError, R01, R06, R09, R10, R11, R12, claudeRuntimeEnabled } from './cases-r.mjs'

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

test('R06 enables claude by default and honors explicit disable; R12 needs in-session run records and ordered parseable clocks', async () => {
  await assert.rejects(R06({ options: { r: { claudeRuntimeEnabled: false } } }), error => error.blocked === true)
  // Claude on the controlled end is enabled by default and disabled only by explicit policy.
  assert.equal(claudeRuntimeEnabled({}, {}), true)
  assert.equal(claudeRuntimeEnabled({ claudeRuntimeEnabled: true }, {}), true)
  assert.equal(claudeRuntimeEnabled({}, { LOOM_CLAUDE_RUNTIME_ENABLED: '1' }), true)
  assert.equal(claudeRuntimeEnabled({}, { LOOM_CLAUDE_RUNTIME_ENABLED: '0' }), false)
  assert.equal(claudeRuntimeEnabled({}, { LOOM_CLAUDE_RUNTIME_DISABLED: '1' }), false)
  assert.equal(claudeRuntimeEnabled({ claudeRuntimeEnabled: false }, {}), false)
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

// --- R09 reconnect proof: the kill is the exact kernel comm (never -f, which also matches the
// user's `sh -c` watch script because its argv literally contains loom-node) and the live
// transcript mark is taken BEFORE the kill, so the delta read after the restart really spans
// the disconnect. Behavioral: the real R09 runs against a recorded terminal/watch fixture; no
// service is started or signalled. ---
// A distinctive owned user, NOT the production default `loom-b1`: a hardcoded default in R09
// would then fail the expected argv and the owned-owner delta check instead of passing.
const R09_OWNER = 'loom-r09-owner'
async function r09Case({ deltaLines, offset = 7 } = {}) {
  // loom-node keeps its OWN stdout/stderr files; the fixture writes them so the tail-echo
  // path is exercised with real file reads (no production seam added for testing).
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'loom-r09-wiring-'))
  const stdoutPath = join(dir, 'loom-node.stdout.log'), stderrPath = join(dir, 'loom-node.stderr.log')
  await writeFile(stdoutPath, 'loom-node started\nnode connected\n')
  await writeFile(stderrPath, 'loom-node warning: none\n')
  const calls = [], receipts = [], terminals = [], files = []
  let killed = false, restarted = false, polls = 0
  const rpc = async operation => {
    assert.equal(operation, 'threads.open')
    calls.push('rpc:threads.open')
    polls += 1
    if (polls === 1) return { agentRuns: [], messages: [] } // baseline before the send
    if (polls === 2) return { agentRuns: [{ id: 'run-r09', status: 'running' }], messages: [] } // kill-time run
    return { agentRuns: [{ id: 'run-r09', status: 'succeeded' }], messages: [] } // after reconnect
  }
  const listNodes = async () => {
    const phase = !killed ? 'online' : restarted ? 'restarted-online' : 'offline'
    calls.push(`listNodes:${phase}`)
    return { nodes: [{ nodeId: 'node-B', status: phase === 'offline' ? 'offline' : 'online' }] }
  }
  const terminalCommand = async (command, args, suffix) => {
    terminals.push({ command, args: [...args], suffix })
    calls.push(`terminal:${suffix}`)
    if (suffix === 'B1-KILL-NODE') killed = true
    if (suffix === 'B1-RESTART-NODE') restarted = true
    return { exitCode: 0, evidenceStatus: 'pass' }
  }
  // The fixture itself discriminates the bug: a mark taken after the kill is refused, so the
  // ordering assertions below cannot be satisfied by a lazily re-read offset.
  const mark = () => {
    if (killed) throw Error('R09 watch mark was taken after the node kill')
    calls.push('watch:offset')
    return offset
  }
  const watch = {
    offset: mark,
    deltaText: async from => { calls.push(`watch:delta:${from}`); return deltaLines }
  }
  const browser = {
    async navigate(url) { calls.push(`navigate:${url}`) },
    async wait(expression) { calls.push(`wait:${String(expression).slice(0, 40)}`); return true },
    async click(selector) { calls.push(`click:${String(selector).slice(0, 60)}`) },
    async evaluate(expression) { calls.push(String(expression).slice(0, 60)) },
    async setCaseLabel(caseId) { calls.push(`label:${caseId}`) }
  }
  const c = {
    options: {}, out: dir, files, secrets: [], cleanups: [],
    addFile: path => { files.push(path) },
    rTopology: { endpoint: 'http://127.0.0.1:9',
      config: { nodeRestart: { command: 'systemctl', args: ['restart', 'loom-node.service'], stdoutPath, stderrPath }, runTimeoutSeconds: 30 },
      fixture: { nodeId: 'node-B' },
      cases: [{ runtime: 'codex', memberId: 'member-c', threadId: 'thread-c', missionId: 'mission-c',
        workspaceId: 'workspace-c', workspaceRoot: '/home/loom-b1/work' }],
      rpc, b1User: R09_OWNER, client: { listNodes } },
    rBrowser: browser, browser,
    rVideoState: { watch },
    shots: async name => { calls.push(`shot:${name}`) },
    receipt: async (name, payload) => { receipts.push({ name, payload }); calls.push(`receipt:${name}`) },
    terminalCommand
  }
  return { c, calls, receipts, terminals, files, mark, stdoutPath, stderrPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}
const r09Delta = ['=== 2026-12-03 10:11:01 ===', `${R09_OWNER}  900  1 20:14 loom-node exe=loom-node`, '-- work --'].join('\n')

test('R09 kills the exact loom-node comm as the owned user, never an argv (-f) match', async () => {
  assert.notEqual(R09_OWNER, 'loom-b1', 'the fixture owner is distinctive, so a hardcoded default cannot pass')
  const harness = await r09Case({ deltaLines: r09Delta })
  try { await R09(harness.c) } finally { await harness.cleanup() }
  const kill = harness.terminals.find(row => row.suffix === 'B1-KILL-NODE')
  assert.ok(kill, 'the kill terminal command really ran')
  assert.equal(kill.command, 'runuser', 'the kill is scoped to the owned user through runuser')
  assert.deepEqual(kill.args, ['-u', R09_OWNER, '--', 'pkill', '-x', 'loom-node'],
    'exact kernel comm: -x loom-node as the exact fixture-owned topology.b1User')
  assert.equal(kill.args.at(-2), '-x', 'the signal selector is the exact-comm flag')
  assert.equal(kill.args.at(-1), 'loom-node')
  assert.equal(kill.args.includes('-f'), false, '-f also matches the user sh -c watcher and is never used')
  for (const row of harness.terminals) {
    assert.equal(row.args.includes('-f'), false, `the R09 kill path never passes -f (${row.suffix})`)
  }
  // The real disconnect/reconnect assertions are still exercised, not loosened.
  assert.ok(harness.calls.includes('listNodes:online'), 'the node had to be online before the kill')
  assert.ok(harness.calls.includes('listNodes:offline'), 'A really observed the node go offline after the kill')
  assert.ok(harness.calls.includes('listNodes:restarted-online'), 'the restart hook really brought it back online')
  const receipt = harness.receipts.find(row => row.name === 'r09-recovery')
  assert.deepEqual(receipt.payload, { runStatus: 'succeeded', offlineObserved: true, reonlineObserved: true, resumedOrExplicitFailure: true })
  // loom-node's own stdout/stderr are separate evidence files, inventoried through c.addFile.
  assert.deepEqual(harness.files.map(path => path.replaceAll('\\', '/').split('/').at(-1)).sort(),
    ['R09-loom-node.stderr.tail.log', 'R09-loom-node.stdout.tail.log'])
  const nodeReceipt = harness.receipts.find(row => row.name === 'r09-node-restart')
  assert.equal(nodeReceipt.payload.stdoutPath, harness.stdoutPath)
  assert.equal(nodeReceipt.payload.stderrPath, harness.stderrPath)
  assert.ok(nodeReceipt.payload.stdoutTail.includes('node connected'), 'the node stdout tail is retained (redacted)')
})

test('R09 takes the live-watch mark before the kill so the reconnect delta spans the disconnect', async () => {
  const harness = await r09Case({ deltaLines: r09Delta, offset: 11 })
  try { await R09(harness.c) } finally { await harness.cleanup() }
  assert.equal(harness.calls.filter(entry => entry === 'watch:offset').length, 1, 'exactly one mark is taken, so there is a single evidence window')
  assert.ok(harness.calls.indexOf('watch:offset') < harness.calls.indexOf('terminal:B1-KILL-NODE'),
    'the mark precedes the kill; the fixture refuses a post-kill mark outright')
  assert.ok(harness.calls.indexOf('watch:offset') < harness.calls.indexOf('terminal:B1-RESTART-NODE'),
    'and it precedes the restart hook too')
  assert.ok(harness.calls.indexOf('terminal:B1-RESTART-NODE') < harness.calls.indexOf('watch:delta:11'),
    'the delta is read only after the node came back')
  assert.equal(harness.calls.filter(entry => entry === 'watch:delta:11').length, 1, 'the delta is read from the pre-kill mark')
  assert.ok(harness.calls.includes('listNodes:offline'), 'the outage was real, not skipped')
  assert.ok(harness.calls.includes('shot:disconnect-recovery'), 'the recovery screenshot is still taken')
  // Non-vacuity: with the node killed, the same fixture refuses a mark, which is exactly how
  // the old post-kill capture would have been caught.
  assert.throws(() => harness.mark(), /after the node kill/)
})

test('R09 refuses a loom-node row owned by another user as reconnect evidence', async () => {
  const foreignDelta = ['=== 2026-12-03 10:11:03 ===', 'root  901  1 00:02 loom-node exe=loom-node', '-- work --'].join('\n')
  const harness = await r09Case({ deltaLines: foreignDelta })
  try {
    await assert.rejects(() => R09(harness.c), /reconnect evidence missing from live loom-b1 transcript/,
      'a foreign-owner loom-node row never proves the owned user reconnected')
  } finally { await harness.cleanup() }
  assert.equal(harness.calls.some(entry => entry.startsWith('watch:delta:')), true, 'the owned-process check really ran on the delta')
  assert.equal(harness.receipts.some(row => row.name === 'r09-recovery'), false, 'a failed ownership proof records no recovery receipt')
  assert.ok(harness.calls.includes('listNodes:restarted-online'), 'the node did come back; only ownership separated the two outcomes')
})

// --- R11: Core approval binding plus the fixture-scoped command grammar (pure, no services) ---
const r11B2 = { nodeId: 'node-b2', workspaceId: 'workspace-b2', workRoot: '/home/loom-b2/work' }
const r11Written = 'r11-write-abcd1234.md'
const r11Target = `${r11B2.workRoot}/${r11Written}`
const r11Ctx = { runId: 'run-write', mode: 'write', nodeId: r11B2.nodeId, workspaceId: r11B2.workspaceId, workRoot: r11B2.workRoot, writtenFile: r11Written }
// The Core's own summary format (action.rs workspace_run arm) plus the single shell.command arg.
function r11Approval(command, cwd = '', overrides = {}) {
  return {
    id: 'approval-1', status: 'pending', agentRunId: 'run-write', actionKind: 'workspace_run',
    actionSummary: `Run ${command} on ${r11B2.nodeId} in workspace ${r11B2.workspaceId} cwd ${cwd}`,
    canonicalInput: {
      kind: 'workspace_run', owner_node_id: r11B2.nodeId, policy_revision: 4,
      request: { version: 1, requestId: 'req-1', workspaceId: r11B2.workspaceId, timeoutMs: 30000,
        operation: { kind: 'run', toolId: 'shell.command', args: [command], cwd } }
    },
    ...overrides
  }
}
const R11_WRITE_COMMAND = `printf 'write-ok\\n' > ${r11Target}`
const R11_READ_COMMAND = `ls -la ${r11B2.workRoot}`
const r11WithInput = patch => {
  const approval = r11Approval(R11_WRITE_COMMAND)
  return { ...approval, canonicalInput: { ...approval.canonicalInput, ...patch } }
}
const r11WithRequest = patch => {
  const approval = r11Approval(R11_WRITE_COMMAND)
  return { ...approval, canonicalInput: { ...approval.canonicalInput, request: { ...approval.canonicalInput.request, ...patch } } }
}
const r11WithOperation = patch => {
  const approval = r11Approval(R11_WRITE_COMMAND)
  return r11WithRequest({ operation: { ...approval.canonicalInput.request.operation, ...patch } })
}

test('R11 approval must be pending and bound to the current run, node and workspace', () => {
  const valid = r11Approval(R11_WRITE_COMMAND)
  const accepted = validateR11WorkspaceApproval(valid, r11Ctx)
  assert.deepEqual(accepted, { id: 'approval-1', actionSummary: valid.actionSummary, command: R11_WRITE_COMMAND, cwd: '' })
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, status: 'approved' }, r11Ctx), /not_pending:approved/)
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, status: 'denied' }, r11Ctx), /not_pending:denied/)
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, id: '' }, r11Ctx), /approval_id_missing/)
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, agentRunId: 'run-previous' }, r11Ctx), /another_run/)
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, agentRunId: undefined }, r11Ctx), /another_run/,
    'a missing binding is a refusal, never a timestamp or path fallback')
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, actionKind: 'shell_command' }, r11Ctx), /not_a_workspace_run/)
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, actionSummary: '   ' }, r11Ctx), /summary_missing/)
  assert.throws(() => validateR11WorkspaceApproval({ ...valid, canonicalInput: undefined }, r11Ctx), /canonical_input_missing/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithInput({ kind: 'shell_command' }), r11Ctx), /canonical_input_not_a_workspace_run/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithInput({ owner_node_id: 'node-a' }), r11Ctx), /another_node/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithInput({ owner_node_id: undefined }), r11Ctx), /another_node/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithRequest({ workspaceId: 'workspace-a' }), r11Ctx), /another_workspace/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithRequest({ operation: undefined }), r11Ctx), /operation_missing/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ kind: 'write' }), r11Ctx), /not_a_run/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ toolId: 'file.write' }), r11Ctx), /not_shell_command/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ toolId: 'shell.command ' }), r11Ctx),
    /not_shell_command/, 'the tool id is exact')
  for (const args of [[], [R11_WRITE_COMMAND, 'x'], [['x']], [null]]) {
    assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ args }), r11Ctx), /exactly_one_string/)
  }
  assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ cwd: '/abs' }), r11Ctx), /cwd_must_be_relative/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ cwd: 'a/../b' }), r11Ctx), /cwd_must_be_relative/)
  assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ cwd: undefined }), r11Ctx), /cwd_missing/)
  // Strict relative POSIX cwd: no Windows drive/backslash spelling, no control character.
  for (const cwd of ['C:/tmp', 'c:\\tmp', 'a\\b', 'a\nb', 'a\tb']) {
    assert.throws(() => validateR11WorkspaceApproval(r11WithOperation({ cwd }), r11Ctx), /cwd_must_be_relative/,
      `refused cwd: ${JSON.stringify(cwd)}`)
  }
  // The expected-context itself is never guessed either.
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, mode: 'both' }), /turn_mode_invalid/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, workRoot: 'work' }), /work_root_must_be_absolute/)
  // A `/` work root would make containment universal, so it is never accepted as one.
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, workRoot: '/' }), /work_root_must_be_absolute/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, workRoot: '/home/../etc' }), /work_root_must_be_absolute/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, workRoot: '\\home\\loom-b2\\work' }), /work_root_must_be_absolute/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, writtenFile: 'sub/x.md' }), /bare_relative_name/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, writtenFile: '../x.md' }), /bare_relative_name/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, writtenFile: 'a\\b.md' }), /bare_relative_name/)
  assert.throws(() => validateR11WorkspaceApproval(valid, { ...r11Ctx, runId: '' }), /expected_runId_missing/)
})

test('R11 write turn allows the two-step read clauses and one literal write; the read turn only read-only clauses', () => {
  const probeCommand = `hostname; pwd; ls -la ${r11B2.workRoot}`
  assert.equal(validateR11WorkspaceApproval(r11Approval(probeCommand), r11Ctx).command, probeCommand,
    'the probe step of a two-step write turn is a legal approval on its own')
  const writeStep = `printf 'write-ok\\n' > ${r11Target} && wc -l ${r11Target} && od -c ${r11Target}`
  assert.equal(validateR11WorkspaceApproval(r11Approval(writeStep), r11Ctx).command, writeStep)
  assert.doesNotThrow(() => validateR11WorkspaceApproval(r11Approval(`echo write-ok > ${r11Target}`), r11Ctx))
  assert.doesNotThrow(() => validateR11WorkspaceApproval(r11Approval(`ls -la ${r11B2.workRoot} 2>/dev/null`), r11Ctx))
  assert.doesNotThrow(() => validateR11WorkspaceApproval(r11Approval(`test -e ${r11Target} && cat ${r11Target} 2>/dev/null`), r11Ctx))
  assert.doesNotThrow(() => validateR11WorkspaceApproval(r11Approval(`printf 'write-ok\\n' > ${r11Written}`), r11Ctx),
    'a bare file name is the written file when cwd is the workspace root')
  assert.doesNotThrow(() => validateR11WorkspaceApproval(r11Approval(`printf 'write-ok\\n' > ./${r11Written}`), r11Ctx))
  // Relative write targets are only meaningful from the workspace root.
  assert.throws(() => validateR11WorkspaceApproval(r11Approval(`printf 'write-ok\\n' > ${r11Written}`, 'sub'), r11Ctx),
    /relative_write_target/)
  const readCtx = { ...r11Ctx, mode: 'read' }
  assert.equal(validateR11WorkspaceApproval(r11Approval(R11_READ_COMMAND), readCtx).command, R11_READ_COMMAND)
  assert.throws(() => validateR11WorkspaceApproval(r11Approval(R11_WRITE_COMMAND), readCtx), /only_allows_read_only_commands:printf/,
    'the read turn never accepts a write clause')
  assert.throws(() => validateR11WorkspaceApproval(r11Approval(`echo write-ok > ${r11Target}`), readCtx), /only_allows_read_only_commands:echo/)
  // A standalone clause with no terminator is its own clause: the final bare word is flushed.
  for (const command of ['hostname', 'pwd', `ls -la ${r11B2.workRoot}`]) {
    assert.equal(validateR11WorkspaceApproval(r11Approval(command), readCtx).command, command,
      `a standalone ${command} is a legal read turn`)
  }
  assert.equal(validateR11WorkspaceApproval(r11Approval(`printf 'write-ok\\n' > ${r11Target}`), r11Ctx).command,
    `printf 'write-ok\\n' > ${r11Target}`, 'a standalone write clause with no terminator is legal too')
  // A trailing bare word is validated, never dropped.
  for (const [command, match] of [
    ['pwd; reboot', /not_allowed:reboot/],
    ['pwd; rm', /not_allowed:rm/],
    ['hostname && curl', /not_allowed:curl/],
    ['pwd; cat', /operand_count:cat/]
  ]) assert.throws(() => validateR11WorkspaceApproval(r11Approval(command), r11Ctx), match, `refused: ${command}`)
})

test('R11 fixture guard refuses escapes, expansions, outside paths and every other write', () => {
  const write = command => () => validateR11WorkspaceApproval(r11Approval(command), r11Ctx)
  const cases = [
    [`rm -rf ${r11B2.workRoot}`, /not_allowed:rm/],
    [`curl http://127.0.0.1/`, /not_allowed:curl/],
    ['cat /etc/passwd', /absolute_path_outside_work_root:\/etc\/passwd/],
    ['cat /etc/passwd # root', /comment/],
    [`ls ${r11B2.workRoot} | cat`, /pipe/],
    [`ls ${r11B2.workRoot} &`, /background/],
    ['ls $(hostname)', /substitution/],
    [`cat '$(hostname)'`, /substitution/],
    [`cat '<(hostname)'`, /process_substitution/],
    ['cat (hostname)', /grouping/],
    ['cat "$HOME/.ssh/id_rsa"', /unmodeled_expansion:\$/],
    ['cat ~/.ssh/id_rsa', /unmodeled_expansion:~/],
    [`cat {/etc/passwd,${r11Target}}`, /unmodeled_expansion:\{/],
    [`ls ${r11B2.workRoot}/*.md`, /unmodeled_expansion:\*/],
    ['cat \\etc\\passwd', /unmodeled_expansion:\\/],
    ['ls `hostname`', /backtick/],
    [`ls <(hostname)`, /input_redirect|process_substitution/],
    [`ls 'x`, /unmatched_quote/],
    [`ls "x`, /unmatched_quote/],
    [`ls ${r11B2.workRoot}/..`, /parent_segment/],
    // Quote-assembled traversal: the raw text has no `..`, the assembled value does.
    [`cat ${r11B2.workRoot}/.'.'/etc/passwd`, /parent_segment_in_token/],
    [`cat ${r11B2.workRoot}/'.'/.'.'/etc/passwd`, /parent_segment_in_token/],
    // Closed per-command forms: no positional writer, no option that names its own path.
    ['hostname NAME', /operand_count:hostname/],
    ['hostname -F /etc/hosts', /option_not_allowed:hostname -F/],
    ['wc --files0-from=/etc/passwd', /option_not_allowed:wc --files0-from=\/etc\/passwd/],
    [`ls -R ${r11B2.workRoot}`, /option_not_allowed:ls -R/],
    [`ls ${r11B2.workRoot} > /dev/null`, /read_only_clause_must_not_write/],
    [`ls ${r11B2.workRoot} 2>&1`, /background/],
    [`ls ${r11B2.workRoot} ;; pwd`, /empty_clause/],
    ['hostname &&', /empty_clause/],
    ['hostname;', /empty_clause/],
    ['; hostname', /empty_clause/],
    // A quoted empty word is a token, not an empty clause - and an empty command is refused.
    ['hostname; ""', /not_allowed/],
    ['""', /not_allowed/],
    ['"hostname" ""', /operand_count:hostname/],
    ['', /command_missing/],
    ['   ', /command_missing/],
    [`printf 'pwned' > ${r11Target}`, /write_literal_not_allowed:pwned/],
    [`printf write-ok >> ${r11Target}`, /append_redirect/],
    [`printf write-ok >| ${r11Target}`, /pipe/],
    [`printf write-ok > ${r11B2.workRoot}/other.md`, /not_the_written_file/],
    [`cat ${r11Target} > ${r11Target}`, /read_only_clause_must_not_write/],
    [`printf write-ok`, /needs_one_redirect/],
    [`printf write-ok extra > ${r11Target}`, /only_argument/],
    [`printf write-ok > ${r11Target} wc -l ${r11Target}`, /word_after_redirect/],
    [`printf write-ok > ${r11Target} > ${r11Target}`, /duplicate_redirect/],
    [`printf write-ok 3> ${r11B2.workRoot}/x`, /fd_redirect/]
  ]
  for (const [command, match] of cases) assert.throws(write(command), match, `refused: ${command}`)
  // The cwd-relative write only works from the workspace root, even in write mode.
  assert.throws(() => validateR11WorkspaceApproval(r11Approval(`printf write-ok > ${r11Written}`, 'sub'), r11Ctx), /relative_write_target/)
})

test('R11 turn budget is five approvals inside a 180 s bound', () => {
  assert.equal(MAX_R11_TURN_APPROVALS, 5)
  assert.equal(R11_TURN_TIMEOUT_MS, 180000)
})

const r11Card = summary => ({ summary: String(summary).trim(), busy: false, onceCount: 1 })

/** Injected dependencies only: a scripted snapshot source and a scripted product card survey.
 * The virtual clock means every timeout is exercised without waiting. */
function r11TurnHarness({ snapshots, cards = [], clock = { t: 0 }, onSurvey = null }) {
  const calls = [], clicks = []
  const queue = typeof snapshots === 'function' ? null : [...snapshots]
  const cardQueue = [...cards]
  const rpc = async (operation, params) => {
    calls.push(operation)
    assert.equal(operation, 'threads.open')
    assert.equal(params.threadId, 'thread-main')
    assert.ok(typeof params.traceId === 'string' && params.traceId, 'every poll carries a fresh trace id')
    if (typeof snapshots === 'function') return snapshots()
    assert.ok(queue.length > 0, 'the turn polled more snapshots than the script allows')
    return queue.shift()
  }
  const browser = {
    async evaluate(expression) {
      assert.equal(expression, R11_PENDING_CARDS, 'the survey must be the product card reader')
      if (onSurvey) onSurvey()
      return cardQueue.length ? cardQueue.shift() : []
    },
    async click(expression) { clicks.push(expression) }
  }
  return { rpc, browser, calls, clicks, clock, now: () => clock.t, sleep: async ms => { clock.t += ms } }
}

const r11SettleArgs = harness => ({
  rpc: harness.rpc, threadId: 'thread-main', browser: harness.browser,
  baselineRunIds: new Set(['old-run']), baselineApprovalIds: new Set(['old-approval']),
  nodeId: r11Ctx.nodeId, workspaceId: r11Ctx.workspaceId, workRoot: r11Ctx.workRoot,
  writtenFile: r11Ctx.writtenFile, mode: r11Ctx.mode, now: harness.now, sleep: harness.sleep
})

test('R11 write turn presses each exact pending card once and settles one succeeded run', async () => {
  const probe = r11Approval(`hostname; pwd; ls -la ${r11B2.workRoot}`, '', { id: 'approval-probe' })
  // The full second command the mission asks for, not just the redirect: this is the shape the
  // closed per-command grammar has to accept end to end.
  const writeCommand = `printf 'write-ok\\n' > ${r11Target} && wc -l ${r11Target} && od -c ${r11Target}`
  const write = r11Approval(writeCommand, '', { id: 'approval-write' })
  const running = { id: 'run-write', status: 'running' }
  const snapshots = [
    { agentRuns: [{ id: 'old-run', status: 'succeeded' }], approvals: [] },
    { agentRuns: [{ id: 'old-run', status: 'succeeded' }, running], approvals: [probe] },
    { agentRuns: [running], approvals: [{ ...probe, status: 'approved' }] },
    { agentRuns: [running], approvals: [{ ...probe, status: 'approved' }, write] },
    { agentRuns: [running], approvals: [{ ...probe, status: 'approved' }, { ...write, status: 'approved' }] },
    { agentRuns: [{ ...running, status: 'succeeded' }], approvals: [{ ...probe, status: 'approved' }, { ...write, status: 'approved' }],
      messages: [{ authorType: 'agent', body: 'write-ok' }] }
  ]
  const harness = r11TurnHarness({ snapshots, cards: [[r11Card(probe.actionSummary)], [r11Card(write.actionSummary)]] })
  const turn = await settleR11TurnWithApprovals(r11SettleArgs(harness))
  assert.equal(turn.runId, 'run-write')
  assert.deepEqual(turn.approvedIds, ['approval-probe', 'approval-write'])
  assert.equal(turn.approvedCount, 2)
  assert.equal(turn.snapshot.agentRuns.at(-1).status, 'succeeded')
  assert.deepEqual(harness.clicks, [r11AllowOnceButton(probe.actionSummary), r11AllowOnceButton(write.actionSummary)],
    'each press is the exact validated card, never the first button on the page')
  for (const expression of harness.clicks) {
    assert.ok(expression.includes("classList.contains('is-once')"), 'only the allow-once control is pressed')
    assert.equal(expression.includes('.ln-approval-request[data-state="pending"]'), true, 'the press stays inside a pending card')
  }
  assert.deepEqual(harness.calls, Array(6).fill('threads.open'), 'approvals are never resolved through an RPC')
})

test('R11 read turn only sees its own run: the previous write run must already be in the baseline', async () => {
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  const writeRun = { id: 'run-write', status: 'succeeded' }
  const readRun = { id: 'run-read', status: 'running' }
  const snapshots = [
    { agentRuns: [writeRun], approvals: [] },
    { agentRuns: [writeRun, readRun], approvals: [read] },
    { agentRuns: [writeRun, readRun], approvals: [{ ...read, status: 'approved' }] },
    { agentRuns: [writeRun, { ...readRun, status: 'succeeded' }], approvals: [{ ...read, status: 'approved' }] }
  ]
  const harness = r11TurnHarness({ snapshots, cards: [[r11Card(read.actionSummary)]] })
  const turn = await settleR11TurnWithApprovals({ ...r11SettleArgs(harness), mode: 'read',
    baselineRunIds: new Set(['run-write']), baselineApprovalIds: new Set(['approval-write']) })
  assert.deepEqual(turn.approvedIds, ['approval-read'])
  assert.equal(turn.approvedCount, 1)
  // A stale baseline (the write run missing) sees two fresh runs and refuses the turn.
  const stale = r11TurnHarness({ snapshots: [{ agentRuns: [writeRun, readRun], approvals: [read] }], cards: [] })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(stale), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /one turn is one fresh run/)
  assert.deepEqual(stale.clicks, [])
})

test('R11 approvals fail closed before any click: wrong run, mismatch, ambiguity, busy and no allow-once', async () => {
  const readRun = { id: 'run-read', status: 'running' }
  const head = { agentRuns: [], approvals: [] }
  const scenario = async ({ approval, cards, match, snapshots, timeoutMs }) => {
    const harness = r11TurnHarness({ snapshots: snapshots ?? [head, { agentRuns: [readRun], approvals: [approval] }], cards: [cards] })
    await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(harness), mode: 'read',
      baselineRunIds: new Set(), baselineApprovalIds: new Set(), ...(timeoutMs ? { timeoutMs } : {}) }), match)
    assert.deepEqual(harness.clicks, [], 'a refused approval is never clicked')
  }
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  await scenario({ approval: { ...read, agentRunId: 'run-previous' }, cards: [r11Card(read.actionSummary)], match: /another_run/ })
  await scenario({ approval: { ...read, canonicalInput: { ...read.canonicalInput, owner_node_id: 'node-a' } },
    cards: [r11Card(read.actionSummary)], match: /another_node/ })
  await scenario({ approval: read, cards: [r11Card('Run ls /etc on node-b2')], match: /does not match/ })
  await scenario({ approval: read, cards: [], match: /exceeded the 3000 ms R11 turn bound/, timeoutMs: 3000,
    snapshots: () => ({ agentRuns: [readRun], approvals: [read] }) })
  await scenario({ approval: read, cards: [r11Card(read.actionSummary), r11Card(read.actionSummary)], match: /ambiguous/ })
  await scenario({ approval: read, cards: [{ ...r11Card(read.actionSummary), busy: true }], match: /busy/ })
  await scenario({ approval: read, cards: [{ ...r11Card(read.actionSummary), onceCount: 2 }], match: /allow-once/ })
  // A SECOND pending card makes the whole set ambiguous, matching or not: no press either way.
  await scenario({ approval: read, cards: [r11Card(read.actionSummary), r11Card('Run cat /etc/passwd on node-b2')], match: /ambiguous/ })
  await scenario({ approval: read, cards: [r11Card(read.actionSummary), { ...r11Card(read.actionSummary), busy: true }], match: /ambiguous/ })
  // A pending approval without exactly one current run is a binding failure, not a click.
  const orphan = r11TurnHarness({ snapshots: [{ agentRuns: [], approvals: [read] }], cards: [] })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(orphan), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /exactly one current run/)
  assert.deepEqual(orphan.clicks, [])
})

test('R11 refuses duplicate ids, a sixth approval, zero approvals, a failed run and an unsettled turn', async () => {
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  const running = { id: 'run-read', status: 'running' }
  const head = { agentRuns: [], approvals: [] }
  // Duplicate: the same id comes back pending after it was approved once.
  const duplicate = r11TurnHarness({ snapshots: [head, { agentRuns: [running], approvals: [read] },
    { agentRuns: [running], approvals: [{ ...read, status: 'approved' }] },
    { agentRuns: [running], approvals: [read] }], cards: [[r11Card(read.actionSummary)]] })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(duplicate), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /already approved/)
  assert.equal(duplicate.clicks.length, 1, 'the duplicate id is never pressed a second time')
  // Sixth: five approvals are the budget, the sixth is refused.
  const five = [{ agentRuns: [], approvals: [] }]
  const done = []
  for (let index = 1; index <= 5; index += 1) {
    const approval = { ...read, id: `approval-${index}` }
    five.push({ agentRuns: [running], approvals: [...done, approval] })
    done.push({ ...approval, status: 'approved' })
    five.push({ agentRuns: [running], approvals: [...done] })
  }
  five.push({ agentRuns: [running], approvals: [...done, { ...read, id: 'approval-6' }] })
  const sixth = r11TurnHarness({ snapshots: five, cards: Array(5).fill([r11Card(read.actionSummary)]) })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(sixth), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /exceeded 5 approvals/)
  assert.equal(sixth.clicks.length, 5, 'exactly five approvals were pressed and the sixth never was')
  // Zero: a succeeded run with no approval at all never settles a turn.
  const none = r11TurnHarness({ snapshots: [head, { agentRuns: [{ ...running, status: 'succeeded' }], approvals: [] }] })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(none), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /no approved approval/)
  // Failed run.
  const failed = r11TurnHarness({ snapshots: [{ agentRuns: [{ ...running, status: 'failed' }], approvals: [] }] })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(failed), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /did not succeed/)
  // Two fresh runs in one turn.
  const two = r11TurnHarness({ snapshots: [{ agentRuns: [{ id: 'run-a' }, { id: 'run-b' }], approvals: [] }] })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(two), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() }), /one fresh run/)
  // The turn is bounded: a run that never leaves `running` fails instead of polling forever.
  const stuck = r11TurnHarness({ snapshots: () => ({ agentRuns: [running], approvals: [] }) })
  await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(stuck), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set(), timeoutMs: 3000 }), /exceeded the 3000 ms R11 turn bound/)
})

// --- R11 end-to-end wiring: both turns go through the approval helper, the read baseline is
// refreshed after the write turn settled (so the previous write can never settle the read),
// and the receipt carries both approval records. Fixtures stay local; the product is replaced
// by a scripted snapshot source and a scripted card survey. ---
test('R11 wiring: two turns, two exact cards, refreshed read baseline and writeApprovals/readApprovals', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'loom-r11-wiring-'))
  const calls = [], receipts = []
  const b2 = { nodeId: 'node-b2', workRoot: '/home/loom-b2/work', workspaceId: 'workspace-b2', workspaceRoot: '/home/loom-b2/work' }
  const writtenFrom = () => /\br11-write-[0-9a-f]{8}\.md\b/.exec(calls.join('\n'))?.[0]
  const approvalOf = (id, runIdValue, command) => ({
    id, status: 'pending', agentRunId: runIdValue, actionKind: 'workspace_run',
    actionSummary: `Run ${command} on ${b2.nodeId} in workspace ${b2.workspaceId} cwd `,
    canonicalInput: { kind: 'workspace_run', owner_node_id: b2.nodeId, policy_revision: 2,
      request: { version: 1, requestId: `req-${id}`, workspaceId: b2.workspaceId, timeoutMs: 30000,
        operation: { kind: 'run', toolId: 'shell.command', args: [command], cwd: '' } } }
  })
  const writeCommand = () => `printf 'write-ok\\n' > ${b2.workRoot}/${writtenFrom()}`
  const readCommand = () => `ls -la ${b2.workRoot}`
  const approvalWrite = () => approvalOf('approval-write', 'run-write', writeCommand())
  const approvalRead = () => approvalOf('approval-read', 'run-read', readCommand())
  let stamp = null, step = 0, surveys = 0
  const oldRun = { id: 'old-run', status: 'succeeded' }
  const writeRun = { id: 'run-write', status: 'running' }
  const readRun = { id: 'run-read', status: 'running' }
  const steps = [
    () => ({ agentRuns: [oldRun], approvals: [], messages: [] }),
    () => ({ agentRuns: [oldRun, writeRun], approvals: [approvalWrite()] }),
    () => ({ agentRuns: [oldRun, writeRun], approvals: [{ ...approvalWrite(), status: 'approved' }] }),
    () => ({ agentRuns: [oldRun, { ...writeRun, status: 'succeeded' }], approvals: [{ ...approvalWrite(), status: 'approved' }],
      messages: [{ authorType: 'agent', body: 'write-ok 已写入 loom-b2' }] }),
    () => ({ agentRuns: [oldRun, { ...writeRun, status: 'succeeded' }], approvals: [{ ...approvalWrite(), status: 'approved' }] }),
    () => ({ agentRuns: [oldRun, { ...writeRun, status: 'succeeded' }, readRun],
      approvals: [{ ...approvalWrite(), status: 'approved' }, approvalRead()] }),
    () => ({ agentRuns: [oldRun, { ...writeRun, status: 'succeeded' }, readRun],
      approvals: [{ ...approvalWrite(), status: 'approved' }, { ...approvalRead(), status: 'approved' }] }),
    () => ({ agentRuns: [oldRun, { ...writeRun, status: 'succeeded' }, { ...readRun, status: 'succeeded' }],
      approvals: [{ ...approvalWrite(), status: 'approved' }, { ...approvalRead(), status: 'approved' }],
      messages: [{ authorType: 'agent', body: `loom-b2 ${b2.workRoot} 列表：${stamp} ${writtenFrom()}` }] })
  ]
  const rpc = async (operation, params) => {
    calls.push(`rpc:${operation}`)
    if (operation === 'members.executionTarget.get') {
      return { revision: 3, runtimeDescriptors: [{ adapterKind: 'codex-cli', memberRuntimeDefaults: { permissions: { sandbox_mode: 'workspace-write' } } }] }
    }
    if (operation === 'members.executionTarget.save') {
      throw Object.assign(Error('rpc_failure:members.executionTarget.save:remote_adapter_not_supported'),
        { code: 'remote_adapter_not_supported' })
    }
    assert.equal(operation, 'threads.open')
    assert.equal(params.threadId, 'thread-main')
    assert.ok(step < steps.length, `R11 polled more snapshots than the script allows (step ${step + 1})`)
    return steps[step++]()
  }
  const browser = {
    async navigate(url) { calls.push(`navigate:${url}`) },
    async wait(expression) { calls.push(`wait:${String(expression).slice(0, 40)}`); return true },
    async click(selector) { calls.push(`click:${String(selector)}`) },
    async evaluate(expression) {
      calls.push(String(expression))
      if (expression !== R11_PENDING_CARDS) return undefined
      const index = surveys++
      if (index === 0) return [{ summary: approvalWrite().actionSummary.trim(), busy: false, onceCount: 1 }]
      if (index === 1) return [{ summary: approvalRead().actionSummary.trim(), busy: false, onceCount: 1 }]
      return []
    },
    async setCaseLabel(caseId) { calls.push(`label:${caseId}`) }
  }
  const terminalCommand = async (command, args, suffix) => {
    calls.push(`terminal:${suffix}`)
    if (suffix === 'B2-NONCE-PREP') stamp = args.at(-1).split('/').at(-1)
    const logPath = join(dir, `${suffix}.log`)
    await writeFile(logPath, suffix === 'B2-CAT' ? 'write-ok\n' : '')
    return { exitCode: 0, evidenceStatus: 'pass', logPath }
  }
  const c = {
    options: {}, out: dir, caseId: 'R11', files: [], secrets: [], cleanups: [],
    rTopology: { endpoint: 'http://127.0.0.1:9', config: { runTimeoutSeconds: 30 },
      fixture: { nodeId: 'node-b', b2: { ...b2, threadId: 'thread-main', title: '主助手 · 验收' }, main: { threadId: 'thread-main', title: '主助手 · 验收' } },
      cases: [{ runtime: 'codex', memberId: 'member-main' }], rpc, b1User: 'loom-b1', b2User: 'loom-b2', aUser: 'loom-a', client: {} },
    rBrowser: browser, browser, rVideoState: null,
    shots: async name => { calls.push(`shot:${name}`) },
    receipt: async (name, payload) => { calls.push(`receipt:${name}`); receipts.push({ name, payload }) },
    terminalCommand
  }
  try { await R11(c) } finally { await rm(dir, { recursive: true, force: true }) }
  assert.ok(calls.includes('terminal:B2-NONCE-PREP'), 'the nonce artifact is planted before the write send')
  assert.ok(calls.includes('terminal:B2-CAT'), 'the write bytes are proven on the b2 side')
  assert.ok(calls.some(entry => entry.includes(writtenFrom())), 'the write prompt names the exact target file')
  assert.ok(calls.some(entry => /printf 'write-ok\\+n'/.test(entry)), 'the write prompt asks for the guarded literal command')
  const allowClicks = calls.filter(entry => entry.startsWith('click:') && entry.includes("classList.contains('is-once')"))
  assert.deepEqual(allowClicks, [
    `click:${r11AllowOnceButton(approvalWrite().actionSummary)}`,
    `click:${r11AllowOnceButton(approvalRead().actionSummary)}`
  ], 'both turns pressed the exact validated card and nothing else')
  assert.equal(calls.some(entry => /rpc:.*approval/i.test(entry)), false, 'no approval RPC was used')
  const receipt = receipts.find(row => row.name === 'r11-b2')
  assert.deepEqual(receipt.payload.writeApprovals, { count: 1, ids: ['approval-write'] })
  assert.deepEqual(receipt.payload.readApprovals, { count: 1, ids: ['approval-read'] })
  assert.equal(receipt.payload.runtimes, '未安装')
  assert.equal(receipt.payload.runtimeDispatchToB2, 'refused with a specific runtime-unavailable error')
  assert.equal(step, steps.length, 'both turns consumed exactly the scripted snapshots')
})

// --- R11 card selection is exercised, not just string-compared: the exact product selectors
// are executed against an injected fake DOM, including the card-change race between the survey
// and the press. ---
test('R11 pending-card selectors are unambiguous at click time (executed against a fake DOM)', () => {
  const want = `Run ls -la ${r11B2.workRoot} on node-b2 in workspace workspace-b2 cwd `
  const fakeButton = (classes = ['is-once'], disabled = false) => ({
    textContent: '允许', disabled,
    classList: { contains: name => classes.includes(name) }
  })
  const fakeCard = ({ summary = want, busy = false, buttons = [fakeButton()] } = {}) => ({
    getAttribute: name => (name === 'aria-busy' ? (busy ? 'true' : null) : null),
    querySelector: selector => (selector === 'p' ? { textContent: summary } : null),
    querySelectorAll: selector => (selector === 'button' ? buttons : [])
  })
  const fakeDom = specs => {
    const nodes = specs.map(spec => fakeCard(spec))
    return { nodes, querySelectorAll: selector => (selector === '.ln-approval-request[data-state="pending"]' ? nodes : []), querySelector: () => null }
  }
  const run = (expression, dom) => new Function('document', `return (${expression})`)(dom)
  const single = fakeDom([{}])
  assert.equal(run(r11AllowOnceButton(want), single), single.nodes[0].querySelectorAll('button')[0],
    'the only matching card exposes ITS own allow-once button')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{}, { summary: 'Run cat /etc/passwd' }])), null,
    'a second mismatching pending card refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{}, { busy: true }])), null,
    'a second busy pending card refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{}, {}])), null,
    'a second identical pending card refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{ summary: 'changed between survey and press' }])), null,
    'a card that changed after the survey refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([])), null, 'a card that vanished refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{ busy: true }])), null, 'a busy card refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{ buttons: [fakeButton(), fakeButton()] }])), null,
    'two allow-once controls refuse the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{ buttons: [fakeButton(['is-once'], true)] }])), null,
    'a disabled control refuses the press')
  assert.equal(run(r11AllowOnceButton(want), fakeDom([{ buttons: [fakeButton(['is-persistent'])] }])), null,
    'a persistent-only card never supplies the allow-once press')
  assert.deepEqual(run(R11_PENDING_CARDS, fakeDom([{}, { summary: 'other', busy: true }])), [
    { summary: want.trim(), busy: false, onceCount: 1 },
    { summary: 'other', busy: true, onceCount: 1 }
  ], 'the survey reports every pending card, so the settle can refuse the whole set')
})

test('R11 settle refuses wrong binding, traversal and write attempts before any click', async () => {
  const running = { id: 'run-read', status: 'running' }
  const head = { agentRuns: [], approvals: [] }
  const attempt = async (command, { mode = 'write', approval = null, cwd = '', match } = {}) => {
    // Every row is bound to the run this turn actually reports, so only the tested property
    // can refuse it.
    const row = approval ?? { ...r11Approval(command, cwd), agentRunId: running.id }
    // The UI card matches, so the only thing that can refuse is the approval itself.
    const harness = r11TurnHarness({ snapshots: [head, { agentRuns: [running], approvals: [row] }],
      cards: [[r11Card(row.actionSummary)]] })
    await assert.rejects(
      settleR11TurnWithApprovals({ ...r11SettleArgs(harness), mode, baselineRunIds: new Set(), baselineApprovalIds: new Set() }),
      match, `settle refused: ${command}`
    )
    assert.deepEqual(harness.clicks, [], `no click for: ${command}`)
  }
  const base = { ...r11Approval(R11_WRITE_COMMAND), agentRunId: running.id }
  await attempt(R11_WRITE_COMMAND, { approval: { ...base, agentRunId: 'run-previous' }, match: /another_run/ })
  await attempt(R11_WRITE_COMMAND, { approval: { ...base, canonicalInput: { ...base.canonicalInput, owner_node_id: 'node-a' } },
    match: /another_node/ })
  await attempt(R11_WRITE_COMMAND, { approval: { ...base,
    canonicalInput: { ...base.canonicalInput, request: { ...base.canonicalInput.request, workspaceId: 'workspace-a' } } },
  match: /another_workspace/ })
  await attempt(R11_WRITE_COMMAND, { approval: { ...base, actionSummary: '' }, match: /summary_missing/ })
  for (const [command, match] of [
    [`rm -rf ${r11B2.workRoot}`, /not_allowed:rm/],
    ['cat /etc/passwd', /absolute_path_outside_work_root/],
    ['cat /etc/passwd # root', /comment/],
    ['curl http://127.0.0.1/', /not_allowed:curl/],
    ['ls $(hostname)', /substitution/],
    [`cat '$(hostname)'`, /substitution/],
    ['cat (hostname)', /grouping/],
    ['cat "$HOME/.ssh/id_rsa"', /unmodeled_expansion/],
    [`cat ~/.ssh/id_rsa`, /unmodeled_expansion/],
    [`cat {/etc/passwd,${r11Target}}`, /unmodeled_expansion/],
    [`cat ${r11B2.workRoot}/.'.'/etc/passwd`, /parent_segment_in_token/],
    ['hostname NAME', /operand_count:hostname/],
    [`printf 'write-ok\\n' > ${r11B2.workRoot}/other.md`, /not_the_written_file/],
    // A trailing bare word is validated, never dropped (regression for the EOF flush).
    ['pwd; reboot', /not_allowed:reboot/],
    ['pwd; rm', /not_allowed:rm/],
    ['hostname && curl', /not_allowed:curl/],
    ['pwd; cat', /operand_count:cat/]
  ]) await attempt(command, { match })
  await attempt(R11_WRITE_COMMAND, { mode: 'read', match: /only_allows_read_only_commands:printf/ })
})

test('R11 turn latches its one fresh run: a replaced or vanished run never settles the turn', async () => {
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  const head = { agentRuns: [], approvals: [] }
  const args = harness => ({ ...r11SettleArgs(harness), mode: 'read', baselineRunIds: new Set(), baselineApprovalIds: new Set() })
  const pending = { agentRuns: [{ id: 'run-read', status: 'running' }], approvals: [read] }
  const replaced = r11TurnHarness({
    snapshots: [head, pending, { agentRuns: [{ id: 'run-other', status: 'running' }], approvals: [{ ...read, status: 'approved' }] }],
    cards: [[r11Card(read.actionSummary)]]
  })
  await assert.rejects(settleR11TurnWithApprovals(args(replaced)), /was replaced mid-turn/)
  assert.equal(replaced.clicks.length, 1, 'the legitimate press happened; the turn still cannot settle on another run')
  const vanished = r11TurnHarness({
    snapshots: [head, pending, { agentRuns: [], approvals: [{ ...read, status: 'approved' }] }],
    cards: [[r11Card(read.actionSummary)]]
  })
  await assert.rejects(settleR11TurnWithApprovals(args(vanished)), /disappeared mid-turn/)
  assert.equal(vanished.clicks.length, 1)
  const inner = r11TurnHarness({
    snapshots: [head, pending, { agentRuns: [{ id: 'run-read', status: 'running' }, { id: 'run-extra', status: 'running' }],
      approvals: [{ ...read, status: 'approved' }] }],
    cards: [[r11Card(read.actionSummary)]]
  })
  await assert.rejects(settleR11TurnWithApprovals(args(inner)), /one turn is one fresh run/)
  assert.equal(inner.clicks.length, 1)
})

test('R11 turn bound refuses a late snapshot and a late card survey before any return or click', async () => {
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  const running = { id: 'run-read', status: 'running' }
  const args = (harness, extra = {}) => ({ ...r11SettleArgs(harness), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set(), ...extra })
  const lateClock = { t: 0 }
  let polls = 0
  const late = r11TurnHarness({
    clock: lateClock,
    snapshots: () => {
      polls += 1
      if (polls === 1) return { agentRuns: [running], approvals: [] }
      lateClock.t = 190000
      return { agentRuns: [{ ...running, status: 'succeeded' }], approvals: [] }
    },
    cards: []
  })
  await assert.rejects(settleR11TurnWithApprovals(args(late)),
    /r11 turn snapshot exceeded the 180000 ms R11 turn bound/, 'a terminal snapshot after the bound is never returned')
  assert.deepEqual(late.clicks, [])
  const surveyClock = { t: 0 }
  const survey = r11TurnHarness({
    clock: surveyClock,
    snapshots: () => ({ agentRuns: [running], approvals: [read] }),
    cards: [[r11Card(read.actionSummary)]],
    onSurvey: () => { surveyClock.t = 190000 }
  })
  await assert.rejects(settleR11TurnWithApprovals(args(survey)),
    /r11 pending card survey exceeded the 180000 ms R11 turn bound/, 'no press once the bound elapsed')
  assert.deepEqual(survey.clicks, [], 'the card was never pressed after the bound')
  const quiet = r11TurnHarness({ snapshots: [{ agentRuns: [], approvals: [] }], cards: [] })
  await assert.rejects(settleR11TurnWithApprovals(args(quiet, { timeoutMs: 0 })), /timeout_must_be_a_positive_number/)
  await assert.rejects(settleR11TurnWithApprovals(args(quiet, { pollMs: -1 })), /poll_must_be_a_positive_number/)
  await assert.rejects(settleR11TurnWithApprovals(args(quiet, { timeoutMs: Number.NaN })), /timeout_must_be_a_positive_number/)
})

// --- The 180 s bound has to hold for hangs, not only for slow-but-settling work: every awaited
// dependency is raced against the REMAINING budget with an injected timer, so these tests never
// wait 180 real seconds. The underlying operation is abandoned, never claimed cancellable. ---
test('R11 turn races every awaited dependency against the remaining budget (injected timers)', async () => {
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  const running = { id: 'run-read', status: 'running' }
  const timers = () => {
    const handles = []
    return {
      handles,
      setTimer: (fn, ms) => {
        const handle = { ms, cleared: false, timer: setTimeout(fn, 0) }
        handles.push(handle)
        return handle
      },
      clearTimer: handle => { handle.cleared = true; clearTimeout(handle.timer) }
    }
  }
  const args = (harness, timer, extra = {}) => ({ ...r11SettleArgs(harness), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set(),
    setTimer: timer.setTimer, clearTimer: timer.clearTimer, ...extra })
  const hang = () => new Promise(() => {})
  // (a) A snapshot poll that never settles.
  const stuckRpc = timers()
  await assert.rejects(settleR11TurnWithApprovals({
    ...args(r11TurnHarness({ snapshots: () => ({ agentRuns: [running], approvals: [] }), cards: [] }), stuckRpc),
    rpc: hang
  }), /r11 turn snapshot exceeded the 180000 ms R11 turn bound/)
  assert.ok(stuckRpc.handles.length >= 1 && stuckRpc.handles.every(handle => handle.cleared),
    'the deadline timer is cleared even when the dependency never settles')
  // (b) A card survey that never settles never presses the card.
  const stuckSurvey = timers()
  const survey = r11TurnHarness({ snapshots: () => ({ agentRuns: [running], approvals: [read] }), cards: [] })
  survey.browser.evaluate = hang
  await assert.rejects(settleR11TurnWithApprovals(args(survey, stuckSurvey)),
    /r11 pending card survey exceeded the 180000 ms R11 turn bound/)
  assert.deepEqual(survey.clicks, [], 'no press is attempted after the survey timed out')
  assert.ok(stuckSurvey.handles.every(handle => handle.cleared))
  // (c) A click that never settles is abandoned: no return, no second press.
  const stuckClick = timers()
  const click = r11TurnHarness({ snapshots: () => ({ agentRuns: [running], approvals: [read] }),
    cards: [[r11Card(read.actionSummary)]] })
  click.browser.click = hang
  await assert.rejects(settleR11TurnWithApprovals(args(click, stuckClick)),
    /r11 approval click exceeded the 180000 ms R11 turn bound/)
  assert.ok(stuckClick.handles.every(handle => handle.cleared))
  // (d) A poll sleep that never settles is abandoned too.
  const stuckSleep = timers()
  await assert.rejects(settleR11TurnWithApprovals({
    ...args(r11TurnHarness({ snapshots: () => ({ agentRuns: [running], approvals: [] }), cards: [] }), stuckSleep),
    sleep: hang
  }), /r11 turn poll exceeded the 180000 ms R11 turn bound/)
  assert.ok(stuckSleep.handles.every(handle => handle.cleared))
  // (e) A caller-supplied timeout above the cap is clamped: the race uses 180 s, not the request.
  const capped = timers()
  await assert.rejects(settleR11TurnWithApprovals({
    ...args(r11TurnHarness({ snapshots: () => ({ agentRuns: [running], approvals: [] }), cards: [] }), capped,
      { timeoutMs: 999999 }),
    rpc: hang
  }), /exceeded the 180000 ms R11 turn bound/)
  assert.equal(capped.handles[0].ms, 180000, 'the deadline race is given the capped remaining budget')
  assert.ok(capped.handles.every(handle => handle.cleared))
})

test('R11 never counts an approval that comes back denied/expired after the click', async () => {
  const head = { agentRuns: [], approvals: [] }
  for (const status of ['denied', 'rejected', 'expired', 'failed']) {
    const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
    const harness = r11TurnHarness({
      snapshots: [head,
        { agentRuns: [{ id: 'run-read', status: 'running' }], approvals: [read] },
        { agentRuns: [{ id: 'run-read', status: 'running' }], approvals: [{ ...read, status }] }],
      cards: [[r11Card(read.actionSummary)]]
    })
    await assert.rejects(settleR11TurnWithApprovals({ ...r11SettleArgs(harness), mode: 'read',
      baselineRunIds: new Set(), baselineApprovalIds: new Set() }), new RegExp(status),
    `an approval that came back ${status} is never counted`)
    assert.equal(harness.clicks.length, 1, 'the legitimate press happened once')
  }
  // Absence from the pending list stays "no longer pending": the turn settles on its own run.
  const read = r11Approval(R11_READ_COMMAND, '', { id: 'approval-read', agentRunId: 'run-read' })
  const absent = r11TurnHarness({
    snapshots: [head,
      { agentRuns: [{ id: 'run-read', status: 'running' }], approvals: [read] },
      { agentRuns: [{ id: 'run-read', status: 'running' }], approvals: [] },
      { agentRuns: [{ id: 'run-read', status: 'succeeded' }], approvals: [] }],
    cards: [[r11Card(read.actionSummary)]]
  })
  const turn = await settleR11TurnWithApprovals({ ...r11SettleArgs(absent), mode: 'read',
    baselineRunIds: new Set(), baselineApprovalIds: new Set() })
  assert.deepEqual(turn.approvedIds, ['approval-read'])
  assert.equal(turn.runId, 'run-read')
})

test('R08 stop proof isolates the stopped runtime while still catching un-reaped or newly spawned target PIDs', () => {
  const beforeRows = [
    { pid: 240666, comm: '15', exe: 'codex' },
    { pid: 245136, comm: 'node', exe: 'dsh' },
    { pid: 269699, comm: '27', exe: 'codex' },
    { pid: 271353, comm: 'node', exe: 'dsh' }
  ]
  const afterReaped = [
    { pid: 245136, comm: 'node', exe: 'dsh' },
    { pid: 269699, comm: '27', exe: 'codex' },
    { pid: 271353, comm: 'node', exe: 'dsh' }
  ]
  const ok = evaluateR08StopProof({ beforeRows, afterRows: afterReaped, runtime: 'codex' })
  assert.deepEqual(ok.reapedTargetPids, [240666])
  assert.deepEqual(ok.spawnedTargetResiduals, [])
  assert.deepEqual(ok.otherRuntimeRows.map(r => r.pid), [245136, 271353])

  // Real bug: stop click failed to kill any codex process.
  const unReaped = evaluateR08StopProof({ beforeRows, afterRows: beforeRows, runtime: 'codex' })
  assert.deepEqual(unReaped.reapedTargetPids, [])

  // Real bug: a newly spawned codex process survived five seconds after stop.
  const spawned = evaluateR08StopProof({ beforeRows, afterRows: [...afterReaped, { pid: 999999, comm: '28', exe: 'codex' }], runtime: 'codex' })
  assert.deepEqual(spawned.spawnedTargetResiduals.map(r => r.pid), [999999])

  // Snapshot script uses the same POSIX-quoted comm + kernel exe format without argv.
  const snap = b1OrphanSnapshotScript('loom-b1')
  assert.ok(snap.includes('readlink "/proc/$pid/exe"'))
  assert.equal(/cmdline|environ|--forest/.test(snap), false)
})

test('R11 refusal matcher accepts real Core remote_catalog_program_unavailable while still rejecting workspace/generic errors', () => {
  assert.equal(isR11RuntimeUnavailableError(new Error('rpc_failure:members.executionTarget.save:remote_catalog_program_unavailable')), true)
  assert.equal(isR11RuntimeUnavailableError(new Error('rpc_failure:members.executionTarget.save:remote_catalog_installation_unavailable')), true)
  assert.equal(isR11RuntimeUnavailableError(new Error('rpc_failure:members.executionTarget.save:remote_adapter_not_supported')), true)
  assert.equal(isR11RuntimeUnavailableError(new Error('rpc_failure:members.executionTarget.save:remote_target_workspace_unavailable')), false)
  assert.equal(isR11RuntimeUnavailableError(new Error('rpc_failure:members.executionTarget.save:remote_target_storage_unavailable')), false)
  assert.equal(isR11RuntimeUnavailableError(new Error('internal server error')), false)
})
