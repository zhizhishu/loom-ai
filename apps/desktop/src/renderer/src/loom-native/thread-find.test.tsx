// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  THREAD_SNAPSHOT_SCHEMA_VERSION, type CoreMethod, type ShortcutPreferencesApi,
  type ThreadMessageAroundParams, type ThreadMessageAroundSnapshot, type ThreadMessageFindMatch,
  type ThreadMessageFindParams, type ThreadMessageFindSnapshot, type ThreadMessageView, type ThreadSnapshot
} from '@contracts'
import { shortcutDefaults } from '../../../shared/shortcuts'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { ShortcutProvider } from '../ShortcutProvider'
import { ConversationView } from './ConversationView'
import { matchText, renderedMatch, THREAD_FIND_DELAY_MS } from './thread-find'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const noop = () => {}
const now = '2026-12-01T00:00:00Z'
const message = (id: string, sequence: number, body: string): ThreadMessageView => ({
  id, sequence, body, content: [{ kind: 'text', text: body }], quotes: [], attachments: [],
  authorType: 'user', authorId: 'owner', timelineGlobalSequence: sequence, sourceAgentRunId: null,
  addressMode: 'default', addressedAgentIds: [], replyToThreadMessageId: null, threadTurnId: null,
  presentation: null, createdAt: now, withdrawn: false, canWithdraw: false, version: 1
})
const live = message('visible', 20, 'hit and HIT')
const historical = message('older', 2, '😀 HIT from history')
const hit = (row: ThreadMessageView, startOffset = 0, endOffset = 3, occurrenceIndex = 0): ThreadMessageFindMatch => ({
  messageId: row.id, messageSequence: row.sequence, occurrenceIndex, startOffset, endOffset
})
const snapshot = (id: string, messages: ThreadMessageView[]): ThreadSnapshot => ({
  schemaVersion: THREAD_SNAPSHOT_SCHEMA_VERSION, throughGlobalSequence: 100 + messages.length,
  thread: { id, title: id, activationState: 'active', projectBindingKind: 'quick_chat', projectPath: '',
    defaultLeadAgentId: null, membershipGeneration: 0, version: 1, createdAt: now, updatedAt: now },
  messages, members: [], memberCreations: [], membershipReconciliations: [], tasksEnabled: false,
  messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [], agentRunFileChanges: [],
  contextManifests: [], approvals: [], actions: [], timeline: []
})

type Pending<P, R> = { params: P; resolve(value: R): void }
type Find = Pending<ThreadMessageFindParams, ThreadMessageFindSnapshot>
type Around = Pending<ThreadMessageAroundParams, ThreadMessageAroundSnapshot>
function pending<P, R>(list: Pending<P, R>[], params: P): Promise<R> {
  return new Promise(resolve => { list.push({ params, resolve }) })
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
  vi.useRealTimers()
})

async function mount(shortcuts?: ShortcutPreferencesApi) {
  const finds: Find[] = [], arounds: Around[] = []
  const request = (method: CoreMethod, params?: unknown): Promise<unknown> => {
    if (method === 'thread.messages.find') return pending(finds, params as ThreadMessageFindParams)
    if (method === 'thread.messages.around') return pending(arounds, params as ThreadMessageAroundParams)
    if (method === 'preferences.tasks.get') return Promise.resolve({ enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 })
    throw new Error('Unexpected read: ' + method)
  }
  const client = { request } as ThreadClient
  const show = async (id = 'a', rows = [live]) => {
    const view = <ConversationView item={{ id, threadId: id, title: id, subtitle: '', missionId: null, agentId: null, updatedAt: null, unread: false }}
      snapshot={snapshot(id, rows)} agents={[]} bundles={[]} loading={false} sending={false} draft="unsent draft" files={[]} error={null}
      onDraft={noop} onFiles={noop} onSend={noop} onProfile={noop} onArtifact={noop} onShowSidebar={noop} sidebarHidden={false}
      onShowWork={noop} inspectorHidden={false} onAttachment={noop} approvalBusy={false} onResolveApproval={noop}/>
    await act(async () => {
      root.render(<ThreadClientProvider client={client}>{shortcuts
        ? <ShortcutProvider api={shortcuts} platform="win32">{view}</ShortcutProvider> : view}</ThreadClientProvider>)
    })
  }
  await show()
  return { finds, arounds, show }
}

function element<T extends HTMLElement>(selector: string): T {
  const el = host.querySelector<T>(selector)
  if (!el) throw new Error('Not found: ' + selector)
  return el
}
const field = () => element<HTMLInputElement>('[role="searchbox"]')
const count = () => element('output').textContent
const key = (el: EventTarget, name: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: name, ...init })
  if (init.isComposing) Object.defineProperty(event, 'isComposing', { value: true })
  act(() => { el.dispatchEvent(event) })
  return event.defaultPrevented
}
const open = () => {
  const composer = element('textarea')
  act(() => { composer.focus() })
  expect(key(composer, 'f', { ctrlKey: true })).toBe(true)
  expect(document.activeElement).toBe(field())
}
function type(value: string) {
  const input = field()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const tick = async (ms = THREAD_FIND_DELAY_MS) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
async function found(read: Find, match: ThreadMessageFindMatch | null, total = match ? 1 : 0) {
  await act(async () => { read.resolve({
    schemaVersion: 1, throughGlobalSequence: 101, threadId: read.params.threadId, query: read.params.query,
    totalMatchCount: total, selectedMatchIndex: match ? read.params.selectedMatchIndex ?? 0 : null, match
  }) })
}
async function around(read: Around, messages: ThreadMessageView[], overrides: Partial<ThreadMessageAroundSnapshot> = {}) {
  await act(async () => { read.resolve({
    schemaVersion: 1, throughGlobalSequence: 102, threadId: read.params.threadId, anchorMessageId: read.params.messageId,
    sourceAvailable: true, messages, nextMessageSequence: null, ...overrides
  }) })
}

describe('in-thread full-history find', () => {
  it('maps Core scalar offsets across inline text nodes without changing the message DOM', () => {
    const row = message('unicode', 1, '😀 hello hello')
    const parts = matchText(row.body, 'HELLO', hit(row, 2, 7))!
    host.innerHTML = '😀 <span>he</span><strong>llo</strong> hello'
    const before = host.innerHTML
    const range = renderedMatch(host, parts)!
    expect(range.startContainer).toBe(host.querySelector('span')!.firstChild)
    expect(range.endContainer).toBe(host.querySelector('strong')!.firstChild)
    expect([range.startOffset, range.endOffset, range.toString()]).toEqual([0, 3, 'hello'])
    expect(host.innerHTML).toBe(before)
    expect(matchText('😀İ', 'i', hit(row, 1, 2))?.hit).toBe('İ')
    expect(matchText('😀x', 'i', hit(row, 1, 2))).toBeNull()
  })

  it('debounces the original query, ignores stale reads during the next debounce and distinguishes blank from no matches', async () => {
    const { finds, arounds } = await mount()
    open()
    type('   '); await tick()
    expect(finds).toHaveLength(0)
    type('h'); await tick(THREAD_FIND_DELAY_MS - 1); type('hi'); await tick()
    expect(finds.map(read => read.params)).toEqual([{ threadId: 'a', query: 'hi' }])
    type(' missing ')
    await found(finds[0], hit(historical), 7)
    expect(arounds).toHaveLength(0)
    await tick()
    expect(finds[1].params).toEqual({ threadId: 'a', query: ' missing ' })
    await found(finds[1], null)
    expect(count()).toBe('0 / 0')
    expect(host.textContent).toContain('当前会话中没有匹配项')
    expect(element<HTMLButtonElement>('[data-icon="down"]').disabled).toBe(true)
    type(''); await tick()
    expect(count()).toBe('')
    expect(host.textContent).not.toContain('当前会话中没有匹配项')
    type('中'.repeat(513)); await tick()
    expect(finds).toHaveLength(2)
  })

  it('wraps by the Core count, paints mounted hits directly and leaves IME Enter/Escape alone', async () => {
    const { finds, arounds } = await mount()
    open(); type('hit'); await tick()
    await found(finds[0], hit(live), 2)
    expect(count()).toBe('1 / 2')
    expect(element('[data-message-id="visible"]').hasAttribute('data-thread-find-current')).toBe(true)
    expect(key(field(), 'Enter', { isComposing: true })).toBe(false)
    expect(key(field(), 'Escape', { isComposing: true })).toBe(false)
    expect(finds).toHaveLength(1)
    expect(key(field(), 'Enter', { shiftKey: true })).toBe(true)
    expect(finds[1].params).toEqual({ threadId: 'a', query: 'hit', selectedMatchIndex: 1 })
    await found(finds[1], hit(live, 8, 11, 1), 2)
    expect(count()).toBe('2 / 2')
    act(() => { element<HTMLButtonElement>('[data-icon="down"]').click() })
    expect(finds[2].params.selectedMatchIndex).toBe(0)
    await found(finds[2], hit(live), 2)
    expect(arounds).toHaveLength(0)
    expect(key(field(), 'Escape')).toBe(true)
    expect(host.querySelector('[role="searchbox"], [data-thread-find-current]')).toBeNull()
    expect(document.activeElement).toBe(element('textarea'))
  })

  it('opens only the exact around anchor in a read-only card and restores scrollback while new live rows keep arriving', async () => {
    const { finds, arounds, show } = await mount()
    const viewport = element('.ln-transcript')
    Object.defineProperties(viewport, { scrollHeight: { value: 1500 }, clientHeight: { value: 300 },
      scrollTop: { value: 210, writable: true } })
    act(() => { viewport.dispatchEvent(new Event('scroll')) })
    open(); type('hit'); await tick()
    await found(finds[0], hit(historical, 2, 5), 3)
    expect(count()).toBe('1 / 3') // Core includes a hit that isn't in the live transcript
    expect(arounds.map(read => read.params)).toEqual([{ threadId: 'a', messageId: 'older' }])
    await around(arounds[0], [message('neighbor', 1, 'other message'), historical])
    const excerpt = element('.ln-thread-find-excerpt')
    expect(excerpt.textContent).toBe(historical.body)
    expect(excerpt.querySelector('mark')?.textContent).toBe('HIT')
    expect(viewport.textContent).not.toContain('from history')
    await show('a', [live, message('new', 21, 'live update')])
    expect(element('.ln-transcript')).toBe(viewport)
    expect(viewport.textContent).toContain('live update')
    expect(element<HTMLTextAreaElement>('textarea').value).toBe('unsent draft')
    viewport.scrollTop = 640
    act(() => { element<HTMLButtonElement>('.ln-thread-find-controls [data-icon="close"]').click() })
    expect(viewport.scrollTop).toBe(210)
    expect(host.querySelector('.ln-thread-find-context')).toBeNull()
    expect(viewport.querySelectorAll('article[data-message-id]')).toHaveLength(2)
  })

  it('keeps the newest jump when navigating past a pending around, then resumes following the tail', async () => {
    const { finds, arounds, show } = await mount()
    const viewport = element('.ln-transcript')
    Object.defineProperties(viewport, { scrollHeight: { value: 600, writable: true }, clientHeight: { value: 100 },
      scrollTop: { value: 500, writable: true } })
    open(); type('hit'); await tick()
    await found(finds[0], hit(historical, 2, 5), 3)
    expect(key(field(), 'Enter')).toBe(true)
    await found(finds[1], hit(live), 3)
    await around(arounds[0], [historical])
    expect(count()).toBe('2 / 3')
    expect(host.querySelector('.ln-thread-find-context')).toBeNull()
    expect(element('[data-thread-find-current]').dataset.messageId).toBe(live.id)
    const atMatch = viewport.scrollTop
    Object.defineProperty(viewport, 'scrollHeight', { value: 800 })
    await show('a', [live, message('new', 21, 'just arrived')])
    expect(viewport.scrollTop).toBe(atMatch)
    expect(key(field(), 'Escape')).toBe(true)
    expect(viewport.scrollTop).toBe(700)
    expect(viewport.textContent).toContain('just arrived')
  })

  it('discards both a late find and a late around after switching threads', async () => {
    const { finds, arounds, show } = await mount()
    open(); type('first'); await tick()
    type('hit'); await tick()
    await found(finds[1], hit(historical, 2, 5))
    expect(arounds).toHaveLength(1)
    await show('b', [message('b1', 1, 'second conversation')])
    expect(host.querySelector('[role="searchbox"]')).toBeNull()
    open(); type('hit'); await tick()
    expect(finds[2].params.threadId).toBe('b')
    await found(finds[2], null)
    await around(arounds[0], [historical])
    await found(finds[0], hit(historical), 12)
    expect(count()).toBe('0 / 0')
    expect(host.querySelector('.ln-thread-find-context, [data-thread-find-current]')).toBeNull()
    expect(arounds).toHaveLength(1)
    expect(host.textContent).not.toContain(historical.body)
  })

  it.each(['missing', 'withdrawn', 'wrong thread', 'wrong anchor', 'older watermark'])('never displays unavailable history: %s', async reason => {
    const { finds, arounds } = await mount()
    open(); type('hit'); await tick()
    await found(finds[0], hit(historical, 2, 5))
    await around(arounds[0], [{ ...historical, withdrawn: reason === 'withdrawn' }], {
      sourceAvailable: reason !== 'missing', throughGlobalSequence: reason === 'older watermark' ? 90 : 102,
      threadId: reason === 'wrong thread' ? 'other' : 'a',
      anchorMessageId: reason === 'wrong anchor' ? live.id : historical.id
    })
    expect(host.textContent).toContain('这条消息已撤回或不再可用。')
    expect(host.textContent).not.toContain(historical.body)
  })

  it('yields to file previews and dialogs; Cmd+F opens in chat and closing cancels a queued search', async () => {
    const { finds } = await mount()
    const file = document.createElement('button')
    file.className = 'file-preview-pane'
    element('main').append(file)
    expect(key(file, 'f', { metaKey: true })).toBe(false)
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    host.append(dialog)
    expect(key(element('textarea'), 'f', { ctrlKey: true })).toBe(false)
    dialog.remove()
    expect(key(element('textarea'), 'f', { metaKey: true })).toBe(true)
    type('pending')
    expect(key(field(), 'Escape')).toBe(true)
    await tick()
    expect(finds).toHaveLength(0)
  })

  it('uses the desktop find binding rather than overriding a remapped Ctrl+F', async () => {
    const preferences = shortcutDefaults()
    preferences.bindings.find = 'Mod+J'
    const api: ShortcutPreferencesApi = {
      get: async () => ({ preferences, revision: 1, degraded: false }), save: async () => { throw new Error('unused') },
      onChanged: () => noop, onMouseSide: () => noop, setRecording: async () => {}
    }
    await mount(api)
    expect(key(element('textarea'), 'f', { ctrlKey: true, code: 'KeyF' })).toBe(false)
    expect(key(element('textarea'), 'j', { ctrlKey: true, code: 'KeyJ' })).toBe(true)
    expect(document.activeElement).toBe(field())
  })
})
