// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from '@contracts'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { ComputerAgentAccess } from './ComputerAgentAccess'
import type { ComputerAgentPort } from './host-services'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const agent = { agentId: 'solo', displayName: 'Solo', runtimeConfiguration: { adapterKind: 'pi' } } as unknown as AgentProfile
let host: HTMLDivElement, root: Root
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
