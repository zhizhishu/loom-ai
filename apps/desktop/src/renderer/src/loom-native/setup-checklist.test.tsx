// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentProfile } from '@contracts'
import { SETUP_CHECKLIST_DISMISSED_KEY, setupChecklistItemState, setupChecklistRemaining } from './setup-checklist'
import { SetupChecklist } from './SetupChecklist'

const originalMatchMedia = window.matchMedia
const stubCompact = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia
}

function mountChecklist() {
  const host = document.createElement('div')
  host.dataset.testGuide = ''
  document.body.append(host)
  const root = createRoot(host)
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  act(() => {
    root.render(createElement(SetupChecklist, {
      agents: [], hasWorkspaceDefault: false, hasMcpConnection: false,
      onOpenSettings: () => {}, onCreateAssistant: () => {}
    }))
  })
  return { host, root }
}

afterEach(() => {
  window.matchMedia = originalMatchMedia
  localStorage.removeItem(SETUP_CHECKLIST_DISMISSED_KEY)
  document.querySelector('[data-test-guide]')?.remove()
})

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
    stubCompact(false)
    const { host, root } = mountChecklist()
    act(() => host.querySelector<HTMLButtonElement>('.ln-setup-toggle')!.click())
    const html = host.innerHTML
    act(() => { root.unmount() })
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
  it('starts as one compact bar on phones and expands/collapses the list', () => {
    stubCompact(true)
    const { host, root } = mountChecklist()
    const toggle = () => host.querySelector<HTMLButtonElement>('.ln-setup-toggle')!
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(toggle().textContent).toContain('开始使用 LOOM')
    expect(toggle().textContent).toContain('还剩 3 项')
    expect(host.querySelector('ol')).toBeNull()
    expect(host.querySelector('.ln-icon-button[aria-label="关闭引导"]')).not.toBeNull()
    const controls = toggle().getAttribute('aria-controls')
    expect(controls).toBeTruthy()

    act(() => { toggle().click() })
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('ol')?.id).toBe(controls)
    expect(host.textContent).toContain('建立一位助手')

    act(() => { toggle().click() })
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('ol')).toBeNull()
    expect(host.querySelector('.ln-icon-button[aria-label="关闭引导"]')).not.toBeNull()
    act(() => { root.unmount() })
  })
  it('keeps dismiss separate from collapse and persists it', () => {
    stubCompact(true)
    const { host, root } = mountChecklist()
    act(() => { host.querySelector<HTMLButtonElement>('.ln-setup-toggle')!.click() })
    expect(host.querySelector('ol')).not.toBeNull()
    act(() => { host.querySelector<HTMLButtonElement>('.ln-icon-button[aria-label="关闭引导"]')!.click() })
    expect(localStorage.getItem(SETUP_CHECKLIST_DISMISSED_KEY)).toBe('1')
    expect(host.querySelector('.ln-setup-checklist')).toBeNull()
    act(() => { root.unmount() })
  })
  it('starts folded on desktop, with an independently reachable dismiss button', () => {
    stubCompact(false)
    const html = renderToStaticMarkup(createElement(SetupChecklist, {
      agents: [], hasWorkspaceDefault: false, hasMcpConnection: false,
      onOpenSettings: () => {}, onCreateAssistant: () => {}
    }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('aria-label="关闭引导"')
    expect(html).not.toContain('<ol')
  })
})
