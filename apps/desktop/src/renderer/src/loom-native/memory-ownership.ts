import type { AgentProfile, AssignMemoryCommand, MemoryRecord } from '@contracts'

export function isUnassignedMemory(memory: MemoryRecord): boolean {
  return (memory.lifecycle === 'active' || memory.lifecycle === 'retired') && (memory.scope === 'hearth'
    || (memory.scope === 'relationship' && memory.direction === 'mutual'))
}

export function memoryOwnerId(memory: MemoryRecord): string | null {
  if (memory.lifecycle === 'forgotten') return null
  if (memory.scope === 'companion') return memory.companionAgentId || null
  if (memory.scope === 'relationship' && memory.direction === 'directed'
    && memory.directedActorAgentId && memory.relationshipAgentIds.includes(memory.directedActorAgentId)) {
    return memory.directedActorAgentId
  }
  return null
}

export function memoryOwnershipGroups(memories: MemoryRecord[], agents: AgentProfile[]): Array<{
  key: string
  agentId: string | null
  memories: MemoryRecord[]
}> {
  const groups = new Map(agents.map(agent => [agent.agentId, {
    key: `agent:${agent.agentId}`, agentId: agent.agentId, memories: [] as MemoryRecord[]
  }]))
  const unassigned = { key: 'unassigned', agentId: null, memories: [] as MemoryRecord[] }
  const unknown = { key: 'unknown', agentId: null, memories: [] as MemoryRecord[] }
  for (const memory of memories) {
    if (memory.lifecycle === 'forgotten') continue
    if (isUnassignedMemory(memory)) { unassigned.memories.push(memory); continue }
    const ownerId = memoryOwnerId(memory)
    if (!ownerId) { unknown.memories.push(memory); continue }
    if (!groups.has(ownerId)) groups.set(ownerId, { key: `agent:${ownerId}`, agentId: ownerId, memories: [] })
    groups.get(ownerId)!.memories.push(memory)
  }
  return [...groups.values(), unassigned, ...(unknown.memories.length ? [unknown] : [])]
}

export function memoryAssignmentUnresolved(memory: MemoryRecord, latest: MemoryRecord | undefined, commandId: string | null): boolean {
  return commandId !== null && (!latest || latest.id !== memory.id || latest.version <= memory.version)
}

export function memoryAssignmentRetryRequest(memory: MemoryRecord, companionAgentId: string, commandId: string | null): { commandId: string; command: AssignMemoryCommand } | null {
  return commandId ? memoryAssignmentRequest(memory, companionAgentId, commandId) : null
}

export function memoryAssignmentRequest(memory: MemoryRecord, companionAgentId: string, commandId: string): { commandId: string; command: AssignMemoryCommand } {
  if (!isUnassignedMemory(memory) || !companionAgentId.trim() || !commandId.trim()) {
    throw new Error('Invalid memory assignment')
  }
  return { commandId, command: { memoryId: memory.id, expectedVersion: memory.version, companionAgentId } }
}
