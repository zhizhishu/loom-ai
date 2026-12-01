import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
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

  it('is subscribed by the persistent LoomApp shell and only navigates to Settings › About', () => {
    const source = readFileSync(new URL('./LoomApp.tsx', import.meta.url), 'utf8')
    expect(source).toContain('const shellUpdates = useAppUpdates(updateApiForShell(environment))')
    expect(source).toContain("<UpdateRailBadge snapshot={shellUpdates.snapshot} onOpen={() => leaveSettings(() => openSettings('about'))}/>")
  })
})
