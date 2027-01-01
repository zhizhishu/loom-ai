// @vitest-environment happy-dom
import { act, createElement, createRef, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'
import { SurfaceDialog } from './Controls'
import { installAutoHideScrollbars } from './auto-hide-scrollbars'
import { SETUP_CHECKLIST_DISMISSED_KEY } from './setup-checklist'
import { guardedSettingsTask } from './settings-navigation'

let host: HTMLDivElement, root: Root
const find = (selector: string) => document.querySelector<HTMLElement>(selector)
const click = async (selector: string) => {
  const target = find(selector)!
  await act(async () => { target.focus(); target.click() })
}
const openMenu = async (selector: string) => {
  const trigger = find(selector)!
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  })
  return trigger
}

async function mountSidebar() {
  const navigation = {
    attentionCount: 2, apps: [], searchRef: createRef<HTMLButtonElement>(),
    settingsRef: createRef<HTMLButtonElement>(), appsRef: createRef<HTMLButtonElement>(),
    onSearch: vi.fn(), onWork: vi.fn(), onSettings: vi.fn(), onCreateAssistant: vi.fn(),
    onQuickAsk: vi.fn(), quickAskUnavailable: false,
    profile: { shortcutKey: 'Ctrl', onSettings: vi.fn(), onHistory: vi.fn(), onBack: vi.fn(), onLogout: vi.fn() },
    checklist: { hasWorkspaceDefault: false, hasMcpConnection: false, onOpenSettings: vi.fn(), onCreateAssistant: vi.fn() },
    updateBadge: null
  } satisfies NonNullable<ComponentProps<typeof Sidebar>['navigation']>
  await act(async () => {
    root.render(createElement(Sidebar, { agents: [], items: [], loading: false, selectedId: null,
      onSelect: vi.fn(), onCreate: vi.fn(), onCollapse: vi.fn(), navigation }))
  })
  return navigation
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.removeItem(SETUP_CHECKLIST_DISMISSED_KEY)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  vi.useRealTimers()
  await act(async () => { root.unmount() })
  host.remove()
  localStorage.removeItem(SETUP_CHECKLIST_DISMISSED_KEY)
  vi.unstubAllGlobals()
})

describe('full-height sidebar', () => {
  it('exposes independent work, search and settings actions and keeps the guide in flow', async () => {
    const nav = await mountSidebar()
    expect(find('.ln-sidebar-work span')?.textContent).toBe('2')
    await click('.ln-sidebar-work')
    await click('[data-testid="sidebar-search-trigger"]')
    await click('[data-testid="sidebar-settings-trigger"]')
    expect(nav.onWork).toHaveBeenCalledOnce()
    expect(nav.onSearch).toHaveBeenCalledOnce()
    expect(nav.onSettings).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(nav.settingsRef.current)
    expect(find('.ln-sidebar > .ln-setup-checklist + .ln-sidebar-account')).not.toBeNull()
    expect(find('.ln-setup-toggle')?.getAttribute('aria-expanded')).toBe('false')
    await click('.ln-setup-toggle')
    await click('.ln-setup-checklist [data-section="workspace"]')
    expect(nav.checklist.onOpenSettings).toHaveBeenCalledWith('workspace')
    await click('.ln-setup-checklist .ln-icon-button')
    expect(find('.ln-setup-checklist')).toBeNull()
    expect(localStorage.getItem(SETUP_CHECKLIST_DISMISSED_KEY)).toBe('1')
  })

  it('hands Quick Ask a persistent opener rather than an unmounted item', async () => {
    const nav = await mountSidebar()
    const opener = await openMenu('[data-testid="sidebar-create-trigger"]')
    const item = '[data-testid="quick-ask-trigger"]'
    expect(find(item)?.getAttribute('aria-keyshortcuts')).toContain('Control+Shift+K')
    await click(item)
    await vi.waitFor(() => expect(nav.onQuickAsk).toHaveBeenCalledWith(opener))
    expect(find(item)).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('keeps account history separate from account settings', async () => {
    const nav = await mountSidebar()
    await openMenu('[data-testid="sidebar-account-trigger"]')
    expect(document.querySelectorAll('.ln-profile-menu [data-disabled]')).toHaveLength(1)
    await click('[data-testid="sidebar-history-trigger"]')
    await vi.waitFor(() => expect(nav.profile.onHistory).toHaveBeenCalledOnce())
    expect(nav.profile.onSettings).not.toHaveBeenCalled()
  })
})

describe('dialog focus, navigation and scrolling', () => {
  it.each([true, false])('focuses an enabled initial field or the surface itself (enabled: %s)', async enabled => {
    const opener = document.body.appendChild(document.createElement('button'))
    try {
      opener.focus()
      const render = (open: boolean) => act(async () => {
        root.render(createElement(SurfaceDialog, { title: 'Preferences', open, onClose: vi.fn(),
          children: createElement('input', { 'data-dialog-initial-focus': '', disabled: !enabled }) }))
      })
      await render(true)
      expect(document.activeElement).toBe(find(enabled ? '[data-dialog-initial-focus]' : '.ln-surface-dialog'))
      expect(document.activeElement).not.toBe(find('[data-testid="surface-dialog-close"]'))
      await render(false)
      await vi.waitFor(() => expect(document.activeElement).toBe(opener))
    } finally { opener.remove() }
  })

  it('does not navigate away after choosing to keep unsaved settings', async () => {
    const leave = vi.fn(async () => {})
    await guardedSettingsTask((proceed, keep) => { keep?.(); proceed() }, leave)
    expect(leave).not.toHaveBeenCalled()
  })

  it('tracks independent portal and chat scrolls and cancels timers on unmount', () => {
    vi.useFakeTimers()
    host.innerHTML = '<div class="ln-app"><main></main></div><div class="ln-portal"><aside></aside></div>'
    const chat = host.querySelector('main')!, menu = host.querySelector('aside')!
    const stop = installAutoHideScrollbars()
    try {
      chat.dispatchEvent(new Event('scroll'))
      vi.advanceTimersByTime(500)
      menu.dispatchEvent(new Event('scroll'))
      expect(chat.classList.contains('ln-scrolling')).toBe(true)
      vi.advanceTimersByTime(400)
      expect(chat.classList.contains('ln-scrolling')).toBe(false)
      expect(menu.classList.contains('ln-scrolling')).toBe(true)
    } finally { stop() }
    expect(menu.classList.contains('ln-scrolling')).toBe(false)
    chat.dispatchEvent(new Event('scroll'))
    expect(chat.classList.contains('ln-scrolling')).toBe(false)
  })
})
