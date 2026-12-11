import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentProfile } from '@contracts'
import { setupChecklistItemState, setupChecklistRemaining } from './setup-checklist'
import { SetupChecklist } from './SetupChecklist'

const agent = (over: object = {}) => ({
  presence: 'present', removedAt: null, runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] }, ...over
} as unknown as AgentProfile)

describe('setup checklist', () => {
  it('derives assistant/runtime/workspace states from existing facts', () => {
    const empty = { agents: [], hasWorkspaceDefault: false, hasMcpConnection: false }
    expect(setupChecklistRemaining(empty)).toBe(3)
    expect(setupChecklistItemState('mcp', empty)).toBe('optional')
    const ready = agent({ runtimeConfiguration: { adapterKind: 'pi' }, runtimeReadiness: { status: 'ready', blockers: [] } })
    const input = { agents: [ready], hasWorkspaceDefault: true, hasMcpConnection: true }
    expect(setupChecklistItemState('assistant', input)).toBe('done')
    expect(setupChecklistItemState('runtime', input)).toBe('done')
    expect(setupChecklistItemState('mcp', input)).toBe('done')
    expect(setupChecklistItemState('workspace', input)).toBe('done')
    expect(setupChecklistRemaining(input)).toBe(0)
  })
  it('counts an installed but unverified engine as done without trusting a mere config', () => {
    const runtime = (status: string) => agent({ runtimeConfiguration: { adapterKind: 'pi' }, runtimeReadiness: { status, blockers: [] } })
    for (const status of ['ready', 'light_ready', 'installed_unverified']) {
      expect(setupChecklistItemState('runtime', { agents: [runtime(status)], hasWorkspaceDefault: false, hasMcpConnection: false })).toBe('done')
    }
    for (const status of ['runtime_not_configured', 'needs_attention']) {
      expect(setupChecklistItemState('runtime', { agents: [runtime(status)], hasWorkspaceDefault: false, hasMcpConnection: false })).toBe('todo')
    }
    expect(setupChecklistItemState('runtime', { agents: [agent({ runtimeConfiguration: null, runtimeReadiness: { status: 'installed_unverified', blockers: [] } })], hasWorkspaceDefault: false, hasMcpConnection: false })).toBe('todo')
  })
  it('never lets the optional MCP connection block the required count', () => {
    const ready = agent({ runtimeConfiguration: { adapterKind: 'pi' }, runtimeReadiness: { status: 'installed_unverified', blockers: [] } })
    const withoutMcp = { agents: [ready], hasWorkspaceDefault: true, hasMcpConnection: false }
    expect(setupChecklistItemState('mcp', withoutMcp)).toBe('optional')
    expect(setupChecklistRemaining(withoutMcp)).toBe(0)
  })
  it('does not count removed assistants or unready runtimes as done', () => {
    const removed = agent({ removedAt: '2026-01-01T00:00:00Z', presence: 'removed' })
    expect(setupChecklistItemState('assistant', { agents: [removed], hasWorkspaceDefault: false, hasMcpConnection: false })).toBe('todo')
    expect(setupChecklistItemState('runtime', { agents: [agent({ runtimeConfiguration: { adapterKind: 'pi' } })], hasWorkspaceDefault: false, hasMcpConnection: false })).toBe('todo')
  })
  it('renders the required count, optional tag and real settings deep-link targets', () => {
    const html = renderToStaticMarkup(createElement(SetupChecklist, {
      agents: [], hasWorkspaceDefault: false, hasMcpConnection: false,
      onOpenSettings: () => {}, onCreateAssistant: () => {}
    }))
    expect(html).toContain('还剩 3 项')
    expect(html).toContain('建立一位助手')
    expect(html).toContain('连接外部工具')
    expect(html).toContain('比如 GitHub、浏览器，让助手能操作它们')
    expect(html).toContain('可选')
    expect(html).toContain('助手读写文件的默认位置')
    expect(html).toContain('data-section="runtime"')
    expect(html).toContain('data-section="connections"')
    expect(html).toContain('data-section="workspace"')
    expect(html).toContain('新建助手')
  })
})
