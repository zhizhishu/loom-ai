// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import type { AdapterInstallation, AgentProfile, ExecutionNodeRecord } from '@contracts'
import { nodeTime } from '../nodes-model'
import { ConnectionsSection, DeviceSection, RuntimeSection } from './SettingsMachine'
import { settingsSearchAnchor } from './settings-sidebar-search'
import { SettingsPage } from './SettingsPage'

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
  const found = Array.from(host.querySelectorAll('button')).find(item => !item.closest('[hidden]') && item.textContent === label)
  if (!found) throw Error('missing button: ' + label)
  return found
}
const click = async (element: HTMLElement) => act(async () => { element.click() })

async function toggleDetails(row: Element, open: boolean) {
  const toggle = row.querySelector<HTMLButtonElement>('button[aria-controls][aria-expanded]')!
  const detail = row.querySelector<HTMLElement>('.ln-machine-detail')!
  expect(toggle.type).toBe('button')
  expect(toggle.getAttribute('aria-controls')).toBe(detail.id)
  expect(document.getElementById(detail.id)).toBe(detail)
  expect(toggle.getAttribute('aria-expanded')).toBe(String(!open))
  expect(detail.hidden).toBe(open)
  toggle.focus()
  await click(toggle)
  expect(document.activeElement).toBe(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe(String(open))
  expect(detail.hidden).toBe(!open)
  return detail
}

const owner = { ...environment, admin: { viewer: { userId: 'owner', role: 'owner' } } } as BusinessEnvironment
const mountRuntime = (target = owner, threadId?: string) => act(async () => root.render(
  <RuntimeSection {...props} environment={target} threadId={threadId} onManageAssistants={() => {}} onConnections={() => {}}/>
))

const modelAgent = {
  agentId: 'nova', displayName: 'Nova',
  runtimeConfiguration: { adapterKind: 'pi', model: { mode: 'runtime_default' },
    permissions: { adapterKind: 'pi', schemaVersion: 1, values: {} } },
  executionAvailability: { location: 'local' }
} as unknown as AgentProfile
const modelRows = [{ id: 'pi://model?provider=loom&id=flash', displayName: 'Flash',
  isDefault: false, hidden: false, deprecated: false, options: [] }]
function modelInstallation(patch: Record<string, unknown> = {}): AdapterInstallation {
  return {
    id: 'pi-install', adapterKind: 'pi', installationClass: 'managed_default', authScope: 'default',
    enabled: true, pathState: 'valid', executablePath: '/fixture/pi', commandName: 'pi',
    snapshot: { models: modelRows, permissionOptions: [], permissionSchemaVersion: 1 },
    modelCatalog: { status: 'fresh', observedAt: '2026-11-03T12:00:00Z', revalidateAfter: null, expiresAt: null },
    ...patch
  } as unknown as AdapterInstallation
}
function modelStatus(patch: { availability?: Record<string, unknown>; admission?: string; deployment?: boolean } = {}) {
  return {
    hostPlatform: 'windows-x64',
    runtimeDeploymentSelection: { pi: patch.deployment ?? true },
    runtimePlatformAdmission: [{ runtimeKind: 'pi', platform: 'windows-x64', status: patch.admission ?? 'qualified' }],
    runtimeAvailability: [{ runtimeKind: 'pi', status: 'ready', checking: false, installationId: 'pi-install',
      reportedVersion: '1.8.0', lastAttemptedAt: '2026-11-03T12:00:00Z',
      discovery: { discoveryStatus: 'found', executablePath: '/fixture/pi' }, ...patch.availability }]
  }
}
async function mountModelRuntime(status: unknown, installations: unknown[]) {
  const request = vi.fn(async (method: string, input?: unknown) => {
    if (method === 'runtime.status.get') return status
    if (method === 'runtime.installations.list') return installations
    throw Error('unexpected method: ' + method)
  })
  const target = { ...owner, client: { request } } as unknown as BusinessEnvironment
  const client = {
    ...target.client,
    request: async (method: string, input?: unknown) => {
      if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
      return request(method, input)
    }
  } as unknown as ThreadClient
  await act(async () => root.render(
    <ThreadClientProvider client={client}>
      <RuntimeSection {...props} environment={target} modelAgent={modelAgent} onRuntimeSaved={async () => {}}
        onManageAssistants={() => {}} onConnections={() => {}}/>
    </ThreadClientProvider>
  ))
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="settings-model"]')!
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })) })
  return { request, menu: document.querySelector<HTMLElement>('[role="menu"]')! }
}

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
  const labels = (selector: string) => Array.from(host.querySelectorAll(selector), el => el.textContent)
  expect(labels('.ln-capability-tabs button')).toEqual(['发现市场', '已安装与配置', '工具连接'])
  expect(button('已安装与配置').getAttribute('aria-pressed')).toBe('true')
  expect(labels('.ln-plugin-filters button')).toEqual(['技能 Skill', '规则 Rules', '钩子 Hooks', '已配 MCP'])
  expect(labels('.ln-plugin-actions button')).toEqual(['新建', '从本机导入'])
  for (const query of ['mcp', 'skill', 'rule', 'hook', '插件市场', '导入']) {
    expect(host.querySelectorAll(settingsSearchAnchor('connections', query)!)).toHaveLength(1)
  }
  expect(request).not.toHaveBeenCalled()
  expect(host.querySelector('[data-hub="skill"]')).not.toBeNull()
  for (const kind of ['rule', 'hook']) {
    await click(host.querySelector<HTMLButtonElement>(`[data-testid="plugins-${kind}"]`)!)
    expect(host.querySelector(`[data-hub="${kind}"]`)).not.toBeNull()
    expect(host.querySelector('.ln-plugin-filters [aria-pressed=true]')?.getAttribute('data-slot')).toBe(`plugin-${kind}`)
  }
  expect(catalog).not.toHaveBeenCalled()
  await click(button('从本机导入'))
  expect(catalog).toHaveBeenCalledTimes(1)
  await click(button('已安装与配置'))
  expect(host.querySelector('[data-hub="hook"]')).not.toBeNull()
})

it('keeps one phone heading and highlights search results without activating them', async () => {
  const media = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: query === '(max-width:760px)', media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true
  }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () => root.render(<SettingsPage section="connections" environment={owner} theme="day" agents={[]}
      onTheme={() => {}} onSection={() => {}} onManageAssistants={() => {}} onChanged={() => {}} onStartWorkspace={() => {}}/>))
    const toggle = host.querySelector<HTMLButtonElement>('header .ln-settings-toggle')!
    const panel = host.querySelector<HTMLElement>('[data-settings-panel]')!
    expect(host.querySelectorAll('h1')).toHaveLength(1)
    expect(toggle.parentElement?.querySelector('h1')?.textContent).toBe('插件与扩展')
    expect(host.querySelector('main h1')).toBeNull()
    expect(panel.hidden).toBe(true)
    await click(toggle)
    expect(panel.hidden).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const input = panel.querySelector('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '插件市场')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(panel.querySelector<HTMLButtonElement>('[data-settings-section="connections"]')!)
    expect(panel.hidden).toBe(true)
    const result = host.querySelector('[data-slot="plugin-market"]')!
    expect(result.classList.contains('is-search-highlight')).toBe(true)
    expect(result.getAttribute('aria-pressed')).toBe('false')
    expect(document.activeElement).toBe(result)
    expect(request).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1599)
    expect(result.classList.contains('is-search-highlight')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(result.classList.contains('is-search-highlight')).toBe(false)
  } finally { vi.useRealTimers(); media.mockRestore() }
})

it('does not discard a dirty MCP draft on a filter search or before confirming an import switch', async () => {
  request.mockResolvedValue({ exists: true, configDigest: 'revision', permissionIssue: false, servers: [] })
  const dirty = vi.fn()
  const render = (searchJump?: { selector: string }) => act(async () => root.render(
    <ConnectionsSection {...props} environment={owner} onDirtyChange={dirty} searchJump={searchJump}/>))
  await render()
  await click(button('已配 MCP'))
  await click(button('新建'))
  const input = host.querySelector<HTMLInputElement>('[aria-label="MCP 连接名称"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'draft')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(dirty).toHaveBeenLastCalledWith(true)
  const selector = settingsSearchAnchor('connections', 'rule')!
  await render({ selector })
  expect(host.querySelector(selector)?.textContent).toBe('规则 Rules')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  await click(button('规则 Rules'))
  await click(button('继续编辑'))
  expect(input.isConnected).toBe(true)
  expect(input.value).toBe('draft')
  await click(button('从本机导入'))
  expect(catalog).not.toHaveBeenCalled()
  await click(button('放弃并切换'))
  expect(catalog).toHaveBeenCalledTimes(1)
  expect(dirty).toHaveBeenLastCalledWith(false)
  expect(input.isConnected).toBe(false)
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
  await mountRuntime()
  const rows = host.querySelector('[data-testid="runtime-external"]')!
  expect(rows.querySelectorAll('[data-runtime]')).toHaveLength(4)
  expect(rows.querySelector('a,code,[data-runtime-install-hint],[role="alert"]')).toBeNull()
  const builtin = host.querySelector('[data-testid="runtime-builtin"]')!
  await toggleDetails(builtin, true)
  expect(host.querySelector('[data-testid="runtime-check-pi"]')).not.toBeNull()
  expect(button('检查当前 Pi').disabled).toBe(true)
  await toggleDetails(builtin, false)
  expect(button('扫描目录').disabled).toBe(false)
  expect(setHome).not.toHaveBeenCalled()
})

it('keeps the current Pi receipt separate from the external path and only checks on confirmation', async () => {
  const runtimeKind = 'pi'
  const status = {
    hostPlatform: 'windows-x64', runtimeDeploymentSelection: { pi: true },
    runtimePlatformAdmission: [{ runtimeKind, platform: 'windows-x64', status: 'qualified' }],
    runtimeAvailability: [{ runtimeKind, status: 'ready', checking: false, installationId: 'included',
      reportedVersion: '1.8.0', lastAttemptedAt: '2026-11-03T12:00:00Z',
      discovery: { discoveryStatus: 'found', executablePath: '/fixture/included/pi' } }]
  }
  request.mockImplementation(async (method: string) => {
    if (method === 'runtime.status.get') return status
    if (method === 'runtime.installations.list') return [{ id: 'separate', adapterKind: 'pi', installationClass: 'custom',
      executablePath: '/fixture/custom/pi', enabled: true, pathState: 'valid' }]
    throw Error('unexpected method: ' + method)
  })
  await mountRuntime()
  const builtin = host.querySelector('[data-testid="runtime-builtin"]')!
  const external = host.querySelector('[data-runtime="pi"]')!
  expect(builtin.querySelector('.is-connected')?.textContent).toBe('检查通过')
  expect(external.querySelector('.ln-external-state')?.textContent).toBe('已发现 · 待检查')
  expect(external.querySelector('.is-connected')).toBeNull()
  expect(host.querySelectorAll('[data-testid="runtime-check-pi"]')).toHaveLength(1)
  const extra = await toggleDetails(external, true)
  expect(extra.textContent).toContain('/fixture/custom/pi')
  expect(extra.textContent).not.toContain('/fixture/included/pi')
  expect(extra.querySelector('time')).toBeNull()
  expect(extra.querySelectorAll('button')).toHaveLength(1)
  expect(button('连接设置').disabled).toBe(false)
  await toggleDetails(external, false)
  const current = await toggleDetails(builtin, true)
  expect(current.id).not.toBe(extra.id)
  expect(current.textContent).toContain('/fixture/included/pi')
  expect(current.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-03T12:00:00Z')
  await click(button('检查当前 Pi'))
  expect(button('开始检查').disabled).toBe(false)
  await mountRuntime(environment)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  const readOnly = await toggleDetails(host.querySelector('[data-testid="runtime-builtin"]')!, true)
  expect(readOnly.querySelector('button')).toBeNull()
  expect(host.querySelector('.ln-external-heading button')).toBeNull()
  expect(catalog).toHaveBeenCalledTimes(1)
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    'runtime.status.get', 'runtime.installations.list', 'runtime.status.get', 'runtime.installations.list'
  ])
})

it('does not probe a locked deployment or one without platform admission even with a discovered path', async () => {
  const selected = ['claude-code-cli', 'codex-cli', 'deepseek-harness']
  request.mockResolvedValueOnce({
    hostPlatform: 'windows-x64', runtimeDeploymentSelection: Object.fromEntries(selected.map(kind => [kind, true])),
    runtimePlatformAdmission: [
      { runtimeKind: selected[0], platform: 'windows-x64', status: 'disabled' },
      { runtimeKind: selected[1], platform: 'windows-x64', status: 'unsupported' }
    ],
    runtimeAvailability: selected.map(runtimeKind => ({ runtimeKind, status: 'found_uninspected', checking: false,
      discovery: { discoveryStatus: 'found', executablePath: '/fixture/' + runtimeKind } }))
  }).mockResolvedValueOnce([])
  await mountRuntime()
  expect(host.querySelector('[data-testid="runtime-builtin"]')).toBeNull()
  expect(host.querySelectorAll('[data-runtime]')).toHaveLength(3)
  for (const kind of selected) {
    const row = host.querySelector(`[data-runtime="${kind}"]`)!
    const detail = await toggleDetails(row, true)
    expect(detail.textContent).toContain('/fixture/' + kind)
    if (kind === 'deepseek-harness') expect(button('检查').disabled).toBe(true)
    else expect(detail.querySelector('button')).toBeNull()
    await toggleDetails(row, false)
  }
  expect(request.mock.calls).toEqual([['runtime.status.get'], ['runtime.installations.list']])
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
  await mountRuntime()
  expect(host.querySelectorAll('[data-runtime]')).toHaveLength(1)
  const row = host.querySelector('[data-runtime="codex-cli"]')!
  expect(row.textContent).toContain('已发现 · 待检查')
  expect(row.querySelector('.is-connected')).toBeNull()
  expect(row.querySelector('[aria-expanded]')?.textContent).not.toContain('/fixture/codex')
  const detail = await toggleDetails(row, true)
  expect(detail.textContent).toContain('/fixture/codex')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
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
  await toggleDetails(row, false)
  expect(row.querySelector('[aria-expanded]')?.textContent).toContain('需要登录')
  expect(methods).toHaveLength(5)
})

it('keeps a declined check retryable in the original disclosure and ignores an older status read', async () => {
  const runtimeKind = 'codex-cli'
  const status = {
    hostPlatform: 'windows-x64', runtimeDeploymentSelection: { [runtimeKind]: true },
    runtimePlatformAdmission: [{ runtimeKind, platform: 'windows-x64', status: 'qualified' }],
    runtimeAvailability: [{ runtimeKind, status: 'found_uninspected', checking: false,
      discovery: { discoveryStatus: 'found', executablePath: '/fixture/current' } }]
  }
  let finish!: (value: unknown) => void
  const older = new Promise(resolve => { finish = resolve })
  request.mockImplementationOnce(() => older).mockImplementation(async (method: string) => {
    if (method === 'runtime.status.get') return status
    if (method === 'runtime.installations.list') return []
    throw Error('check rejected')
  })
  await mountRuntime(owner, 'earlier')
  await mountRuntime(owner, 'current')
  await act(async () => { finish({ ...status, runtimeDeploymentSelection: {} }) })
  const row = host.querySelector('[data-runtime="codex-cli"]')!
  const detail = await toggleDetails(row, true)
  expect(detail.textContent).toContain('/fixture/current')
  await click(button('检查'))
  await click(button('开始检查'))
  expect(host.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull()
  expect(button('开始检查').disabled).toBe(false)
  await click(button('取消'))
  expect(detail.hidden).toBe(false)
  await toggleDetails(row, false)
  expect(request.mock.calls.filter(([method]) => method === 'runtime.product.check')).toEqual([['runtime.product.check', { runtimeKind }]])
})

it('never opens or queries the marketplace without a verified owner and removes it on revocation', async () => {
  request.mockResolvedValue({ source: 'curated', items: [] })
  const show = (target: BusinessEnvironment) => act(async () => root.render(<ConnectionsSection {...props} environment={target}/>))
  await show(environment)
  await click(button('发现市场'))
  expect(host.textContent).toContain('只有所有者')
  expect(request).not.toHaveBeenCalled()
  await show(owner)
  expect(request.mock.calls).toEqual([['marketplace.catalog.list', { kind: 'all' }]])
  expect(host.querySelector('[data-testid="marketplace-search"]')).not.toBeNull()
  await show(environment)
  expect(host.querySelector('[data-testid="marketplace-search"]')).toBeNull()
  expect(request).toHaveBeenCalledOnce()
})

it('binds HTTP detection to the verified owner and drops it on permission loss', async () => {
  const digest = 'revision-1'
  request.mockResolvedValue({ exists: true, configDigest: digest, permissionIssue: false, servers: [{
    serverId: 'http-a', name: 'test', enabled: false, assignedAgentIds: ['agent-1', 'agent-2'], riskLevel: 'standard',
    source: 'manual', transport: 'streamable_http', executionLocation: 'host', endpoint: 'https://fixture.invalid/', definitionJson: '{}'
  }] })
  const render = (owner: boolean, userId = 'owner') => act(async () => root.render(<ConnectionsSection {...props}
    environment={{ ...environment, admin: owner ? { viewer: { role: 'owner', userId } } : undefined } as BusinessEnvironment}/>))
  await render(false)
  await click(button('工具连接'))
  expect(button('新建').disabled).toBe(true)
  await click(host.querySelector<HTMLElement>('[data-mcp-detail] > summary')!)
  expect(host.querySelector<HTMLDetailsElement>('[data-mcp-detail]')?.open).toBe(true)
  expect(host.querySelector('[data-mcp-assign]')).toBeNull()
  expect(host.querySelector('.ln-mcp-probe')).toBeNull()
  expect(host.querySelector('[data-mcp-inbound]')).toBeNull()
  expect(host.querySelector('.ln-mcp-row-actions button')).toBeNull()
  await render(true, ' ')
  expect(host.querySelector('.ln-mcp-probe, [data-mcp-inbound], .ln-mcp-row-actions button')).toBeNull()
  expect(host.querySelector('[data-testid="mcp-connection-summary"]')?.textContent).toContain('只读')
  await render(true)
  expect(host.querySelector('[data-mcp-assign]')).not.toBeNull()
  expect(host.querySelector('.ln-mcp-probe')).not.toBeNull()
  request.mockResolvedValueOnce({ status: 'reachable', classification: 'mcp_discover', httpStatus: 200, latencyMs: 12 })
  await click(button('检测地址'))
  expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.servers.probe', { serverId: 'http-a', expectedConfigDigest: digest }]])
  expect(host.querySelector('.ln-mcp-probe-result')).not.toBeNull()
  await render(false)
  expect(host.querySelector('.ln-mcp-probe')).toBeNull()
  expect(host.querySelector('[data-mcp-assign]')).toBeNull()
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
  const revoke = vi.fn()
  await mountNodes(list, revoke)
  expect(host.querySelectorAll('[data-screen-capability=available]')).toHaveLength(1)
  expect(host.querySelectorAll('[data-screen-capability=unknown]')).toHaveLength(1)
  const first = host.querySelector('[data-node-id=one]')!
  expect(first.querySelector('[data-screen-capability]')?.closest('[hidden]')).toBeNull()
  expect(first.querySelector('.is-danger')?.closest('[hidden]')).not.toBeNull()
  const detail = await toggleDetails(first, true)
  expect(detail.textContent).toContain(nodeTime('2026-10-01').text)
  expect(button('撤销配对').disabled).toBe(false)
  await toggleDetails(first, false)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(revoke).not.toHaveBeenCalled()
  await click(button('离线'))
  expect(host.querySelectorAll('article')).toHaveLength(1)
  expect(host.querySelector('[data-node-id=two]')?.textContent).not.toContain('支持远程屏幕')
  await click(button('已撤销'))
  expect(host.querySelectorAll('article')).toHaveLength(1)
  const revoked = await toggleDetails(host.querySelector('[data-node-id=three]')!, true)
  expect(revoked.querySelector('time[datetime="2026-11-01"]')?.textContent).toBe(nodeTime('2026-11-01').text)
  expect(host.querySelector<HTMLButtonElement>('[data-node-id=three] button.is-danger')?.disabled).toBe(true)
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
  await toggleDetails(host.querySelector('article')!, true)
  expect(button('撤销配对').disabled).toBe(true)
})

it('never exposes a pairing ticket that has already expired in transit', async () => {
  const list = vi.fn().mockResolvedValue({ nodes: [node()] })
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const pair = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 2000)
      return { pairingCode: 'expired-example', expiresInSeconds: 1, connectUrl: 'https://fixture.invalid/' }
    })
    await act(async () => root.render(<DeviceSection {...props}
      environment={{ ...environment, nodes: { list, pair } } as unknown as BusinessEnvironment}/>))
    await click(button('连接新电脑'))
    expect(pair).not.toHaveBeenCalled()
    await click(button('下一步：获取配对码'))
    expect(list).toHaveBeenCalledTimes(2)
    expect(pair).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull()
    expect(host.querySelector('[role="dialog"] code')).toBeNull()
    expect(host.textContent).not.toContain('expired-example')
  } finally {
    vi.useRealTimers()
  }
})

it('requires fresh confirmation if tasks start, a pairing changes or the list fails', async () => {
  for (const latest of [node({ activeRunCount: 1 }), node({ pairedAt: 'new-pairing' }), null]) {
    const list = vi.fn().mockResolvedValueOnce({ nodes: [node()] })
    if (latest) list.mockResolvedValueOnce({ nodes: [latest] })
    else list.mockRejectedValueOnce(new Error('offline'))
    const revoke = vi.fn()
    await mountNodes(list, revoke)
    await toggleDetails(host.querySelector('article')!, true)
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
  await toggleDetails(host.querySelector('article')!, true)
  await click(button('撤销配对'))
  await click(confirmRevoke())
  expect(list).toHaveBeenCalledTimes(3)
  expect(host.querySelector('article')?.textContent).toContain('已撤销')
  expect(host.querySelector('[data-screen-capability=available]')).toBeNull()
  list.mockResolvedValueOnce({ nodes: [node({ pairedAt: '2026-12-02' })] })
  await click(button('刷新'))
  expect(host.querySelector('[data-screen-capability=available]')).not.toBeNull()
  expect(host.querySelector('article button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
  expect(host.querySelector('article .is-danger')?.closest('[hidden]')).not.toBeNull()
  expect(revoke.mock.calls).toEqual([['one']])
})

it('reconciles a lost revoke receipt without resending the mutation or restoring the old pairing', async () => {
  const list = vi.fn().mockResolvedValueOnce({ nodes: [node()] }).mockResolvedValueOnce({ nodes: [node()] })
    .mockResolvedValueOnce({ nodes: [node({ revokedAt: '2026-12-01' })] })
  const revoke = vi.fn().mockRejectedValue(new Error('lost receipt'))
  await mountNodes(list, revoke)
  await toggleDetails(host.querySelector('article')!, true)
  await click(button('撤销配对'))
  const confirm = confirmRevoke()
  await act(async () => { confirm.click(); confirm.click() })
  expect(revoke.mock.calls).toEqual([['one']])
  expect(list).toHaveBeenCalledTimes(3)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(host.textContent).toContain('已确认配对撤销，其他清理结果尚未确认')
  expect(host.querySelector<HTMLButtonElement>('article button.is-danger')?.disabled).toBe(true)
})

it('shows local node times with valid ISO only and falls back for missing or invalid values', async () => {
  const list = vi.fn().mockResolvedValue({ nodes: [
    node({ nodeId: 'valid', pairedAt: '2026-11-03T12:00:00Z' }),
    node({ nodeId: 'invalid', pairedAt: 'not-a-date' }),
    node({ nodeId: 'empty', pairedAt: '' })
  ] })
  await mountNodes(list, vi.fn())
  const valid = await toggleDetails(host.querySelector('[data-node-id=valid]')!, true)
  const validTime = valid.querySelector('time')!
  expect(validTime.getAttribute('datetime')).toBe('2026-11-03T12:00:00Z')
  expect(validTime.textContent).toBe(nodeTime('2026-11-03T12:00:00Z').text)
  expect(validTime.textContent).not.toBe('2026-11-03T12:00:00Z')
  const invalid = await toggleDetails(host.querySelector('[data-node-id=invalid]')!, true)
  expect(invalid.textContent).toContain('时间未知')
  expect(invalid.querySelector('time')?.hasAttribute('datetime')).toBe(false)
  const empty = await toggleDetails(host.querySelector('[data-node-id=empty]')!, true)
  expect(empty.textContent).toContain('时间未知')
  expect(empty.querySelector('time')?.hasAttribute('datetime')).toBe(false)
})

it('offers the matching loom-node kit download on the first pairing step', async () => {
  const list = vi.fn().mockResolvedValue({ nodes: [] })
  await mountNodes(list, vi.fn())
  await click(button('连接新电脑'))
  const dialog = host.querySelector('[role="dialog"]')!
  expect(dialog.querySelector('.ln-device-progress strong')?.textContent).toBe('选择系统')
  const link = dialog.querySelector('a')!
  expect(link.getAttribute('href')).toBe('https://github.com/zhizhishu/loom-ai/releases')
  expect(link.getAttribute('target')).toBe('_blank')
  expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  expect(link.textContent).toContain('loom-node-windows-x64.zip')
  expect(dialog.textContent).toContain('下载与 LOOM 版本一致的 Windows 远程连接工具包（zip）')
  expect(dialog.textContent).toContain('在要连接的电脑上完整解压，再从解压后的文件夹打开 PowerShell')
  expect(dialog.querySelectorAll('a')).toHaveLength(1)
  await click(button('macOS'))
  expect(dialog.querySelector('a')?.textContent).toContain('loom-node-macos-arm64.tar.gz')
  await click(button('Linux'))
  expect(dialog.querySelector('a')?.textContent).toContain('loom-node-linux-x64.tar.gz')
  expect(dialog.querySelectorAll('a')).toHaveLength(1)
})

it('passes the real model unavailability reason through catalog.error without changing retry', async () => {
  const cases: Array<[string, unknown, unknown[], string]> = [
    ['disabled installation', modelStatus(), [modelInstallation({ enabled: false })], '该安装已停用'],
    ['policy disabled engine', modelStatus({ admission: 'disabled' }), [modelInstallation()], '已禁用'],
    ['engine disabled', modelStatus({ deployment: false }), [modelInstallation()], '这个引擎已停用'],
    ['missing path', modelStatus({ availability: { status: 'path_missing' } }), [modelInstallation({ pathState: 'path_missing' })], '尚未检测到可执行入口'],
    ['stale catalog', modelStatus(), [modelInstallation({ modelCatalog: { status: 'stale', observedAt: null, revalidateAfter: null, expiresAt: null } })], '等待刷新'],
    ['unverified engine', modelStatus({ availability: { status: 'found_uninspected' } }), [modelInstallation()], '未验证'],
    ['non-default managed identity', modelStatus(), [modelInstallation({ authScope: 'other' })], '默认受管安装和默认账号'],
    ['empty snapshot', modelStatus(), [modelInstallation({ snapshot: null })], '当前没有可编辑的模型目录']
  ]
  for (const [name, status, installations, expected] of cases) {
    const { request, menu } = await mountModelRuntime(status, installations)
    expect(menu.textContent, name).toContain(expected)
    expect(menu.textContent, name).toContain('重新读取')
    expect(request.mock.calls.map(([method]) => method), name).toEqual(['runtime.status.get', 'runtime.installations.list'])
  }
  const { request, menu } = await mountModelRuntime(modelStatus(), [modelInstallation({ enabled: false })])
  const retry = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(node => node.textContent?.includes('重新读取'))!
  await click(retry)
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    'runtime.status.get', 'runtime.installations.list', 'runtime.status.get', 'runtime.installations.list'
  ])
  expect(request.mock.calls.some(([method]) => method === 'members.runtime.set')).toBe(false)
})

it('requires the exact pairing target for a running computer with no usable display name', async () => {
  const list = vi.fn().mockResolvedValue({ nodes: [node({ displayName: '  ', activeRunCount: 1 })] })
  const revoke = vi.fn().mockResolvedValue({ nodeId: 'one', revokedAt: '2026-12-01', status: 'offline' })
  await mountNodes(list, revoke)
  const row = host.querySelector('article')!
  expect(row.querySelector('strong')?.textContent).toBe('one')
  await toggleDetails(row, true)
  await click(button('撤销配对'))
  const input = host.querySelector<HTMLInputElement>('[role="dialog"] input')!
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(confirmRevoke().disabled).toBe(true)
  await type(' one')
  expect(confirmRevoke().disabled).toBe(true)
  expect(revoke).not.toHaveBeenCalled()
  await type('one')
  expect(confirmRevoke().disabled).toBe(false)
  await click(confirmRevoke())
  expect(list).toHaveBeenCalledTimes(3)
  expect(revoke.mock.calls).toEqual([['one']])
})
