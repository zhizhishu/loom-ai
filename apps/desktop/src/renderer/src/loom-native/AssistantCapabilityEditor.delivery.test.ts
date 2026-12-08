import { describe, expect, it } from 'vitest'
import type { AgentRunView, ContextManifestView } from '@contracts'
import { deliveryEvidenceFor } from './AssistantCapabilityEditor'

/** 只造本函数读到的字段；其余是契约里与本证据无关的行。 */
function run(id: string, agentId: string, createdAt: string, status: AgentRunView['status'] = 'succeeded'): AgentRunView {
  return { id, agentId, createdAt, status } as unknown as AgentRunView
}

function manifest(agentRunId: string, over: Record<string, unknown> = {}): ContextManifestView {
  return {
    id: `manifest-${agentRunId}`,
    agentRunId,
    bootstrap: { deliveryMode: 'first_payload' },
    threadMessageBoundarySequence: 7,
    attachmentDigest: null,
    skillExposure: { schemaVersion: 2, skills: [] },
    skillExposureDigest: 'sha256:skills',
    mcpExposure: { schemaVersion: 2, configDigest: 'sha256:config', configStatus: 'ready', projectionMode: 'additive_per_run', sameNamePolicy: null, warnings: [], servers: [] },
    mcpExposureDigest: 'sha256:mcp',
    mcpProjectionDigest: 'sha256:projection',
    renderedPayloadDigest: 'sha256:rendered',
    delivery: null,
    ...over
  } as unknown as ContextManifestView
}

const agentId = 'agent_1'

describe('this-run delivery evidence for the mounted editor', () => {
  it('takes the newest run of THIS agent, not another assistant’s newer run', () => {
    const reading = {
      agentRuns: [run('run_old1', agentId, '2026-01-01T00:00:00.000Z'), run('run_newer_other', 'agent_2', '2026-03-01T00:00:00.000Z'), run('run_new1', agentId, '2026-02-01T00:00:00.000Z')],
      contextManifests: [manifest('run_old1'), manifest('run_new1'), manifest('run_newer_other')]
    }
    const picked = deliveryEvidenceFor(agentId, reading)
    expect(picked.runId).toBe('run_new1')
    expect(picked.evidence?.agentRunId).toBe('run_new1')
    expect(picked.evidence?.manifest.skillExposureDigest).toBe('sha256:skills')
  })

  it('never falls back to an older run’s manifest when the newest run has none', () => {
    const reading = {
      agentRuns: [run('run_old1', agentId, '2026-01-01T00:00:00.000Z'), run('run_new1', agentId, '2026-02-01T00:00:00.000Z')],
      contextManifests: [manifest('run_old1')]
    }
    const picked = deliveryEvidenceFor(agentId, reading)
    expect(picked.runId).toBe('run_new1')
    expect(picked.evidence).toBeNull()
  })

  it('binds the manifest to the same agentRunId and nothing else', () => {
    const reading = { agentRuns: [run('run_a', agentId, '2026-02-01T00:00:00.000Z')], contextManifests: [manifest('run_b')] }
    const picked = deliveryEvidenceFor(agentId, reading)
    expect(picked.runId).toBe('run_a')
    expect(picked.evidence).toBeNull()
    const matched = deliveryEvidenceFor(agentId, { ...reading, contextManifests: [manifest('run_a')] })
    expect(matched.evidence?.manifest.manifestId).toBe('manifest-run_a')
  })

  it('maps digests, delivery status and per-item exposure out of the real manifest row', () => {
    const reading = {
      agentRuns: [run('run_a', agentId, '2026-02-01T00:00:00.000Z', 'running')],
      contextManifests: [manifest('run_a', {
        bootstrap: { deliveryMode: 'native_append' },
        delivery: { status: 'accepted' },
        skillExposure: { schemaVersion: 2, skills: [{ skillId: 's1', name: 'lint', status: 'ready' }] },
        mcpExposure: { servers: [{ serverId: 'm1', name: 'browser', status: 'ready' }] }
      })]
    }
    const evidence = deliveryEvidenceFor(agentId, reading).evidence!
    expect(evidence.status).toBe('running')
    expect(evidence.delivery).toBe('accepted')
    expect(evidence.manifest.charterDeliveryMode).toBe('native_append')
    expect(evidence.manifest.renderedPayloadDigest).toBe('sha256:rendered')
    expect(evidence.manifest.threadMessageBoundarySequence).toBe(7)
    expect(evidence.skills?.[0]?.name).toBe('lint')
    expect(evidence.mcp?.[0]?.name).toBe('browser')
  })

  it('reports no run at all instead of inventing one', () => {
    expect(deliveryEvidenceFor(agentId, { agentRuns: [run('run_other', 'agent_2', '2026-02-01T00:00:00.000Z')], contextManifests: [] }))
      .toEqual({ runId: null, evidence: null })
  })

  it('breaks a createdAt tie by run id so the choice is stable', () => {
    const same = '2026-02-01T00:00:00.000Z'
    const reading = { agentRuns: [run('run_b', agentId, same), run('run_a', agentId, same)], contextManifests: [manifest('run_b')] }
    expect(deliveryEvidenceFor(agentId, reading).runId).toBe('run_b')
  })
})
