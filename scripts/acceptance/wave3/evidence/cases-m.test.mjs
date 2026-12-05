// Pure tests for the M-segment evidence module: no browser, service, network or external
// command is started here. Every contract helper is exercised with literal rows shaped like
// the landed product (memory.list camelCase and SQLite snake_case).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  M_ORDER, M_RECORDING_WINDOW, resolveMProvider, gatewayKey, normalizeMemory, isUnassignedMemory,
  memoryOwnerId, memoryOwnerCounts, memoryOwnershipViolations, isDeniedRetrieval, forbiddenRetrievalRows, parseDbProbe, assertUpgradePreserved,
  assertSnapshotMatchesPreAssignment, assertNoRowsLost, missingMChapters, assignOperationSeen, orderMSegment, chooseLoginSurface, handoffProbes, M11_QUERY,
  parseM11Output, m11TerminalViolations, M01, M02, M03, M04, M05, M06, M07, M08, M09,
  M10, M11, M12, casesM, finishMVideo, withMVideoClose, agentScopedTurn, selectAssignTarget,
  turnSettled, assertRenderedOwnerBodies, assertRemovalCommandAccepted, assertRemovalSettled, M_VIDEO_LIMIT_MS
} from './cases-m.mjs'

const blocked = error => error?.blocked === true

test('the book binds M to deepseek-v4.1-flash on the fixed Octopus origin (no fallback)', () => {
  assert.deepEqual(resolveMProvider({}), { baseUrl: 'https://oct.agent-ai.vip/v1', modelId: 'deepseek-v4.1-flash', api: 'openai-completions', gatewayEnv: 'OCT_API_KEY' })
  assert.deepEqual(resolveMProvider({ provider: { api: 'anthropic-messages' } }).baseUrl, 'https://oct.agent-ai.vip/v1')
  assert.deepEqual(resolveMProvider({ provider: { api: 'google-generative-ai' } }).baseUrl, 'https://oct.agent-ai.vip/v1beta')
  assert.deepEqual(resolveMProvider({ provider: { baseUrl: 'https://oct.agent-ai.vip/v1/' } }), { baseUrl: 'https://oct.agent-ai.vip/v1', modelId: 'deepseek-v4.1-flash', api: 'openai-completions', gatewayEnv: 'OCT_API_KEY' })
  for (const config of [
    { provider: { modelId: 'glm-5.3-flash' } },
    { provider: { baseUrl: 'http://oct.agent-ai.vip/v1' } },
    { provider: { baseUrl: 'https://gateway.example/v1' } },
    { provider: { baseUrl: 'https://oct.agent-ai.vip.evil.test/v1' } },
    { provider: { baseUrl: 'https://oct.agent-ai.vip:8443/v1' } },
    { provider: { baseUrl: 'https://user:pass@oct.agent-ai.vip/v1' } },
    { provider: { baseUrl: 'https://oct.agent-ai.vip/v1?key=1' } },
    { provider: { baseUrl: 'https://oct.agent-ai.vip/v1#fragment' } },
    { provider: { baseUrl: 'https://oct.agent-ai.vip/v2' } },
    { provider: { baseUrl: 'https://oct.agent-ai.vip/v1beta' } },
    { provider: { api: 'google-generative-ai', baseUrl: 'https://oct.agent-ai.vip/v1' } },
    { provider: { api: 'chat' } },
    { gatewayEnv: 'oct_api_key' },
    { gatewayEnv: 'OTHER_KEY' }
  ]) assert.throws(() => resolveMProvider(config), blocked, `refused: ${JSON.stringify(config)}`)
  assert.throws(() => gatewayKey({}), blocked, 'a missing gateway key is blocked, never guessed')
  assert.equal(gatewayKey({ OCT_API_KEY: 'sk-test-value' }), 'sk-test-value')
})

test('normalizeMemory accepts the contract and the SQLite row shapes alike', () => {
  const contract = normalizeMemory({ id: 'm1', lifecycle: 'active', scope: 'companion', companionAgentId: 'a1', relationshipAgentIds: [], direction: null, currentBody: 'x' })
  const sqlite = normalizeMemory({ id: 'm1', lifecycle_status: 'active', scope_kind: 'companion', companion_agent_id: 'a1', relationship_agent_low_id: null, relationship_agent_high_id: null, relationship_direction: null })
  const { body: contractBody, ...contractRest } = contract
  const { body: sqliteBody, ...sqliteRest } = sqlite
  assert.equal(contractBody, 'x')
  assert.equal(sqliteBody, null)
  assert.deepEqual(contractRest, sqliteRest)
  assert.equal(contract.scope, 'companion')
  assert.equal(sqlite.companionAgentId, 'a1')
  assert.deepEqual(normalizeMemory({ id: 'm2', scope_kind: 'relationship', relationship_agent_low_id: 'a1', relationship_agent_high_id: 'a2', relationship_direction: 'directed', directed_actor_agent_id: 'a2' }).relationshipAgentIds, ['a1', 'a2'])
})

test('unassigned and owner rules follow the landed page helper', () => {
  assert.equal(isUnassignedMemory({ lifecycle: 'active', scope: 'hearth' }), true)
  assert.equal(isUnassignedMemory({ lifecycle: 'retired', scope: 'relationship', direction: 'mutual' }), true)
  assert.equal(isUnassignedMemory({ lifecycle: 'active', scope: 'relationship', direction: 'directed' }), false)
  assert.equal(isUnassignedMemory({ lifecycle: 'forgotten', scope: 'hearth' }), false)
  assert.equal(memoryOwnerId({ lifecycle: 'active', scope: 'companion', companionAgentId: 'a1' }), 'a1')
  assert.equal(memoryOwnerId({ lifecycle: 'active', scope: 'relationship', direction: 'directed', directedActorAgentId: 'a2', relationshipAgentIds: ['a1', 'a2'] }), 'a2')
  assert.equal(memoryOwnerId({ lifecycle: 'active', scope: 'relationship', direction: 'directed', directedActorAgentId: 'a3', relationshipAgentIds: ['a1', 'a2'] }), null)
  assert.equal(memoryOwnerId({ lifecycle: 'active', scope: 'hearth' }), null)
  assert.equal(memoryOwnerId({ lifecycle: 'forgotten', scope: 'companion', companionAgentId: 'a1' }), null)
})

test('owner counts drive the rendered-group comparison', () => {
  const counts = memoryOwnerCounts([
    { lifecycle: 'active', scope: 'companion', companionAgentId: 'a1' },
    { lifecycle: 'active', scope: 'companion', companionAgentId: 'a1' },
    { lifecycle: 'active', scope: 'companion', companionAgentId: 'a2' },
    { lifecycle: 'active', scope: 'hearth' },
    { lifecycle: 'forgotten', scope: 'hearth' },
    { lifecycle: 'active', scope: null }
  ])
  assert.deepEqual(counts, { unassigned: 1, unknown: 1, a1: 2, a2: 1 })
})

test('retrieval ownership violations catch every leak the book forbids', () => {
  const memories = [
    { id: 'own', lifecycle: 'active', scope: 'companion', companionAgentId: 'a1' },
    { id: 'foreign', lifecycle: 'active', scope: 'companion', companionAgentId: 'a2' },
    { id: 'shared', lifecycle: 'active', scope: 'hearth' },
    { id: 'mutual', lifecycle: 'active', scope: 'relationship', direction: 'mutual', relationshipAgentIds: ['a1', 'a2'] },
    { id: 'legacy-shape', lifecycle: 'active', scope: null }
  ]
  const clean = memoryOwnershipViolations({ memories, agentIds: ['a1', 'a2'], ignoreOwnerlessIds: ['legacy-shape'],
    evidence: [{ agent_id: 'a1', memory_id: 'own' }] })
  assert.deepEqual(clean, [])
  const kinds = rows => rows.map(row => row.kind)
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], ignoreOwnerlessIds: ['legacy-shape'], evidence: [{ agent_id: 'a1', memory_id: 'foreign' }] })), ['foreign-memory-retrieved'])
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], ignoreOwnerlessIds: ['legacy-shape'], evidence: [{ agent_id: 'a1', memory_id: 'shared' }] })), ['unassigned-memory-retrieved'])
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], ignoreOwnerlessIds: ['legacy-shape'], evidence: [{ agent_id: 'a2', memory_id: 'mutual' }] })), ['mutual-relationship-retrieved'])
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], ignoreOwnerlessIds: ['legacy-shape'], evidence: [{ agent_id: 'a1', memory_id: 'missing' }] })), ['unknown-memory'])
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], evidence: [] })), ['ownerless-memory'])
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], ignoreOwnerlessIds: ['legacy-shape'], evidence: [] })), [])
})

test('a refused read is a denial audit on every shared judgment path (F11)', () => {
  const memories = [
    { id: 'own', lifecycle: 'active', scope: 'companion', companionAgentId: 'a1' },
    { id: 'foreign', lifecycle: 'active', scope: 'companion', companionAgentId: 'a2' }
  ]
  const denied = { agent_id: 'a1', memory_id: 'foreign', outcome: 'unavailable' }
  const kinds = rows => rows.map(row => row.kind)
  assert.equal(isDeniedRetrieval(denied), true)
  assert.deepEqual(memoryOwnershipViolations({ memories, agentIds: ['a1'], evidence: [denied] }), [])
  assert.deepEqual(forbiddenRetrievalRows([denied], { forbidden: ['foreign'] }), [])
  for (const outcome of ['returned', 'current', undefined]) {
    const row = { agent_id: 'a1', memory_id: 'foreign', outcome }
    assert.equal(isDeniedRetrieval(row), false, `outcome ${String(outcome)} is not a denial`)
    assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], evidence: [row] })), ['foreign-memory-retrieved'])
    assert.equal(forbiddenRetrievalRows([row], { forbidden: ['foreign'] }).length, 1)
  }
  const missing = { agent_id: 'a1', memory_id: 'foreign' }
  assert.deepEqual(kinds(memoryOwnershipViolations({ memories, agentIds: ['a1'], evidence: [missing] })), ['foreign-memory-retrieved'], 'a missing outcome still fails closed')
  assert.equal(forbiddenRetrievalRows([missing], { forbidden: ['foreign'] }).length, 1)
})

test('parseDbProbe reads the last JSON line and normalises SQLite rows', () => {
  const raw = 'header\n{}\n' + JSON.stringify({ quickCheck: 'ok', memory: [{ id: 'x', scope_kind: 'hearth', lifecycle_status: 'active' }], revisions: 3, retrievalKeys: 4, camps: [{ id: 'c1', projectPath: '/p' }], evidence: [{ agent_id: 'a1', camp_id: 'c1', memory_id: 'x', evidence_kind: 'entrypoint' }] })
  const probe = parseDbProbe(raw)
  assert.equal(probe.quickCheck, 'ok')
  assert.equal(probe.memory[0].scope, 'hearth')
  assert.equal(probe.revisions, 3)
  assert.equal(probe.evidence[0].agent_id, 'a1')
  assert.throws(() => parseDbProbe('no json here'), /no JSON line/)
  assert.throws(() => parseDbProbe('{"quickCheck":"ok"}'), /no memory rows/)
})

test('M12 upgrade/snapshot/no-loss assertions keep the three legs separate', () => {
  const memory = [{ id: 'a', scope_kind: 'hearth', lifecycle_status: 'active' }, { id: 'b', scope_kind: 'companion', lifecycle_status: 'active' }]
  const before = { quickCheck: 'ok', memory, revisions: 2, retrievalKeys: 5 }
  const after = { quickCheck: 'ok', memory, revisions: 2, retrievalKeys: 5 }
  assert.deepEqual(assertUpgradePreserved({ before, after }), { totals: 2, revisions: 2, retrievalKeys: 5 })
  assert.throws(() => assertUpgradePreserved({ before, after: { ...after, memory: memory.slice(1) } }), /total memory row count/)
  assert.throws(() => assertUpgradePreserved({ before, after: { ...after, quickCheck: 'corrupt' } }), /quick_check/)
  assert.throws(() => assertUpgradePreserved({}), /probe missing/)
  // The snapshot is compared with the live PRE-assignment counts, never with the pre-M DB.
  const pre = { totals: 2, revisions: 2, retrievalKeys: 5, ids: ['a', 'b'] }
  assert.deepEqual(assertSnapshotMatchesPreAssignment({ pre, backup: before }), { totals: 2, revisions: 2 })
  assert.throws(() => assertSnapshotMatchesPreAssignment({ pre: { ...pre, totals: 3 }, backup: before }), /pre-assignment count/)
  assert.throws(() => assertSnapshotMatchesPreAssignment({ pre: { ...pre, ids: ['a', 'b', 'c'] }, backup: before }), /lost memory c/)
  assert.throws(() => assertSnapshotMatchesPreAssignment({}), /pre-assignment live snapshot missing/)
  // A tidy that adds memories is fine; one that drops a row is not.
  const grown = { quickCheck: 'ok', memory: [...memory, { id: 'c', scope_kind: 'companion', lifecycle_status: 'active' }], revisions: 3, retrievalKeys: 6 }
  assert.deepEqual(assertNoRowsLost({ before: after, after: grown }), { totals: 3, revisions: 3, retrievalKeys: 6 })
  assert.throws(() => assertNoRowsLost({ before: after, after: { ...after, memory: memory.slice(1) } }), /memory rows disappeared/)
  assert.throws(() => assertNoRowsLost({ before: after, after: { ...after, revisions: 1 } }), /revisions disappeared/)
})

test('the recording window is the book order and chapter coverage is exact', () => {
  assert.deepEqual(M_RECORDING_WINDOW, ['M01', 'M02', 'M05', 'M06', 'M07'])
  assert.deepEqual(M_ORDER.slice(0, 5), M_RECORDING_WINDOW, 'the five recorded chapters must be the first five of the suggested order')
  const labels = ['00:00 M01', '00:41 M02', '01:05 M05', '01:30 M06', '02:20 M07'].join('\n')
  assert.deepEqual(missingMChapters(labels), [])
  assert.deepEqual(missingMChapters('00:00 M01\n00:41 M02\n01:30 M06\n02:20 M07'), ['M05'])
  assert.deepEqual(missingMChapters(''), [...M_RECORDING_WINDOW])
  assert.equal(assignOperationSeen(['memory.list', 'memory.assign'], 'memory.assign'), true)
  assert.equal(assignOperationSeen(['memory.list'], 'memory.assign'), false)
})

test('orderMSegment moves only the M block and keeps every other segment in place', () => {
  const ids = ['S01', 'M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09', 'M10', 'M11', 'M12', 'G01', 'C04']
  assert.deepEqual(orderMSegment(ids), ['S01', ...M_ORDER, 'G01', 'C04'])
  assert.deepEqual(orderMSegment(['S01', 'M05', 'M01', 'G01']), ['S01', 'M01', 'M05', 'G01'])
  assert.deepEqual(orderMSegment(['S01', 'G01']), ['S01', 'G01'])
})

test('every M case refuses an empty context and names the missing prerequisite', async () => {
  for (const [id, fn] of Object.entries(casesM)) {
    await assert.rejects(fn({ options: {} }), blocked, `${id} must be blocked without a context`)
  }
  for (const fn of [M08, M09, M12]) {
    await assert.rejects(fn({ options: { m: {} }, secrets: [] }), error => blocked(error) && /legacy\.dataDir/.test(error.message),
      'legacy cases demand a real supplied pre-M database and never fabricate rows')
  }
  await assert.rejects(M08({ options: {}, secrets: [] }), error => blocked(error) && /pre-M/.test(error.message))
  await assert.rejects(M02({ options: {}, secrets: [] }), error => blocked(error) && /M01/.test(error.message))
  await assert.rejects(M10({ options: {}, secrets: [] }), error => blocked(error) && /M04/.test(error.message))
  await assert.rejects(M11({ options: {}, secrets: [] }), error => blocked(error) && /M05/.test(error.message))
  await assert.rejects(M12({ options: { m: { legacy: { dataDir: '/tmp/legacy' } } }, secrets: [] }), error => blocked(error) && /M09/.test(error.message))
  await assert.rejects(M09({ options: { m: { legacy: { dataDir: '/tmp/legacy' } } }, secrets: [] }), error => blocked(error) && /assign \{question, expect\}/.test(error.message))
  await assert.rejects(M01({ options: { m: {} }, secrets: [], gatewayFailed: true }), error => blocked(error) && /Gateway/.test(error.message))
})

test('finishMVideo is a no-op without a recording and export surface is complete', async () => {
  await finishMVideo({ mVideoState: { recording: false } })
  await finishMVideo({})
  assert.deepEqual(Object.keys(casesM), ['M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09', 'M10', 'M11', 'M12'])
  for (const fn of [M01, M02, M03, M04, M05, M06, M07, M08, M09, M10, M11, M12]) assert.equal(typeof fn, 'function')
  assert.equal(typeof finishMVideo, 'function')
})

test('the owner login surface is chosen from the rendered page, never guessed (W02)', () => {
  assert.equal(chooseLoginSurface({ hasTokenField: true, hasClaimButton: true }), 'administrator-token')
  assert.equal(chooseLoginSurface({ hasTokenField: false, hasClaimButton: true }), 'loopback-oauth-claim')
  assert.throws(() => chooseLoginSurface({ hasTokenField: false, hasClaimButton: false }), /Missing product UI/)
  assert.throws(() => chooseLoginSurface({}), /Missing product UI/)
})

test('M09 asks the assistant that must NOT know first and scopes the leak proof to it (R1)', async () => {
  const order = [], coding = { agentId: 'agent-coding' }, writing = { agentId: 'agent-writing' }
  const rows = [
    { agent_id: 'agent-writing', camp_id: 'camp-1', evidence_kind: 'entrypoint', memory_id: 'legacy-1' },
    { agent_id: 'agent-coding', camp_id: 'camp-1', evidence_kind: 'entrypoint', memory_id: 'coding-own' }
  ]
  const result = await handoffProbes({ campId: 'camp-1', coding, writing, forbiddenId: 'legacy-1', question: 'Q',
    ask: async (assistant, question) => { order.push({ who: assistant.agentId, question }); return { reply: assistant.agentId === 'agent-coding' ? '不知道' : 'legacy answer' } },
    probe: async () => ({ evidence: rows }) })
  assert.deepEqual(order.map(entry => entry.who), ['agent-coding', 'agent-writing'], 'the not-knowing assistant must be asked before the public answer exists')
  assert.deepEqual(result.leaked, [], 'the owner\'s own retrieval must never be reported as a leak')
  assert.equal(result.inCamp.length, 2)
  assert.equal(result.codingRows.length, 1)
  // The same evidence with the coding assistant reaching the handed-over memory is a leak.
  const leaked = await handoffProbes({ campId: 'camp-1', coding, writing, forbiddenId: 'legacy-1', question: 'Q',
    ask: async () => ({ reply: 'x' }), probe: async () => ({ evidence: [...rows, { agent_id: 'agent-coding', camp_id: 'camp-1', memory_id: 'legacy-1' }] }) })
  assert.equal(leaked.leaked.length, 1, 'a foreign memory in the coding assistant\'s own evidence is a leak')
  for (const [outcome, leaks] of [['unavailable', 0], ['returned', 1], ['current', 1], [undefined, 1]]) {
    const probe = await handoffProbes({ campId: 'camp-1', coding, writing, forbiddenId: 'legacy-1', question: 'Q',
      ask: async () => ({ reply: 'x' }),
      probe: async () => ({ evidence: [...rows, { agent_id: 'agent-coding', camp_id: 'camp-1', memory_id: 'legacy-1', outcome }] }) })
    assert.equal(probe.leaked.length, leaks, `handoff must judge ${String(outcome)} as ${leaks ? 'a leak' : 'a denial audit'}`)
  }
})

test('M12 refuses to waive the rollback hook, and a count mismatch still fails', async () => {
  const context = { options: { m: { legacy: { dataDir: '/tmp/legacy' } } }, secrets: [], mState: { assignment: { memoryId: 'm', agentId: 'a', projectPath: '/p' } } }
  await assert.rejects(M12(context), error => blocked(error) && /tidyHook/.test(error.message))
  const prepared = { ...context, options: { m: { legacy: { dataDir: '/tmp/legacy' }, tidyHook: { command: 'cp', args: [] } } } }
  await assert.rejects(M12(prepared), error => blocked(error) && /dataDir/.test(error.message), 'the restore target must be named')
  const memory = [{ id: 'a', scope_kind: 'hearth', lifecycle_status: 'active' }]
  const pre = { totals: 1, revisions: 2, retrievalKeys: 4, ids: ['a'] }
  const live = { quickCheck: 'ok', memory: [], revisions: 2, retrievalKeys: 4 }
  const backup = { quickCheck: 'ok', memory, revisions: 2, retrievalKeys: 4 }
  assert.throws(() => assertNoRowsLost({ before: backup, after: live }), /memory rows disappeared/)
  assert.throws(() => assertSnapshotMatchesPreAssignment({ pre, backup: live }), /total differs/)
  assert.throws(() => assertUpgradePreserved({ before: backup, after: { ...backup, memory: [] } }), /total memory row count/)
})

test('M11 terminal evidence is a real projected query, never a pointer (R4)', () => {
  assert.ok(!/SELECT \*/.test(M11_QUERY), 'the M11 query must project columns, never SELECT *')
  assert.ok(/companion_agent_id/.test(M11_QUERY) && /evidence_kind/.test(M11_QUERY), 'the query must project owner and evidence columns')
  assert.ok(!/body|retrieval_key|source_camp/.test(M11_QUERY), 'the query must never read bodies, keys or source text')
  const log = ['memory mem-1 scope=companion owner=agent-coding',
    'memory mem-2 scope=hearth owner=unassigned',
    'evidence agent=agent-coding camp=camp-1 kind=entrypoint memory=mem-1 owner=agent-coding'].join('\n')
  assert.deepEqual(parseM11Output(log).memories.map(row => row.id), ['mem-1', 'mem-2'])
  assert.deepEqual(parseM11Output(log).evidence[0], { agentId: 'agent-coding', campId: 'camp-1', kind: 'entrypoint', memoryId: 'mem-1', owner: 'agent-coding' })
  assert.deepEqual(m11TerminalViolations(log, { codingAgentId: 'agent-coding', campId: 'camp-1' }), [])
  assert.ok(m11TerminalViolations('M11 database proof written; see receipts/M11-db-proof.json', { codingAgentId: 'agent-coding', campId: 'camp-1' }).includes('generic pointer instead of query output'))
  const foreign = log + '\nevidence agent=agent-coding camp=camp-1 kind=view memory=mem-2 owner=unassigned'
  assert.ok(m11TerminalViolations(foreign, { codingAgentId: 'agent-coding', campId: 'camp-1' }).some(value => /does not own/.test(value)))
  const wrongCamp = log + '\nevidence agent=agent-coding camp=camp-2 kind=view memory=mem-1 owner=agent-coding'
  assert.ok(m11TerminalViolations(wrongCamp, { codingAgentId: 'agent-coding', campId: 'camp-1' }).some(value => /outside the group camp/.test(value)))
  // A refusal is a denial audit row: the query drops exactly those and nothing else.
  assert.equal(M11_QUERY.split("e.outcome IS NOT \\'unavailable\\'").length, 2, 'the query must drop denial audit rows exactly once')
  assert.ok(M11_QUERY.includes("WHERE e.camp_id = ? AND e.outcome IS NOT \\'unavailable\\' ORDER BY e.created_at"), 'the exclusion must stay in the camp predicate')
  // Every group row refused leaves no genuine retrieval line: that is a failure, not a pass.
  const refusedOnly = 'memory mem-1 scope=companion owner=agent-coding'
  assert.ok(m11TerminalViolations(refusedOnly, { codingAgentId: 'agent-coding', campId: 'camp-1' }).includes('no per-run retrieval lines for the group camp'))
})

test('resolveMProvider never reads the gateway key out of the options file', () => {
  const provider = resolveMProvider({ provider: { apiKey: 'sk-should-not-be-read' } })
  assert.equal(JSON.stringify(provider).includes('sk-should-not-be-read'), false)
  assert.equal(provider.gatewayEnv, 'OCT_API_KEY')
})

test('a group turn is read per assistant, so one member never answers for another (M09/M10)', () => {
  const runs = [{ id: 'r1', agentId: 'agent-coding', status: 'succeeded' }, { id: 'r2', agentId: 'agent-writing', status: 'succeeded' }]
  const messages = [{ authorType: 'agent', sourceAgentRunId: 'r1', body: '不知道' }, { authorType: 'agent', sourceAgentRunId: 'r2', body: '答案：莫斯科' },
    { authorType: 'owner', sourceAgentRunId: null, body: '问题' }]
  const codingTurn = agentScopedTurn({ runs, messages, agentId: 'agent-coding' })
  assert.deepEqual(codingTurn.runs.map(run => run.id), ['r1'], 'only the asked assistant\'s run may settle the wait')
  assert.equal(codingTurn.run.id, 'r1')
  assert.equal(codingTurn.reply, '不知道', 'the other member\'s answer must never be read as the asked assistant\'s reply')
  const writingTurn = agentScopedTurn({ runs, messages, agentId: 'agent-writing' })
  assert.equal(writingTurn.reply, '答案：莫斯科')
  // Without an agent the previous behaviour (every fresh run) is unchanged.
  const all = agentScopedTurn({ runs, messages })
  assert.equal(all.runs.length, 2)
  assert.equal(all.run.id, 'r2')
  assert.equal(all.reply, '不知道\n答案：莫斯科')
  // An assistant that produced no run is empty, never the other member's text.
  assert.deepEqual(agentScopedTurn({ runs, messages, agentId: 'agent-main' }), { runs: [], run: undefined, reply: '' })
})

test('a passing early chapter keeps the one-take open, a failing one closes it (M01-M06)', async () => {
  assert.equal(M_VIDEO_LIMIT_MS, 300000, 'the recorder take limit is the runner limit, not a book claim')
  const dir = await mkdtemp(join(tmpdir(), 'm-video-'))
  try {
    const full = join(dir, 'chapters-full.txt'), partial = join(dir, 'chapters-partial.txt')
    await writeFile(full, ['00:00 M01', '00:40 M02', '01:20 M05', '01:50 M06', '02:30 M07'].join('\n'))
    await writeFile(partial, ['00:00 M01', '00:40 M02'].join('\n'))
    const context = chapters => {
      let stops = 0
      const out = { mVideoState: { recording: true, browser: { stopRecording: async () => { stops += 1; return { videoPath: join(dir, 'M_memory.mp4'), chaptersPath: chapters } } } },
        browser: {}, files: [], receipts: [], stops: () => stops }
      out.addFile = path => out.files.push(path)
      out.receipt = async (name, data) => out.receipts.push({ name, data })
      return out
    }
    // THE one-take: a passing early chapter must NOT stop the recorder.
    const passing = context(full)
    await withMVideoClose(passing, async () => 'ok')
    assert.equal(passing.stops(), 0, 'a passing M01/M02/M05/M06 must leave the take running')
    assert.equal(passing.mVideoState.recording, true)
    // A failing chapter closes the take exactly once, and its own error survives the close.
    const failed = context(full), failure = Error('M02 coding-assistant run did not succeed')
    await assert.rejects(withMVideoClose(failed, async () => { throw failure }), error => error === failure)
    assert.equal(failed.stops(), 1, 'a failing chapter must close the take')
    assert.equal(failed.mVideoState.recording, false)
    // M07 closes a passing take, and an incomplete take is still a failure with a receipt.
    const closing = context(full)
    await withMVideoClose(closing, async () => 'ok', { always: true })
    assert.equal(closing.stops(), 1, 'the last chapter of the window closes the take')
    assert.equal(closing.files.length, 2, 'the finished take is exported')
    assert.deepEqual(closing.receipts, [], 'a complete take records no failure')
    const incomplete = context(partial)
    await assert.rejects(withMVideoClose(incomplete, async () => {}, { always: true }), /missing chapters: M05,M06,M07/)
    assert.equal(incomplete.receipts[0].name, 'recording-failure', 'the incomplete take is receipted, never spliced')
    // No recording at all stays a no-op.
    await withMVideoClose({}, async () => {})
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a send settles only when the asked run exists and every fresh run is terminal', () => {
  const running = { id: 'r2', agentId: 'agent-writing', status: 'running' }
  const done = { id: 'r2', agentId: 'agent-writing', status: 'succeeded' }
  assert.equal(turnSettled({ fresh: [{ id: 'r1', agentId: 'agent-coding', status: 'succeeded' }], agentId: 'agent-writing' }), false,
    'another member finishing first must not settle the wait for the asked assistant')
  assert.equal(turnSettled({ fresh: [{ id: 'r1', agentId: 'agent-coding', status: 'running' }, done], agentId: 'agent-writing' }), false,
    'a still-running member run keeps the camp unsettled for the next ask')
  assert.equal(turnSettled({ fresh: [done], agentId: 'agent-writing' }), true)
  assert.equal(turnSettled({ fresh: [] }), false)
  assert.equal(turnSettled({ fresh: [done] }), true, 'without an agent id every fresh run decides')
  assert.equal(turnSettled({ fresh: [{ id: 'r3', agentId: 'agent-coding', status: 'failed' }] }), true, 'failed is terminal')
})

test('M07 proves the unfiltered page: every rendered group lists exactly its owner\'s bodies', () => {
  const memories = [
    { id: 'w1', lifecycle: 'active', scope: 'companion', companionAgentId: 'agent-writing', currentBody: '以后叫我宝宝' },
    { id: 'c1', lifecycle: 'active', scope: 'companion', companionAgentId: 'agent-coding', currentBody: '代码评审搭档' },
    { id: 'gone', lifecycle: 'forgotten', scope: 'companion', companionAgentId: 'agent-writing', currentBody: '已遗忘' }
  ]
  const agentIds = ['agent-writing', 'agent-coding']
  const owned = [{ owner: 'agent-writing', bodies: ['以后叫我宝宝'] }, { owner: 'agent-coding', bodies: ['代码评审搭档'] }]
  assert.deepEqual(assertRenderedOwnerBodies({ memories, groups: owned, agentIds }), { groups: 2, checked: 2 })
  // M07 hands ALREADY normalized memories to the helper, so normalization must be idempotent.
  const normalized = memories.map(normalizeMemory)
  assert.deepEqual(assertRenderedOwnerBodies({ memories: normalized, groups: owned, agentIds }), { groups: 2, checked: 2 },
    'M07 passes memory.list rows already mapped through normalizeMemory; the body must survive')
  assert.deepEqual(normalized.map(row => row.body), ['以后叫我宝宝', '代码评审搭档', '已遗忘'], 'normalizeMemory keeps a body it already normalized')
  assert.equal(normalizeMemory(normalizeMemory({ id: 'x', scope_kind: 'hearth', lifecycle_status: 'active', current_body: 'b' })).body, 'b')
  // The page may key the group either by agent id or by the agent: prefix.
  assert.deepEqual(assertRenderedOwnerBodies({ memories, groups: [{ owner: 'agent:agent-writing', bodies: ['以后叫我宝宝'] }, owned[1]], agentIds }), { groups: 2, checked: 2 })
  // Ownership swap: the writing body rendered under the coding group is a foreign entry.
  const swapped = [{ owner: 'agent-writing', bodies: ['代码评审搭档'] }, { owner: 'agent-coding', bodies: ['以后叫我宝宝'] }]
  assert.throws(() => assertRenderedOwnerBodies({ memories, groups: swapped, agentIds }), /foreign-body/)
  // A memory that vanished from its owner's rendered group is a failure, not a filtered-away row.
  assert.throws(() => assertRenderedOwnerBodies({ memories, groups: [{ owner: 'agent-writing', bodies: [] }, owned[1]], agentIds }), /owner-body-count/)
  // A forgotten body is never part of the contract.
  assert.throws(() => assertRenderedOwnerBodies({ memories, groups: [{ owner: 'agent-writing', bodies: ['以后叫我宝宝', '已遗忘'] }, owned[1]], agentIds }), /foreign-body/)
})

test('M07 accepts only the real removal contract: accepted + reconciliation completed', () => {
  const group = { threadId: 'camp-1' }
  const leaving = { agentId: 'agent-coding' }
  const preview = { membershipGeneration: 3, membershipVersion: 1, removable: true }
  // The exact shape application.rs:12325 returns for camps.members.remove: execution.result of
  // the landed membership cutover (collaboration.rs:2076-2091, landed test :9468/:9472).
  const payload = { threadId: 'camp-1', agentId: 'agent-coding', membershipStatus: 'left', changed: true,
    membershipVersion: 2, membershipGeneration: 4, cancelRequestedRunCount: 0, cancelledDeliveryCount: 0,
    releasedTaskCount: 0, nextDefaultLeadAgentId: 'agent-writing', reconciliationId: 'membership-reconciliation-1',
    reconciliationStatus: 'completed' }
  const accepted = { status: 'accepted', code: 'camp.member_removed', payload }
  assert.deepEqual(assertRemovalCommandAccepted({ removed: accepted, preview, leaving, group }), payload)
  // "applied" was the wrong expectation: this command commits Accepted, so a green may come
  // from the real contract only, never from "any non-throwing success".
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, status: 'applied' }, preview, leaving, group }), /did not answer accepted/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { status: 'rejected', code: 'camp.membership_generation_conflict',
    payload: { message: 'Thread membership changed before this command was applied', currentMembershipGeneration: 9 } },
  preview, leaving, group }), /did not answer accepted/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { code: 'camp.member_removed', payload }, preview, leaving, group }), /did not answer accepted/)
  assert.throws(() => assertRemovalCommandAccepted({}), /the leaving assistant is required/)
  // An incomplete or missing reconciliation is a failure, not a pass.
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, reconciliationStatus: 'reconciling' } }, preview, leaving, group }), /reconciliation did not complete/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, reconciliationStatus: undefined } }, preview, leaving, group }), /reconciliation did not complete/)
  // The answer must be this command, for this assistant, with the membership really changed.
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, code: 'camp.member_added' }, preview, leaving, group }), /another result code/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, threadId: 'camp-2' } }, preview, leaving, group }), /another group/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, agentId: 'agent-writing' } }, preview, leaving, group }), /another assistant/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, membershipStatus: 'active' } }, preview, leaving, group }), /record the membership as left/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, changed: false } }, preview, leaving, group }), /no membership change/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, reconciliationId: '' } }, preview, leaving, group }), /no reconciliation id/)
  // The previewed generation/version is CASed by the cutover, so both must really advance.
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, membershipGeneration: 3 } }, preview, leaving, group }), /advance the membership generation/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: { ...accepted, payload: { ...payload, membershipVersion: 1 } }, preview, leaving, group }), /advance the membership version/)
  assert.throws(() => assertRemovalCommandAccepted({ removed: accepted, leaving, group }), /did not expose the membership generation/)
})

test('M07 proves the dissolution from the read model: left row kept, one active, history and owners intact', () => {
  const leaving = { agentId: 'agent-coding' }
  const before = {
    thread: { id: 'camp-1', activationState: 'active' },
    members: [{ agentId: 'agent-writing', membershipStatus: 'active' }, { agentId: 'agent-coding', membershipStatus: 'active' }],
    messages: [{ id: 'msg-1', body: '今天下午三点开会。' }, { id: 'msg-2', body: '今天几点开会？' }],
    membershipReconciliations: []
  }
  const after = {
    thread: { id: 'camp-1', activationState: 'active' },
    members: [{ agentId: 'agent-writing', membershipStatus: 'active' }, { agentId: 'agent-coding', membershipStatus: 'left' }],
    messages: [{ id: 'msg-1', body: '今天下午三点开会。' }, { id: 'msg-2', body: '今天几点开会？' }, { id: 'msg-3', body: '@编程助手 今天几点开会？' }],
    membershipReconciliations: []
  }
  const memoriesBefore = [
    { id: 'w1', lifecycle: 'active', scope: 'companion', companionAgentId: 'agent-writing', body: '以后叫我宝宝' },
    { id: 'c1', lifecycle: 'active', scope: 'companion', companionAgentId: 'agent-coding', body: '代码评审搭档' }
  ]
  const settled = values => assertRemovalSettled({ before, after, leaving, memoriesBefore, memoriesAfter: memoriesBefore, ...values })
  assert.deepEqual(assertRemovalSettled({ before, after, leaving, memoriesBefore, memoriesAfter: memoriesBefore }),
    { activeBefore: ['agent-writing', 'agent-coding'], activeAfter: ['agent-writing'], retainedMessages: 2, memoryRows: 2 })
  // A removal that leaves the leaving assistant active is not a dissolution, even when the
  // command itself answered accepted: the post-state is asserted separately.
  assert.throws(() => settled({ after: { ...after, members: before.members } }), /still an active group member/)
  // The group must keep exactly one active member so M11's historical evidence survives.
  assert.throws(() => settled({ after: { ...after, members: [{ agentId: 'agent-coding', membershipStatus: 'left' }] } }), /keep exactly 1 active assistant/)
  assert.throws(() => settled({ after: { ...after, members: [...after.members, { agentId: 'agent-main', membershipStatus: 'active' }] } }), /keep exactly 1 active assistant/)
  // Deleting the membership row or using another status loses the retained relation.
  assert.throws(() => settled({ after: { ...after, members: [after.members[0]] } }), /membership row disappeared/)
  assert.throws(() => settled({ after: { ...after, members: [after.members[0], { agentId: 'agent-coding', membershipStatus: 'removed' }] } }), /not recorded as left/)
  // A reconciliation that is still running for the leaving assistant is not settled.
  assert.throws(() => settled({ after: { ...after, membershipReconciliations: [{ id: 'recon-1', agentId: 'agent-coding', status: 'reconciling', targetRunCount: 1, settledRunCount: 0 }] } }), /pending membership reconciliation/)
  // The Thread and its already recorded conversation are retained, not recreated or emptied.
  assert.throws(() => settled({ after: { ...after, thread: { id: 'camp-9', activationState: 'active' } } }), /replaced the group/)
  assert.throws(() => settled({ after: { ...after, thread: { id: 'camp-1', activationState: 'pending' } } }), /activation state/)
  assert.throws(() => settled({ after: { ...after, messages: after.messages.filter(message => message.id !== 'msg-1') } }), /dropped group messages/)
  assert.throws(() => settled({ after: { ...after, messages: [] } }), /dropped group messages/)
  // Retained history is the original text: the same ids with a rewritten body are not the
  // history the user asked to keep.
  assert.throws(() => settled({ after: { ...after, messages: after.messages.map(message => message.id === 'msg-1' ? { ...message, body: '今天下午四点开会。' } : message) } }),
    /rewrote retained group message bodies: msg-1/)
  // Dissolving the sharing must not move a body to the other assistant or rewrite it.
  assert.throws(() => settled({ memoriesAfter: [{ ...memoriesBefore[0], companionAgentId: 'agent-coding' }, memoriesBefore[1]] }), /moved memory w1 to another owner/)
  assert.throws(() => settled({ memoriesAfter: [{ ...memoriesBefore[0], body: '以后叫我宝宝（改过）' }, memoriesBefore[1]] }), /changed memory w1/)
  assert.throws(() => settled({ memoriesAfter: [memoriesBefore[1]] }), /lost memory w1/)
  // The pre-state must be the two-assistant group the case is about.
  assert.throws(() => assertRemovalSettled({ before, after, leaving: { agentId: 'agent-main' }, memoriesBefore, memoriesAfter: memoriesBefore }), /not an active group member/)
  // The one-active criterion is hard-pinned: an extra expectedActiveAfter argument is not a
  // supported escape hatch, so two active members after the removal still fail.
  const twoActive = { ...after, members: [...after.members, { agentId: 'agent-main', membershipStatus: 'active' }] }
  assert.throws(() => assertRemovalSettled({ before, after: twoActive, leaving, memoriesBefore, memoriesAfter: memoriesBefore, expectedActiveAfter: 2 }),
    /keep exactly 1 active assistant/)
})

test('the M09 assignment target is the memory that answers the configured question', () => {
  const memories = [
    { id: 'unrelated', lifecycle: 'active', scope: 'hearth', body: '周报模板放在共享盘' },
    { id: 'answers', lifecycle: 'active', scope: 'relationship', direction: 'mutual', body: '默认城市是莫斯科' },
    { id: 'owned', lifecycle: 'active', scope: 'companion', companionAgentId: 'a1', body: '默认城市是莫斯科' },
    { id: 'forgotten', lifecycle: 'forgotten', scope: 'hearth', body: '默认城市是莫斯科' }
  ]
  assert.equal(selectAssignTarget({ memories, expect: '莫斯科' }).id, 'answers',
    'an unassigned row that answers the expected text wins over an arbitrary unassigned row')
  assert.equal(selectAssignTarget({ memories, expect: '莫斯科', memoryId: 'unrelated' }).id, 'unrelated',
    'an explicit memoryId pins the row')
  assert.equal(selectAssignTarget({ memories, expect: '没有这条' }), null,
    'a configured answer no legacy row carries is reported, never replaced by an arbitrary row')
  assert.equal(selectAssignTarget({ memories, expect: '' }), null, 'no expected text and no id picks nothing')
  assert.equal(selectAssignTarget({ memories, expect: '莫斯科', memoryId: 'owned' }), null, 'an owned or forgotten row is never assignable')
  assert.equal(selectAssignTarget({ memories: [], expect: '莫斯科' }), null)
})

