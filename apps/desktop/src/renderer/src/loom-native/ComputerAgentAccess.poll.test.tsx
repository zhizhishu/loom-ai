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
})
