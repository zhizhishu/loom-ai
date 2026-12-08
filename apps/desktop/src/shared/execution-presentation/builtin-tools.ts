import type { LiveRuntimeEvent } from './index'

/** Display vocabulary only. Protocol identities, receipts and stored evidence stay unchanged. */
export const BUILTIN_CLI_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'share.page.request': 'loom share-page request',
  'share.page.confirm': 'loom share-page confirm',
  'share.page.cancel': 'loom share-page cancel',
  'thread.message.send': 'loom send',
  'member.list': 'loom member list',
  'member.get': 'loom member get',
  'member.update': 'loom member update',
  'member.create': 'loom member create',
  'team.create_task': 'loom task create',
  'team.get_task': 'loom task get',
  'team.list_tasks': 'loom task list',
  'team.update_task': 'loom task update',
  'thread.list': 'loom thread list',
  'thread.search': 'loom thread search',
  'thread.read': 'loom thread read',
  'thread.runs': 'loom thread runs',
  'single_chat.history': 'loom single-chat history',
  'history.search': 'loom history search',
  'memory.view': 'loom memory view',
  'memory.search': 'loom memory search',
  'memory.read': 'loom memory read',
  'memory.write': 'loom memory write',
  'automation.list': 'loom automation list',
  'automation.get': 'loom automation get',
  'automation.create': 'loom automation create',
  'automation.run': 'loom automation run',
  'automation.close': 'loom automation close',
  'automation.update': 'loom automation update',
  'automation.delete': 'loom automation delete',
  'mission.list': 'loom mission list',
  'mission.get': 'loom mission get',
  'mission.update': 'loom mission update',
  'mission.status': 'loom mission status',
  'loom.status': 'loom loom status',
  'loom.skill_suggest': 'loom loom skill-suggest',
  'loom.plan': 'loom loom plan',
  'loom.release': 'loom loom release',
  'loom.claim': 'loom loom claim',
  'loom.claim_heartbeat': 'loom loom claim-heartbeat',
  'loom.evidence': 'loom loom evidence',
  'loom.submit': 'loom loom submit',
  'loom.inspect': 'loom loom inspect',
  'loom.stage-review': 'loom loom stage-review',
  'loom.subagent.run': 'loom loom subagent-run',
  'loom.workspace.list': 'loom workspace list',
  'loom.workspace.read': 'loom workspace read',
  'loom.workspace.write': 'loom workspace write',
  'loom.workspace.run': 'loom workspace run',
  'loom.workspace.poll': 'loom workspace poll',
  'loom.workspace.cancel': 'loom workspace cancel'
})

function currentOperation(operation: unknown): unknown {
  if (typeof operation !== 'string') return operation
  return ({ 'camp.list': 'thread.list', 'camp.search': 'thread.search', 'camp.read': 'thread.read', 'camp.message.send': 'thread.message.send' } as Record<string, string>)[operation] ?? operation
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

export function builtinOperation(payloadValue: unknown): string | null {
  const payload = record(payloadValue)
  const operation = currentOperation(payload.canonicalTool)
  return payload.sourceAuthority === 'core' && typeof operation === 'string'
    && Object.hasOwn(BUILTIN_CLI_NAMES, operation) ? operation : null
}

const PROJECTION_FACT = /(?:CharCount|Digest|SecretDetected|Redacted|Truncated|TruncatedCount|OmittedCount|Count|Present)$/u

export function builtinInputText(payloadValue: unknown): string | null {
  const payload = record(payloadValue)
  const operation = builtinOperation(payload)
  if (!operation) return null
  const projection = record(payload.operationProjection)
  if (currentOperation(projection.operation) !== operation) return null
  const input = record(projection.canonicalInput)
  const message = operation === 'thread.message.send'
  const fields = Object.entries(input).filter(([key, value]) =>
    value !== null && value !== undefined && !PROJECTION_FACT.test(key) && key !== 'changedFields'
    && !(message && key === 'body')
  )
  if (fields.length === 0) return null
  const names: Record<string, string> = { recipientAgentIds: 'to', mentionsCurrentUser: 'mentionUser', requestedStatus: 'status' }
  return JSON.stringify(Object.fromEntries(fields.map(([key, value]) => [names[key] ?? key, value])), null, 2)
}

function cliResult(operation: string, result: unknown): unknown {
  const value = record(result)
  let keys: string[] | undefined
  if (operation === 'thread.message.send') keys = ['messageId', 'agentAddressingMode', 'effectiveRecipients', 'deliveryIds']
  if (operation === 'team.create_task' || operation === 'team.update_task') {
    keys = ['taskId', 'title', 'status', 'assigneeAgentId']
    if (operation === 'team.update_task') keys.push('changed')
  }
  if (operation === 'memory.write') {
    keys = value.outcome === 'effective' ? ['outcome', 'memoryId', 'revisionId']
      : value.outcome === 'review_pending' ? ['outcome', 'reviewItemId'] : undefined
  }
  if (!keys) return result
  return keys.every(key => Object.hasOwn(value, key))
    ? Object.fromEntries(keys.map(key => [key, value[key]])) : undefined
}

function stableJson(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const normalize = (item: unknown): unknown => Array.isArray(item) ? item.map(normalize)
    : item !== null && typeof item === 'object'
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, normalize(entry)]))
      : item
  return JSON.stringify(normalize(value))
}

/** A completed CLI enclosing one unique Core invocation with its exact projected response
 * establishes a presentation association. Ambiguous/repeated results and mixed commands stay independent.
 * This never alters Canonical Activity, evidence, authorization or replay identity. */
export function builtinShellAssociations(
  events: LiveRuntimeEvent[], agentRunId: string,
  parseCommand: (command: string) => string | null,
  getCommand: (payload: unknown) => string | null
): { hiddenShellIds: Set<string>; shellIdByBuiltinId: Map<string, string> } {
  const run = events.filter(event => event.agentRunId === agentRunId)
  type Invocation = { operation: string; signature: string; first: number; last: number; epoch?: number | null }
  const core = new Map<string, Invocation>()
  const shells = new Map<string, Invocation>()
  const associated = new Set<string>()
  type Identity = Omit<Invocation, 'signature'> & { id: string }
  const coreIdentities = new Map<string, Identity>()
  const attestedShells = new Map<string, Identity>()
  for (const event of run) {
    const payload = record(event.payload)
    const id = event.canonical?.operationId ?? event.id
    const operation = builtinOperation(payload)
    if (operation) {
      if (event.canonical?.sourceAuthority !== 'core' || event.canonical.credibility !== 'core_verified') continue
      coreIdentities.set(id, { id, operation, first: event.canonical.firstEvidenceSequence, last: event.canonical.lastEvidenceSequence, epoch: event.executionEpoch })
      const envelope = record(payload.coreEnvelope)
      if (envelope.operation !== operation || envelope.ok !== true) continue
      const signature = typeof payload.agentOutputDigest === 'string'
        ? payload.agentOutputDigest
        : stableJson(cliResult(operation, envelope.result))
      if (signature && signature !== '{}') core.set(id, { operation, signature, first: event.canonical?.firstEvidenceSequence ?? 0, last: event.canonical?.lastEvidenceSequence ?? 0, epoch: event.executionEpoch })
      continue
    }
    if (event.canonical?.activityDomain !== 'shell') continue
    const command = getCommand(payload)
    const cliOperation = command ? parseCommand(command) : null
    if (!cliOperation) continue
    if (event.canonical.outcome === 'succeeded' && payload.executionWindowBuiltinOperation === cliOperation) {
      associated.add(id)
      attestedShells.set(id, { id, operation: cliOperation, first: event.canonical.firstEvidenceSequence, last: event.canonical.lastEvidenceSequence, epoch: event.executionEpoch })
      continue
    }
    const item = record(payload.item)
    let signature: string | null
    if (typeof payload.resultDigest === 'string') {
      signature = payload.resultDigest
    } else {
      const output = payload.output ?? item.aggregatedOutput ?? item.output
      // Historical evidence has no digest; only a complete JSON response is proof.
      let decoded: unknown
      try { decoded = typeof output === 'string' ? JSON.parse(output.trim()) : output } catch { continue }
      signature = stableJson(record(decoded))
    }
    if (!signature || signature === '{}') continue
    const outcome = event.canonical?.outcome
    if (outcome !== 'succeeded') continue
    shells.set(id, { operation: cliOperation, signature, first: event.canonical.firstEvidenceSequence, last: event.canonical.lastEvidenceSequence, epoch: event.executionEpoch })
  }
  const key = (value: { operation: string; signature: string }): string => JSON.stringify([value.operation, value.signature])
  const coreByResponse = new Map<string, (Invocation & { id: string })[]>()
  const shellCounts = new Map<string, number>()
  for (const [id, value] of core) {
    const responseKey = key(value)
    const candidates = coreByResponse.get(responseKey) ?? []
    candidates.push({ ...value, id })
    coreByResponse.set(responseKey, candidates)
  }
  for (const value of shells.values()) shellCounts.set(key(value), (shellCounts.get(key(value)) ?? 0) + 1)
  const hidden = associated
  const candidatesByBuiltinId = new Map<string, Set<string>>()
  const enclosesOrIsAdjacentTo = (
    shell: Pick<Invocation, 'first' | 'last' | 'epoch'>,
    builtin: Pick<Invocation, 'first' | 'last' | 'epoch'>
  ): boolean =>
    ((shell.epoch == null && builtin.epoch == null)
      || (shell.epoch != null && builtin.epoch != null && shell.epoch === builtin.epoch))
    && ((shell.first > 0 && shell.first < builtin.first && builtin.last < shell.last)
    // Unified Evidence stores started/completed in one row. Depending on
    // callback order, that Shell row can be immediately before or after the
    // Core result instead of enclosing it with a sequence range.
    || (shell.first > 0 && shell.first === shell.last
      && builtin.first === builtin.last
      && (builtin.last + 1 === shell.first || shell.last + 1 === builtin.first)))
  const associate = (builtinId: string, shellId: string): void => {
    const candidates = candidatesByBuiltinId.get(builtinId) ?? new Set<string>()
    candidates.add(shellId)
    candidatesByBuiltinId.set(builtinId, candidates)
  }
  for (const [id, shell] of shells) {
    const responseKey = key(shell)
    if (shellCounts.get(responseKey) !== 1) continue
    const matches = (coreByResponse.get(responseKey) ?? []).filter(candidate =>
      enclosesOrIsAdjacentTo(shell, candidate))
    if (matches.length === 1 && !core.has(id)) {
      hidden.add(id)
      associate(matches[0].id, id)
    }
  }
  // Window summaries omit responses. Reuse the Core-attested carrier marker, but
  // select a detail source only when its enclosing lifetime identifies one local
  // verified operation. A carrier whose Core row is on another page stays hidden.
  const coreByOperation = new Map<string, Identity[]>()
  for (const identity of coreIdentities.values()) {
    const candidates = coreByOperation.get(identity.operation) ?? []
    candidates.push(identity)
    coreByOperation.set(identity.operation, candidates)
  }
  for (const shell of attestedShells.values()) {
    const matches = (coreByOperation.get(shell.operation) ?? []).filter(candidate =>
      enclosesOrIsAdjacentTo(shell, candidate))
    if (matches.length === 1 && matches[0].id !== shell.id) associate(matches[0].id, shell.id)
  }
  return {
    hiddenShellIds: hidden,
    shellIdByBuiltinId: new Map([...candidatesByBuiltinId].flatMap(([id, candidates]) =>
      candidates.size === 1 ? [[id, [...candidates][0]]] : []))
  }
}
