// SPDX-License-Identifier: MIT
// Foreground quick ask temporarily replaces the single-chat editor.
// It is a deliberately isolated fastloop call: no history, attachments, tools or inbox/stop side effects.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'
import './quick-ask.css'
import { knownSubagentUsage, subagentUsageText } from './subagent-usage'
import { VoiceDraft } from './VoiceDraft'

export const FOREGROUND_ASK_TIMEOUT_MS = 30_000

export type ForegroundAskStatus = 'idle' | 'asking' | 'answered' | 'failed' | 'expired'

export type ForegroundAskController = {
  /** Identity of this client + thread + run/epoch scope; changes unmount foreground voice resources. */
  scope: string
  text: string
  answer: string | null
  status: ForegroundAskStatus
  pending: boolean
  durationMs?: number | null
  cacheReadTokens?: number | null
  /** Drop only this page's wait, not the request or any background work. */
  cancelWait?(): void
  setText(value: string): void
  ask(text?: string): Promise<void>
}

const clientTokens = new WeakMap<object, number>()
let nextClientToken = 0
function clientToken(client: object | null | undefined): string {
  if (!client) return 'none'
  const known = clientTokens.get(client)
  if (known !== undefined) return String(known)
  const token = ++nextClientToken
  clientTokens.set(client, token)
  return String(token)
}

type ForegroundAskOptions = {
  client: Pick<ThreadClient, 'request'> | null | undefined
  threadId: string | null | undefined
  /** Thread + run id + execution epoch identity; any change hides old answers immediately. */
  scopeKey?: string | null
  timeoutMs?: number
}

type AskFlight = {
  question: string
  client: Pick<ThreadClient, 'request'>
  threadId: string
  scope: string
  startedAt: number
  timer?: ReturnType<typeof setTimeout>
}

/** Exact production request body for the isolated foreground fastloop call. Never sends `text`. */
export function foregroundAskParams(threadId: string, question: string) {
  return { threadId, question, effort: 'off' as const, isolate: true as const }
}

/** Only an explicitly isolated answer for the same thread may be shown; reasoning is never read. */
export function readForegroundAskAnswer(raw: unknown, threadId: string): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as { isolated?: unknown; threadId?: unknown; text?: unknown }
  if (row.isolated !== true || row.threadId !== threadId) return null
  if (typeof row.text !== 'string' || row.text.trim().length === 0) return null
  return row.text
}

/** Never infer cache usage or display metadata from a rejected answer. */
export function readForegroundAskCacheReadTokens(raw: unknown, threadId: string): number | null {
  if (readForegroundAskAnswer(raw, threadId) === null) return null
  const { cacheReadTokens } = raw as { cacheReadTokens?: unknown }
  return knownSubagentUsage({ cacheReadTokens })?.cacheReadTokens ?? null
}

/** Dictation offers append-only final fragments; repeated identical fragments are never swallowed. */
export function appendDictationText(current: string, value: string): string {
  return current + value
}

export function useForegroundAsk({
  client,
  threadId,
  scopeKey = null,
  timeoutMs = FOREGROUND_ASK_TIMEOUT_MS
}: ForegroundAskOptions): ForegroundAskController {
  const scope = `${clientToken(client)}:${threadId ?? ''}:${scopeKey ?? ''}`
  const [text, setTextState] = useState('')
  const [view, setView] = useState<{
    client: ForegroundAskOptions['client']
    scope: string
    answer: string | null
    status: ForegroundAskStatus
    durationMs?: number | null
    cacheReadTokens?: number | null
  }>({ client, scope, answer: null, status: 'idle' })
  const textRef = useRef('')
  const currentRef = useRef({ client, threadId, scope })
  currentRef.current = { client, threadId, scope }
  // Monotonic generation rejects stale callbacks even when the same scope string returns later (A→B→A).
  const generationRef = useRef(0)
  const generationScopeRef = useRef(scope)
  if (generationScopeRef.current !== scope) {
    generationScopeRef.current = scope
    generationRef.current += 1
  }
  const generation = generationRef.current
  const flightRef = useRef<AskFlight | null>(null)

  const clearFlight = useCallback(() => {
    const flight = flightRef.current
    if (flight?.timer !== undefined) clearTimeout(flight.timer)
    flightRef.current = null
  }, [])

  // A new connection, thread, run or epoch invalidates the single in-flight ask and clears old answers.
  useEffect(() => {
    clearFlight()
    textRef.current = ''
    setTextState('')
    setView({ client, scope, answer: null, status: 'idle' })
    return clearFlight
  }, [client, scope, clearFlight])

  const setText = useCallback((value: string) => {
    const current = currentRef.current
    if (generationRef.current !== generation || current.client !== client || current.scope !== scope) return
    textRef.current = value
    setTextState(value)
  }, [client, scope, generation])

  const cancelWait = useCallback(() => {
    if (generationRef.current !== generation || flightRef.current?.scope !== scope) return
    clearFlight()
    setView({ client, scope, answer: null, status: 'idle' })
  }, [clearFlight, client, scope, generation])

  const ask = useCallback(async (override?: string) => {
    if (generationRef.current !== generation) return
    const question = (override !== undefined ? override : textRef.current).trim()
    if (!question) return
    const { client: activeClient, threadId: activeThreadId, scope: activeScope } = currentRef.current
    if (!activeClient || !activeThreadId) return
    const pending = flightRef.current
    // An identical double submit while the same question is in flight never double-posts.
    if (pending && pending.scope === activeScope && pending.question === question) return
    clearFlight()
    const flight: AskFlight = { question, client: activeClient, threadId: activeThreadId, scope: activeScope, startedAt: performance.now() }
    flightRef.current = flight
    setView({ client: activeClient, scope: activeScope, answer: null, status: 'asking' })
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      flight.timer = setTimeout(() => {
        if (flightRef.current !== flight) return
        flightRef.current = null
        setView({ client: activeClient, scope: activeScope, answer: null, status: 'expired' })
      }, timeoutMs)
    }
    try {
      const response = await activeClient.request<unknown>('chat.muse.fastloop', foregroundAskParams(activeThreadId, question))
      if (flightRef.current !== flight) return
      const current = currentRef.current
      if (current.client !== activeClient || current.threadId !== activeThreadId || current.scope !== activeScope) return
      if (flight.timer !== undefined) clearTimeout(flight.timer)
      flightRef.current = null
      const reply = readForegroundAskAnswer(response, activeThreadId)
      if (reply === null) {
        setView({ client: activeClient, scope: activeScope, answer: null, status: 'failed' })
        return
      }
      const elapsed = performance.now() - flight.startedAt
      setView({
        client: activeClient, scope: activeScope, answer: reply, status: 'answered',
        durationMs: Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed) : null,
        cacheReadTokens: readForegroundAskCacheReadTokens(response, activeThreadId)
      })
    } catch {
      if (flightRef.current !== flight) return
      const current = currentRef.current
      if (current.client !== activeClient || current.threadId !== activeThreadId || current.scope !== activeScope) return
      if (flight.timer !== undefined) clearTimeout(flight.timer)
      flightRef.current = null
      setView({ client: activeClient, scope: activeScope, answer: null, status: 'failed' })
    }
  }, [clearFlight, generation, timeoutMs])

  const active = view.client === client && view.scope === scope
  const answer = active ? view.answer : null
  const status: ForegroundAskStatus = active ? view.status : 'idle'
  return {
    scope, text: active ? text : '', answer, status, pending: status === 'asking',
    durationMs: active ? view.durationMs ?? null : null,
    cacheReadTokens: active ? view.cacheReadTokens ?? null : null,
    cancelWait, setText, ask
  }
}

export type ForegroundAskMode = 'ask' | 'supplement'

export type ForegroundAskProps = {
  controller: ForegroundAskController
  onClose?(): void
  /** Current composer text for the single explicit manual import; never mutated. */
  draft: string
  /** True only when the composer holds plain text (no files, quote or multi-assistant group); single-chat @/＠ is plain text. */
  plainText: boolean
  /** Existing steer callback is available only for an exact current execution target. */
  canSupplement?: boolean
  onSupplement?(): void
  /** Identity of the exact current steer target selected for supplement; any change requires reselection. */
  supplementKey?: string | null
  /** Existing independent-new-task callback; absent means no new-task action. */
  canStartNewTask?: boolean
  onStartNewTask?(): void
  /** Host opt-in; both bring props are required to show the action, and false keeps it disabled. */
  canBringAnswerToDraft?: boolean
  /** Receives the current full public answer and controller scope only on explicit click. */
  onBringAnswerToDraft?(answer: string, scope: string): void
}

export function ForegroundAsk({ controller, onClose, draft, plainText, canSupplement = false, onSupplement, supplementKey = null, canStartNewTask = false, onStartNewTask, canBringAnswerToDraft, onBringAnswerToDraft }: ForegroundAskProps) {
  const t = useUiText()
  const composing = useRef(false)
  const [supplementChoice, setSupplementChoice] = useState<string | null>(null)
  // Synchronous lock: same-frame double clicks must not call onSupplement twice before React clears the route.
  const confirmLock = useRef(false)
  const scopeRef = useRef(controller.scope)
  scopeRef.current = controller.scope
  const textRef = useRef(controller.text)
  textRef.current = controller.text
  const supplementKeyNow = `${controller.scope}|${supplementKey ?? ''}`
  const supplementReady = Boolean(canSupplement && onSupplement && supplementKey && plainText && draft.trim())
  const newTaskReady = Boolean(canStartNewTask && onStartNewTask && plainText && draft.trim())
  const activeMode: ForegroundAskMode = supplementReady && supplementChoice === supplementKeyNow ? 'supplement' : 'ask'
  // Losing eligibility or changing client/thread/run/epoch requires a fresh selection.
  useEffect(() => {
    if (supplementChoice && activeMode === 'ask') setSupplementChoice(null)
  }, [supplementChoice, activeMode])
  const selectSupplement = () => {
    if (!supplementReady || composing.current) return
    confirmLock.current = false
    setSupplementChoice(supplementKeyNow)
  }
  const confirmRoute = () => {
    if (composing.current || confirmLock.current || activeMode !== 'supplement') return
    confirmLock.current = true
    setSupplementChoice(null)
    onSupplement?.()
  }
  // One click hands the untouched original draft to a new conversation; it never sends.
  const startNewTask = () => {
    if (composing.current || !newTaskReady) return
    setSupplementChoice(null)
    onStartNewTask?.()
  }

  const setText = (value: string) => {
    textRef.current = value
    controller.setText(value)
  }
  const appendDictation = (scope: string) => (value: string) => {
    if (scopeRef.current !== scope) return
    setText(appendDictationText(textRef.current, value))
  }
  const canImport = plainText && draft.trim().length > 0
  const preview = draft.trim()
  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.repeat) return
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    void controller.ask()
  }
  const reply = controller.status === 'answered' && controller.answer !== null ? controller.answer : undefined
  const controllerRef = useRef(controller)
  controllerRef.current = controller
  const bringHandlerRef = useRef<(() => void) | null>(null)
  const bringDeliveredRef = useRef(false)
  const bringAnswer = controller.answer
  const bringScope = controller.scope
  const bringTrusted = bringAnswer !== null && bringAnswer.trim().length > 0 && bringScope.trim().length > 0
  // The host opts in with both props; false keeps the action visible but disabled.
  const bringVisible = typeof onBringAnswerToDraft === 'function' && canBringAnswerToDraft !== undefined
    && controller.status === 'answered' && !controller.pending && bringTrusted
  const bringReady = Boolean(bringVisible && canBringAnswerToDraft)
  const bringAnswerToDraft = () => {
    if (!bringReady || !onBringAnswerToDraft || bringAnswer === null) return
    // Only the currently committed handler may deliver; stale closures never revive.
    if (bringHandlerRef.current !== bringAnswerToDraft) return
    if (composing.current) return
    if (!bringTrusted) return
    const current = controllerRef.current
    if (current.scope !== bringScope || current.status !== 'answered' || current.pending || current.answer !== bringAnswer) return
    if (bringDeliveredRef.current) return
    bringDeliveredRef.current = true
    onBringAnswerToDraft(bringAnswer, bringScope)
  }
  useLayoutEffect(() => {
    bringHandlerRef.current = bringAnswerToDraft
    return () => {
      if (bringHandlerRef.current === bringAnswerToDraft) bringHandlerRef.current = null
    }
  })
  useLayoutEffect(() => {
    bringDeliveredRef.current = false
  }, [bringReady, bringScope, bringAnswer])
  const { durationMs, cacheReadTokens } = controller
  const durationText = typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0
    ? t('实际耗时 {0} 毫秒', durationMs) : null
  const cacheText = typeof cacheReadTokens === 'number' ? subagentUsageText({ cacheReadTokens }) : null
  return <section className="ln-composer ln-foreground-ask" data-testid="foreground-ask"
    aria-label={t('前台快问')} aria-busy={controller.pending || undefined}
    onKeyDown={event => {
      if (event.key !== 'Escape' || composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return
      event.stopPropagation(); onClose?.()
    }}>
    <div className="ln-foreground-heading">
      <small className="ln-composer-hint">{t('使用前台配置，不存历史。')}</small>
      {onClose && <button type="button" className="ln-action" data-testid="foreground-close" onClick={onClose}>{t('返回对话')}</button>}
    </div>
    <div className="ln-foreground-modes" role="group" aria-label={t('当前输入的去向')}>
      <button type="button" className="ln-action" data-testid="foreground-mode-ask"
        aria-pressed={activeMode === 'ask'} onClick={() => setSupplementChoice(null)}>{t('前台快问')}</button>
      <button type="button" className="ln-action" data-testid="foreground-mode-supplement"
        aria-pressed={activeMode === 'supplement'} disabled={!supplementReady}
        title={supplementReady ? undefined : t('仅可用于已匹配的当前执行')}
        onClick={selectSupplement}>{t('补充当前')}</button>
      <button type="button" className="ln-action" data-testid="foreground-mode-new-task"
        disabled={!newTaskReady}
        title={newTaskReady ? undefined : t('仅可用于无附件的纯文本')}
        onClick={startNewTask}>{t('用原稿新建对话')}</button>
    </div>
    {activeMode === 'supplement' && <div data-testid="foreground-route-confirm">
      <small className="ln-composer-hint">{preview}</small>
      <button type="button" className="ln-action is-primary" data-testid="foreground-route-confirm-button"
        onClick={confirmRoute}>{t('发送补充到当前执行')}</button>
    </div>}
    {activeMode === 'ask' && <form className="ln-composer-footer ln-qa-composer" onSubmit={event => event.preventDefault()}>
      <input autoFocus={!!onClose} type="text" data-testid="foreground-ask-input" aria-label={t('前台快问问题')}
        placeholder={t('问一个短问题…')} value={controller.text} autoComplete="off"
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onChange={event => setText(event.target.value)}
        onKeyDown={onInputKeyDown}/>
      <div>
        {canImport && <button type="button" className="ln-action" data-testid="foreground-ask-import"
          onClick={() => setText(draft)}>{t('带入当前输入')}</button>}
        <button type="button" className="ln-action is-primary" data-testid="foreground-ask-submit"
          disabled={!controller.text.trim()} onClick={() => { if (!composing.current) void controller.ask() }}>{t('快问')}</button>
      </div>
    </form>}
    {activeMode === 'ask' && <details className="ln-system-records">
      <summary>{t('语音')}</summary>
      <VoiceDraft key={controller.scope} onText={appendDictation(controller.scope)} reply={reply} disabled={controller.pending}/>
    </details>}
    {activeMode === 'ask' && controller.status === 'asking' && <div className="ln-run-meta" role="status">
      <span>{t('正在快问…')}</span>
      {controller.cancelWait && <button type="button" className="ln-action" data-testid="foreground-ask-ignore"
        title={t('只在本页忽略这次等待，不会停止后台任务或取消已发出的请求。')}
        onClick={controller.cancelWait}>{t('不再等待')}</button>}
    </div>}
    {activeMode === 'ask' && reply !== undefined && <>
      <p className="ln-run-meta" data-testid="foreground-ask-answer" role="status" aria-live="polite">{reply}</p>
      {(durationText !== null || cacheText !== null) && <p className="ln-run-meta" data-testid="foreground-ask-metrics">
        {durationText !== null && <span data-testid="foreground-ask-duration">{durationText}</span>}
        {durationText !== null && cacheText !== null && ' · '}
        {cacheText !== null && <span data-testid="foreground-ask-cache">{cacheText}</span>}
      </p>}
      {bringVisible && <div className="ln-form-actions">
        <button type="button" className="ln-action" data-testid="foreground-ask-bring"
          disabled={!bringReady} title={t('仅在点击后把公开答复带回草稿')}
          onClick={bringAnswerToDraft}>{t('带回草稿')}</button>
      </div>}
    </>}
    {activeMode === 'ask' && controller.status === 'failed' && <p className="ln-run-meta" role="status">{t('前台快问暂时没有回答，请稍后再试。')}</p>}
    {activeMode === 'ask' && controller.status === 'expired' && <p className="ln-run-meta" role="status">{t('这次问答已过期，请重新提问。')}</p>}
  </section>
}
