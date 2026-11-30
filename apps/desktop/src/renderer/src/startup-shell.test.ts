import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { SupervisorSnapshot } from '@contracts'
import {
  authoritativeWorkspaceIsAvailable,
  bootstrapAuthorityCopy,
  ControlledShutdownOverlay,
  SHUTDOWN_FEEDBACK_DELAY_MS,
  WindowDragStrip,
  windowDragStripPage
} from './startup-shell'

function supervisorSnapshot(
  overrides: Partial<SupervisorSnapshot> = {}
): SupervisorSnapshot {
  return {
    schemaVersion: 1,
    revision: 1,
    generation: 1,
    runtimeMode: 'bootstrap_only',
    fullCoreState: 'starting',
    authorityState: { kind: 'assessing' },
    startupPhase: 'assessing_authority',
    restartAttempt: 0,
    capabilities: {
      authoritativeWorkspace: false,
      coreRequests: false,
      localPreferences: true,
      supervisorStatus: true,
      diagnosticsExport: true,
      fullCoreRetry: false
    },
    localDegradations: [],
    coreSubsystems: [],
    lastError: null,
    migrationProgress: null,
    ...overrides
  }
}

describe('availability-first workspace gate', () => {
  it('mounts the authoritative workspace only for one fully ready capability snapshot', () => {
    expect(authoritativeWorkspaceIsAvailable(null)).toBe(false)
    expect(authoritativeWorkspaceIsAvailable(supervisorSnapshot())).toBe(false)
    expect(authoritativeWorkspaceIsAvailable(supervisorSnapshot({
      runtimeMode: 'full_core',
      fullCoreState: 'ready',
      authorityState: { kind: 'current', origin: 'existing' },
      capabilities: {
        authoritativeWorkspace: true,
        coreRequests: false,
        localPreferences: true,
        supervisorStatus: true,
        diagnosticsExport: true,
        fullCoreRetry: false
      }
    }))).toBe(false)
    expect(authoritativeWorkspaceIsAvailable(supervisorSnapshot({
      runtimeMode: 'full_core',
      fullCoreState: 'ready',
      authorityState: { kind: 'current', origin: 'existing' },
      startupPhase: null,
      capabilities: {
        authoritativeWorkspace: true,
        coreRequests: true,
        localPreferences: true,
        supervisorStatus: true,
        diagnosticsExport: true,
        fullCoreRetry: false
      }
    }))).toBe(true)
  })

  it('keeps an occupied authority technical reason out of the recovery copy', () => {
    const copy = bootstrapAuthorityCopy(supervisorSnapshot({
      fullCoreState: 'blocked',
      authorityState: {
        kind: 'owned_by_active_core',
        dataDir: '/private/authority',
        owner: { pid: 42 }
      },
      startupPhase: null
    }))

    expect(copy.title).toBe('暂时无法打开会话')
    expect(copy.description).toContain('导出诊断')
    expect(`${copy.title}${copy.description}`).not.toMatch(/Core|工作区|数据|authority/)
  })

  it('uses the same product recovery copy for Windows preparation failures', () => {
    const copy = bootstrapAuthorityCopy(supervisorSnapshot({
      fullCoreState: 'blocked',
      authorityState: { kind: 'unknown' },
      startupPhase: 'preparing_windows_data_root'
    }))

    expect(copy.title).toBe('暂时无法打开会话')
    expect(copy.description).toContain('重新打开')
    expect(`${copy.title}${copy.description}`).not.toMatch(/Core|数据库|壳层|目录/)
  })
})

describe('controlled shutdown surface', () => {
  it('delays safe-exit feedback while keeping the shutdown surface non-interactive', () => {
    expect(SHUTDOWN_FEEDBACK_DELAY_MS).toBe(400)

    const pendingMarkup = renderToStaticMarkup(createElement(ControlledShutdownOverlay, {
      visible: false
    }))
    expect(pendingMarkup).toContain('shutdown-scrim is-pending')
    expect(pendingMarkup).toContain('aria-hidden="true"')
    expect(pendingMarkup).not.toContain('role="dialog"')
    expect(pendingMarkup).not.toContain('正在安全退出')

    const markup = renderToStaticMarkup(createElement(ControlledShutdownOverlay))
    expect(markup).toContain('shutdown-scrim is-visible')
    expect(markup).toContain('role="dialog"')
    expect(markup).toContain('aria-modal="true"')
    expect(markup).toContain('aria-live="polite"')
    expect(markup).toContain('aria-busy="true"')
    expect(markup).toContain('aria-labelledby="controlled-shutdown-title"')
    expect(markup).toContain('aria-describedby="controlled-shutdown-description controlled-shutdown-evidence"')
    expect(markup).toContain('tabindex="-1"')
    expect(markup).toContain('shutdown-safe-mark')
    expect(markup).toContain('正在安全退出')
    expect(markup).toContain('保存本地状态并关闭后台服务')
    expect(markup).toContain('未完成的任务会取消')
    expect(markup).toContain('未确认的改动')
    expect(markup).toContain('待核对记录')
    expect(markup).not.toContain('AgentRun')
    expect(markup).not.toContain('shutdown-stop-mark')
    expect(markup).not.toContain('<button')
  })
})

describe('window drag strips', () => {
  it('drags only the pages that own the top edge and never renders copy', () => {
    expect(windowDragStripPage('compose')).toBe('compose')
    expect(windowDragStripPage('settings')).toBe('settings')
    expect(windowDragStripPage('members')).toBe('members')
    expect(windowDragStripPage('memory')).toBe('memory')
    expect(windowDragStripPage('camp')).toBeNull()

    const strips = (['compose', 'settings', 'members', 'memory'] as const)
      .map((page) => renderToStaticMarkup(createElement(WindowDragStrip, { page })))
    expect(strips[0]).toContain('window-drag-strip-compose')
    expect(strips[1]).toContain('window-drag-strip-settings')
    expect(strips[2]).toContain('window-drag-strip-members')
    expect(strips[3]).toContain('window-drag-strip-memory')
    for (const strip of strips) {
      expect(strip).toContain('aria-hidden="true"')
      expect(strip).not.toContain('快速对话')
      expect(strip).not.toContain('设置')
    }
  })
})

describe('language-bootstrap first frame', () => {
  it('holds locale-dependent page copy until the local language snapshot is restored', async () => {
    const { App } = await import('./App')
    vi.stubGlobal('document', { documentElement: { dataset: {}, style: {} } })
    vi.stubGlobal('window', { rovai: { platform: 'darwin' } })
    try {
      const markup = renderToStaticMarkup(createElement(App))
      expect(markup).toContain('language-bootstrap')
      expect(markup).not.toContain('unified-sidebar')
      expect(markup).not.toContain('bootstrap-shell')
      expect(markup).not.toContain('sidebar-empty')
      expect(markup).not.toContain('onboarding-app-shell')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
