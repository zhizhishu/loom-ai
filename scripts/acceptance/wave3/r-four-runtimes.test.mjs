import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adapters, parseArguments, validateFixture, assertRun, assertRemoteBytes } from './r-four-runtimes.mjs'

const argv = ['--endpoint', 'http://127.0.0.1:9123', '--fixture', 'fixture.json', '--evidence', 'evidence.json']
const item = { runtime: 'codex', memberId: 'member-c', threadId: 'thread-c', missionId: 'mission-c', workspaceId: 'workspace-c', workspaceRoot: '/isolated-B/work' }
const fixture = { aBoundary: 'container:A', bBoundary: 'container:B', nodeId: 'node-B', cases: [item] }
const run = { id: 'run-new', agentId: item.memberId, status: 'succeeded', workspace: { path: item.workspaceRoot }, runtimeModel: { adapterKind: adapters.codex, modelId: 'deepseek-v4.1-flash' } }
const snapshot = () => ({ agentRuns: [run], messages: [{ sourceAgentRunId: run.id, authorType: 'agent', body: '  marker\n' }] })

test('defaults require all four runtimes, not just the functioning pair', () => {
  assert.deepEqual(parseArguments(argv).runtimes, ['codex', 'claude', 'pi', 'dsh'])
  assert.deepEqual(parseArguments([...argv, '--runtimes', 'codex,claude']).runtimes, ['codex', 'claude'])
  assert.throws(() => parseArguments([...argv, '--runtimes', 'pi,pi']))
  assert.throws(() => parseArguments([...argv, '--runtimes', 'unknown']))
  assert.throws(() => parseArguments([...argv, '--token', 'secret']))
  assert.throws(() => parseArguments([...argv, '--timeout-seconds', '0']))
  assert.throws(() => parseArguments(['--endpoint', 'http://user:secret@host', '--fixture', 'f', '--evidence', 'e']), /invalid_endpoint/)
  assert.throws(() => parseArguments(['--fixture', 'f', '--evidence', 'e']), /endpoint_required/)
})

test('fixture requires distinct A/B boundaries and a real case for every requested runtime', () => {
  assert.deepEqual(validateFixture(fixture, ['codex']), [item])
  assert.throws(() => validateFixture({ ...fixture, bBoundary: fixture.aBoundary }, ['codex']))
  assert.throws(() => validateFixture(fixture, ['codex', 'pi']), /case_required:pi/)
  assert.throws(() => validateFixture({ ...fixture, cases: [item, { ...item, runtime: 'pi' }] }, ['codex', 'pi']), /isolated_cases_required/)
  for (const modelId of ['not-the-required-model', 'deepseek-v4.1-flash-suffix', 'provider/deepseek-v4.1-flash']) {
    assert.throws(() => validateFixture({ ...fixture, cases: [{ ...item, modelId }] }, ['codex']), /wrong_model/)
  }
})

test('a successful run needs exact owner, B workspace, adapter, model and source-linked reply', () => {
  assert.equal(assertRun(snapshot(), new Set(['old-run']), item, 'marker').id, run.id)
  for (const change of [
    { status: 'failed', terminalReasonCode: 'remote_adapter_not_supported' },
    { status: 'running' }, { agentId: 'other-member' },
    { workspace: { path: '/A/local' } },
    { runtimeModel: { adapterKind: 'pi', modelId: 'deepseek-v4.1-flash' } },
    { runtimeModel: { adapterKind: adapters.codex, modelId: 'other-model' } }
  ]) assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, ...change }] }, new Set(), item, 'marker'))
  assert.throws(() => assertRun({ ...snapshot(), messages: [{ authorType: 'user', body: 'marker' }] }, new Set(), item, 'marker'))
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [] }, new Set(), item, 'marker'))
  assert.throws(() => assertRun({ ...snapshot(), agentRuns: [run, { ...run, id: 'second' }] }, new Set(), item, 'marker'))
})

test('observed model must exactly match the requested allowed identity without leaking it', () => {
  const selected = { ...item, modelId: 'deepseek-v4.1-flash' }
  assert.equal(assertRun(snapshot(), new Set(), selected, 'marker').id, run.id)
  for (const modelId of ['deepseek-v4.1-flash-suffix', 'provider/deepseek-v4.1-flash', 'secret-model-content']) {
    assert.throws(() => assertRun({ ...snapshot(), agentRuns: [{ ...run, runtimeModel: { adapterKind: adapters.codex, modelId } }] }, new Set(), selected, 'marker'), error => {
      assert.equal(error.message, 'wrong_run_model')
      assert.ok(!error.message.includes(modelId))
      return true
    })
  }
  assert.throws(() => assertRun(snapshot(), new Set(), { ...selected, modelId: 'deepseek-v4.1-flash-suffix' }, 'marker'), /wrong_model/)
})

test('marker embedded in refusal prose or formatting is not a successful reply', () => {
  for (const body of ['I cannot write the file: marker', 'done marker', 'marker extra', '"marker"', '```marker```']) {
    assert.throws(() => assertRun({ ...snapshot(), messages: [{ sourceAgentRunId: run.id, authorType: 'agent', body }] }, new Set(), item, 'marker'), error => {
      assert.equal(error.message, 'real_agent_reply_missing')
      assert.ok(!error.message.includes(body))
      return true
    })
  }
})

test('only exact untruncated B endpoint bytes count; a reply alone cannot pass', () => {
  const expected = 'unique proof\n'
  const reply = { data: Buffer.from(expected).toString('base64'), size: Buffer.byteLength(expected), truncated: false }
  assertRemoteBytes(reply, expected)
  assert.throws(() => assertRemoteBytes({ ...reply, truncated: true }, expected))
  assert.throws(() => assertRemoteBytes({ ...reply, size: 1 }, expected))
  assert.throws(() => assertRemoteBytes(reply, 'different bytes\n'))
  assert.throws(() => assertRemoteBytes({}, expected))
})
