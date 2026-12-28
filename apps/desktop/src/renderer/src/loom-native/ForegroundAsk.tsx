// SPDX-License-Identifier: MIT
// Foreground quick ask for the expanded single-chat run capsule.
// It is a deliberately isolated fastloop call: no history, attachments, tools or inbox/stop side effects.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'
import { VoiceDraft } from './VoiceDraft'

export const FOREGROUND_ASK_TIMEOUT_MS = 30_000

export type ForegroundAskStatus = 'idle' | 'asking' | 'answered' | 'failed' | 'expired'

export type ForegroundAskController = {
  text: string
  answer: string | null
  status: ForegroundAskStatus
  pending: boolean
  setText(value: string): void
  ask(text?: string): Promise<void>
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
  const scope = `${threadId ?? ''}:${scopeKey ?? ''}`
  const [text, setTextState] = useState('')
  const [view, setView] = useState<{ client: Pick<ThreadClient, 'request'> | null | undefined; scope: string; answer: string | null; status: ForegroundAskStatus }>({
    client, scope, answer: null, status: 'idle'
  })
  const textRef = useRef('')
  const currentRef = useRef({ client, threadId, scope })
  currentRef.current = { client, threadId, scope }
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
    textRef.current = value
    setTextState(value)
  }, [])

  const ask = useCallback(async (override?: string) => {
    const question = (override !== undefined ? override : textRef.current).trim()
    if (!question) return
    const { client: activeClient, threadId: activeThreadId, scope: activeScope } = currentRef.current
    if (!activeClient || !activeThreadId) return
    const pending = flightRef.current
    // An identical double submit while the same question is in flight never double-posts.
    if (pending && pending.scope === activeScope && pending.question === question) return
    clearFlight()
    const flight: AskFlight = { question, client: activeClient, threadId: activeThreadId, scope: activeScope }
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
      setView(reply === null
        ? { client: activeClient, scope: activeScope, answer: null, status: 'failed' }
        : { client: activeClient, scope: activeScope, answer: reply, status: 'answered' })
    } catch {
      if (flightRef.current !== flight) return
      const current = currentRef.current
      if (current.client !== activeClient || current.threadId !== activeThreadId || current.scope !== activeScope) return
      if (flight.timer !== undefined) clearTimeout(flight.timer)
      flightRef.current = null
      setView({ client: activeClient, scope: activeScope, answer: null, status: 'failed' })
    }
  }, [clearFlight, timeoutMs])

  const active = view.client === client && view.scope === scope
  const answer = active ? view.answer : null
  const status: ForegroundAskStatus = active ? view.status : 'idle'
  return { text: active ? text : '', answer, status, pending: status === 'asking', setText, ask }
}

export type ForegroundAskProps = {
  controller: ForegroundAskController
  /** Current composer text for the single explicit manual import; never mutated. */
  draft: string
  /** True only when the composer holds plain text (no files, quote or group). */
  plainText: boolean
}

export function ForegroundAsk({ controller, draft, plainText }: ForegroundAskProps) {
  const t = useUiText()
  const composing = useRef(false)
  const textRef = useRef(controller.text)
  textRef.current = controller.text

  const setText = (value: string) => {
    textRef.current = value
    controller.setText(value)
  }
  const appendDictation = (value: string) => {
    setText(appendDictationText(textRef.current, value))
  }
  const canImport = plainText && draft.trim().length > 0
  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.repeat) return
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    void controller.ask()
  }
  const reply = controller.status === 'answered' && controller.answer !== null ? controller.answer : undefined
  return <section className="ln-run-task ln-question-request" data-testid="foreground-ask"
    aria-label={t('前台快问')} aria-busy={controller.pending || undefined}>
    <div>
      <strong>{t('前台快问')}</strong>
      <small className="ln-composer-hint">{t('使用前台配置，不存历史。')}</small>
    </div>
    <form onSubmit={event => event.preventDefault()}>
      <input type="text" data-testid="foreground-ask-input" aria-label={t('前台快问问题')}
        placeholder={t('问一个短问题…')} value={controller.text} autoComplete="off"
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onChange={event => setText(event.target.value)}
        onKeyDown={onInputKeyDown}/>
      <div>
        {canImport && <button type="button" className="ln-action" data-testid="foreground-ask-import"
          onClick={() => setText(draft)}>{t('带入当前输入')}</button>}
        <button type="button" className="ln-action is-primary" data-testid="foreground-ask-submit"
          disabled={!controller.text.trim()} onClick={() => { void controller.ask() }}>{t('快问')}</button>
      </div>
    </form>
    <VoiceDraft onText={appendDictation} reply={reply} disabled={controller.pending}/>
    {controller.status === 'asking' && <p className="ln-run-meta" role="status">{t('正在快问…')}</p>}
    {controller.status === 'answered' && controller.answer !== null && <p className="ln-run-meta"
      data-testid="foreground-ask-answer" role="status" aria-live="polite">{controller.answer}</p>}
    {controller.status === 'failed' && <p className="ln-run-meta" role="status">{t('前台快问暂时没有回答，请稍后再试。')}</p>}
    {controller.status === 'expired' && <p className="ln-run-meta" role="status">{t('这次问答已过期，请重新提问。')}</p>}
  </section>
}
