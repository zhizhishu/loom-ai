/*
 * MIT License
 *
 * Copyright (c) 2026 Rakazo contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type {
  ThreadMessageAroundParams, ThreadMessageAroundSnapshot, ThreadMessageFindParams,
  ThreadMessageFindSnapshot, ThreadMessageView
} from '@contracts'
import { useThreadClient, type ThreadClient } from '../camp-client'
import { isFileFindTarget } from '../file-find-target'
import { useUiText } from '../interface-language'
import { useShortcutAction, useShortcuts } from '../ShortcutProvider'
import { Icon, IconButton } from './icons'
import { matchText, revealMatch, THREAD_FIND_DELAY_MS, THREAD_FIND_MAX_SCALARS, type MatchText } from './thread-find'

type FindProps = {
  threadId: string
  messages: readonly ThreadMessageView[]
  transcript: RefObject<HTMLDivElement | null>
  pauseFollowing(): () => void
}

function chatOwnsKey(transcript: HTMLElement | null, target: EventTarget | null, lastInChat: boolean): boolean {
  const chat = transcript?.closest('main')
  if (!chat || chat.closest('[hidden], [inert], [aria-hidden="true"]') || getComputedStyle(chat).display === 'none') return false
  const dialogs = document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]')
  if ([...dialogs].some(el => !el.closest('[hidden], [inert], [aria-hidden="true"], [data-state="closed"]'))) return false
  const element = target instanceof Element && target !== document.body ? target : document.activeElement
  return element && element !== document.body ? chat.contains(element) && !isFileFindTarget(element) : lastInChat
}

/** Mounted only for the selected chat; the caller keys the session by thread id. */
export function ThreadFindBar(props: FindProps) {
  const { transcript } = props
  const t = useUiText()
  const managed = Boolean(useShortcuts())
  const [opened, setOpened] = useState(false)
  const panelId = useId()
  const input = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const lastInChat = useRef(true)
  const composing = useRef(false)
  const open = useCallback(() => {
    if (input.current) {
      input.current.focus({ preventScroll: true })
      input.current.select()
    } else {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setOpened(true)
    }
  }, [])
  const close = useCallback(() => {
    composing.current = false
    setOpened(false)
    const previous = opener.current
    const target = previous?.isConnected && previous !== document.body ? previous : trigger.current
    target?.focus({ preventScroll: true })
  }, [])
  // File find has higher priority. Respect the desktop user's remapped/disabled
  // binding; only hosts without ShortcutProvider need a raw Mod+F listener.
  useShortcutAction('find', target => {
    if (!chatOwnsKey(transcript.current, target, lastInChat.current)) return false
    open()
  })
  useEffect(() => {
    const track = (event: Event) => {
      if (event.target instanceof Element && event.target !== document.body) {
        lastInChat.current = Boolean(transcript.current?.closest('main')?.contains(event.target)) && !isFileFindTarget(event.target)
      }
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || composing.current || event.keyCode === 229 || event.altKey) return
      const find = !managed && event.ctrlKey !== event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'f'
      const escape = opened && event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.shiftKey
      if ((!find && !escape) || !chatOwnsKey(transcript.current, event.target, lastInChat.current)) return
      event.preventDefault()
      if (find) open()
      else close()
    }
    document.addEventListener('pointerdown', track, true)
    document.addEventListener('focusin', track)
    window.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('pointerdown', track, true)
      document.removeEventListener('focusin', track)
      window.removeEventListener('keydown', keydown)
    }
  }, [transcript, managed, opened, open, close])

  return <>
    <button ref={trigger} type="button" className="ln-icon-button ln-thread-find-trigger" aria-expanded={opened} aria-controls={opened ? panelId : undefined}
      title={t('在会话消息中查找')} aria-label={t('在会话消息中查找')} onClick={open}><Icon name="search" size={16}/></button>
    {opened && <FindSession {...props} panelId={panelId} input={input} composing={composing} close={close}/>}
  </>
}

type Cursor = { query: string; index: number | null; debounce: boolean }
type Read = { client: ThreadClient; cursor: Cursor; found: ThreadMessageFindSnapshot | null }
type Jump = { kind: 'loading' | 'unavailable' | 'failed' }
  | { kind: 'history' | 'source'; text: MatchText; author: string | null }

function FindSession({ threadId, messages, transcript, pauseFollowing, panelId, input, composing, close }: FindProps & {
  panelId: string
  input: RefObject<HTMLInputElement | null>; composing: RefObject<boolean>; close(): void
}) {
  const client = useThreadClient()
  const t = useUiText()
  const [cursor, setCursor] = useState<Cursor>({ query: '', index: null, debounce: true })
  const [read, setRead] = useState<Read | null>(null)
  const [jump, setJump] = useState<Jump | null>(null)
  const generation = useRef(0)
  const { query, index } = cursor
  const tooLong = Array.from(query).length > THREAD_FIND_MAX_SCALARS
  const searchable = Boolean(query.trim()) && !tooLong
  const current = read?.cursor === cursor && read.client === client ? read : null
  const found = current?.found
  const match = found?.match
  const local = match ? messages.find(message => message.id === match.messageId) : undefined

  useLayoutEffect(() => {
    const ticket = ++generation.current
    if (!searchable) return
    const find = async () => {
      try {
        const params: ThreadMessageFindParams = { threadId, query, ...(index === null ? {} : { selectedMatchIndex: index }) }
        const result = await client.request<ThreadMessageFindSnapshot>('thread.messages.find', params)
        if (ticket !== generation.current) return
        const valid = result.schemaVersion === 1 && result.threadId === threadId && result.query === query
        setRead({ client, cursor, found: valid ? result : null })
      } catch {
        if (ticket === generation.current) setRead({ client, cursor, found: null })
      }
    }
    const timer = cursor.debounce ? setTimeout(() => { void find() }, THREAD_FIND_DELAY_MS) : undefined
    if (!cursor.debounce) void find()
    return () => { ++generation.current; clearTimeout(timer) }
  }, [client, threadId, cursor, query, index, searchable])

  useEffect(() => {
    // A withdrawal outside the mounted window may not change any local row.
    // Re-read only on message invalidations, not every streamed thought/token.
    const refresh = () => setCursor(old => old.query.trim() ? { ...old, debounce: true } : old)
    const offEvent = client.onEvent?.(event => {
      if (event.method === 'thread.messages.changed' && event.params && typeof event.params === 'object'
        && 'threadId' in event.params && event.params.threadId === threadId) refresh()
    })
    const offInvalidated = client.onInvalidated?.(change => {
      if (!change || change.resync || change.messages?.some(row => row.threadId === threadId)) refresh()
    })
    return () => { offEvent?.(); offInvalidated?.() }
  }, [client, threadId])

  // Jump is independent of reading the ordinal: Next remains available even
  // while a slower around read is in flight. A superseded jump owns no UI.
  const watermark = found?.throughGlobalSequence
  const localBody = local?.body
  const localAuthor = local?.authorDisplayName
  const localUnavailable = local && (local.withdrawn || local.authorType === 'system' || local.sequence !== match?.messageSequence)
  useLayoutEffect(() => {
    setJump(null)
    if (!match || watermark === undefined) return
    if (localUnavailable) { setJump({ kind: 'unavailable' }); return }
    const viewport = transcript.current
    const row = viewport && [...viewport.querySelectorAll<HTMLElement>('article[data-message-id]')]
      .find(element => element.dataset.messageId === match.messageId)
    const text = localBody !== undefined && matchText(localBody, query, match)
    if (viewport && row && text) {
      const paint = revealMatch(viewport, row, text)
      // Raw Markdown syntax can match the Core body without a visible DOM range.
      if (!paint.located) setJump({ kind: 'source', author: localAuthor ?? null, text })
      return paint.clear
    }
    let active = true
    setJump({ kind: 'loading' })
    const around = async () => {
      try {
        const params: ThreadMessageAroundParams = { threadId, messageId: match.messageId }
        const page = await client.request<ThreadMessageAroundSnapshot>('thread.messages.around', params)
        if (!active) return
        const anchor = page.schemaVersion === 1 && page.threadId === threadId && page.anchorMessageId === match.messageId
          && page.sourceAvailable && page.throughGlobalSequence >= watermark
          ? page.messages.find(message => message.id === match.messageId && message.sequence === match.messageSequence) : null
        const parts = anchor && !anchor.withdrawn && anchor.authorType !== 'system' && matchText(anchor.body, query, match)
        setJump(parts && anchor ? { kind: 'history', author: anchor.authorDisplayName ?? null, text: parts } : { kind: 'unavailable' })
      } catch { if (active) setJump({ kind: 'failed' }) }
    }
    void around()
    return () => { active = false }
  }, [client, threadId, transcript, match, watermark, query, localBody, localAuthor, localUnavailable])

  // On close, remove the highlight and refold its row before restoring scroll.
  useLayoutEffect(() => {
    const restore = pauseFollowing()
    input.current?.focus({ preventScroll: true })
    return restore
  }, [pauseFollowing, input])

  const canStep = Boolean(found && found.totalMatchCount > 1 && found.selectedMatchIndex !== null)
  const step = (by: -1 | 1) => {
    if (!canStep || !found || found.selectedMatchIndex === null) return
    const next = (found.selectedMatchIndex + by + found.totalMatchCount) % found.totalMatchCount
    setCursor({ query, index: next, debounce: false })
  }
  const count = found ? `${(found.selectedMatchIndex ?? -1) + 1} / ${found.totalMatchCount}` : ''
  let status = ''
  if (tooLong) status = t('查找内容最多为 {0} 个字符。', THREAD_FIND_MAX_SCALARS)
  else if (searchable) {
    if (!current) status = t('正在查找当前会话')
    else if (!found) status = t('暂时无法查找')
    else if (!found.totalMatchCount) status = t('当前会话中没有匹配项')
    else if (jump?.kind === 'loading') status = t('正在读取命中消息…')
    else if (jump?.kind === 'unavailable') status = t('这条消息已撤回或不再可用。')
    else if (jump?.kind === 'failed') status = t('无法读取命中消息。')
  }
  return <section id={panelId} className="ln-thread-find-panel" role="search" aria-label={t('在会话消息中查找')}>
    <div className="ln-thread-find-controls">
      <input ref={input} type="text" role="searchbox" autoComplete="off" spellCheck={false}
        aria-label={t('在会话消息中查找')} placeholder={t('在会话消息中查找')} value={query}
        onChange={event => setCursor({ query: event.target.value, index: null, debounce: true })}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onBlur={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || composing.current || event.keyCode === 229
            || event.ctrlKey || event.metaKey || event.altKey) return
          event.preventDefault()
          step(event.shiftKey ? -1 : 1)
        }}/>
      <output className="ln-thread-find-count">{count}</output>
      <IconButton icon="up" label={t('上一个匹配项（Shift+Enter）')} disabled={!canStep} onClick={() => step(-1)}/>
      <IconButton icon="down" label={t('下一个匹配项（Enter）')} disabled={!canStep} onClick={() => step(1)}/>
      <IconButton icon="close" label={t('关闭会话查找')} onClick={close}/>
    </div>
    <div className="ln-thread-find-status" role="status">{status}</div>
    {(current?.found === null || jump?.kind === 'failed') && <button type="button" className="ln-thread-find-retry"
      onClick={() => setCursor({ ...cursor, debounce: false })}>{t('重试')}</button>}
    {match && (jump?.kind === 'history' || jump?.kind === 'source') && <MatchCard
      title={jump.kind === 'history' ? t('历史消息（只读）') : t('消息原文（只读）')} author={jump.author} text={jump.text}/>}
  </section>
}

function MatchCard({ title, author, text }: { title: string; author: string | null; text: MatchText }) {
  const mark = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const hit = mark.current
    const box = hit?.parentElement
    if (hit && box) box.scrollTop += hit.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2
  }, [text])
  return <section className="ln-thread-find-context" aria-label={title}>
    <strong>{title}</strong>{author && <span> · {author}</span>}
    <div className="ln-thread-find-excerpt">{text.before}<mark ref={mark}>{text.hit}</mark>{text.after}</div>
  </section>
}
