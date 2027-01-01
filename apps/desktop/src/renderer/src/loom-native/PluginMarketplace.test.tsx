// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { PluginMarketplace } from './PluginMarketplace'

// Exercise the actual disclosure form without depending on portal animation timing.
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null
}))

const skill = {
  id: 'skill:review', kind: 'skill', name: 'Review', slug: 'review', summary: 'Review a change',
  sourceLabel: 'LOOM', defaultLocation: 'host', riskLevel: 'low', installed: false,
  disclosure: { writesMarkdownOnly: true, runsLocalCommand: false, touchesExternalCliConfig: false, summary: 'Review' }
}
const mcp = {
  ...skill, id: 'mcp:demo', kind: 'mcp', name: 'Demo', slug: 'demo', riskLevel: 'high',
  defaultLocation: 'node', transport: 'stdio', defaultEndpoint: 'example', defaultArgs: ['one'],
  disclosure: { ...skill.disclosure, writesMarkdownOnly: false, runsLocalCommand: true }
}
const request = vi.fn()
const onChanged = vi.fn()
const onOpenMcpTab = vi.fn()
const onManageAssistants = vi.fn()
let root: Root
let host: HTMLElement
const byId = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!
const open = async (kind: string) => act(async () => {
  host.querySelector<HTMLButtonElement>('[data-kind="' + kind + '"] [data-testid="marketplace-install"]')!.click()
})
const details = (kind: string) => host.querySelector<HTMLButtonElement>('[data-kind="' + kind + '"] [data-testid="marketplace-details"]')!

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  onChanged.mockClear()
  onOpenMcpTab.mockClear()
  onManageAssistants.mockClear()
  request.mockReset().mockResolvedValueOnce({ source: 'curated', items: [skill, mcp] })
  const client = { request } as unknown as ThreadClient
  await act(async () => root.render(<PluginMarketplace client={client} theme="day" onChanged={onChanged}
    onOpenMcpTab={onOpenMcpTab} onManageAssistants={onManageAssistants}/>))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('discloses permissions before installing and only marks a confirmed Skill as installed', async () => {
  expect(host.querySelectorAll('[data-testid="marketplace-risk"]')).toHaveLength(1)
  expect(host.querySelector('.ln-market-notes')).toBeNull()
  expect(host.textContent).not.toContain('Skill 是给助手看的说明')
  expect(byId('marketplace-install').classList.contains('is-primary')).toBe(true)
  expect(host.querySelector('.ln-market-result')).toBeNull()
  await open('skill')
  expect(byId('marketplace-disclosure').textContent).toContain('只保存 Markdown 文件。')
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce({ status: 'installed' })
  await act(async () => byId('marketplace-confirm').click())
  expect(request).toHaveBeenLastCalledWith('marketplace.skill.install', { itemId: skill.id })
  expect(host.querySelector('[data-kind="skill"]')?.getAttribute('data-installed')).toBe('true')
  expect(host.querySelector('.ln-market-result')?.textContent).toContain('已安装，去分配给助手')
  expect(byId('marketplace-install').disabled).toBe(true)
  expect(onChanged).toHaveBeenCalledOnce()
  expect(onManageAssistants).not.toHaveBeenCalled()
  await act(async () => { host.querySelector<HTMLButtonElement>('.ln-market-result button')!.click() })
  expect(onManageAssistants).toHaveBeenCalledOnce()
})

it('leaves a newly installed MCP disabled and opens tools only on request', async () => {
  request.mockResolvedValueOnce({ servers: [], configDigest: 'first', permissionIssue: false })
  await open('mcp')
  request.mockResolvedValueOnce({ status: 'ok', configDigest: 'second', config: { servers: [], configDigest: 'second', permissionIssue: false } })
  await act(async () => byId('marketplace-confirm').click())
  expect(host.querySelector('.ln-market-result')?.textContent).toContain('已安装，尚未启用')
  expect(onOpenMcpTab).not.toHaveBeenCalled()
  await act(async () => { host.querySelector<HTMLButtonElement>('.ln-market-result button')!.click() })
  expect(onOpenMcpTab).toHaveBeenCalledOnce()
  expect(request.mock.calls.map(([method]) => method)).toEqual(['marketplace.catalog.list', 'mcp.config.get', 'marketplace.mcp.install'])
})

it('shows the command and location, and does not report a config conflict as an installation', async () => {
  request.mockResolvedValueOnce({ servers: [], configDigest: 'first', permissionIssue: false })
  await open('mcp')
  expect(request).toHaveBeenLastCalledWith('mcp.config.get')
  expect(byId('marketplace-disclosure').textContent).toContain('使用时会运行系统命令。')
  expect(byId('marketplace-execution-location').textContent).toContain('本机与设备')
  request.mockResolvedValueOnce({ status: 'conflict', actualConfigDigest: 'second' })
  await act(async () => byId('marketplace-confirm').click())
  expect(request).toHaveBeenLastCalledWith('marketplace.mcp.install', {
    itemId: mcp.id, name: 'demo', executionLocation: 'node', expectedConfigDigest: 'first', args: ['one']
  })
  expect(byId('marketplace-confirm').disabled).toBe(true)
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  expect(onChanged).not.toHaveBeenCalled()
})

it('opens real details for installed and uninstalled items and returns focus to the toggle when collapsed', async () => {
  request.mockResolvedValueOnce({ source: 'curated', items: [skill, {
    ...mcp, sourceLabel: 'Community · Demo', sourceUrl: 'https://example.com/demo', installed: true
  }] })
  await act(async () => { byId('marketplace-refresh').click() })
  expect(host.querySelectorAll('[data-testid="marketplace-card"]')).toHaveLength(2)
  const callsAfterRefresh = request.mock.calls.length

  const skillCard = host.querySelector('[data-kind="skill"]')!
  const skillToggle = details('skill')
  const skillRegion = document.getElementById(skillToggle.getAttribute('aria-controls')!)!
  expect(skillToggle.getAttribute('aria-expanded')).toBe('false')
  expect(skillRegion.hidden).toBe(true)
  expect(skillCard.querySelector('[data-testid="marketplace-card-disclosure"]')).toBeNull()
  await act(async () => { skillToggle.click() })
  expect(skillToggle.getAttribute('aria-expanded')).toBe('true')
  expect(skillRegion.hidden).toBe(false)
  const skillDisclosure = skillCard.querySelector('[data-testid="marketplace-card-disclosure"]')!
  expect(skillDisclosure.textContent).toContain('来源：LOOM')
  expect(skillDisclosure.textContent).toContain('风险：低风险')
  expect(skillDisclosure.textContent).toContain('安装状态：未安装')
  expect(skillDisclosure.textContent).toContain('只保存 Markdown 文件。')

  host.querySelector<HTMLInputElement>('[data-testid="marketplace-search"]')!.focus()
  await act(async () => { skillToggle.click() })
  expect(skillToggle.getAttribute('aria-expanded')).toBe('false')
  expect(skillRegion.hidden).toBe(true)
  expect(document.activeElement).toBe(skillToggle)

  const mcpCard = host.querySelector('[data-kind="mcp"]')!
  const mcpToggle = details('mcp')
  await act(async () => { mcpToggle.click() })
  const mcpDisclosure = mcpCard.querySelector('[data-testid="marketplace-card-disclosure"]')!
  expect(mcpDisclosure.textContent).toContain('来源：Community · Demo')
  expect(mcpDisclosure.textContent).toContain('风险：高风险')
  expect(mcpDisclosure.textContent).toContain('安装状态：已安装')
  expect(mcpDisclosure.textContent).toContain('MCP 默认停用；安装不代表已启用或已授权，启用和分配需单独确认。')
  expect(mcpDisclosure.textContent).toContain('来源链接：https://example.com/demo')
  expect(request.mock.calls.length).toBe(callsAfterRefresh)
})

it('latches repeated confirm clicks and ignores a late receipt from a replaced client without echoing form entries', async () => {
  const httpMcp = {
    ...mcp, id: 'mcp:remote', slug: 'remote', name: 'Remote', transport: 'http' as const,
    defaultLocation: 'host' as const, defaultEndpoint: 'https://example.com/mcp', defaultArgs: [],
    requiredHeaderKeys: ['Authorization'],
    disclosure: { ...mcp.disclosure, runsLocalCommand: false, accessesRemoteNetwork: true, requiresCredentials: true }
  }
  let finishA!: (value: unknown) => void
  const pendingA = new Promise(resolve => { finishA = resolve })
  const requestA = vi.fn()
    .mockResolvedValueOnce({ source: 'curated', items: [httpMcp] })
    .mockResolvedValueOnce({ servers: [], configDigest: 'digest-a', path: '/tmp/mcp.json', exists: true, publicConfigJson: '{}', permissionIssue: false })
    .mockReturnValueOnce(pendingA)
  const clientA = { request: requestA } as unknown as ThreadClient
  await act(async () => root.render(<PluginMarketplace client={clientA} theme="day" onChanged={onChanged}/>))
  await open('mcp')
  expect(requestA.mock.calls[1]).toEqual(['mcp.config.get'])
  const auth = host.querySelector<HTMLInputElement>('input[name="headers:Authorization"]')!
  expect(auth).not.toBeNull()
  auth.value = 'synthetic-header-secret'
  const extra = document.createElement('input')
  extra.name = 'headers:Unlisted'
  extra.value = 'not-sent'
  auth.closest('form')!.append(extra)

  const confirm = byId('marketplace-confirm')
  await act(async () => { confirm.click(); confirm.click() })
  const installCalls = () => requestA.mock.calls.filter(call => call[0] === 'marketplace.mcp.install')
  expect(installCalls()).toHaveLength(1)
  const installCall = installCalls()[0][1] as Record<string, unknown>
  expect(installCall).toEqual({
    itemId: httpMcp.id, expectedConfigDigest: 'digest-a', name: 'remote', executionLocation: 'host',
    endpoint: 'https://example.com/mcp', headers: [{ key: 'Authorization', value: 'synthetic-header-secret' }]
  })
  expect(JSON.stringify(installCall)).not.toContain('not-sent')
  expect(confirm.disabled).toBe(true)
  expect(host.textContent).not.toContain('synthetic-header-secret')
  expect(host.textContent).not.toContain('not-sent')

  const requestB = vi.fn().mockResolvedValueOnce({ source: 'curated', items: [{ ...httpMcp, installed: false }] })
  const clientB = { request: requestB } as unknown as ThreadClient
  onChanged.mockClear()
  await act(async () => root.render(<PluginMarketplace client={clientB} theme="day" onChanged={onChanged}/>))
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(host.textContent).not.toContain('synthetic-header-secret')
  expect(requestB.mock.calls).toEqual([['marketplace.catalog.list', { kind: 'all' }]])

  await act(async () => {
    finishA({ status: 'ok', configDigest: 'digest-next', config: {
      servers: [], configDigest: 'digest-next', path: '/tmp/mcp.json', exists: true, publicConfigJson: '{}', permissionIssue: false
    } })
    await pendingA
  })
  expect(onChanged).not.toHaveBeenCalled()
  expect(host.querySelector('[data-kind="mcp"]')?.getAttribute('data-installed')).toBe('false')
  expect(host.textContent).not.toContain('已安装，尚未启用')
  expect(host.textContent).not.toContain('synthetic-header-secret')
})
