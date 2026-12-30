// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from '@contracts'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { ComputerAgentAccess, computerAgentMaxGrantSeconds } from './ComputerAgentAccess'
import { ComputerPanel } from './ComputerPanel'
import type { ComputerAgentPort, ComputerPort } from './host-services'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const agent = { agentId: 'solo', displayName: 'Solo', runtimeConfiguration: { adapterKind: 'pi' } } as unknown as AgentProfile
let host: HTMLDivElement, root: Root
async function flushPromises(): Promise<void> { for (let step = 0; step < 12; step += 1) await Promise.resolve() }
beforeEach(() => { vi.useFakeTimers(); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers() })

describe('computer approval polling', () => {
  it('still shows the approval card when each poll response takes longer than the 2s interval', async () => {
    const pending: Array<(value: unknown) => void> = []
    const approvalsList = vi.fn(() => new Promise(resolve => { pending.push(resolve) }))
    const device = { deviceId: 'screen', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const expiresAt = Date.now() + 60_000
    const grant = { assistantId: 'solo', deviceId: 'screen', nodeId: null, grantId: 'g',
      serverId: null, scope: 'control', state: 'active', expiresAt, validForSeconds: 60 }
    const port = {
      list: vi.fn().mockResolvedValue({ grants: [grant], limits: { configured: true, reason: null, maxGrants: 4, maxGrantSeconds: 300, runtimes: ['pi'], piEnabled: true } }),
      approvalsList
    } as unknown as ComputerAgentPort
    const onTarget = vi.fn()
    await act(async () => { const client = {} as ThreadClient
    root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} onTarget={onTarget} theme="day"/></ThreadClientProvider>) })
    expect(approvalsList).toHaveBeenCalledTimes(1)
    // Two more 2s ticks pass while the first response is still outstanding (2.5s latency).
    await act(async () => { vi.advanceTimersByTime(2000) })
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(approvalsList).toHaveBeenCalledTimes(1)
    await act(async () => { pending[0]({ items: [{ approvalId: 'a1', assistantId: 'solo', grantId: 'g', nodeId: null, digest: 'd'.repeat(64),
      tool: 'computer.input', summary: '点击屏幕中央', createdAt: 1, expiresAt, status: 'pending' }] }) })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.textContent).toContain('助手请求操作电脑')
    expect(host.textContent).toContain('点击屏幕中央')
    expect(onTarget).toHaveBeenLastCalledWith(expect.objectContaining({ approvalId: 'a1', grantId: 'g' }))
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
    const mcpRead = vi.fn(() => new Promise(resolve => { finish = resolve }))
    const request = vi.fn(async (method: string) => {
      if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
      if (method === 'mcp.config.get') return mcpRead()
      throw new Error('Unexpected test request')
    })
    const client = { request } as unknown as ThreadClient
    const list = vi.fn().mockResolvedValue({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } })
    const port = { list } as unknown as ComputerAgentPort
    const a = { deviceId: 'screen-a', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const b = { ...a, deviceId: 'screen-b' }
    const show = async (device: typeof a, nodeId: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} nodeId={nodeId} theme="day"/></ThreadClientProvider>)
    })
    await show(a, 'node-a')
    await act(async () => { await flushPromises() })
    expect(list).toHaveBeenCalledTimes(1)
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!.click() })
    expect(mcpRead).toHaveBeenCalledTimes(1)
    await show(b, 'node-b')
    expect(list).toHaveBeenCalledTimes(2)
    await act(async () => { finish({ configDigest: 'd'.repeat(64), servers: [] }); await flushPromises() })
    expect(mcpRead).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['preferences.tasks.get', 'mcp.config.get'])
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

  it('shows only cards bound to this screen and never reopens a decided target from an old poll', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const grant = { assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', grantId: 'g',
      scope: 'control', state: 'active', expiresAt: Date.now() + 60_000 }
    const here = { approvalId: 'one', assistantId: 'solo', grantId: 'g', nodeId: 'node-a', digest: 'd'.repeat(64),
      tool: 'computer.input', summary: '本机操作', status: 'pending', x: 12, y: 17, expiresAt: grant.expiresAt }
    const elsewhere = { ...here, approvalId: 'two', grantId: 'other', nodeId: 'node-b', summary: '其他设备', x: 90 }
    const local = { ...here, approvalId: 'local', grantId: 'desk', nodeId: null, summary: '本地屏幕' }
    const result = { items: [elsewhere, here, here, local, { ...here, approvalId: 'three', assistantId: 'another' }] }
    let finish!: (value: typeof result) => void
    // Six switches each answer with the current mock answer; only the poll after the final
    // switch hangs, so late-old-response is tested against the live screen.
    let call = 0
    const approvalsList = vi.fn(() => new Promise(resolve => {
      call += 1
      if (call === 7) { finish = resolve; return }
      resolve(result)
    }))
    const decideApproval = vi.fn().mockResolvedValue({ approvalId: 'one', status: 'denied' })
    const port = { approvalsList, decideApproval, list: async () => ({ grants: [grant, { ...grant, grantId: 'desk', nodeId: null }],
      limits: { configured: true, runtimes: ['pi'], piEnabled: true } }) } as unknown as ComputerAgentPort
    const onTarget = vi.fn()
    const show = async (deviceId: string, nodeId?: string) => {
      await act(async () => {
        root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
          device={{ ...device, deviceId }} nodeId={nodeId} onTarget={onTarget} theme="day"/></ThreadClientProvider>)
      })
      await act(async () => { await flushPromises() })
    }
    await show('screen', 'node-a')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.querySelector('.ln-approval-request')?.textContent).toContain(here.summary)
    expect(host.textContent).not.toContain(elsewhere.summary)
    expect(host.textContent).not.toContain(local.summary)
    expect(onTarget).toHaveBeenLastCalledWith(here)
    await show('screen', 'node-b')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show('different', 'node-a')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show('screen')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.querySelector('.ln-approval-request')?.textContent).toContain(local.summary)
    expect(onTarget).toHaveBeenLastCalledWith(local)
    await show('builtin:desktop')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show('screen', 'node-a')
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.querySelector('.ln-approval-request')?.textContent).toContain(here.summary)
    expect(onTarget).toHaveBeenLastCalledWith(here)
    expect(approvalsList).toHaveBeenCalledTimes(6)
    await act(async () => { vi.advanceTimersByTime(4000) })
    // One poll started at the first 2s tick and is still outstanding; the next tick is
    // single-flight and does not start another.
    expect(approvalsList).toHaveBeenCalledTimes(7)
    const card = host.querySelector('.ln-approval-request')!
    const deny = [...card.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '拒绝')!
    await act(async () => { deny.click(); await flushPromises() })
    expect(decideApproval).toHaveBeenCalledTimes(1)
    expect(decideApproval).toHaveBeenCalledWith('one', 'deny', 'once', here.digest)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    await act(async () => { finish(result); await flushPromises() })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(host.textContent).not.toContain(here.summary)
    expect(host.textContent).not.toContain(elsewhere.summary)
    expect(onTarget).toHaveBeenLastCalledWith(null)
  })

  it('keeps two devices on the same node isolated: different device grants never show or get decided', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const now = Date.now()
    const grantA = { assistantId: 'solo', deviceId: 'screen-a', nodeId: 'node-a', grantId: 'ga',
      scope: 'control', state: 'active', expiresAt: now + 60_000 }
    const grantB = { ...grantA, deviceId: 'screen-b', grantId: 'gb' }
    const approvalA = { approvalId: 'pa', assistantId: 'solo', grantId: 'ga', nodeId: 'node-a', digest: 'a'.repeat(64),
      tool: 'computer.input', summary: 'A 屏幕点击', status: 'pending', createdAt: now, expiresAt: now + 60_000 }
    const approvalB = { ...approvalA, approvalId: 'pb', grantId: 'gb', digest: 'b'.repeat(64), summary: 'B 屏幕点击' }
    const mismatched = { ...approvalA, approvalId: 'pc', grantId: 'g-other', summary: '别的授权' }
    const decideApproval = vi.fn(async (approvalId: string) => ({ approvalId, status: 'approved' as const }))
    const port = { approvalsList: vi.fn(async () => ({ items: [approvalA, approvalB, mismatched] })), decideApproval,
      list: vi.fn(async () => ({ grants: [grantA, grantB], limits: { configured: true, runtimes: ['pi'], piEnabled: true } })) } as unknown as ComputerAgentPort
    const onTarget = vi.fn()
    const show = async (deviceId: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
        device={{ deviceId, platform: 'linux', bounds }} nodeId="node-a" onTarget={onTarget} theme="day"/></ThreadClientProvider>)
    })
    await show('screen-a')
    await act(async () => { await flushPromises() })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.textContent).toContain('A 屏幕点击')
    expect(host.textContent).not.toContain('B 屏幕点击')
    expect(host.textContent).not.toContain('别的授权')
    expect(onTarget).toHaveBeenLastCalledWith(approvalA)
    const allow = [...host.querySelectorAll<HTMLButtonElement>('.ln-approval-request button')].find(button => button.textContent === '允许这一步')!
    await act(async () => { allow.click() })
    expect(decideApproval).toHaveBeenCalledTimes(1)
    expect(decideApproval).toHaveBeenCalledWith('pa', 'approve', 'once', approvalA.digest)
    await show('screen-b')
    await act(async () => { await flushPromises() })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.textContent).toContain('B 屏幕点击')
    expect(host.textContent).not.toContain('A 屏幕点击')
    expect(onTarget).toHaveBeenLastCalledWith(approvalB)
  })

  it('revalidates after switching device and ignores a late poll from the previous device', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const now = Date.now()
    const grantA = { assistantId: 'solo', deviceId: 'screen-a', nodeId: 'node-a', grantId: 'ga',
      scope: 'control', state: 'active', expiresAt: now + 60_000 }
    const approvalA = { approvalId: 'pa', assistantId: 'solo', grantId: 'ga', nodeId: 'node-a', digest: 'a'.repeat(64),
      tool: 'computer.input', summary: 'A 屏幕点击', status: 'pending', createdAt: now, expiresAt: now + 60_000 }
    let finishOld!: (value: { items: unknown[] }) => void
    const approvalsList = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
      .mockResolvedValue({ items: [] })
    const decideApproval = vi.fn()
    const port = { approvalsList, decideApproval,
      list: vi.fn(async () => ({ grants: [grantA], limits: { configured: true, runtimes: ['pi'], piEnabled: true } })) } as unknown as ComputerAgentPort
    const onTarget = vi.fn()
    const show = async (deviceId: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
        device={{ deviceId, platform: 'linux', bounds }} nodeId="node-a" onTarget={onTarget} theme="day"/></ThreadClientProvider>)
    })
    await show('screen-a')
    expect(approvalsList).toHaveBeenCalledTimes(1)
    await show('screen-b')
    await act(async () => { await flushPromises() })
    expect(approvalsList).toHaveBeenCalledTimes(2)
    await act(async () => { finishOld({ items: [approvalA] }); await flushPromises() })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('idle')
  })

  it('explains isolated builtin:desktop separately from the local screen and remote nodes', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const now = Date.now()
    const port = { list: vi.fn(async () => ({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } })) } as unknown as ComputerAgentPort
    const show = async (deviceId: string, nodeId?: string) => act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
        device={{ deviceId, platform: 'linux', bounds }} nodeId={nodeId} theme="day"/></ThreadClientProvider>)
    })
    await show('builtin:desktop')
    await act(async () => { await flushPromises() })
    expect(host.textContent).toContain('本次授权只操作云桌面，不移动本机鼠标和键盘')
    expect(host.textContent).toContain('本机电脑授权需另行单独授予，互不通用')
    expect(host.textContent).not.toContain('当前电脑不支持后台操作')
    expect(host.textContent).not.toContain('本机授权与 builtin:desktop 云桌面授权分开')
    await show('local-screen')
    await act(async () => { await flushPromises() })
    expect(host.textContent).toContain('当前电脑不支持后台操作')
    expect(host.textContent).toContain('本机授权与 builtin:desktop 云桌面授权分开')
    expect(host.textContent).not.toContain('本次授权只操作云桌面')
    // A remote node reusing the string is not the isolated built-in desktop.
    await show('builtin:desktop', 'node-a')
    await act(async () => { await flushPromises() })
    expect(host.textContent).not.toContain('不移动本机鼠标')
    expect(host.textContent).toContain('不同设备与 builtin:desktop 云桌面的授权分开')
  })

  it('requires both approval and grant deadlines to be live before showing a card', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const now = Date.now()
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const grant = { assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', grantId: 'g',
      serverId: null, scope: 'control', state: 'active', expiresAt: now + 60_000, validForSeconds: 60 }
    const approval = { approvalId: 'pa', assistantId: 'solo', grantId: 'g', nodeId: 'node-a', digest: 'a'.repeat(64),
      tool: 'computer.input', summary: '有效操作', status: 'pending', createdAt: now, expiresAt: now + 60_000 }
    const decideApproval = vi.fn()
    const onTarget = vi.fn()
    const show = async (grants: unknown[], items: unknown[]) => {
      const port = { approvalsList: vi.fn(async () => ({ items })), decideApproval,
        list: vi.fn(async () => ({ grants, limits: { configured: true, runtimes: ['pi'], piEnabled: true } })) } as unknown as ComputerAgentPort
      await act(async () => {
        root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
          device={device} nodeId="node-a" onTarget={onTarget} theme="day"/></ThreadClientProvider>)
      })
      await act(async () => { await flushPromises() })
    }
    await show([grant], [approval])
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(host.querySelector('.ln-approval-request')?.textContent).toContain('有效操作')
    expect(onTarget).toHaveBeenLastCalledWith(approval)
    // Approval is live, but its grant has expired or been revoked: never shown, and the old target is cleared.
    await show([{ ...grant, expiresAt: now - 1 }], [approval])
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(host.textContent).not.toContain('有效操作')
    expect(onTarget).toHaveBeenLastCalledWith(null)
    await show([{ ...grant, state: 'revoked' }], [approval])
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(onTarget).toHaveBeenLastCalledWith(null)
    // Grant is live again, but the approval's own deadline is zero or past: never shown, and the target is cleared.
    await show([grant], [approval])
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(onTarget).toHaveBeenLastCalledWith(approval)
    await show([grant], [{ ...approval, approvalId: 'zero', expiresAt: 0 }, { ...approval, approvalId: 'past', expiresAt: now - 1, summary: '过期操作' }])
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(host.textContent).not.toContain('有效操作')
    expect(host.textContent).not.toContain('过期操作')
    expect(decideApproval).not.toHaveBeenCalled()
    expect(onTarget).toHaveBeenLastCalledWith(null)
  })

  it.each(['approval', 'grant'])('revalidates the %s deadline on click before the next clock tick', async deadline => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const now = Date.now()
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const grant = { assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', grantId: 'g',
      serverId: null, scope: 'control', state: 'active', expiresAt: now + (deadline === 'grant' ? 500 : 60_000), validForSeconds: 60 }
    const approval = { approvalId: 'pa', assistantId: 'solo', grantId: 'g', nodeId: 'node-a', digest: 'a'.repeat(64),
      tool: 'computer.input', summary: '即将过期操作', status: 'pending', createdAt: now,
      expiresAt: now + (deadline === 'approval' ? 500 : 60_000) }
    const decideApproval = vi.fn().mockResolvedValue({ approvalId: 'pa', status: 'approved' })
    const port = { approvalsList: vi.fn(async () => ({ items: [approval] })), decideApproval,
      list: vi.fn(async () => ({ grants: [grant], limits: { configured: true, runtimes: ['pi'], piEnabled: true } })) } as unknown as ComputerAgentPort
    const onTarget = vi.fn()
    await act(async () => {
      root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
        device={device} nodeId="node-a" onTarget={onTarget} theme="day"/></ThreadClientProvider>)
    })
    await act(async () => { await flushPromises() })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(1)
    expect(onTarget).toHaveBeenLastCalledWith(approval)
    // After 600ms one deadline has expired, but the 1s render clock has not ticked yet,
    // so the card is still on screen. Clicking it must revalidate and send nothing.
    await act(async () => { vi.advanceTimersByTime(600) })
    const allow = [...host.querySelectorAll<HTMLButtonElement>('.ln-approval-request button')].find(button => button.textContent === '允许这一步')!
    await act(async () => { allow.click(); await flushPromises() })
    expect(decideApproval).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(host.querySelectorAll('.ln-approval-request')).toHaveLength(0)
    expect(onTarget).toHaveBeenLastCalledWith(null)
  })

  it('confirms assistant, computer, scope and the Host maximum before granting', async () => {
    const client = { request: vi.fn(async () => ({ configDigest: 'd'.repeat(64), servers: [] })) } as unknown as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const now = Date.now()
    const created = { grantId: 'g1', assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', serverId: null,
      scope: 'control', state: 'active', expiresAt: now + 120_000, validForSeconds: 120 }
    const list = vi.fn()
      .mockResolvedValueOnce({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 120 } })
      .mockResolvedValue({ grants: [created], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 120 } })
    const grant = vi.fn().mockResolvedValue(created)
    const port = { list, grant } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
      device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    expect(host.textContent).toContain('每次最长 2 分钟')
    expect(host.textContent).not.toContain('五分钟')
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '授权电脑操作')!.click() })
    await act(async () => { await flushPromises() })
    const confirmCard = document.querySelector('[data-confirm="grant"]')!
    expect(confirmCard.querySelector('[data-confirm-field="assistant"]')?.textContent).toContain('Solo')
    expect(confirmCard.querySelector('[data-confirm-field="device"]')?.textContent).toContain('远程设备')
    expect(confirmCard.querySelector('[data-confirm-field="device"]')?.textContent).toContain('node-a')
    expect(confirmCard.querySelector('[data-confirm-field="device"]')?.textContent).toContain('screen')
    expect(confirmCard.querySelector('[data-confirm-field="scope"]')?.textContent).toContain('查看与点击、输入')
    expect(confirmCard.querySelector('[data-confirm-field="duration"]')?.textContent).toContain('2 分钟')
    expect(confirmCard.textContent).not.toContain('五分钟')
    expect(document.querySelector('[data-slot="dialog"]')?.textContent).toContain('本次授权最长 2 分钟')
    await act(async () => { [...document.querySelectorAll('button')].find(button => button.textContent === '允许本次')!.click() })
    await act(async () => { await flushPromises() })
    expect(grant).toHaveBeenCalledWith({ assistantId: 'solo', deviceId: 'screen', scope: 'control', expectedConfigDigest: 'd'.repeat(64), ttlSeconds: 120 })
    expect(host.textContent).toContain('已授权。下次发消息时，助手就能使用电脑工具。')
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('active')
  })

  it('does not invalidate the first mode receipt on a second click in the same turn', async () => {
    const client = {} as ThreadClient
    const setMode = vi.fn(async () => ({ assistantId: 'solo', mode: 'full' }))
    const port = { list: vi.fn(async () => ({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } })),
      modeStatus: vi.fn(async () => ({ assistantId: 'solo', mode: 'ask' })), setMode } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client}
      agent={agent} allowModeChange device={null} theme="day"/></ThreadClientProvider>) })
    const full = [...host.querySelectorAll('button')].find(button => button.textContent === '全权限')!
    await act(async () => { full.click(); full.click(); await flushPromises() })
    expect(setMode).toHaveBeenCalledTimes(1)
    expect(full.classList.contains('is-primary')).toBe(true)
  })

  it('never requests longer than the product limit, even if a server offers more', () => {
    const limits = { configured: true, reason: null, maxGrants: 64, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 3600 }
    expect(computerAgentMaxGrantSeconds(limits)).toBe(300)
    expect(computerAgentMaxGrantSeconds({ ...limits, maxGrantSeconds: 90 })).toBe(90)
    expect(computerAgentMaxGrantSeconds(undefined)).toBeNull()
  })

  it('refuses to open a grant when the Host publishes no positive maximum', async () => {
    const client = {} as ThreadClient
    const device = { deviceId: 'screen', platform: 'linux', bounds: { x: 0, y: 0, width: 800, height: 600 } }
    const port = { list: vi.fn().mockResolvedValue({ grants: [], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 0 } }) } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent} device={device} theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    expect(host.textContent).toContain('当前连接未公布最长授权时长，暂时无法发起授权。')
    expect(host.textContent).not.toContain('五分钟')
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '授权查看')!.disabled).toBe(true)
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '授权电脑操作')!.disabled).toBe(true)
  })

  it('sends at most one grant and one revoke from two clicks in the same tick', async () => {
    const client = { request: vi.fn(async () => ({ configDigest: 'd'.repeat(64), servers: [] })) } as unknown as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const now = Date.now()
    const limits = { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 }
    const created = { grantId: 'g1', assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', serverId: null,
      scope: 'view', state: 'active', expiresAt: now + 300_000, validForSeconds: 300 }
    let finishGrant!: (value: unknown) => void
    const grant = vi.fn(() => new Promise(resolve => { finishGrant = resolve }))
    let finishRevoke!: (value: unknown) => void
    const revoke = vi.fn(() => new Promise(resolve => { finishRevoke = resolve }))
    const list = vi.fn()
      .mockResolvedValueOnce({ grants: [], limits })
      .mockResolvedValueOnce({ grants: [created], limits })
      .mockResolvedValueOnce({ grants: [{ ...created, state: 'revoked' }], limits })
      .mockResolvedValueOnce({ grants: [created], limits })
    const port = { list, grant, revoke } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
      device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!.click() })
    await act(async () => { await flushPromises() })
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '允许本次')!
    await act(async () => { confirm.click(); confirm.click() })
    expect(grant).toHaveBeenCalledTimes(1)
    await act(async () => { finishGrant(created); await flushPromises() })
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('active')
    const revokeButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '撤销')!
    await act(async () => { revokeButton.click(); revokeButton.click() })
    expect(revoke).toHaveBeenCalledTimes(1)
    await act(async () => { finishRevoke({ revoked: true, grantId: 'g1' }); await flushPromises() })
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('revoked')
    expect(host.textContent).toContain('已撤销电脑权限。')
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '刷新')!.click(); await flushPromises() })
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('revoked')
    expect(host.querySelector<HTMLButtonElement>('[data-action="revoke-grant"]')?.disabled).toBe(true)
  })

  it('keeps an unconfirmed revoke visible as unconfirmed, reconciles by reading, and never replays', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const now = Date.now()
    const active = { grantId: 'g1', assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', serverId: null,
      scope: 'view', state: 'active', expiresAt: now + 60_000, validForSeconds: 60 }
    const limits = { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 }
    const list = vi.fn().mockResolvedValue({ grants: [active], limits })
    const revoke = vi.fn().mockResolvedValue({ revoked: true, grantId: 'another-grant' })
    const port = { list, revoke } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
      device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    expect(list).toHaveBeenCalledTimes(1)
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '撤销')!.click() })
    await act(async () => { await flushPromises() })
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('尚未确认权限已撤销，请刷新检查。')
    expect(host.textContent).not.toContain('已撤销电脑权限。')
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('active')
    await act(async () => { vi.advanceTimersByTime(6000) })
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('does not claim success when the grant receipt names another node or is already unusable', async () => {
    const client = { request: vi.fn(async () => ({ configDigest: 'd'.repeat(64), servers: [] })) } as unknown as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const now = Date.now()
    const limits = { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 }
    const receipt = { grantId: 'g1', assistantId: 'solo', deviceId: 'screen', nodeId: 'node-b', serverId: null,
      scope: 'view', state: 'active', expiresAt: now + 60_000, validForSeconds: 60 }
    const list = vi.fn()
      .mockResolvedValueOnce({ grants: [], limits })
      .mockResolvedValue({ grants: [], limits })
    const grant = vi.fn().mockResolvedValue(receipt)
    const port = { list, grant } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
      device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === '授权查看')!.click() })
    await act(async () => { await flushPromises() })
    await act(async () => { [...document.querySelectorAll('button')].find(button => button.textContent === '允许本次')!.click() })
    await act(async () => { await flushPromises() })
    expect(grant).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('暂时无法确认授权结果，请刷新后查看。')
    expect(host.textContent).not.toContain('已授权。')
    expect(host.querySelectorAll('.ln-computer-grant-row')).toHaveLength(0)
  })

  it('shows the earlier Host deadline as remaining time and drops usability and success once it passes', async () => {
    const client = {} as ThreadClient
    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const device = { deviceId: 'screen', platform: 'linux', bounds }
    const now = Date.now()
    const grant = { grantId: 'g1', assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a', serverId: null,
      scope: 'control', state: 'active', expiresAt: now + 300_000, validForSeconds: 300, visibleUntil: now + 2000 }
    const port = { list: vi.fn().mockResolvedValue({ grants: [grant], limits: { configured: true, runtimes: ['pi'], piEnabled: true, maxGrantSeconds: 300 } }) } as unknown as ComputerAgentPort
    await act(async () => { root.render(<ThreadClientProvider client={client}><ComputerAgentAccess port={port} client={client} agent={agent}
      device={device} nodeId="node-a" theme="day"/></ThreadClientProvider>) })
    await act(async () => { await flushPromises() })
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('active')
    expect(host.textContent).toContain('剩余约 2 秒')
    await act(async () => { vi.advanceTimersByTime(2500) })
    expect(host.querySelector('.ln-computer-grant-row')?.getAttribute('data-state')).toBe('expired')
    expect(host.querySelector('.ln-computer-agent-access > [role="status"]')?.getAttribute('data-state')).toBe('cleanup')
    expect(host.textContent).not.toContain('剩余约')
    expect(host.textContent).toContain('已失效，可清理')
  })
})
