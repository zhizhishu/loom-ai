// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { useExecutionWindow } from '../useExecutionWindow'
import { describe, expect, it, vi } from 'vitest'
import { loomLatestCandidate, type NavigationSnapshot, type NavigationThreadItem, type MissionRecord, type ThreadSnapshot } from '@contracts'
import type { AgentProfile, ArtifactSelection, ConversationItem, WorkBundle, WorkItem } from './types'
import { searchWorkspace, type WorkspaceSearchResults } from './workspace-search'
import { conversationItems } from './service'
import { chatThinkingByRun, thinkingEntryKey, type ChatThinkingEntry } from './thinking-projection'
import { applyMaskedThoughtDelta, mergeLiveThinking, mergeUtf8OffsetText, preserveLiveTruncation,
  snapshotLiveThinking, snapshotThinkingByRun, toolEvidenceRevision, type LiveThinkingUpdate } from './useLoomData'

// Frozen pre-index algorithms (not calls to the implementation under comparison).
const utf8Encoder = new TextEncoder()
const normalize = (value: string): string => value.normalize('NFKC').toLocaleLowerCase().trim()
/** One query spelling for workspace results and destination hits, so a term
 *  splits and normalizes identically in both search surfaces. */
function workspaceSearchTerms(query: string): string[] {
  return normalize(query).split(/\s+/).filter(Boolean)
}
function unique<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter(item => { const id = key(item); if (seen.has(id)) return false; seen.add(id); return true })
}

/** Search only the current Host's read projections; opening a result never starts work.
 *  助手结果直接使用传入的名册；会话、工作与成果不受影响。 */
function naiveSearch(
  query: string, conversations: readonly ConversationItem[], agents: readonly AgentProfile[],
  bundles: readonly WorkBundle[], limit = 8
): WorkspaceSearchResults {
  const terms = workspaceSearchTerms(query)
  const matches = (...values: (string | null | undefined)[]): boolean => {
    const text = normalize(values.filter(Boolean).join(' '))
    return terms.every(term => text.includes(term))
  }
  const foundConversations = unique(conversations.filter(item =>
    item.threadId !== null && matches(item.title, item.subtitle)), item => item.id)
  const assistants = unique(agents.filter(agent =>
    !agent.removedAt && agent.presence !== 'removed' && matches(agent.displayName)), agent => agent.agentId)
  const work = unique(bundles.flatMap(bundle => bundle.tasks.filter(task =>
    matches(task.title, task.description, bundle.mission.title)).map(task => ({
      task, mission: bundle.mission, candidate: loomLatestCandidate(task.taskId, bundle.candidates)
    }))), item => item.task.taskId)
  const artifacts = unique(bundles.flatMap(bundle => bundle.artifacts.filter(artifact =>
    matches(artifact.relativePath, bundle.mission.title)).map(artifact => ({
      artifact, bundle,
      candidate: bundle.candidates.find(candidate => candidate.evidenceIds.includes(artifact.artifactId)) ?? null
    }))), item => item.artifact.artifactId)
  const count = Math.max(1, Math.floor(limit))
  return {
    conversations: foundConversations.slice(0, count), assistants: assistants.slice(0, count),
    work: work.slice(0, count), artifacts: artifacts.slice(0, count),
    total: foundConversations.length + assistants.length + work.length + artifacts.length
  }
}

function navigationThreads(navigation: NavigationSnapshot): NavigationThreadItem[] {
  const seen = new Set<string>()
  const rows: NavigationThreadItem[] = []
  for (const thread of [
    ...navigation.quickChat.recentThreads,
    ...navigation.projects.flatMap(group => group.recentThreads)
  ]) {
    if (seen.has(thread.id)) continue
    seen.add(thread.id)
    rows.push(thread)
  }
  return rows.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
}

function projectLabel(thread: NavigationThreadItem): string {
  const parts = thread.projectPath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

/**
 * One row per existing Thread; then one row per member that owns no Thread at all.
 * A member row has no Thread, so selecting it stays read-only until an explicit send.
 *
 * 入口行永远按**全量** agents 生成（不因名册投影少行）。
 */
function naiveConversations(
  agents: AgentProfile[],
  navigation: NavigationSnapshot,
  missions: MissionRecord[]
): ConversationItem[] {
  const missionByThreadId = new Map(missions.map(mission => [mission.threadId, mission]))
  const rows = navigationThreads(navigation)
  const items: ConversationItem[] = rows.map(thread => {
    const mission = missionByThreadId.get(thread.id) ?? null
    // 副标题只留 Core 的原值并标出来源：本地化是渲染期的事（Sidebar），
    // 数据层落一份翻译就等于把当时的界面语言缓存进了会话列表。
    return {
      id: thread.id,
      title: thread.title,
      subtitle: mission?.title ?? thread.defaultLead?.displayName ?? projectLabel(thread),
      subtitleOrigin: mission ? 'mission' : thread.defaultLead ? 'lead-name' : 'none',
      agentId: thread.defaultLead?.agentId ?? mission?.defaultLeadAgentId ?? null,
      threadId: thread.id,
      missionId: mission?.missionId ?? null,
      unread: thread.marker === 'unread_completed',
      updatedAt: thread.lastActivityAt
    }
  })
  // Mission threads may be deliberately absent from ordinary navigation groups.
  // They are still actual conversations and must appear in the unified list.
  const listed = new Set(items.map(item => item.threadId))
  for (const mission of missions) {
    if (listed.has(mission.threadId)) continue
    items.unshift({ id: mission.threadId, title: mission.title,
      subtitle: mission.description || '工作对话', subtitleOrigin: 'mission', agentId: mission.defaultLeadAgentId,
      threadId: mission.threadId, missionId: mission.missionId,
      unread: mission.hasUnread, updatedAt: mission.updatedAt })
    listed.add(mission.threadId)
  }
  const dedicated = new Set(rows.filter(thread => !missionByThreadId.has(thread.id)).flatMap(thread => thread.defaultLead ? [thread.defaultLead.agentId] : []))
  const orphans: ConversationItem[] = agents
    .filter(agent => agent.presence !== 'removed' && agent.removedAt === null && !dedicated.has(agent.agentId))
    .sort((left, right) => left.memberOrder - right.memberOrder || left.agentId.localeCompare(right.agentId))
    .map(agent => ({
      id: `agent:${agent.agentId}`,
      title: agent.displayName,
      subtitle: agent.teamRole,
      subtitleOrigin: 'lead-role',
      agentId: agent.agentId,
      threadId: null,
      missionId: null,
      unread: false,
      updatedAt: null
    }))
  return [...items, ...orphans]
}

function naiveMerge(
  byRun: ReadonlyMap<string, readonly ChatThinkingEntry[]>,
  updates: readonly LiveThinkingUpdate[],
  runningRunIds: ReadonlySet<string>
): Map<string, ChatThinkingEntry[]> {
  const merged = new Map<string, ChatThinkingEntry[]>([...byRun].map(([runId, entries]) => [runId, [...entries]]))
  for (const update of updates) {
    if (!runningRunIds.has(update.agentRunId)) continue
    const key = thinkingEntryKey(update.agentRunId, update.executionEpoch, update.itemId)
    const entries = merged.get(update.agentRunId) ?? []
    const at = entries.findIndex(entry => entry.key === key)
    if (at >= 0) {
      const entry = entries[at]
      // Unlike a delta, this is an authorized *whole* snapshot. A longer complete
      // replacement may legitimately disagree with sealed evidence (e.g. masking).
      const mergedText = mergeUtf8OffsetText(entry.text, update.text, 0)
      const divergent = mergedText === entry.text && !entry.text.startsWith(update.text)
      const text = divergent && utf8Encoder.encode(update.text).length >= utf8Encoder.encode(entry.text).length
        ? update.text : mergedText
      const truncated = entry.truncated || update.truncated === true
      if (text !== entry.text || truncated !== entry.truncated) {
        entries[at] = { ...entry, text, truncated, occurredAt: update.updatedAt || entry.occurredAt }
      }
      merged.set(update.agentRunId, entries)
      continue
    }
    const sequence = entries.reduce((max, entry) => Math.max(max, entry.sequence), 0) + 1
    entries.push({
      key, agentRunId: update.agentRunId, executionEpoch: update.executionEpoch, itemId: update.itemId,
      sequence, text: update.text, truncated: update.truncated === true, occurredAt: update.updatedAt
    })
    entries.sort((left, right) => left.sequence - right.sequence || left.key.localeCompare(right.key))
    merged.set(update.agentRunId, entries)
  }
  return merged
}



const THOUGHT_PREVIEW_MASKING = 'credential-redactor+tail-window/v1'

interface OldLiveRow {
  agentRunId: string
  executionEpoch: number
  itemId: string
  text: string
  updatedAt?: string
  truncated?: boolean
}

function liveThinkingRows(snapshot: ThreadSnapshot): OldLiveRow[] {
  const rows: unknown = (snapshot as ThreadSnapshot & { liveThinking?: unknown }).liveThinking
  return Array.isArray(rows) ? rows.filter((row): row is OldLiveRow =>
    row !== null && typeof row === 'object' && typeof row.agentRunId === 'string' &&
    typeof row.itemId === 'string' && typeof row.executionEpoch === 'number' && typeof row.text === 'string'
  ) : []
}

/** Rust's offset counts UTF-8 bytes. Find the corresponding UTF-16 boundary without
 * allocating a byte array for every fragment of this bounded preview. */
function utf8SliceIndex(text: string, offsetBytes: number): number | null {
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) return null
  let bytes = 0
  let index = 0
  while (bytes < offsetBytes && index < text.length) {
    const scalar = text.codePointAt(index)!
    bytes += scalar < 0x80 ? 1 : scalar < 0x800 ? 2 : scalar < 0x10000 ? 3 : 4
    index += scalar < 0x10000 ? 1 : 2
  }
  return bytes === offsetBytes ? index : null
}

/** null means a hole, conflicting overlap, or a non-boundary offset: read rather than guess. */
function contiguousUtf8Text(existing: string, incoming: string, offsetBytes: number): string | null {
  const index = utf8SliceIndex(existing, offsetBytes)
  if (index === null) return null
  if (existing.startsWith(incoming, index)) return existing
  if (index === existing.length) return existing + incoming
  const suffix = existing.slice(index)
  return incoming.startsWith(suffix) ? existing + incoming.slice(suffix.length) : null
}

type DeltaResult = { snapshot: ThreadSnapshot | null; reread: boolean }

/** Only an authenticated, already-masked preview with the current run/epoch can amend
 * a row. A replay may carry a new truncation bit even when it adds no new text. */
function baselineMaskedThoughtDelta(snapshot: ThreadSnapshot | null, params: Record<string, unknown>): DeltaResult {
  const reconcile = { snapshot, reread: true }
  if (!snapshot || params.masked !== true || params.masking !== THOUGHT_PREVIEW_MASKING) return reconcile
  const { agentRunId, executionEpoch, itemId, offset, text } = params
  if (typeof agentRunId !== 'string' || !agentRunId || typeof itemId !== 'string' || !itemId ||
      typeof text !== 'string' || !text || typeof executionEpoch !== 'number' ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return reconcile
  const run = snapshot.agentRuns.find(entry => entry.id === agentRunId)
  if (!run || run.executionEpoch !== executionEpoch) return reconcile
  const rows = liveThinkingRows(snapshot)
  const idx = rows.findIndex(entry =>
    entry.agentRunId === agentRunId && entry.executionEpoch === executionEpoch && entry.itemId === itemId
  )
  const current = rows[idx]
  const before = current?.text ?? ''
  const merged = contiguousUtf8Text(before, text, offset)
  const truncated = current?.truncated === true || params.truncated === true
  const nextText = merged ?? before
  const reread = merged === null
  if (nextText === before && truncated === (current?.truncated === true)) return { snapshot, reread }

  // If only a terminal bit arrived beyond a gap, the empty marker is not rendered;
  // the scoped snapshot read fills the missing text. Never append the unanchored tail.
  const updated = { ...current, agentRunId, executionEpoch, itemId, text: nextText, truncated, updatedAt: new Date().toISOString() }
  if (idx < 0) rows.push(updated)
  else rows[idx] = updated
  return { snapshot: { ...snapshot, liveThinking: rows } as ThreadSnapshot, reread }
}


const seq = <T,>(n: number, fn: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => fn(i))

function searchFixture(n = 1000): WorkBundle {
  return { mission: { missionId: 'm', title: '工坊' },
    tasks: seq(n, i => ({ taskId: 't'+i, title: '任务'+i, description: '报告' })),
    candidates: seq(n, i => ({ taskId: 't'+(i % Math.max(1, n-10)), candidateId: 'c'+i,
      previousCandidateId: null, createdAt: 'T1', evidenceIds: ['a'+(i % 400), 'a'+((i+1) % 400)] })),
    artifacts: seq(400, i => ({ artifactId: 'a'+i, relativePath: 'reports/'+i }))
  } as unknown as WorkBundle
}
function navigationFixture(n = 1000) {
  const rows = seq(n, i => ({ id: 't'+i, title: 'title'+i, projectPath: '/repo/dir',
    lastActivityAt: String(n-i).padStart(6, '0'), marker: i % 2 ? 'unread_completed' : 'read',
    defaultLead: i ? null : { agentId: 'dedicated', displayName: 'D' } }))
  const nav = { quickChat: { recentThreads: rows }, projects: [{ recentThreads: rows.slice(0, 2) }] } as unknown as NavigationSnapshot
  const missions = seq(n, i => ({ threadId: 'm'+i, missionId: 'mission'+i, title: '使命'+i,
    description: i % 2 ? '' : '描述', hasUnread: !i, updatedAt: 'now', defaultLeadAgentId: 'a' })) as MissionRecord[]
  const agents = ['orphan', 'removed', 'dedicated', 'a'].map((agentId, i) => ({
    agentId, displayName: '报告 '+i, removedAt: agentId === 'removed' ? 't' : null,
    presence: agentId === 'removed' ? 'removed' : 'present', teamRole: 'R', memberOrder: 3-i
  })) as AgentProfile[]
  return { rows, nav, missions, agents }
}
type TestRow = LiveThinkingUpdate & { truncated?: boolean }
function snap(rows: TestRow[] = [], runs = 1, evidence: object[] = []): ThreadSnapshot {
  return { thread: { id: 't' }, agentRuns: seq(runs, i => ({ id: 'r'+i, executionEpoch: 2, status: 'running' })),
    liveThinking: rows, executionEvidence: evidence } as unknown as ThreadSnapshot
}
const update = (id: number, text = '字', run = 0): TestRow =>
  ({ agentRunId: 'r'+run, executionEpoch: 2, itemId: 'item'+id, updatedAt: 'T', text })
const event = (row: TestRow, offset = 0) => ({ ...row, offset, masked: true, masking: 'credential-redactor+tail-window/v1' })
const raw = (s: ThreadSnapshot): TestRow[] => (s as unknown as { liveThinking: TestRow[] }).liveThinking
type Patch = ReturnType<typeof event>

// Independent byte-oriented merge oracle: no production indexing or string-offset helper.
function naivePatch(snapshot: ThreadSnapshot, p: Patch): ThreadSnapshot {
  if (!p.masked || p.masking !== 'credential-redactor+tail-window/v1' || !p.text || !p.itemId ||
      !Number.isSafeInteger(p.offset) || p.offset < 0 ||
      !snapshot.agentRuns.some(r => r.id === p.agentRunId && r.executionEpoch === p.executionEpoch)) return snapshot
  const rows = raw(snapshot).slice()
  const i = rows.findIndex(r => r.agentRunId === p.agentRunId && r.executionEpoch === p.executionEpoch && r.itemId === p.itemId)
  const old = rows[i], before = old?.text ?? ''
  const prevBytes = utf8Encoder.encode(before), incoming = utf8Encoder.encode(p.text)
  let text = before
  if (p.offset <= prevBytes.length && (p.offset === prevBytes.length || (prevBytes[p.offset] & 0xc0) !== 0x80)) {
    const overlap = Math.min(prevBytes.length - p.offset, incoming.length)
    if (incoming.subarray(0, overlap).every((b, j) => b === prevBytes[p.offset + j]) && incoming.length > overlap) {
      text += new TextDecoder().decode(incoming.subarray(overlap))
    }
  }
  const truncated = old?.truncated === true || p.truncated === true
  if (text === before && truncated === (old?.truncated === true)) return snapshot
  const row = { ...old, agentRunId: p.agentRunId, executionEpoch: p.executionEpoch, itemId: p.itemId, text, truncated,
    updatedAt: new Date().toISOString() }
  if (i < 0) rows.push(row)
  else rows[i] = row
  return { ...snapshot, liveThinking: rows } as ThreadSnapshot
}

function naiveProjection(snapshot: ThreadSnapshot) {
  const epochs = new Map(snapshot.agentRuns.filter(r => r.status === 'running').map(r => [r.id, r.executionEpoch]))
  const updates = raw(snapshot).filter(r => r.text.trim() && epochs.get(r.agentRunId) === r.executionEpoch)
  return naiveMerge(chatThinkingByRun(snapshot.executionEvidence), updates, new Set(epochs.keys()))
}

describe('Stage 3 frontend: exact pre-optimization projections', () => {
  it('limits storage, not counts; preserves duplicates, fork ties, no-tip cycles and first evidence owner', () => {
    const b = searchFixture()
    const c = b.candidates
    c[1] = { ...c[1], taskId: 't0', previousCandidateId: c[0].candidateId }
    c[2] = { ...c[2], taskId: 't0', previousCandidateId: c[0].candidateId }
    c[3] = { ...c[3], taskId: 'cycle', previousCandidateId: c[4].candidateId }
    c[4] = { ...c[4], taskId: 'cycle', previousCandidateId: c[3].candidateId }
    b.tasks[1] = { ...b.tasks[1], taskId: 'cycle' }
    b.tasks.push(b.tasks[0])
    const { agents } = navigationFixture(3)
    const conversations = conversationItems(agents, navigationFixture(3).nav, [])
    for (const query of ['', '任務', '报告', 'ＲｅｐＯｒｔｓ', '工坊 任务']) {
      for (const limit of [0, 1, 8, 1001, NaN]) {
        const args = [query, conversations.concat(conversations), agents.concat(agents), [b, b], limit] as const
        expect(searchWorkspace(...args)).toEqual(naiveSearch(...args))
      }
    }
  }, 60_000)
  it('counts taskId reads separately from wall time (including counts beyond the visible limit)', () => {
    const b = searchFixture()
    let reads = 0
    b.candidates = b.candidates.map(candidate => ({
      ...candidate, get taskId() { reads++; return candidate.taskId }
    }))
    const before = naiveSearch('', [], [], [b])
    const naiveReads = reads
    reads = 0
    const after = searchWorkspace('', [], [], [b])
    const afterReads = reads
    expect(after).toEqual(before)
    expect(naiveReads).toBeGreaterThanOrEqual(1_000_000)
    expect(afterReads).toBeLessThanOrEqual(1_100)
  })
  it('matches repeated head inserts, first missing mission, last listed mission and orphan ordering', () => {
    const { nav, agents, missions } = navigationFixture()
    missions.push({ ...missions[0], title: 'second missing' }, { ...missions[0], threadId: 't0' },
      { ...missions[0], threadId: 't0', title: 'last listed' })
    expect(conversationItems(agents, nav, missions)).toEqual(naiveConversations(agents, nav, missions))
  })
  it('matches sealed, appended, replayed and late updates without changing inputs', () => {
    const entries = seq(1000, i => update(i, '正文', i % 10))
    const ids = new Set(entries.map(e => e.agentRunId))
    const base = naiveMerge(new Map(), entries.slice(0, 11), ids)
    const updates = [...entries, ...entries.slice().reverse(), { ...entries[0], text: '短', truncated: true }]
    expect(mergeLiveThinking(base, updates, ids)).toEqual(naiveMerge(base, updates, ids))
    expect(mergeLiveThinking(base, updates, new Set())).toEqual(base)
  })
  it('matches each masked patch, including branch reuse, duplicate host keys, holes, UTF-8 and terminal bits', () => {
    const now = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('T')
    try {
      const initial = snap([update(1, 'é'), update(2, '乙', 1), update(1, '重'), update(3, ''),
        update(4, '后')], 2, [{ agentRunId: 'r0', executionEpoch: 2, eventType: 'agent.thought.block',
          payload: { itemId: 'item4', text: '已封口' }, occurredAt: 'S', sequence: 12 }])
      const other = snapshotThinkingByRun(initial).get('r1')
      let a = initial, b = initial
      for (const p of [event(update(1, '🐦'), 2), event(update(3, '插')), event(update(99, '尾'), 5),
        event({ ...update(99, '尾'), truncated: true }, 5), event(update(99, '🚀尾')),
        event(update(1, '坏'), 1), event({ ...update(4, '后'), truncated: true }),
        { ...event(update(4)), executionEpoch: 1 }, { ...event(update(1)), masked: false }]) {
        a = applyMaskedThoughtDelta(a, p)!
        b = naivePatch(b, p)
        expect(raw(a)).toEqual(raw(b))
        expect(snapshotThinkingByRun(a)).toEqual(naiveProjection(b))
        expect(snapshotThinkingByRun(a).get('r1')).toBe(other)
        expect(toolEvidenceRevision(a)).toBe(initial)
      }
      const fork = applyMaskedThoughtDelta(initial, event(update(77, '分支')))!
      expect(raw(fork)).toEqual(raw(naivePatch(initial, event(update(77, '分支')))))
      expect(raw(initial)).toHaveLength(5)
      const authority = preserveLiveTruncation(a, snap([update(99, '权威正文')]))
      expect(snapshotLiveThinking(authority)[0]).toMatchObject({ text: '权威正文', truncated: true })
      expect(toolEvidenceRevision(authority)).not.toBe(initial)
    } finally { now.mockRestore() }
  })
  it('uses 100 authoritative seals and terminal status instead of replaying stale live rows', () => {
    const evidence: object[] = []
    let s = snap()
    for (let i = 0; i < 1000; i++) {
      s = applyMaskedThoughtDelta(s, event(update(i, '预览')))!
      if (i % 10 !== 9) continue
      evidence.push({ agentRunId: 'r0', executionEpoch: 2, eventType: 'agent.thought.block',
        payload: { itemId: 'item'+i, text: '权威封口'+i }, occurredAt: 'sealed', sequence: i + 1 })
      const next = preserveLiveTruncation(s, snap([], 1, [...evidence]))
      expect(toolEvidenceRevision(next)).not.toBe(toolEvidenceRevision(s))
      expect(snapshotThinkingByRun(next)).toEqual(naiveProjection(next))
      s = next
    }
    const terminal = snap([update(999,'不应覆盖封口的正文')], 1, evidence)
    terminal.agentRuns[0] = { ...terminal.agentRuns[0], status: 'succeeded' }
    expect(snapshotThinkingByRun(terminal)).toEqual(chatThinkingByRun(terminal.executionEvidence))
    expect(snapshotThinkingByRun(terminal).get('r0')).toHaveLength(100)
  })
  it('advances the tail-read dependency on authority reads, never on 1000 contiguous masked text changes', () => {
    let snapshot = snap()
    const first = toolEvidenceRevision(snapshot)
    let tokenChanges = 0, prior = first
    for (let i = 0; i < 1000; i++) {
      snapshot = applyMaskedThoughtDelta(snapshot, event(update(i)))!
      const token = toolEvidenceRevision(snapshot)
      if (token !== prior) tokenChanges++
      prior = token
    }
    expect(tokenChanges).toBe(0)
    expect(snapshotThinkingByRun(snapshot).get('r0')).toHaveLength(1000)
    expect(toolEvidenceRevision(snap())).not.toBe(prior)
  })
})

it('keeps the real tool tail on its current page during thinking and reconciles an otherwise identical authority read', async () => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const request = vi.fn(async (method: string) => {
    const cursor = { schemaVersion: 3, threadId: 't', agentRunId: 'r0', throughSequence: 1, throughChangeSequence: 1, hasMore: false }
    if (method === 'agentRunExecution.page') return { ...cursor, requestedBeforeSequence: null, requestedAfterSequence: null,
      nextBeforeSequence: null, nextAfterSequence: null, blocks: [], activeBlocks: [] }
    if (method === 'agentRunExecution.changes') return { ...cursor, requestedAfterChangeSequence: 1, nextAfterChangeSequence: 1,
      blocks: [], refreshedBlocks: [] }
    if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
    throw Error('unexpected method: '+method)
  })
  const client = { request } as unknown as ThreadClient
  function Tail({ snapshot }: { snapshot: ThreadSnapshot }) {
    const run = snapshot.agentRuns[0]
    useExecutionWindow(true, snapshot.thread.id, run, toolEvidenceRevision(snapshot), run.executionEvidenceChangeSequence, true)
    return null
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const render = async (snapshot: ThreadSnapshot) => {
    await act(async () => { root.render(createElement(ThreadClientProvider, { client, children: createElement(Tail, { snapshot }) })) })
  }
  const settle = async (ms: number) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) }) }
  try {
    let current = snap()
    await render(current)
    await settle(80)
    expect(request.mock.calls.map(c => c[0]).filter(m => m.startsWith('agentRunExecution.'))).toEqual(['agentRunExecution.page'])
    for (let i = 0; i < 8; i++) {
      current = applyMaskedThoughtDelta(current, event(update(i)))!
      await render(current)
    }
    await settle(360)
    expect(request.mock.calls.map(c => c[0]).filter(m => m.startsWith('agentRunExecution.'))).toEqual(['agentRunExecution.page'])
    await render(snap())
    await settle(360)
    expect(request.mock.calls.map(c => c[0]).filter(m => m.startsWith('agentRunExecution.'))).toContain('agentRunExecution.changes')
  } finally { await act(async () => { root.unmount() }); host.remove() }
})

// Director/Linux opt-in: LOOM_FRONTEND_BENCH=1 vitest run <this file>.
// Paired, uninstrumented, same inputs; source-operation estimates aren't measurements.
const timing = process.env.LOOM_FRONTEND_BENCH === '1' ? it : it.skip
function compare(label: string, before: () => unknown, after: () => unknown) {
  for (let i = 0; i < 10; i++) { before(); after() }
  const old: number[] = [], next: number[] = []
  const record = (fn: () => unknown, samples: number[]) => {
    const t = performance.now()
    fn()
    samples.push((performance.now() - t) * 1e6)
  }
  for (let i = 0; i < 100; i++) {
    if (i % 2) { record(after, next); record(before, old) }
    else { record(before, old); record(after, next) }
  }
  const report = (samples: number[]) => {
    samples.sort((a,b) => a-b)
    return { p50_ns: Math.round(samples[49]), p95_ns: Math.round(samples[94]) }
  }
  console.info(JSON.stringify({ label, unit: 'ns', n: 100, before: report(old), after: report(next) }))
}
timing('1000 tasks × 1000 candidates, 400 artifacts; empty open query', () => {
  const b = searchFixture()
  const before = () => naiveSearch('', [], [], [b])
  const after = () => searchWorkspace('', [], [], [b])
  expect(after()).toEqual(before())
  compare('workspace-search-open', before, after)
}, 180_000)
timing('1000 new blocks, 1000 duplicates; one run and ten interleaved runs', () => {
  for (const runs of [1, 10]) {
    const updates = seq(1000, i => update(i, '已遮蔽🐦', i % runs))
    const all = updates.concat(updates)
    const ids = new Set(updates.map(x => x.agentRunId))
    const before = () => naiveMerge(new Map(), all, ids)
    const after = () => mergeLiveThinking(new Map(), all, ids)
    expect(after()).toEqual(before())
    compare('thinking-batch-'+runs, before, after)
  }
}, 180_000)
timing('1000 real masked-delta calls plus one materialized render projection', () => {
  const patches = seq(1000, i => event(update(i, '正文')))
  const before = () => naiveProjection(patches.reduce((s,p) => baselineMaskedThoughtDelta(s,p).snapshot!, snap()))
  const after = () => snapshotThinkingByRun(patches.reduce((s,p) => applyMaskedThoughtDelta(s,p)!, snap()))
  // Timestamp is intentionally wall-clock in both implementations. Fixed only for the parity gate.
  const clock = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('T')
  try { expect(after()).toEqual(before()) } finally { clock.mockRestore() }
  compare('thinking-stream', before, after)
}, 180_000)
timing('1000 listed plus 1000 missing conversations', () => {
  const { nav, agents, missions } = navigationFixture()
  const before = () => naiveConversations(agents, nav, missions)
  const after = () => conversationItems(agents, nav, missions)
  expect(after()).toEqual(before())
  compare('navigation-missing', before, after)
}, 180_000)
