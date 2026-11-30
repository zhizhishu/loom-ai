import { useEffect, useRef, useState } from 'react'
import type {
  AppearanceSnapshot,
  DesktopStartupSnapshot,
  RestorableLocation,
  SupervisorSnapshot,
  ThemePreference
} from '@contracts'
import { AppHeader } from './AppHeader'
import { readErrorMessage } from './error-message'
import { UiText, uiAttribute } from './interface-language'
import { LoomMark } from './loom-native/Avatar'
import { NavigationShell } from './NavigationShell'
import { localizeExecutionEngineTerms } from './product-copy'
import { StartupLoadingCanvas } from './StartupLoadingCanvas'
import { startupTargetFromSnapshot } from './startup-location'
import { applyAppearanceSnapshot, initialAppearanceSnapshot } from './theme'
import { ThreadNavigation } from './ThreadNavigation'

export const SHUTDOWN_FEEDBACK_DELAY_MS = 400

export type WindowDragStripPage = 'compose' | 'teams' | 'members' | 'automations' | 'missions' | 'memory' | 'settings'

type NavigationView = 'compose' | 'camp' | 'members' | 'teams' | 'automations' | 'missions' | 'memory' | 'settings'

export function windowDragStripPage(view: NavigationView): WindowDragStripPage | null {
  return view === 'compose'
    || view === 'members'
    || view === 'teams'
    || view === 'automations'
    || view === 'missions'
    || view === 'memory'
    || view === 'settings'
    ? view
    : null
}

export function WindowDragStrip({
  page
}: {
  page: WindowDragStripPage
}): React.JSX.Element {
  return <div className={`window-drag-strip window-drag-strip-${page}`} aria-hidden="true" />
}

export function ControlledShutdownOverlay({
  visible = true
}: {
  visible?: boolean
}): React.JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!visible) return
    dialogRef.current?.focus({ preventScroll: true })
  }, [visible])

  useEffect(() => {
    if (visible) return undefined
    const preventPendingInteraction = (event: KeyboardEvent): void => {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    window.addEventListener('keydown', preventPendingInteraction, true)
    return () => window.removeEventListener('keydown', preventPendingInteraction, true)
  }, [visible])

  return (
    <div
      ref={dialogRef}
      className={`shutdown-scrim ${visible ? 'is-visible' : 'is-pending'}`}
      role={visible ? 'dialog' : undefined}
      aria-modal={visible ? true : undefined}
      aria-live={visible ? 'polite' : undefined}
      aria-busy={visible ? true : undefined}
      aria-hidden={visible ? undefined : true}
      aria-labelledby={visible ? 'controlled-shutdown-title' : undefined}
      aria-describedby={visible
        ? 'controlled-shutdown-description controlled-shutdown-evidence'
        : undefined}
      tabIndex={visible ? -1 : undefined}
      onKeyDown={(event) => {
        if (!visible || event.key !== 'Tab') return
        event.preventDefault()
        dialogRef.current?.focus({ preventScroll: true })
      }}
    >
      {visible && (
        <section className="shutdown-card">
          <span className="shutdown-safe-mark" aria-hidden="true">
            <svg viewBox="0 0 20 20" focusable="false">
              <path d="M10 2.75 4.75 5.1v4.05c0 3.55 1.97 6.23 5.25 8.1 3.28-1.87 5.25-4.55 5.25-8.1V5.1L10 2.75Z" />
            </svg>
          </span>
          <div className="shutdown-card-content">
            <h2 id="controlled-shutdown-title"><UiText zh={"正在安全退出"} /></h2>
            <p id="controlled-shutdown-description"><UiText zh={"LOOM 正在保存本地状态并关闭后台服务。"} /></p>
            <span className="shutdown-progress-track" role="progressbar" aria-label={uiAttribute("正在完成安全退出")}>
              <i />
            </span>
            <p className="shutdown-evidence-note" id="controlled-shutdown-evidence"><UiText zh={"未完成的任务会取消，未确认的改动保留为待核对记录。"} /></p>
          </div>
        </section>
      )}
    </div>
  )
}

export function authoritativeWorkspaceIsAvailable(
  snapshot: SupervisorSnapshot | null
): boolean {
  return snapshot?.runtimeMode === 'full_core'
    && snapshot.fullCoreState === 'ready'
    && snapshot.capabilities.authoritativeWorkspace
    && snapshot.capabilities.coreRequests
}

export function startupView(target: RestorableLocation | null): NavigationView {
  return target?.kind === 'camp' || target?.kind === 'members' || target?.kind === 'teams' || target?.kind === 'memory'
    ? target.kind
    : 'compose'
}

/** The normal page chrome, without mounting any Core-backed query or mutation. */
export function StartupWorkspace({
  snapshot,
  feedbackVisible,
  error,
  onRetry
}: {
  snapshot: DesktopStartupSnapshot | null
  feedbackVisible: boolean
  error: string | null
  onRetry(): void
}): React.JSX.Element {
  const target = snapshot ? startupTargetFromSnapshot(snapshot) : null
  const view = startupView(target)
  const dragPage = windowDragStripPage(view)
  const ignore = (): void => undefined
  const ignoreAsync = async (): Promise<void> => undefined
  const contentClass = view === 'camp' ? 'task-content camp-content'
    : view === 'members' ? 'members-content'
      : view === 'memory' ? 'memory-content' : 'task-content compose-content'
  return (
    <>
    <NavigationShell platform={window.rovai.platform} disabled
      className={view === 'camp' ? 'app-shell-camp' : ''}
      data-startup-frame={target?.kind ?? 'location'}
    >
      <ThreadNavigation
        platform={window.rovai.platform}
        view={view}
        state="loading"
        disabled
        navigation={null}
        activeThreadId={null}
        pendingMemoryCount={0}
        onNewConversation={ignore}
        onMembers={ignore}
        onAutomations={ignore}
        onMemory={ignore}
        onSettings={ignore}
        onOpenProject={ignore}
        onThread={ignore}
        onRemoveProject={ignoreAsync}
        onRename={ignoreAsync}
        onDelete={ignoreAsync}
        onDeleteError={ignore}
        onError={ignore}
      />
      {view === 'camp' && <AppHeader
        threadTitle={uiAttribute("对话")}
        contextLabel={null}
        thread={null}
        onFocusApprovals={ignore}
      />}
      {dragPage && <WindowDragStrip page={dragPage} />}
      <main className={`content ${contentClass}`} aria-busy="true">
        {error && (target
          ? <StartupRouteLoading
              kind={target.kind}
              waiting
              error={error}
              onRetry={onRetry}
              onExportDiagnostics={() => window.rovai.exportDiagnostics()}
            />
          : <StartupGate waiting error={error} onRetry={onRetry}
              onExportDiagnostics={() => window.rovai.exportDiagnostics()} />)}
      </main>
    </NavigationShell>
    {error === null && <StartupLoadingCanvas
      visible={feedbackVisible}
      route={target?.kind ?? 'location'}
    />}
    </>
  )
}

export function BootstrapShell({
  snapshot
}: {
  snapshot: SupervisorSnapshot | null
}): React.JSX.Element {
  const [appearance, setAppearance] = useState<AppearanceSnapshot>(
    () => initialAppearanceSnapshot(document.documentElement)
  )
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'retry' | 'diagnostics' | null>(null)

  useEffect(() => {
    let disposed = false
    const acceptSnapshot = (next: AppearanceSnapshot): void => {
      if (disposed) return
      applyAppearanceSnapshot(document.documentElement, next)
      setAppearance(next)
    }
    void window.rovai.appearance.get().then(acceptSnapshot).catch(() => undefined)
    const unsubscribe = window.rovai.appearance.onChanged(acceptSnapshot)
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  const authorityCopy = bootstrapAuthorityCopy(snapshot)
  const retry = async (): Promise<void> => {
    setBusy('retry')
    setActionError(null)
    try {
      await window.rovai.supervisor.retryFullCore()
    } catch {
      setActionError(uiAttribute('暂时无法重新打开，请重试。'))
    } finally {
      setBusy(null)
    }
  }
  const exportDiagnostics = async (): Promise<void> => {
    setBusy('diagnostics')
    setActionError(null)
    try {
      await window.rovai.exportDiagnostics()
    } catch {
      setActionError(uiAttribute('暂时无法导出诊断，请重试。'))
    } finally {
      setBusy(null)
    }
  }
  const changeAppearance = async (preference: ThemePreference): Promise<void> => {
    setActionError(null)
    try {
      setAppearance(await window.rovai.appearance.setPreference(preference))
    } catch {
      setActionError(uiAttribute('暂时无法保存外观设置，请重试。'))
    }
  }

  return (
    <div className="bootstrap-shell" data-runtime-mode={snapshot?.runtimeMode ?? 'bootstrap_only'}>
      <WindowDragStrip page="settings" />
      <header className="bootstrap-shell-brand" aria-label="LOOM">
        <span aria-hidden="true"><LoomMark /></span>
        <span>LOOM</span>
      </header>
      <main className="bootstrap-shell-main">
        <section className="bootstrap-authority-card" aria-live="polite">
          <span className={`bootstrap-authority-state state-${snapshot?.fullCoreState ?? 'idle'}`}>
            {authorityCopy.eyebrow}
          </span>
          <h1>{authorityCopy.title}</h1>
          <p>{authorityCopy.description}</p>
          <div className="bootstrap-actions">
            <button
              className="primary-button"
              type="button"
              disabled={busy !== null || !snapshot?.capabilities.fullCoreRetry}
              onClick={() => void retry()}
            >
              {busy === 'retry' ? uiAttribute("正在打开会话") : uiAttribute("重新打开")}
            </button>
            <button
              className="quiet-button"
              type="button"
              disabled={busy !== null}
              onClick={() => void exportDiagnostics()}
            >
              {busy === 'diagnostics' ? uiAttribute("正在导出…") : uiAttribute("导出诊断")}
            </button>
          </div>
          {actionError && (
            <p className="bootstrap-action-error" role="alert">
              {actionError}
            </p>
          )}
        </section>

        <aside className="bootstrap-local-card">
          <div>
            <span className="bootstrap-local-label"><UiText zh={"本地外观"} /></span>
            <p><UiText zh={"你仍然可以调整外观。"} /></p>
          </div>
          <div className="bootstrap-theme-options" role="group" aria-label={uiAttribute("外观主题")}>
            {([
              ['system', '跟随系统'],
              ['day', '日间'],
              ['night', '夜间']
            ] as const).map(([preference, label]) => (
              <button
                type="button"
                aria-pressed={appearance.preference === preference}
                onClick={() => void changeAppearance(preference)}
                key={preference}
              >
                {uiAttribute(label)}
              </button>
            ))}
          </div>
          {(snapshot?.localDegradations.length ?? 0) > 0 && (
            <div className="bootstrap-degradations">
              <span className="bootstrap-local-label"><UiText zh={"本机设置提示"} /></span>
              <p><UiText zh={"部分本机设置暂时无法读取，可导出诊断以排查原因。"} /></p>
            </div>
          )}
        </aside>
      </main>
    </div>
  )
}

export function bootstrapAuthorityCopy(snapshot: SupervisorSnapshot | null): {
  eyebrow: string
  title: string
  description: string
} {
  const starting = !snapshot || snapshot.fullCoreState === 'idle' || snapshot.fullCoreState === 'starting'
  return {
    eyebrow: starting ?uiAttribute("请稍候") :uiAttribute("会话尚未就绪"),
    title: starting ?uiAttribute("正在打开会话") :uiAttribute("暂时无法打开会话"),
    description: starting ?uiAttribute("准备好后会自动打开。") :uiAttribute("请重新打开，或导出诊断以排查原因。")
  }
}

function StartupRecoveryActions({ onRetry, onExportDiagnostics }: {
  onRetry(): void
  onExportDiagnostics?: () => Promise<unknown>
}): React.JSX.Element {
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState(false)
  const exportDiagnostics = async (): Promise<void> => {
    setExporting(true)
    setExportError(false)
    try { await onExportDiagnostics?.() }
    catch { setExportError(true) }
    finally { setExporting(false) }
  }
  return <div className="startup-route-actions">
    <button className="primary-button" type="button" onClick={onRetry}><UiText zh={"重新打开"} /></button>
    {onExportDiagnostics && <button className="quiet-button" type="button" disabled={exporting} onClick={() => void exportDiagnostics()}>
      {exporting ? uiAttribute("正在导出…") : uiAttribute("导出诊断")}
    </button>}
    {exportError && <p role="alert"><UiText zh={"暂时无法导出诊断，请重试。"} /></p>}
  </div>
}

function StartupRecoverySurface({
  route,
  headingLevel,
  onRetry,
  onExportDiagnostics
}: {
  route: string
  headingLevel: 1 | 2
  onRetry(): void
  onExportDiagnostics?: () => Promise<unknown>
}): React.JSX.Element {
  const headingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true })
  }, [])

  const title = headingLevel === 1
    ? <h1 id="startup-recovery-title" ref={headingRef} tabIndex={-1}><UiText zh={"暂时无法打开会话"} /></h1>
    : <h2 id="startup-recovery-title" ref={headingRef} tabIndex={-1}><UiText zh={"暂时无法打开会话"} /></h2>

  return (
    <section
      className="startup-recovery-canvas"
      data-startup-route={route}
      data-startup-status="waiting"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="startup-recovery-title"
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return
        const actions = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        if (!actions.length) return
        const first = actions[0]
        const last = actions.at(-1)!
        if (event.shiftKey && (document.activeElement === first || document.activeElement === headingRef.current)) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }}
    >
      <div className="startup-recovery-content">
        {title}
        <StartupRecoveryActions onRetry={onRetry} onExportDiagnostics={onExportDiagnostics} />
      </div>
    </section>
  )
}

export function StartupGate({
  waiting,
  onRetry,
  onExportDiagnostics
}: {
  waiting: boolean
  error: string | null
  onRetry(): void
  onExportDiagnostics?: () => Promise<unknown>
}): React.JSX.Element {
  if (!waiting) return <StartupLoadingCanvas visible route="location" />
  return <StartupRecoverySurface route="location" headingLevel={1} onRetry={onRetry} onExportDiagnostics={onExportDiagnostics} />
}

export function StartupRouteLoading({
  kind,
  waiting,
  onRetry,
  onExportDiagnostics
}: {
  kind: RestorableLocation['kind']
  waiting: boolean
  error: string | null
  onRetry(): void
  onExportDiagnostics?: () => Promise<unknown>
}): React.JSX.Element {
  if (!waiting) return <StartupLoadingCanvas visible route={kind} />
  return <StartupRecoverySurface route={kind} headingLevel={2} onRetry={onRetry} onExportDiagnostics={onExportDiagnostics} />
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function stringField(value: Record<string, unknown>, key: string): string | null {
  return typeof value[key] === 'string' ? value[key] as string : null
}

export function errorMessage(error: unknown): string {
  return localizeExecutionEngineTerms(readErrorMessage(error))
}
