// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from '@contracts'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { ComputerAgentAccess } from './ComputerAgentAccess'
import { ComputerPanel } from './ComputerPanel'
import type { ComputerAgentPort, ComputerPort } from './host-services'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const agent = { agentId: 'solo', displayName: 'Solo', runtimeConfiguration: { adapterKind: 'pi' } } as unknown as AgentProfile
let host: HTMLDivElement, root: Root
async function flushPromises(): Promise<void> { for (let step = 0; step < 6; step += 1) await Promise.resolve() }
beforeEach(() => { vi.useFakeTimers(); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers() })

describe('computer approval polling', () => {
  it('still shows the approval card when each poll response takes longer than the 2s interval', async () => {
    const pending: Array<(value: unknown) => void> = []
    const approvalsList = vi.fn(() => new Promise(resolve => { pending.push(resolve) }))
    const port = {
      list: vi.fn().mockResolvedValue({ grants: [], limits: { configured: true, reason: null, maxGrants: 4, maxGrantSeconds: 300, runtimes: ['pi'], piEnabled: true } }),
      approvalsList
    } as unknown as ComputerAgentPort
    await act(async () => { const client = {} as ThreadClient
    root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={null} theme="day"/></ThreadClientProvider>) })
    expect(approvalsList).toHaveBeenCalledTimes(1)
    // Two more 2s ticks pass while the first response is still outstanding (2.5s latency).
    await act(async () => { vi.advanceTimersByTime(2000) })
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(approvalsList).toHaveBeenCalledTimes(1)
    await act(async () => { pending[0]({ items: [{ approvalId: 'a1', assistantId: 'solo', grantId: 'g', digest: 'd'.repeat(64),
      tool: 'computer.input', summary: '点击屏幕中央', createdAt: 1, expiresAt: 2, status: 'pending' }] }) })
    expect(host.textContent).toContain('助手请求操作电脑')
    expect(host.textContent).toContain('点击屏幕中央')
  })

  it('shows and revokes only the grant bound to the current node and device', async () => {
    const client = {} as ThreadClient
    const device = { deviceId: 'screen', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const expiresAt = Date.now() + 60_000
    const grant = { assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', grantId: 'ga',
      scope: 'control', state: 'active', expiresAt }
    const otherNode = { ...grant, grantId: 'gb', nodeId: 'node-b' }
    const revoke = vi.fn(async (grantId: string) => ({ revoked: true, grantId }))
    const port = {
      list: vi.fn().mockResolvedValue({ grants: [grant, otherNode], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } }),
      revoke
    } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    expect(host.querySelectorAll('.ln-computer-grant-row[data-scope]')).toHaveLength(1)
    expect(host.textContent).toContain('查看与点击、输入')
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('control')
    const revokeButton = [...host.querySelectorAll('button')].find(button => button.textContent === '撤销')!
    await act(async () => { revokeButton.click(); await flushPromises() })
    expect(revoke).toHaveBeenCalledWith('ga')
  })

  it('does not let another node with the same device id block this computer', async () => {
    const client = {} as ThreadClient
    const device = { deviceId: 'screen', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const port = {
      list: vi.fn().mockResolvedValue({ grants: [{ assistantId: 'solo', deviceId: 'screen', nodeId: 'node-b', grantId: 'gb',
        scope: 'control', state: 'active', expiresAt: Date.now() + 60_000 }], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } })
    } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    expect(host.querySelectorAll('.ln-computer-grant-row[data-scope]')).toHaveLength(0)
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('idle')
    const allow = [...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!
    expect(allow.disabled).toBe(false)
  })

  it('drops a pending allow review when the reviewed computer changes', async () => {
    let finish!: (value: unknown) => void
    const request = vi.fn(() => new Promise(resolve => { finish = resolve }))
    const client = { request } as unknown as ThreadClient
    const port = { list: vi.fn().mockResolvedValue({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } }) } as unknown as ComputerAgentPort
    const a = { deviceId: 'screen-a', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const b = { ...a, deviceId: 'screen-b' }
    const show = async (device: typeof a, nodeId: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} nodeId={nodeId} theme="day"/></ThreadClientProvider>)
    })
    await show(a, 'node-a')
    await act(async () => { await flushPromises() })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!.click() })
    expect(request).toHaveBeenCalledTimes(1)
    await show(b, 'node-b')
    await act(async () => { finish({ configDigest: 'd'.repeat(64), servers: [] }); await flushPromises() })
    expect(document.querySelector('[data-slot="dialog"]')).toBeNull()
    expect(host.querySelector('.ln-computer-agent-access')?.getAttribute('data-access-state')).toBe('idle')
    expect([...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!.disabled).toBe(false)
  })

  it('does not apply a late authorization result to the computer now on screen', async () => {
    let finish!: (value: unknown) => void
    const grant = vi.fn(() => new Promise(resolve => { finish = resolve }))
    const port = { list: vi.fn().mockResolvedValue({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } }), grant } as unknown as ComputerAgentPort
    const client = { request: vi.fn(async () => ({ configDigest: 'd'.repeat(64), servers: [] })) } as unknown as ThreadClient
    const a = { deviceId: 'screen-a', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const b = { ...a, deviceId: 'screen-b' }
    const show = async (device: typeof a, nodeId: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} nodeId={nodeId} theme="day"/></ThreadClientProvider>)
    })
    await show(a, 'node-a')
    await act(async () => { await flushPromises() })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!.click() })
    await act(async () => { await flushPromises() })
    const confirm = [...document.querySelectorAll('button')].find(button => button.textContent === '允许本次')!
    await act(async () => { confirm.click() })
    expect(grant).toHaveBeenCalledTimes(1)
    await show(b, 'node-b')
    await act(async () => { finish({ grantId: 'g1', assistantId: 'solo', deviceId: 'screen-a', nodeId: 'node-a', scope: 'view', state: 'active', expiresAt: Date.now() + 60_000 }); await flushPromises() })
    expect(host.textContent).not.toContain('已授权')
    expect(host.querySelectorAll('.ln-computer-grant-row[data-scope]')).toHaveLength(0)
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('idle')
  })

  it('shows the current computer access state, deadline and human takeover pause', async () => {
    const client = {} as ThreadClient
    const device = { deviceId: 'screen', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const now = Date.now()
    const port = { list: vi.fn().mockResolvedValue({ grants: [{ assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', grantId: 'gv',
      scope: 'view', state: 'active', expiresAt: now + 60_000, visibleUntil: now + 30_000 }], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } }) } as unknown as ComputerAgentPort
    const render = async (humanControl: boolean) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} nodeId="node-a" humanControl={humanControl} theme="day"/></ThreadClientProvider>)
    })
    await render(true)
    await act(async () => { await flushPromises() })
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('human-control')
    expect(host.textContent).toContain('助手输入已暂停；交还控制后才会恢复。')
    expect(host.textContent).toContain('剩余约 30 秒')
    await render(false)
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('view')
    expect(host.textContent).toContain('仅查看屏幕')
  })

  it('stops only the current view session from the panel, separate from release and revoke', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const status = { configured: true, ready: true, reason: null, device: { deviceId: 'screen', platform: 'linux', bounds },
      view: null, control: null, serverTime: Date.now(), limits: { maxTextCodepoints: 2048, minFrameIntervalMs: 200, controlTotalSeconds: 300, inputIdleSeconds: 60 } }
    const view = { viewId: 'v1', deviceId: 'screen', platform: 'linux', bounds, expiresAt: Date.now() + 60_000, serverTime: Date.now() }
    const port = {
      status: vi.fn(async () => status), startView: vi.fn(async () => view), frame: vi.fn(() => new Promise(() => {})),
      acquire: vi.fn(), heartbeat: vi.fn(), release: vi.fn(), stop: vi.fn(async () => ({ stopped: true })), input: vi.fn(),
      agents: { list: vi.fn(async () => ({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } })),
        grant: vi.fn(), revoke: vi.fn(), approvalsList: vi.fn(async () => ({ items: [] })) }
    } as unknown as ComputerPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerPanel port={port} client={client} agent={agent} theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '允许本次查看屏幕')!.click() })
    await act(async () => { await flushPromises() })
    expect(port.startView).toHaveBeenCalledWith('screen')
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '断开画面')!.click() })
    await act(async () => { await flushPromises() })
    expect(port.stop).toHaveBeenCalledWith('v1')
    expect(port.release).not.toHaveBeenCalled()
    expect((port.agents as ComputerAgentPort).revoke).not.toHaveBeenCalled()
  })

  it('keeps the tenant cards but only marks this screen, and never reopens a decided target from an old poll', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const grant = { assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', grantId: 'g',
      scope: 'control', state: 'active', expiresAt: Date.now() + 60_000 }
    const here = { approvalId: 'one', assistantId: 'solo', grantId: 'g', nodeId: 'node-a', digest: 'd'.repeat(64),
      tool: 'computer.input', summary: '本机操作', status: 'pending', x: 12, y: 17 }
    const elsewhere = { ...here, approvalId: 'two', grantId: 'other', nodeId: 'node-b', summary: '其他设备', x: 90 }
    const local = { ...here, approvalId: 'local', grantId: 'desk', nodeId: null, summary: '本地屏幕' }
    const result = { items: [elsewhere, here, here, local, { ...here, approvalId: 'three', assistantId: 'another' }] }
    let finish!: (value: typeof result) => void
    const approvalsList = vi.fn().mockResolvedValueOnce(result).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const decideApproval = vi.fn().mockResolvedValue({ approvalId: 'one', status: 'denied' })
    const port = { approvalsList, decideApproval, list: async () => ({ grants: [grant, { ...grant, grantId: 'desk', nodeId: null }],
      limits: { configured: true, runtimes: ['pi'], piEnabled: true } }) } as unknown as ComputerAgentPort
    const onTarget = vi.fn()
    const show = async (deviceId: string, nodeId?: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
        device={{ ...device, deviceId }} nodeId={nodeId} onTarget={onTarget} theme="day"/></ThreadClientProvider>)
    })
    await show('screen', 'node-a')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(3)
    expect(onTarget).toHaveBeenLastCalledWith(here)
    await show('screen', 'node-b')
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show('different', 'node-a')
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show('screen')
    expect(onTarget).toHaveBeenLastCalledWith(local)
    await show('builtin:desktop')
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show('screen', 'node-a')
    expect(onTarget).toHaveBeenLastCalledWith(here)
    await act(async () => { vi.advanceTimersByTime(4000) })
    expect(approvalsList).toHaveBeenCalledTimes(2)
    const card = [...host.querySelectorAll('.ln-approval-request')].find(el => el.textContent?.includes(here.summary))!
    const deny = [...card.querySelectorAll('button')].find(button => button.textContent === '拒绝')!
    await act(async () => { deny.click() })
    expect(decideApproval).toHaveBeenCalledWith('one', 'deny', 'once', here.digest)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await act(async () => { finish(result) })
    expect(host.textContent).not.toContain(here.summary)
    expect(host.textContent).toContain(elsewhere.summary)
    expect(onTarget).toHaveBeenLastCalledWith(null)
  })
})
