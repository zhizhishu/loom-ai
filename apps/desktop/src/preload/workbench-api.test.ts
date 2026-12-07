import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopLoomApi } from './workbench-api'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { on: vi.fn(), invoke: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() }
}))
vi.mock('electron', () => electron)
let api: DesktopLoomApi
beforeAll(async () => {
  await import('./index')
  api = electron.contextBridge.exposeInMainWorld.mock.calls.find(call => call[0] === 'loom')![1] as DesktopLoomApi
})
beforeEach(() => {
  electron.ipcRenderer.invoke.mockReset()
  electron.ipcRenderer.invoke.mockResolvedValue({ ok: true, value: { ready: true } })
})

describe('actual preload workbench API', () => {
  it('exposes fixed methods, not a request/URL proxy', async () => {
    expect(Object.keys(api.workbench).sort()).toEqual(['catalog', 'computer', 'computerNodes', 'importMcp', 'preview', 'sharing'])
    expect(Object.keys(api.workbench.sharing).sort()).toEqual(['create', 'list', 'revoke', 'sharedNodes'])
    await api.workbench.catalog('thread')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'catalog', { threadId: 'thread' })
    await api.workbench.preview('source', 'digest')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'preview', { sourceId: 'source', expectedDigest: 'digest', threadId: undefined })
    await api.workbench.importMcp('source', 'digest', 'config')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'importMcp', { sourceId: 'source', expectedDigest: 'digest', expectedConfigDigest: 'config', threadId: undefined })
    await api.workbench.computerNodes()
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'computerNodes', {})
  })

  it('matches fixed computer operations and forwards frame bytes unchanged', async () => {
    const computer = api.workbench.computer
    const identity = { viewId: 'view', controlId: 'control', generation: 1 }
    const event = { kind: 'wheel' as const, x: 1, y: 2, delta: -1 }
    await computer.status('node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'status', { nodeId: 'node' })
    await computer.startView('device', 'node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'startView', { deviceId: 'device', nodeId: 'node' })
    const bytes = new Uint8Array([137, 80, 78, 71])
    electron.ipcRenderer.invoke.mockResolvedValueOnce({ ok: true, value: { bytes } })
    expect(await computer.frame('view', 'node')).toEqual({ bytes })
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'frame', { viewId: 'view', nodeId: 'node' })
    await computer.acquire('view', 'device', 'node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'acquire', { viewId: 'view', deviceId: 'device', nodeId: 'node' })
    await computer.heartbeat(identity, 'node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'heartbeat', { ...identity, nodeId: 'node' })
    await computer.release(identity, 'node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'release', { ...identity, nodeId: 'node' })
    await computer.stop('view', 'node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'stop', { viewId: 'view', nodeId: 'node' })
    await computer.input(identity, 2, event, 'node')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'input', { ...identity, seq: 2, event, nodeId: 'node' })
  })

  it('keeps every agent method on the same fixed channel', async () => {
    const agents = api.workbench.computer.agents
    await agents.list()
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsList', {})
    const grant = { assistantId: 'assistant', deviceId: 'device', scope: 'control' as const, expectedConfigDigest: 'digest', ttlSeconds: 30, nodeId: 'node' }
    await agents.grant(grant)
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsGrant', grant)
    await agents.revoke('grant')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsRevoke', { grantId: 'grant' })
    await agents.modeStatus('assistant')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentModeStatus', { assistantId: 'assistant' })
    await agents.setMode('assistant', 'full')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentSetMode', { assistantId: 'assistant', mode: 'full' })
    await agents.approvalsList('assistant')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentApprovalsList', { assistantId: 'assistant' })
    await agents.decideApproval('approval', 'approve')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentDecideApproval', { approvalId: 'approval', decision: 'approve', scope: 'once', digest: undefined })
  })

  it('carries the node id on every assistant call so a shared tenant stays on the node routes', async () => {
    const agents = api.workbench.computer.agents
    await agents.list('node_a')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsList', { nodeId: 'node_a' })
    await agents.revoke('grant', 'node_a')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsRevoke', { grantId: 'grant', nodeId: 'node_a' })
    await agents.modeStatus('assistant', 'node_a')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentModeStatus', { assistantId: 'assistant', nodeId: 'node_a' })
    await agents.setMode('assistant', 'full', 'node_a')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentSetMode', { assistantId: 'assistant', mode: 'full', nodeId: 'node_a' })
    // Without a node id the Owner-only family keeps its exact old payloads.
    await agents.list()
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsList', {})
    await agents.revoke('grant')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'agentsRevoke', { grantId: 'grant' })
  })

  it('keeps every device sharing call on the same fixed channel', async () => {
    const sharing = api.workbench.sharing
    await sharing.sharedNodes()
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'sharedComputerNodes', {})
    await sharing.list('node_a')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'sharesList', { nodeId: 'node_a' })
    await sharing.create('node_a', { granteeTenantId: 'tenant-b', scopes: ['computer.view'] })
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'sharesCreate', { granteeTenantId: 'tenant-b', scopes: ['computer.view'], nodeId: 'node_a' })
    await sharing.revoke('node_a', 'grant-1')
    expect(electron.ipcRenderer.invoke).toHaveBeenLastCalledWith('loom:workbench', 'sharesRevoke', { nodeId: 'node_a', grantId: 'grant-1' })
  })

  it('preserves cloneable Host error codes instead of Electron remote errors', async () => {
    electron.ipcRenderer.invoke.mockResolvedValueOnce({ ok: false, code: 'computer_control_held' })
    await expect(api.workbench.computer.acquire('view', 'device')).rejects.toEqual({ code: 'computer_control_held' })
  })
})
