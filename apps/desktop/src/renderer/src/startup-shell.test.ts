import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopStartupSnapshot, SupervisorSnapshot } from '@contracts'
import {
  authoritativeWorkspaceIsAvailable,
  BootstrapShell,
  StartupGate,
  StartupRouteLoading,
  StartupWorkspace,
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
    expect(markup).toContain('LOOM 正在保存本地状态并关闭后台服务')
    expect(markup).not.toContain('正在保存本地状态。')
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
    vi.stubGlobal('window', { loom: { platform: 'darwin' } })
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
  }, 15_000)
})


describe('startup recovery surfaces', () => {
  const noop = (): void => undefined
  const exportDiagnostics = async (): Promise<void> => undefined

  it('renders the waiting gate as a labelled modal recovery surface', () => {
    const markup = renderToStaticMarkup(createElement(StartupGate, {
      waiting: true,
      error: 'blocked',
      onRetry: noop,
      onExportDiagnostics: exportDiagnostics
    }))

    expect(markup).toContain('role="alertdialog"')
    expect(markup).toContain('aria-modal="true"')
    expect(markup).toContain('aria-labelledby="startup-recovery-title"')
    expect(markup).toContain('data-startup-route="location"')
    expect(markup).toContain('<h1 id="startup-recovery-title"')
    expect(markup).toContain('暂时无法打开会话')
    expect(markup).toContain('重新打开')
    expect(markup).toContain('导出诊断')
  })

  it('renders route recovery for a camp and loading canvas while waiting is false', () => {
    const recovery = renderToStaticMarkup(createElement(StartupRouteLoading, {
      kind: 'camp',
      waiting: true,
      error: 'blocked',
      onRetry: noop,
      onExportDiagnostics: exportDiagnostics
    }))
    expect(recovery).toContain('role="alertdialog"')
    expect(recovery).toContain('<h2 id="startup-recovery-title"')
    expect(recovery).toContain('data-startup-route="camp"')
    expect(recovery).toContain('重新打开')

    const loading = renderToStaticMarkup(createElement(StartupRouteLoading, {
      kind: 'camp',
      waiting: false,
      error: null,
      onRetry: noop
    }))
    expect(loading).not.toContain('role="alertdialog"')
    expect(loading).toContain('startup-loading-canvas')
    expect(loading).toContain('data-startup-route="camp"')
    // 启动标识使用用户批准的 WebP 资产；图是装饰性的（空 alt + aria-hidden），
    // 进度由外层 role=status 的读屏文本承担，不重复播报。
    expect(loading).toContain('<img')
    expect(loading).toContain('data-brand-mark="loom-mark"')
    expect(loading).toMatch(/src="[^"]*(?:loom-brand-user-approved-256\.webp|data:image\/webp;base64,)/)
    expect(loading).toMatch(/<img[^>]*class="startup-loading-mark"[^>]*alt=""[^>]*aria-hidden="true"/)
  })

  it('mounts the matching route recovery inside the disabled startup workspace', () => {
    vi.stubGlobal('window', {
      loom: {
        platform: 'darwin',
        exportDiagnostics
      }
    })
    try {
      const missing = renderToStaticMarkup(createElement(StartupWorkspace, {
        snapshot: null,
        feedbackVisible: false,
        error: 'blocked',
        onRetry: noop
      }))
      expect(missing).toContain('role="alertdialog"')
      expect(missing).toContain('data-startup-route="location"')
      expect(missing).toContain('aria-busy="true"')

      const snapshot: DesktopStartupSnapshot = {
        schemaVersion: 1,
        sessionId: 'session-1',
        startupLocationMode: 'last_location',
        lastSettingsSection: 'general',
        restorableLocationStatus: 'valid',
        restorableLocation: { kind: 'camp', threadId: 'thread-1' }
      }
      const markup = renderToStaticMarkup(createElement(StartupWorkspace, {
        snapshot,
        feedbackVisible: false,
        error: 'blocked',
        onRetry: noop
      }))
      expect(markup).toContain('data-startup-frame="camp"')
      expect(markup).toContain('data-startup-route="camp"')
      expect(markup).toContain('role="alertdialog"')
      expect(markup).toContain('aria-busy="true"')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps local appearance and safe diagnostics available in the bootstrap shell', () => {
    vi.stubGlobal('document', { documentElement: { dataset: {}, style: {} } })
    try {
      const markup = renderToStaticMarkup(createElement(BootstrapShell, {
        snapshot: supervisorSnapshot({
          fullCoreState: 'blocked',
          authorityState: { kind: 'unknown' },
          startupPhase: null,
          capabilities: {
            authoritativeWorkspace: false,
            coreRequests: false,
            localPreferences: true,
            supervisorStatus: true,
            diagnosticsExport: true,
            fullCoreRetry: false
          },
          localDegradations: [{
            code: 'appearance_read_failed',
            message: 'internal technical detail',
            retryable: true,
            details: null
          }]
        })
      }))

      expect(markup).toContain('bootstrap-shell')
      // 启动品牌与 Sidebar 同源（loom-native LoomMark / 用户批准的 WebP）；
      // 标识本身对读屏隐藏，品牌只由 header 的 LOOM 文本播报一次。
      expect(markup).toMatch(/<header class="bootstrap-shell-brand" aria-label="LOOM"><span aria-hidden="true"><img class="ln-brand-mark"[^>]*alt="LOOM"/)
      expect(markup).toMatch(/src="[^"]*(?:loom-brand-user-approved-256\.webp|data:image\/webp;base64,)/)
      expect(markup).toContain('alt="LOOM"')
      expect(markup).not.toContain('Loom AI')
      expect(markup).toContain('跟随系统')
      expect(markup).toContain('日间')
      expect(markup).toContain('夜间')
      expect(markup).toContain('部分本机设置暂时无法读取')
      expect(markup).toContain('导出诊断')
      expect(markup).not.toContain('internal technical detail')
      expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>重新打开<\/button>/)
    } finally {
      vi.unstubAllGlobals()
    }
  }, 15_000)
})
