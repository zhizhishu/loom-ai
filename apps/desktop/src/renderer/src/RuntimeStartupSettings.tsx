import { CommonEnvironmentEditor, useCommonEnvironment } from './CommonEnvironmentEditor'
import { PiModelProviderSection } from './PiModelProviderSection'
import { useThreadClient } from './camp-client'
import { Activity, useCallback, useEffect, useId, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { AdapterKind, RuntimeStatus, RuntimeStartupInspection } from '@contracts'
import { configurationFromSnapshot, conflictValue, editableSnapshot, withSnapshotValue, type FieldConflict, type RuntimeStartupConfiguration, type RuntimeStartupSettings as StartupSettings } from './runtime-startup-editor'
import { AppDialogContent, AppDialogFooter, AppDialogHeader, DialogControlIcon } from './AppDialog'
import { adapterLabel, PRODUCT_RUNTIME_LOGOS } from './runtime-products'
import { normalizedStartupConfiguration, runtimeStartupKey, startupEdits } from './runtime-startup-draft'
import { runtimeAvailabilityPresentation, runtimeStartupStatus } from './runtime-status'
import { readErrorMessage } from './error-message'
import { UiText, uiAttribute } from './interface-language'
import { FormMessage, SurfaceDialog } from './loom-native/Controls'
import './loom-native/runtime-settings.css'

const EMPTY: RuntimeStartupConfiguration = { programPath: null, environment: [] }
const INSPECTION_LABELS: Record<RuntimeStartupInspection['status'], string> = {
  missing: '没找到程序，请检查路径', recognized: '已找到程序，点「检查状态」确认能否使用', version_unverified: '已找到程序，但无法读取版本',
  authentication_required: '请重新登录，或检查模型服务的 API 密钥', ready: '检查通过', check_failed: '无法连接，请检查程序路径和连接设置'
}

export type RuntimeStartupLeaveGuard = () => Promise<boolean>

export function RuntimeStartupSettings({ runtimeKind, health, onBack, backLabel, active = true, onLeaveGuardChange, nativeTheme }: {
  runtimeKind: AdapterKind; health: RuntimeStatus | null; onBack?(): void; backLabel?: string; active?: boolean
  onLeaveGuardChange?(guard: RuntimeStartupLeaveGuard | null): void
  nativeTheme?: 'day' | 'night'
}): React.JSX.Element {
  const client = useThreadClient()
  const common = useCommonEnvironment(runtimeKind, health?.hostPlatform === 'windows-x64')
  const [saved, setSaved] = useState<StartupSettings | null>(null)
  const [draft, setDraft] = useState<RuntimeStartupConfiguration>(EMPTY)
  const [busy, setBusy] = useState<'load' | 'save' | 'pick' | 'inspect' | 'check' | null>('load')
  const [error, setError] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [conflicts, setConflicts] = useState<FieldConflict[]>([])
  const [inspection, setInspection] = useState<RuntimeStartupInspection | null>(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const pendingLeave = useRef<{ promise: Promise<boolean>; resolve(allowed: boolean): void } | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saveCompleted, setSaveCompleted] = useState(false)
  const [piReset, setPiReset] = useState(0)
  const [pi, setPi] = useState({ dirty: false, saving: false })
  const onPiDraft = useCallback((dirty: boolean, saving: boolean) => setPi({ dirty, saving }), [])
  const sequence = useRef(0)
  const loaded = useRef(false)
  const state = useRef({ draft, busy, dirty: false, saved })
  const id = useId()
  const startupDirty = saved !== null && runtimeStartupKey(draft) !== runtimeStartupKey(saved.configuration)
  const dirty = startupDirty || common.dirty
  const canSave = dirty && conflicts.length === 0
  state.current = { draft, busy: pi.saving ? 'save' : busy, dirty: dirty || pi.dirty, saved }
  const item = health?.runtimeAvailability.find((candidate) => candidate.runtimeKind === runtimeKind)
  const initialPath = item?.discovery.executablePath ?? null
  const label = adapterLabel(runtimeKind)

  const requestLeave = useCallback((): Promise<boolean> => {
    if (pendingLeave.current) return pendingLeave.current.promise
    if (state.current.busy === 'save') return Promise.resolve(false)
    if (!state.current.dirty) return Promise.resolve(true)
    let resolve!: (allowed: boolean) => void
    const promise = new Promise<boolean>(complete => { resolve = complete })
    pendingLeave.current = { promise, resolve }
    setConfirmLeave(true)
    return promise
  }, [])

  useEffect(() => {
    onLeaveGuardChange?.(requestLeave)
    return () => {
      onLeaveGuardChange?.(null)
      pendingLeave.current?.resolve(false)
      pendingLeave.current = null
    }
  }, [onLeaveGuardChange, requestLeave])

  const applySaved = (settings: StartupSettings): void => {
    setSaved(settings)
    setDraft(settings.configuration)
    common.accept(settings.commonEnvironment ?? { revision: 0, environment: {} })
    setConflicts([])
  }

  useEffect(() => {
    if (loaded.current) return
    let active = true
    setBusy('load')
    setError(null)
    setLoadError(null)
    void client.request<StartupSettings>('runtime.startup.get', { runtimeKind }).then((settings) => {
      if (!active) return
      applySaved(settings); loaded.current = true
    }).catch((nextError) => { if (active) setLoadError(readErrorMessage(nextError)) })
      .finally(() => { if (active) setBusy(null) })
    return () => { active = false; if (!state.current.dirty) loaded.current = false }
  }, [client, runtimeKind, loadAttempt])

  useEffect(() => {
    return () => { sequence.current += 1 }
  }, [runtimeKind])

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent): void => {
      if (state.current.dirty || state.current.busy === 'save') { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [])

  const change = (next: RuntimeStartupConfiguration): void => {
    setSaveCompleted(false)
    sequence.current += 1
    setDraft(next)
    setInspection(null)
    setError(null)
  }

  const inspect = async (next: RuntimeStartupConfiguration, deep = false): Promise<void> => {
    const request = ++sequence.current
    setBusy(deep ? 'check' : 'inspect')
    setError(null)
    setInspection(null)
    try {
      const result = await client.request<RuntimeStartupInspection>(deep ? 'runtime.startup.check' : 'runtime.startup.inspect', {
        runtimeKind, configuration: normalizedStartupConfiguration({ programPath: next.programPath, environment: next.environment }),
        commonEnvironment: common.edit()
      })
      if (sequence.current === request) setInspection(result)
    } catch (nextError) {
      if (sequence.current === request) setError(readErrorMessage(nextError))
    } finally {
      if (sequence.current === request) setBusy(null)
    }
  }

  const choose = async (): Promise<void> => {
    setBusy('pick')
    setError(null)
    try {
      const path = await client.selectRuntimeExecutable?.()
      if (path) {
        const next = { ...state.current.draft, programPath: path }
        change(next)
        setBusy(null)
        await inspect(next)
      } else setBusy(null)
    } catch (nextError) { setError(readErrorMessage(nextError)); setBusy(null) }
  }

  const save = async (): Promise<void> => {
    if (!saved || !canSave || busy) return
    const next = normalizedStartupConfiguration(draft)
    try { common.edit() } catch { return }
    setBusy('save')
    setSaveCompleted(false)
    setError(null)
    try {
      const edits = startupEdits(saved, next)
      const response = await client.request<StartupSettings | { status: 'conflict'; latest: StartupSettings; conflicts: FieldConflict[] }>('runtime.startup.save', {
        runtimeKind, edits, commonEnvironment: common.dirty ? common.edit() : undefined
      })
      if ('status' in response) {
        let merged = editableSnapshot(response.latest.configuration)
        for (const edit of edits) merged = withSnapshotValue(merged, edit.path, edit.after)
        const rebased = configurationFromSnapshot(merged)
        setSaved(response.latest)
        setDraft(rebased)
        setConflicts(response.conflicts)
        return
      }
      applySaved(response)
      if (response.commonEnvironment) common.saved(response.commonEnvironment)
      setSaveCompleted(true)
    } catch (nextError) {
      const message = readErrorMessage(nextError)
      if (message.includes('Common environment changed')) common.fail(uiAttribute('共用设置已在别处更改，请重新打开后再编辑'))
      else setError(message)
    }
    finally { setBusy(null) }
  }

  const discard = (): void => {
    if (!saved) return
    sequence.current += 1
    setSaveCompleted(false)
    setDraft(saved.configuration)
    setConflicts([])
    // Common settings can reload their saved baseline independently.
    common.discard()
    setInspection(null)
    setError(null)
  }

  const retryRead = (): void => {
    loaded.current = false
    setLoadAttempt((value) => value + 1)
  }

  const finishLeave = (allowed: boolean): void => {
    if (allowed) {
      discard()
      if (pi.dirty) { setPiReset(value => value + 1); setPi({ dirty: false, saving: false }) }
      // A local Back can immediately enter the App's navigation guard again.
      state.current.dirty = false
    }
    const pending = pendingLeave.current
    pendingLeave.current = null
    setConfirmLeave(false)
    pending?.resolve(allowed)
  }

  const resolveConflict = (conflict: FieldConflict, keepMine: boolean): void => {
    if (!keepMine) {
      setDraft(current => configurationFromSnapshot(withSnapshotValue(editableSnapshot(current), conflict.path, conflict.current)))
    }
    setConflicts(current => current.filter(item => item !== conflict))
    setError(null)
  }

  const current = !dirty && !saved?.reconnectRequired && !error && !inspection ? item : null
  const status = inspection?.status ?? (current && runtimeStartupStatus(current))
  const statusLabel = busy === 'inspect' ? uiAttribute('正在查找程序…')
    : busy === 'check' ? uiAttribute('正在检查状态…')
      : current?.status === 'incompatible' ? runtimeAvailabilityPresentation(current).detail
        : status ? uiAttribute(INSPECTION_LABELS[status]) : null
  const locked = busy !== null || pi.saving || saved === null || loadError !== null
  const displayedPath = draft.programPath ?? (inspection ? inspection.executablePath :
    !startupDirty && !saved?.reconnectRequired && !error && busy !== 'inspect' && busy !== 'check' ? initialPath : null)
  const environmentIncomplete = (inspection?.searchEnvironment?.diagnosticCodes?.length ?? 0) > 0

  const programPathSection = <section className="runtime-startup-section">
        <div className="runtime-startup-section-heading"><label htmlFor={`${id}-path`}><UiText zh={"程序路径"} /></label>
          <button className="quiet-button" type="button" disabled={locked || draft.programPath === null}
            onClick={() => { const next = { ...draft, programPath: null }; change(next); void inspect(next) }}><UiText zh={"自动查找"} /></button></div>
        <div className="runtime-startup-path">
          <input id={`${id}-path`} value={displayedPath ?? ''} placeholder={client.selectRuntimeExecutable ? uiAttribute("自动检测") : uiAttribute("程序的完整路径")} readOnly={Boolean(client.selectRuntimeExecutable)} disabled={locked} onChange={(event) => change({ ...draft, programPath: event.target.value || null })} title={displayedPath ?? undefined} />
          {client.selectRuntimeExecutable && <button className="quiet-button" type="button" disabled={locked} onClick={() => void choose()}><UiText zh={"选择文件"} /><DialogControlIcon name="folder" /></button>}
        </div>
        <div className="runtime-startup-inspection">
          <span role="status" className={`runtime-startup-result${status === 'authentication_required' || status === 'version_unverified' ? ' is-warning' : status === 'missing' || status === 'check_failed' ? ' is-error' : ''}`}>
            {statusLabel}{statusLabel && inspection?.reportedVersion && <span className="runtime-startup-version">{inspection.reportedVersion}</span>}
          </span>
          <button className="quiet-button" type="button" disabled={locked} onClick={() => void inspect(draft, true)}><UiText zh={"检查状态"} /><DialogControlIcon name="refresh" /></button>
        </div>
        {environmentIncomplete && <p className="runtime-startup-result is-warning" role="status"><UiText zh={"部分位置无法检查，找不到程序时请手动选择路径"} /></p>}
      </section>

  const piAdvancedProgramPath = <details className="runtime-startup-advanced">
    <summary>
      <span className="runtime-startup-advanced-copy">
        <strong><UiText zh={"高级选项"} /></strong>
        <small>{draft.programPath ? uiAttribute('自定义程序路径') : uiAttribute('自动检测')}{statusLabel ? ` · ${statusLabel}` : ''}</small>
      </span>
    </summary>
    {programPathSection}
  </details>

  // Hidden settings categories retain their draft, leave guard and confirmation dialog.
  return <><Activity mode={active ? 'visible' : 'hidden'}><section className="runtime-startup-page" aria-busy={busy === 'load' || busy === 'save'}>
    {onBack && <button className="quiet-button runtime-startup-back" type="button" disabled={busy === 'save' || pi.saving}
      onClick={() => { void requestLeave().then(allowed => { if (allowed) onBack() }) }}><DialogControlIcon name="back" />{backLabel ?? uiAttribute('智能体')}</button>}
    {!nativeTheme && <header className="runtime-startup-heading">
      <span className="ln-runtime-mark" aria-hidden="true"><img src={PRODUCT_RUNTIME_LOGOS[runtimeKind]} width={27} height={27} alt="" /></span>
      <div><h1>{label}</h1><p><UiText zh={"启动设置"} /></p></div>
    </header>}
    {busy === 'load' && <p role="status"><UiText zh={"正在读取…"} /></p>}
    {loadError && <FormMessage error>{loadError}{' '}<button className="quiet-button" type="button" onClick={retryRead} disabled={busy !== null}><UiText zh={"重试"} /></button></FormMessage>}
    <div className="runtime-startup-form">
      {runtimeKind === 'pi' && <PiModelProviderSection key={piReset} disabled={busy !== null} onDraftState={onPiDraft}/>}
      <form className="runtime-startup-form" noValidate onSubmit={(event) => { event.preventDefault(); void save() }}>
      {runtimeKind !== 'pi' && programPathSection}
      <CommonEnvironmentEditor environment={common} fields={Boolean(nativeTheme)} disabled={locked} onChange={() => { sequence.current++; setInspection(null); setError(null); setSaveCompleted(false) }}/>
      {runtimeKind === 'pi' && piAdvancedProgramPath}
      {saved && error && <FormMessage error>{error}</FormMessage>}
      {conflicts.map((conflict) => <div className="runtime-save-conflict" role="alert" key={JSON.stringify(conflict.path)}>
        <p>{conflict.label}<UiText zh={"也在别处修改过。请选择要保留的版本，其他更改不会丢失。"} /></p>
        <p className="runtime-conflict-value"><UiText zh={"另一处的修改："} />{conflictValue(conflict)}</p>
        <div className="runtime-conflict-actions">
          <button className="quiet-button" data-runtime-conflict-choice="mine" type="button" disabled={locked} onClick={() => resolveConflict(conflict, true)}><UiText zh={"保留我的修改"} /></button>
          <button className="quiet-button" data-runtime-conflict-choice="external" type="button" disabled={locked} onClick={() => resolveConflict(conflict, false)}><UiText zh={"采用另一处的修改"} /></button>
        </div>
      </div>)}
      <footer className="runtime-startup-actions member-editor-save-row">
        <span className="member-editor-save-status" role="status">{saveCompleted && <UiText zh="已保存" />}</span>
        <div>
          <button className="quiet-button" type="button" disabled={!dirty || locked} onClick={discard}><UiText zh={"放弃更改"} /></button>
          <button className="quiet-button member-editor-save" type="submit" disabled={!canSave || locked}><DialogControlIcon name="save" />{busy === 'save' ? uiAttribute("正在保存…") : runtimeKind === 'pi' ? uiAttribute("保存启动设置") : uiAttribute("保存")}</button>
        </div>
      </footer>
      </form>
    </div>
  </section></Activity>
    {nativeTheme ? <SurfaceDialog open={confirmLeave} title={uiAttribute('放弃更改？')} description={uiAttribute('连接设置还没保存')} theme={nativeTheme} onClose={() => finishLeave(false)} className="ln-room-dialog"><div className="ln-room-content"><footer className="ln-form-actions"><button type="button" className="ln-action" onClick={() => finishLeave(false)}>{uiAttribute('继续编辑')}</button><button type="button" className="ln-action is-primary" onClick={() => finishLeave(true)}>{uiAttribute('放弃更改')}</button></footer></div></SurfaceDialog> : <Dialog.Root open={confirmLeave} onOpenChange={(open) => { if (!open) finishLeave(false) }}><Dialog.Portal><Dialog.Overlay className="dialog-overlay app-dialog-overlay" /><AppDialogContent width="compact" tone="attention">
      <AppDialogHeader title={uiAttribute("放弃更改？")} description={uiAttribute("启动设置还没保存")} />
      <AppDialogFooter><button className="quiet-button" data-dialog-autofocus onClick={() => finishLeave(false)}><UiText zh={"继续编辑"} /></button><button className="ln-action is-danger" onClick={() => finishLeave(true)}><UiText zh={"放弃更改"} /></button></AppDialogFooter>
    </AppDialogContent></Dialog.Portal></Dialog.Root>}
  </>
}
