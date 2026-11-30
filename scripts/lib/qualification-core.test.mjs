import assert from 'node:assert/strict'
import test from 'node:test'
import { frozenMemberRuntimeDifferences, isCompetingRovaiProcess, qualificationRuntimePrivateDiagnostic, sameProcessIdentity } from './qualification-core.mjs'

test('frozen Runtime configuration is exact while static readiness does not reject a verified installation', () => {
  const member = { adapterKind: 'codex-cli', model: { mode: 'explicit', modelId: 'model', options: { reasoning_effort: 'medium' } },
    permissions: { adapterKind: 'codex-cli', schemaVersion: 1, values: { approval_policy: 'never' } } }
  const profile = { runtimeReadiness: { status: 'ready', blockers: [] }, runtimeConfiguration: structuredClone(member), auth: 'private-auth' }
  assert.deepEqual(frozenMemberRuntimeDifferences(member, profile), [])
  profile.runtimeReadiness.status = 'installed_unverified'
  assert.deepEqual(frozenMemberRuntimeDifferences(member, profile), [])
  profile.runtimeReadiness.blockers = [{ code: 'runtime_missing' }]
  assert.deepEqual(frozenMemberRuntimeDifferences(member, profile), [
    { field: 'runtimeReadiness.blockers', expected: [], actual: [{ code: 'runtime_missing' }] }
  ])
  profile.runtimeReadiness.blockers = []
  profile.runtimeReadiness.status = 'configuration_required'
  profile.runtimeConfiguration.model.options.reasoning_effort = 'high'
  profile.runtimeConfiguration.model.providerId = null
  profile.runtimeConfiguration.permissions.values.approval_policy = 'on-request'
  assert.deepEqual(frozenMemberRuntimeDifferences(member, profile), [
    { field: 'runtimeReadiness.status', expected: 'ready', actual: 'configuration_required' },
    { field: 'runtimeConfiguration.model.options.reasoning_effort', expected: 'medium', actual: 'high' },
    { field: 'runtimeConfiguration.model.providerId', expected: '<missing>', actual: null },
    { field: 'runtimeConfiguration.permissions.values.approval_policy', expected: 'never', actual: 'on-request' }
  ])
  assert.ok(frozenMemberRuntimeDifferences(member, null).some(diff => diff.actual === '<missing>'))
  assert.ok(!JSON.stringify(frozenMemberRuntimeDifferences(member, profile)).includes('private-auth'))
})

// A competing instance must be recognised in both the current LOOM and the
// pre-rename Rovai generation, and *only* those. The rows below are shaped
// exactly like the two process-table sources the matcher reads (ps commands on
// POSIX, dashed executable paths on Windows), so this asserts the real boundary
// without starting a Core or depending on the host's own process list.
test('competing App/Core detection matches both program generations and nothing wider', () => {
  const matching = [
    // POSIX command line, current LOOM generation. A Core under `target/debug`
    // is the same program as an installed one, so the path prefix is free.
    { command: '/Users/x/repo/target/debug/loom-core --data-dir /tmp/a' },
    { command: 'loom-core' },
    // The macOS App bundle and the binary it runs.
    { command: '/Applications/LOOM.app/Contents/MacOS/LOOM' },
    { command: '/Applications/LOOM.app/Contents/MacOS/LOOM --user-data-dir=/tmp/a' },
    // A managed copy inside a leading `.app` is still the App.
    { command: '/System/Volumes/Data/LOOM.app/Applications/LOOM.app/Contents/MacOS/LOOM' },
    // The packaged Core of that same bundle, which has no Contents/MacOS binary
    // and is what the packaged App launches.
    { command: '/Applications/LOOM.app/Contents/Resources/bin/loom-core --data-dir /tmp/a' },
    // POSIX command line, pre-rename Rovai generation (must stay compatible).
    { command: '/Users/x/repo/target/debug/rovai-core --data-dir /tmp/a' },
    { command: 'rovai-core' },
    { command: '/Applications/Rovai AI.app/Contents/MacOS/Rovai AI --flag' },
    { command: '/Applications/Rovai-ai.app/Contents/MacOS/Rovai-ai' },
    { command: '/Applications/Rovai AI.app/Contents/Resources/bin/rovai-core' },
    { command: '/Applications/Rovai-ai.app/Contents/Resources/bin/rovai-core' },
    // A Core basename is the Core itself, so a packaged copy is reported even when
    // the bundle around it happens not to match its generation.
    { command: '/Applications/LOOM.app/Contents/Resources/bin/rovai-core --data-dir /tmp/a' },
    // A copy of a Core that an unrelated App bundles is still that Core.
    { command: '/Applications/NotLOOM.app/Contents/Resources/bin/loom-core' },
    // A Windows Core is reported from its quoted or space-containing command even
    // when the row carries no `executable` of its own.
    { command: '"C:\\Program Files\\LOOM\\resources\\bin\\loom-core.exe" --data-dir C:\\a' },
    { command: '"C:\\repo\\target\\debug\\rovai-core.exe" --x' },
    { command: 'C:\\Program Files\\LOOM\\loom-core.exe --x' },
    // Windows table rows (dashed executable paths, current and legacy).
    { command: 'C:\\repo\\target\\debug\\loom-core.exe --data-dir C:\\a', executable: 'C:\\repo\\target\\debug\\loom-core.exe' },
    { command: 'C:\\repo\\target\\debug\\rovai-core.exe --data-dir C:\\a', executable: 'C:\\repo\\target\\debug\\rovai-core.exe' },
    // Windows App images: the current build, the pre-rename installer name, and
    // the historical dashed name older builds and the shutdown coordinator use.
    { command: '"C:\\Users\\x\\AppData\\Local\\Programs\\loom\\Loom.exe" --user-data-dir C:\\a', executable: 'C:\\Users\\x\\AppData\\Local\\Programs\\loom\\Loom.exe' },
    { command: '"C:\\Users\\x\\AppData\\Local\\Programs\\rova\\Rovai AI.exe"', executable: 'C:\\Users\\x\\AppData\\Local\\Programs\\rova\\Rovai AI.exe' },
    { command: '"C:\\Users\\x\\AppData\\Local\\Programs\\rova\\Rovai-ai.exe"', executable: 'C:\\Users\\x\\AppData\\Local\\Programs\\rova\\Rovai-ai.exe' },
    // An image path alone is enough to identify the program, even when the
    // table row carries no command line at all.
    { command: '', executable: 'C:\\repo\\dist\\win-unpacked\\Loom.exe' },
    { command: '', executable: 'C:\\repo\\dist\\win-unpacked\\Rovai AI.exe' },
    { command: '', executable: 'C:\\repo\\dist\\win-unpacked\\Rovai-ai.exe' }
  ]
  for (const entry of matching) {
    assert.equal(isCompetingRovaiProcess(entry), true, JSON.stringify(entry))
  }

  const unrelated = [
    // A different Core-like program is not an App/Core the owner must stop.
    { command: '/opt/acme/my-core --serve' },
    { command: '/opt/acme/loom-core-helper --serve' },
    { command: '/opt/acme/loom-core-helper.exe' },
    { command: '/opt/acme/core' },
    { command: '/opt/acme/lightroom' },
    // The old pattern also accepted a bare `rovai-core` prefix at the beginning
    // of any command; an argument that merely names the program must not count.
    { command: '/usr/bin/tail -f /tmp/rovai-core.log' },
    { command: 'grep rovai-core /tmp/ps.txt' },
    { command: '/Applications/Loom.app/Contents/MacOS/Loom' },
    { command: '/Applications/Rovai.app/Contents/MacOS/Rovai' },
    // A command line that merely names a bundle path is not a running App.
    { command: '/usr/bin/tail -f /Applications/LOOM.app/Contents/MacOS/LOOM' },
    { command: 'cat /Applications/LOOM.app/Contents/Resources/bin/loom-core' },
    // Windows paths that only look similar.
    { command: 'C:\\repo\\target\\debug\\loom-core-helper.exe', executable: 'C:\\repo\\target\\debug\\loom-core-helper.exe' },
    { command: 'C:\\repo\\target\\debug\\acme-core.exe', executable: 'C:\\repo\\target\\debug\\acme-core.exe' },
    // The Windows App match is an exact image name too: a bare `rovai`/`loom`
    // image, a helper that embeds the App name, and a suffix/prefix variant are
    // not the Windows App.
    { command: 'C:\\tools\\rovai.exe', executable: 'C:\\tools\\rovai.exe' },
    { command: 'C:\\tools\\Loom-helper.exe', executable: 'C:\\tools\\Loom-helper.exe' },
    { command: 'C:\\tools\\Loom-ai.exe', executable: 'C:\\tools\\Loom-ai.exe' },
    { command: 'C:\\tools\\Rovai AI helper.exe', executable: 'C:\\tools\\Rovai AI helper.exe' },
    { command: 'C:\\tools\\Loom.exe.bak', executable: 'C:\\tools\\Loom.exe.bak' },
    // A command line that merely names the image is not a running App.
    { command: 'C:\\Windows\\System32\\findstr.exe Loom.exe C:\\list.txt' },
    // A Windows Core name behind a drive path is only the Core when it is the
    // program of the row, not an argument that another program was given.
    { command: 'C:\\Windows\\System32\\findstr.exe loom-core.exe C:\\list.txt' },
    // A lookalike bundle directory never admits the Core-named argument: only a
    // real `.app` boundary plus matching generation admits an App binary.
    { command: '/Applications/NotRovai AI.app/Contents/MacOS/Rovai AI' },
    // An empty row is never a competing instance.
    { command: '' }
  ]
  for (const entry of unrelated) {
    assert.equal(isCompetingRovaiProcess(entry), false, JSON.stringify(entry))
  }
})

// Astra's three admission cases, asserted on their own so a future widening of
// the matcher fails on the exact boundary that was called out.
test('the App/Core admission boundary holds for the named astra cases', () => {
  // 1. A CLI helper is not a competing App/Core. `loom.exe`/`rovai.exe` is the
  //    command-line entry point under the App's `Resources/bin`, and the loud
  //    competitor is the Core next to it: only the Core forms are admitted.
  assert.equal(isCompetingRovaiProcess({ command: '/Applications/LOOM.app/Contents/Resources/bin/loom.exe' }), false)
  assert.equal(isCompetingRovaiProcess({
    command: 'C:\\repo\\dist\\loom\\resources\\bin\\loom.exe --data-dir C:\\a',
    executable: 'C:\\repo\\dist\\loom\\resources\\bin\\loom.exe'
  }), false)
  assert.equal(isCompetingRovaiProcess({
    command: '', executable: 'C:\\repo\\dist\\loom\\resources\\bin\\rovai.exe'
  }), false)
  // ...while the packaged Core in that same directory is the App's real Core.
  assert.equal(isCompetingRovaiProcess({ command: '/Applications/LOOM.app/Contents/Resources/bin/loom-core' }), true)

  // 2. An unrelated App is never reported, however close its name is.
  assert.equal(isCompetingRovaiProcess({ command: '/Applications/NotLOOM.app/Contents/MacOS/NotLOOM' }), false)
  assert.equal(isCompetingRovaiProcess({ command: '/Applications/NotRovai AI.app/Contents/MacOS/NotRovai AI' }), false)
  assert.equal(isCompetingRovaiProcess({ command: '/Applications/NotLOOM.app/Contents/MacOS/LOOM' }), false)
  assert.equal(isCompetingRovaiProcess({ command: '/Applications/LOOM.app/Contents/MacOS/LOOMHelper' }), false)

  // 3. The packaged Core inside an App bundle is a competing Core, and a Core is
  //    recognised by its own exact basename rather than by agreement with the
  //    bundle that carries it: `rovai-core` is the Core wherever it was packaged.
  assert.equal(isCompetingRovaiProcess({
    command: '/Applications/LOOM.app/Contents/Resources/bin/rovai-core --data-dir /tmp/a'
  }), true, 'a Core is its own exact program name, not a bundle-dependent one')
  assert.equal(isCompetingRovaiProcess({
    command: '/Applications/Rovai AI.app/Contents/Resources/bin/rovai-core --data-dir /tmp/a'
  }), true)
  assert.equal(isCompetingRovaiProcess({
    command: '/Applications/LOOM.app/Contents/Resources/bin/loom-core --data-dir /tmp/a'
  }), true)
  assert.equal(isCompetingRovaiProcess({
    command: '', executable: 'C:\\repo\\dist\\loom\\Loom.exe'
  }), true, 'the Windows App image is the competing App')
})

test('long process waits reject a reused Windows PID by creation identity', () => {
  const expected = { pid: 42, startedAt: '/Date(1000)/' }
  assert.equal(sameProcessIdentity(expected, { pid: 42, startedAt: '/Date(1000)/' }), true)
  assert.equal(sameProcessIdentity(expected, { pid: 42, startedAt: '/Date(2000)/' }), false)
  assert.equal(sameProcessIdentity(expected, { pid: 43, startedAt: '/Date(1000)/' }), false)
  assert.equal(sameProcessIdentity(expected, { pid: 42 }), true)
  assert.equal(sameProcessIdentity({ pid: 42 }, { pid: 42 }), true)
})

test('private Runtime diagnostics retain bounded stderr and failed native turn details', () => {
  const log = qualificationRuntimePrivateDiagnostic({
    method: 'agent_run.log',
    params: {
      agentRunId: 'run-1',
      executionEpoch: 2,
      stream: 'stderr',
      text: 'x'.repeat(20_000)
    }
  }, '2026-08-10T00:00:00.000Z')
  assert.equal(log.text.length, 16_384)
  assert.equal(log.textBytes, 20_000)
  assert.equal(log.truncated, true)
  assert.equal(log.observedAt, '2026-08-10T00:00:00.000Z')

  const turn = qualificationRuntimePrivateDiagnostic({
    method: 'turn.state',
    params: {
      agentRunId: 'run-1',
      payload: {
        native: {
          turn: {
            id: 'native-1',
            status: 'failed',
            error: { message: 'provider unavailable', codexErrorInfo: 'serverOverloaded' }
          }
        }
      }
    }
  })
  assert.equal(turn.nativeTurnStatus, 'failed')
  assert.deepEqual(turn.error, {
    message: 'provider unavailable',
    codexErrorInfo: 'serverOverloaded'
  })
})

test('successful Runtime notifications do not create failure diagnostics', () => {
  assert.equal(qualificationRuntimePrivateDiagnostic({
    method: 'turn.state',
    params: { payload: { native: { turn: { id: 'native-1', status: 'completed' } } } }
  }), null)
  assert.equal(qualificationRuntimePrivateDiagnostic({
    method: 'turn.state',
    params: { payload: { native: { turn: { id: 'native-1', status: 'inProgress' } } } }
  }), null)
  assert.equal(qualificationRuntimePrivateDiagnostic({
    method: 'agent_run.terminal',
    params: { result: { code: 'agent_run.succeeded' } }
  }), null)
})
