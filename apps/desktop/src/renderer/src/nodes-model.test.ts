import { describe, expect, it } from 'vitest'
import type { ExecutionNodePairing, ExecutionNodeRecord } from '@contracts'
import { canConfirmRevoke, formatRemaining, newOnlineNodes, pairingCommand, remoteNodes } from './nodes-model'

const ticket: ExecutionNodePairing = {
  connectUrl: 'wss://loom.example/api/v1/nodes/connect',
  expiresInSeconds: 300,
  pairingCode: 'sample-code'
}

function node(nodeId: string, patch: Partial<ExecutionNodeRecord> = {}): ExecutionNodeRecord {
  return {
    nodeId, displayName: nodeId, role: 'remote', status: 'online', revocable: true,
    os: null, arch: null, pairedAt: '', revokedAt: null, lastHeartbeat: null,
    activeRunCount: 0, activeRuns: [], clis: [], ...patch
  }
}

describe('node kit pairing', () => {
  it('uses the selected kit, never the pairing code or a continuation line', () => {
    expect(pairingCommand(ticket, 'windows')).toBe('.\\Connect-LoomNode.ps1 -Server ' + ticket.connectUrl)
    for (const os of ['macos', 'linux', undefined] as const) {
      expect(pairingCommand(ticket, os)).toBe('./Connect-LoomNode.sh -s ' + ticket.connectUrl)
    }
    const ipv6 = { ...ticket, connectUrl: 'ws://[::1]:9000/api/v1/nodes/connect' }
    expect(pairingCommand(ipv6, 'macos')).toBe("./Connect-LoomNode.sh -s '" + ipv6.connectUrl + "'")
  })

  it('shows every newly online remote, excluding old reconnects, the host and revoked nodes', () => {
    const known = new Set(remoteNodes([node('old', { status: 'offline' })]).map(row => row.nodeId))
    const updates = [
      node('host', { role: 'local' }), node('old'), node('one'), node('waiting', { status: 'offline' }),
      node('revoked', { revokedAt: '2026-12-01' }), node('two')
    ]
    expect(newOnlineNodes(updates, known).map(row => row.nodeId)).toEqual(['one', 'two'])
    expect(canConfirmRevoke(updates[0]!, 'host')).toBe(false)
  })

  it('counts down to a single zero without showing negative time', () => {
    expect(formatRemaining(61_000, 0)).toBe('01:01')
    expect(formatRemaining(61_000, 60_999)).toBe('00:01')
    expect(formatRemaining(61_000, 61_100)).toBe('00:00')
  })
})
