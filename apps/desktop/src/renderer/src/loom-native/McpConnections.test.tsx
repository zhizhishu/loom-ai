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

async function mount(request: ReturnType<typeof vi.fn>) {
  const client = { request } as unknown as ThreadClient
  await act(async () => { root.render(createElement(McpConnections, { client, theme: 'day', onChanged() {} })) })
}

const button = (scope: ParentNode, text: string) =>
  Array.from(scope.querySelectorAll('button')).find(item => item.textContent === text)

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
    const outward = host.querySelector('[data-testid="mcp-outward-summary"]')
    expect(outward?.textContent).toContain('当前主机')
    expect(outward?.textContent).toContain('所有者')
    // The summary never prints definition JSON, arguments or credentials.
    expect(text).not.toContain('synthetic-arg-secret')
    expect(text).not.toContain('synthetic-secret-value')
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
    expect(host.textContent).toContain('已启用 1')
    expect(host.textContent).toContain('云端主机 1')
  })

  it('surfaces permission trouble as explicit Settings guidance without a fake repair control', async () => {
    const request = vi.fn().mockResolvedValue(config({ permissionIssue: true }))
    await mount(request)

    expect(request.mock.calls).toEqual([['mcp.config.get']])
    const text = host.textContent ?? ''
    for (const copy of ['请在运行 LOOM 的电脑上检查 mcp.json 的访问权限', 'MCP 配置的访问权限过宽。', '请到设置 › 数据与诊断修复权限']) {
      expect(text).toContain(copy)
    }
    expect(button(host, '修复权限')).toBeUndefined()
    expect(host.querySelector('a[href]')).toBeNull()
    expect(host.querySelector('[data-testid="mcp-connection-summary"]')?.getAttribute('data-issue-count')).toBe('1')
    expect((button(host, '添加 MCP') as HTMLButtonElement).disabled).toBe(true)
    expect((button(host, '启用') as HTMLButtonElement).disabled).toBe(true)
    expect((button(host, '编辑') as HTMLButtonElement).disabled).toBe(true)
    expect((button(host, '删除') as HTMLButtonElement).disabled).toBe(true)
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
})
