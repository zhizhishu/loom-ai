// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import type { ExecutionNodeRecord } from '@contracts'
import { ConnectionsSection, DeviceSection, RuntimeSection } from './SettingsMachine'

vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null
}))
vi.mock('./CapabilityHubPanels', () => ({
  CapabilityHubPanel: ({ kind }: { kind: string }) => <section data-hub={kind}/>
}))

const request = vi.fn()
const catalog = vi.fn()
const setHome = vi.fn()
const environment = { client: { request }, workbench: { catalog, setNativeDiscoveryHome: setHome } } as unknown as BusinessEnvironment
const props = { environment, theme: 'day' as const, onChanged() {}, onDirtyChange() {} }
const empty = { protocolVersion: 1, programs: [], items: [], errors: [], home: { root: '/fixture/home', admitted: true }, truncated: { limitHit: false, visited: 0, visitedItems: 0, depth: 0 } }
let host: HTMLElement
let root: Root

function button(label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)
  if (!found) throw Error('missing button: ' + label)
  return found
}
const click = async (element: HTMLElement) => act(async () => { element.click() })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  catalog.mockReset().mockResolvedValue(empty)
  setHome.mockReset()
  request.mockReset().mockRejectedValue(new Error('offline'))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('opens Skills without a filesystem scan and switches global libraries in place', async () => {
  await act(async () => root.render(<ConnectionsSection {...props}/>))
  const tabs = Array.from(host.querySelectorAll('[data-testid^="plugins-"]'))
  expect(tabs.map(tab => tab.getAttribute('data-testid'))).toEqual([
    'plugins-skill', 'plugins-mcp', 'plugins-rule', 'plugins-hook', 'plugins-market', 'plugins-import'
  ])
  expect(host.querySelector('[data-hub="skill"]')).not.toBeNull()
  for (const kind of ['rule', 'hook']) {
    await click(host.querySelector<HTMLButtonElement>(`[data-testid="plugins-${kind}"]`)!)
    expect(host.querySelector(`[data-hub="${kind}"]`)).not.toBeNull()
  }
  expect(catalog).not.toHaveBeenCalled()
})

it('keeps a rejected home change editable; only a confirmed change triggers a rescan', async () => {
  await act(async () => root.render(<ConnectionsSection {...props} initialRuntime="codex-cli"/>))
  expect(catalog).toHaveBeenCalledTimes(1)
  await click(button('设置目录'))
  setHome.mockRejectedValueOnce({ code: 'discovery_home_invalid' })
  await click(button('使用此目录'))
  expect(setHome).toHaveBeenCalledWith('/fixture/home')
  expect(host.querySelector('[role="dialog"] input')).not.toBeNull()
  expect(host.querySelector('[role="status"]')?.textContent).toContain('绝对目录')
  expect(catalog).toHaveBeenCalledTimes(1)
  setHome.mockResolvedValueOnce({ root: '/fixture/auto', mode: 'auto', admitted: true })
  await click(button('恢复自动识别'))
  expect(setHome).toHaveBeenLastCalledWith(null)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(catalog).toHaveBeenCalledTimes(2)
})

it('shows quiet recovery controls on a catalog failure and does not call it an empty library', async () => {
  catalog.mockRejectedValue({ code: 'discovery_home_required' })
  await act(async () => root.render(<ConnectionsSection {...props} initialRuntime="pi"/>))
  expect(host.querySelector('.ln-discovery-note')).not.toBeNull()
  expect(host.textContent).not.toContain('没找到这类能力')
  expect(button('设置目录').disabled).toBe(false)
  await click(button('重新扫描'))
  expect(catalog).toHaveBeenCalledTimes(2)
})

it('shows no tutorials, shell commands or install links in the settings runtime page', async () => {
  await act(async () => root.render(<RuntimeSection {...props} onManageAssistants={() => {}} onConnections={() => {}}/>))
  const rows = host.querySelector('[data-testid="runtime-external"]')!
  expect(rows.querySelectorAll('[data-runtime]')).toHaveLength(4)
  expect(rows.querySelector('a,code,[data-runtime-install-hint],[role="alert"]')).toBeNull()
  expect(host.querySelector('[data-testid="runtime-check-pi"]')).not.toBeNull()
  expect(button('扫描目录').disabled).toBe(false)
  expect(setHome).not.toHaveBeenCalled()
})

it('never upgrades path discovery to a connection, and confirms a check before starting it', async () => {
  const runtimeKind = 'codex-cli'
  let status = 'found_uninspected'
  const methods: string[] = []
  request.mockImplementation(async (method: string) => {
    methods.push(method)
    if (method === 'runtime.status.get') return {
      runtimePlatformAdmission: [{ runtimeKind, platform: 'windows-x64', status: 'qualified' }],
      hostPlatform: 'windows-x64', runtimeDeploymentSelection: { [runtimeKind]: true },
      runtimeAvailability: [{ runtimeKind, status, checking: false, installationId: null,
        discovery: { discoveryStatus: 'found', executablePath: '/fixture/codex' } }]
    }
    if (method === 'runtime.installations.list') return []
    if (method === 'runtime.product.check') {
      status = 'authentication_required'
      return { runtimeKind, scheduled: true, completed: true, ready: false, status: 'stable_failure', outcome: 'stable_failure' }
    }
    throw Error('unexpected method: ' + method)
  })
  await act(async () => root.render(<RuntimeSection {...props} onManageAssistants={() => {}} onConnections={() => {}}/>))
  expect(host.querySelectorAll('[data-runtime]')).toHaveLength(1)
  const row = host.querySelector('[data-runtime="codex-cli"]')!
  expect(row.textContent).toContain('已发现 · 待检查')
  expect(row.querySelector('.is-connected')).toBeNull()
  await click(button('检查'))
  expect(methods).toEqual(['runtime.status.get', 'runtime.installations.list'])
  await click(button('取消'))
  expect(methods).toHaveLength(2)
  await click(button('检查'))
  const confirm = button('开始检查')
  await act(async () => { confirm.click(); confirm.click() })
  expect(methods).toEqual(['runtime.status.get', 'runtime.installations.list', 'runtime.product.check',
    'runtime.status.get', 'runtime.installations.list'])
  expect(request).toHaveBeenCalledWith('runtime.product.check', { runtimeKind })
  expect(row.textContent).toContain('需要登录')
  expect(host.textContent).toContain('Codex 本次检查未通过')
  expect(row.querySelector('.is-connected')).toBeNull()
})

it('binds HTTP detection to the verified owner and drops it on permission loss', async () => {
  const digest = 'revision-1'
  request.mockResolvedValue({ exists: true, configDigest: digest, permissionIssue: false, servers: [{
    serverId: 'http-a', name: 'test', enabled: false, assignedAgentIds: ['agent-1', 'agent-2'], riskLevel: 'standard',
    source: 'manual', transport: 'streamable_http', executionLocation: 'host', endpoint: 'https://fixture.invalid/', definitionJson: '{}'
  }] })
  const render = (owner: boolean) => act(async () => root.render(<ConnectionsSection {...props}
    environment={{ ...environment, admin: owner ? { viewer: { role: 'owner' } } : undefined } as BusinessEnvironment}/>))
  await render(false)
  await click(button('工具 MCP'))
  expect(host.querySelector('.ln-mcp-probe')).toBeNull()
  await render(true)
  expect(host.querySelector('.ln-mcp-probe')).not.toBeNull()
  request.mockResolvedValueOnce({ status: 'reachable', classification: 'mcp_discover', httpStatus: 200, latencyMs: 12 })
  await click(button('检测地址'))
  expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.servers.probe', { serverId: 'http-a', expectedConfigDigest: digest }]])
  expect(host.querySelector('.ln-mcp-probe-result')).not.toBeNull()
  await render(false)
  expect(host.querySelector('.ln-mcp-probe')).toBeNull()
  expect(host.querySelector('[data-enabled="false"]')?.textContent).toContain('2 位助手')
})

function node(patch: Partial<ExecutionNodeRecord> = {}): ExecutionNodeRecord {
  return { nodeId: 'one', pairedAt: '2026-10-01', displayName: 'Desk', role: 'remote', revocable: true,
    activeRuns: [], activeRunCount: 0, clis: [], status: 'online', revokedAt: null,
    os: 'linux', arch: null, lastHeartbeat: null, computer: { advertised: true, version: 1 }, ...patch }
}
const mountNodes = (list: ReturnType<typeof vi.fn>, revoke: ReturnType<typeof vi.fn>) =>
  act(async () => root.render(<DeviceSection {...props} environment={{ ...environment, nodes: { list, revoke } } as unknown as BusinessEnvironment}/>))
const confirmRevoke = () => host.querySelector<HTMLButtonElement>('[role="dialog"] .is-danger')!

it('filters offline and revoked rows without advertising stale screen capabilities', async () => {
  const list = vi.fn().mockResolvedValue({ nodes: [node(), node({ nodeId: 'two', status: 'offline' }),
    node({ nodeId: 'three', revokedAt: '2026-11-01' }), node({ nodeId: 'legacy', computer: undefined })] })
  await mountNodes(list, vi.fn())
  expect(host.querySelectorAll('[data-screen-capability=available]')).toHaveLength(1)
  expect(host.querySelectorAll('[data-screen-capability=unknown]')).toHaveLength(1)
  await click(button('离线'))
  expect(host.querySelectorAll('article')).toHaveLength(1)
  expect(host.querySelector('[data-node-id=two]')?.textContent).not.toContain('支持远程屏幕')
  await click(button('已撤销'))
  expect(host.querySelectorAll('article')).toHaveLength(1)
  expect(host.querySelector<HTMLButtonElement>('[data-node-id=three] button')?.disabled).toBe(true)
  expect(list).toHaveBeenCalledTimes(1)
})

it('keeps the last list on read failure without claiming a live screen', async () => {
  const list = vi.fn().mockResolvedValueOnce({ nodes: [node()] }).mockRejectedValueOnce(new Error('lost connection'))
  await mountNodes(list, vi.fn())
  expect(host.querySelector('[data-screen-capability=available]')).not.toBeNull()
  await click(button('刷新'))
  expect(host.querySelector('article')?.textContent).toContain('Desk')
  expect(host.querySelector('article')?.textContent).toContain('尚未确认')
  expect(host.querySelector('[data-screen-capability=available]')).toBeNull()
  expect(host.querySelector('article [data-online=true]')).toBeNull()
  expect(button('撤销配对').disabled).toBe(true)
})

it('requires fresh confirmation if tasks start, a pairing changes or the list fails', async () => {
  for (const latest of [node({ activeRunCount: 1 }), node({ pairedAt: 'new-pairing' }), null]) {
    const list = vi.fn().mockResolvedValueOnce({ nodes: [node()] })
    if (latest) list.mockResolvedValueOnce({ nodes: [latest] })
    else list.mockRejectedValueOnce(new Error('offline'))
    const revoke = vi.fn()
    await mountNodes(list, revoke)
    await click(button('撤销配对'))
    await click(confirmRevoke())
    expect(list).toHaveBeenCalledTimes(2)
    expect(revoke).not.toHaveBeenCalled()
    expect(host.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull()
    if (latest?.activeRunCount) expect(confirmRevoke().disabled).toBe(true)
  }
})

it('does not revive an acknowledged revoke from the next stale read, but permits a new pairing', async () => {
  const list = vi.fn().mockResolvedValue({ nodes: [node()] })
  const revoke = vi.fn().mockResolvedValue({ nodeId: 'one', revokedAt: '2026-12-01', status: 'offline' })
  await mountNodes(list, revoke)
  await click(button('撤销配对'))
  await click(confirmRevoke())
  expect(list).toHaveBeenCalledTimes(3)
  expect(host.querySelector('article')?.textContent).toContain('已撤销')
  expect(host.querySelector('[data-screen-capability=available]')).toBeNull()
  list.mockResolvedValueOnce({ nodes: [node({ pairedAt: '2026-12-02' })] })
  await click(button('刷新'))
  expect(host.querySelector('[data-screen-capability=available]')).not.toBeNull()
  expect(revoke.mock.calls).toEqual([['one']])
})

it('reconciles a lost revoke receipt without resending the mutation or restoring the old pairing', async () => {
  const list = vi.fn().mockResolvedValueOnce({ nodes: [node()] }).mockResolvedValueOnce({ nodes: [node()] })
    .mockResolvedValueOnce({ nodes: [node({ revokedAt: '2026-12-01' })] })
  const revoke = vi.fn().mockRejectedValue(new Error('lost receipt'))
  await mountNodes(list, revoke)
  await click(button('撤销配对'))
  const confirm = confirmRevoke()
  await act(async () => { confirm.click(); confirm.click() })
  expect(revoke.mock.calls).toEqual([['one']])
  expect(list).toHaveBeenCalledTimes(3)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(host.textContent).toContain('已确认配对撤销，其他清理结果尚未确认')
  expect(host.querySelector<HTMLButtonElement>('article button')?.disabled).toBe(true)
})
