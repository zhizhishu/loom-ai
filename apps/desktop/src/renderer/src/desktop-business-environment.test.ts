import { afterEach, describe, expect, it, vi } from 'vitest'
import { desktopBusinessEnvironment } from './desktop-business-environment'

const identity = { viewId: 'view-1', controlId: 'control-1', generation: 2 }

function installBridge() {
  const computer = {
    status: vi.fn().mockResolvedValue({ ready: true }),
    startView: vi.fn().mockResolvedValue({ viewId: 'view-1' }),
    frame: vi.fn().mockResolvedValue({
      bytes: new Uint8Array([137, 80, 78, 71]),
      bounds: { x: -100, y: 0, width: 100, height: 80 },
      width: 100, height: 80, seq: 3, capturedAt: 123
    }),
    acquire: vi.fn().mockResolvedValue(identity),
    heartbeat: vi.fn().mockResolvedValue(identity),
    release: vi.fn().mockResolvedValue({ released: true }),
    stop: vi.fn().mockResolvedValue({ stopped: true }),
    input: vi.fn().mockResolvedValue({ applied: true, seq: 1, generation: 2 }),
    agents: {
      list: vi.fn().mockResolvedValue({ grants: [] }),
      grant: vi.fn().mockResolvedValue({ grantId: 'grant-1' }),
      revoke: vi.fn().mockResolvedValue({ revoked: true }),
      modeStatus: vi.fn().mockResolvedValue({ mode: 'ask' }),
      setMode: vi.fn().mockResolvedValue({ mode: 'full' }),
      approvalsList: vi.fn().mockResolvedValue({ items: [] }),
      decideApproval: vi.fn().mockResolvedValue({ status: 'approved' })
    }
  }
  const workbench = {
    computer,
    catalog: vi.fn().mockResolvedValue({ items: [] }),
    preview: vi.fn().mockResolvedValue({ available: true }),
    importMcp: vi.fn().mockResolvedValue({ status: 'imported' }),
    computerNodes: vi.fn().mockResolvedValue([{ nodeId: 'node-1' }])
  }
  vi.stubGlobal('window', { loom: { workbench } })
  return workbench
}

afterEach(() => vi.unstubAllGlobals())

describe('production desktopBusinessEnvironment.workbench', () => {
  it('is injected lazily and delegates discovery and local ComputerPort to preload', async () => {
    const bridge = installBridge()
    const workbench = desktopBusinessEnvironment.workbench!
    await workbench.catalog('thread-1')
    await workbench.preview('source', 'digest', 'thread-1')
    await workbench.importMcp('source', 'digest', 'config', 'thread-1')
    expect(bridge.catalog).toHaveBeenCalledWith('thread-1')
    expect(bridge.preview).toHaveBeenCalledWith('source', 'digest', 'thread-1')
    expect(bridge.importMcp).toHaveBeenCalledWith('source', 'digest', 'config', 'thread-1')
    const port = workbench.computer
    await port.status()
    await port.startView('device-1')
    await port.acquire('view-1', 'device-1')
    await port.heartbeat(identity)
    await port.input(identity, 1, { kind: 'wheel', x: 0, y: 0, delta: -1 })
    await port.release(identity)
    await port.stop('view-1')
    expect(bridge.computer.status).toHaveBeenCalledWith(undefined)
    expect(bridge.computer.startView).toHaveBeenCalledWith('device-1', undefined)
    expect(bridge.computer.acquire).toHaveBeenCalledWith('view-1', 'device-1', undefined)
    expect(bridge.computer.heartbeat).toHaveBeenCalledWith(identity, undefined)
    expect(bridge.computer.input).toHaveBeenCalledWith(identity, 1, { kind: 'wheel', x: 0, y: 0, delta: -1 }, undefined)
    expect(bridge.computer.release).toHaveBeenCalledWith(identity, undefined)
    expect(bridge.computer.stop).toHaveBeenCalledWith('view-1', undefined)
  })

  it('turns IPC bytes into a PNG Blob without dropping metadata', async () => {
    const bridge = installBridge()
    const frame = await desktopBusinessEnvironment.workbench!.computer.frame('view-1')
    expect(bridge.computer.frame).toHaveBeenCalledWith('view-1', undefined)
    expect(frame.blob).toBeInstanceOf(Blob)
    expect(frame.blob.type).toBe('image/png')
    expect([...new Uint8Array(await frame.blob.arrayBuffer())]).toEqual([137, 80, 78, 71])
    expect(frame).toMatchObject({ bounds: { x: -100, y: 0, width: 100, height: 80 }, width: 100, height: 80, seq: 3, capturedAt: 123 })
    expect(frame).not.toHaveProperty('bytes')
  })

  it('routes remote controls and grants to the selected node', async () => {
    const bridge = installBridge()
    const workbench = desktopBusinessEnvironment.workbench!
    const port = workbench.remoteComputer!('node-1')
    expect(await workbench.computerNodes!()).toEqual([{ nodeId: 'node-1' }])
    await port.status()
    await port.frame('view-1')
    await port.startView('device-1')
    await port.acquire('view-1', 'device-1')
    await port.heartbeat(identity)
    await port.input(identity, 1, { kind: 'key', key: 'ENTER' })
    await port.release(identity)
    await port.stop('view-1')
    expect(bridge.computer.status).toHaveBeenCalledWith('node-1')
    expect(bridge.computer.frame).toHaveBeenCalledWith('view-1', 'node-1')
    expect(bridge.computer.startView).toHaveBeenCalledWith('device-1', 'node-1')
    expect(bridge.computer.acquire).toHaveBeenCalledWith('view-1', 'device-1', 'node-1')
    expect(bridge.computer.heartbeat).toHaveBeenCalledWith(identity, 'node-1')
    expect(bridge.computer.input).toHaveBeenCalledWith(identity, 1, { kind: 'key', key: 'ENTER' }, 'node-1')
    expect(bridge.computer.release).toHaveBeenCalledWith(identity, 'node-1')
    expect(bridge.computer.stop).toHaveBeenCalledWith('view-1', 'node-1')
    const grant = { assistantId: 'assistant', deviceId: 'device-1', scope: 'control' as const, expectedConfigDigest: 'digest', ttlSeconds: 30 }
    await port.agents!.grant(grant)
    expect(bridge.computer.agents.grant).toHaveBeenCalledWith({ ...grant, nodeId: 'node-1' })
    expect(() => workbench.remoteComputer!('../bad')).toThrow()
  })

  it('delegates all agent operations without exposing credentials', async () => {
    const bridge = installBridge()
    const agents = desktopBusinessEnvironment.workbench!.computer.agents!
    await agents.list()
    await agents.revoke('grant-1')
    await agents.modeStatus!('assistant')
    await agents.setMode!('assistant', 'full')
    await agents.approvalsList!('assistant')
    await agents.decideApproval!('approval', 'approve', 'run', 'digest')
    expect(bridge.computer.agents.list).toHaveBeenCalledOnce()
    expect(bridge.computer.agents.revoke).toHaveBeenCalledWith('grant-1')
    expect(bridge.computer.agents.modeStatus).toHaveBeenCalledWith('assistant')
    expect(bridge.computer.agents.setMode).toHaveBeenCalledWith('assistant', 'full')
    expect(bridge.computer.agents.approvalsList).toHaveBeenCalledWith('assistant')
    expect(bridge.computer.agents.decideApproval).toHaveBeenCalledWith('approval', 'approve', 'run', 'digest')
  })

  it('rejects cancelled frames immediately and discards late IPC replies', async () => {
    const bridge = installBridge()
    const controller = new AbortController()
    controller.abort()
    await expect(desktopBusinessEnvironment.workbench!.computer.frame('view-1', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(bridge.computer.frame).not.toHaveBeenCalled()
    bridge.computer.frame.mockReturnValueOnce(new Promise(() => {}))
    const pending = new AbortController()
    const result = desktopBusinessEnvironment.workbench!.computer.frame('view-1', pending.signal)
    pending.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  })
})
