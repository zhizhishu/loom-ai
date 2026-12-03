import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { isUnassignedMemory, memoryOwnerId, memoryOwnershipGroups, memoryAssignmentRequest, memoryAssignmentUnresolved, memoryAssignmentRetryRequest } from './memory-ownership.ts'

const memory = (patch = {}) => ({ id: 'm1', version: 7, lifecycle: 'active', scope: 'hearth',
  companionAgentId: null, direction: null, directedActorAgentId: null, relationshipAgentIds: [], ...patch })
const agents = [{ agentId: 'pi', displayName: 'Pi', isBuiltinPiPrimary: true },
  { agentId: 'a', displayName: '同名' }, { agentId: 'b', displayName: '同名' }]

test('Pi and assistants with identical names have independent ID groups', () => {
  const rows = ['pi', 'a', 'b'].map((id) => memory({ id, scope: 'companion', companionAgentId: id }))
  const groups = memoryOwnershipGroups(rows, agents)
  assert.deepEqual(groups.map(group => [group.key, group.memories.map(row => row.id)]),
    [['agent:pi', ['pi']], ['agent:a', ['a']], ['agent:b', ['b']], ['unassigned', []]])
})

test('Hearth and Mutual are unassigned, never assigned by participants or revision provenance', () => {
  const mutual = memory({ id: 'mutual', scope: 'relationship', direction: 'mutual',
    relationshipAgentIds: ['a', 'b'], directedActorAgentId: 'a', revisions: [{ actorId: 'pi' }] })
  assert.equal(isUnassignedMemory(mutual), true)
  assert.equal(memoryOwnerId(mutual), null)
  assert.deepEqual(memoryOwnershipGroups([memory(), mutual], agents).find(group => group.key === 'unassigned').memories.map(row => row.id), ['m1', 'mutual'])
})

test('Directed belongs only to its responsible assistant, not the counterparty', () => {
  const directed = memory({ scope: 'relationship', direction: 'directed', directedActorAgentId: 'a', relationshipAgentIds: ['a', 'b'] })
  assert.equal(memoryOwnerId(directed), 'a')
  const groups = memoryOwnershipGroups([directed], agents)
  assert.equal(groups.find(group => group.agentId === 'a').memories.length, 1)
  assert.equal(groups.find(group => group.agentId === 'b').memories.length, 0)
  assert.throws(() => memoryAssignmentRequest(directed, 'b', 'command'))
})

test('unknown ownership is not reassigned to Pi or silently treated as unassigned', () => {
  const unknown = memory({ scope: 'companion' })
  const invalidDirected = memory({ id: 'bad', scope: 'relationship', direction: 'directed', directedActorAgentId: 'other', relationshipAgentIds: ['a', 'b'] })
  const missingAgent = memory({ id: 'gone', scope: 'companion', companionAgentId: 'removed' })
  const groups = memoryOwnershipGroups([unknown, invalidDirected, missingAgent], agents)
  assert.equal(groups.find(group => group.key === 'unknown').memories.length, 2)
  assert.equal(groups.find(group => group.key === 'unassigned').memories.length, 0)
  assert.equal(groups.find(group => group.agentId === 'removed').memories[0].id, 'gone')
  assert.throws(() => memoryAssignmentRequest(unknown, 'pi', 'command'))
})

test('an unchanged refresh cannot settle or replace an unresolved assignment', () => {
  const source = memory()
  const attempt = memoryAssignmentRequest(source, 'a', 'in-flight')
  for (let read = 0; read < 3; read++) {
    assert.equal(memoryAssignmentUnresolved(source, structuredClone(source), attempt.commandId), true)
    assert.deepEqual(attempt, { commandId: 'in-flight', command: { memoryId: 'm1', expectedVersion: 7, companionAgentId: 'a' } })
  }
  assert.equal(memoryAssignmentUnresolved(source, undefined, attempt.commandId), true)
  assert.equal(memoryAssignmentUnresolved(source, memory({ version: 6 }), attempt.commandId), true)
  assert.equal(memoryAssignmentUnresolved(source, memory({ version: 8 }), attempt.commandId), false)
  assert.equal(memoryAssignmentUnresolved(source, memory({ scope: 'companion', companionAgentId: 'a', version: 8 }), attempt.commandId), false)
  assert.equal(memoryAssignmentUnresolved(source, source, null), false)
  const component = readFileSync(new URL('../MemoryLibrary.tsx', import.meta.url), 'utf8')
  assert.match(component, /!assignmentNeedsRefresh && !assignment\?\.commandId\) setAssignment\(null\)/)
  assert.match(component, /if \(memoryAssignmentUnresolved\(assignment\.memory, latest, assignment\.commandId\)\) \{[\s\S]*?return\s*\}/)
})

test('an undelivered assignment can be retried with its exact frozen envelope after unchanged refreshes', async () => {
  const source = memory()
  const original = memoryAssignmentRequest(source, 'a', 'undelivered-command')
  const calls = []
  const request = async (envelope) => { calls.push(envelope); return { status: 'applied' } }
  // The first attempt never reached transport; refreshed authority still shows the old version.
  assert.equal(memoryAssignmentUnresolved(source, structuredClone(source), original.commandId), true)
  for (let retry = 0; retry < 2; retry++) {
    const envelope = memoryAssignmentRetryRequest(source, original.command.companionAgentId, original.commandId)
    assert.ok(envelope, 'an unresolved existing command must have a callable retry')
    assert.deepEqual(envelope, original)
    assert.equal((await request(envelope)).status, 'applied')
  }
  assert.deepEqual(calls, [original, original])
  assert.equal(memoryAssignmentRetryRequest(source, 'a', null), null, 'retry cannot mint a new command identity')
})

test('Web admits memory.assign and includes it in command recovery', () => {
  const client = readFileSync(new URL('../../../../../../apps/web/src/client.ts', import.meta.url), 'utf8')
  const [operations, recovery] = client.split('const RECONCILABLE_COMMANDS =')
  assert.ok(operations.includes("'memory.assign'"))
  assert.ok(recovery.split('export type ConnectionState')[0].includes("'memory.assign'"))
})

test('assignment uses the in-place RPC fields only and keeps command identity', () => {
  for (const lifecycle of ['active', 'retired']) {
    const source = memory({ lifecycle, currentRevisionId: 'revision-1', currentBody: 'private', sourceThreadId: 'thread' })
    const before = structuredClone(source)
    const request = memoryAssignmentRequest(source, 'b', 'stable-command')
    assert.deepEqual(request, { commandId: 'stable-command', command: { memoryId: 'm1', expectedVersion: 7, companionAgentId: 'b' } })
    assert.deepEqual(memoryAssignmentRequest(source, 'b', 'stable-command'), request)
    assert.deepEqual(source, before)
  }
  assert.deepEqual(memoryAssignmentRequest(memory({ scope: 'relationship', direction: 'mutual', relationshipAgentIds: ['a', 'b'] }), 'pi', 'explicit-pi'),
    { commandId: 'explicit-pi', command: { memoryId: 'm1', expectedVersion: 7, companionAgentId: 'pi' } })
  assert.throws(() => memoryAssignmentRequest(memory({ lifecycle: 'unknown' }), 'a', 'command'))
  assert.throws(() => memoryAssignmentRequest(memory(), '', 'command'))
  assert.throws(() => memoryAssignmentRequest(memory({ lifecycle: 'forgotten' }), 'pi', 'command'))
  assert.throws(() => memoryAssignmentRequest(memory({ scope: 'companion', companionAgentId: 'a' }), 'b', 'command'))
  assert.equal(memoryOwnershipGroups([memory({ lifecycle: 'forgotten' })], agents).some(group => group.memories.length), false)
})
