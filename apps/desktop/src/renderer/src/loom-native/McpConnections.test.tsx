// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpConfigView, McpServerView } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { McpConnections } from './McpConnections'

const DIGEST = 'sha256:' + 'a'.repeat(64)

function server(over: Partial<McpServerView> = {}): McpServerView {
  return {
    serverId: 'server-node',
    name: 'node-tool',
    transport: 'stdio',
    endpoint: 'npx',
    enabled: false,
    assignedAgentIds: [],
    source: 'user',
    riskLevel: 'standard',
    riskAcknowledged: false,
    definitionJson: '{"mcpServers":{"node-tool":{"command":"npx","args":["synthetic-arg-secret"]}}}',
    ...over
  }
}

function config(over: Partial<McpConfigView> = {}): McpConfigView {
  return {
    path: '/synthetic/mcp.json',
    exists: true,
    configDigest: DIGEST,
    publicConfigJson: '{"mcpServers":{}}',
    servers: [
      server(),
      server({
        serverId: 'server-host',
        name: 'host-tool',
        transport: 'streamable_http',
        endpoint: 'https://example.invalid/mcp',
        enabled: true,
        executionLocation: 'host',
        definitionJson: '{"mcpServers":{"host-tool":{"url":"https://example.invalid/mcp","headers":{"Authorization":"Bearer synthetic-secret-value"}}}}'
      })
    ],
    permissionIssue: false,
    ...over
  }
}

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  vi.unstubAllGlobals()
})

async function mount(request: ReturnType<typeof vi.fn>, canProbe?: boolean) {
  const client = { request } as unknown as ThreadClient
  await act(async () => { root.render(createElement(McpConnections, { client, theme: 'day', canManage: true, onChanged() {}, canProbe })) })
}

const button = (scope: ParentNode, text: string) =>
  Array.from(scope.querySelectorAll('button')).find(item => item.textContent === text)

async function openRow(index: number) {
  const row = host.querySelectorAll('article')[index]
  const detail = row.querySelector('details')!
  expect(detail.open).toBe(false)
  await act(async () => { detail.querySelector('summary')!.click() })
  expect(detail.open).toBe(true)
  return row
}

const one = { agentId: 'one', displayName: 'Nova', removedAt: null }
const two = { agentId: 'two', displayName: 'Iris', removedAt: null }
const members = () => document.querySelector<HTMLElement>('[data-testid="mcp-members"]')!
const choose = async (label: string) => act(async () => { button(members(), label)!.click() })
const assign = async (request: ReturnType<typeof vi.fn>, onChanged = vi.fn()) => {
  const client = { request } as unknown as ThreadClient
  const render = (canAssign: boolean) => act(async () => {
    root.render(createElement(McpConnections, { client, theme: 'day', canManage: canAssign, canAssign, onChanged }))
  })
  await render(true)
  const row = await openRow(0)
  expect(request.mock.calls).toEqual([['mcp.config.get']])
  await act(async () => { button(row, '分配助手')!.click() })
  expect(request.mock.calls).toEqual([['mcp.config.get'], ['members.list']])
  return render
}

describe('MCP assistant assignment', () => {
  it('keeps existing assignments, requires explicit risk review, and submits the full set just once', async () => {
    const before = server({ riskLevel: 'high', enabled: true, assignedAgentIds: ['other', 'one'] })
    const after = config({ configDigest: 'v2', servers: [{ ...before, riskAcknowledged: true, assignedAgentIds: ['one', 'other', 'two'] }] })
    const request = vi.fn().mockResolvedValueOnce(config({ servers: [before] })).mockResolvedValueOnce([one, two])
      .mockResolvedValueOnce({ status: 'ok', configDigest: 'v2', config: after }).mockResolvedValueOnce(after)
    const change = vi.fn()
    await assign(request, change)
    const checks = members().querySelectorAll('input')
    expect(Array.from(checks, el => el.checked)).toEqual([true, false, true])
    await act(async () => { checks[1].click() })
    await choose('核对分配')
    expect(request).toHaveBeenCalledTimes(2)
    expect(members().textContent).not.toContain('synthetic-arg-secret')
    const send = button(members(), '确认风险并分配')!
    await act(async () => { send.click(); send.click() })
    expect(request.mock.calls.slice(2)).toEqual([['mcp.servers.setMembers', {
      serverId: 'server-node', expectedConfigDigest: DIGEST, agentIds: ['other', 'one', 'two'], acknowledgeHighRisk: true
    }], ['mcp.config.get']])
    expect(change).toHaveBeenCalledTimes(1)
    expect(members()).toBeNull()
    expect(host.textContent).toContain('3 位助手')
  })

  it('makes an empty selection an explicit disable and reloads without replaying a conflict', async () => {
    const initial = config({ servers: [server({ enabled: true, assignedAgentIds: ['one'] })] })
    const request = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce([one])
      .mockResolvedValueOnce({ status: 'conflict', actualConfigDigest: 'v3' }).mockResolvedValueOnce(initial)
    const change = vi.fn()
    await assign(request, change)
    await act(async () => { members().querySelector('input')!.click() })
    await choose('核对分配')
    expect(members().textContent).toContain('同时停用')
    await choose('确认并停用')
    expect(request.mock.calls.slice(2)).toEqual([['mcp.servers.setMembers', {
      serverId: 'server-node', expectedConfigDigest: DIGEST, agentIds: [], acknowledgeHighRisk: false
    }], ['mcp.config.get']])
    expect(change).not.toHaveBeenCalled()
    expect(members()).toBeNull()
    expect(host.textContent).toContain('未覆盖其他修改')
  })

  it('removes the editor when permission is withdrawn, even for a late reply', async () => {
    let settle!: (value: unknown) => void
    const result = new Promise(resolve => { settle = resolve })
    const request = vi.fn().mockResolvedValueOnce(config()).mockResolvedValueOnce([one]).mockReturnValueOnce(result)
    const change = vi.fn()
    const render = await assign(request, change)
    await act(async () => { members().querySelector('input')!.click() })
    await choose('核对分配'); await choose('确认分配')
    await render(false)
    expect(members()).toBeNull()
    expect(button(host, '分配助手')).toBeUndefined()
    await act(async () => { settle({ status: 'conflict', actualConfigDigest: 'v2' }); await result })
    await render(true)
    expect(members()).toBeNull()
    expect(change).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(3)
    expect(host.textContent).not.toContain('已更新助手分配')
  })
})

describe('unified MCP management', () => {
  it('separates external tools from tools provided outward with real host and enabled facts', async () => {
    const request = vi.fn().mockResolvedValue(config())
    await mount(request)

    // Reading the saved config is the only call on mount: no probe, no network check.
    expect(request.mock.calls).toEqual([['mcp.config.get']])
    const text = host.textContent ?? ''
    for (const copy of ['MCP 连接', '外部工具', '外部终端接入', '当前主机', '云端主机', '本机与设备', '已启用', '已停用', '范围', '所有者']) {
      expect(text).toContain(copy)
    }
    // No duplicate heading/subtitle block: each direction is named on its existing panel.
    expect(text).not.toContain('MCP 连接管理')
    expect(text).not.toContain('外接工具')
    expect(text).not.toContain('向外提供工具')
    const summary = host.querySelector('[data-testid="mcp-connection-summary"]')
    expect(summary?.getAttribute('data-enabled-count')).toBe('1')
    expect(summary?.getAttribute('data-disabled-count')).toBe('1')
    expect(summary?.getAttribute('data-host-count')).toBe('1')
    expect(summary?.getAttribute('data-node-count')).toBe('1')
    expect(summary?.getAttribute('data-issue-count')).toBe('0')
    expect(host.querySelectorAll('[data-mcp-list] article')).toHaveLength(2)
    expect(host.querySelector('[data-mcp-info]')?.hasAttribute('open')).toBe(false)
    expect(host.querySelector('input[type="search"]')).toBeNull()
    const access = host.querySelector<HTMLDetailsElement>('[data-mcp-inbound]')!
    expect(access.open).toBe(false)
    await act(async () => { access.querySelector('summary')!.click() })
    expect(access.open).toBe(true)
    expect(request.mock.calls).toEqual([['mcp.config.get']])
    const outward = host.querySelector('[data-testid="mcp-outward-summary"]')
    expect(outward?.textContent).toContain('当前主机')
    expect(outward?.textContent).toContain('所有者')
    // The summary never prints definition JSON, arguments or credentials.
    expect(text).not.toContain('synthetic-arg-secret')
    expect(text).not.toContain('synthetic-secret-value')
  })

  it('keeps a live search clearable when a refresh shrinks the list', async () => {
    const request = vi.fn().mockResolvedValueOnce(config({ servers: ['first', 'second', 'third', 'last'].map(name => server({ serverId: name, name })) }))
      .mockResolvedValueOnce(config())
    await mount(request)
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'last')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelectorAll('article')).toHaveLength(1)
    await act(async () => { button(host, '重新读取')!.click() })
    expect(host.querySelector('input[type="search"]')).toBe(input)
    expect(host.querySelector('article')).toBeNull()
    await act(async () => { button(host, '清除筛选')!.click() })
    expect(host.querySelectorAll('article')).toHaveLength(2)
    expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.config.get']])
  })

  it('reports an unreadable config instead of an empty list and reloads only on click', async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('fixture transport down'), { code: 'core_unavailable' }))
      .mockResolvedValueOnce(config())
    await mount(request)

    expect(request.mock.calls).toEqual([['mcp.config.get']])
    expect(host.textContent).toContain('fixture transport down')
    expect(host.textContent).toContain('读取失败')
    expect(host.textContent).not.toContain('还没有 MCP 连接')
    expect(button(host, '添加 MCP')).toBeUndefined()
    expect(button(host, '启用')).toBeUndefined()
    const reload = button(host, '重新读取') as HTMLButtonElement
    expect(reload).toBeDefined()
    expect(reload.disabled).toBe(false)

    await act(async () => { reload.click() })
    expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.config.get']])
    expect(host.textContent).not.toMatch(/读取失败|fixture transport down/)
    expect(host.textContent).toContain('已启用 1')
    expect(host.textContent).toContain('云端主机 1')
  })

  it('surfaces permission trouble as explicit Settings guidance without a fake repair control', async () => {
    const request = vi.fn().mockResolvedValue(config({ permissionIssue: true }))
    await mount(request, true)

    expect(request.mock.calls).toEqual([['mcp.config.get']])
    const text = host.textContent ?? ''
    for (const copy of ['请在运行 LOOM 的电脑上检查 mcp.json 的访问权限', 'MCP 配置的访问权限过宽。', '请到设置 › 数据与诊断修复权限']) {
      expect(text).toContain(copy)
    }
    expect(button(host, '修复权限')).toBeUndefined()
    expect(host.querySelector('a[href]')).toBeNull()
    expect(host.querySelector('[data-testid="mcp-connection-summary"]')?.getAttribute('data-issue-count')).toBe('1')
    await openRow(0)
    expect((button(host, '添加 MCP') as HTMLButtonElement).disabled).toBe(true)
    expect((button(host, '启用') as HTMLButtonElement).disabled).toBe(true)
    expect((button(host, '编辑') as HTMLButtonElement).disabled).toBe(true)
    expect((button(host, '删除') as HTMLButtonElement).disabled).toBe(true)
    expect(button(host, '检测地址')).toBeUndefined()
    expect(host.querySelector('.ln-mcp-probe')).toBeNull()
    expect(request.mock.calls).toEqual([['mcp.config.get']])
  })

  it('shows configuration and file issues as real errors without leaking their definitions', async () => {
    const request = vi.fn().mockResolvedValue(config({
      servers: [server({ configurationIssues: [{ code: 'mcp_invalid', message: 'fixture config issue' }] })],
      fileIssue: { code: 'mcp_file_unreadable', message: 'fixture file issue' }
    }))
    await mount(request)

    expect(host.textContent).toContain('fixture config issue')
    expect(host.textContent).toContain('fixture file issue')
    expect(host.querySelector('[data-testid="mcp-connection-summary"]')?.getAttribute('data-issue-count')).toBe('2')
    expect(host.textContent).not.toContain('synthetic-arg-secret')
    expect(host.textContent).not.toContain('synthetic-secret-value')
    expect(request.mock.calls).toEqual([['mcp.config.get']])
  })

  it('sends only one enable request for two events before React commits the busy state', async () => {
    const request = vi.fn().mockResolvedValueOnce(config()).mockResolvedValueOnce({ status: 'invalid', issues: [] })
    await mount(request, true)
    const enable = button(await openRow(0), '启用') as HTMLButtonElement
    await act(async () => { enable.click(); enable.click() })
    expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.servers.setEnabled', {
      expectedConfigDigest: DIGEST, serverId: 'server-node', enabled: true, acknowledgeHighRisk: false
    }]])
  })

  it('hides the probe control and never requests it without canProbe exactly true', async () => {
    const request = vi.fn().mockResolvedValue(config())
    await mount(request)
    expect(request.mock.calls).toEqual([['mcp.config.get']])
    expect(button(host, '检测地址')).toBeUndefined()
    expect(host.querySelector('.ln-mcp-probe')).toBeNull()
    await act(async () => { (button(host, '重新读取') as HTMLButtonElement).click() })
    expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.config.get']])
    expect(button(host, '检测地址')).toBeUndefined()

    const denied = vi.fn().mockResolvedValue(config())
    await mount(denied, false)
    expect(denied.mock.calls).toEqual([['mcp.config.get']])
    expect(button(host, '检测地址')).toBeUndefined()
    expect(host.querySelector('.ln-mcp-probe')).toBeNull()
  })

  it('probes only a saved HTTP row on click when permitted, never stdio or the first read', async () => {
    const request = vi.fn().mockResolvedValueOnce(config())
      .mockResolvedValueOnce({ status: 'reachable', classification: 'sse', httpStatus: 200, strategy: 'discover', latencyMs: 12 })
    await mount(request, true)
    expect(request.mock.calls).toEqual([['mcp.config.get']])
    const stdio = await openRow(0)
    const http = await openRow(1)
    expect(button(stdio, '检测地址')).toBeUndefined()
    expect(stdio.querySelector('.ln-mcp-probe')).toBeNull()
    const probe = button(http, '检测地址') as HTMLButtonElement
    await act(async () => { probe.click(); probe.click() })
    expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.servers.probe', { serverId: 'server-host', expectedConfigDigest: DIGEST }]])
    expect(http.querySelector('[role="status"]')?.textContent).toContain('服务返回了 SSE 事件流。')
    expect(http.textContent).toContain('HTTP 200')
  })

  it('drops an in-flight receipt once permission is revoked and does not revive it on restore', async () => {
    let settle: (value: unknown) => void = () => {}
    const pending = new Promise(resolve => { settle = resolve })
    const request = vi.fn().mockResolvedValueOnce(config()).mockReturnValueOnce(pending)
    const client = { request } as unknown as ThreadClient
    const render = (canProbe: boolean) => act(async () => {
      root.render(createElement(McpConnections, { client, theme: 'day', onChanged() {}, canProbe }))
    })
    await render(true)
    const http = await openRow(1)
    await act(async () => { (button(http, '检测地址') as HTMLButtonElement).click() })
    await render(false)
    expect(host.querySelector('.ln-mcp-probe')).toBeNull()
    expect(button(host, '检测地址')).toBeUndefined()
    await act(async () => {
      settle({ status: 'reachable', classification: 'sse', httpStatus: 200, strategy: 'discover', latencyMs: 4 })
      await pending
    })
    expect(host.textContent).not.toContain('服务返回了 SSE 事件流。')
    await render(true)
    expect(button(host, '检测地址')).toBeDefined()
    expect(host.querySelector('.ln-mcp-probe-result')).toBeNull()
    expect(host.textContent).not.toContain('服务返回了 SSE 事件流。')
    expect(request.mock.calls).toEqual([['mcp.config.get'], ['mcp.servers.probe', { serverId: 'server-host', expectedConfigDigest: DIGEST }]])
  })

  it('suppresses probing while reloading and never leaks a late receipt across digests', async () => {
    const NEXT = 'sha256:' + 'b'.repeat(64)
    let settleOld: (value: unknown) => void = () => {}
    let settleReload: (value: unknown) => void = () => {}
    const oldProbe = new Promise(resolve => { settleOld = resolve })
    const reload = new Promise(resolve => { settleReload = resolve })
    const request = vi.fn()
      .mockResolvedValueOnce(config())
      .mockReturnValueOnce(oldProbe)
      .mockReturnValueOnce(reload)
      .mockResolvedValueOnce({ status: 'reachable', classification: 'mcp_discover', httpStatus: 200, strategy: 'discover', latencyMs: 6 })
    await mount(request, true)
    const http = await openRow(1)
    await act(async () => { (button(http, '检测地址') as HTMLButtonElement).click() })
    const reloadButton = button(host, '重新读取') as HTMLButtonElement
    expect(reloadButton).toBeDefined()
    await act(async () => { reloadButton.click() })
    expect(host.querySelector('.ln-mcp-probe')).toBeNull()
    expect(button(host, '检测地址')).toBeUndefined()
    const readingButton = button(host, '正在读取连接…') as HTMLButtonElement
    expect(readingButton).toBeDefined()
    expect(readingButton.disabled).toBe(true)
    await act(async () => { settleReload(config({ configDigest: NEXT })); await reload })
    expect(button(host, '检测地址')).toBeDefined()
    await act(async () => {
      settleOld({ status: 'reachable', classification: 'sse', httpStatus: 200, strategy: 'discover', latencyMs: 4 })
      await oldProbe
    })
    expect(host.querySelector('.ln-mcp-probe-result')).toBeNull()
    expect(host.textContent).not.toContain('服务返回了 SSE 事件流。')
    await act(async () => { (button(host, '检测地址') as HTMLButtonElement).click() })
    expect(request.mock.calls[3]).toEqual(['mcp.servers.probe', { serverId: 'server-host', expectedConfigDigest: NEXT }])
    expect(host.querySelector('.ln-mcp-probe-result')?.textContent).toContain('已识别出 MCP 服务。')
  })

  it('keeps a previous client receipt out of a replacement client', async () => {
    let settle: (value: unknown) => void = () => {}
    const pending = new Promise(resolve => { settle = resolve })
    const requestA = vi.fn().mockResolvedValueOnce(config()).mockReturnValueOnce(pending)
    const requestB = vi.fn().mockResolvedValueOnce(config())
    const clientA = { request: requestA } as unknown as ThreadClient
    const clientB = { request: requestB } as unknown as ThreadClient
    const render = (client: ThreadClient) => act(async () => {
      root.render(createElement(McpConnections, { client, theme: 'day', onChanged() {}, canProbe: true }))
    })
    await render(clientA)
    const first = await openRow(1)
    await act(async () => { button(first, '检测地址')!.click() })
    await render(clientB)
    await act(async () => {
      settle({ status: 'reachable', classification: 'sse', httpStatus: 200, strategy: 'discover', latencyMs: 4 })
      await pending
    })
    expect(requestB.mock.calls).toEqual([['mcp.config.get']])
    expect(host.querySelector('.ln-mcp-probe-result')).toBeNull()
    expect(host.textContent).not.toContain('服务返回了 SSE 事件流。')
  })

  it('clears an unsaved draft and old rows immediately when the client changes', async () => {
    let settleB: (value: unknown) => void = () => {}
    const readB = new Promise(resolve => { settleB = resolve })
    const requestA = vi.fn().mockResolvedValueOnce(config())
    const requestB = vi.fn().mockReturnValueOnce(readB)
    const clientA = { request: requestA } as unknown as ThreadClient
    const clientB = { request: requestB } as unknown as ThreadClient
    const render = (client: ThreadClient, canProbe: boolean) => act(async () => {
      root.render(createElement(McpConnections, { client, theme: 'day', canManage: canProbe, onChanged() {}, canProbe }))
    })
    await render(clientA, true)
    await act(async () => { (button(host, '添加 MCP') as HTMLButtonElement).click() })
    const setValue = (selector: string, value: string) => {
      const input = host.querySelector(selector) as HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await act(async () => {
      setValue('[aria-label="MCP 连接名称"]', 'old-draft-name')
      setValue('[aria-label="MCP 连接地址"]', 'https://old-draft.invalid/mcp')
    })
    expect((host.querySelector('form input[aria-label="MCP 连接名称"]') as HTMLInputElement).value).toBe('old-draft-name')
    await render(clientA, false)
    expect((host.querySelector('form input[aria-label="MCP 连接名称"]') as HTMLInputElement).value).toBe('old-draft-name')
    expect(host.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled).toBe(true)
    expect(button(host, '删除')).toBeUndefined()
    expect(host.querySelector('[data-mcp-inbound]')).toBeNull()
    await render(clientB, true)
    expect(requestB.mock.calls).toEqual([['mcp.config.get']])
    expect(host.querySelector('form')).toBeNull()
    expect(host.querySelectorAll('article')).toHaveLength(0)
    expect(host.textContent).toContain('正在读取连接…')
    expect(host.textContent).not.toContain('old-draft-name')
    expect(host.textContent).not.toContain('host-tool')
    await act(async () => { settleB(config({ servers: [server({ serverId: 'b', name: 'client-b-tool' })] })); await readB })
    expect(host.querySelector('form')).toBeNull()
    expect(host.textContent).not.toContain('old-draft-name')
    expect(host.textContent).toContain('client-b-tool')
  })
})
