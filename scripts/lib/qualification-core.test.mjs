import assert from 'node:assert/strict'
import test from 'node:test'
import { frozenMemberRuntimeDifferences, isCompetingLoomProcess, qualificationRuntimePrivateDiagnostic, sameProcessIdentity } from './qualification-core.mjs'

const win = (path) => path.replaceAll('/', '\\')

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

// A competing instance must be recognised only for the current LOOM generation.
test('competing App/Core detection matches only LOOM program images', () => {
  const matching = [
    { command: '/Users/x/repo/target/debug/loom-core --data-dir /tmp/a' },
    { command: 'loom-core' },
    { command: '/Applications/LOOM.app/Contents/MacOS/LOOM' },
    { command: '/Applications/LOOM.app/Contents/MacOS/LOOM --user-data-dir=/tmp/a' },
    { command: '/System/Volumes/Data/LOOM.app/Applications/LOOM.app/Contents/MacOS/LOOM' },
    { command: '/Applications/LOOM.app/Contents/Resources/bin/loom-core --data-dir /tmp/a' },
    { command: '/Applications/NotLOOM.app/Contents/Resources/bin/loom-core' },
    { command: win('"C:/Program Files/LOOM/resources/bin/loom-core.exe" --data-dir C:/a') },
    { command: win('C:/Program Files/LOOM/loom-core.exe --x') },
    { command: win('C:/repo/target/debug/loom-core.exe --data-dir C:/a'), executable: win('C:/repo/target/debug/loom-core.exe') },
    { command: win('"C:/Users/x/AppData/Local/Programs/loom/Loom.exe" --user-data-dir C:/a'), executable: win('C:/Users/x/AppData/Local/Programs/loom/Loom.exe') },
    { command: '', executable: win('C:/repo/dist/win-unpacked/Loom.exe') }
  ]
  for (const entry of matching) {
    assert.equal(isCompetingLoomProcess(entry), true, JSON.stringify(entry))
  }

  const unrelated = [
    { command: '/opt/acme/my-core --serve' },
    { command: '/opt/acme/loom-core-helper --serve' },
    { command: '/opt/acme/loom-core-helper.exe' },
    { command: '/opt/acme/core' },
    { command: '/opt/acme/lightroom' },
    { command: '/usr/bin/tail -f /tmp/loom-core.log' },
    { command: 'grep loom-core /tmp/ps.txt' },
    // A foreign old application is not the current LOOM App/Core.
    { command: '/Applications/ForeignOld.app/Contents/MacOS/ForeignOld' },
    { command: '/Applications/ForeignOld.app/Contents/Resources/bin/foreign-old-core' },
    { command: 'foreign-old-core' },
    { command: '/usr/bin/foreign-old-core --data-dir /tmp/a' },
    { command: win('"C:/Program Files/ForeignOld/foreign-old-core.exe" --x') },
    { command: '', executable: win('C:/Users/x/AppData/Local/Programs/foreign-old/ForeignOld.exe') },
    { command: '/usr/bin/tail -f /Applications/LOOM.app/Contents/MacOS/LOOM' },
    { command: 'cat /Applications/LOOM.app/Contents/Resources/bin/loom-core' },
    { command: win('C:/repo/target/debug/loom-core-helper.exe'), executable: win('C:/repo/target/debug/loom-core-helper.exe') },
    { command: win('C:/repo/target/debug/acme-core.exe'), executable: win('C:/repo/target/debug/acme-core.exe') },
    { command: win('C:/tools/Loom-helper.exe'), executable: win('C:/tools/Loom-helper.exe') },
    { command: win('C:/tools/Loom-ai.exe'), executable: win('C:/tools/Loom-ai.exe') },
    { command: win('C:/tools/Loom.exe.bak'), executable: win('C:/tools/Loom.exe.bak') },
    { command: win('C:/Windows/System32/findstr.exe Loom.exe C:/list.txt') },
    { command: win('C:/Windows/System32/findstr.exe loom-core.exe C:/list.txt') },
    { command: '/Applications/NotLOOM.app/Contents/MacOS/NotLOOM' },
    { command: '' }
  ]
  for (const entry of unrelated) {
    assert.equal(isCompetingLoomProcess(entry), false, JSON.stringify(entry))
  }
})

test('the App/Core admission boundary holds for the named astra cases', () => {
  assert.equal(isCompetingLoomProcess({ command: '/Applications/LOOM.app/Contents/Resources/bin/loom.exe' }), false)
  assert.equal(isCompetingLoomProcess({
    command: win('C:/repo/dist/loom/resources/bin/loom.exe --data-dir C:/a'),
    executable: win('C:/repo/dist/loom/resources/bin/loom.exe')
  }), false)
  assert.equal(isCompetingLoomProcess({ command: '/Applications/LOOM.app/Contents/Resources/bin/loom-core' }), true)
  assert.equal(isCompetingLoomProcess({ command: '/Applications/NotLOOM.app/Contents/MacOS/NotLOOM' }), false)
  assert.equal(isCompetingLoomProcess({ command: '/Applications/NotLOOM.app/Contents/MacOS/LOOM' }), false)
  assert.equal(isCompetingLoomProcess({ command: '/Applications/LOOM.app/Contents/MacOS/LOOMHelper' }), false)
  assert.equal(isCompetingLoomProcess({
    command: '/Applications/LOOM.app/Contents/Resources/bin/loom-core --data-dir /tmp/a'
  }), true)
  assert.equal(isCompetingLoomProcess({ command: '', executable: win('C:/repo/dist/loom/Loom.exe') }), true)
})

test('long process waits reject a reused Windows PID by creation identity', () => {
  const expected = { pid: 42, startedAt: '/Date(1000)/' }
  assert.equal(sameProcessIdentity(expected, { pid: 42, startedAt: '/Date(1000)/' }), true)
  assert.equal(sameProcessIdentity(expected, { pid: 42, startedAt: '/Date(2000)/' }), false)
  assert.equal(sameProcessIdentity(expected, { pid: 43, startedAt: '/Date(1000)/' }), false)
  assert.equal(sameProcessIdentity({ pid: 42, startedAt: '/Date(1000)/' }, { pid: 42 }), true)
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
