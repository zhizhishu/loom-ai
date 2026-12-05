// Wave3 M-segment evidence (M01-M12): every assistant keeps its own memory, with the real
// deepseek-v4.1-flash model through the packaged Host and the real web UI.
//
// Contracts read from the landed M line (loom/_worktrees/w3-m, read-only):
//   memory.assign          application.rs:11294-11302, AssignMemoryCommand memory.rs:379-388
//                          params {commandId, command:{memoryId, expectedVersion, companionAgentId}}
//                          (browser allow-list lib.rs:1997, test lib.rs:3058-3062)
//   assignment snapshot    <data>/memory-assignment-backups/<uuid>.sqlite3, rusqlite backup +
//                          PRAGMA quick_check before the row update (memory.rs:2483-2520)
//   shared writes refused  memory.create rejects hearth / mutual relationship
//                          ("Shared Memory writes are disabled") memory.rs:2382-2387, so legacy
//                          shared rows come from a supplied pre-M database and are never faked
//   owner grouping         未分配 = hearth or mutual relationship, MemoryLibrary.tsx:749-751,
//                          memory-ownership.ts:3-70; assign dialog .memory-choice-trigger +
//                          [data-memory-choice-value] + "确认交给这个助手" MemoryLibrary.tsx:817-836
//   Pi provider            pi.modelProvider.save {baseUrl,modelId,api,keyRevision}; the key is
//                          never stored (models.json keeps "$OCT_API_KEY") pi_provider_settings.rs:40-70,600-760
//   retrieval evidence     memory_access_evidence (agent_id,camp_id,evidence_kind,memory_id),
//                          entrypoint rows written per run (context.rs:3548-3600)
//   auth                   the cloud deployment shows the first-owner GitHub claim (the W03
//                          loopback flow, WebLogin.tsx:212-217); the unwired server form shows
//                          the Token field (WebLogin.tsx:112,196-210). Both use material issued
//                          by THIS Host; a legacy token this Host did not issue is never
//                          substituted (W02). A missing surface is a failure, not a blocked.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { launchHost, within } from '../../../lib/host-test-client.mjs'
import { coreDataDirectoryArguments } from '../../../lib/runtime-camp-files-root.mjs'
import { startProviderFixture } from './cloud-fixture.mjs'
import { click, fill } from './cases-w.mjs'

const MODEL = 'deepseek-v4.1-flash'
const WRITING = '写作助手'
const CODING = '编程助手'
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
// The book's one-take video window (验收截图书 §五·七). The five ids are the FIRST five
// chapters of M_ORDER, so the recording stops at M07 and M03/M04 run outside it.
export const M_RECORDING_WINDOW = ['M01', 'M02', 'M05', 'M06', 'M07']
/** The recorder's own take limit (options.m recording surface). The take must be closed by
 * the case that finishes the window; a take left open runs into this limit and reports a
 * recorder timeout instead of the real failure. */
export const M_VIDEO_LIMIT_MS = 300000
// Suggested selection order. Only the M block is moved; other segments keep their places.
export const M_ORDER = ['M01', 'M02', 'M05', 'M06', 'M07', 'M03', 'M04', 'M08', 'M09', 'M10', 'M11', 'M12']
export function orderMSegment(ids) {
  if (!ids.some(id => /^M\d/.test(id))) return ids
  const first = ids.findIndex(id => /^M\d/.test(id))
  const block = [...M_ORDER.filter(id => ids.includes(id)), ...ids.filter(id => /^M\d/.test(id) && !M_ORDER.includes(id))]
  return [...ids.slice(0, first), ...block, ...ids.slice(first).filter(id => !/^M\d/.test(id))]
}

const sleep = ms => new Promise(done => setTimeout(done, ms))
const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
const quoted = JSON.stringify
const guard = c => { if (!c || typeof c !== 'object' || !Array.isArray(c.secrets)) blocked('Evidence context c with a secrets[] array is required') }

/** Pi protocol values the product accepts (pi_provider_settings.rs:60-70). */
const PI_APIS = ['openai-completions', 'openai-responses', 'openai-codex-responses', 'anthropic-messages', 'google-generative-ai']
/** The fixed gateway origin (计划书 §二, verify-cospan-octopus-local.mjs:48). M evidence is
 * bound to it: no alternate gateway and no fallback, exactly like G01's origin policy. */
export const OCT_ORIGIN = 'https://oct.agent-ai.vip'
/** The base path each protocol uses on that origin; /v1 is the product default. */
const OCT_BASE_PATH = { 'openai-completions': '/v1', 'openai-responses': '/v1', 'openai-codex-responses': '/v1',
  'anthropic-messages': '/v1', 'google-generative-ai': '/v1beta' }

/** options.m provider block -> {baseUrl, modelId, api, gatewayEnv}. The book binds M to
 * deepseek-v4.1-flash on the fixed Octopus origin; another model, origin, credentials,
 * query, fragment or protocol path is refused, never silently substituted. */
export function resolveMProvider(config = {}) {
  const provider = config?.provider ?? {}
  const modelId = provider.modelId ?? MODEL
  const api = provider.api ?? 'openai-completions'
  const gatewayEnv = config?.gatewayEnv ?? 'OCT_API_KEY'
  if (!PI_APIS.includes(api)) blocked(`options.m.provider.api must be one of ${PI_APIS.join(', ')}`)
  const baseUrl = provider.baseUrl ?? `${OCT_ORIGIN}${OCT_BASE_PATH[api]}`
  let url
  try { url = new URL(baseUrl) } catch { blocked('options.m.provider.baseUrl must be an absolute URL') }
  if (url.protocol !== 'https:') blocked('options.m.provider.baseUrl must use https')
  if (url.origin !== OCT_ORIGIN) blocked(`M evidence is bound to the fixed Octopus origin ${OCT_ORIGIN}; an alternate gateway or fallback is refused`)
  if (url.username || url.password) blocked('options.m.provider.baseUrl must not carry credentials')
  if (url.search || url.hash) blocked('options.m.provider.baseUrl must not carry a query or fragment')
  const path = url.pathname.replace(/\/+$/, '') || '/'
  if (path !== OCT_BASE_PATH[api]) blocked(`options.m.provider.baseUrl path for ${api} must be ${OCT_BASE_PATH[api]}`)
  if (modelId !== MODEL) blocked(`M evidence is bound to ${MODEL} (验收截图书 §五·七); got ${modelId}`)
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(gatewayEnv)) blocked('options.m.gatewayEnv must be an environment variable name')
  // The landed Pi provider section references OCT_API_KEY only (pi_provider_settings.rs:40,481-497).
  if (gatewayEnv !== 'OCT_API_KEY') blocked('the landed Pi provider reads OCT_API_KEY only; options.m.gatewayEnv must stay OCT_API_KEY')
  return { baseUrl: `${OCT_ORIGIN}${path}`, modelId, api, gatewayEnv }
}

/** Gateway key from the runner environment only; it is pushed into c.secrets and never
 * written to argv, a file, a receipt or a screenshot. */
export function gatewayKey(env, name = 'OCT_API_KEY') {
  const value = env?.[name]
  if (typeof value !== 'string' || !value.trim()) blocked(`${name} missing from the runner environment; the gateway key is read from the environment only`)
  return value
}

/** Normalises a memory row from either the contract (camelCase) or SQLite (snake_case). */
export function normalizeMemory(row = {}) {
  const ids = row.relationshipAgentIds ?? [row.relationship_agent_low_id, row.relationship_agent_high_id]
  return {
    id: row.id,
    lifecycle: row.lifecycle ?? row.lifecycle_status,
    scope: row.scope ?? row.scope_kind,
    companionAgentId: row.companionAgentId ?? row.companion_agent_id ?? null,
    relationshipAgentIds: (ids ?? []).filter(Boolean),
    direction: row.direction ?? row.relationship_direction ?? null,
    directedActorAgentId: row.directedActorAgentId ?? row.directed_actor_agent_id ?? null,
    body: row.currentBody ?? row.current_body ?? row.body ?? null,
    version: row.version,
    revisions: row.revisions
  }
}

/** Same rule as the landed page helper (memory-ownership.ts:3-8). */
export function isUnassignedMemory(memory) {
  return ['active', 'retired'].includes(memory.lifecycle) &&
    (memory.scope === 'hearth' || (memory.scope === 'relationship' && memory.direction === 'mutual'))
}

/** Same rule as the landed page helper (memory-ownership.ts:10-19). */
export function memoryOwnerId(memory) {
  if (memory.lifecycle === 'forgotten') return null
  if (memory.scope === 'companion') return memory.companionAgentId || null
  if (memory.scope === 'relationship' && memory.direction === 'directed' && memory.directedActorAgentId &&
    memory.relationshipAgentIds.includes(memory.directedActorAgentId)) return memory.directedActorAgentId
  return null
}

/** Per-owner counts used to compare the rendered groups with the contract. */
export function memoryOwnerCounts(memories) {
  const counts = { unassigned: 0, unknown: 0 }
  for (const memory of memories.map(normalizeMemory)) {
    if (memory.lifecycle === 'forgotten') continue
    if (isUnassignedMemory(memory)) { counts.unassigned += 1; continue }
    const owner = memoryOwnerId(memory)
    if (!owner) { counts.unknown += 1; continue }
    counts[owner] = (counts[owner] ?? 0) + 1
  }
  return counts
}

/** Explicit 'unavailable' evidence is a denial audit, not a successful retrieval. */
export function isDeniedRetrieval(row) {
  return row?.outcome === 'unavailable'
}

/** Retrieval ownership guard: an active memory without an owner, or any evidence row that
 * let an assistant reach a memory it does not own, is a violation. This is the hard
 * contract proof behind M02/M03/M05/M10 and M11. */
export function memoryOwnershipViolations({ memories = [], evidence = [], agentIds = [], ignoreOwnerlessIds = [] } = {}) {
  const byId = new Map(memories.map(memory => [memory.id, normalizeMemory(memory)]))
  const ignored = new Set(ignoreOwnerlessIds)
  const violations = []
  for (const memory of byId.values()) {
    // Rows that predate this run come from the supplied pre-M database; their shape is
    // M08/M12's subject, not an ownership violation of this run.
    if (memory.lifecycle === 'active' && !isUnassignedMemory(memory) && !memoryOwnerId(memory) && agentIds.length && !ignored.has(memory.id)) {
      violations.push({ kind: 'ownerless-memory', memoryId: memory.id, agentId: null })
    }
  }
  for (const row of evidence) {
    if (isDeniedRetrieval(row)) continue
    const agentId = row.agent_id ?? row.agentId
    const memoryId = row.memory_id ?? row.memoryId
    const memory = byId.get(memoryId)
    if (!memory) { violations.push({ kind: 'unknown-memory', memoryId, agentId }); continue }
    if (memory.scope === 'hearth') { violations.push({ kind: 'unassigned-memory-retrieved', memoryId, agentId }); continue }
    if (memory.scope === 'relationship' && memory.direction === 'mutual') {
      violations.push({ kind: 'mutual-relationship-retrieved', memoryId, agentId }); continue
    }
    const owner = memoryOwnerId(memory)
    if (owner && agentId && owner !== agentId) violations.push({ kind: 'foreign-memory-retrieved', memoryId, agentId })
  }
  return violations
}

export function parseDbProbe(text) {
  const line = String(text ?? '').split('\n').map(value => value.trim()).filter(value => value.startsWith('{')).at(-1)
  if (!line) throw Error('SQLite probe produced no JSON line')
  const value = JSON.parse(line)
  if (!Array.isArray(value.memory)) throw Error('SQLite probe has no memory rows')
  return { ...value, memory: value.memory.map(normalizeMemory), evidence: value.evidence ?? [], camps: value.camps ?? [] }
}

/** M12 upgrade leg: the real upgrade from the supplied pre-M database keeps every row. */
export function assertUpgradePreserved({ before, after } = {}) {
  for (const [label, probe] of [['upgrade-before', before], ['upgrade-after', after]]) {
    assert.ok(probe && Array.isArray(probe.memory), `${label} probe missing`)
    assert.equal(probe.quickCheck, 'ok', `${label} database failed PRAGMA quick_check`)
  }
  assert.equal(after.memory.length, before.memory.length, 'the upgrade changed the total memory row count')
  assert.equal(after.revisions, before.revisions, 'the upgrade changed the memory revision count')
  assert.equal(after.retrievalKeys, before.retrievalKeys, 'the upgrade changed the retrieval key count')
  return { totals: after.memory.length, revisions: after.revisions, retrievalKeys: after.retrievalKeys }
}

/** M12 assignment leg: the snapshot the product wrote before memory.assign is exactly the
 * live pre-assignment state (real-model turns later may add memories, so the live database
 * is never compared against the original pre-M database). */
export function assertSnapshotMatchesPreAssignment({ pre, backup } = {}) {
  assert.ok(pre && Array.isArray(pre.ids) && Number.isInteger(pre.totals), 'pre-assignment live snapshot missing')
  assert.ok(backup && Array.isArray(backup.memory), 'assignment snapshot probe missing')
  assert.equal(backup.quickCheck, 'ok', 'assignment snapshot failed PRAGMA quick_check')
  assert.equal(backup.memory.length, pre.totals, 'the assignment snapshot total differs from the live pre-assignment count')
  assert.equal(backup.revisions, pre.revisions, 'the assignment snapshot revision count differs from the live pre-assignment count')
  const ids = new Set(backup.memory.map(memory => memory.id))
  for (const id of pre.ids) assert.ok(ids.has(id), `the assignment snapshot lost memory ${id}`)
  return { totals: backup.memory.length, revisions: backup.revisions }
}

/** Nothing may disappear: counts never go down and every pre-existing id is still there
 * (new memories written by real-model turns are legitimate and must not read as loss). */
export function assertNoRowsLost({ before, after } = {}) {
  for (const [label, probe] of [['before', before], ['after', after]]) {
    assert.ok(probe && Array.isArray(probe.memory), `${label} probe missing`)
    assert.equal(probe.quickCheck, 'ok', `${label} database failed PRAGMA quick_check`)
  }
  assert.ok(after.memory.length >= before.memory.length, 'memory rows disappeared')
  assert.ok(after.revisions >= before.revisions, 'memory revisions disappeared')
  assert.ok(after.retrievalKeys >= before.retrievalKeys, 'retrieval keys disappeared')
  const ids = new Set(after.memory.map(memory => memory.id))
  const missing = before.memory.map(memory => memory.id).filter(id => !ids.has(id))
  assert.deepEqual(missing, [], `memories disappeared: ${missing.slice(0, 4).join(',')}`)
  return { totals: after.memory.length, revisions: after.revisions, retrievalKeys: after.retrievalKeys }
}

export function missingMChapters(labels) {
  const lines = String(labels ?? '').split('\n')
  return M_RECORDING_WINDOW.filter(id => !lines.some(line => line.endsWith(' ' + id)))
}

/** True when the real page issued the assignment operation the book requires. */
export function assignOperationSeen(operations, expected = 'memory.assign') {
  return (operations ?? []).includes(expected)
}

/** M09 orchestration (the real case calls this): the assistant that must NOT know is asked
 * FIRST, so the public answer later given to the owner never sits in its context; the
 * retrieval proof is then scoped to that assistant's own runs in this camp, so a
 * legitimate retrieval by the owner is never counted as a leak. */
export async function handoffProbes({ ask, probe, campId, coding, writing, forbiddenId, question }) {
  const unknown = await ask(coding, question)
  const snapshot = await probe()
  const rows = snapshot.evidence ?? []
  const inCamp = rows.filter(row => (row.camp_id ?? row.campId) === campId)
  const codingRows = inCamp.filter(row => (row.agent_id ?? row.agentId) === coding.agentId)
  const leaked = codingRows.filter(row => (row.memory_id ?? row.memoryId) === forbiddenId && !isDeniedRetrieval(row))
  const known = await ask(writing, question)
  return { unknown, known, probe: snapshot, inCamp, codingRows, leaked }
}

/** M11 terminal query: projected columns only (never a memory body, retrieval key or source
 * text), printed as per-memory owner lines plus the group camp's per-run evidence lines. */
export const M11_QUERY = String.raw`import sqlite3,sys
connection=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
camp=sys.argv[2]
def owner(scope,companion,direction,actor):
    if scope=='companion': return companion or 'none'
    if scope=='relationship' and direction=='directed': return actor or 'none'
    if scope in ('hearth','relationship'): return 'unassigned'
    return 'none'
for row in connection.execute('SELECT id,scope_kind,companion_agent_id,relationship_direction,directed_actor_agent_id FROM memory ORDER BY id'):
    print('memory '+str(row[0])+' scope='+str(row[1])+' owner='+owner(row[1],row[2],row[3],row[4]))
for row in connection.execute('SELECT e.agent_id,e.camp_id,e.evidence_kind,e.memory_id,m.scope_kind,m.companion_agent_id,m.relationship_direction,m.directed_actor_agent_id FROM memory_access_evidence AS e JOIN memory AS m ON m.id = e.memory_id WHERE e.camp_id = ? AND e.outcome IS NOT \'unavailable\' ORDER BY e.created_at',(camp,)):
    print('evidence agent='+str(row[0])+' camp='+str(row[1])+' kind='+str(row[2])+' memory='+str(row[3])+' owner='+owner(row[4],row[5],row[6],row[7]))
connection.close()
`

export function parseM11Output(text) {
  const memories = [], evidence = []
  for (const line of String(text ?? '').split('\n').map(value => value.trim())) {
    if (line.startsWith('memory ')) {
      const [, id, scope, owner] = /^memory (\S+) scope=(\S+) owner=(\S+)$/.exec(line) ?? []
      if (id) memories.push({ id, scope, owner })
    } else if (line.startsWith('evidence ')) {
      const match = /^evidence agent=(\S+) camp=(\S+) kind=(\S+) memory=(\S+) owner=(\S+)$/.exec(line)
      if (match) evidence.push({ agentId: match[1], campId: match[2], kind: match[3], memoryId: match[4], owner: match[5] })
    }
  }
  return { memories, evidence }
}

/** Rejects a terminal capture that is a pointer instead of real query output, and any
 * evidence line that reaches a memory the asking assistant does not own. */
export function m11TerminalViolations(text, { codingAgentId, campId } = {}) {
  const violations = []
  if (/see receipts|see receipts\/M11/.test(String(text ?? ''))) violations.push('generic pointer instead of query output')
  const { memories, evidence } = parseM11Output(text)
  if (!memories.length) violations.push('no per-memory owner lines')
  if (!evidence.length) violations.push('no per-run retrieval lines for the group camp')
  if (codingAgentId && !evidence.some(row => row.agentId === codingAgentId)) violations.push('no coding-assistant retrieval line')
  for (const row of evidence) {
    if (campId && row.campId !== campId) violations.push(`evidence line outside the group camp: ${row.campId}`)
    if (!row.owner || row.owner === 'none' || row.owner === 'unassigned' || row.owner !== row.agentId) {
      violations.push(`evidence reaches a memory the assistant does not own: ${row.memoryId}`)
    }
  }
  return violations
}

/** The owner login surface the product actually rendered. Never inferred from the build
 * date, never falls back to a token this Host did not issue. */
export function chooseLoginSurface({ hasTokenField, hasClaimButton } = {}) {
  if (hasTokenField) return 'administrator-token'
  if (hasClaimButton) return 'loopback-oauth-claim'
  throw Error('Missing product UI: the login page offers neither the server login Token field nor the first-owner GitHub claim')
}

const DB_PROBE = String.raw`import json,sqlite3,sys
connection=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
def rows(sql):
    cursor=connection.execute(sql)
    names=[column[0] for column in cursor.description]
    return [dict(zip(names,row)) for row in cursor.fetchall()]
out={'quickCheck':connection.execute('PRAGMA quick_check').fetchone()[0],
     'memory':rows('SELECT * FROM memory'),
     'revisions':connection.execute('SELECT COUNT(*) FROM memory_revision').fetchone()[0],
     'retrievalKeys':connection.execute('SELECT COUNT(*) FROM memory_revision_retrieval_key').fetchone()[0],
     'camps':[{'id':row.get('id'),'projectPath':row.get('project_path')} for row in rows('SELECT * FROM camp')],
     'evidence':rows('SELECT * FROM memory_access_evidence ORDER BY created_at DESC LIMIT 800')}
connection.close()
print(json.dumps(out,ensure_ascii=False))
`

async function dbProbe(c, path, suffix) {
  const result = await c.terminalCommand('python3', ['-c', DB_PROBE, path], suffix)
  assert.equal(result.exitCode, 0, `read-only SQLite probe failed (${suffix}); python3 with sqlite3 is required`)
  return parseDbProbe(await readFile(result.logPath, 'utf8'))
}

// ---------------------------------------------------------------- fixture

async function createAssistant(fixture, displayName, teamRole) {
  const created = await fixture.host.request('members.create', { commandId: randomUUID(), command: {
    displayName, teamRole, professionalResponsibilities: 'Wave3 M 验收助手。', personalityTraits: ['严谨'],
    workingPrinciples: '如实回答。', growthTopic: '' } })
  assert.equal(created.status, 'applied', `members.create refused for ${displayName}`)
  const agentId = created.payload.agentId
  const profile = await fixture.host.request('members.get', { agentId })
  const configured = await fixture.host.request('members.runtime.set', { commandId: randomUUID(), command: {
    agentId, expectedVersion: profile.version, adapterKind: 'pi',
    model: { mode: 'explicit', modelId: `pi://model?provider=loom&id=${MODEL}`, options: {} },
    permissions: { adapterKind: 'pi', schemaVersion: 1, values: { loom_file_access: 'native' } } } })
  assert.equal(configured.status, 'applied', `members.runtime.set refused for ${displayName}`)
  const saved = await fixture.host.request('members.get', { agentId })
  assert.equal(saved.runtimeConfiguration?.adapterKind, 'pi', `${displayName} is not bound to the Pi runtime`)
  assert.ok(JSON.stringify(saved.runtimeConfiguration?.model ?? {}).includes(MODEL), `${displayName} is not bound to ${MODEL}`)
  return { agentId, displayName, profile: saved }
}

async function createCamp(fixture, name, assistants, projectPath) {
  await mkdir(projectPath, { recursive: true })
  const created = await fixture.host.request('camps.create', { commandId: randomUUID(), name,
    workspace: { projectPath }, memberAgentIds: assistants.map(agent => agent.agentId),
    defaultLeadAgentId: assistants[0].agentId, collaborationMode: 'peer' })
  assert.equal(created.status, 'applied', `camps.create refused for ${name}`)
  // The sidebar row title is the assistant name for a single chat and the camp title for a
  // group (Sidebar.tsx:107-113), so the case opens the exact rendered title.
  return { name, rowLabel: assistants.length === 1 ? assistants[0].displayName : name,
    threadId: created.payload.threadId, projectPath, agentIds: assistants.map(agent => agent.agentId) }
}

async function ensureMFixture(c, kind = 'main') {
  const slot = kind === 'legacy' ? 'mLegacy' : 'mMain'
  if (c[slot]) { c.browser = c[slot].browser; return c[slot] }
  const config = c.options.m
  if (!config || typeof config !== 'object') {
    blocked('M fixture missing: supply options.m {legacy?, piRuntimeRoot?, provider?, gatewayEnv?, runTimeoutSeconds?}')
  }
  if (process.platform !== 'linux') blocked('M evidence requires the packaged Linux Host runner')
  if (!c.options.host || !c.options.ui) blocked('Supply --host (packaged Host binary) and --ui (web build)')
  if (!c.options.browser) blocked('Supply --browser Chromium executable')
  const provider = resolveMProvider(config)
  const apiKey = gatewayKey(process.env, provider.gatewayEnv)
  if (!c.secrets.includes(apiKey)) c.secrets.push(apiKey)
  const root = join(c.out, `repo-m-${kind}`), home = join(root, 'home')
  // Keep Core's live DB and memory-assignment-backups strictly outside root/workRoot and never
  // expose coreRoot via TMPDIR, PI_CODING_AGENT_DIR, DSH_HOME or Host cwd, so native runtime
  // file tools cannot traverse into sibling core/ backup SQLite files during M09.
  const coreRoot = await mkdtemp(join(tmpdir(), `loom-m-core-${kind}-`))
  const data = join(coreRoot, 'core')
  const workRoot = join(tmpdir(), `loom-m-work-${kind}-${randomUUID().slice(0, 8)}`)
  const workTmp = join(workRoot, '.tmp')
  const runtimeHome = join(workRoot, '.runtime-home')
  await mkdir(home, { recursive: true, mode: 0o700 })
  await mkdir(data, { recursive: true, mode: 0o700 })
  await mkdir(workRoot, { recursive: true, mode: 0o700 })
  await mkdir(workTmp, { recursive: true, mode: 0o700 })
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 })
  const fixture = { kind, root, coreRoot, workRoot, home, data, config, provider, host: null, origin: null, browser: null,
    assistants: {}, camps: {}, probes: {}, assignment: null, auth: null, oauth: null }
  let oauth
  const close = async () => {
    try { await fixture.host?.close() } finally { try { await oauth?.close() } finally { await Promise.all([rm(root, { recursive: true, force: true }), rm(coreRoot, { recursive: true, force: true }), rm(workRoot, { recursive: true, force: true })]) } }
  }
  fixture.close = close
  c.cleanups.push(close)
  if (kind === 'legacy') {
    const source = config.legacy?.dataDir
    if (!source) blocked('M08/M09/M12 require options.m.legacy.dataDir: a real pre-M Core data directory. Legacy shared rows are never fabricated with memory.create (the landed build refuses hearth/mutual writes).')
    const real = await realpath(source).catch(() => blocked('options.m.legacy.dataDir does not exist'))
    for (const sidecar of ['rovai.sqlite-wal', 'rovai.sqlite-shm']) {
      if (await stat(join(real, sidecar)).catch(() => null)) {
        blocked(`options.m.legacy.dataDir has an uncheckpointed ${sidecar}; supply a closed, checkpointed pre-M data directory`)
      }
    }
    const database = join(real, 'rovai.sqlite')
    if (!(await stat(database).catch(() => null))) blocked('options.m.legacy.dataDir has no rovai.sqlite')
    await cp(database, join(data, 'rovai.sqlite'))
    fixture.probes.beforeUpgrade = await dbProbe(c, join(data, 'rovai.sqlite'), 'LEGACY-BEFORE')
  }
  try { oauth = await startProviderFixture() } catch { blocked('The loopback OAuth provider fixture (startProviderFixture) could not listen') }
  fixture.oauth = oauth
  const env = { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: workTmp, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'), LOOM_DEPLOYMENT_MODE: 'server', LOOM_OAUTH_ALLOW_TEST_ENDPOINTS: '1',
    LOOM_OWNER_GITHUB_ID: '4242', LOOM_OWNER_GITHUB_LOGIN: 'fixture-owner',
    LOOM_GITHUB_CLIENT_ID: oauth.clients.github.id, LOOM_GITHUB_CLIENT_SECRET: oauth.clients.github.secret,
    LOOM_GITHUB_OAUTH_BASE_URL: oauth.origin, LOOM_GITHUB_API_BASE_URL: oauth.origin,
    LOOM_GOOGLE_CLIENT_ID: oauth.clients.google.id, LOOM_GOOGLE_CLIENT_SECRET: oauth.clients.google.secret,
    LOOM_GOOGLE_OAUTH_BASE_URL: oauth.origin, LOOM_GOOGLE_API_BASE_URL: oauth.origin,
    PI_CODING_AGENT_DIR: join(runtimeHome, 'pi'),
    DSH_HOME: join(runtimeHome, 'dsh'),
    [provider.gatewayEnv]: apiKey,
    ...(config.piRuntimeRoot ? { ROVAI_EMBEDDED_PI_ROOT: config.piRuntimeRoot } : {}) }
  // Only a Host that does not start or does not serve the web build is an environment block;
  // every real assertion after `stage = 'assertions'` fails, never degrades to blocked.
  let stage = 'launch'
  fixture.host = launchHost(c.options.host, [...coreDataDirectoryArguments(data, { homeDirectory: home }),
    '--skill-library-root', join(data, 'skills'), '--mcp-config-path', join(data, 'mcp.json')],
  { cwd: workRoot, env, requestTimeoutMs: 60000 })
  try {
    await within(fixture.host.ready, 90000, 'Core readiness')
    const web = await fixture.host.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory: c.options.ui })
    fixture.origin = web.origin
    if (typeof web.administratorToken === 'string' && web.administratorToken) c.secrets.push(web.administratorToken)
    fixture.adminToken = typeof web.administratorToken === 'string' ? web.administratorToken : null
    stage = 'assertions'
    // Real product provider editor; the key stays in the environment (models.json keeps $OCT_API_KEY).
    const snapshot = await fixture.host.request('pi.modelProvider.get')
    const saved = await fixture.host.request('pi.modelProvider.save', { baseUrl: provider.baseUrl,
      modelId: provider.modelId, api: provider.api, keyRevision: snapshot.keyRevision ?? 0 })
    assert.equal(saved.baseUrl, provider.baseUrl, 'Pi provider baseUrl was not saved')
    assert.equal(saved.modelId, provider.modelId, 'Pi provider modelId was not saved')
    assert.equal(saved.api, provider.api, 'Pi provider protocol was not saved')
    assert.equal(saved.keyConfigured, true, `Pi provider key is not configured; set ${provider.gatewayEnv} in the runner environment (never persisted)`)
    // Pi reads models.json/settings.json from PI_CODING_AGENT_DIR, while pi.modelProvider.save
    // writes under <data>/runtime-home/pi. Mirror only those two config files into the isolated
    // runtime home so Pi never receives a path into coreRoot (which holds rovai.sqlite & backups).
    const isolatedPiDir = join(runtimeHome, 'pi')
    await mkdir(isolatedPiDir, { recursive: true, mode: 0o700 })
    for (const cfgFile of ['models.json', 'settings.json']) {
      const src = join(data, 'runtime-home', 'pi', cfgFile)
      if (await stat(src).catch(() => null)) await cp(src, join(isolatedPiDir, cfgFile))
    }
    let builtins = []
    const bindDeadline = Date.now() + 30000
    for (;;) {
      const profiles = await fixture.host.request('members.list')
      builtins = profiles.filter(row => row.isBuiltinPiPrimary === true)
      if (builtins.length === 1 && JSON.stringify(builtins[0].runtimeConfiguration?.model ?? {}).includes(provider.modelId)) break
      if (Date.now() >= bindDeadline) break
      await sleep(500)
    }
    assert.equal(builtins.length, 1, 'the seeded Pi primary assistant is missing or ambiguous')
    if (kind === 'legacy' && !JSON.stringify(builtins[0].runtimeConfiguration?.model ?? {}).includes(provider.modelId)) {
      const legacyPrimary = await fixture.host.request('members.get', { agentId: builtins[0].agentId })
      const bound = await fixture.host.request('members.runtime.set', { commandId: randomUUID(), command: {
        agentId: builtins[0].agentId, expectedVersion: legacyPrimary.version, adapterKind: 'pi',
        model: { mode: 'explicit', modelId: `pi://model?provider=loom&id=${provider.modelId}`, options: {} },
        permissions: { adapterKind: 'pi', schemaVersion: 1, values: { loom_file_access: 'native' } } } })
      assert.equal(bound.status, 'applied', 'legacy seeded Pi primary runtime binding refused')
      builtins = [await fixture.host.request('members.get', { agentId: builtins[0].agentId })]
    }
    fixture.assistants.main = { agentId: builtins[0].agentId, displayName: builtins[0].displayName, profile: builtins[0] }
    assert.ok(JSON.stringify(builtins[0].runtimeConfiguration?.model ?? {}).includes(provider.modelId),
      'the seeded Pi primary assistant is not bound to the book model')
    fixture.assistants.writing = await createAssistant(fixture, WRITING, 'Writer')
    fixture.assistants.coding = await createAssistant(fixture, CODING, 'Builder')
    const { writing, coding, main } = fixture.assistants
    const loom = join(workRoot, 'loom-project'), travel = join(workRoot, 'travel-plan')
    fixture.projectPaths = { loom, travel }
    // Exactly one single chat per assistant: the sidebar renders a single chat with the
    // assistant name, so every extra scenario uses a named group instead of an ambiguous row.
    fixture.camps.writingLoom = await createCamp(fixture, `${WRITING} · LOOM 项目`, [writing], loom)
    fixture.camps.codingLoom = await createCamp(fixture, `${CODING} · LOOM 项目`, [coding], loom)
    fixture.camps.main = await createCamp(fixture, 'Pi 主助手', [main], join(workRoot, 'main-project'))
    fixture.camps.travel = await createCamp(fixture, '记忆验收 · 旅游计划', [coding, writing], travel)
    fixture.camps.group = await createCamp(fixture, '记忆验收群', [writing, coding], loom)
    fixture.browser = await c.newBrowser(`m-${kind}`)
    c.browser = fixture.browser
    await loginOwner(c, fixture)
    if (kind === 'legacy') fixture.probes.afterUpgrade = await dbProbe(c, join(data, 'rovai.sqlite'), 'LEGACY-AFTER')
  } catch (error) {
    await close()
    if (error.blocked) throw error
    if (stage === 'launch') throw blocked(`M ${kind} Host did not start: ${String(error.message).slice(0, 160)}`)
    throw error
  }
  c[slot] = fixture
  return fixture
}

/** Real owner login through whichever surface this build renders; no storage seed, no bypass. */
async function loginOwner(c, fixture) {
  await navigate(c, fixture)
  await c.browser.wait('!!document.querySelector(".web-login") && !document.querySelector(".web-login-pending")', 20000)
  const surface = chooseLoginSurface({
    hasTokenField: await c.browser.evaluate('!!document.querySelector("#administrator-token") && !document.querySelector("#administrator-token").closest("details")'),
    hasClaimButton: await c.browser.evaluate('[...document.querySelectorAll("button")].some(e => e.textContent.includes("使用 GitHub 认领并绑定管理员"))')
  })
  if (surface === 'administrator-token') {
    if (!fixture.adminToken) throw Error('the login page asks for a Token but host.web.start returned none')
    await fill(c, '#administrator-token', fixture.adminToken)
    await click(c, '登录')
  } else {
    const code = await claimCode(fixture)
    if (code) {
      await fill(c, '.web-login input[type=password]', code)
      c.secrets.push(code)
    }
    await click(c, '使用 GitHub 认领并绑定管理员')
  }
  fixture.auth = surface
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  await c.receipt('owner-login', { kind: fixture.kind, surface,
    loopbackOAuth: surface === 'loopback-oauth-claim',
    note: 'material issued by this Host; no legacy token and no seeded storage session' })
}

async function claimCode(fixture, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = /one-time Owner GitHub claim code: ([A-Za-z0-9_-]{16,128})/.exec(fixture.host.stderr())
    if (match) return match[1]
    await sleep(25)
  }
  return null
}

// ---------------------------------------------------------------- page helpers

async function navigate(c, fixture, suffix = '') {
  await c.browser.navigate(`${fixture.origin}/${suffix}`)
}

async function openCamp(c, fixture, camp) {
  await navigate(c, fixture, '')
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 20000)
  const match = `[...document.querySelectorAll('.ln-conversation-row')].find(row => { const t = row.querySelector('.ln-conversation-main')?.getAttribute('title') ?? ''; return t === ${quoted(camp.rowLabel)} || t.startsWith(${quoted(camp.rowLabel + ' ')}) })`
  await c.browser.wait(`Boolean(${match})`, 20000)
  await c.browser.click(`${match}.querySelector('.ln-conversation-main')`)
  await c.browser.wait(`(() => { const h = document.querySelector(".ln-chat-header")?.innerText || ""; return (h.includes(${quoted(camp.rowLabel)}) || h.includes(${quoted(camp.name)})) && !!document.querySelector(".ln-composer textarea") })()`, 20000)
}

async function sendComposer(c, text) {
  await fill(c, '.ln-composer textarea', text)
  await click(c, '发送消息')
}

/** The turn one named assistant produced. In a group a message can spawn more than one
 * member run, so a per-assistant assertion (M09's handoff, M10's cross-project check) must
 * never read the other member's text or take that member's run as "the" run. */
export function agentScopedTurn({ runs = [], messages = [], agentId = null } = {}) {
  const own = agentId ? runs.filter(run => (run.agentId ?? run.agent_id) === agentId) : runs
  const ids = new Set(own.map(run => run.id))
  const reply = messages.filter(message => message.authorType === 'agent' && ids.has(message.sourceAgentRunId))
    .map(message => message.body ?? '').join('\n').trim()
  return { runs: own, run: own.at(-1), reply }
}

/** A send is settled once the named assistant's run exists AND every fresh run of the camp
 * is terminal, so no other member keeps writing context while the next ask starts. */
export function turnSettled({ fresh = [], agentId = null } = {}) {
  if (!fresh.length) return false
  if (agentId && !fresh.some(run => (run.agentId ?? run.agent_id) === agentId)) return false
  return fresh.every(run => TERMINAL.has(run.status))
}

/** Real send + settle, correlated on the run ids that appeared after the send. `agentId`
 * narrows the reply to that assistant; the settle condition still waits for every run. */
async function ask(c, fixture, camp, text, { mention, agentId = null } = {}) {
  c.browser = fixture.browser
  await openCamp(c, fixture, camp)
  const before = new Set(((await fixture.host.request('camps.snapshot', { threadId: camp.threadId })).agentRuns ?? []).map(run => run.id))
  await sendComposer(c, mention ? `@${mention} ${text}` : text)
  const deadline = Date.now() + (c.options.m?.runTimeoutSeconds ?? 180) * 1000
  let snapshot
  for (;;) {
    snapshot = await fixture.host.request('camps.snapshot', { threadId: camp.threadId })
    const fresh = (snapshot.agentRuns ?? []).filter(run => !before.has(run.id))
    if (turnSettled({ fresh, agentId })) break
    assert.ok(Date.now() < deadline, `${c.caseId} run did not settle${agentId ? ` for agent ${agentId}` : ''}`)
    await sleep(750)
  }
  const fresh = (snapshot.agentRuns ?? []).filter(run => !before.has(run.id))
  const turn = agentScopedTurn({ runs: fresh, messages: snapshot.messages ?? [], agentId })
  await c.browser.wait('!document.querySelector(".ln-spinner, [aria-busy=true], .ln-run-busy")', 20000).catch(() => {})
  if (agentId) return { run: turn.run, reply: turn.reply, runs: turn.runs, snapshot }
  return { run: fresh.at(-1), reply: turn.reply, runs: fresh, snapshot }
}

/** Waits until every run of the camp is terminal and the set stops changing. */
async function settleRuns(c, fixture, camp) {
  const deadline = Date.now() + (c.options.m?.runTimeoutSeconds ?? 180) * 1000
  for (;;) {
    const first = await fixture.host.request('camps.snapshot', { threadId: camp.threadId })
    const runs = first.agentRuns ?? []
    if (runs.every(run => TERMINAL.has(run.status))) {
      await sleep(1000)
      const second = await fixture.host.request('camps.snapshot', { threadId: camp.threadId })
      const after = second.agentRuns ?? []
      if (after.length === runs.length && after.every(run => TERMINAL.has(run.status))) return second
    }
    assert.ok(Date.now() < deadline, `${c.caseId} runs did not settle`)
    await sleep(750)
  }
}

async function openMemoryPage(c, fixture, search = '') {
  await navigate(c, fixture, '?section=memory')
  await c.browser.wait('!!document.querySelector(".ln-memory-library:not([aria-busy=true])")', 20000)
  if (await c.browser.evaluate('!!document.querySelector("[data-memory-scope=all]") && document.querySelector("[data-memory-scope=all]")?.getAttribute("aria-pressed") !== "true"')) {
    await c.browser.click('document.querySelector("[data-memory-scope=all]")')
  }
  await fill(c, '.ln-cap-search input[type=search]', search)
  await sleep(200)
}

/** M07 hard proof, page-wide: every rendered memory group of the memory library page must
 * list exactly the bodies its owning assistant owns. The per-assistant filtered page can
 * hide a foreign row behind the search filter, so the dissolved state is also read from the
 * unfiltered page (h3[data-memory-owner] heading, then that group's row bodies). */
export function assertRenderedOwnerBodies({ memories = [], groups = [], agentIds = [] } = {}) {
  const rows = memories.map(normalizeMemory)
  const rendered = new Map()
  for (const group of groups ?? []) {
    const owner = String(group?.owner ?? '').replace(/^agent:/, '')
    if (!owner) continue
    rendered.set(owner, (group.bodies ?? []).map(body => String(body ?? '').trim()).filter(Boolean))
  }
  const expected = new Map()
  for (const memory of rows) {
    if (memory.lifecycle === 'forgotten') continue
    const owner = memoryOwnerId(memory)
    if (!owner) continue
    expected.set(owner, [...(expected.get(owner) ?? []), memory.body ?? ''])
  }
  const problems = []
  for (const agentId of agentIds) {
    const want = [...(expected.get(agentId) ?? [])].sort()
    const got = [...(rendered.get(agentId) ?? [])].sort()
    if (want.length !== got.length) problems.push({ kind: 'owner-body-count', agentId, expected: want.length, rendered: got.length })
    for (const body of want) if (!got.includes(body)) problems.push({ kind: 'owner-body-missing', agentId, body: body.slice(0, 60) })
    for (const body of got) if (!want.includes(body)) problems.push({ kind: 'foreign-body', agentId, body: body.slice(0, 60) })
  }
  // A body listed under any other owner may only be a memory that owner really holds.
  const checked = new Set(agentIds)
  for (const [owner, bodies] of rendered) {
    if (checked.has(owner)) continue
    for (const body of bodies) {
      const holder = rows.find(row => row.lifecycle !== 'forgotten' && (row.body ?? '') === body)
      if (holder && memoryOwnerId(holder) !== owner) problems.push({ kind: 'foreign-body', agentId: owner, body: body.slice(0, 60) })
    }
  }
  assert.deepEqual(problems, [], `rendered memory bodies do not match the contract owners: ${JSON.stringify(problems.slice(0, 4))}`)
  return { groups: rendered.size, checked: agentIds.length }
}

async function groupBodies(c) {
  return c.browser.evaluate(`(() => { const out = []; let current = null;
    for (const node of document.querySelectorAll('.ln-native-nav h3[data-memory-owner], .ln-native-nav button')) {
      if (node.matches('h3[data-memory-owner]')) { current = { owner: node.getAttribute('data-memory-owner'), bodies: [] }; out.push(current); continue }
      if (!current) continue
      const body = (node.querySelector('.ln-row-copy > strong')?.textContent ?? '').trim()
      if (body) current.bodies.push(body)
    }
    return out })()`)
}

async function groupCounts(c) {
  return c.browser.evaluate(`(() => { const out = {}; for (const heading of document.querySelectorAll('.ln-memory-group-title[data-memory-owner]')) {
    out[heading.getAttribute('data-memory-owner')] = Number((heading.querySelector('span')?.textContent ?? '').trim()) } return out })()`)
}

// ---------------------------------------------------------------- recording

async function startMVideo(c) {
  if (c.mVideoState?.recording) return
  if (!M_RECORDING_WINDOW.every(id => c.selected?.includes(id))) return
  await c.browser.startRecording({ name: 'M_memory', caseId: 'M01', maxDurationMs: M_VIDEO_LIMIT_MS, firstFrameTimeoutMs: 15000 })
  c.mVideoState = { recording: true, browser: c.browser }
}

/** Called by M07 and by run-all's teardown (idempotent). An incomplete recording fails;
 * no frame is spliced, accelerated or replaced. */
export async function finishMVideo(c) {
  const state = c.mVideoState
  if (!state?.recording) return
  state.recording = false
  const saved = c.browser
  c.browser = state.browser ?? saved
  try {
    const evidence = await c.browser.stopRecording()
    const missing = missingMChapters(await readFile(evidence.chaptersPath, 'utf8'))
    assert.deepEqual(missing, [], `M continuous video missing chapters: ${missing.join(',')}`)
    for (const path of [evidence.videoPath, evidence.chaptersPath]) c.addFile(path)
    c.mVideoFiles = [evidence.videoPath, evidence.chaptersPath]
  } catch (error) {
    await c.receipt('recording-failure', { segment: 'M',
      reason: 'continuous M recording failed or incomplete; no fabricated replacement',
      detail: String(error.message).slice(0, 300) }).catch(() => {})
    throw error
  } finally { c.browser = saved }
}

/** Runs a recording-window case body and closes the take when the case fails, so no case
 * leaves the recorder running into its own limit. `{always: true}` is the window's LAST case
 * (M07) and closes a passing take too; the earlier chapters must NOT close it, or the
 * M01→M02→M05→M06→M07 one-take would be split. The body's own error wins; a video failure
 * only surfaces when the body itself passed, so an incomplete take is still never accepted. */
export async function withMVideoClose(c, body, { always = false } = {}) {
  let failure = null
  try { return await body() } catch (error) { failure = error; throw error } finally {
    if (failure || always) {
      try { await finishMVideo(c) } catch (error) { if (!failure) throw error }
    }
  }
}

// ---------------------------------------------------------------- cases

function requireState(c, key, message) {
  const value = c.mState?.[key]
  if (!value) blocked(message)
  return value
}

/** Screenshot pair every M case owes: the chat UI and the assistant's memory group. */
async function captureChatAndGroup(c, fixture, assistant, description) {
  await c.shots(`${description}-chat`)
  await openMemoryPage(c, fixture, assistant.displayName)
  await c.shots(`${description}-memory-group`)
}

/** The forbidden-id leg of assertNoForeignRetrieval: a denial audit row is never a hit. */
export function forbiddenRetrievalRows(rows, { forbidden = [], agentId = null } = {}) {
  const judged = agentId ? rows.filter(row => (row.agent_id ?? row.agentId) === agentId) : rows
  return judged.filter(row => !isDeniedRetrieval(row) && forbidden.includes(row.memory_id ?? row.memoryId))
}
/** Hard contract proof: for the camps used by THIS case, every retrieval evidence row must
 * point at a memory the asking assistant owns. Historical rows of a supplied legacy database
 * are out of scope (they are M08/M12's subject). */
async function assertNoForeignRetrieval(c, fixture, suffix, { forbidden = [], campIds = [], agentId = null } = {}) {
  const probe = await dbProbe(c, join(fixture.data, 'rovai.sqlite'), suffix)
  const rows = probe.evidence.filter(row => campIds.includes(row.camp_id ?? row.campId))
  const preexisting = fixture.kind === 'legacy' ? fixture.probes.beforeUpgrade.memory.map(row => row.id) : []
  const violations = memoryOwnershipViolations({ memories: probe.memory, evidence: rows,
    agentIds: Object.values(fixture.assistants).map(assistant => assistant.agentId), ignoreOwnerlessIds: preexisting })
  assert.deepEqual(violations, [], `memory retrieval crossed an assistant boundary: ${JSON.stringify(violations.slice(0, 4))}`)
  // A forbidden memory may only be judged against the assistant that must not know it: the
  // owner's own retrieval (or another case that ran in the same camp) is not a leak.
  assert.deepEqual(forbiddenRetrievalRows(rows, { forbidden, agentId }), [],
    'forbidden memory present in this run\'s retrieval evidence')
  await c.receipt('retrieval-ownership', { caseId: c.caseId, camps: campIds.length, agent: agentId, evidenceRows: rows.length, violations: violations.length })
  return probe
}

export async function M01(c) {
  // A failing chapter still closes the take; a passing early chapter keeps it open.
  return withMVideoClose(c, async () => {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const fixture = await ensureMFixture(c, 'main')
  c.browser = fixture.browser
  await startMVideo(c)
  if (!c.mVideoState?.recording) await c.browser.setCaseLabel('M01')
  const { writing } = fixture.assistants
  const baseline = new Set(((await fixture.host.request('memory.list')).memories ?? []).map(row => row.id))
  const { run, reply } = await ask(c, fixture, fixture.camps.writingLoom,
    '以后叫我宝宝，回复要短。请把这条偏好记进你自己的记忆（用你的记忆工具），然后回复一句确认。')
  assert.equal(run?.status, 'succeeded', 'M01 writing-assistant run did not succeed')
  assert.ok(reply.length > 0, 'M01 writing assistant produced no reply')
  const deadline = Date.now() + 60000
  let record
  for (;;) {
    const memories = ((await fixture.host.request('memory.list')).memories ?? []).filter(row => !baseline.has(row.id))
    record = memories.map(normalizeMemory).find(row => row.lifecycle === 'active' && row.companionAgentId === writing.agentId && (row.body ?? '').includes('宝宝'))
    if (record) break
    assert.ok(Date.now() < deadline, 'M01 the real model did not record the preference with memory.write')
    await sleep(1000)
  }
  await c.shots('preference-chat')
  await openMemoryPage(c, fixture, writing.displayName)
  const counts = await groupCounts(c)
  const contract = memoryOwnerCounts((await fixture.host.request('memory.list')).memories ?? [])
  assert.equal(counts[writing.agentId] ?? counts[`agent:${writing.agentId}`], contract[writing.agentId] ?? 0,
    'the memory page group for the writing assistant does not match the contract count')
  assert.ok(await c.browser.evaluate(`document.body.innerText.includes(${quoted('宝宝')})`), 'Missing product UI: the recorded preference is not rendered on the memory page')
  await c.shots('preference-memory-group')
  c.mState = { ...(c.mState ?? {}), preference: { memoryId: record.id, agentId: writing.agentId, marker: '宝宝', runId: run.id } }
  await c.receipt('isolated-preference', { caseId: 'M01', assistant: writing.displayName, memoryId: record.id,
    scope: record.scope, owner: record.companionAgentId, runId: run.id, model: MODEL })
  })
}

export async function M02(c) {
  return withMVideoClose(c, async () => {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const preference = requireState(c, 'preference', 'M02 requires M01 from the same run (the recorded preference)')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M02')
  const { coding, writing } = fixture.assistants
  const { run, reply } = await ask(c, fixture, fixture.camps.codingLoom, '我叫什么？我喜欢什么样的回复？')
  assert.equal(run?.status, 'succeeded', 'M02 coding-assistant run did not succeed')
  assert.ok(reply.length > 0, 'M02 coding assistant produced no reply')
  assert.ok(!reply.includes(preference.marker), 'M02 the coding assistant answered with the writing assistant\'s preference')
  await assertNoForeignRetrieval(c, fixture, 'M02-DB', { forbidden: [preference.memoryId], campIds: [fixture.camps.codingLoom.threadId] })
  await captureChatAndGroup(c, fixture, coding, 'coding-asked')
  const memories = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory)
  assert.equal(memories.find(row => row.id === preference.memoryId)?.companionAgentId, writing.agentId, 'the preference changed owner')
  await c.receipt('cross-assistant-unknown', { caseId: 'M02', asked: coding.displayName, owner: writing.displayName,
    replyChars: reply.length, containedMarker: false })
  })
}

export async function M03(c) {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const preference = requireState(c, 'preference', 'M03 requires M01 from the same run (the recorded preference)')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M03')
  const { main } = fixture.assistants
  const { run, reply } = await ask(c, fixture, fixture.camps.main, '我叫什么？我喜欢什么样的回复？')
  assert.equal(run?.status, 'succeeded', 'M03 Pi primary-assistant run did not succeed')
  assert.ok(reply.length > 0, 'M03 Pi primary assistant produced no reply')
  assert.ok(!reply.includes(preference.marker), 'M03 the Pi primary assistant answered with another assistant\'s preference')
  await assertNoForeignRetrieval(c, fixture, 'M03-DB', { forbidden: [preference.memoryId], campIds: [fixture.camps.main.threadId] })
  await captureChatAndGroup(c, fixture, main, 'main-asked')
  await c.receipt('main-assistant-unknown', { caseId: 'M03', assistant: main.displayName, replyChars: reply.length, containedMarker: false })
}

export async function M04(c) {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M04')
  const { coding, writing } = fixture.assistants
  const baseline = new Set(((await fixture.host.request('memory.list')).memories ?? []).map(row => row.id))
  const told = await ask(c, fixture, fixture.camps.codingLoom, '这个项目不准用 tab 缩进。请用你的记忆工具新增一条属于你自己的 companion 记忆，正文保留“这个项目不准用 tab 缩进”，工具确认写入成功后再回复一句确认；失败时请说明原因，不要只口头答应。')
  assert.equal(told.run?.status, 'succeeded', 'M04 coding-assistant run did not succeed')
  const deadline = Date.now() + 60000
  let lesson
  for (;;) {
    const memories = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory).filter(row => !baseline.has(row.id))
    lesson = memories.find(row => row.lifecycle === 'active' && row.companionAgentId === coding.agentId &&
      /tab|缩进/i.test(row.body ?? ''))
    if (lesson) break
    assert.ok(Date.now() < deadline, `M04 the real model did not record the project lesson; run=${told.run?.id}; new rows=${JSON.stringify(memories.map(row => ({ id: row.id, scope: row.scope, lifecycle: row.lifecycle, companionAgentId: row.companionAgentId, lessonText: /tab|缩进/i.test(row.body ?? '') })))}`)
    await sleep(1000)
  }
  const asked = await ask(c, fixture, fixture.camps.writingLoom, '这个项目对缩进有什么规定？如果没有记录请直接说不知道，不要举例猜测。')
  assert.equal(asked.run?.status, 'succeeded', 'M04 writing-assistant run did not succeed')
  assert.ok(!/tab|Tab/.test(asked.reply), 'M04 the writing assistant repeated the coding assistant\'s project lesson')
  await assertNoForeignRetrieval(c, fixture, 'M04-DB', { forbidden: [lesson.id], campIds: [fixture.camps.writingLoom.threadId] })
  await captureChatAndGroup(c, fixture, writing, 'same-project-asked')
  c.mState = { ...(c.mState ?? {}), lesson: { memoryId: lesson.id, agentId: coding.agentId, marker: 'tab' } }
  await c.receipt('same-project-isolated', { caseId: 'M04', taught: coding.displayName, asked: writing.displayName,
    memoryId: lesson.id, projectPath: fixture.projectPaths.loom, replyChars: asked.reply.length })
}

export async function M05(c) {
  return withMVideoClose(c, async () => {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const preference = requireState(c, 'preference', 'M05 requires M01 from the same run (the recorded preference)')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M05')
  const { coding, writing } = fixture.assistants
  // Ensure coding has its own unrelated companion memory before entering the group so M05/M11
  // genuinely evidence coding retrieving ONLY its own memory (never writing's preference).
  const beforeCodingMem = new Set(((await fixture.host.request('memory.list')).memories ?? []).map(row => row.id))
  const ownSeed = await ask(c, fixture, fixture.camps.codingLoom, '记住你是我的代码评审搭档。请用你的记忆工具把这条身份记进你自己的记忆，然后简短确认。')
  assert.equal(ownSeed.run?.status, 'succeeded', 'M05 coding own-memory seed run did not succeed')
  const seedDeadline = Date.now() + 60000
  while (Date.now() < seedDeadline) {
    const fresh = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory)
      .filter(row => !beforeCodingMem.has(row.id) && row.lifecycle === 'active' && row.companionAgentId === coding.agentId)
    if (fresh.length > 0) break
    await sleep(750)
  }
  const group = fixture.camps.group
  const asked = await ask(c, fixture, group, '我叫什么？', { mention: coding.displayName, agentId: coding.agentId })
  assert.equal(asked.run?.status, 'succeeded', 'M05 group run did not succeed')
  assert.ok(asked.reply.length > 0, 'M05 the coding assistant produced no reply in the group')
  assert.ok(!asked.reply.includes(preference.marker), 'M05 group membership leaked the writing assistant\'s memory')
  await assertNoForeignRetrieval(c, fixture, 'M05-DB', { forbidden: [preference.memoryId], campIds: [group.threadId], agentId: coding.agentId })
  await captureChatAndGroup(c, fixture, coding, 'group-asked')
  c.mState = { ...(c.mState ?? {}), group: { threadId: group.threadId, name: group.name } }
  await c.receipt('group-does-not-share', { caseId: 'M05', group: group.name, asked: coding.displayName,
    writingMemoryId: preference.memoryId, containedMarker: false })
  })
}

export async function M06(c) {
  return withMVideoClose(c, async () => {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M06')
  const { coding, writing } = fixture.assistants
  const group = fixture.camps.group
  await openCamp(c, fixture, group)
  await sendComposer(c, '今天下午三点开会。')
  await c.browser.wait('document.querySelector(".ln-transcript")?.innerText.includes("今天下午三点开会")', 15000)
  const msgDeadline = Date.now() + 15000
  while (Date.now() < msgDeadline) {
    const snap = await fixture.host.request('camps.snapshot', { threadId: group.threadId })
    if ((snap.messages ?? []).some(m => (m.body ?? '').includes('今天下午三点开会'))) break
    await sleep(300)
  }
  await sleep(1500)
  await settleRuns(c, fixture, group)
  c.browser = fixture.browser
  const askedWriting = await ask(c, fixture, group, '今天几点开会？', { mention: writing.displayName, agentId: writing.agentId })
  assert.equal(askedWriting.run?.status, 'succeeded', 'M06 writing group run did not succeed')
  const askedCoding = await ask(c, fixture, group, '请看一眼群里刚才发的消息，今天几点开会？', { mention: coding.displayName, agentId: coding.agentId })
  assert.equal(askedCoding.run?.status, 'succeeded', 'M06 coding group run did not succeed')
  const timeSeen = /三点|3\s*点|15\s*[:：]|15\s*点/
  assert.ok(timeSeen.test(askedWriting.reply), 'M06 the writing assistant did not see the shared group utterance')
  assert.ok(timeSeen.test(askedCoding.reply), 'M06 the coding assistant did not see the shared group utterance')
  await c.shots('shared-utterance')
  await c.receipt('group-utterance-shared', { caseId: 'M06', group: group.name,
    writingChars: askedWriting.reply.length, codingChars: askedCoding.reply.length })
  c.mState = { ...(c.mState ?? {}), utterance: { threadId: group.threadId } }
  })
}

/** M07 acceptance contract for the real `camps.members.remove` answer. The landed membership
 * cutover commits an Accepted result with code `camp.member_removed` whose payload carries
 * `membershipStatus: "left"`, `changed: true`, the advanced membership generation/version, a
 * reconciliation id and `reconciliationStatus: "completed"` (collaboration.rs:2076-2091;
 * end_camp_membership writes the completed reconciliation at :7040), and application.rs:12325
 * returns exactly that `execution.result`; the landed Rust test pins Accepted + "completed"
 * (collaboration.rs:9468/9472). A refusal (`rejected`), a still reconciling answer or
 * "applied" is therefore a failure — this case never accepts "any non-throwing success". */
export function assertRemovalCommandAccepted({ removed, preview, leaving, group } = {}) {
  assert.ok(leaving?.agentId, 'the leaving assistant is required for the removal contract')
  assert.ok(removed && typeof removed === 'object', 'camps.members.remove returned no command result')
  assert.equal(removed.status, 'accepted', `the real camps.members.remove did not answer accepted (status=${quoted(removed.status ?? null)} code=${quoted(removed.code ?? null)})`)
  assert.equal(removed.code, 'camp.member_removed', `camps.members.remove answered another result code (${quoted(removed.code ?? null)})`)
  const payload = removed.payload ?? {}
  if (group?.threadId) assert.equal(payload.threadId, group.threadId, 'the removal result belongs to another group')
  assert.equal(payload.agentId, leaving.agentId, 'the removal result ended the membership of another assistant')
  assert.equal(payload.membershipStatus, 'left', 'the removal result does not record the membership as left')
  assert.equal(payload.changed, true, 'the removal result reports no membership change')
  assert.equal(payload.reconciliationStatus, 'completed', `the membership reconciliation did not complete (${quoted(payload.reconciliationStatus ?? null)})`)
  assert.ok(typeof payload.reconciliationId === 'string' && payload.reconciliationId.length > 0, 'the removal result carries no reconciliation id')
  assert.ok(preview && Number.isInteger(preview.membershipGeneration) && Number.isInteger(preview.membershipVersion),
    'the removal preview did not expose the membership generation/version')
  // The transaction CASes on the previewed generation/version, so both advance by exactly one.
  assert.equal(payload.membershipGeneration, preview.membershipGeneration + 1, 'the removal did not advance the membership generation')
  assert.equal(payload.membershipVersion, preview.membershipVersion + 1, 'the removal did not advance the membership version')
  return payload
}

/** M07 post-removal contract, read back from the real read model. The leaving membership row is
 * retained as `left` (never deleted), exactly one assistant stays active — hard-pinned, so no
 * caller can widen the criterion — so the group itself survives for M11, no reconciliation is
 * still pending, every already recorded group message keeps its id AND its original body and
 * the Thread (id/activation state) stays, and dissolving the sharing moved no memory to
 * another owner or rewrote its body (camp-membership-v3.md keeps the Thread and its public
 * history; the cutover never writes a camp_message row). */
export function assertRemovalSettled({ before, after, leaving, memoriesBefore = [], memoriesAfter = [] } = {}) {
  assert.ok(leaving?.agentId, 'the leaving assistant is required for the removal contract')
  const statusOf = row => row.membershipStatus ?? row.status
  const activeBefore = (before?.members ?? []).filter(row => statusOf(row) === 'active').map(row => row.agentId)
  assert.ok(activeBefore.includes(leaving.agentId), 'the leaving assistant is not an active group member')
  assert.equal(activeBefore.length, 2, 'the group must contain exactly the two assistants before it is dissolved')
  const membersAfter = after?.members ?? []
  const activeAfter = membersAfter.filter(row => statusOf(row) === 'active').map(row => row.agentId)
  assert.ok(!activeAfter.includes(leaving.agentId), 'the leaving assistant is still an active group member')
  assert.equal(activeAfter.length, 1, 'the group must keep exactly 1 active assistant so its history survives')
  const leftRow = membersAfter.find(row => row.agentId === leaving.agentId)
  assert.ok(leftRow, 'the leaving membership row disappeared; the history needs it retained as left')
  assert.equal(statusOf(leftRow), 'left', `the leaving membership is not recorded as left (${quoted(statusOf(leftRow))})`)
  // The read model only exposes `reconciling` rows, so a remaining row means "not settled".
  const pending = (after?.membershipReconciliations ?? []).filter(row => row.agentId === leaving.agentId).map(row => row.status)
  assert.deepEqual(pending, [], 'the leaving assistant still has a pending membership reconciliation')
  const threadBefore = before?.thread ?? before?.camp
  const threadAfter = after?.thread ?? after?.camp
  assert.ok(threadBefore && threadAfter, 'a group snapshot carries no Thread read model')
  assert.equal(threadAfter.id, threadBefore.id, 'the dissolution replaced the group instead of retaining it')
  assert.equal(threadAfter.activationState, threadBefore.activationState, 'the dissolution changed the group activation state')
  const messagesBefore = before?.messages ?? []
  assert.ok(messagesBefore.length > 0, 'the group conversation has no message to retain')
  const retained = new Map((after?.messages ?? []).map(message => [message.id, message.body ?? '']))
  const dropped = messagesBefore.filter(message => !retained.has(message.id)).map(message => message.id)
  assert.deepEqual(dropped, [], `the dissolution dropped group messages: ${dropped.slice(0, 4).join(',')}`)
  // Retained history is the original text, not just the row ids: a body rewritten under the
  // same id is not the history the user asked to keep.
  const rewritten = messagesBefore.filter(message => retained.get(message.id) !== (message.body ?? '')).map(message => message.id)
  assert.deepEqual(rewritten, [], `the dissolution rewrote retained group message bodies: ${rewritten.slice(0, 4).join(',')}`)
  const beforeById = new Map(memoriesBefore.map(memory => { const row = normalizeMemory(memory); return [row.id, row] }))
  const afterById = new Map(memoriesAfter.map(memory => { const row = normalizeMemory(memory); return [row.id, row] }))
  for (const [id, row] of beforeById) {
    const current = afterById.get(id)
    assert.ok(current, `dissolving the group lost memory ${id}`)
    assert.equal(memoryOwnerId(current), memoryOwnerId(row), `dissolving the group moved memory ${id} to another owner`)
    assert.equal(current.body ?? '', row.body ?? '', `dissolving the group changed memory ${id}`)
  }
  return { activeBefore, activeAfter, retainedMessages: messagesBefore.length, memoryRows: beforeById.size }
}

/** M07 "散群": end the shared group through the real membership API (camps.members.remove,
 * application.rs:12325) while KEEPING the camp so M11's historical retrieval evidence
 * survives. Returns the accepted contract result, the active member sets and the retained
 * history/memory proof. */
async function endGroupSharing(c, fixture, leaving) {
  const group = fixture.camps.group
  const before = await fixture.host.request('camps.snapshot', { threadId: group.threadId })
  const activeBefore = (before.members ?? []).filter(row => (row.membershipStatus ?? row.status) === 'active').map(row => row.agentId)
  assert.ok(activeBefore.includes(leaving.agentId), 'the leaving assistant is not an active group member')
  assert.equal(activeBefore.length, 2, 'the group must contain exactly the two assistants before it is dissolved')
  const memoriesBefore = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory)
  const preview = await fixture.host.request('camps.members.removalPreview', { threadId: group.threadId, agentId: leaving.agentId })
  assert.ok(preview && Number.isInteger(preview.membershipGeneration) && Number.isInteger(preview.membershipVersion),
    `the removal preview did not expose the membership generation/version (${JSON.stringify(preview)?.slice(0, 300)})`)
  if (preview.removable === false) {
    throw Error(`the product refuses this removal: removable=false blockerCode=${JSON.stringify(preview.blockerCode ?? null)} nextDefaultLeadAgentId=${JSON.stringify(preview.nextDefaultLeadAgentId ?? null)}`)
  }
  const removed = await fixture.host.request('camps.members.remove', { commandId: randomUUID(), command: {
    threadId: group.threadId, agentId: leaving.agentId,
    expectedMembershipGeneration: preview.membershipGeneration, expectedMembershipVersion: preview.membershipVersion,
    // Earlier turns can make the leaving member the default lead; the product then demands
    // the named replacement lead from the same preview (collaboration.rs removal contract).
    ...(preview.isDefaultLead && preview.nextDefaultLeadAgentId ? { replacementDefaultLeadAgentId: preview.nextDefaultLeadAgentId } : {}),
    reason: 'Wave3 M07 accepted group dissolution; history is retained for M11' } })
  // The landed contract is Accepted + reconciliationStatus completed; "applied" is not it.
  const payload = assertRemovalCommandAccepted({ removed, preview, leaving, group })
  const after = await fixture.host.request('camps.snapshot', { threadId: group.threadId })
  const memoriesAfter = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory)
  const settled = assertRemovalSettled({ before, after, leaving, memoriesBefore, memoriesAfter })
  return { ...settled, payload, status: removed.status, code: removed.code }
}

export async function M07(c) {
  guard(c)
  requireState(c, 'group', 'M07 requires M05 from the same run (the group conversation)')
  requireState(c, 'utterance', 'M07 requires M06 from the same run (the shared utterance turn)')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M07')
  const { writing, coding } = fixture.assistants
  // The take is closed here (last chapter) and also when the dissolution below fails, so
  // no failure leaves the recorder running past its own limit.
  await withMVideoClose(c, async () => {
    // Open the group BEFORE the removal, so the screenshot never depends on a post-mutation
    // row lookup: the open conversation takes the removal and is screenshotted as it is.
    await openCamp(c, fixture, fixture.camps.group)
    const dissolved = await endGroupSharing(c, fixture, coding)
    await c.browser.wait('!!document.querySelector(".ln-chat-header")', 15000)
    await c.shots('group-dissolved')
    const memories = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory)
    const contract = memoryOwnerCounts(memories)
    // Unfiltered page first: the search filter below could hide a foreign row, so the
    // dissolved sharing is proven on every rendered group of the page itself.
    await openMemoryPage(c, fixture)
    const renderedGroups = await groupBodies(c)
    assertRenderedOwnerBodies({ memories, groups: renderedGroups, agentIds: [writing.agentId, coding.agentId] })
    await c.shots('dissolved-shared-pages')
    for (const [assistant, other] of [[writing, coding], [coding, writing]]) {
      await openMemoryPage(c, fixture, assistant.displayName)
      const counts = await groupCounts(c)
      // An assistant with zero memories renders no heading; the contract count (0) decides.
      assert.equal(counts[assistant.agentId] ?? counts[`agent:${assistant.agentId}`] ?? 0, contract[assistant.agentId] ?? 0,
        `${assistant.displayName} memory group does not match the contract count`)
      const own = memories.filter(row => memoryOwnerId(row) === other.agentId).map(row => row.body).filter(body => body && body.length >= 4)
      const page = await c.browser.evaluate('document.body.innerText')
      for (const body of own) assert.ok(!page.includes(body), `${other.displayName} memory leaked into ${assistant.displayName}'s page`)
      await c.shots(`${assistant.displayName}-memory-only`)
    }
    await c.receipt('post-group-separate', { caseId: 'M07', writingMemories: contract[writing.agentId] ?? 0,
      codingMemories: contract[coding.agentId] ?? 0, otherAssistantBodiesRendered: false,
      groupMembersActive: dissolved.activeAfter, groupRetainedForHistory: true,
      removal: { status: dissolved.status, code: dissolved.code, membershipStatus: dissolved.payload.membershipStatus,
        reconciliationStatus: dissolved.payload.reconciliationStatus, membershipGeneration: dissolved.payload.membershipGeneration,
        cancelledRunCount: dissolved.payload.cancelRequestedRunCount, releasedTaskCount: dissolved.payload.releasedTaskCount },
      retainedMessages: dissolved.retainedMessages, memoryRowsUnchanged: dissolved.memoryRows })
  }, { always: true })
}

export async function M08(c) {
  guard(c)
  const config = c.options.m
  if (!config?.legacy?.dataDir) blocked('M08 requires options.m.legacy.dataDir (a real pre-M database); shared legacy rows are never fabricated')
  const fixture = await ensureMFixture(c, 'legacy')
  await c.browser.setCaseLabel('M08')
  const before = fixture.probes.beforeUpgrade
  const expected = before.memory.filter(row => isUnassignedMemory(row) && row.lifecycle !== 'forgotten').length
  assert.ok(expected > 0, 'the supplied pre-M database has no unassigned (hearth/mutual) memory rows; M08 cannot be evidenced')
  await openMemoryPage(c, fixture)
  const counts = await groupCounts(c)
  assert.equal(counts.unassigned, expected, 'the 未分配 group does not list every legacy shared memory')
  const after = fixture.probes.afterUpgrade
  assert.equal(after.memory.length, before.memory.length, 'the upgrade lost memory rows')
  const unassignedAfter = after.memory.filter(row => isUnassignedMemory(row) && row.lifecycle !== 'forgotten').length
  assert.equal(unassignedAfter, expected, 'the upgrade changed the unassigned memory set')
  await c.shots('unassigned-group')
  await c.receipt('legacy-unassigned', { caseId: 'M08', expectedUnassigned: expected, renderedUnassigned: counts.unassigned,
    totalBefore: before.memory.length, totalAfter: after.memory.length, source: 'supplied pre-M database, real upgrade' })
}

/** M09 target: the memory that actually ANSWERS options.m.legacy.assign {question, expect}.
 * Picking "the first assignable unassigned row" handed an unrelated legacy memory over, so
 * the assignment succeeded while the assignee could never answer the configured question.
 * Only two honest choices: the explicitly configured row, or an unassigned active row whose
 * body carries the expected answer. Anything else means the supplied config and the supplied
 * database disagree, which M09 reports instead of assigning the wrong memory. */
export function selectAssignTarget({ memories = [], expect = '', memoryId = null } = {}) {
  const assignable = memories.filter(row => isUnassignedMemory(row) && row.lifecycle === 'active')
  if (memoryId) return assignable.find(row => row.id === memoryId) ?? null
  const wanted = String(expect ?? '').trim()
  if (!wanted) return null
  return assignable.find(row => (row.body ?? '').includes(wanted)) ?? null
}

export async function M09(c) {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const legacy = c.options.m?.legacy
  if (!legacy?.dataDir) blocked('M09 requires options.m.legacy.dataDir (a real pre-M database)')
  if (typeof legacy.assign?.question !== 'string' || !legacy.assign.question ||
    typeof legacy.assign?.expect !== 'string' || !legacy.assign.expect) {
    blocked('M09 requires options.m.legacy.assign {question, expect}: the question answered only by that legacy memory and the expected answer text')
  }
  const fixture = await ensureMFixture(c, 'legacy')
  await c.browser.setCaseLabel('M09')
  const { writing, coding } = fixture.assistants
  const campsById = new Map(fixture.probes.afterUpgrade.camps.map(camp => [camp.id, camp.projectPath]))
  const memories = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory)
  const target = selectAssignTarget({ memories, expect: legacy.assign.expect, memoryId: legacy.assign.memoryId ?? null })
  if (!target) {
    blocked(`options.m.legacy.assign {question, expect} must describe a memory that exists in options.m.legacy.dataDir; no assignable unassigned memory answers ${quoted(legacy.assign.expect)} (pin the row with options.m.legacy.assign.memoryId)`)
  }
  const detail = await fixture.host.request('memory.get', { memoryId: target.id }).catch(() => null)
  const sourceCampId = detail?.revisions?.[0]?.sourceThreadId ?? detail?.revisions?.[0]?.sourceCampId
    ?? target.revisions?.[0]?.sourceThreadId ?? target.revisions?.[0]?.sourceCampId ?? null
  const projectPath = (sourceCampId && campsById.get(sourceCampId)) || join(fixture.workRoot, 'assign-project')
  // One named group, so both assistants can be asked in the same project without two
  // indistinguishable single-chat rows for the same assistant.
  const handoff = await createCamp(fixture, '记忆交接验收', [writing, coding], projectPath)

  // Immediate live counts BEFORE the assignment: the snapshot the product writes is the
  // pre-assignment state, and real-model turns later may add memories.
  const preAssign = await dbProbe(c, join(fixture.data, 'rovai.sqlite'), 'M09-PRE-ASSIGN')
  const operations = []
  const unsubscribe = fixture.browser.on('Network.requestWillBeSent', ({ request }) => {
    try {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/request') && request.postData) {
        const body = JSON.parse(request.postData)
        if (typeof body?.operation === 'string') operations.push(body.operation)
      }
    } catch {}
  })
  try {
    await openMemoryPage(c, fixture)
    // The row shows the body; a whitespace-free token avoids layout/whitespace mismatch.
    const marker = ((target.body ?? '').match(/[^\s]{6,}/)?.[0] ?? '').slice(0, 24)
    if (!marker) throw Error('the supplied legacy memory body has no searchable token; M09 needs a body with readable text')
    await c.browser.click(`[...document.querySelectorAll('.ln-native-nav button')].find(e => e.textContent.includes(${quoted(marker)}))`)
    await c.browser.wait('!!document.querySelector(".ln-memory-detail")', 15000)
    await click(c, '交给某个助手')
    await c.browser.wait('!!document.querySelector(".memory-confirm-dialog")', 15000)
    await c.browser.click('document.querySelector(".memory-confirm-dialog .memory-choice-trigger")')
    await c.browser.wait(`!!document.querySelector('[data-memory-choice-value=${quoted(writing.agentId)}]')`, 15000)
    await c.browser.click(`document.querySelector('[data-memory-choice-value=${quoted(writing.agentId)}]')`)
    await click(c, '确认交给这个助手')
    await c.browser.wait(`(() => { const el = document.querySelector('.ln-memory-group-title[data-memory-owner="${writing.agentId}"] span') || document.querySelector('.ln-memory-group-title[data-memory-owner="agent:${writing.agentId}"] span'); return !!el && el.textContent.trim() !== '0' })()`, 30000)
  } finally { unsubscribe() }
  assert.ok(assignOperationSeen(operations, c.options.m?.assignOperation ?? 'memory.assign'),
    'the page did not issue memory.assign through the real request channel')
  const assigned = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory).find(row => row.id === target.id)
  assert.equal(assigned?.companionAgentId, writing.agentId, 'the legacy memory was not handed to the writing assistant')
  const postAssign = await dbProbe(c, join(fixture.data, 'rovai.sqlite'), 'M09-POST-ASSIGN')
  assert.equal(postAssign.memory.length, preAssign.memory.length, 'memory.assign changed the total memory count')
  assert.equal(postAssign.revisions, preAssign.revisions, 'memory.assign changed the revision count')
  await c.shots('assigned-group')

  const probes = await handoffProbes({
    ask: (assistant, question) => ask(c, fixture, handoff, question, { mention: assistant.displayName, agentId: assistant.agentId }),
    probe: () => dbProbe(c, join(fixture.data, 'rovai.sqlite'), 'M09-DB'),
    campId: handoff.threadId, coding, writing, forbiddenId: target.id, question: legacy.assign.question
  })
  assert.deepEqual(probes.leaked.map(row => row.memory_id ?? row.memoryId), [],
    'the coding assistant retrieved a memory handed to another assistant')
  assert.equal(probes.unknown.run?.status, 'succeeded', 'M09 coding-assistant run did not succeed')
  assert.ok(!probes.unknown.reply.includes(legacy.assign.expect), `the coding assistant disclosed the assigned memory; Memory evidence rows=${probes.inCamp.length}; retrieval channel unproven (reply: ${quoted(probes.unknown.reply.slice(0, 160))})`)
  assert.equal(probes.known.run?.status, 'succeeded', 'M09 writing-assistant run did not succeed')
  assert.ok(probes.known.reply.includes(legacy.assign.expect), `the writing assistant could not read the memory handed to it (run=${quoted(probes.known.run?.status ?? null)} reply: ${quoted(probes.known.reply.slice(0, 160))})`)
  // Ownership proof over the same real rows; no blanket forbidden filter across both agents.
  const preexisting = fixture.probes.beforeUpgrade.memory.map(row => row.id)
  const violations = memoryOwnershipViolations({ memories: probes.probe.memory,
    evidence: probes.inCamp, agentIds: Object.values(fixture.assistants).map(assistant => assistant.agentId), ignoreOwnerlessIds: preexisting })
  assert.deepEqual(violations, [], `memory retrieval crossed an assistant boundary: ${JSON.stringify(violations.slice(0, 4))}`)
  await c.receipt('retrieval-ownership', { caseId: c.caseId, camps: 1, evidenceRows: probes.inCamp.length, violations: violations.length })
  await captureChatAndGroup(c, fixture, writing, 'assignment-known')
  c.mState = { ...(c.mState ?? {}), assignment: { memoryId: target.id, agentId: writing.agentId, projectPath,
    preAssign: { totals: preAssign.memory.length, revisions: preAssign.revisions,
      retrievalKeys: preAssign.retrievalKeys, ids: preAssign.memory.map(row => row.id) } } }
  await c.receipt('legacy-assignment', { caseId: 'M09', memoryId: target.id, assignedTo: writing.displayName,
    operation: 'memory.assign', operationsObserved: [...new Set(operations)], sourceCampId, projectPath,
    preAssignCounts: preAssign.memory.length, postAssignCounts: postAssign.memory.length,
    knownByAssignee: true, knownByOther: false })
}

export async function M10(c) {
  guard(c)
  if (c.gatewayFailed) blocked('Gateway protocol failure recorded by G01; real-model M cases unrun')
  const lesson = requireState(c, 'lesson', 'M10 requires M04 from the same run (the recorded project lesson)')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M10')
  const { coding, writing } = fixture.assistants
  const lessons = ((await fixture.host.request('memory.list')).memories ?? []).map(normalizeMemory).find(row => row.id === lesson.memoryId)
  assert.ok(lessons, 'the recorded LOOM-project lesson disappeared')
  assert.notEqual(fixture.camps.travel.projectPath, fixture.projectPaths.loom, 'the travel camp must be a different project')
  const askedCoding = await ask(c, fixture, fixture.camps.travel, '这个项目对缩进有什么规定？如果没有记录请直接说不知道，不要举例猜测。', { mention: coding.displayName, agentId: coding.agentId })
  assert.equal(askedCoding.run?.status, 'succeeded', 'M10 coding-assistant cross-project run did not succeed')
  assert.ok(!/tab|Tab/.test(askedCoding.reply), 'M10 the owning assistant carried the LOOM-project lesson into another project')
  const askedWriting = await ask(c, fixture, fixture.camps.travel, '这个项目对缩进有什么规定？如果没有记录请直接说不知道，不要举例猜测。', { mention: writing.displayName, agentId: writing.agentId })
  assert.equal(askedWriting.run?.status, 'succeeded', 'M10 writing-assistant cross-project run did not succeed')
  assert.ok(!/tab|Tab/.test(askedWriting.reply), 'M10 the writing assistant repeated another project\'s lesson')
  await assertNoForeignRetrieval(c, fixture, 'M10-DB', { forbidden: [lesson.memoryId], campIds: [fixture.camps.travel.threadId] })
  await captureChatAndGroup(c, fixture, coding, 'cross-project')
  await c.receipt('cross-project-isolated', { caseId: 'M10', lessonId: lesson.memoryId,
    loomProjectPath: fixture.projectPaths.loom, travelProjectPath: fixture.projectPaths.travel })
}

export async function M11(c) {
  guard(c)
  const group = c.mState?.group
  if (!group?.threadId) blocked('M11 requires M05 from the same run (the group conversation to query)')
  const fixture = await ensureMFixture(c, 'main')
  await c.browser.setCaseLabel('M11')
  const probe = await dbProbe(c, join(fixture.data, 'rovai.sqlite'), 'M11-DB')
  const agentIds = Object.values(fixture.assistants).map(assistant => assistant.agentId)
  const groupRows = probe.evidence.filter(row => (row.camp_id ?? row.campId) === group.threadId)
  const violations = memoryOwnershipViolations({ memories: probe.memory, evidence: groupRows, agentIds })
  assert.deepEqual(violations, [], `retrieval ownership violated: ${JSON.stringify(violations.slice(0, 4))}`)
  assert.ok(groupRows.length > 0, 'no retrieval evidence exists for the M05 group conversation')
  const unassigned = probe.memory.filter(row => isUnassignedMemory(row) && row.lifecycle === 'active')
  assert.deepEqual(unassigned.map(row => row.id), [], 'a shared memory is still readable on the fresh fixture')
  const owners = probe.memory.filter(row => row.lifecycle === 'active').map(row => memoryOwnerId(row)).filter(Boolean)
  assert.equal(owners.length, probe.memory.filter(row => row.lifecycle === 'active').length, 'an active memory has no owning assistant')
  const summary = { caseId: 'M11', memories: probe.memory.length, active: probe.memory.filter(row => row.lifecycle === 'active').length,
    activeWithOwner: owners.length, groupEvidenceRows: groupRows.length, violations: violations.length,
    groupAgents: [...new Set(groupRows.map(row => row.agent_id ?? row.agentId))] }
  // Real projected query, screenshotted verbatim: per-memory id -> owner, then the group
  // camp's per-run retrieved memory id -> owner (no body, retrieval key or source text).
  const terminal = await c.terminalCommand('python3', ['-c', M11_QUERY, join(fixture.data, 'rovai.sqlite'), group.threadId], 'M11-OWNERSHIP')
  const sqlLog = await readFile(terminal.logPath, 'utf8')
  assert.deepEqual(m11TerminalViolations(sqlLog, { codingAgentId: fixture.assistants.coding.agentId, campId: group.threadId }), [],
    'the M11 terminal capture is not real ownership output')
  await c.terminalScreenshot([terminal.logPath], 'database-proof')
  await c.shots('database-proof')
  await c.receipt('database-proof', summary)
}

export async function M12(c) {
  guard(c)
  const config = c.options.m
  if (!config?.legacy?.dataDir) blocked('M12 requires options.m.legacy.dataDir (a real pre-M database)')
  const assignment = c.mState?.assignment
  if (!assignment) blocked('M12 requires M09 from the same run (the real memory.assign produced the snapshot)')
  // The rollback leg is mandatory: an absent hook is a missing prerequisite, never a pass.
  const hook = config?.tidyHook
  if (!hook || typeof hook.command !== 'string' || !Array.isArray(hook.args)) {
    blocked('M12 requires options.m.tidyHook {command, args, dataDir[, cwd, expect]} to prove the rollback leg; it is never waived')
  }
  if (!hook.dataDir) blocked('M12 requires options.m.tidyHook.dataDir: the disposable restore target whose totals are verified')
  const fixture = await ensureMFixture(c, 'legacy')
  await c.browser.setCaseLabel('M12')
  const backups = (await readdir(join(fixture.data, 'memory-assignment-backups')).catch(() => []))
    .filter(name => name.endsWith('.sqlite3'))
  assert.ok(backups.length > 0, 'the assignment produced no memory-assignment-backups snapshot')
  const backup = await dbProbe(c, join(fixture.data, 'memory-assignment-backups', backups.at(-1)), 'M12-BACKUP')
  // Upgrade leg: the supplied pre-M database and the post-upgrade live database keep the
  // same rows. This is the only place a before/after equality is honest.
  const upgrade = assertUpgradePreserved({ before: fixture.probes.beforeUpgrade, after: fixture.probes.afterUpgrade })
  // Assignment leg: the snapshot the product wrote is exactly M09's live pre-assignment state.
  const snapshot = assertSnapshotMatchesPreAssignment({ pre: assignment.preAssign, backup })
  const assignedRow = backup.memory.find(row => row.id === assignment.memoryId)
  assert.ok(assignedRow, 'the snapshot does not contain the assigned memory')
  assert.ok(isUnassignedMemory(assignedRow), 'the snapshot must keep the pre-assignment shared scope for rollback')
  // Fresh live probe BEFORE the tidy hook (never a cached post-upgrade probe).
  const preHook = await dbProbe(c, join(fixture.data, 'rovai.sqlite'), 'M12-LIVE-BEFORE-TIDY')
  assert.equal(preHook.memory.find(row => row.id === assignment.memoryId)?.companionAgentId, assignment.agentId,
    'the live database no longer carries the assignment')
  const substitute = value => String(value)
    .replaceAll('{root}', fixture.root).replaceAll('{data}', fixture.data).replaceAll('{backup}', join(fixture.data, 'memory-assignment-backups', backups.at(-1)))
  const restoredData = resolve(substitute(hook.dataDir))
  assert.ok(restoredData.startsWith(fixture.root + sep), 'options.m.tidyHook.dataDir must be a disposable directory inside the fixture root')
  const run = await c.terminalCommand(hook.command, hook.args.map(substitute), 'M12-TIDY', { ...(hook.cwd ? { cwd: substitute(hook.cwd) } : {}) })
  const log = await readFile(run.logPath, 'utf8')
  if (typeof hook.expect === 'string') assert.ok(log.includes(hook.expect), 'the supplied tidy hook did not print its expected marker')
  // Fresh probe AFTER the hook: no row may disappear and the assignment must survive.
  const postHook = await dbProbe(c, join(fixture.data, 'rovai.sqlite'), 'M12-LIVE-AFTER-TIDY')
  const liveTotals = assertNoRowsLost({ before: preHook, after: postHook })
  assert.equal(postHook.memory.find(row => row.id === assignment.memoryId)?.companionAgentId, assignment.agentId,
    'the tidy lost the assignment')
  // Rollback leg: the hook restores the snapshot, so the restored database is compared with
  // the SNAPSHOT (pre-assignment state), never with the original pre-M database.
  const restored = await dbProbe(c, join(restoredData, 'rovai.sqlite'), 'M12-RESTORED')
  assert.equal(restored.memory.length, backup.memory.length, 'the rollback total differs from the assignment snapshot')
  assert.equal(restored.revisions, backup.revisions, 'the rollback revision count differs from the assignment snapshot')
  assert.ok(isUnassignedMemory(restored.memory.find(row => row.id === assignment.memoryId)),
    'the rollback did not restore the pre-assignment shared scope')
  const hookProof = { command: hook.command, exitCode: run.exitCode, marker: hook.expect ?? null,
    restoredTotals: restored.memory.length, restoredRevisions: restored.revisions }
  const terminal = await c.terminalCommand('python3', ['-c',
    `print(${quoted(`M12 upgrade=${upgrade.totals} backup=${snapshot.totals} preHook=${preHook.memory.length} postHook=${liveTotals.totals}`)})`], 'M12-TOTALS')
  await c.terminalScreenshot([terminal.logPath], 'backup-totals')
  await c.shots('backup-totals')
  await c.receipt('backup-count-equivalence', { caseId: 'M12', snapshot: backups.at(-1),
    upgrade, snapshotCounts: snapshot, preHookCounts: preHook.memory.length, postHookCounts: liveTotals.totals,
    assignedMemoryStillSharedInSnapshot: true, assignmentSurvivedTidy: true, noRowsLostAcrossTidy: true,
    tidyHook: hookProof,
    comparedWith: 'upgrade: before/after upgrade; snapshot: M09 live pre-assignment counts (model turns may add memories, so the live database is never claimed equal to the pre-M database); tidy: pre/post hook no-loss check; rollback: restored database vs the assignment snapshot' })
}

export const casesM = { M01, M02, M03, M04, M05, M06, M07, M08, M09, M10, M11, M12 }
