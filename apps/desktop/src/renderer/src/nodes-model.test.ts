import { describe, expect, it } from 'vitest'
import type { ExecutionNodePairing, ExecutionNodeRecord } from '@contracts'
import type { DeviceFilter } from './nodes-model'
import {
  canConfirmRevoke, currentRevokeTarget, deviceMatchesFilter, deviceScreenCapability,
  formatRemaining, newOnlineNodes, nodeTime, pairingCommand, remoteNodes
} from './nodes-model'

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

describe('node timestamps', () => {
  it('renders valid ISO in local time and keeps the original ISO for time dateTime', () => {
    const iso = '2026-11-03T12:00:00Z'
    const view = nodeTime(iso)
    expect(view.dateTime).toBe(iso)
    expect(view.text).toBe(new Date(iso).toLocaleString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
    }))
    expect(view.text).not.toBe(iso)
    expect(nodeTime('2026-10-01').dateTime).toBe('2026-10-01')
  })

  it('falls back for empty, null and invalid timestamps without emitting an invalid dateTime', () => {
    for (const value of ['', '   ', null, undefined, 'not-a-date', '2026-13-40', '2026-02-30T12:00:00Z']) {
      const view = nodeTime(value)
      expect(view.text).toBe('时间未知')
      expect(view.dateTime).toBeUndefined()
    }
  })
})

describe('device filters and screen capability', () => {
  it('uses revokedAt first, then live status, and never treats stale advertised as current', () => {
    const computer = { advertised: true, version: 1 }
    expect(deviceScreenCapability(node('online', { computer }))).toBe('available')
    expect(deviceScreenCapability(node('unsupported', { computer: { advertised: false, version: 1 } }))).toBe('unsupported')
    expect(deviceScreenCapability(node('legacy-host'))).toBe('unknown')
    expect(deviceScreenCapability(node('bad-advertised', {
      computer: { advertised: 'yes' as unknown as boolean, version: 1 }
    }))).toBe('unknown')
    expect(deviceScreenCapability(node('stale-live', { status: 'offline', computer }))).toBe('offline')
    expect(deviceScreenCapability(node('unknown-status', { status: 'connecting', computer }))).toBe('offline')
    expect(deviceScreenCapability(node('revoked', { status: 'online', revokedAt: '2026-12-01', computer }))).toBe('revoked')
    expect(deviceScreenCapability(node('empty-revoke', { revokedAt: '', computer }))).toBe('available')
    expect(deviceScreenCapability(node('protocol-only', { revocable: false, computer }))).toBe('available')
  })

  it('keeps local and historical rows in all without letting unknown or revoked rows overlap', () => {
    const rows = [
      node('host', { role: 'local', status: 'online' }),
      node('live', { status: 'online' }),
      node('stale', { status: 'offline' }),
      node('uncertain', { status: 'connecting' }),
      node('revoked-live', { status: 'online', revokedAt: '2026-12-02' }),
      node('revoked-stale', { status: 'offline', revokedAt: '2026-12-01' })
    ]
    const ids = (filter: DeviceFilter) => rows.filter(row => deviceMatchesFilter(row, filter)).map(row => row.nodeId)
    expect(ids('all')).toEqual(rows.map(row => row.nodeId))
    expect(ids('online')).toEqual(['host', 'live'])
    expect(ids('offline')).toEqual(['stale', 'uncertain'])
    expect(ids('revoked')).toEqual(['revoked-live', 'revoked-stale'])
  })
})

describe('current device revoke target', () => {
  const original = node('remote-a', { displayName: 'Studio', pairedAt: 'pair-1', activeRunCount: 0 })

  it('returns the latest pairing record and uses its name and run count', () => {
    const busy = node('remote-a', { displayName: 'Studio Renamed', pairedAt: 'pair-1', activeRunCount: 2 })
    expect(currentRevokeTarget([busy], original)).toBe(busy)
    expect(canConfirmRevoke(busy, '')).toBe(false)
    expect(canConfirmRevoke(busy, 'Studio')).toBe(false)
    expect(canConfirmRevoke(busy, 'Studio Renamed')).toBe(true)
    const idle = node('remote-a', { displayName: 'Studio Final', pairedAt: 'pair-1', activeRunCount: 0 })
    expect(currentRevokeTarget([idle], busy)).toBe(idle)
    expect(canConfirmRevoke(idle, '')).toBe(true)
    const emptyRevoked = node('remote-a', { pairedAt: 'pair-1', revokedAt: '' })
    expect(currentRevokeTarget([emptyRevoked], original)).toBe(emptyRevoked)
  })

  it('fails closed for missing, duplicate, re-paired, local, non-revocable, revoked and abnormal rows', () => {
    expect(currentRevokeTarget(null, original)).toBeNull()
    for (const bad of [{ ...original, pairedAt: '' }, { ...original, nodeId: ' ' }]) {
      expect(currentRevokeTarget([bad], bad)).toBeNull()
    }
    expect(currentRevokeTarget([], original)).toBeNull()
    expect(currentRevokeTarget([node('other', { pairedAt: 'pair-1' })], original)).toBeNull()
    const matching = node('remote-a', { pairedAt: 'pair-1' })
    expect(currentRevokeTarget([matching, { ...matching }], original)).toBeNull()
    const replaced = node('remote-a', { pairedAt: 'pair-2' })
    expect(currentRevokeTarget([replaced], original)).toBeNull()
    expect(currentRevokeTarget([matching, replaced], original)).toBeNull()
    expect(currentRevokeTarget([node('remote-a', { pairedAt: 'pair-1', role: 'local' })], original)).toBeNull()
    expect(currentRevokeTarget([node('remote-a', { pairedAt: 'pair-1', revocable: false })], original)).toBeNull()
    expect(currentRevokeTarget([node('remote-a', { pairedAt: 'pair-1', revokedAt: '2026-12-01' })], original)).toBeNull()
    expect(currentRevokeTarget([matching], node('remote-a', { pairedAt: 'pair-1', revokedAt: '2026-12-01' }))).toBeNull()
    for (const activeRunCount of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '2' as unknown as number]) {
      expect(currentRevokeTarget([node('remote-a', { pairedAt: 'pair-1', activeRunCount })], original)).toBeNull()
    }
  })

  it('matches by nodeId and pairedAt, not displayName', () => {
    const sameName = node('remote-b', { displayName: 'Studio', pairedAt: 'pair-1' })
    const renamed = node('remote-a', { displayName: 'Studio Two', pairedAt: 'pair-1', activeRunCount: 1 })
    expect(currentRevokeTarget([sameName], original)).toBeNull()
    expect(currentRevokeTarget([sameName, renamed], original)).toBe(renamed)
  })
})
