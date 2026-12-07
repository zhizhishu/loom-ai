import { afterEach, describe, expect, it } from 'vitest'
import {
  COMPUTER_SHARE_SCOPES, computerShareAccess, computerShareCopy, desktopComputerSharing, desktopRemoteComputer,
  hostFeatureError, readComputerShareAudit, readComputerShareGrant, readComputerShareListing,
  readComputerShareScopes, readComputerSharedNodes
} from './host-services'

describe('unknown Host error presentation', () => {
  it.each(['constructor', '__proto__', 'toString', 'future_host_error'])('keeps %s renderable and retains the actual error detail', code => {
    const error = Object.assign(new Error('upstream detail'), { code })
    expect(hostFeatureError(error)).toBe('upstream detail')
    expect(typeof hostFeatureError({ code })).toBe('string')
  })
})

const OWNER = 'auth::CLOUD_OWNER_ID'

/** A renderer window with only the workbench door this module reads. */
function stubWorkbench(workbench: Record<string, unknown>): void {
  (globalThis as unknown as { window: unknown }).window = { loom: { workbench } }
}

// Every stub is torn down, so the "no window" case above stays honest.
afterEach(() => { delete (globalThis as { window?: unknown }).window })

/** Records every call the port makes, with the node id the bridge received. */
function stubComputer(): { calls: string[]; bridge: Record<string, unknown> } {
  const calls: string[] = []
  const record = (name: string, nodeId?: string): void => void calls.push(nodeId === undefined ? name : `${name}:${nodeId}`)
  const bridge: Record<string, unknown> = {
    agents: {
      list: async (nodeId?: string) => { record('agents.list', nodeId); return null },
      grant: async (input: { nodeId?: string }) => { record('agents.grant', input.nodeId); return null },
      revoke: async (grantId: string, nodeId?: string) => { record(`agents.revoke:${grantId}`, nodeId); return null },
      modeStatus: async (assistantId: string, nodeId?: string) => { record(`agents.modeStatus:${assistantId}`, nodeId); return null },
      setMode: async (assistantId: string, mode: string, nodeId?: string) => { record(`agents.setMode:${assistantId}:${mode}`, nodeId); return null },
      approvalsList: async (assistantId?: string) => { record(`agents.approvalsList:${assistantId ?? ''}`); return null },
      decideApproval: async (approvalId: string) => { record(`agents.decideApproval:${approvalId}`); return null }
    },
    status: async (nodeId?: string) => { record('status', nodeId); return null },
    startView: async (deviceId: string, nodeId?: string) => { record(`startView:${deviceId}`, nodeId); return null },
    frame: async (viewId: string, nodeId?: string) => { record(`frame:${viewId}`, nodeId); return null },
    acquire: async (viewId: string, nodeId?: string) => { record(`acquire:${viewId}`, nodeId); return null },
    heartbeat: async (identity: { viewId: string }, nodeId?: string) => { record(`heartbeat:${identity.viewId}`, nodeId); return null },
    release: async (identity: { viewId: string }, nodeId?: string) => { record(`release:${identity.viewId}`, nodeId); return null },
    stop: async (viewId: string, nodeId?: string) => { record(`stop:${viewId}`, nodeId); return null },
    input: async (identity: { viewId: string }, seq: number, nodeId?: string) => { record(`input:${identity.viewId}:${seq}`, nodeId); return null }
  }
  return { calls, bridge }
}

function grant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    grantId: 'grant-1', nodeId: 'node_a', ownerTenantId: OWNER, granteeTenantId: 'tenant-b',
    scopes: ['computer.view'], expiresAt: null, revokedAt: null, revision: 1,
    grantedBy: OWNER, createdAt: 1767225600000, ...overrides
  }
}

function audit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    timestamp: 1767225600000, action: 'grant.created', grantId: 'grant-1', revision: 1,
    result: 'ok', actorTenantId: OWNER, deviceOwnerTenantId: OWNER, nodeId: 'node_a', ...overrides
  }
}

describe('device sharing scopes', () => {
  it('keeps the three device scopes independent in both directions', () => {
    // An own device carries no scope list at all: every capability stays available.
    expect(computerShareAccess(undefined)).toEqual({ view: true, control: true, agent: true, readOnly: false })
    // View only: no control, no assistant tools, and the panel is a read-only one.
    expect(computerShareAccess(['computer.view'])).toEqual({ view: true, control: false, agent: false, readOnly: true })
    // Control does not open assistant tools, and it alone does not open a screen either.
    expect(computerShareAccess(['computer.control'])).toEqual({ view: false, control: true, agent: false, readOnly: false })
    // Assistant control alone opens neither the screen nor the human controls.
    expect(computerShareAccess(['computer.agent_control'])).toEqual({ view: false, control: false, agent: true, readOnly: true })
    expect(computerShareAccess(COMPUTER_SHARE_SCOPES)).toEqual({ view: true, control: true, agent: true, readOnly: false })
  })

  it('never widens a scope the caller did not pass', () => {
    for (const scopes of [[], ['computer.agent_control'], ['computer.view', 'computer.agent_control']] as const) {
      const list: readonly string[] = scopes
      const access = computerShareAccess([...scopes])
      expect(access.control).toBe(list.includes('computer.control'))
      expect(access.agent).toBe(list.includes('computer.agent_control'))
      expect(access.view).toBe(list.includes('computer.view'))
    }
  })

  it('accepts only the three contract scopes, each at most once', () => {
    expect(readComputerShareScopes(['computer.control', 'computer.view', 'computer.view'])).toEqual(['computer.control', 'computer.view'])
    expect(readComputerShareScopes(['view', 'control', 'computer.root', null, 7])).toEqual([])
    expect(readComputerShareScopes('computer.view')).toEqual([])
  })
})

describe('device sharing readers', () => {
  it('reads one grant with tenant string identities and epoch-ms times', () => {
    expect(readComputerShareGrant(grant())).toEqual({
      grantId: 'grant-1', nodeId: 'node_a', ownerTenantId: OWNER, granteeTenantId: 'tenant-b',
      scopes: ['computer.view'], expiresAt: null, revokedAt: null, revision: 1,
      grantedBy: OWNER, createdAt: 1767225600000
    })
    expect(readComputerShareGrant(grant({ expiresAt: 1767312000000, revokedAt: 1767225700000, scopes: ['computer.control', 'computer.agent_control'] })))
      .toMatchObject({ expiresAt: 1767312000000, revokedAt: 1767225700000, scopes: ['computer.control', 'computer.agent_control'] })
  })

  it('drops a grant row that misses a contract field instead of inventing one', () => {
    for (const broken of [
      grant({ granteeTenantId: null }), grant({ ownerTenantId: null }), grant({ granteeTenantId: '' }),
      grant({ grantId: '' }), grant({ grantedBy: undefined }), grant({ createdAt: '1767225600000' }),
      grant({ revision: -1 }), grant({ expiresAt: 1.5 }), grant({ revokedAt: 'yesterday' }), null, []
    ]) expect(readComputerShareGrant(broken)).toBeNull()
  })

  it('requires every audit field with an epoch-ms timestamp', () => {
    expect(readComputerShareAudit(audit())).toEqual({
      timestamp: 1767225600000, action: 'grant.created', grantId: 'grant-1', revision: 1,
      result: 'ok', actorTenantId: OWNER, deviceOwnerTenantId: OWNER, nodeId: 'node_a'
    })
    for (const broken of [
      audit({ timestamp: '2026-01-01T00:00:00Z' }), audit({ action: '' }), audit({ grantId: null }),
      audit({ revision: 1.5 }), audit({ result: undefined }), audit({ actorTenantId: null }),
      audit({ deviceOwnerTenantId: null }), audit({ nodeId: '' }), undefined
    ]) expect(readComputerShareAudit(broken)).toBeNull()
  })

  it('reads the shares/audit envelope and refuses a body that is not an object', () => {
    expect(readComputerShareListing({ shares: [grant()], audit: [audit()] })).toEqual({
      shares: [expect.objectContaining({ grantId: 'grant-1' })],
      audit: [expect.objectContaining({ action: 'grant.created' })]
    })
    expect(readComputerShareListing({ shares: [grant({ nodeId: '' })], audit: [audit({ timestamp: -1 })] })).toEqual({ shares: [], audit: [] })
    expect(readComputerShareListing({ shares: [], audit: [] })).toEqual({ shares: [], audit: [] })
    // Both arrays are the contract: a body without them is unreadable, not "nothing shared".
    expect(readComputerShareListing({ shares: [] })).toBeNull()
    expect(readComputerShareListing({ audit: [] })).toBeNull()
    expect(readComputerShareListing({ shares: {}, audit: [] })).toBeNull()
    expect(readComputerShareListing({ grants: [] })).toBeNull()
    expect(readComputerShareListing(null)).toBeNull()
    expect(readComputerShareListing('shares')).toBeNull()
  })

  it('reads shared nodes from the {nodes: [...]} envelope with owner and scopes', () => {
    expect(readComputerSharedNodes({ nodes: [
      { nodeId: 'node_remote', displayName: 'Studio', status: 'online', os: 'windows', computer: { advertised: true, version: 1 }, ownerTenantId: 'tenant-a', scopes: ['computer.view', 'computer.control'] },
      { nodeId: 'node_bare', computer: { advertised: true }, scopes: ['computer.agent_control'] },
      { displayName: 'no id' }
    ] })).toEqual([
      { nodeId: 'node_remote', displayName: 'Studio', status: 'online', os: 'windows', computerProtocolVersions: [1], shared: true, ownerTenantId: 'tenant-a', scopes: ['computer.view', 'computer.control'] },
      { nodeId: 'node_bare', displayName: 'node_bare', status: 'unknown', os: null, computerProtocolVersions: [], shared: true, ownerTenantId: '', scopes: ['computer.agent_control'] }
    ])
    // Only the envelope is the contract: a bare array, a missing `nodes` or a scalar one
    // is refused so a caller can never `.find/.map` the wrong shape at runtime.
    expect(readComputerSharedNodes(undefined)).toBeNull()
    expect(readComputerSharedNodes([])).toBeNull()
    expect(readComputerSharedNodes({ nodes: 'node_remote' })).toBeNull()
    expect(readComputerSharedNodes({ nodeId: 'node_remote' })).toBeNull()
    expect(readComputerSharedNodes({ nodes: [] })).toEqual([])
  })
})

describe('device sharing copy', () => {
  it('shows the shared list under the product label in both languages', () => {
    expect(computerShareCopy(false).sharedWithMe).toBe('共享给我的设备')
    expect(computerShareCopy(true).sharedWithMe).toBe('Shared with me')
    expect(Object.keys(computerShareCopy(false)).sort()).toEqual(Object.keys(computerShareCopy(true)).sort())
  })

  it('keeps every sharing phrase free of internal service words and apology forms', () => {
    // The page copies are inline bilingual strings, so the catalog scan cannot check them;
    // this pins the same bar: no internal service names and no C-02/C-03 apology forms.
    for (const english of [false, true]) {
      for (const value of Object.values(computerShareCopy(english))) {
        expect(value).not.toMatch(/\b(?:host|core|node|runtimes?)\b/i)
        expect(value).not.toMatch(/(?:请稍候|请稍等|请重试|抱歉|Oops)/)
      }
    }
  })
})

describe('desktop sharing adapter', () => {
  it('stays absent without a renderer window, so the Web bundle never fakes a port', () => {
    expect(typeof window).toBe('undefined')
    expect(desktopComputerSharing()).toBeUndefined()
    expect(desktopRemoteComputer('node_remote')).toBeUndefined()
  })

  it('turns the {nodes: [...]} envelope into the array the page maps', async () => {
    stubWorkbench({ sharing: { sharedNodes: async () => ({ nodes: [
      { nodeId: 'node_shared', displayName: 'Studio', status: 'online', os: 'windows', ownerTenantId: 'tenant-a', scopes: ['computer.view'], computer: { advertised: true, version: 1 } }
    ] }) } })
    const port = desktopComputerSharing()
    expect(port).toBeDefined()
    const nodes = await port!.sharedNodes()
    expect(Array.isArray(nodes)).toBe(true)
    expect(nodes).toEqual([
      { nodeId: 'node_shared', displayName: 'Studio', status: 'online', os: 'windows', computerProtocolVersions: [1], shared: true, ownerTenantId: 'tenant-a', scopes: ['computer.view'] }
    ])
    expect(nodes.find(node => node.nodeId === 'node_shared')?.ownerTenantId).toBe('tenant-a')
  })

  it('refuses a malformed shared-device answer instead of an empty list', async () => {
    for (const answer of [{}, { nodes: 'node_shared' }, { nodes: { 0: { nodeId: 'node_shared' } } }, null, []] as unknown[]) {
      stubWorkbench({ sharing: { sharedNodes: async () => answer } })
      await expect(desktopComputerSharing()!.sharedNodes()).rejects.toMatchObject({ code: 'share_invalid' })
    }
    expect(hostFeatureError(Object.assign(new Error('unreadable'), { code: 'share_invalid' })))
      .toBe('这次共享操作的答复无效，没有显示任何默认值。')
  })

  it('needs both arrays in the shares listing and both receipt fields in a revoke', async () => {
    stubWorkbench({ sharing: { list: async () => ({ shares: [], audit: [] }) } })
    await expect(desktopComputerSharing()!.list('node_a')).resolves.toEqual({ shares: [], audit: [] })
    for (const answer of [{ shares: [] }, { audit: [] }, { shares: {}, audit: [] }, null] as unknown[]) {
      stubWorkbench({ sharing: { list: async () => answer } })
      await expect(desktopComputerSharing()!.list('node_a')).rejects.toMatchObject({ code: 'share_invalid' })
    }
    // A receipt that is not a complete, still-standing grant is never a success.
    for (const answer of [{}, { ...grant(), revokedAt: null }, { ...grant(), revokedAt: undefined }, { ...grant(), grantId: 'grant-2' }] as unknown[]) {
      stubWorkbench({ sharing: { revoke: async () => answer } })
      await expect(desktopComputerSharing()!.revoke('node_a', 'grant-1')).rejects.toMatchObject({ code: 'share_invalid' })
    }
    stubWorkbench({ sharing: { revoke: async () => ({ ...grant(), revokedAt: 1767225700000, revision: 2 }) } })
    await expect(desktopComputerSharing()!.revoke('node_a', 'grant-1')).resolves.toMatchObject({ grantId: 'grant-1', revokedAt: 1767225700000 })
    stubWorkbench({ sharing: { create: async () => ({ grantId: 'grant-1' }) } })
    await expect(desktopComputerSharing()!.create('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.view'] })).rejects.toMatchObject({ code: 'share_invalid' })
  })

  it('keeps one port per bridge object, so a caller may depend on its identity', () => {
    const bridge = { sharedNodes: async () => ({ nodes: [] }), list: async () => ({ shares: [], audit: [] }), create: async () => grant(), revoke: async () => grant() }
    stubWorkbench({ sharing: bridge })
    const first = desktopComputerSharing()
    expect(desktopComputerSharing()).toBe(first)
    // A different bridge is a different port: the cache is per bridge, not global.
    stubWorkbench({ sharing: { ...bridge } })
    expect(desktopComputerSharing()).not.toBe(first)
  })
})

describe('desktop remote computer port', () => {
  it('threads the node id through every assistant call, and keeps approvals on the tenant route', async () => {
    const { calls, bridge } = stubComputer()
    stubWorkbench({ computer: bridge })
    const port = desktopRemoteComputer('node_remote')
    expect(port).toBeDefined()
    expect(port).toBe(desktopRemoteComputer('node_remote'))
    await port!.agents!.list()
    await port!.agents!.grant({ assistantId: 'assistant', deviceId: 'device', scope: 'control', expectedConfigDigest: 'digest', ttlSeconds: 60 })
    await port!.agents!.revoke!('grant-1')
    await port!.agents!.modeStatus!('assistant')
    await port!.agents!.setMode!('assistant', 'full')
    await port!.agents!.approvalsList!('assistant')
    await port!.status()
    await port!.stop('view-1')
    expect(calls).toEqual([
      'agents.list:node_remote',
      'agents.grant:node_remote',
      'agents.revoke:grant-1:node_remote',
      'agents.modeStatus:assistant:node_remote',
      'agents.setMode:assistant:full:node_remote',
      'agents.approvalsList:assistant',
      'status:node_remote',
      'stop:view-1:node_remote'
    ])
  })

  it('refuses a node id that could steer the route', () => {
    stubWorkbench({ computer: stubComputer().bridge })
    expect(() => desktopRemoteComputer('../node_remote')).toThrow('执行节点身份无效。')
  })
})
