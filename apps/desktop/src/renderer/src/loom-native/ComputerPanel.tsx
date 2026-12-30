import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import { ComputerAgentAccess } from './ComputerAgentAccess'
import { ComputerUnavailableHint } from './ComputerUnavailableHint'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComputerAgentApproval, ComputerControl, ComputerEvent, ComputerFrame, ComputerPort, ComputerShareScope, ComputerStatus, ComputerView } from './host-services'
import { computerShareAccess, computerShareCopy, hostFeatureError, screenPoint, wheelDetent } from './host-services'
import { Icon, IconButton } from './icons'
import { FormMessage } from './Controls'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'
import { presentErrorMessage } from '../error-message'

const KEYS: Record<string, string> = { Enter:'enter', Tab:'tab', Backspace:'backspace', Delete:'delete', ArrowLeft:'left', ArrowRight:'right', ArrowUp:'up', ArrowDown:'down', Home:'home', End:'end', PageUp:'pageup', PageDown:'pagedown' }

/** A person driving the screen needs a near-live echo of each confirmed input; a
 * view-only screen can idle far slower. Both stay inside the band this UI promises. */
const CONTROL_FRAME_INTERVAL_MS = 260
const VIEW_FRAME_INTERVAL_MS = 950
/** Mirrors the Host's own minimum capture interval, so an immediate refresh after a
 * confirmed input never spends its single request on a throttle rejection. */
export const COMPUTER_MIN_FRAME_INTERVAL_MS = 200

export function computerFrameIntervalMs(controlling: boolean): number {
  return controlling ? CONTROL_FRAME_INTERVAL_MS : VIEW_FRAME_INTERVAL_MS
}

/** Frame age is a live measurement, not a catalog sentence: both readings live here,
 * beside the number they describe, in the language the interface already shows. */
export function computerFrameAgeText(english: boolean, seconds: number): string {
  const whole = Math.floor(seconds)
  if (whole <= 0) return english ? 'Just now' : '刚刚'
  return english ? `${whole}s ago` : `${whole} 秒前`
}

export type ComputerFramePump = { start: () => void; wake: () => void; stop: () => void }

/** One capture at a time, always. A confirmed click/key/text asks for a fresh frame
 * through `wake`; while a capture is already in flight that request coalesces into a
 * single follow-up instead of a second concurrent read, and every capture is spaced
 * from the previous start, including an immediate refresh. */
export function createComputerFramePump(options: {
  capture: () => Promise<ComputerFrame>
  onFrame: (frame: ComputerFrame) => void
  onError: (cause: unknown) => void
  interval: () => number
  minIntervalMs: number
  active?: () => boolean
}): ComputerFramePump {
  const active = options.active ?? (() => true)
  let stopped = false
  let inFlight = false
  let coalesced = false
  let timer: ReturnType<typeof setTimeout> | undefined
  // Monotonic start times: capture + decode/transport latency consume the interval.
  let lastStart: number | undefined
  const remaining = (interval: number) => lastStart === undefined ? 0
    : Math.max(0, Math.ceil(lastStart + Math.max(options.minIntervalMs, interval) - performance.now()))
  const clear = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }
  const schedule = (delay: number) => { clear(); timer = setTimeout(() => { timer = undefined; void run() }, delay) }
  const run = async (): Promise<void> => {
    if (stopped) return
    if (inFlight) { coalesced = true; return }
    if (!active()) return
    const wait = remaining(0)
    if (wait > 0) { schedule(wait); return }
    inFlight = true
    lastStart = performance.now()
    try {
      const value = await options.capture()
      if (!stopped && active()) options.onFrame(value)
    } catch (cause) {
      // A failed read ends the loop, like the single-flight poll this replaced: the reader
      // closes the view in onError, so nothing here re-arms a timer for another try.
      if (!stopped) { stopped = true; options.onError(cause) }
    } finally {
      inFlight = false
    }
    if (stopped || !active()) return
    const delay = remaining(coalesced ? 0 : options.interval())
    coalesced = false
    schedule(delay)
  }
  return {
    start: () => { void run() },
    wake: () => {
      if (stopped || !active()) return
      if (inFlight) { coalesced = true; return }
      const wait = remaining(0)
      if (wait > 0) schedule(wait)
      else { clear(); void run() }
    },
    stop: () => { stopped = true; clear() }
  }
}

/** A user-consented live Host view. Capture and input are separate grants.
 * No automatic reacquisition, invisible heartbeat, credential or screenshot storage.
 * Revoking an assistant grant, stopping this view/control session and handing human
 * control back stay distinct actions (Mikka lib/computer/store.ts takeover/handback,
 * MIT commit 533d43cb; Rokbot desktop/src/main/cua-driver.ts emergencyStop, MIT
 * commit 018a2183). No background-input mode is offered because the Host protocol
 * publishes no such capability; agent input shares the physical gate and is refused
 * while a person holds takeover. */
export function ComputerPanel({ port, client, agent = null, theme = 'day', scopes, retryDiscovery, openSettings, onAvailabilityChange, onSessionActiveChange, allowModeChange }: { allowModeChange?: boolean; port?: ComputerPort; client?: ThreadClient; agent?: AgentProfile | null; theme?: 'day' | 'night'; scopes?: readonly ComputerShareScope[]; retryDiscovery?: () => void | Promise<void>; openSettings?: () => void; onAvailabilityChange?: (ready: boolean) => void; onSessionActiveChange?: (active: boolean) => void }) {
  const [status, setStatus] = useState<ComputerStatus | null>(null)
  const [view, setView] = useState<ComputerView | null>(null)
  const [control, setControl] = useState<ComputerControl | null>(null)
  const [frame, setFrame] = useState<(Omit<ComputerFrame, 'blob'> & { url: string; receivedAt: number }) | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [statusCheckFailed, setStatusCheckFailed] = useState(false)
  const [text, setText] = useState('')
  const [pendingApproval, setPendingApproval] = useState<ComputerAgentApproval | null>(null)
  const [tick, setTick] = useState(Date.now())
  const viewRef = useRef<ComputerView | null>(null)
  const controlRef = useRef<ComputerControl | null>(null)
  const epoch = useRef(0)
  const statusRead = useRef(0)
  const nextSequence = useRef(0)
  const inputQueue = useRef(Promise.resolve())
  const objectUrl = useRef<string | null>(null)
  const screen = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const clockSkew = useRef(0)
  const wakeFrame = useRef<(() => void) | null>(null)
  const interfaceLanguage = useInterfaceLanguage()
  // Own device (`scopes` undefined) keeps every capability; a shared device gets exactly
  // the scopes the Host issued. View only is a real state of this panel, not a hidden one.
  const copy = computerShareCopy(interfaceLanguage === 'en')
  const access = computerShareAccess(scopes)
  // The Host publishes its own floor; the UI never asks for a frame closer than that.
  const minFrameIntervalMs = Math.max(COMPUTER_MIN_FRAME_INTERVAL_MS, status?.limits?.minFrameIntervalMs ?? 0)

  const dropControl = useCallback(async (notify = true) => {
    const previous = controlRef.current
    controlRef.current = null
    setControl(null)
    // Back to view-only: re-rate the pending frame now instead of at the control cadence.
    if (previous) wakeFrame.current?.()
    if (previous && port) {
      try { await port.release({ viewId: previous.viewId, controlId: previous.controlId, generation: previous.generation }) }
      catch (cause) { if (notify) setError(uiAttribute("已停止输入，尚未确认已交还控制。{0}", hostFeatureError(cause))) }
    }
  }, [port])
  const stop = useCallback(async (notify = true) => {
    ++epoch.current
    const previous = viewRef.current
    viewRef.current = null
    controlRef.current = null
    setView(null); setControl(null); setFrame(null)
    if (objectUrl.current) { URL.revokeObjectURL(objectUrl.current); objectUrl.current = null }
    if (previous && port) {
      try { await port.stop(previous.viewId) }
      catch (cause) { if (notify) setError(uiAttribute("画面和输入已停止，尚未确认连接已关闭。{0}", hostFeatureError(cause))) }
    }
  }, [port])
  const refreshStatus = useCallback(async () => {
    if (!port) { setBusy(false); return }
    const ticket = ++statusRead.current
    setBusy(true); setError('')
    try {
      const value = await port.status()
      if (ticket !== statusRead.current) return
      setStatus(value); setStatusCheckFailed(false); clockSkew.current = value.serverTime - Date.now()
      if (!value.ready && value.reason) setError(hostFeatureError({ code: value.reason }))
    } catch (cause) {
      if (ticket !== statusRead.current) return
      setStatusCheckFailed(true); setError(hostFeatureError(cause))
    }
    finally { if (ticket === statusRead.current) setBusy(false) }
  }, [port])
  useEffect(() => {
    // A late status read from the previous computer must never paint its device here.
    statusRead.current++
    setStatus(null); setStatusCheckFailed(false)
    void refreshStatus()
    return () => { statusRead.current++ }
  }, [refreshStatus])
  useEffect(() => { if (status || statusCheckFailed) onAvailabilityChange?.(!statusCheckFailed && status?.ready === true) }, [status, statusCheckFailed, onAvailabilityChange])
  // Visibility only: the workspace can warn before a target switch while a view or
  // takeover lease is live. This never acquires, releases or revokes anything itself.
  useEffect(() => { onSessionActiveChange?.(!!view || !!control) }, [view, control, onSessionActiveChange])
  useEffect(() => () => { onSessionActiveChange?.(false) }, [onSessionActiveChange])
  useEffect(() => {
    const leave = () => { if (document.visibilityState === 'hidden') void stop(false) }
    const unload = () => { void stop(false) }
    document.addEventListener('visibilitychange', leave)
    window.addEventListener('pagehide', unload)
    return () => { document.removeEventListener('visibilitychange', leave); window.removeEventListener('pagehide', unload); void stop(false) }
  }, [stop])
  const currentDeviceId = status?.device?.deviceId ?? null
  useEffect(() => {
    // If the reported device changes while a view is open, end the old view instead of
    // letting its frames or input stand for the new computer.
    const current = viewRef.current
    if (current && currentDeviceId !== null && current.deviceId !== currentDeviceId) void stop(false)
  }, [currentDeviceId, stop])
  useEffect(() => {
    if (!view || !port) return
    const abort = new AbortController()
    const ticket = epoch.current
    const pump = createComputerFramePump({
      capture: () => port.frame(view.viewId, abort.signal),
      onFrame: value => {
        if (ticket !== epoch.current) return
        const url = URL.createObjectURL(value.blob)
        const previous = objectUrl.current
        objectUrl.current = url
        const { blob: _blob, ...meta } = value
        setFrame({ ...meta, url, receivedAt: Date.now() })
        if (previous) URL.revokeObjectURL(previous)
      },
      onError: cause => {
        if (abort.signal.aborted || ticket !== epoch.current) return
        setError(hostFeatureError(cause))
        void stop(false)
      },
      // Read when the next frame is scheduled, so taking or returning control re-rates
      // the cadence without tearing down the request already in flight.
      interval: () => computerFrameIntervalMs(!!controlRef.current),
      minIntervalMs: minFrameIntervalMs,
      active: () => ticket === epoch.current && viewRef.current?.viewId === view.viewId && document.visibilityState !== 'hidden'
    })
    wakeFrame.current = pump.wake
    pump.start()
    return () => { wakeFrame.current = null; abort.abort(); pump.stop() }
  }, [view, port, stop, minFrameIntervalMs])
  const hasFrame = frame !== null
  const holdingControl = control !== null
  // View-only holds no control lease ticker, so frame age needs its own clock.
  useEffect(() => {
    if (!hasFrame || holdingControl) return
    const timer = setInterval(() => setTick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasFrame, holdingControl])
  useEffect(() => {
    if (!control || !port) return
    let ended = false
    const identity = { viewId: control.viewId, controlId: control.controlId, generation: control.generation }
    const heartbeat = setInterval(() => {
      if (ended || !controlRef.current || document.visibilityState !== 'visible') return
      void port.heartbeat(identity).then(value => {
        if (ended || controlRef.current?.controlId !== identity.controlId) return
        controlRef.current = { ...controlRef.current, ...value }
        setControl(current => current?.controlId === identity.controlId ? { ...current, ...value } : current)
      }).catch(cause => {
        if (ended) return
        setError(hostFeatureError(cause)); void dropControl(false)
      })
    }, 4500)
    const clock = setInterval(() => {
      const now = Date.now(); setTick(now)
      const lease = controlRef.current
      if (lease && now + clockSkew.current >= Math.min(lease.expiresAt, lease.totalDeadline)) { setError(uiAttribute("控制授权已到期，输入已停止。")); void dropControl(false) }
    }, 500)
    return () => { ended = true; clearInterval(heartbeat); clearInterval(clock) }
  }, [control?.controlId, port, dropControl])

  const beginView = async () => {
    if (!port || !access.view || !status?.device || busy) return
    const ticket = ++epoch.current
    setBusy(true); setError('')
    try {
      const next = await port.startView(status.device.deviceId)
      if (ticket !== epoch.current || document.visibilityState !== 'visible') { await port.stop(next.viewId); return }
      viewRef.current = next; setView(next); clockSkew.current = next.serverTime - Date.now()
    } catch (cause) { if (ticket === epoch.current) setError(hostFeatureError(cause)) }
    finally { setBusy(false) }
  }
  const acquire = async () => {
    if (!port || !access.control || !viewRef.current || busy) return
    const current = viewRef.current
    const ticket = epoch.current
    setBusy(true); setError('')
    try {
      const next = await port.acquire(current.viewId, current.deviceId)
      if (ticket !== epoch.current || !viewRef.current || document.visibilityState !== 'visible') { await port.release({ viewId: next.viewId, controlId: next.controlId, generation: next.generation }); return }
      nextSequence.current = next.seq ?? 0
      controlRef.current = next; setControl(next); screen.current?.focus()
      // Control just began: read the screen now instead of waiting out the view cadence.
      wakeFrame.current?.()
    } catch (cause) { if (ticket === epoch.current) setError(hostFeatureError(cause)) }
    finally { setBusy(false) }
  }
  const send = useCallback((event: ComputerEvent) => {
    const lease = controlRef.current
    if (!lease || !port || document.visibilityState !== 'visible') return
    const ticket = epoch.current
    const id = lease.controlId
    inputQueue.current = inputQueue.current.then(async () => {
      const latest = controlRef.current
      if (ticket !== epoch.current || !latest || latest.controlId !== id || document.visibilityState !== 'visible') return
      const seq = ++nextSequence.current
      const result = await port.input({ viewId: latest.viewId, controlId: latest.controlId, generation: latest.generation }, seq, event)
      if (!result.applied || result.seq !== seq || result.generation !== latest.generation) throw new Error(uiAttribute("未收到输入确认，控制已停止。"))
      // The ACK can land after this view closed or after control moved to another lease:
      // only the session that is still live and visible may read a fresh frame for it.
      if (ticket === epoch.current && controlRef.current?.controlId === id && document.visibilityState === 'visible') wakeFrame.current?.()
    }).catch(cause => { if (controlRef.current?.controlId === id) { setError(hostFeatureError(cause)); void dropControl(false) } })
  }, [port, dropControl])
  useEffect(() => {
    const target = screen.current
    if (!target || !control) return
    const wheel = (event: WheelEvent) => {
      const current = image.current
      if (!current || !frame) return
      // A wheel event carries a device-specific pixel distance; the wire delta counts
      // detents, so this maps one gesture to one bounded integer detent (never a raw
      // pixel delta) and the Host scales it exactly once for its platform.
      const detent = wheelDetent(event.deltaY)
      if (detent === 0) return
      const point = screenPoint(current.getBoundingClientRect(), frame.bounds, event.clientX, event.clientY)
      if (!point) return
      event.preventDefault()
      send({ kind: 'wheel', ...point, delta: detent })
    }
    target.addEventListener('wheel', wheel, { passive: false })
    return () => target.removeEventListener('wheel', wheel)
  }, [control?.controlId, frame?.bounds.x, frame?.bounds.y, frame?.bounds.width, frame?.bounds.height, send])
  const seconds = control ? Math.max(0, Math.ceil((control.totalDeadline - tick - clockSkew.current) / 1000)) : 0
  // Server capture time mapped to the local clock; a Host that sends no timestamp still
  // gets an honest age from the moment the frame reached this window.
  const frameAgeSeconds = frame ? Math.max(0, Math.floor((tick - (frame.capturedAt > 0 ? frame.capturedAt - clockSkew.current : frame.receivedAt)) / 1000)) : 0
  const rawRect = pendingApproval?.rect ?? (pendingApproval?.x != null && pendingApproval.y != null ? { x: pendingApproval.x - 16, y: pendingApproval.y - 16, w: 32, h: 32 } : null)
  const targetRect = frame && rawRect && frame.bounds.width > 0 && frame.bounds.height > 0 ? {
    x: ((rawRect.x - frame.bounds.x) / frame.bounds.width) * 100,
    y: ((rawRect.y - frame.bounds.y) / frame.bounds.height) * 100,
    w: (rawRect.w / frame.bounds.width) * 100,
    h: (rawRect.h / frame.bounds.height) * 100,
  } : null
  const targetPoint = frame && frame.bounds.width > 0 && frame.bounds.height > 0 && pendingApproval?.x != null && pendingApproval.y != null ? {
    x: ((pendingApproval.x - frame.bounds.x) / frame.bounds.width) * 100,
    y: ((pendingApproval.y - frame.bounds.y) / frame.bounds.height) * 100,
  } : null
  return <section className="ln-computer-panel" aria-label={uiAttribute("电脑控制")}>
    <div className="ln-computer-title"><div><strong>{uiAttribute("电脑")}</strong><span>{control ? uiAttribute("由你控制") : view ? access.readOnly && scopes !== undefined ? copy.readOnly : uiAttribute("仅查看") : uiAttribute("未连接")}</span></div><IconButton icon="refresh" label={uiAttribute("检查电脑连接")} disabled={busy || !!view} onClick={() => { void refreshStatus() }}/></div>
    <p className="ln-computer-scope">{access.readOnly && scopes !== undefined ? copy.readOnlyNote : uiAttribute("先允许查看屏幕；点一下画面立即接管鼠标和键盘，最长五分钟，可点“交还助手”停止。")}</p>
    {error && <><FormMessage error>{uiAttribute(presentErrorMessage(error))}</FormMessage>{presentErrorMessage(error) !== error && <details><summary>{uiAttribute('诊断详情')}</summary><pre>{error}</pre></details>}</>}
    <ComputerUnavailableHint status={status} viewActive={!!view} busy={busy} hasPort={!!port} statusFailed={statusCheckFailed} refreshStatus={port ? refreshStatus : undefined} retryDiscovery={retryDiscovery} openSettings={openSettings}/>
    <div ref={screen} className={`ln-computer-screen${control ? ' is-controlled' : ''}`} tabIndex={control ? 0 : -1} role={control ? 'application' : undefined} aria-label={control ? uiAttribute("远程桌面输入区域；Escape交还助手") : access.readOnly ? copy.screenReadOnly : uiAttribute("所选电脑屏幕；点击接管")} onKeyDown={event => {
      if (!controlRef.current) return
      if (event.key === 'Escape') { event.preventDefault(); void dropControl(); return }
      if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
      if (KEYS[event.key]) { event.preventDefault(); send({ kind: 'key', key: KEYS[event.key]! }) }
      else if ([...event.key].length === 1) { event.preventDefault(); send({ kind: 'text', text: event.key }) }
    }}>
      {frame ? <div className="ln-computer-picture" style={{ width: `min(100cqw, ${100 * frame.width / frame.height}cqh)`, aspectRatio: `${frame.width} / ${frame.height}` }}><img ref={image} src={frame.url} alt={uiAttribute("所选电脑实时屏幕")} draggable={false} onClick={event => {
        if (!controlRef.current) { void acquire(); return }
        const point = screenPoint(event.currentTarget.getBoundingClientRect(), frame.bounds, event.clientX, event.clientY)
        if (point) { screen.current?.focus(); send({ kind: 'pointer', action: 'click', button: 'left', ...point }) }
      }} onContextMenu={event => {
        if (!controlRef.current) return
        event.preventDefault()
        const point = screenPoint(event.currentTarget.getBoundingClientRect(), frame.bounds, event.clientX, event.clientY)
        if (point) send({ kind: 'pointer', action: 'click', button: 'right', ...point })
      }}/>{pendingApproval && targetRect && <span aria-hidden="true" className="ln-computer-approval-target" style={{ left: `${targetRect.x}%`, top: `${targetRect.y}%`, width: `${targetRect.w}%`, height: `${targetRect.h}%` }}/>}{pendingApproval && targetPoint && <span aria-hidden="true" className="ln-computer-cursor" style={{ left: `${targetPoint.x}%`, top: `${targetPoint.y}%` }}><svg viewBox="0 0 16 16" focusable="false"><path d="M0 0 L15 6.5 L7.5 8.5 L5.5 15 Z"/></svg></span>}</div> : <div className="ln-computer-placeholder"><Icon name="computer" size={43}/><strong>{view ? uiAttribute("正在连接屏幕…") : !port ? uiAttribute("此设备暂不支持查看屏幕") : status?.ready ? uiAttribute("查看这台电脑的屏幕") : uiAttribute("电脑连接未就绪")}</strong><span>{view ? uiAttribute("请稍候") : status?.ready ? uiAttribute("点击下方按钮开始查看") : uiAttribute("请检查电脑连接")}</span></div>}
    </div>
    <div className="ln-computer-actions">{!view ? <button type="button" className="ln-action is-primary" disabled={busy || !port || !access.view || !status?.ready || !status.device} onClick={() => { void beginView() }}>{uiAttribute("允许本次查看屏幕")}</button> : <>{control ? <button type="button" className="ln-action is-danger" data-action="emergency-stop" onClick={() => { void stop() }}>{uiAttribute("紧急停止")}</button> : <button type="button" className="ln-action" data-action="stop-view" onClick={() => { void stop() }}>{uiAttribute("断开画面")}</button>}{control ? <button type="button" className="ln-action is-danger" data-action="handback" onClick={() => { void dropControl() }}>{uiAttribute("交还助手 · {0}秒", seconds)}</button> : access.control ? <button type="button" className="ln-action is-primary" data-action="takeover" disabled={busy || !frame} onClick={() => { void acquire() }}>{uiAttribute("接管电脑")}</button> : <button type="button" className="ln-action" disabled aria-disabled="true">{copy.takeoverReadOnly}</button>}</>}</div>
    {control && <div className="ln-computer-inputs"><p>{uiAttribute("点击画面后可打字。按 Esc 交还助手；离开页面或五分钟后自动停止。")}</p><div className="ln-computer-keys">{[['Enter','enter'],['Tab','tab'],['Esc','escape'],['⌫','backspace'],['↑','up'],['↓','down']].map(([label,key]) => <button key={key} type="button" className="ln-action" onClick={() => send({ kind: 'key', key: key! })}>{label}</button>)}</div><form onSubmit={event => { event.preventDefault(); if (text.trim()) { send({ kind: 'text', text }); setText('') } }}><input value={text} onChange={event => setText(event.target.value)} maxLength={2048} placeholder={uiAttribute("向电脑输入文字…")} aria-label={uiAttribute("发送到电脑的文字")} autoComplete="off"/><button type="submit" className="ln-action" disabled={!text}>{uiAttribute("输入")}</button></form></div>}
    {frame && <small className="ln-computer-footnote">{frame.width} × {frame.height} · {view?.platform} · {computerFrameAgeText(interfaceLanguage === 'en', frameAgeSeconds)} {uiAttribute("· 查看授权仅限本次连接")}</small>}
    {client && access.agent && <ComputerAgentAccess key={agent?.agentId} allowModeChange={allowModeChange} port={port?.agents}
      client={client} agent={agent} device={status?.device ?? null} nodeId={status?.nodeId} humanControl={control !== null} onTarget={setPendingApproval} theme={theme}/>}
  </section>
}
