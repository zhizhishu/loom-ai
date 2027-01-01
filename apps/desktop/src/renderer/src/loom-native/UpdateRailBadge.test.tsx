// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AppUpdateSnapshot, AppUpdatesApi } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { UpdateRailBadge, updateApiForShell, updateRailBadgeIcon } from './UpdateRailBadge'

function snapshot(overrides: Partial<AppUpdateSnapshot> = {}): AppUpdateSnapshot {
  return {
    currentVersion: '0.1.0',
    status: 'available',
    availableRelease: { version: '0.1.1', releaseName: null, releaseDate: null, releaseNotes: null },
    lastCheckSource: 'startup', checkedAt: null, lastSuccessfulCheckAt: null,
    downloadPercent: null, transferredBytes: null, totalBytes: null, bytesPerSecond: null,
    failureReason: null, pendingPrompt: null,
    ...overrides
  }
}

describe('sidebar update badge', () => {
  it('renders the compact available state as navigation-only markup', () => {
    const onOpen = vi.fn()
    const html = renderToStaticMarkup(createElement(UpdateRailBadge, { snapshot: snapshot(), onOpen }))
    expect(html).toContain('data-testid="sidebar-update-badge"')
    expect(html).toContain('data-update-kind="available"')
    expect(html).toContain('打开关于与更新')
    expect(html).toContain('v0.1.1')
    expect(html).toContain('有更新')
    expect(html).not.toContain('自动检查')
  })

  it('uses distinct existing rail icons for each state family', () => {
    expect(updateRailBadgeIcon('available')).toBe('download')
    expect(updateRailBadgeIcon('downloading')).toBe('download')
    expect(updateRailBadgeIcon('ready')).toBe('check')
    expect(updateRailBadgeIcon('installing')).toBe('refresh')
    expect(updateRailBadgeIcon('failed')).toBe('blocked')
  })

  it('stays hidden for idle, up-to-date, empty and bridge-less snapshots', () => {
    for (const value of [
      null,
      snapshot({ status: 'idle', availableRelease: null }),
      snapshot({ status: 'up_to_date', availableRelease: null })
    ]) {
      expect(renderToStaticMarkup(createElement(UpdateRailBadge, { snapshot: value, onOpen: () => undefined }))).toBe('')
    }
  })

  it('prefers the desktop updater bridge, falls back to server updates, and otherwise has none', () => {
    const desktop = { appUpdates: { kind: 'desktop' } as unknown as AppUpdatesApi }
    const serverUpdates = { kind: 'server' } as unknown as AppUpdatesApi
    expect(updateApiForShell({ desktop, serverUpdates } as unknown as BusinessEnvironment)).toBe(desktop.appUpdates)
    expect(updateApiForShell({ serverUpdates } as unknown as BusinessEnvironment)).toBe(serverUpdates)
    expect(updateApiForShell({} as unknown as BusinessEnvironment)).toBeNull()
  })

  it('keeps the compact status dot keyboard-focusable and navigates only on activation', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const onOpen = vi.fn()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    try {
      await act(async () => root.render(<UpdateRailBadge snapshot={snapshot()} onOpen={onOpen}/>))
      const button = host.querySelector<HTMLButtonElement>('button[data-testid="sidebar-update-badge"]')!
      button.focus()
      expect(document.activeElement).toBe(button)
      expect(button.getAttribute('aria-label')).toContain('打开关于与更新')
      expect(onOpen).not.toHaveBeenCalled()
      await act(async () => button.click())
      expect(onOpen).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})
