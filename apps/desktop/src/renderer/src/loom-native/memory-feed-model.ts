import type { AgentProfile, HearthReviewItem, MemoryKind, MemoryRecord, StoredCommandResult } from '@contracts'
import { kindLabel as defaultKindLabel, shortId } from '../memory-presentation'
import { isUnassignedMemory, memoryOwnerId, memoryOwnershipGroups } from './memory-ownership'

export type MemoryOwnerFilter = 'all' | `agent:${string}` | 'unassigned' | 'unknown'
export type MemoryLifecycleFilter = 'all' | 'active' | 'retired'

export interface MemoryOwnerPill {
  key: MemoryOwnerFilter
  agentId: string | null
  label: string
  count: number
  isBuiltinPiPrimary?: boolean
  agent?: AgentProfile
}

function ownerKey(memory: MemoryRecord): MemoryOwnerFilter {
  if (isUnassignedMemory(memory)) return 'unassigned'
  const id = memoryOwnerId(memory)
  return id ? `agent:${id}` : 'unknown'
}

function agentLabels(agents: readonly AgentProfile[]): Map<string, string> {
  const names = new Map<string, number>()
  for (const { displayName } of agents) names.set(displayName, (names.get(displayName) ?? 0) + 1)
  return new Map(agents.map(({ agentId, displayName }) => [
    agentId, (names.get(displayName) ?? 0) > 1 ? `${displayName} (${agentId})` : displayName
  ]))
}

export function buildMemoryOwnerPills(
  memories: readonly MemoryRecord[],
  agents: readonly AgentProfile[],
  labels: { all: string; unassigned: string; unknown: string; fallbackAgent?: (id: string) => string }
): MemoryOwnerPill[] {
  const groups = memoryOwnershipGroups([...memories], [...agents])
  const counts = new Map(groups.map(group => [group.key, group.memories.length]))
  const names = agentLabels(agents)
  const pills: MemoryOwnerPill[] = [{
    key: 'all', agentId: null, label: labels.all, count: groups.reduce((n, group) => n + group.memories.length, 0)
  }]
  for (const agent of agents) {
    const key = `agent:${agent.agentId}` as const
    pills.push({ key, agentId: agent.agentId, agent, label: names.get(agent.agentId)!, count: counts.get(key) ?? 0,
      isBuiltinPiPrimary: Boolean(agent.isBuiltinPiPrimary) })
  }
  const unassignedCount = counts.get('unassigned') ?? 0
  if (unassignedCount) pills.push({ key: 'unassigned', agentId: null, label: labels.unassigned, count: unassignedCount })
  for (const group of groups) {
    if (group.agentId && !names.has(group.agentId) && group.memories.length) {
      pills.push({ key: `agent:${group.agentId}`, agentId: group.agentId, count: group.memories.length,
        label: labels.fallbackAgent?.(group.agentId) ?? shortId(group.agentId) })
    }
  }
  const unknownCount = counts.get('unknown') ?? 0
  if (unknownCount) pills.push({ key: 'unknown', agentId: null, label: labels.unknown, count: unknownCount })
  return pills
}

export function filterMemoryFeed(
  memories: readonly MemoryRecord[],
  agents: readonly AgentProfile[],
  options: {
    owner: MemoryOwnerFilter
    lifecycle: MemoryLifecycleFilter
    search: string
    kindLabel?: (kind: MemoryKind | null) => string
  }
): MemoryRecord[] {
  const query = options.search.trim().toLowerCase()
  const names = query ? agentLabels(agents) : null
  const kindName = options.kindLabel ?? defaultKindLabel
  const rows = memories.filter(memory => {
    if (memory.lifecycle === 'forgotten' || (options.lifecycle !== 'all' && options.lifecycle !== memory.lifecycle)) return false
    if (options.owner !== 'all' && options.owner !== ownerKey(memory)) return false
    if (!query) return true
    const ownerId = memoryOwnerId(memory)
    return [memory.currentBody ?? '', ...memory.currentRetrievalKeys, kindName(memory.kind),
      ownerId ? (names?.get(ownerId) ?? ownerId) : ''].some(value => value.toLowerCase().includes(query))
  })
  const timestamp = (iso: string): number => {
    const ms = Date.parse(iso)
    return Number.isFinite(ms) ? ms : -Infinity
  }
  return rows.sort((a, b) => timestamp(b.updatedAt) - timestamp(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function countRetiredMemories(memories: readonly MemoryRecord[], owner?: MemoryOwnerFilter, agents?: readonly AgentProfile[]): number {
  const retired = memories.filter(memory => memory.lifecycle === 'retired')
  if (!owner || owner === 'all') return retired.length
  return memoryOwnershipGroups(retired, [...(agents ?? [])]).find(group => group.key === owner)?.memories.length ?? 0
}

const reserved = new Set(['memory', 'remember', 'important', 'general', 'note', 'thing', 'stuff', '记忆', '重要', '通用', '其他'])
const encoder = new TextEncoder()
const size = (s: string): number => encoder.encode(s).length
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, c => c.toLowerCase())

function validKey(key: string): boolean {
  const bytes = size(key)
  return bytes >= 2 && bytes <= 24 && !reserved.has(asciiLower(key)) && !/[|\p{Cc}\p{Cs}]/u.test(key)
}

function validated(keys?: readonly string[]): string[] | null {
  if (!keys?.length || keys.length > 3) return null
  const result: string[] = []
  const seen = new Set<string>()
  let total = 0
  for (const raw of keys) {
    if (/[|\p{Cc}\p{Cs}]/u.test(raw)) return null
    const key = raw.trim().replace(/\s+/gu, ' ')
    if (!validKey(key)) return null
    const canonical = asciiLower(key)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    result.push(key)
    total += size(key)
  }
  return total <= 48 ? result : null
}

export function suggestedRetrievalKeys(body: string): string[] {
  const keys: string[] = []
  let remaining = 48
  for (const [token] of body.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]*/gu)) {
    // Slice at a Unicode scalar boundary, never in the middle of a multibyte character.
    let key = '', bytes = 0
    for (const character of asciiLower(token.replace(/[._-]+$/, ''))) {
      const next = size(character)
      if (bytes + next > Math.min(remaining, 24)) break
      key += character
      bytes += next
    }
    if (!validKey(key) || keys.includes(key)) continue
    keys.push(key)
    remaining -= bytes
    if (keys.length === 3 || remaining < 2) break
  }
  return keys.length ? keys : ['记录']
}

export function resolveSubmissionRetrievalKeys(body: string, existingKeys?: readonly string[], explicitKeys?: readonly string[]): string[] {
  // The editor has both bodies. It supplies existingKeys only for a canonically unchanged body.
  if (explicitKeys?.length) return validated(explicitKeys) ?? suggestedRetrievalKeys(body)
  return validated(existingKeys) ?? suggestedRetrievalKeys(body)
}

const englishMonth = new Intl.DateTimeFormat('en-US', { month: 'short' })
const twoDigits = (n: number): string => String(n).padStart(2, '0')

export function formatMemoryRelativeTime(iso: string, language: 'zh-CN' | 'en', now: Date = new Date()): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return '—'
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000)
  const zh = language === 'zh-CN'
  if (minutes === 0) return zh ? '刚刚' : 'Just now'
  if (minutes > 0 && minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes}m ago`
  const sameYear = date.getFullYear() === now.getFullYear()
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
    const time = `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`
    return zh ? `今天 ${time}` : `Today ${time}`
  }
  if (zh) return `${sameYear ? '' : date.getFullYear() + '年'}${date.getMonth() + 1}月${date.getDate()}日`
  return `${englishMonth.format(date)} ${date.getDate()}${sameYear ? '' : ', ' + date.getFullYear()}`
}

export type SuggestionAction = 'accept' | 'reject'

export function suggestionCommand(item: HearthReviewItem, editedBody?: string) {
  const finalBody = editedBody?.replace(/\r\n?/g, '\n').trim()
  return {
    reviewItemId: item.reviewItemId, expectedReviewItemVersion: item.version,
    ...(finalBody === undefined ? {} : { finalBody, finalRetrievalKeys: resolveSubmissionRetrievalKeys(finalBody) })
  }
}

// Transport acceptance is not a terminal write. Require the issuing command and row;
// accept additionally identifies the actual revision and its private owner.
export function suggestionSettled(receipt: StoredCommandResult, commandId: string, item: HearthReviewItem, action: SuggestionAction) {
  const p = receipt?.payload
  if (receipt?.commandId !== commandId || receipt.status !== 'applied' || p?.reviewItemId !== item.reviewItemId) return false
  if (action === 'reject') return p.status === 'rejected'
  return p.status === 'accepted' && p.companionAgentId === item.sourceAgentId
    && typeof p.memoryId === 'string' && p.memoryId.trim() !== ''
    && typeof p.revisionId === 'string' && p.revisionId.trim() !== ''
}
